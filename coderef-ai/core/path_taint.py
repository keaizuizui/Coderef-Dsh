# -*- coding: utf-8 -*-
"""轻量路径穿越污点判定（PATH-TAINT）

判据从「有动态段 + 有 IO sink」升级为「不可信源是否可达 IO 汇」：

- 源：HTTP 请求参数/体/头/query、argv、环境变量、上传文件名、被读文件内容；
- 传播：赋值、f-string/拼接、os.path.join / path.join / resolve、同文件函数传参
  1–2 跳；给了跨模块事实时再沿 import 图做 1–2 跳（见 path_taint_cross）；
- 汇：open / Path.* / os.remove|rename / shutil.* / send_file / readFile|writeFile。

分级四态：
- high：源到汇可达，中间无白名单校验（basename、resolve 后前缀校验、固定枚举），
  或跨模块 1 跳直达汇；
- medium：跨模块 2 跳才到达汇（中间多一层转发）；
- low：有校验，或动态段无法证明来自不可信源（写明理由；跨模块已尝试但未证时
  另注「跨模块未证」）；
- 不报：纯静态拼接、算术除法（`a / b` 不是路径拼接）。

被 asa_scan 的 AST 扫描与 SEC-PT 正则精炼共用：前者拿逐行结论，
后者按同一份结论决定保留 high / 降 low / 丢弃静态命中。
"""

import ast
import re
from dataclasses import dataclass, field
from typing import Dict, Iterable, List, Optional, Set, Tuple

HIGH = "high"
MEDIUM = "medium"
LOW = "low"
DROP = "drop"

# 分级次序：跨模块 1 跳直达汇为 high，2 跳为 medium，校验/未证为 low。
_RANK = {HIGH: 3, MEDIUM: 2, LOW: 1, DROP: 0}

# 源描述：按优先级排列，先命中的作为降级/升级理由里的来源说明。
_PY_SOURCE_PATTERNS = (
    (re.compile(r"\brequest\.(?:args|form|json|values|headers|cookies|data|files|"
                r"get_json|get_data|query_string|view_args|path_params|query_params)\b"),
     "HTTP 请求参数/体/头"),
    (re.compile(r"\brequest\.(?:GET|POST|FILES|META|COOKIES|body|query_params)\b"),
     "HTTP 请求参数/体/头"),
    (re.compile(r"\bsys\.argv\b"), "命令行参数 sys.argv"),
    (re.compile(r"\bos\.environ\b|\bos\.getenv\s*\(|\benviron\.get\s*\("),
     "环境变量"),
    (re.compile(r"\.filename\b|\boriginalname\b"), "上传文件名"),
    (re.compile(r"\bsys\.stdin\b|\bprocess\.stdin\b"), "标准输入"),
)

# process.env 作为「配置根目录」与 HTTP/argv 等外部输入分级不同（issue #19）：
# 能改进程环境变量的本地用户已能控制进程配置，单独来自 env 的路径段不判 high。
_JS_ENV_LABEL = "环境变量配置根目录（process.env）"

_JS_SOURCE_PATTERNS = (
    (re.compile(r"\breq(?:uest)?\.(?:query|params|body|headers|cookies|files|file)\b"),
     "HTTP 请求参数/体/头"),
    (re.compile(r"\bctx\.(?:query|params|request\.body|request\.query)\b"),
     "HTTP 请求参数/体"),
    (re.compile(r"\bevent\.body\b|\bevent\.queryStringParameters\b"),
     "HTTP 请求体"),
    (re.compile(r"\bprocess\.argv\b"), "进程参数 process.argv"),
    (re.compile(r"\bprocess\.env\b"), _JS_ENV_LABEL),
    (re.compile(r"\.filename\b|\boriginalname\b"), "上传文件名"),
)

# 读取文件内容即不可信源：句柄 .read() 或 Node fs 读文件。
_READ_CONTENT_RE = re.compile(
    r"\.(?:read|read_text|read_bytes|readlines)\s*\(|"
    r"\b(?:readFileSync|readFile)\s*\(")

# 归一化/白名单校验：出现在路径表达式内即视为已剥离穿越段。
# basename / secure_filename 剥离目录段；os.fsdecode 只做字节→str，不剥离 `..`，
# 因此**不算**净化点——单用 fsdecode 后接 open 仍按未净化处理。
_EXPR_SANITIZER_RE = re.compile(
    r"(?:\b(?:os\.path|posixpath|ntpath)\.basename|(?<![\w.])basename|"
    r"\bsecure_filename|\bsafe_join|\bsanitize_filename|\bsanitizeFilename)\s*\("
    r"|\bPath\s*\([^)]*\)\s*\.\s*name\b"
    r"|\b[A-Za-z_$][\w$]*\.basename\s*\(",
    re.IGNORECASE,
)

# 函数内白名单校验：resolve/abspath 后前缀比对、is_relative_to / relative_to、
# commonpath、拒绝 ..、固定枚举、正则全匹配。仅当校验行早于汇时生效。
# startswith/relative_to 的接收者常是调用结果（os.path.realpath(p).startswith(...)），
# 因此不能要求 `.` 前是裸标识符，允许 `)`/`]` 结尾。
_CHECK_RES = (
    (re.compile(r"(?:[A-Za-z_][\w]*|\)|\])\s*\.\s*startswith\s*\("),
     "前缀校验（startswith）"),
    (re.compile(r"(?:[A-Za-z_][\w]*|\)|\])\s*\.\s*is_relative_to\s*\("),
     "前缀校验（is_relative_to）"),
    (re.compile(r"(?:[A-Za-z_][\w]*|\)|\])\s*\.\s*relative_to\s*\("),
     "前缀校验（relative_to）"),
    (re.compile(r"commonpath\s*\(\s*\[?\s*[^,\]]*,\s*([A-Za-z_][\w]*)"), "commonpath 根校验"),
    (re.compile(r"['\"]\.\.['\"]\s+in\s+([A-Za-z_][\w]*)"), "拒绝 .. 段"),
    (re.compile(r"([A-Za-z_][\w]*)\s+(?:not\s+)?in\s+(?:\{[^}]*\}|\([^)]*\)|[A-Z][A-Z0-9_]*)"),
     "固定枚举白名单"),
    (re.compile(r"re\.(?:fullmatch|match)\s*\([^,]+,\s*([A-Za-z_][\w]*)"), "正则白名单"),
)

_PY_SINK_ATTRS = {
    "remove": 0, "unlink": 0, "rmdir": 0, "rename": 0, "replace": 0,
    "makedirs": 0, "removedirs": 0,
}
_PY_PATH_METHODS = {"open", "read_text", "write_text", "read_bytes", "write_bytes"}
_SHUTIL_PATH_CALLS = {
    "copy", "copy2", "copyfile", "copytree", "move", "rmtree",
    "make_archive", "unpack_archive",
}

_JS_SINK_RE = re.compile(
    r"\b(?:fs\.)?(?:readFileSync|readFile|writeFileSync|writeFile|"
    r"createReadStream|createWriteStream|appendFileSync|rmSync|unlinkSync|renameSync)\s*\("
    r"|\.sendFile\s*\(|\bsendFile\s*\(",
    re.IGNORECASE,
)
_JS_JOIN_RE = re.compile(r"\bpath\.(?:join|resolve|normalize)\s*\(", re.IGNORECASE)

_STATIC_WORDS = {
    "os", "path", "sys", "io", "shutil", "self", "cls", "None", "True", "False",
    "str", "int", "float", "bool", "list", "dict", "set", "tuple", "len", "open",
    "Path", "PurePath", "PosixPath", "WindowsPath", "fs", "require", "process",
    "console", "module", "exports", "__dirname", "__filename", "import_meta",
}

# JS 里结果仍属静态根/静态计算的调用名；其余未知调用一律按来源未证处理。
_JS_STATIC_CALLS = {
    "join", "resolve", "dirname", "basename", "normalize", "fileURLToPath",
    "mkdtempSync", "tmpdir", "cwd", "process", "realpathSync", "normalize",
}


@dataclass
class PathTaintFinding:
    """一行路径污点结论。severity 为 high/low，detail 直接进报告。"""

    line: int
    severity: str
    detail: str
    source: str = ""
    sink: str = ""


@dataclass
class PathTaintResult:
    """单文件分析结果：findings 给 AST 层，line_verdicts 给正则精炼层。"""

    findings: List[PathTaintFinding] = field(default_factory=list)
    line_verdicts: Dict[int, Tuple[str, str]] = field(default_factory=dict)
    parsed: bool = True

    def verdict(self, line: int) -> Optional[Tuple[str, str]]:
        return self.line_verdicts.get(line)


@dataclass
class _Prov:
    """表达式可信度：tainted 与 sanitized 可同时为真（已校验的污点）。"""

    tainted: bool = False
    sanitized: str = ""
    unknown: bool = False
    static: bool = True
    sources: Set[str] = field(default_factory=set)


def _merge(provs: Iterable[_Prov]) -> _Prov:
    out = _Prov()
    any_expr = False
    for p in provs:
        any_expr = True
        out.tainted = out.tainted or p.tainted
        out.unknown = out.unknown or p.unknown
        out.sources |= p.sources
        if p.sanitized and not out.sanitized:
            out.sanitized = p.sanitized
        if not p.static:
            out.static = False
        if p.tainted or p.unknown:
            out.static = False
    if not any_expr:
        out.static = True
    return out


def _unparse(node) -> str:
    try:
        return ast.unparse(node)
    except Exception:  # noqa: BLE001 —— 反解析失败时按空串处理，不影响其余行
        return ""


def _source_label(text: str, patterns) -> str:
    for pattern, label in patterns:
        if pattern.search(text):
            return label
    return ""


def _is_static_name(name: str) -> bool:
    if name in _STATIC_WORDS:
        return True
    if name in ("__file__", "__name__", "__package__"):
        return True
    # 全大写常量按静态处理；若其赋值来自污点源，污点表优先于此处。
    return bool(re.fullmatch(r"_*[A-Z][A-Z0-9_]*", name))


class _PyTaint:
    """Python AST 级轻量污点分析（同文件 1–2 跳 + 可选跨模块 1–2 跳）。"""

    def __init__(self, content: str, cross=None, analyze: bool = True):
        self.content = content
        self.lines = content.splitlines()
        self.cross = cross
        self.tree = None
        self.parse_error = False
        try:
            self.tree = ast.parse(content)
        except SyntaxError:
            self.parse_error = True
        self.scope_of: Dict[int, int] = {}
        self.scopes: List[dict] = []
        self.funcs: Dict[str, List[Tuple[int, ast.AST]]] = {}
        self.calls: List[Tuple[int, ast.Call]] = []
        self.taint: Dict[Tuple[int, str], str] = {}
        self.param_taint: Set[Tuple[int, str]] = set()
        self.param_static: Set[Tuple[int, str]] = set()
        self.param_votes: Dict[Tuple[int, str], List[bool]] = {}
        self.attr_taint: Dict[str, str] = {}
        self.sanitized: Dict[Tuple[int, str], int] = {}
        self.class_names: Set[str] = set()
        self._seen_names: Set[Tuple[int, str]] = set()
        self.result = PathTaintResult(parsed=not self.parse_error)
        if self.tree is not None:
            self._build_scopes()
            self._collect()
            self._collect_sanitizers()
            self._fixpoint()
            # 摘要模式（跨模块建摘要时）只需要作用域/污点表/汇参数提取，
            # 逐行结论不参与，跳过扫描可省下整轮 AST 遍历。
            if analyze:
                self._scan_sinks()
                self._scan_constructions()
                self._scan_cross_calls()

    # ─── 作用域与符号收集 ───

    def _new_scope(self, kind: str, node) -> int:
        self.scopes.append({"kind": kind, "node": node, "parent": None,
                            "assigns": {}, "params": {}, "loops": {}})
        return len(self.scopes) - 1

    def _build_scopes(self):
        root = self._new_scope("module", self.tree)

        def visit(node, sid):
            for child in ast.iter_child_nodes(node):
                if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    ns = self._new_scope("function", child)
                    self.scopes[ns]["parent"] = sid
                    args = list(getattr(child.args, "posonlyargs", [])) + list(child.args.args)
                    for idx, a in enumerate(args):
                        self.scopes[ns]["params"][a.arg] = idx
                    for a in child.args.kwonlyargs:
                        self.scopes[ns]["params"][a.arg] = -1
                    self.scope_of[id(child)] = ns
                    self.funcs.setdefault(child.name, []).append((ns, child))
                    visit(child, ns)
                elif isinstance(child, ast.ClassDef):
                    ns = self._new_scope("class", child)
                    self.scopes[ns]["parent"] = sid
                    self.scope_of[id(child)] = ns
                    self.class_names.add(child.name)
                    visit(child, ns)
                else:
                    self.scope_of[id(child)] = sid
                    visit(child, sid)

        visit(self.tree, root)

    def _iter_scope_nodes(self, sid: int):
        for node in ast.walk(self.scopes[sid]["node"]):
            if self.scope_of.get(id(node)) == sid:
                yield node

    def _collect(self):
        for sid in range(len(self.scopes)):
            sc = self.scopes[sid]
            for node in self._iter_scope_nodes(sid):
                if isinstance(node, ast.Assign):
                    for target in node.targets:
                        self._record_target(sid, target, node.value, node.lineno)
                elif isinstance(node, ast.AnnAssign) and node.value is not None:
                    self._record_target(sid, node.target, node.value, node.lineno)
                elif isinstance(node, ast.AugAssign):
                    value = ast.BinOp(left=node.target, op=ast.Add(), right=node.value)
                    self._record_target(sid, node.target, value, node.lineno)
                elif isinstance(node, ast.NamedExpr):
                    self._record_target(sid, node.target, node.value, node.lineno)
                elif isinstance(node, (ast.For, ast.AsyncFor)):
                    names = [n.id for n in ast.walk(node.target) if isinstance(n, ast.Name)]
                    for name in names:
                        sc["loops"].setdefault(name, []).append(node.iter)
                elif isinstance(node, ast.withitem) and node.optional_vars is not None:
                    self._record_target(
                        sid, node.optional_vars, node.context_expr,
                        getattr(node.context_expr, "lineno", 0))
                elif isinstance(node, ast.Call):
                    self.calls.append((sid, node))

    def _record_target(self, sid: int, target, value, line: int):
        if isinstance(target, ast.Name):
            self.scopes[sid]["assigns"].setdefault(target.id, []).append((value, line))
        elif isinstance(target, ast.Attribute):
            # self.path = request.args["f"]：按属性名记录，供 self.path 传播。
            self.scopes[sid]["assigns"].setdefault("." + target.attr, []).append((value, line))
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                self._record_target(sid, elt, value, line)

    # ─── 白名单校验 ───

    def _collect_sanitizers(self):
        for sid in range(len(self.scopes)):
            for node in self._iter_scope_nodes(sid):
                # Expr：`p.relative_to(root)` 这类「调用即校验、越界抛异常」的写法
                # 通常是独立语句（try/except 内），不包在 if 条件里。
                if not isinstance(node, (ast.If, ast.While, ast.Assert,
                                         ast.Compare, ast.Expr)):
                    continue
                # 裸字符串语句（模块/函数 docstring）不是校验代码。
                if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
                    continue
                text = _unparse(node)
                if not text:
                    continue
                for pattern, _reason in _CHECK_RES:
                    if not pattern.search(text):
                        continue
                    # 只要条件里出现前缀/枚举/正则校验，就把条件中引用的变量都视为
                    # 已校验：`os.path.abspath(p).startswith(root)` 的 p 在 startswith
                    # 的实参表达式内部，单靠 group(1) 取不到。
                    code = re.sub(r"\"(?:\\.|[^\"])*\"|'(?:\\.|[^'])*'", " ", text)
                    names = set(re.findall(r"[A-Za-z_][\w]*", code))
                    line = getattr(node, "lineno", 0)
                    for name in names:
                        if name in _STATIC_WORDS:
                            continue
                        prev = self.sanitized.get((sid, name))
                        if prev is None or line < prev:
                            self.sanitized[(sid, name)] = line

    # ─── 污点传播 ───

    def _fixpoint(self):
        # 路由处理函数的参数来自 URL 路径，按不可信源处理（Flask/FastAPI 常见形态）。
        for name, defs in self.funcs.items():
            for sid, node in defs:
                deco = " ".join(_unparse(d) for d in getattr(node, "decorator_list", []))
                if re.search(r"\b(?:route|get|post|put|delete|patch|api_route)\s*\(", deco):
                    for p in self.scopes[sid]["params"]:
                        if p not in ("self", "cls", "request"):
                            self.param_taint.add((sid, p))
                            self.taint[(sid, p)] = "HTTP 路由路径参数"

        # 迭代 3 轮：初始赋值 + 最多 2 跳函数传参，与「限 1–2 跳」口径一致。
        for _ in range(3):
            changed = False
            # 赋值传播
            for sid in range(len(self.scopes)):
                for name, assigns in self.scopes[sid]["assigns"].items():
                    for value, _line in assigns:
                        prov = self._prov(value, sid)
                        if prov.tainted:
                            key = (sid, name)
                            if key not in self.taint:
                                self.taint[key] = "、".join(sorted(prov.sources)) or "不可信输入"
                                changed = True
            # for 循环变量传播
            for sid in range(len(self.scopes)):
                for name, iters in self.scopes[sid]["loops"].items():
                    for it in iters:
                        if self._prov(it, sid).tainted:
                            key = (sid, name)
                            if key not in self.taint:
                                self.taint[key] = "不可信集合元素"
                                changed = True
            # 函数传参传播（含 self/cls 方法调用，按函数名匹配同文件定义）
            for sid, call in self.calls:
                callee = call.func
                if isinstance(callee, ast.Name):
                    name = callee.id
                elif isinstance(callee, ast.Attribute):
                    base = _unparse(callee.value)
                    # 只认真实本地方法：self.foo / cls.foo / ClassName.foo。
                    # ast.parse / parser.parse 这类外部对象的同名方法不能按
                    # 本地 parse() 的形参传播，否则会把文件内容误灌进路径参数。
                    if base not in ("self", "cls") and base not in self.class_names:
                        continue
                    name = callee.attr
                else:
                    continue
                if not name or name not in self.funcs:
                    continue
                args = list(call.args)
                kwargs = {k.arg: k.value for k in call.keywords if k.arg}
                for tsid, fnode in self.funcs[name]:
                    params = list(getattr(fnode.args, "posonlyargs", [])) + list(fnode.args.args)
                    if params and params[0].arg in ("self", "cls"):
                        params = params[1:]
                    bound: Dict[str, ast.AST] = {}
                    for idx, p in enumerate(params):
                        if idx < len(args):
                            bound[p.arg] = args[idx]
                        elif p.arg in kwargs:
                            bound[p.arg] = kwargs[p.arg]
                    for pname, expr in bound.items():
                        key = (tsid, pname)
                        prov = self._prov(expr, sid)
                        if prov.tainted:
                            if key not in self.param_taint:
                                self.param_taint.add(key)
                                self.taint[key] = "、".join(sorted(prov.sources)) or "不可信输入"
                                changed = True
                        elif prov.static and not prov.unknown:
                            self.param_votes.setdefault(key, []).append(True)
                        else:
                            self.param_votes.setdefault(key, []).append(False)
            for key, votes in self.param_votes.items():
                if votes and all(votes) and key not in self.param_taint:
                    if key not in self.param_static:
                        self.param_static.add(key)
                        changed = True
            if not changed:
                break

    def _lookup_assign(self, sid: int, name: str, line: int = 10 ** 9):
        """当前作用域优先，再向父作用域找最后一次赋值；返回 (expr, scope_id)。"""
        cur: Optional[int] = sid
        while cur is not None:
            assigns = self.scopes[cur]["assigns"].get(name) or []
            before = [(v, ln) for v, ln in assigns if ln <= line]
            if before:
                return before[-1][0], cur
            cur = self.scopes[cur]["parent"]
        return None, sid

    def _prov(self, expr, sid: int, depth: int = 0) -> _Prov:
        if expr is None or depth > 12:
            return _Prov()
        text = _unparse(expr)
        # 归一化调用优先于源判定：basename(request.args["f"]) 已被剥离穿越段，
        # 不能因为实参里出现 request 就重新判成未校验污点。
        if isinstance(expr, ast.Call) and (
                _EXPR_SANITIZER_RE.search(text) or self._cross_call_known(expr)):
            return self._call_prov(expr, sid, depth)
        # 复合表达式里若含归一化调用（如 Path(x) / Path(f).name），不能因文本里
        # 出现 request 就整段判污点；交给结构分支逐段传播后再判是否已校验。
        if not _EXPR_SANITIZER_RE.search(text):
            label = _source_label(text, _PY_SOURCE_PATTERNS)
            if label:
                return _Prov(tainted=True, static=False, sources={label})
        if isinstance(expr, ast.Constant):
            return _Prov()
        if isinstance(expr, ast.Name):
            name = expr.id
            key = (sid, name)
            if key in self.taint:
                return _Prov(tainted=True, static=False, sources={self.taint[key]})
            if name in self.scopes[sid]["params"]:
                if key in self.param_taint:
                    return _Prov(tainted=True, static=False,
                                 sources={self.taint.get(key, "不可信输入")})
                if key in self.param_static:
                    return _Prov()
                return _Prov(unknown=True, static=False)
            if _is_static_name(name):
                return _Prov()
            assigned, asid = self._lookup_assign(sid, name)
            if assigned is not None and (asid, name) not in self._seen_names:
                self._seen_names.add((asid, name))
                try:
                    return self._prov(assigned, asid, depth + 1)
                finally:
                    self._seen_names.discard((asid, name))
            return _Prov(unknown=True, static=False)
        if isinstance(expr, ast.Attribute):
            attr = expr.attr
            # Path(user_input).name / file.name：取末段即归一化，穿越段已剥离。
            if attr == "name" and _EXPR_SANITIZER_RE.search(text):
                inner = self._prov(expr.value, sid, depth + 1)
                if inner.tainted:
                    return _Prov(tainted=True, static=False,
                                 sanitized="Path.name 归一化", sources=inner.sources)
                return _Prov(static=inner.static and not inner.unknown,
                             unknown=inner.unknown)
            if attr in self.attr_taint:
                return _Prov(tainted=True, static=False, sources={self.attr_taint[attr]})
            # self.xxx / obj.cfg：工具配置/根路径按静态属性处理（与旧 SEC-PT 口径一致）。
            return _Prov(tainted=".filename" in text or "originalname" in text,
                         static=".filename" not in text and "originalname" not in text,
                         sources={"上传文件名"} if ("filename" in text or "originalname" in text) else set())
        if isinstance(expr, ast.Subscript):
            base = self._prov(expr.value, sid, depth + 1)
            if base.tainted:
                return base
            return _merge([base])
        if isinstance(expr, ast.JoinedStr):
            return _merge([self._prov(v.value, sid, depth + 1)
                           if isinstance(v, ast.FormattedValue) else _Prov()
                           for v in expr.values])
        if isinstance(expr, ast.BinOp):
            if isinstance(expr.op, ast.Div) and isinstance(expr.left, ast.Call):
                return self._join_prov([expr.left, expr.right], sid, depth)
            return _merge([self._prov(expr.left, sid, depth + 1),
                           self._prov(expr.right, sid, depth + 1)])
        if isinstance(expr, ast.IfExp):
            return _merge([self._prov(expr.body, sid, depth + 1),
                           self._prov(expr.orelse, sid, depth + 1)])
        if isinstance(expr, (ast.List, ast.Tuple, ast.Set)):
            return _merge([self._prov(e, sid, depth + 1) for e in expr.elts])
        if isinstance(expr, ast.Dict):
            return _merge([self._prov(v, sid, depth + 1) for v in expr.values])
        if isinstance(expr, ast.Call):
            return self._call_prov(expr, sid, depth)
        if isinstance(expr, (ast.Starred, ast.Await)):
            return self._prov(expr.value, sid, depth + 1)
        return _Prov(unknown=True, static=False)

    def _call_prov(self, expr: ast.Call, sid: int, depth: int) -> _Prov:
        text = _unparse(expr)
        if self.cross is not None and self._callee_key(expr) in (
                getattr(self.cross, "returns_sanitized", None) or ()):
            inner = _merge([self._prov(a, sid, depth + 1) for a in expr.args])
            return _Prov(tainted=inner.tainted, static=False,
                         unknown=inner.unknown,
                         sanitized="跨模块净化（返回值已归一化）",
                         sources=inner.sources)
        if _EXPR_SANITIZER_RE.search(text):
            inner = _merge([self._prov(a, sid, depth + 1) for a in expr.args])
            if inner.tainted:
                return _Prov(tainted=True, static=False, sanitized="basename/白名单归一化",
                             sources=inner.sources)
            # 来源未证但已归一化：跨模块摘要必须把这类形参排除在「直达汇」之外，
            # 否则 `sanitized_read(root, name)` 仍会被当成未校验汇。
            return _Prov(static=inner.static and not inner.unknown,
                         unknown=inner.unknown,
                         sanitized="basename/白名单归一化" if inner.unknown else "")
        # 文本级源判定只看**接收者**（request.get_json / os.environ.get / sys.stdin.read），
        # 不再扫描整段实参：否则 read_report(root, safe_name_for(request.args['f']))
        # 这类「实参已被净化」的调用会被整段判污点。
        recv = _unparse(expr.func.value) if isinstance(expr.func, ast.Attribute) else ""
        label = _source_label(recv, _PY_SOURCE_PATTERNS) if recv else ""
        if label:
            return _Prov(tainted=True, static=False, sources={label})
        if _READ_CONTENT_RE.search(text):
            return _Prov(tainted=True, static=False, sources={"被读取文件的内容"})
        # 语法解析产物不是路径段：`ast.parse(content)` 之后遍历/取名字再拼路径，
        # 属于「解析源码结构」，与「文件内容直接当路径」不是一回事。否则任何
        # 读取源码再写报告的工具都会把自身扫成 high。
        func0 = expr.func
        if isinstance(func0, ast.Attribute) and _unparse(func0.value) == "ast" \
                and func0.attr in ("parse", "walk", "literal_eval"):
            return _Prov()
        # 跨模块返回值：被引模块的函数直接返回不可信源，或把形参原样返回且该
        # 实参本身已污点。
        if self.cross is not None:
            key = self._callee_key(expr)
            label = (getattr(self.cross, "taint_returns", None) or {}).get(key)
            if label:
                return _Prov(tainted=True, static=False, sources={label})
            forwarded = (getattr(self.cross, "returns_param_idx", None) or {}).get(key)
            if forwarded:
                for idx in sorted(forwarded):
                    if idx < len(expr.args):
                        p = self._prov(expr.args[idx], sid, depth + 1)
                        if p.tainted and not p.sanitized:
                            return _Prov(tainted=True, static=False,
                                         sources={f"跨模块返回值（{key}）"})
        func = expr.func
        fname = func.id if isinstance(func, ast.Name) else (
            func.attr if isinstance(func, ast.Attribute) else "")
        base = _unparse(func.value) if isinstance(func, ast.Attribute) else ""
        path_join = (
            (fname == "join" and (not base or base in
                                 ("os.path", "path", "posixpath", "ntpath")))
            or fname == "joinpath"
            or (fname in ("resolve", "realpath", "abspath", "normalize")
                and base in ("os.path", "path", "posixpath", "ntpath"))
            or (fname == "resolve" and bool(expr.args))
        )
        # os.path.join / path.join / resolve / realpath / abspath 按路径拼接传播。
        if path_join:
            if fname == "joinpath" and isinstance(func, ast.Attribute):
                return self._join_prov([func.value] + list(expr.args), sid, depth)
            return self._join_prov(list(expr.args), sid, depth)
        if fname == "resolve" and isinstance(func, ast.Attribute):
            return self._prov(func.value, sid, depth + 1)
        if fname in ("Path", "PurePath", "PosixPath", "WindowsPath"):
            if len(expr.args) == 1:
                return self._prov(expr.args[0], sid, depth + 1)
            return self._join_prov(list(expr.args), sid, depth)
        return _merge([self._prov(a, sid, depth + 1) for a in expr.args])

    def _join_prov(self, args: List[ast.AST], sid: int, depth: int) -> _Prov:
        """join 的首参是目录根：仅直接污点才计入；纯未知参数视为可信根。

        这保留了 `os.path.join(project_path, ".coderef", "x.json")` 不报的口径，
        同时 `os.path.join(request.args["dir"], "x")` 仍因源在首参而判污点。
        """
        if not args:
            return _Prov()
        head = self._prov(args[0], sid, depth + 1)
        segments = args[1:]
        if not segments:
            return head
        seg_provs = [self._prov(a, sid, depth + 1) for a in segments]
        out = _merge(seg_provs)
        if head.tainted:
            out.tainted = True
            out.static = False
            out.sources |= head.sources
        if head.sanitized and not out.sanitized:
            out.sanitized = head.sanitized
        if out.tainted and not out.sanitized:
            # 表达式内归一化也算已校验
            text = " ".join(_unparse(a) for a in args)
            if _EXPR_SANITIZER_RE.search(text):
                out.sanitized = "basename/白名单归一化"
        return out

    # ─── 汇与路径构造 ───

    def _record(self, line: int, severity: str, detail: str,
                source: str = "", sink: str = ""):
        if line <= 0:
            return
        prev = self.result.line_verdicts.get(line)
        if prev is not None and _RANK.get(prev[0], 0) >= _RANK.get(severity, 0):
            return
        self.result.line_verdicts[line] = (severity, detail)
        self.result.findings = [f for f in self.result.findings if f.line != line]
        if severity != DROP:
            self.result.findings.append(PathTaintFinding(
                line=line, severity=severity, detail=detail,
                source=source, sink=sink))

    def _sink_path_arg(self, call: ast.Call, sid: int = 0) -> Tuple[Optional[ast.AST], str]:
        func = call.func
        if isinstance(func, ast.Name):
            if func.id in ("open",):
                return (call.args[0] if call.args else None), "open"
            if func.id in ("send_file",):
                return (call.args[0] if call.args else None), "send_file"
            if func.id in ("send_from_directory",):
                return (call.args[1] if len(call.args) > 1 else None), "send_from_directory"
            return None, ""
        if not isinstance(func, ast.Attribute):
            return None, ""
        attr = func.attr
        base = _unparse(func.value)
        if base in ("os", "io") and attr in _PY_SINK_ATTRS:
            idx = _PY_SINK_ATTRS[attr]
            return (call.args[idx] if len(call.args) > idx else None), f"{base}.{attr}"
        if base == "shutil" or base.startswith("shutil."):
            if attr not in _SHUTIL_PATH_CALLS:
                return None, ""
            return (call.args[0] if call.args else None), f"shutil.{attr}"
        if attr in _PY_PATH_METHODS:
            # read_text/write_text 等基本是 pathlib 专属；.open() 同名方法多
            # （tarfile.open / ZipFile.open），需确认接收者像路径对象。
            if attr == "open" and not (
                    self._path_like(func.value, sid)
                    or self._name_path_like(func.value)):
                return None, ""
            return func.value, f"Path.{attr}"
        if attr in ("send_file", "send_from_directory"):
            idx = 1 if attr == "send_from_directory" else 0
            return (call.args[idx] if len(call.args) > idx else None), attr
        return None, ""

    def _path_like(self, expr, sid: int) -> bool:
        text = _unparse(expr)
        if re.search(r"\b(?:Path|PurePath|PosixPath|WindowsPath)\s*\(", text):
            return True
        if isinstance(expr, ast.Name):
            assigned, _asid = self._lookup_assign(sid, expr.id)
            if assigned is not None and re.search(
                    r"\b(?:Path|PurePath|PosixPath|WindowsPath)\s*\(", _unparse(assigned)):
                return True
        return False

    def _name_path_like(self, expr) -> bool:
        """接收者变量名带 path/file 语义时按路径对象处理（p.read_text() 等）。"""
        if not isinstance(expr, ast.Name):
            return False
        name = expr.id.lower()
        return (name in {"p", "path", "file", "fpath", "file_path", "filename"}
                or name.endswith("_path") or name.endswith("_file")
                or "path" in name or "file" in name)

    def _construction_node(self, expr, sid: int, before: int):
        """把汇参数回溯到实际路径构造行（join/f-string/Path），取最靠近源的一处。"""
        if expr is None:
            return None, 0
        node = expr
        if isinstance(expr, ast.Name):
            assigned, asid = self._lookup_assign(sid, expr.id, before)
            if assigned is not None:
                node = assigned
                sid = asid
        for sub in ast.walk(node):
            if not isinstance(sub, (ast.Call, ast.JoinedStr, ast.BinOp)):
                continue
            text = _unparse(sub)
            if not text:
                continue
            if ("join" in text or "Path(" in text or isinstance(sub, ast.JoinedStr)
                    or (isinstance(sub, ast.BinOp) and ("/" in text or "\\" in text))):
                # 排除字符串 join（", ".join(x)）误当路径构造
                if re.search(r"['\"]\s*\.join\s*\(", text) or re.search(
                        r"\bstr\.join\s*\(", text):
                    continue
                return sub, getattr(sub, "lineno", 0)
        return expr, getattr(expr, "lineno", 0)

    def _scan_sinks(self):
        for sid, call in self.calls:
            arg, sink = self._sink_path_arg(call, sid)
            if arg is None:
                continue
            prov = self._prov(arg, sid)
            if not prov.tainted and not prov.unknown:
                continue
            node, line = self._construction_node(arg, sid, call.lineno)
            if line <= 0:
                line = getattr(call, "lineno", 0)
            expr_text = _unparse(node)[:120]
            sink_line = getattr(call, "lineno", 0)
            # 函数内白名单校验必须早于汇行。
            check = self._sanitizer_for(arg, sid, sink_line)
            if prov.sanitized or check:
                reason = prov.sanitized or check
                self._record(
                    line, LOW,
                    f"检测到路径拼接并进入 {sink}，但中间存在白名单校验"
                    f"（{reason}），穿越段已被剥离/限制，降级为提示；"
                    f"汇在 {sink_line} 行：{expr_text}",
                    source="、".join(sorted(prov.sources)), sink=sink)
            elif prov.tainted:
                self._record(
                    line, HIGH,
                    f"不可信源（{'、'.join(sorted(prov.sources)) or '外部输入'}）经路径拼接"
                    f"直达 {sink}，中间无 basename/前缀校验/固定枚举等白名单校验，"
                    f"可构造 ../ 越权读写任意文件；汇在 {sink_line} 行：{expr_text}",
                    source="、".join(sorted(prov.sources)), sink=sink)
            else:
                self._record(
                    line, LOW,
                    f"检测到路径拼接并进入 {sink}，但动态段来源未证："
                    f"未追溯到 HTTP 参数/argv/环境变量/上传文件名/被读文件内容等不可信源"
                    + self._cross_suffix() +
                    f"，降级为提示待人工确认；汇在 {sink_line} 行：{expr_text}",
                    sink=sink)

    def _sanitizer_for(self, expr, sid: int, before: int) -> str:
        names = {n.id for n in ast.walk(expr) if isinstance(n, ast.Name)}
        cur: Optional[int] = sid
        while cur is not None:
            for name in names:
                line = self.sanitized.get((cur, name))
                if line is not None and line < before:
                    return "函数内白名单校验"
            cur = self.scopes[cur]["parent"]
        return ""

    def _scan_constructions(self):
        """未进入汇的路径构造：静态丢弃，动态按「来源未证/未见汇」降 low。"""
        for sid in range(len(self.scopes)):
            for node in self._iter_scope_nodes(sid):
                if not isinstance(node, (ast.Call, ast.JoinedStr, ast.BinOp)):
                    continue
                text = _unparse(node)
                if not text:
                    continue
                # 校验调用本身（relative_to/is_relative_to/startswith）不是路径
                # 构造，别把「做了校验」的那一行再报成 low。
                if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                        and node.func.attr in ("relative_to", "is_relative_to",
                                               "startswith", "endswith")):
                    continue
                is_join = bool(re.search(
                    r"\b(?:os\.path|path|posixpath|ntpath)\.join\s*\(|\bjoinpath\s*\(",
                    text))
                is_path_ctor = bool(re.search(
                    r"\b(?:Path|PurePath|PosixPath|WindowsPath)\s*\(", text))
                is_div = self._is_path_div(node, sid)
                # 不把普通 f-string 当路径构造：错误消息里的 "multipart/form-data"
                # 也含 "/"，会制造大量「含不可信源但未见汇」噪声。f-string 进入
                # 汇时由 _scan_sinks 按其参数表达式判定。
                if not (is_join or is_path_ctor or is_div):
                    continue
                line = getattr(node, "lineno", 0)
                if line in self.result.line_verdicts:
                    continue
                # 校验语句所在行（含嵌套的 Path(...) 实参）不算路径构造噪声；
                # 该行若还有真汇，已在 _scan_sinks 记入 verdicts 并跳过上面分支。
                src = self.lines[line - 1] if 0 < line <= len(self.lines) else ""
                if any(p.search(src) for p, _ in _CHECK_RES):
                    continue
                if isinstance(node, ast.Call) and node.args:
                    prov = self._join_prov(list(node.args), sid, 0)
                else:
                    prov = self._prov(node, sid)
                if prov.tainted and prov.sanitized:
                    self._record(line, LOW,
                                 "检测到路径拼接，含不可信源但已做 basename/白名单归一化，"
                                 "降级为提示", source="、".join(sorted(prov.sources)))
                elif prov.tainted:
                    self._record(line, LOW,
                                 "检测到路径拼接，含不可信源，但当前函数内未见 open/Path.*/"
                                 "os.remove/rename/shutil/send_file 等 IO 汇，"
                                 "源到汇不可达，降级为提示",
                                 source="、".join(sorted(prov.sources)))
                elif prov.unknown:
                    self._record(line, LOW,
                                 "检测到路径拼接，动态段来源未证（函数参数/局部变量未追溯到"
                                 "HTTP 参数/argv/环境变量/上传文件名/被读文件内容）"
                                 + self._cross_suffix() +
                                 "，按「输入来源未证」降级为提示")
                else:
                    self._record(line, DROP, "纯静态路径拼接，不构成路径穿越")

    # ─── 路径除法与跨模块补充 ───

    def _is_path_div(self, node, sid: int) -> bool:
        """`a / b` 只有一侧像路径才算路径拼接，避免把算术除法当穿越。

        `root / "x.json"`、`Path(p) / name`、`base_dir / n` 是路径拼接；
        `total / count`、`len(a) / b`、`total_imports / total_files` 是算术
        除法，不能报路径穿越（名字里带 file 的计数变量尤其容易被误判）。
        """
        if not (isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div)):
            return False
        for side in (node.left, node.right):
            if isinstance(side, ast.Constant) and isinstance(side.value, str):
                return True
            if self._path_like(side, sid) or self._pathish_name(side):
                return True
            # a / b / "c" 这种左结合的链：内层已经是路径除法，外层同样算
            if isinstance(side, ast.BinOp) and self._is_path_div(side, sid):
                return True
            # Path(...) 属性链（Path(x).parent / n）与 join 结果做除号
            if isinstance(side, ast.Attribute) and re.search(
                    r"\b(?:Path|PurePath|PosixPath|WindowsPath)\s*\(", _unparse(side)):
                return True
            if isinstance(side, ast.Call) and re.search(
                    r"\b(?:Path|PurePath|PosixPath|WindowsPath|join|joinpath|resolve|"
                    r"abspath|realpath)\s*\(", _unparse(side)):
                return True
        return False

    @staticmethod
    def _pathish_name(expr) -> bool:
        """严格版路径命名判定：只认精确名与 _path/_dir/_root/_file 后缀。

        不能用 `_name_path_like` 的「名字里含 file/path」口径：`total_files`、
        `doc_files` 这类计数量会被误当路径，制造大量 `/` 除法误报。
        """
        if not isinstance(expr, ast.Name):
            return False
        name = expr.id.lower()
        if name in {"p", "f", "path", "paths", "root", "base", "base_dir", "dir",
                    "directory", "folder", "filename", "file", "filepath",
                    "fpath", "out", "out_dir", "outdir", "src_dir", "home",
                    "cwd", "parent", "target"}:
            return True
        return name.endswith(("_path", "_dir", "_root", "_file", "_filename",
                              "_folder", "_home"))

    def _cross_suffix(self) -> str:
        """跨模块分析已尝试但未证时，在 low 理由里点明「跨模块未证」。"""
        if self.cross is not None and getattr(self.cross, "resolved_imports", 0) > 0:
            return "，且沿 import 图未追到跨模块不可信源（跨模块未证）"
        return ""

    def param_deps(self, expr, sid: int, depth: int = 0,
                   seen: Optional[Set[str]] = None,
                   root_params: Optional[Dict[str, int]] = None) -> Set[str]:
        """表达式依赖本作用域哪些形参（穿透局部赋值，限深 8）。

        递归到外层作用域时仍以**调用方作用域**的形参名为准，避免把外层形参名
        混进当前函数的依赖集合（否则摘要里按当前形参表取值会 KeyError）。
        """
        if expr is None or depth > 8:
            return set()
        if seen is None:
            seen = set()
        if root_params is None:
            root_params = self.scopes[sid]["params"]
        out: Set[str] = set()
        for node in ast.walk(expr):
            if not isinstance(node, ast.Name):
                continue
            name = node.id
            if name in root_params:
                out.add(name)
            elif name not in seen:
                assigned, asid = self._lookup_assign(sid, name)
                if assigned is not None:
                    seen.add(name)
                    out |= self.param_deps(assigned, asid, depth + 1, seen,
                                           root_params)
        return out

    def _callee_key(self, call: ast.Call) -> str:
        """调用名：`f()` → f；`m.f()` → m.f（与跨模块摘要键一致）。"""
        func = call.func
        if isinstance(func, ast.Name):
            return func.id
        if isinstance(func, ast.Attribute):
            return _unparse(func)
        return ""

    def _cross_call_known(self, call: ast.Call) -> bool:
        """该调用是否命中跨模块摘要（汇形参/污点返回/净化返回/形参返回）。

        命中就交给 `_call_prov` 逐实参传播，避免文本级源判定把整段表达式判污点。
        """
        if self.cross is None:
            return False
        key = self._callee_key(call)
        if not key:
            return False
        return any(key in (getattr(self.cross, name, None) or ()) for name in (
            "sink_params", "taint_returns", "returns_param_idx", "returns_sanitized"))

    def _scan_cross_calls(self):
        """跨模块：本文件把不可信实参交给被引模块的函数，而对方形参直达 IO 汇。

        报告落在**调用行**（污点在该行进入被调模块），而不是把条目挂到别人的
        文件上；被调模块自己的汇行仍按其本文件结论（通常 low「来源未证」），
        因此不会产生重复条目。1 跳 high，2 跳 medium。
        """
        if self.cross is None:
            return
        specs = getattr(self.cross, "sink_params", None) or {}
        for sid, call in self.calls:
            key = self._callee_key(call)
            if not key or key not in specs:
                continue
            if isinstance(call.func, ast.Name) and key in self.funcs:
                continue  # 同文件定义优先，已由同文件分析覆盖
            args = list(call.args)
            kwargs = {k.arg: k.value for k in call.keywords if k.arg}
            for pname, (idx, hops, where) in specs[key].items():
                arg = args[idx] if idx < len(args) else kwargs.get(pname)
                if arg is None:
                    continue
                prov = self._prov(arg, sid)
                if not prov.tainted or prov.sanitized:
                    continue
                sev = HIGH if hops <= 1 else MEDIUM
                self._record(
                    call.lineno, sev,
                    f"不可信源（{'、'.join(sorted(prov.sources)) or '外部输入'}）作为参数"
                    f"传给跨模块函数 {key}()，该形参在 {where} 直达 IO 汇且无 "
                    f"basename/前缀校验/固定枚举等白名单校验（{hops} 跳），"
                    f"可构造 ../ 越权读写任意文件",
                    source="、".join(sorted(prov.sources)), sink=where)


def _is_test_scope_path(filepath: str) -> bool:
    """文件是否位于测试/夹具范围（参照 SharedFilter.is_test_scope 口径）。

    在原有 tests/test/fixtures/e2e 目录与 *.test.js 等命名基础上，补充
    Node 脚本常见的测试命名：test-*.mjs、*.test.mjs / *.spec.cjs 等。
    """
    if not filepath:
        return False
    p = filepath.replace("\\", "/").lower()
    parts = [x for x in p.split("/") if x]
    if not parts:
        return False
    if any(part in ("tests", "test", "__tests__", "fixtures", "__fixtures__",
                    "e2e", "__mocks__") for part in parts[:-1]):
        return True
    name = parts[-1]
    if name.startswith("test_") or name.endswith("_test.py"):
        return True
    return bool(re.match(r'^(?:test[-_.].*|.*\.(?:test|spec)\.[cm]?[jt]sx?)$', name))


def _js_regex_literal_safe(literal: str) -> bool:
    """JS 正则字面量是否只匹配「安全路径段字符」（可作路径段白名单）。

    要求整段锚定 ^...$，且字面量字符只含字母/数字/`-`/`_` 与正则结构符号；
    出现 `.`（通配，可匹配 `/` 与 `.`）、未转义斜杠、取反类 `[^`、其它转义
    一律判否（保守）。锚定还要求「整体全匹配」语义：`/^safe|safe$/` 这类
    顶层裸 `|` 只让锚分别作用于各分支，仍可匹配 `safe/../../private`，不算
    白名单；分支必须写在分组里（`^(?:a|b)$`）或每分支各自整段锚定不可表达。
    """
    m = re.match(r'^/(.*)/([a-z]*)$', (literal or "").strip())
    if not m:
        return False
    body = m.group(1)
    if not (body.startswith("^") and body.endswith("$")) or len(body) < 3:
        return False
    allowed = ("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
               "0123456789-_()[]{}?+*:,|")
    i = 1
    while i < len(body) - 1:
        ch = body[i]
        if ch == "\\":
            nxt = body[i + 1] if i + 1 < len(body) - 1 else ""
            if nxt not in ("d", "w", "-"):
                return False
            i += 2
            continue
        if ch not in allowed:
            return False
        i += 1
    bare = re.sub(r'\\[dw-]', "", body)
    if bare.count("(") != bare.count(")") or bare.count("[") != bare.count("]"):
        return False
    # 顶层裸 `|`（不在字符类 / 分组内）破坏整段锚定语义 → 不算白名单
    depth = 0
    in_class = False
    for ch in bare[1:-1]:
        if in_class:
            if ch == "]":
                in_class = False
            continue
        if ch == "[":
            in_class = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif ch == "|" and depth == 0:
            return False
    return True


def _js_func_ranges(lines: List[str]) -> List[Tuple[str, str, int, int]]:
    """返回 JS 函数定义 [(函数名, 参数文本, 起始行, 结束行)]（1-based，花括号配平）。"""
    out: List[Tuple[str, str, int, int]] = []
    pat = re.compile(
        r'(?:^|\s)(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{'
        r'|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>\s*\{')
    for i, line in enumerate(lines, 1):
        mm = pat.search(line)
        if not mm:
            continue
        name = mm.group(1) or mm.group(3)
        params = mm.group(2) if mm.group(1) else mm.group(4)
        depth = 0
        started = False
        end = i
        for j in range(i, len(lines) + 1):
            text = _strip_js_comment(lines[j - 1])
            text = re.sub(r"\"(?:\\.|[^\"])*\"|'(?:\\.|[^'])*'|`(?:\\.|[^`])*`", " ", text)
            for ch in text:
                if ch == "{":
                    depth += 1
                    started = True
                elif ch == "}":
                    depth -= 1
            end = j
            if started and depth <= 0:
                break
        out.append((name, params, i, end))
    return out


def _js_match_pair(text: str, open_pos: int, open_ch: str, close_ch: str) -> int:
    """返回 text[open_pos] 的配对闭合位置（跳过引号/转义）；未配对返回 -1。"""
    if open_pos < 0 or open_pos >= len(text) or text[open_pos] != open_ch:
        return -1
    depth = 0
    quote = ""
    i = open_pos
    n = len(text)
    while i < n:
        ch = text[i]
        if quote:
            if ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = ""
            i += 1
            continue
        if ch in "\"'`":
            quote = ch
        elif ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _js_if_statements(body: str):
    """枚举 body 里的 if 语句 → (条件文本, 紧跟其后的语句文本, 语句结束位置)。"""
    for m in re.finditer(r'\bif\s*\(', body):
        open_p = m.end() - 1
        close_p = _js_match_pair(body, open_p, "(", ")")
        if close_p < 0:
            continue
        cond = body[open_p + 1:close_p]
        j = close_p + 1
        while j < len(body) and body[j] in " \t\r\n":
            j += 1
        if j < len(body) and body[j] == "{":
            close_b = _js_match_pair(body, j, "{", "}")
            stmt_end = close_b + 1 if close_b >= 0 else len(body)
        else:
            k = j
            while k < len(body) and body[k] not in ";\n":
                k += 1
            stmt_end = k
        yield cond, body[j:stmt_end], stmt_end


def _js_stmt_rejects(stmt: str) -> bool:
    """if 分支语句是否为拒绝出口（return 空/null/undefined/false 或 throw）。"""
    s = (stmt or "").strip()
    if s.startswith("{") and s.endswith("}"):
        s = s[1:-1].strip()
    return bool(re.match(
        r"(?:throw\b|return(?:\s+(?:null|undefined|false|0|''|\"\"))?\s*;?\s*$)", s))


def _js_stmt_accepts(stmt: str) -> bool:
    """if 分支语句是否直接返回对象字面量（接受分支）。"""
    s = (stmt or "").strip()
    if s.startswith("{") and s.endswith("}"):
        s = s[1:-1].strip()
    return bool(re.search(r"\breturn\s*\{", s))


def _js_rest_rejects(rest: str) -> bool:
    """肯定守卫之后的代码是否不会无条件接受（有拒绝出口或直接落空返回 undefined）。"""
    r = (rest or "").strip()
    if not r:
        return True
    if re.search(r"\bthrow\b", r):
        return True
    # 后续还有无条件 `return { ... }` 接受分支 → 肯定守卫不构成净化保证
    return not re.search(r"\breturn\s*\{", r)


def _js_ident_reassigned_at(lines: List[str], name: str, decl_idx: int) -> bool:
    """声明行 decl_idx 之后是否出现对 name 的重新赋值（不含声明自身）。"""
    pat = re.compile(
        r'(?<![\w$.])' + re.escape(name)
        + r'\s*(?:\+|-|\*|/|%|\*\*|\|\||&&|\?\?|\||&|\^)?=(?![=>])')
    decl = re.compile(r'\b(?:const|let|var)\s+$')
    for j in range(decl_idx + 1, len(lines)):
        line = lines[j]
        for mm in pat.finditer(line):
            if decl.search(line[:mm.start()]):
                continue
            return True
    return False


def _js_obj_field_reassigned(lines: List[str], obj: str, field: str,
                             decl_idx: int) -> bool:
    """对象字段在声明后被改写（`obj.field = ...` / `obj[...] = ...` / `obj = ...`）。"""
    obj_re = re.escape(obj)
    member_assign = re.compile(
        r'(?<![\w$.])' + obj_re
        + r'\s*(?:\.\s*[\w$]+|\[[^\]]*\])\s*(?:\+|-|\*|/|%|\|\||&&|\?\?)?=(?![=>])')
    whole_assign = re.compile(
        r'(?<![\w$.])' + obj_re
        + r'\s*(?:\+|-|\*|/|%|\*\*|\|\||&&|\?\?|\||&|\^)?=(?![=>])')
    decl = re.compile(r'\b(?:const|let|var)\s+$')
    for j in range(decl_idx + 1, len(lines)):
        line = lines[j]
        if member_assign.search(line):
            return True
        for mm in whole_assign.finditer(line):
            if decl.search(line[:mm.start()]):
                continue
            return True
    return False


_JS_SANITIZER_CALL_RE = re.compile(
    r'\b(?:os\.path|posixpath|ntpath)\.basename\s*\([^()]*\)'
    r'|(?<![\w$.])basename\s*\([^()]*\)'
    r'|\bsecure_filename\s*\([^()]*\)'
    r'|\bsafe_join\s*\([^()]*\)'
    r'|\bsanitize_?ilename\s*\([^()]*\)'
    r'|\b[A-Za-z_$][\w$]*\.basename\s*\([^()]*\)'
    r'|\bPath\s*\([^()]*\)\s*\.\s*name\b',
    re.IGNORECASE)


def _strip_js_sanitized_exprs(text: str) -> str:
    """把表达式里已净化的 basename(...) 等调用替换为占位，保留其余分段的污点。"""
    out = text or ""
    for _ in range(4):
        new = _JS_SANITIZER_CALL_RE.sub(" __sanitized__ ", out)
        if new == out:
            break
        out = new
    return out


class _JsTaint:
    """JS/TS 行级轻量污点：覆盖 path.join/resolve 与 readFile/writeFile/sendFile。

    与 Python 版同一套分级；无跨文件解析，函数参数只在同文件调用点能证实时升级。
    """

    _ASSIGN_RE = re.compile(r"(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(.+)$")
    _FUNC_RE = re.compile(
        r"(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)"
        r"|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>")
    _PARAM_RE = re.compile(r"([A-Za-z_$][\w$]*)")

    def __init__(self, content: str, filepath: str = ""):
        self.lines = content.splitlines()
        self.filepath = filepath or ""
        self.tainted: Dict[str, str] = {}
        self.static_vars: Set[str] = set()
        self.static_params: Set[str] = set()
        self.sanitized_vars: Set[str] = set()
        # 同文件白名单校验 helper 返回的对象变量 -> 已校验字段集合（issue #19）
        self.sanitized_objs: Dict[str, Set[str]] = {}
        self.sanitized_field_res: List[re.Pattern] = []
        self.result = PathTaintResult()

    def analyze(self) -> PathTaintResult:
        assigns: List[Tuple[str, str]] = []
        funcs: Dict[str, List[str]] = {}
        calls: List[Tuple[str, List[str]]] = []
        # 同文件白名单校验 helper（如 parseSkillDocument）：其返回对象的已校验字段
        # 视为净化路径段，先于污点传播建立，供 _prov_labels 剥离。
        self._apply_sanitizing_helpers(self._detect_sanitizing_helpers())
        for i, raw in enumerate(self.lines, 1):
            line = _strip_js_comment(raw)
            fm = self._FUNC_RE.search(line)
            if fm:
                name = fm.group(1) or fm.group(3) or ""
                params = fm.group(2) or fm.group(4) or ""
                if name:
                    funcs.setdefault(name, [])
                    funcs[name] = [p for p in self._PARAM_RE.findall(params)]
            am = self._ASSIGN_RE.search(line)
            if am:
                assigns.append((am.group(1), am.group(2)))
            else:
                # 字段/变量再赋值同样传播污点：`parsed.name = req.query.other`
                # （对象整体按不可信处理，保守）与裸赋值 `name = req.query.f`。
                mm2 = re.match(
                    r'\s*([A-Za-z_$][\w$]*)\s*(?:\.\s*[A-Za-z_$][\w$]*|\[[^\]]*\])?'
                    r'\s*=(?![=>])\s*(.+)$', line)
                if mm2:
                    assigns.append((mm2.group(1), mm2.group(2)))
            for cm in re.finditer(r"([A-Za-z_$][\w$]*)\s*\(([^()]*)\)", line):
                cname = cm.group(1)
                if cname in {"if", "for", "while", "switch", "catch", "return", "typeof"}:
                    continue
                calls.append((cname, [a.strip() for a in cm.group(2).split(",") if a.strip()]))
        # 赋值与传参迭代 3 轮（覆盖 1–2 跳）。
        for _ in range(3):
            for name, rhs in assigns:
                label = self._prov_text(rhs)
                if label and name not in self.tainted:
                    self.tainted[name] = label
            # 静态变量传播：zodRoot = path.resolve(__dirname, ...) 这类派生值
            # 不是不可信源，后续 path.join(zodRoot, "x") 应判静态而非「来源未证」。
            for name, rhs in assigns:
                if name not in self.tainted and self._static_text(rhs):
                    self.static_vars.add(name)
            for cname, args in calls:
                if cname not in funcs:
                    continue
                for idx, p in enumerate(funcs[cname]):
                    if idx >= len(args):
                        continue
                    label = self._prov_text(args[idx])
                    if label:
                        self.tainted[p] = label
                    elif self._static_text(args[idx]):
                        self.static_params.add(p)
        for i, raw in enumerate(self.lines, 1):
            line = _strip_js_comment(raw)
            if not line.strip():
                continue
            self._check_sanitizer(i, line)
            self._scan_line(i, line)
        # 测试/夹具文件不与生产入口同权：high 降级为 low 并写明测试路径（issue #19）
        if _is_test_scope_path(self.filepath):
            self._downgrade_test_scope()
        return self.result

    # ─── 同文件白名单校验 helper（issue #19） ───

    def _detect_sanitizing_helpers(self) -> Dict[str, Set[str]]:
        """识别同文件白名单校验 helper：正则校验字段后将其放入返回对象。

        如 `const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/` 配合
        `if (!NAME_RE.test(name)) return null` 与 `return { name, ... }`：
        调用点 `parsed = parseSkillDocument(text)` 的 `parsed.name` 即已净化。
        仅认：① 正则只匹配安全路径段字符（整段锚定、无顶层裸分支、不含
        ./斜杠/通配/取反）；② `.test(name)` 的返回值真正用于守卫——否定形态
        `if (!RE.test(name)) return/throw`（失败分支提前拒绝），或肯定形态
        `if (RE.test(name)) { return {...} }` 且后续不会无条件接受；只出现
        `RE.test(name)` 而返回值被丢弃/忽略不算净化（CodeRabbit major）。
        """
        lines = self.lines
        safe_regex_names: Set[str] = set()
        for raw in lines:
            line = _strip_js_comment(raw)
            for m in re.finditer(
                    r'\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(/[^/\n]+/[a-z]*)', line):
                if _js_regex_literal_safe(m.group(2)):
                    safe_regex_names.add(m.group(1))
        helpers: Dict[str, Set[str]] = {}
        for fname, _params, start, end in _js_func_ranges(lines):
            body = "\n".join(_strip_js_comment(x) for x in lines[start - 1:end])
            validated: Set[str] = set()
            for cond, stmt, stmt_end in _js_if_statements(body):
                for m in re.finditer(
                        r'(!?)\s*(?:\b([A-Za-z_$][\w$]*)|'
                        r'(/(?:[^/\n\\]|\\.)+/[a-z]*))\s*\.\s*test\s*\(\s*'
                        r'([A-Za-z_$][\w$]*)\s*\)', cond):
                    neg, rname, rlit, ident = (m.group(1), m.group(2),
                                               m.group(3), m.group(4))
                    if rname:
                        if rname not in safe_regex_names:
                            continue
                    elif not _js_regex_literal_safe(rlit):
                        continue
                    if neg:
                        # 失败分支必须明确 return/throw 拒绝，才构成白名单守卫
                        if _js_stmt_rejects(stmt):
                            validated.add(ident)
                    else:
                        # 肯定守卫：接受分支返回校验后的对象，且其后不会无条件接受
                        if _js_stmt_accepts(stmt) and _js_rest_rejects(body[stmt_end:]):
                            validated.add(ident)
            if not validated:
                continue
            fields: Set[str] = set()
            for rm in re.finditer(r'\breturn\s*\{([^{}]*)\}', body):
                inner = rm.group(1) + ","
                for ident in validated:
                    if re.search(r'(?<![\w$.:])' + re.escape(ident) + r'\s*(?=[,])', inner) \
                            or re.search(r'(?<![\w$.:])' + re.escape(ident) + r'\s*:\s*'
                                         + re.escape(ident) + r'\b', inner):
                        fields.add(ident)
            if fields:
                helpers[fname] = fields
        return helpers

    def _apply_sanitizing_helpers(self, helpers: Dict[str, Set[str]]):
        """调用白名单 helper 的返回对象/解构变量记为已净化；建立字段剥离正则。

        净化标记随赋值生命周期失效：对象字段/解构别名在声明之后被重新赋值
        （`parsed.name = req.query.other`、`name = ...`）后不再视为已净化
        （CodeRabbit major）。
        """
        if not helpers:
            return
        clean_lines = [_strip_js_comment(x) for x in self.lines]
        for idx, line in enumerate(clean_lines):
            for fname, fields in helpers.items():
                m = re.search(r'\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*'
                              + re.escape(fname) + r'\s*\(', line)
                if m:
                    obj = m.group(1)
                    live = {f for f in fields
                            if not _js_obj_field_reassigned(clean_lines, obj, f, idx)}
                    if live:
                        self.sanitized_objs.setdefault(obj, set()).update(live)
                m2 = re.search(r'\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*'
                               + re.escape(fname) + r'\s*\(', line)
                if m2:
                    for prop in _split_top_level(m2.group(1)):
                        key = prop.split(":")[0].split("=")[0].strip()
                        alias = (prop.split(":")[-1].split("=")[0].strip()
                                 if ":" in prop else key)
                        if key in fields and not _js_ident_reassigned_at(
                                clean_lines, alias, idx):
                            self.sanitized_vars.add(alias)
        for obj, fields in self.sanitized_objs.items():
            for fld in fields:
                self.sanitized_field_res.append(re.compile(
                    r'(?<![\w$.])' + re.escape(obj) + r'\s*(?:\.|\?\.)\s*'
                    + re.escape(fld) + r'\b'))
                self.sanitized_field_res.append(re.compile(
                    r'(?<![\w$.])' + re.escape(obj) + r'\s*\[\s*[\'"]'
                    + re.escape(fld) + r'[\'"]\s*\]'))

    def _prov_labels(self, text: str) -> Set[str]:
        """表达式涉及的全部不可信来源标签（直接模式 + 已污点变量）。"""
        labels: Set[str] = set()
        for pattern, label in _JS_SOURCE_PATTERNS:
            if pattern.search(text):
                labels.add(label)
        if _READ_CONTENT_RE.search(text):
            labels.add("被读取文件的内容")
        stripped = re.sub(r"\"(?:\\.|[^\"])*\"|'(?:\\.|[^'])*'|`(?:\\.|[^`])*`", " ", text)
        # 已净化字段（helper 白名单校验过的 obj.name / obj['name']）不参与污点归类
        for pat in self.sanitized_field_res:
            stripped = pat.sub(" ", stripped)
        # 已净化的解构别名/校验变量只去除「它自己」这个名字，不能顺带洗掉
        # 同一表达式里其它未净化分段（`path.join(root, safeName, req.query.file)`
        # 里的 req.query.file 仍须计入；CodeRabbit major）。
        for name in self.sanitized_vars:
            stripped = re.sub(r'(?<![\w$.])' + re.escape(name) + r'(?![\w$])',
                              " ", stripped)
        for name in re.findall(r"[A-Za-z_$][\w$]*", stripped):
            lab = self.tainted.get(name)
            if lab:
                labels.add(lab)
        return labels

    def _prov_text(self, text: str) -> str:
        labels = self._prov_labels(text)
        if not labels:
            return ""
        # 非环境变量配置根（HTTP/argv/上传/读文件内容）优先作为来源说明
        others = sorted(lab for lab in labels if lab != _JS_ENV_LABEL)
        if others:
            return "、".join(others)
        return _JS_ENV_LABEL

    def _downgrade_test_scope(self):
        """测试/夹具文件路径不按生产入口同权：high 降为 low 并写明测试范围。"""
        note = "测试/夹具范围文件（非生产入口），路径动态段不按生产高优先级处理："
        for f in self.result.findings:
            if f.severity == HIGH:
                f.severity = LOW
                f.detail = note + f.detail
        for ln, (sev, detail) in list(self.result.line_verdicts.items()):
            if sev == HIGH:
                self.result.line_verdicts[ln] = (LOW, note + detail)

    def _static_text(self, text: str) -> bool:
        stripped = re.sub(r"\"(?:\\.|[^\"])*\"|'(?:\\.|[^'])*'|`(?:\\.|[^`])*`", " ", text)
        # 去掉属性访问的方法名/字段名（path.join 的 join、args.outDir 的 outDir），
        # 只保留变量本身；args 若来自 argv 仍会被判为不可信。
        stripped = re.sub(r"\bimport\s*\.\s*meta\b", " ", stripped)
        stripped = re.sub(r"\.\s*[A-Za-z_$][\w$]*\s*\(", " ", stripped)
        stripped = re.sub(r"\.\s*[A-Za-z_$][\w$]*", " ", stripped)
        # 只有已知的路径工具调用可视为静态；其他未知调用（如 getUserInput()）
        # 不能当作静态，否则会把真实外部输入漏成「纯静态」。
        for m in re.finditer(r"([A-Za-z_$][\w$]*)\s*\(", stripped):
            if m.group(1) not in _JS_STATIC_CALLS:
                return False
        stripped = re.sub(r"[A-Za-z_$][\w$]*\s*\(", " ", stripped)
        for name in re.findall(r"[A-Za-z_$][\w$]*", stripped):
            if name in self.tainted:
                return False
            if name in _STATIC_WORDS or _is_static_name(name):
                continue
            if name in self.static_vars or name in self.static_params:
                continue
            return False
        return True

    def _check_sanitizer(self, i: int, line: str):
        for pattern, _reason in _CHECK_RES:
            for m in pattern.finditer(line):
                name = m.group(1) if m.lastindex else ""
                if name and not _is_static_name(name):
                    self.sanitized_vars.add(name)

    def _scan_line(self, i: int, line: str):
        is_sink = bool(_JS_SINK_RE.search(line))
        is_join = bool(_JS_JOIN_RE.search(line))
        if not is_sink and not is_join:
            return
        if is_sink:
            m = _JS_SINK_RE.search(line)
            sink = m.group(0).rstrip("(").strip() if m else "IO 汇"
            raw_args = _balanced_args(line, m.end() - 1) if m else ""
            # 只判路径参数：writeFileSync(path, data) 的 data 即使来自被读文件，
            # 也不构成路径穿越；把所有实参拼起来判会把「写回文件内容」误报成 high。
            path_args = _js_path_args(sink, raw_args)
            if not path_args or all(self._static_text(a) for a in path_args):
                self._record(i, DROP, "纯静态路径，不构成路径穿越")
                return
            strong_labels: Set[str] = set()
            env_only = False
            checked = False
            for arg in path_args:
                # 只剥掉 basename(...)/sanitizeFilename(...) 等**已净化的分段**，
                # 同一 join 里其它未净化分段（req.query.file 等）照常判污点；
                # 一个净化别名/表达式不能保护整条路径（CodeRabbit major）。
                cleaned = _strip_js_sanitized_exprs(arg)
                labels = self._prov_labels(cleaned)
                strong = {lab for lab in labels if lab != _JS_ENV_LABEL}
                if strong:
                    strong_labels |= strong
                    continue
                if labels:
                    env_only = True
                    continue
                if cleaned != arg or self._has_check(arg):
                    checked = True
            if strong_labels:
                labels = "、".join(sorted(strong_labels))
                self._record(i, HIGH,
                             f"不可信源（{labels}）经路径拼接直达 {sink}，中间无 basename/"
                             f"前缀校验/固定枚举等白名单校验，可构造 ../ 越权读写任意文件",
                             source=labels, sink=sink)
            elif env_only:
                # process.env 是进程级配置根目录（本地用户已能控制进程配置），
                # 不等同于 HTTP/argv 级不可信路径段，不判 high（issue #19）。
                self._record(i, LOW,
                             f"检测到 {sink} 的路径来自进程环境变量配置根目录（process.env）"
                             f"或经同文件白名单校验的路径段，非 HTTP/argv 级不可信输入，"
                             f"降级为提示", source=_JS_ENV_LABEL, sink=sink)
            elif checked:
                self._record(i, LOW,
                             f"检测到 {sink} 的路径参数含不可信源，但已做 basename/前缀/"
                             f"枚举校验，降级为提示", sink=sink)
            else:
                self._record(i, LOW,
                             f"检测到 {sink} 使用动态路径，但动态段来源未证：未追溯到 "
                             f"req/process.argv/process.env/上传文件名等不可信源，降级为提示",
                             sink=sink)
            return
        # 只有 path.join/resolve 且未在汇行时才单独判构造
        m = _JS_JOIN_RE.search(line)
        args = _balanced_args(line, m.end() - 1) if m else ""
        if not args:
            return
        # 赋值/返回的路径构造留给后续 IO 汇统一判定；此处再报会在同一数据流上
        # 产生「构造 low + 汇 high」两条重复条目。没有汇的构造按不可达不报。
        if re.match(r"\s*(?:const|let|var|return)\b", line):
            return
        if self._static_text(args):
            self._record(i, DROP, "纯静态路径拼接，不构成路径穿越")
            return
        label = self._prov_text(args)
        if _EXPR_SANITIZER_RE.search(args):
            self._record(i, LOW, "检测到路径拼接，含不可信源但已做 basename 归一化，降级为提示")
        elif label:
            self._record(i, LOW,
                         "检测到路径拼接，含不可信源，但当前行未见 readFile/writeFile/"
                         "sendFile 等 IO 汇，源到汇不可达，降级为提示", source=label)
        else:
            self._record(i, LOW,
                         "检测到路径拼接，动态段来源未证（参数/局部变量未追溯到 HTTP 参数/"
                         "process.argv/process.env/上传文件名），降级为提示")

    def _has_check(self, args: str) -> bool:
        names = set(re.findall(r"[A-Za-z_$][\w$]*", args))
        return bool(names & self.sanitized_vars)

    def _record(self, line: int, severity: str, detail: str,
                source: str = "", sink: str = ""):
        rank = {HIGH: 3, MEDIUM: 2, LOW: 1, DROP: 0}
        prev = self.result.line_verdicts.get(line)
        if prev is not None and rank.get(prev[0], 0) >= rank.get(severity, 0):
            return
        self.result.line_verdicts[line] = (severity, detail)
        self.result.findings = [f for f in self.result.findings if f.line != line]
        if severity != DROP:
            self.result.findings.append(PathTaintFinding(
                line=line, severity=severity, detail=detail,
                source=source, sink=sink))


def _strip_js_comment(line: str) -> str:
    idx = line.find("//")
    if idx >= 0:
        # 避免把 URL 里的 // 当注释：仅在 // 前无冒号时截断
        before = line[:idx]
        if ":" not in before[-2:]:
            return before
    return line


def _balanced_args(text: str, open_idx: int) -> str:
    if open_idx < 0 or open_idx >= len(text) or text[open_idx] != "(":
        return ""
    depth = 0
    quote = ""
    for i in range(open_idx, len(text)):
        ch = text[i]
        if quote:
            if ch == quote and text[i - 1] != "\\":
                quote = ""
            continue
        if ch in "\"'`":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return text[open_idx + 1:i]
    return text[open_idx + 1:]


def _split_top_level(text: str) -> List[str]:
    """按顶层逗号切参数，忽略字符串/括号内的逗号。"""
    parts: List[str] = []
    buf: List[str] = []
    depth = 0
    quote = ""
    for i, ch in enumerate(text):
        if quote:
            buf.append(ch)
            if ch == quote and (i == 0 or text[i - 1] != "\\"):
                quote = ""
            continue
        if ch in "\"'`":
            quote = ch
            buf.append(ch)
        elif ch in "([{":
            depth += 1
            buf.append(ch)
        elif ch in ")]}":
            depth -= 1
            buf.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf).strip())
    return [p for p in parts if p]


def _js_path_args(sink: str, raw_args: str) -> List[str]:
    parts = _split_top_level(raw_args)
    if not parts:
        return []
    # rename(old, new) / copyFile(src, dest)：两个实参都是路径。
    if re.search(r"rename|copyFile|cpSync", sink, re.IGNORECASE):
        return parts[:2]
    return [parts[0]]


def analyze_python(content: str, filepath: str = "", cross=None) -> PathTaintResult:
    """分析 Python 文件的路径污点，返回逐行结论与可上报条目。

    cross 为跨模块事实（`path_taint_cross.CrossModuleFacts`）：给出被引模块里
    「形参直达汇」与「返回值带污点」的摘要，供 1–2 跳跨模块传播使用；缺省时
    退化为同文件分析。
    """
    try:
        return _PyTaint(content, cross).result
    except Exception:  # noqa: BLE001 —— 污点分析失败不阻断主审计，按未解析处理
        return PathTaintResult(parsed=False)


def analyze_javascript(content: str, filepath: str = "") -> PathTaintResult:
    """分析 JS/TS 文件的路径污点（轻量行级，无跨文件解析）。

    filepath 用于测试/夹具范围降级（测试文件 high 降为 low，见 issue #19）。
    """
    try:
        return _JsTaint(content, filepath).analyze()
    except Exception:  # noqa: BLE001
        return PathTaintResult(parsed=False)
