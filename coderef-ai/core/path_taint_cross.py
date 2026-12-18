# -*- coding: utf-8 -*-
"""跨模块污点摘要（PATH-TAINT-XFILE）

`path_taint` 原本只做同文件 1–2 跳，函数参数一旦来自别的模块就只能记
「来源未证」。本模块沿 **import 图** 做有界摘要，把跨模块 1–2 跳补齐：

- 形参直达汇：`def load(root, name): open(os.path.join(root, name))`
  → 摘要 `load: {name: (idx, 1, "core/io.py:12 open")}`；
- 返回值带污点：`def get_name(): return request.args["f"]`
  → 摘要 `taint_returns["get_name"] = "HTTP 请求参数/体/头"`；
- 形参原样返回：`def ident(x): return x`
  → 摘要 `returns_param_idx["ident"] = {0}`，由调用点的实参污点决定；
- 返回值已归一化：`def safe_name_for(raw): return os.path.basename(raw)`
  → 摘要 `returns_sanitized`，调用点据此视为净化点。

规模控制（只沿 import 图，不做全仓两两比对）：
- 只为被扫描文件真正 import 到的模块建摘要，按路径记忆化（每模块一轮）；
- 跳数上限 2，模块数上限 `_MAX_FILES`，单文件摘要上限 `_MAX_BYTES`；
- 循环 import 用 `_building` 集合截断，命中即按空摘要处理。

本模块单向依赖 `path_taint`；`path_taint` 不反向 import 本模块（用鸭子类型
接收 `CrossModuleFacts`），避免环。
"""

import ast
import os
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set, Tuple

from core.path_taint import _PyTaint

# 摘要深度（跳）与规模上限：超界即按「未证」处理，不扩散到全仓。
_MAX_HOPS = 2
_MAX_FILES = 5000
_MAX_BYTES = 2 * 1024 * 1024

# 建索引时跳过的目录（与 ASA 扫描口径一致，含 vendor 发行副本）。
_SKIP_DIRS = {
    "__pycache__", "node_modules", ".git", "venv", ".venv", "env", "Lib",
    "lib", "lib64", "site-packages", "dist-packages", "third_party",
    ".gitnexus", "data", "docs", "reports", "cache", "coderef-report",
    "logs", "build", "dist", "tests", "test", "e2e", "vendor", ".pytest_cache",
}


@dataclass
class CrossModuleFacts:
    """单个文件用到的跨模块事实（键为调用点写法，如 `io.load` / `load`）。"""

    # 调用名 -> 形参名 -> (形参序号, 跳数, "相对路径:行 汇名")
    sink_params: Dict[str, Dict[str, Tuple[int, int, str]]] = field(default_factory=dict)
    # 调用名 -> 返回值污点来源说明
    taint_returns: Dict[str, str] = field(default_factory=dict)
    # 调用名 -> 原点返回的形参序号集合
    returns_param_idx: Dict[str, Set[int]] = field(default_factory=dict)
    # 调用名 -> 返回值经过归一化/白名单校验（跨模块净化点）
    returns_sanitized: Set[str] = field(default_factory=set)
    # 成功解析到项目内模块的 import 条数；>0 说明跨模块分析已尝试
    resolved_imports: int = 0


@dataclass
class _ModuleSummary:
    sink_params: Dict[str, Dict[str, Tuple[int, int, str]]] = field(default_factory=dict)
    taint_returns: Dict[str, str] = field(default_factory=dict)
    returns_param_idx: Dict[str, Set[int]] = field(default_factory=dict)
    returns_sanitized: Set[str] = field(default_factory=set)


class PathTaintProject:
    """按项目根建立模块索引与函数摘要，供逐文件分析取跨模块事实。"""

    def __init__(self, project_root: str):
        self.root = os.path.abspath(project_root)
        self._index: Optional[Dict[str, str]] = None
        self._cache: Dict[str, _ModuleSummary] = {}
        self._building: Set[str] = set()

    # ─── 模块索引 ───

    def _module_index(self) -> Dict[str, str]:
        if self._index is not None:
            return self._index
        index: Dict[str, str] = {}
        count = 0
        for root, dirs, files in os.walk(self.root):
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in _SKIP_DIRS]
            for name in files:
                if not name.endswith(".py"):
                    continue
                full = os.path.join(root, name)
                rel = os.path.relpath(full, self.root).replace(os.sep, "/")
                index[rel] = full
                count += 1
                if count >= _MAX_FILES:
                    self._index = index
                    return index
        self._index = index
        return index

    def _resolve_module(self, dotted: str) -> Optional[str]:
        """把点分模块名解析到项目内文件；取最短后缀匹配，避免贪心串到子包。"""
        if not dotted:
            return None
        base = dotted.replace(".", "/")
        cands = (base + ".py", base + "/__init__.py")
        best: Optional[str] = None
        for cand in cands:
            for rel in self._module_index():
                if rel == cand or rel.endswith("/" + cand):
                    if best is None or len(rel) < len(best):
                        best = rel
        return best

    @staticmethod
    def _package_of(relpath: str) -> str:
        parts = relpath.split("/")[:-1]
        return ".".join(parts)

    # ─── import 解析 ───

    def _import_targets(self, tree: ast.AST, relpath: str
                        ) -> List[Tuple[str, str, Optional[str]]]:
        """返回 [(调用点键, 目标相对路径, 目标函数名或 None)]。

        键与 `_PyTaint._callee_key` 一致：`import io` + `io.load()` → `io.load`；
        `from io import load` → `load`。函数名为 None 表示整模块导入，键后缀待展开。
        """
        out: List[Tuple[str, str, Optional[str]]] = []
        package = self._package_of(relpath)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    target = self._resolve_module(alias.name)
                    if target:
                        out.append((alias.asname or alias.name, target, None))
            elif isinstance(node, ast.ImportFrom):
                if node.level:
                    base = package.split(".") if package else []
                    keep = len(base) - (node.level - 1)
                    base = base[:max(0, keep)]
                    parts = ([p for p in base if p] +
                             ([node.module] if node.module else []))
                    dotted = ".".join(parts)
                else:
                    dotted = node.module or ""
                target = self._resolve_module(dotted)
                if not target:
                    continue
                for alias in node.names:
                    if alias.name == "*":
                        continue
                    out.append((alias.asname or alias.name, target, alias.name))
        return out

    # ─── 摘要 ───

    def _summary(self, relpath: str) -> _ModuleSummary:
        """单模块摘要，按路径记忆化：每个模块只分析一次。

        跳数不是缓存键——摘要本身只做 1 跳，2 跳由引用方按 `min(hops+1, 2)`
        累加。这样 A↔B 循环 import 也有界：`_building` 命中即返回空摘要。
        """
        if relpath in self._cache:
            return self._cache[relpath]
        if relpath in self._building:
            return _ModuleSummary()
        full = self._module_index().get(relpath)
        if not full:
            return _ModuleSummary()
        try:
            if os.path.getsize(full) > _MAX_BYTES:
                return _ModuleSummary()
            with open(full, "r", encoding="utf-8", errors="ignore") as fh:
                content = fh.read()
        except OSError:
            return _ModuleSummary()

        self._building.add(relpath)
        try:
            summary = self._build_summary(content, relpath)
        finally:
            self._building.discard(relpath)
        self._cache[relpath] = summary
        return summary

    def _build_summary(self, content: str, relpath: str) -> _ModuleSummary:
        summary = _ModuleSummary()
        try:
            pt = _PyTaint(content, None, analyze=False)
        except Exception:  # noqa: BLE001 —— 摘要失败按空处理，不影响主流程
            return summary
        if not pt.result.parsed:
            return summary

        child = self._facts(content, relpath)

        for fname, defs in pt.funcs.items():
            for sid, fnode in defs:
                if self._is_method(pt, sid):
                    continue  # 只做模块级函数：方法调用点解析成本高且易误配
                self._summarize_function(pt, sid, fname, relpath, summary, child)
        return summary

    @staticmethod
    def _is_method(pt: _PyTaint, sid: int) -> bool:
        cur: Optional[int] = pt.scopes[sid]["parent"]
        while cur is not None:
            if pt.scopes[cur]["kind"] == "class":
                return True
            cur = pt.scopes[cur]["parent"]
        return False

    def _summarize_function(self, pt: _PyTaint, sid: int, fname: str,
                            relpath: str, summary: _ModuleSummary,
                            child: Optional[CrossModuleFacts]):
        params = pt.scopes[sid]["params"]
        # 形参直达汇（1 跳）：实参来源未证、汇前无白名单校验
        if params:
            for csid, call in pt.calls:
                if csid != sid:
                    continue
                arg, sink = pt._sink_path_arg(call, sid)
                if arg is None:
                    continue
                prov = pt._prov(arg, sid)
                if prov.tainted or not prov.unknown:
                    continue
                if prov.sanitized or pt._sanitizer_for(arg, sid, call.lineno):
                    continue
                where = f"{relpath}:{call.lineno} {sink}"
                for pname in pt.param_deps(arg, sid):
                    summary.sink_params.setdefault(fname, {}).setdefault(
                        pname, (params[pname], 1, where))
        # 形参中转（2 跳）：本函数把形参继续传给被引模块的「形参直达汇」
        if child is not None and params:
            for csid, call in pt.calls:
                if csid != sid:
                    continue
                key = pt._callee_key(call)
                spec = child.sink_params.get(key)
                if not spec:
                    continue
                args = list(call.args)
                kwargs = {k.arg: k.value for k in call.keywords if k.arg}
                for pname, (idx, hops, where) in spec.items():
                    target = args[idx] if idx < len(args) else kwargs.get(pname)
                    if target is None:
                        continue
                    for dep in pt.param_deps(target, sid):
                        summary.sink_params.setdefault(fname, {}).setdefault(
                            dep, (params[dep], min(hops + 1, _MAX_HOPS), where))
        # 返回值：直接返回不可信源 / 原样返回形参 / 返回被引模块的污点返回值
        for node in pt._iter_scope_nodes(sid):
            if not isinstance(node, ast.Return) or node.value is None:
                continue
            prov = pt._prov(node.value, sid)
            # 返回值已归一化（如 `return os.path.basename(raw)`）：调用点据此
            # 视为净化点，不能继续按「原样返回形参」把污点带给调用方。
            if prov.sanitized:
                summary.returns_sanitized.add(fname)
                continue
            if prov.tainted:
                summary.taint_returns.setdefault(
                    fname, "、".join(sorted(prov.sources)) or "不可信输入")
                continue
            if child is not None and isinstance(node.value, ast.Call):
                key = pt._callee_key(node.value)
                if key in child.taint_returns:
                    summary.taint_returns.setdefault(fname, child.taint_returns[key])
                    continue
            deps = pt.param_deps(node.value, sid)
            idxs = {params[d] for d in deps if d in params}
            if idxs:
                summary.returns_param_idx.setdefault(fname, set()).update(idxs)

    # ─── 对外事实 ───

    def _facts(self, content: str, relpath: str) -> CrossModuleFacts:
        facts = CrossModuleFacts()
        try:
            tree = ast.parse(content)
        except SyntaxError:
            return facts
        for key, target, symbol in self._import_targets(tree, relpath):
            summary = self._summary(target)
            facts.resolved_imports += 1
            if symbol is None:
                for fname, spec in summary.sink_params.items():
                    facts.sink_params[f"{key}.{fname}"] = spec
                for fname, label in summary.taint_returns.items():
                    facts.taint_returns[f"{key}.{fname}"] = label
                for fname, idxs in summary.returns_param_idx.items():
                    facts.returns_param_idx[f"{key}.{fname}"] = set(idxs)
                for fname in summary.returns_sanitized:
                    facts.returns_sanitized.add(f"{key}.{fname}")
            else:
                if symbol in summary.sink_params:
                    facts.sink_params[key] = summary.sink_params[symbol]
                if symbol in summary.taint_returns:
                    facts.taint_returns[key] = summary.taint_returns[symbol]
                if symbol in summary.returns_param_idx:
                    facts.returns_param_idx[key] = set(summary.returns_param_idx[symbol])
                if symbol in summary.returns_sanitized:
                    facts.returns_sanitized.add(key)
        return facts

    def facts_for(self, filepath: str, content: Optional[str] = None) -> CrossModuleFacts:
        """取某文件的跨模块事实；filepath 不在项目内时返回空事实。"""
        try:
            rel = os.path.relpath(os.path.abspath(filepath), self.root)
        except ValueError:
            return CrossModuleFacts()
        if rel.startswith(".."):
            return CrossModuleFacts()
        rel = rel.replace(os.sep, "/")
        if content is None:
            if rel not in self._module_index():
                return CrossModuleFacts()
            try:
                with open(self._module_index()[rel], "r",
                          encoding="utf-8", errors="ignore") as fh:
                    content = fh.read()
            except OSError:
                return CrossModuleFacts()
        return self._facts(content, rel)

    def result_for(self, content: str, filepath: str):
        """便捷入口：直接拿到合并了跨模块事实的逐行结论。"""
        from core.path_taint import analyze_python
        return analyze_python(content, filepath, self.facts_for(filepath, content))
