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
        elif kind == "export_statement":
            # `export { a } from './x'` / `export * from './x'`：同样是模块间依赖，
            # 不应因为语法是 re-export 就从 IMPORTS 边里消失。
            imp = _export_from(node)
            if imp is not None:
                result.imports.append(imp)
        elif kind == "function_declaration":
            result.functions.append(_function_from(node))
        elif kind in _CLASS_TYPES:
            # 类 / 抽象类 / 接口 / 类型别名统一产出 AstCodeClass，用 kind 区分。
            # 方法只挂在 cls.methods 下：建图时才能生成 method: 节点与
            # class→method 的 CONTAINS 边（此前方法被塞进 functions 且
            # is_method=True，被 _register_ast_symbols 按「无 parent_class 不建」
            # 跳过，导致 zod 这类 TS 仓 0 个方法实体）。
            result.classes.append(_class_from(node))
        elif kind == "call_expression":
            call = _call_from(node)
            if call is not None:
                result.calls.append(call)

    # imports 里可能有空模块名（异常语法），统一剔除，避免下游建出空边
    result.imports = [i for i in result.imports if i.module]
    return result


# 需要进图的声明节点：类/抽象类（TS）/接口/类型别名
_CLASS_TYPES = (
    "class_declaration",
    "abstract_class_declaration",
    "interface_declaration",
    "type_alias_declaration",
)

# 声明名所在的节点类型：JS 用 identifier，TS 用 type_identifier
_NAME_TYPES = ("type_identifier", "identifier")


def _decl_name(node) -> str:
    """取声明名字：JS 类名是 identifier，TS 类/接口/类型别名是 type_identifier。"""
    for child in node.children:
        if child.type in _NAME_TYPES:
            return _text(child)
    # 兜底：class/interface 关键字后紧跟的名字（语法变体防御）
    return ""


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


def _export_from(node) -> Optional[AstCodeImport]:
    """`export ... from '<module>'` → import 记录；无 from 子句返回 None。"""
    has_from = any(child.type == "from" for child in node.children)
    text = _text(node).lstrip()
    if not has_from or not text.startswith("export"):
        return None
    module = ""
    names: List[str] = []
    for child in node.children:
        if child.type == "string":
            module = _text(child).strip("'\"`")
        elif child.type == "export_clause":
            for sub in _walk(child):
                if sub.type in ("identifier", "property_identifier"):
                    names.append(_text(sub))
    if not module:
        return None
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
        # 字符串键方法：zod v3 的 `"~validate"(data)` 是协议方法，不能丢成
        # <anonymous>（匿名节点不进图，288 份声明会少 1 个）。
        if child.type == "string":
            name = _text(child).strip("'\"`")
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
    """类 / 抽象类 / 接口 / 类型别名 → AstCodeClass（kind 区分）。

    tree-sitter 的声明名节点类型是 `type_identifier`（TS）或 `identifier`（JS）。
    旧实现只认 identifier，TS 类名全部退化为 `<anonymous>` 后被建图跳过——zod 的
    37 个类因此一个都没进图。
    """
    kind = {
        "interface_declaration": "interface",
        "type_alias_declaration": "type_alias",
    }.get(node.type, "class")
    methods: List[AstCodeFunction] = []
    if kind == "class":
        methods = _class_methods(node)
    return AstCodeClass(
        name=_decl_name(node) or "<anonymous>",
        start_line=_line(node),
        end_line=node.end_point[0] + 1,
        methods=methods,
        base_classes=_class_bases(node, kind),
        kind=kind,
    )


def _class_methods(node) -> List[AstCodeFunction]:
    """收集类体里的方法定义（含 constructor / static / async / getter / setter）。

    只取 class_body 的直接子节点：嵌套类/对象字面量里的同名方法不冒领。
    同一类里 getter/setter 成对出现、或方法名重复时，解析层照实收两条；
    id 去歧义交给建图层（_ast_method_ids），不在这里丢声明。
    """
    out: List[AstCodeFunction] = []
    for child in node.children:
        if child.type != "class_body":
            continue
        for member in child.children:
            if member.type != "method_definition":
                continue
            fn = _function_from(member)
            fn.is_method = True
            fn.parent_class = _decl_name(node)
            out.append(fn)
    return out


def _class_bases(node, kind: str) -> List[str]:
    """基类名：class 取 extends/implements，interface 取 extends。

    只取子句里真正的类型引用（identifier / type_identifier / member_expression），
    不把泛型参数（`Base<Foo>` 里的 Foo）误当基类。
    """
    def _refs(container) -> List[str]:
        out: List[str] = []
        for sub in container.children:
            if sub.type in ("identifier", "type_identifier", "member_expression"):
                out.append(_text(sub))
            elif sub.type == "generic_type":
                # generic_type 的第一个类型标识符才是被继承/实现的类型
                for g in sub.children:
                    if g.type in ("type_identifier", "identifier", "member_expression"):
                        out.append(_text(g))
                        break
        return out

    bases: List[str] = []
    for child in node.children:
        if kind == "interface" and child.type == "extends_type_clause":
            bases.extend(_refs(child))
        elif kind == "class" and child.type == "class_heritage":
            for clause in child.children:
                if clause.type in ("extends_clause", "implements_clause"):
                    bases.extend(_refs(clause))
    deduped: List[str] = []
    for b in bases:
        if b and b not in deduped:
            deduped.append(b)
    return deduped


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
