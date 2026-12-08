# -*- coding: utf-8 -*-
"""JS/TS 的 AST 解析后端（tree-sitter）。

`ast_parser.AstParser` 用标准库 `ast`，只认 Python。于是对 JS/TS 项目，
图谱建图的 AST 路径恒为空：`ast_results` 空 → 只有文件节点、零条边。
本模块补上这一半，产出与 Python 路径**同构**的 `AstFileResult`。

设计取舍（宁可少、不可错）：
- 只提取建边必需的东西：imports / functions / classes / calls；
- 调用名用「最后一段标识符」（`a.b.c()` → `c`），与 Python 路径的
  `logger.error` 口径保持宽松一致；
- 解析失败返回 None，由调用方按「无结果」处理，绝不返回半成品。
"""
import logging
from typing import List, Optional

from core.ast_parser import (
    AstCodeCall,
    AstCodeClass,
    AstCodeFunction,
    AstCodeImport,
    AstFileResult,
)

logger = logging.getLogger(__name__)

# 扩展名 → (语法包, 语言工厂)
_TS_LANGS = {
    ".js": ("tree_sitter_javascript", "language"),
    ".mjs": ("tree_sitter_javascript", "language"),
    ".cjs": ("tree_sitter_javascript", "language"),
    ".jsx": ("tree_sitter_javascript", "language"),
    ".ts": ("tree_sitter_typescript", "language_typescript"),
    ".mts": ("tree_sitter_typescript", "language_typescript"),
    ".cts": ("tree_sitter_typescript", "language_typescript"),
    ".tsx": ("tree_sitter_typescript", "language_tsx"),
}

_PARSER_CACHE = {}


def _parser_for(ext: str):
    """按扩展名取 Parser；不可用时返回 None。"""
    spec = _TS_LANGS.get(ext)
    if spec is None:
        return None
    if ext in _PARSER_CACHE:
        return _PARSER_CACHE[ext]
    module_name, factory = spec
    try:
        import importlib

        module = importlib.import_module(module_name)
        from tree_sitter import Language, Parser

        parser = Parser(Language(getattr(module, factory)()))
        _PARSER_CACHE[ext] = parser
        return parser
    except Exception as e:  # noqa: BLE001
        logger.debug(f"[ts_ast] {ext} 解析器不可用: {e}")
        _PARSER_CACHE[ext] = None
        return None


def supports(file_path: str) -> bool:
    """该文件是否由本后端负责。"""
    import os

    return os.path.splitext(file_path)[1].lower() in _TS_LANGS


def _text(node) -> str:
    return node.text.decode("utf-8", errors="ignore") if node.text else ""


def _walk(node):
    """深度优先遍历（tree-sitter 不做递归限制保护，这里用显式栈）。"""
    stack = [node]
    while stack:
        current = stack.pop()
        yield current
        stack.extend(reversed(current.children))


def _line(node) -> int:
    return node.start_point[0] + 1


def _last_ident(name: str) -> str:
    """`a.b.c` → `c`；`a?.b` → `b`；其余原样。"""
    cleaned = name.replace("?.", ".").strip()
    return cleaned.rsplit(".", 1)[-1] if "." in cleaned else cleaned


def parse_content(content: str, file_path: str) -> Optional[AstFileResult]:
    """解析一份 JS/TS 内容；失败返回 None。"""
    import os

    ext = os.path.splitext(file_path)[1].lower()
    parser = _parser_for(ext)
    if parser is None:
        return None
    try:
        tree = parser.parse(content.encode("utf-8", errors="ignore"))
    except Exception as e:  # noqa: BLE001
        logger.debug(f"[ts_ast] 解析失败 {file_path}: {e}")
        return None

    result = AstFileResult(
        file_path=file_path,
        language="typescript" if ext in (".ts", ".mts", ".cts", ".tsx") else "javascript",
        total_lines=content.count("\n") + 1,
    )

    for node in _walk(tree.root_node):
        kind = node.type

        if kind == "import_statement":
            result.imports.append(_import_from(node))
        elif kind == "function_declaration":
            result.functions.append(_function_from(node))
        elif kind == "method_definition":
            fn = _function_from(node)
            fn.is_method = True
            result.functions.append(fn)
        elif kind == "class_declaration":
            result.classes.append(_class_from(node))
        elif kind == "call_expression":
            call = _call_from(node)
            if call is not None:
                result.calls.append(call)

    # imports 里可能有空模块名（异常语法），统一剔除，避免下游建出空边
    result.imports = [i for i in result.imports if i.module]
    return result


def _import_from(node) -> AstCodeImport:
    module = ""
    names: List[str] = []
    for child in node.children:
        if child.type == "string":
            module = _text(child).strip("'\"`")
        elif child.type == "import_clause":
            for sub in _walk(child):
                if sub.type in ("identifier", "property_identifier"):
                    names.append(_text(sub))
    return AstCodeImport(
        module=module,
        names=names,
        is_from_import=len(names) > 0,
        line=_line(node),
        category="project" if module.startswith(".") else "unknown",
    )


def _function_from(node) -> AstCodeFunction:
    name = ""
    for child in node.children:
        if child.type in ("identifier", "property_identifier"):
            name = _text(child)
            break
    params: List[str] = []
    for child in node.children:
        if child.type == "formal_parameters":
            params = [
                _text(p)
                for p in child.children
                if p.type in ("identifier", "required_parameter",
                              "optional_parameter", "rest_pattern")
            ]
    return AstCodeFunction(
        name=name or "<anonymous>",
        start_line=_line(node),
        end_line=node.end_point[0] + 1,
        parameters=params,
        code=_text(node)[:2000],
    )


def _class_from(node) -> AstCodeClass:
    name = ""
    bases: List[str] = []
    for child in node.children:
        if child.type == "identifier":
            name = _text(child)
            break
    for child in node.children:
        if child.type == "class_heritage":
            bases = [_text(b) for b in _walk(child)
                     if b.type in ("identifier", "member_expression")]
    return AstCodeClass(
        name=name or "<anonymous>",
        start_line=_line(node),
        end_line=node.end_point[0] + 1,
        base_classes=bases,
    )


def _call_from(node) -> Optional[AstCodeCall]:
    callee = node.child_by_field_name("function")
    if callee is None:
        return None
    raw = _text(callee)
    if not raw:
        return None
    args = node.child_by_field_name("arguments")
    return AstCodeCall(
        func_name=raw,
        line=_line(node),
        is_method_call=callee.type == "member_expression",
        args_count=len(args.children) if args is not None else 0,
    )


def call_target(call: AstCodeCall) -> str:
    """建图用的目标符号名：取最后一段标识符。"""
    return _last_ident(call.func_name)
