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
import re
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


# 函数边界：用于判断箭头函数是不是“顶层”（不嵌套在另一个函数里）。
_FUNC_NODE_TYPES = (
    "function_declaration",
    "function_expression",
    "arrow_function",
    "method_definition",
    "generator_function",
    "generator_function_declaration",
)

# 箭头函数与声明之间可能夹着的包装节点（类型断言 / as / satisfies / 括号等）。
_VALUE_WRAPPERS = (
    "as_expression",
    "satisfies_expression",
    "parenthesized_expression",
    "non_null_expression",
    "type_assertion",
    "await_expression",
)


def _contains(container, node) -> bool:
    """container 的字节范围是否包含 node（tree-sitter 节点对象按值重建，不能用 is）。"""
    if container is None:
        return False
    return container.start_byte <= node.start_byte and node.end_byte <= container.end_byte


def _inside_function(node) -> bool:
    """node 是否嵌套在另一个函数体内（含方法、函数表达式、箭头函数）。"""
    parent = node.parent
    while parent is not None:
        if parent.type in _FUNC_NODE_TYPES:
            return True
        parent = parent.parent
    return False


def _function_scope_name(node) -> str:
    """函数节点的声明名（局部箭头的作用域限定用）：声明/方法/命名箭头/函数表达式。

    方法名带上所在类名（`A.run`），与图谱里 `method:<类>.<方法>` 的口径一致，
    避免两个类里的同名方法下的局部箭头撞名。匿名函数返回空串。
    """
    kind = node.type
    if kind in ("function_declaration", "generator_function_declaration"):
        for child in node.children:
            if child.type == "identifier":
                return _text(child)
        return ""
    if kind == "method_definition":
        name = ""
        for child in node.children:
            if child.type in ("property_identifier", "identifier", "string"):
                name = _text(child).strip("'\"`")
                break
        if not name:
            return ""
        parent = node.parent
        while parent is not None:
            if parent.type in ("class_declaration", "class"):
                cname = _decl_name(parent)
                return f"{cname}.{name}" if cname else name
            if parent.type in _FUNC_NODE_TYPES:
                break
            parent = parent.parent
        return name
    holder = node.parent
    while holder is not None and holder.type in _VALUE_WRAPPERS:
        holder = holder.parent
    if holder is None:
        return ""
    if holder.type == "variable_declarator":
        target = holder.child_by_field_name("name")
        return _text(target) if target is not None and target.type == "identifier" else ""
    if holder.type == "pair":
        key = holder.child_by_field_name("key")
        if key is not None and key.type in ("property_identifier", "string", "number"):
            return _text(key).strip("'\"`")
        return ""
    if holder.type in ("assignment_expression", "augmented_assignment_expression"):
        left = holder.child_by_field_name("left")
        raw = _text(left).replace(" ", "") if left is not None else ""
        if raw.startswith("exports.") or raw.startswith("module.exports."):
            return _last_ident(raw)
    return ""


def _enclosing_scope_name(node) -> str:
    """局部声明所在的词法作用域前缀：函数体内的箭头 → `outer` / `A.run`。

    从内向外收集**有名**函数段拼成限定名；匿名函数（回调）不贡献名字，继续向
    外层找。一层有名作用域都没有时返回空串，调用方据此放弃入图——避免把匿名
    回调里的局部箭头记成裸名，和模块级同名函数撞 id。
    """
    parts: List[str] = []
    parent = node.parent
    while parent is not None:
        if parent.type in _FUNC_NODE_TYPES:
            segment = _function_scope_name(parent)
            if segment:
                parts.append(segment)
        parent = parent.parent
    return ".".join(reversed(parts))


def _is_exported(node) -> bool:
    """声明是否被 export / module.exports 导出。"""
    parent = node.parent
    while parent is not None:
        if parent.type in _FUNC_NODE_TYPES:
            return False
        if parent.type == "export_statement":
            return True
        if parent.type in ("assignment_expression", "augmented_assignment_expression"):
            left = parent.child_by_field_name("left")
            if left is not None:
                raw = _text(left).replace(" ", "")
                if raw.startswith("module.exports") or raw.startswith("exports."):
                    return True
        if parent.type == "program":
            return False
        parent = parent.parent
    return False


def _decorators(node) -> List[str]:
    """取节点上的装饰器文本（去掉前导 @）：@Get('/x') → Get('/x')。"""
    out: List[str] = []
    for child in node.children:
        if child.type == "decorator":
            text = _text(child).strip()
            out.append(text[1:].strip() if text.startswith("@") else text)
    return out


def _parameters(node) -> List[str]:
    """形参列表：普通函数/方法走 formal_parameters，单参箭头函数直接取标识符。"""
    for child in node.children:
        if child.type == "formal_parameters":
            return [
                _text(p)
                for p in child.children
                if p.type in ("identifier", "required_parameter",
                              "optional_parameter", "rest_pattern")
            ]
    if node.type == "arrow_function":
        for child in node.children:
            if child.type == "identifier":
                return [_text(child)]
    return []


def _object_host(pair_node) -> str:
    """对象属性所在对象字面量的宿主变量名：`const api = { foo: ... }` → api。

    只在对象字面量直接作为顶层变量声明值时返回；嵌套对象/数组不猜宿主，
    避免把 `a.b.foo` 误记成 `b` 的属性。拿不到就返回空串（名字仍取属性名）。
    """
    obj = pair_node.parent
    if obj is None or obj.type != "object":
        return ""
    holder = obj.parent
    while holder is not None and holder.type in _VALUE_WRAPPERS:
        holder = holder.parent
    if holder is None or holder.type != "variable_declarator":
        return ""
    value = holder.child_by_field_name("value")
    if value is None or not _contains(value, obj):
        return ""
    name = holder.child_by_field_name("name")
    if name is None or name.type != "identifier":
        return ""
    return _text(name)


# 路由注册的接收者：app/router/fastify/hono 等；命令注册的接收者：program/cli/yargs 等。
_ROUTE_RECEIVER = re.compile(
    r"(^|\.)(app|application|router|routes|server|api|fastify|hono|plugin|r)$",
    re.IGNORECASE)
_COMMAND_RECEIVER = re.compile(
    r"(program|cli|commander|yargs|oclif|argv|command)", re.IGNORECASE)
_ROUTE_METHODS = {"get", "post", "put", "delete", "patch", "head",
                  "options", "all", "use", "route", "websocket"}
# 路由/应用的构造函数名：express.Router() / new Router() / Fastify() / Hono()。
_ROUTE_CTORS = {"router", "express", "fastify", "hono", "koa",
                "application", "server", "app"}
# require('express') 这类绑定：变量名可能不含 router/app（const svc = require('express')()）。
_REQUIRE_ROUTE = re.compile(
    r"require\(\s*['\"](?:express|koa|koa-router|fastify|hono|@hono/[^'\"]+)['\"]")


def _callee_ctor_name(node) -> str:
    """调用/实例化节点的构造名：express.Router() → Router；new Router() → Router。"""
    if node.type == "call_expression":
        node = node.child_by_field_name("function")
    elif node.type == "new_expression":
        node = node.child_by_field_name("constructor")
    if node is None:
        return ""
    return _last_ident(_text(node)).lower()


def _chain_route(node, bindings) -> bool:
    """调用链上的对象是否属于路由/应用类型（用于链式临时对象）。

    `express.Router()`、`new Router()`、`app.route('/x')`、require 绑定的变量
    都算路由类型；`Promise.all(...)` / `arr.filter(...)` 的对象不是路由，
    必须判负，避免把集合/并发链式调用误登记成路由。
    """
    if node is None:
        return False
    kind = node.type
    if kind in _VALUE_WRAPPERS:
        # 包装节点里可能是表达式 + 类型/关键字（`x as Router`、`<T>x`），
        # 只沿表达式那一支递归，别把类型名当接收者。
        skip = {"(", ")", "as", "satisfies", "!", "type_identifier",
                "generic_type", "predefined_type", "union_type",
                "intersection_type", "type_arguments"}
        for child in node.children:
            if child.type in skip:
                continue
            return _chain_route(child, bindings)
        return False
    if kind == "identifier":
        return _text(node) in bindings or bool(_ROUTE_RECEIVER.search(_text(node)))
    if kind == "member_expression":
        if _ROUTE_RECEIVER.search(_text(node).replace(" ", "")):
            return True
        return _chain_route(node.child_by_field_name("object"), bindings)
    if kind == "call_expression":
        callee = node.child_by_field_name("function")
        if callee is None:
            return False
        if _REQUIRE_ROUTE.search(_text(callee)):
            return True
        if callee.type == "member_expression":
            prop = _last_ident(_text(callee)).lower()
            if prop in _ROUTE_CTORS:
                return True
            # `app.route('/x')` 这类注册调用的返回值仍是路由对象，供后续 `.get()`；
            # 但对象本身必须先是路由类型，`Promise.all()` / `arr.filter()` 不满足。
            if prop in _ROUTE_METHODS:
                return _chain_route(callee.child_by_field_name("object"), bindings)
            return False
        if callee.type == "identifier":
            return _last_ident(_text(callee)).lower() in _ROUTE_CTORS
        return _chain_route(callee, bindings)
    if kind == "new_expression":
        return _callee_ctor_name(node) in _ROUTE_CTORS
    return False


def _route_bindings(root) -> set:
    """本文件里绑定到路由框架的变量名（`require('express')` / `express()` 等）。

    `const svc = require('express')()` 的变量名不在已知接收者名单里，靠声明值
    里的 require 绑定或构造函数名补足，避免只认死名字漏掉别名。
    """
    names = set()
    for node in _walk(root):
        if node.type != "variable_declarator":
            continue
        value = node.child_by_field_name("value")
        name = node.child_by_field_name("name")
        if value is None or name is None or name.type != "identifier":
            continue
        if _REQUIRE_ROUTE.search(_text(value)) or _chain_route(value, set()):
            names.add(_text(name))
    return names


def _registration_kind(callee: str, callee_node=None, bindings=frozenset()) -> str:
    """识别注册式调用：app.get(...) / router.post(...) / program.command(...)。

    接收者既按已知名字识别，也沿调用链推断类型：`express.Router().get(...)`、
    `new Router().post(...)`、`app.route('/x').get(...)` 这类链式临时对象同样
    登记为路由注册点。
    """
    raw = (callee or "").replace("?.", ".").strip()
    parts = [p for p in raw.split(".") if p]
    if len(parts) < 2:
        return ""
    method = parts[-1].lower()
    receiver = ".".join(parts[:-1])
    if method in _ROUTE_METHODS:
        if _ROUTE_RECEIVER.search(receiver):
            return "route"
        if callee_node is not None and callee_node.type == "member_expression":
            if _chain_route(callee_node.child_by_field_name("object"), bindings):
                return "route"
    if method in ("command", "action") and _COMMAND_RECEIVER.search(receiver):
        return "command"
    return ""


def _handler_names(arg) -> List[str]:
    """从注册调用的参数里取函数名（identifier / obj.method / 数组 / 包装器）。"""
    if arg is None:
        return []
    if arg.type in ("identifier", "member_expression"):
        return [_text(arg)]
    if arg.type == "array":
        out: List[str] = []
        for child in arg.children:
            if child.type in ("[", "]", ","):
                continue
            out.extend(_handler_names(child))
        return out
    if arg.type == "call_expression":
        # asyncHandler(handler) 这类包装：只取内层函数型实参，不把路由字符串当函数名。
        args = arg.child_by_field_name("arguments")
        out: List[str] = []
        if args is not None:
            for child in args.children:
                if child.type in ("identifier", "member_expression", "array"):
                    out.extend(_handler_names(child))
        return out
    return []


def _registrations_from_call(node, bindings=frozenset()) -> List[tuple]:
    """注册式调用 → [(处理函数名, 注册类型)]；不是注册调用就返回空。"""
    callee = node.child_by_field_name("function")
    if callee is None:
        return []
    kind = _registration_kind(_text(callee), callee, bindings)
    if not kind:
        return []
    args = node.child_by_field_name("arguments")
    if args is None:
        return []
    out: List[tuple] = []
    for child in args.children:
        if child.type in ("(", ")", ",", "comment", "string", "template_string"):
            continue
        for name in _handler_names(child):
            if name:
                out.append((name, kind))
    return out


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

    registrations: List[tuple] = []
    route_bindings = _route_bindings(tree.root_node)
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
        elif kind == "arrow_function":
            # 只收“有名字”的顶层箭头：const foo = () => ... / { foo: () => ... }
            # / export default () => ...；匿名回调和函数体内的箭头不进图。
            fn = _arrow_function_from(node)
            if fn is not None:
                result.functions.append(fn)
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
            registrations.extend(_registrations_from_call(node, route_bindings))

    # 注册式调用 → 处理函数标记（app.get('/x', handler) / program.command(...)）。
    # 只标记本文件里确实声明的函数/对象属性箭头，不按裸名跨模块猜。
    if registrations:
        by_name: dict = {}
        for name, register_kind in registrations:
            by_name.setdefault(name, [])
            if register_kind not in by_name[name]:
                by_name[name].append(register_kind)
        declared = list(result.functions)
        for cls in result.classes:
            declared.extend(cls.methods)
        for func in declared:
            keys = [func.name]
            host = getattr(func, "object_host", "") or ""
            if host:
                keys.append(f"{host}.{func.name}")
            for key in keys:
                for register_kind in by_name.get(key, []):
                    if register_kind not in func.registrations:
                        func.registrations.append(register_kind)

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


def _function_from(node, name: Optional[str] = None,
                   object_host: str = "") -> AstCodeFunction:
    if name is None:
        for child in node.children:
            if child.type in ("identifier", "property_identifier"):
                name = _text(child)
                break
            # 字符串键方法：zod v3 的 `"~validate"(data)` 是协议方法，不能丢成
            # <anonymous>（匿名节点不进图，288 份声明会少 1 个）。
            if child.type == "string":
                name = _text(child).strip("'\"`")
                break
    return AstCodeFunction(
        name=name or "<anonymous>",
        start_line=_line(node),
        end_line=node.end_point[0] + 1,
        parameters=_parameters(node),
        code=_text(node)[:2000],
        decorators=_decorators(node),
        exported=_is_exported(node) if node.type != "method_definition" else False,
        object_host=object_host,
    )


def _arrow_function_from(node) -> Optional[AstCodeFunction]:
    """把有名字的箭头函数转成函数实体；匿名回调返回 None。

    名字来源与优先级（越靠内越先命中）：
      1. `const/let/var foo = () => ...` → 声明名 foo；
      2. `{ foo: () => ... }` → 属性名 foo（宿主变量名另存 object_host，
         用于把 `obj.foo()` 精确连到这条函数）；
      3. `exports.foo = () => ...` / `module.exports.foo = ...` → 属性名 foo；
      4. `export default () => ...` → 兜底名 default。

    函数体内的局部命名箭头（`const inner = () => ...`）也进图，名字带父作用域
    限定（`outer.inner` / `A.run.inner`），避免不同函数的同名 `inner` 互相覆盖；
    同名仍由建图层按行号去歧义。`arr.map(x => x)` 这类纯匿名回调、以及函数体内
    的对象属性箭头（没有稳定的宿主索引）仍不进图，也不伪造 `<anonymous>` 节点。
    """
    inside = _inside_function(node)
    name = ""
    host = ""
    cur = node
    parent = node.parent
    while parent is not None:
        if parent.type in _FUNC_NODE_TYPES:
            return None
        # 只允许“声明值 / 对象属性值 / export default”这条窄路径；
        # 夹在调用参数、数组、二元表达式里的箭头是匿名回调，不能借外层变量名入图。
        if parent.type in _VALUE_WRAPPERS:
            cur = parent
            parent = parent.parent
            continue
        if parent.type == "variable_declarator":
            value = parent.child_by_field_name("value")
            if _contains(value, cur):
                target = parent.child_by_field_name("name")
                if target is not None and target.type == "identifier":
                    name = _text(target)
                break
            return None
        if parent.type == "pair":
            # 局部对象属性箭头：函数体内没有模块级宿主变量，收进来会与
            # `obj.foo()` 的宿主索引口径冲突，继续不入图。
            if inside:
                return None
            value = parent.child_by_field_name("value")
            if _contains(value, cur):
                key = parent.child_by_field_name("key")
                if key is not None and key.type in ("property_identifier", "string", "number"):
                    name = _text(key).strip("'\"`")
                    host = _object_host(parent)
                break
            return None
        if parent.type in ("assignment_expression", "augmented_assignment_expression"):
            right = parent.child_by_field_name("right")
            if _contains(right, cur):
                left = parent.child_by_field_name("left")
                raw = _text(left).replace(" ", "") if left is not None else ""
                # 只认导出式属性赋值，避免把任意 obj.foo = () => {} 当函数实体。
                if not inside and (raw.startswith("exports.") or
                                   raw.startswith("module.exports.")):
                    name = _last_ident(raw)
                break
            return None
        if parent.type == "public_field_definition":
            # 类字段箭头是类成员，不在“顶层箭头”范围内。
            return None
        if parent.type == "export_statement":
            has_default = any(child.type == "default" for child in parent.children)
            if has_default and not inside:
                name = "default"
            break
        # 其余父节点（call_expression / array / binary_expression /
        # expression_statement / program 等）说明箭头不是被命名的值。
        return None
    if not name:
        return None
    if inside:
        prefix = _enclosing_scope_name(node)
        if not prefix:
            # 只有匿名回调包裹时无法给出稳定限定名，宁可不入图，也不占裸名。
            return None
        name = f"{prefix}.{name}"
    return _function_from(node, name=name, object_host=host)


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
        decorators=_decorators(node),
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
