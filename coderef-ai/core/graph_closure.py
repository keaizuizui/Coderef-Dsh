# -*- coding: utf-8 -*-
"""
graph_closure — 知识图谱读取 + 下游闭包遍历（共享辅助）

背景：flow_verify（步骤级流程验证）与 wiki_cross_verify（目录级交叉验证）
各自实现了 load_graph / file_base / 下游闭包 BFS，逻辑高度相似。本模块把
这一共享的"静态确证"底座抽到一起，避免图谱 schema 变更时两处分叉。

设计原则：
- 纯静态、确定性：只读知识图谱 CALLS 边，不依赖 LLM。
- 零内部依赖：只依赖标准库，可被任何 core 模块安全复用。
"""

import json
import os
import sqlite3
from collections import defaultdict
from typing import Dict, List, Set, Tuple


def load_graph(db_path: str) -> Tuple[Dict[str, dict], Dict[str, List[str]]]:
    """返回 (nodes, adj)，adj 仅含 CALLS 边（source -> [targets]）。"""
    if not os.path.isfile(db_path):
        raise FileNotFoundError(f"知识图谱数据库不存在: {db_path}")
    nodes: Dict[str, dict] = {}
    adj: Dict[str, List[str]] = defaultdict(list)
    con = sqlite3.connect(db_path)
    try:
        con.row_factory = sqlite3.Row
        for r in con.execute(
                "SELECT id,type,name,file_path,start_line,end_line,props FROM nodes"):
            d = dict(r)
            try:
                d["props"] = json.loads(d["props"] or "{}")
            except Exception:
                d["props"] = {}
            nodes[r["id"]] = d
        for r in con.execute("SELECT source,target FROM edges WHERE type='CALLS'"):
            adj[r["source"]].append(r["target"])
    finally:
        con.close()
    return nodes, adj


def _is_test_module_name(module: str) -> bool:
    """模块相对路径是否位于顶层 test/ 或 tests/（与 arch_audit 同口径）。"""
    if not module:
        return False
    top = module.replace("\\", "/").split("/", 1)[0]
    return top in ("test", "tests")


def _resolve_module_ref(ref: str, importer: str, module_keys: Set[str]) -> str:
    """把导入串（点分/相对）解析为图谱里的模块路径；解析不到返回空串。

    只用于延迟导入标注的可选展开（include_deferred=true），不参与默认建边。
    """
    raw = (ref or "").strip()
    if not raw:
        return ""
    if raw.startswith("."):
        level = len(raw) - len(raw.lstrip("."))
        rest = raw.lstrip(".")
        base = importer.replace("\\", "/").split("/")[:-1]
        keep = max(0, len(base) - (level - 1))
        parts = base[:keep] + ([rest.replace(".", "/")] if rest else [])
        key = "/".join(p for p in parts if p)
    else:
        key = raw.replace(".", "/")
    if not key:
        return ""
    candidates = [key, key + "/__init__"]
    for cand in candidates:
        if cand in module_keys:
            return cand
    # 与 _resolve_import_target 同口径：逐段前缀缩减，命中项目内模块即止。
    parts = key.split("/")
    for i in range(len(parts), 0, -1):
        cand = "/".join(parts[:i])
        if cand in module_keys:
            return cand
        if cand + "/__init__" in module_keys:
            return cand + "/__init__"
    return ""


def load_import_graph(db_path: str, project_path: str = "",
                      exclude_dirs=None, include_deferred: bool = False):
    """读取 IMPORTS 边并映射为模块级导入图。

    Returns:
        (import_adj, deferred_refs)
        import_adj     {模块相对路径: [下游模块相对路径, ...]}（已排序去重）
        deferred_refs  {模块相对路径: [函数内延迟导入串, ...]}

    口径：
    - 仅读 `edges.type='IMPORTS'`，`mod:*` 节点 id 映射为模块相对路径；
    - 沿用 filter_excluded（whitelist/排除目录实时生效）与顶层 test/tests 排除；
    - 函数内延迟导入默认只标注、不建边；`include_deferred=True` 才展开；
    - `__init__` 纯再导出（模块内无函数/类符号）到自身子包的边不参与环检测，
      避免「包再导出 + 子模块 import 包」被误报成导入期环。
    """
    nodes, _ = load_graph(db_path)
    raw: Dict[str, List[str]] = defaultdict(list)
    con = sqlite3.connect(db_path)
    con.row_factory = sqlite3.Row
    try:
        for r in con.execute("SELECT source,target FROM edges WHERE type='IMPORTS'"):
            raw[r["source"]].append(r["target"])
    finally:
        con.close()

    if exclude_dirs:
        nodes, raw = filter_excluded(nodes, raw, project_path, exclude_dirs)

    id2mod = {nid: nid[4:] for nid in nodes if nid.startswith("mod:")}
    module_keys = set(id2mod.values())
    symbol_files = {
        (n.get("file_path") or "").replace("\\", "/")
        for n in nodes.values()
        if n.get("type") in ("function", "method", "class")
    }

    def _is_pure_reexport_init(mod: str) -> bool:
        if not (mod == "__init__" or mod.endswith("/__init__")):
            return False
        node = nodes.get(f"mod:{mod}") or {}
        fp = (node.get("file_path") or "").replace("\\", "/")
        return bool(fp) and fp not in symbol_files

    def _own_package(mod: str) -> str:
        return mod.rsplit("/", 1)[0] if "/" in mod else ""

    adj: Dict[str, set] = defaultdict(set)
    for src, targets in raw.items():
        ms = id2mod.get(src)
        if not ms or _is_test_module_name(ms):
            continue
        pure_init = _is_pure_reexport_init(ms)
        pkg_prefix = (_own_package(ms) + "/") if _own_package(ms) else ""
        for tgt in targets:
            mt = id2mod.get(tgt)
            if not mt or _is_test_module_name(mt) or mt == ms:
                continue
            # 纯再导出：忽略 __init__ 指向自身子包的导入期边（它只是把子模块
            # 的名字提到包命名空间，不构成包与子模块互相依赖）。
            if pure_init and mt.startswith(pkg_prefix):
                continue
            adj[ms].add(mt)

    deferred_refs: Dict[str, List[str]] = {}
    for nid, n in nodes.items():
        if not nid.startswith("mod:"):
            continue
        refs = [str(x).strip() for x in
                ((n.get("props") or {}).get("deferred_imports") or [])
                if str(x).strip()]
        if refs:
            deferred_refs[nid[4:]] = sorted(set(refs))

    if include_deferred:
        for ms, refs in deferred_refs.items():
            if _is_test_module_name(ms):
                continue
            for ref in refs:
                mt = _resolve_module_ref(ref, ms, module_keys)
                if mt and mt != ms and not _is_test_module_name(mt):
                    adj[ms].add(mt)

    return {m: sorted(t) for m, t in adj.items()}, deferred_refs


def filter_excluded(nodes, adj, project_path, exclude_dirs):
    """过滤掉排除目录下的节点与相关 CALLS 边（whitelist dir 实时生效）。

    图谱构建时已应用 exclude_dirs，但 whitelist 变更后旧图谱不会自动重建；
    差距分析/架构诊断在加载图谱后实时过滤，避免备份目录噪声重入治理工作项
    （外部反馈：gov_start 不吃 whitelist 目录排除）。
    """
    if not exclude_dirs:
        return nodes, adj
    from core.code_knowledge_graph import _is_excluded_path
    drop = {nid for nid, n in nodes.items()
            if _is_excluded_path(n.get("file_path") or "", project_path, exclude_dirs)}
    if not drop:
        return nodes, adj
    nodes2 = {nid: n for nid, n in nodes.items() if nid not in drop}
    adj2 = {}
    for src, tgts in adj.items():
        if src in drop:
            continue
        kept = [t for t in tgts if t not in drop]
        if kept:
            adj2[src] = kept
    return nodes2, adj2


def load_call_edges(db_path: str) -> Dict[Tuple[str, str], List[dict]]:
    """加载全部 CALLS 边的 props（含 line / full_name / keyword_args）。

    同一对 (source, target) 可能在多处被调用，返回 list 保留全部调用点，
    避免 dict 覆盖只留最后一个调用点的 line / keyword_args（参数契约漏报根因）。
    与 load_graph 分离，避免破坏 `nodes, adj = load_graph(...)` 的三处既有调用方。
    """
    out: Dict[Tuple[str, str], List[dict]] = defaultdict(list)
    con = sqlite3.connect(db_path)
    con.row_factory = sqlite3.Row
    try:
        for r in con.execute(
                "SELECT source,target,props FROM edges WHERE type='CALLS'"):
            try:
                props = json.loads(r["props"] or "{}")
            except Exception:
                props = {}
            out[(r["source"], r["target"])].append(props)
    finally:
        con.close()
    return out


def file_base(n: dict) -> str:
    return os.path.basename(n.get("file_path") or "") or ""


def downstream(adj: Dict[str, List[str]], start_id: str, max_depth: int = 8) -> Set[str]:
    """从 start_id 出发，沿 CALLS 边遍历下游闭包（BFS，有深度上限）。"""
    seen = {start_id}
    frontier = {start_id}
    for _ in range(max_depth):
        nxt = set()
        for nid in frontier:
            for t in adj.get(nid, []):
                if t not in seen:
                    seen.add(t)
                    nxt.add(t)
        frontier = nxt
        if not frontier:
            break
    return seen