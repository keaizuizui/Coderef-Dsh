# Issue #6 盲复核证据包

用途：盲复核。本文件只包含 Issue 原文、环境信息、夹具脚本、复现命令、命令原始输出与代码片段。

## 1. 复核对象

| 项 | 值 |
|---|---|
| 仓库 | keaizuizui/Coderef-Dsh |
| Issue | #6 |
| 标题 | 环检测只报直接/短环，漏掉 26 模块的全图强连通分量 |
| 状态 | open（Backlog） |
| 创建时间 | 2026-12-19T09:07:49Z |
| 更新时间 | 2026-12-19T09:07:49Z |
| 作者 | keaizuizui（author_association=OWNER） |
| 评论 | 0 条（`get_comments` 原始返回 `[]`） |
| 抓取时间（UTC） | 2026-12-19T10:58:29Z |

### 1.1 Issue 原文（逐字，完整 body）

```text
现象：环检测只列出直接（2 节点）或短环。被测仓库删掉一条 `utils → base` 的直接 import 后，报告显示 0 环；但按模块级 import 图求强连通分量，`utils` 所在分量仍有 26 个模块：

`utils → server.utils → utils.core → tools_registry → kb_doc_api → base → knowledge_base.utils → server.utils`

验证：
1. 同一份代码跑环检测，结果 0 环。
2. 对同一 import 图求 SCC（如 `networkx.strongly_connected_components`），得到含 26 个模块的分量。

两者结论矛盾，说明检测只覆盖局部边。

影响：跨 4~5 跳的架构越界与循环依赖被漏报，用户会误以为边界已清理，对齐度/环报告不能作为验收依据。

建议：改为对全图求 SCC（含函数内延迟 import，至少单独标注），输出分量规模与全部成员；报告中区分「导入时成环」和「静态图成环」，避免只报短环。
```

### 1.2 原文关键句（逐字摘录）

> 现象：环检测只列出直接（2 节点）或短环。被测仓库删掉一条 `utils → base` 的直接 import 后，报告显示 0 环；但按模块级 import 图求强连通分量，`utils` 所在分量仍有 26 个模块：

> 两者结论矛盾，说明检测只覆盖局部边。

> 影响：跨 4~5 跳的架构越界与循环依赖被漏报，用户会误以为边界已清理，对齐度/环报告不能作为验收依据。

> 建议：改为对全图求 SCC（含函数内延迟 import，至少单独标注），输出分量规模与全部成员；报告中区分「导入时成环」和「静态图成环」，避免只报短环。

## 2. 环境信息

```console
$ git rev-parse HEAD
5bd9795abcf53fbd4fcd19f593fd3eb18243b44b
$ git branch --show-current
trae/agent-56c960be936740de
$ node -p "require('./coderef-dsh/package.json').version"
6.6.0
$ git tag -l
(无输出)
$ git ls-remote --tags origin
7b2d78ed17664a0be38326fe9a2a5f7f3686a3eb	refs/tags/v6.5.0
ad1f6bb9281583cb20d7b8893a82aa96f4ca9698	refs/tags/v6.5.0^{}
46fcc86e04cfcef28105026ae0ecfa9b5d80ac6b	refs/tags/v6.5.1
869aa280fb21548af965242208f818d237976ece	refs/tags/v6.5.1^{}
55844249971fbff53e0187c18aaad22303bf2e83	refs/tags/v6.5.2
da5117e6abf7290cb9b163a0806a6cafc5b12912	refs/tags/v6.5.2^{}
3452e54bcbf8a4145c98f7d5bbab261e9527303a	refs/tags/v6.5.3
537b54f197e9b56c7eaea9e9d665d8b3e2d6809b	refs/tags/v6.5.3^{}
481f000e80ed6d64793b5f241151be9327f1830d	refs/tags/v6.6.0
5bd9795abcf53fbd4fcd19f593fd3eb18243b44b	refs/tags/v6.6.0^{}
$ python3 -V
Python 3.13.5
$ node -v
v22.23.4
$ uname -srm
Linux 6.18.5 x86_64
$ date -u
2026年 12月 19日 星期六 10:58:29 UTC
$ git status --short
(无输出)
```

## 3. 复现夹具脚本（完整、逐字）

文件：`/tmp/issue6_fixture.py`

```python
# -*- coding: utf-8 -*-
"""Issue #6 盲复核夹具：26 模块 import 环，对比 CALLS 图与 IMPORTS 图。

所有产物落在 tempfile.mkdtemp() 下，不写被测仓库。
运行方式（仓库根为 /workspace/Coderef-Dsh-4ykh3xvh）：
    cd /workspace/Coderef-Dsh-4ykh3xvh/coderef-ai
    PYTHONPATH=. python3 /tmp/issue6_fixture.py
"""

import json
import os
import sqlite3
import tempfile

from core.arch_audit import audit, find_sccs
from core.ast_parser import AstParser
from core.code_analyzer import CodeAnalyzer
from core.code_knowledge_graph import CodeKnowledgeGraph

try:
    from loguru import logger
    logger.remove()
except Exception:
    pass

N = 26


def write_file(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


def build_project(mutual_call):
    root = tempfile.mkdtemp(prefix="issue6_")
    pkg = os.path.join(root, "pkg")
    write_file(os.path.join(pkg, "__init__.py"), "")
    for i in range(N):
        nxt = (i + 1) % N
        write_file(
            os.path.join(pkg, "m%d.py" % i),
            "from pkg.m%d import f%d\n\n\ndef f%d():\n    return %d\n" % (nxt, nxt, i, i),
        )
    # m0 同时调用 f1、f2；m2 不回调 m0，因此仅凭这一条不会在 CALLS 图成环。
    write_file(
        os.path.join(pkg, "m0.py"),
        "from pkg.m1 import f1\nfrom pkg.m2 import f2\n\n\ndef f0():\n    return f1() + f2()\n",
    )
    if mutual_call:
        # m1 回调 m0，形成 m0 <-> m1 的 2 节点 CALLS 环。
        write_file(
            os.path.join(pkg, "m1.py"),
            "from pkg.m2 import f2\nfrom pkg.m0 import f0\n\n\ndef f1():\n    return f0()\n",
        )
    parser = AstParser()
    ast = {}
    for dirpath, _, names in os.walk(pkg):
        for name in sorted(names):
            if name.endswith(".py"):
                path = os.path.join(dirpath, name)
                ast[path] = parser.parse(path)
    db = os.path.join(root, ".coderef", "kg", "issue6.db")
    os.makedirs(os.path.dirname(db), exist_ok=True)
    kg = CodeKnowledgeGraph(root, db_path=db)
    try:
        stats = kg.build(
            analysis=CodeAnalyzer().analyze_project(root, force_reanalyze=True),
            ast_results=ast,
            builder="issue6-blind",
        )
    finally:
        kg.close()
    return root, db, stats


def report(tag, mutual_call):
    root, db, stats = build_project(mutual_call)
    con = sqlite3.connect(db)
    calls = con.execute("SELECT COUNT(*) FROM edges WHERE type='CALLS'").fetchone()[0]
    imports = con.execute("SELECT COUNT(*) FROM edges WHERE type='IMPORTS'").fetchone()[0]
    rows = con.execute("SELECT source, target FROM edges WHERE type='IMPORTS'").fetchall()
    con.close()
    adj = {}
    for src, tgt in rows:
        src = src[4:] if src.startswith("mod:") else src
        tgt = tgt[4:] if tgt.startswith("mod:") else tgt
        if src != tgt:
            adj.setdefault(src, set()).add(tgt)
    sccs = [c for c in find_sccs({k: sorted(v) for k, v in adj.items()}) if len(c) >= 2]
    result = audit(root, db_path=db)
    print("=" * 76)
    print("scenario:", tag)
    print("project_root:", root)
    print("build_stats:", json.dumps(
        {k: stats.get(k) for k in ("nodes", "edges", "errors")}, ensure_ascii=False))
    print("calls_edges:", calls)
    print("imports_edges:", imports)
    print("import_scc_count:", len(sccs))
    print("import_scc_sizes:", sorted([len(c) for c in sccs], reverse=True))
    print("audit_summary:", json.dumps(result.get("summary"), ensure_ascii=False))
    print("audit_cycles:", json.dumps(result.get("cycles"), ensure_ascii=False))
    print("audit_cycle_details:", json.dumps(result.get("cycle_details"), ensure_ascii=False))


report("A import-cycle-only (no CALLS cycle)", False)
report("B import-cycle + 2-node CALLS cycle", True)
```

## 4. 复现命令

```console
$ cd /workspace/Coderef-Dsh-4ykh3xvh/coderef-ai
$ PYTHONPATH=. python3 /tmp/issue6_fixture.py
```

运行说明：夹具把被测项目建在 `tempfile.mkdtemp()` 下；`CodeAnalyzer` 会在 `coderef-ai/data/analysis_cache/` 写入分析缓存。

## 5. 命令原始输出（逐字，stderr 已并入 stdout）

```console
============================================================================
scenario: A import-cycle-only (no CALLS cycle)
project_root: /tmp/issue6_qinyocuk
build_stats: {"nodes": 53, "edges": 55, "errors": []}
calls_edges: 2
imports_edges: 27
import_scc_count: 1
import_scc_sizes: [26]
audit_summary: {"health": 10.0, "health_label": "优秀", "cycles": 0, "god_modules": 0, "layer_violations": 0, "large_modules": 0, "function_recursions": 0, "self_loops": 0}
audit_cycles: []
audit_cycle_details: []
============================================================================
scenario: B import-cycle + 2-node CALLS cycle
project_root: /tmp/issue6_ibue2kza
build_stats: {"nodes": 53, "edges": 57, "errors": []}
calls_edges: 3
imports_edges: 28
import_scc_count: 1
import_scc_sizes: [26]
audit_summary: {"health": 7.0, "health_label": "良好", "cycles": 1, "god_modules": 0, "layer_violations": 0, "large_modules": 0, "function_recursions": 1, "self_loops": 0}
audit_cycles: [["pkg/m1", "pkg/m0"]]
audit_cycle_details: [{"modules": ["pkg/m1", "pkg/m0"], "min_cycle": ["pkg/m0", "pkg/m1", "pkg/m0"], "key_edges": [{"source": "pkg/m0", "target": "pkg/m1", "reverse": false}, {"source": "pkg/m1", "target": "pkg/m0", "reverse": false}], "size": 2, "hint_large_scc": false}]
```

## 6. 相关文件、行号与代码片段

### coderef-ai/config/settings.py · L32-L39

```python
# 架构腐化诊断（arch_audit.py）
ARCH_SCC_CYCLE_MIN_SIZE = 2                # 模块 CALLS 图 SCC 大小 ≥2 或自环即视为循环依赖
ARCH_GOD_FAN_OUT_THRESHOLD = 15            # 模块扇出超过此值视为上帝模块（依赖过多下游）
ARCH_LARGE_MODULE_SYMBOL_THRESHOLD = 20    # 单模块符号数超过此值视为异常规模
ARCH_HEALTH_WEIGHT_CYCLE = 3.0             # 每个循环依赖扣分权重（封顶 6.0）
ARCH_HEALTH_WEIGHT_GOD = 1.0               # 每个上帝模块扣分权重（封顶 2.0）
ARCH_HEALTH_WEIGHT_LAYER = 1.0             # 每个分层违例扣分权重（封顶 2.0）
ARCH_HEALTH_WEIGHT_LARGE = 0.5             # 每个大模块扣分权重（封顶 2.0）
```

### coderef-ai/core/graph_closure.py · L21-L42

```python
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
```

### coderef-ai/core/arch_audit.py · L143-L181

```python
def build_module_graph(nodes: Dict[str, dict],
                       adj: Dict[str, List[str]],
                       project_path: str = "") -> Dict[str, List[str]]:
    """把符号级 CALLS 边聚合为模块级依赖图（剔除自环）。

    返回 (mod_adj, self_edges)：
      mod_adj    {模块名: [下游模块, ...]（去重、排序）}
      self_edges 存在模块内递归（自环）调用的模块名集合。
    模块名用相对路径，区分不同目录下的同名文件，避免边被错误合并。

    O-C1：位于顶层 test/tests 目录下的测试模块（源或目标）直接不放入
    mod_adj/self_edges，使 downstream 的 cycles/god/layer/large 天然干净。
    """
    mod_adj: Dict[str, set] = defaultdict(set)
    self_edges: set = set()
    # Major(CodeRabbit)：模块内"符号级"调用也可能是线性（a()→b()→c()）而非环，
    # 不能把模块内任意调用都当自环。单独按符号建模块内子图，仅在模块内存在符号
    # 直接自调用、或符号图形成环（SCC≥2）时，才标记为"模块内自环"。
    intra_self: set = set()            # 模块名集合：存在符号直接自调用
    intra_adj: Dict[str, Dict[str, set]] = defaultdict(lambda: defaultdict(set))
    for src, targets in adj.items():
        ms = module_of(nodes.get(src, {}), project_path)
        if not ms or _is_test_path(ms):
            continue
        for tgt in targets:
            mt = module_of(nodes.get(tgt, {}), project_path)
            if not mt or _is_test_path(mt):
                continue
            if mt != ms:
                mod_adj[ms].add(mt)
            elif tgt == src:
                intra_self.add(ms)              # 符号直接调用自身 → 自环
            else:
                intra_adj[ms][src].add(tgt)     # 模块内符号级调用（剔除自调用边）
    for m, s_adj in intra_adj.items():
        if _has_symbol_cycle(s_adj):
            self_edges.add(m)
    self_edges |= intra_self
    return {m: sorted(t) for m, t in mod_adj.items()}, self_edges
```

### coderef-ai/core/arch_audit.py · L202-L262

```python
def _dfs_finish_order(adj: Dict[str, List[str]], all_nodes: set) -> List[str]:
    """正向迭代 DFS，返回节点完成顺序（后序）。栈模拟避免大项目递归溢出。"""
    visited = set()
    order: List[str] = []
    for v in all_nodes:
        if v in visited:
            continue
        stack = [(v, False)]
        while stack:
            node, processed = stack.pop()
            if processed:
                order.append(node)
                continue
            if node in visited:
                continue
            visited.add(node)
            stack.append((node, True))
            for w in adj.get(node, []):
                if w not in visited:
                    stack.append((w, False))
    return order


def _reverse_graph(adj: Dict[str, List[str]]) -> Dict[str, List[str]]:
    radj: Dict[str, List[str]] = defaultdict(list)
    for v, tars in adj.items():
        for w in tars:
            radj[w].append(v)
    return radj


def _collect_components(radj: Dict[str, List[str]], order: List[str]) -> List[List[str]]:
    """按完成逆序在反向图上迭代 DFS，每个连通栈即一个强连通分量。"""
    visited = set()
    comps: List[List[str]] = []
    for v in reversed(order):
        if v in visited:
            continue
        comp: List[str] = []
        stack = [v]
        visited.add(v)
        while stack:
            node = stack.pop()
            comp.append(node)
            for w in radj.get(node, []):
                if w not in visited:
                    visited.add(w)
                    stack.append(w)
        comps.append(comp)
    return comps


def find_sccs(adj: Dict[str, List[str]]) -> List[List[str]]:
    """在模块依赖图上求强连通分量（Kosaraju）。返回各分量内模块名列表。"""
    all_nodes = set(adj.keys())
    for tars in adj.values():
        all_nodes.update(tars)
    if not all_nodes:
        return []
    order = _dfs_finish_order(adj, all_nodes)
    return _collect_components(_reverse_graph(adj), order)
```

### coderef-ai/core/arch_audit.py · L289-L371

```python
def _min_cycle_path(graph: Dict[str, List[str]], comp: List[str]) -> Optional[List[str]]:
    """在强连通分量内找最短闭环（BFS + 前驱追踪）。

    外部反馈：cycle 只回超长模块列表，无法判断真伪。返回一条最小真环
    （模块名序列，首尾相同），供使用者一眼定位环的构成。
    BFS 用 dist/prev 记录最短路径树，仅在命中返回边时回溯重建环，
    避免为每个入队节点保存路径副本；加总探索工作量上限，保证大 SCC 下 audit 响应。
    """
    comp_set = set(comp)
    best = None
    work_budget = max(20000, len(comp) * 2000)
    for start in comp:
        dist = {start: 0}
        prev = {}
        queue = deque([start])
        while queue:
            node = queue.popleft()
            if best is not None and dist[node] + 1 >= len(best):
                continue  # 已无法比 best 更短，剪枝
            for nxt in graph.get(node, []):
                if nxt not in comp_set:
                    continue
                if nxt == start:
                    if best is None or dist[node] + 1 < len(best):
                        best = _rebuild_cycle(prev, node, start)
                    continue
                if nxt not in dist:
                    dist[nxt] = dist[node] + 1
                    prev[nxt] = node
                    queue.append(nxt)
                    work_budget -= 1
                    if work_budget <= 0:
                        return best
    return best


def _key_edges(min_cycle: List[str]) -> List[Dict]:
    """环路径上的边清单（起点/终点）；层可区分且方向异常（低→高）标注逆向。

    与 _layer_violations 同口径：下层依赖上层（lm < lt）才是分层违例/逆向边，
    上层依赖下层是正常依赖方向，不标注。
    """
    edges = []
    for i in range(len(min_cycle) - 1):
        a, b = min_cycle[i], min_cycle[i + 1]
        la, lb = _module_layer(a), _module_layer(b)
        edges.append({"source": a, "target": b, "reverse": la < lb})
    return edges


def _find_cycles(mod_adj: Dict[str, List[str]], self_edges: set, sc_min: int):
    """模块级 SCC 中区分「模块间真循环」与「模块内自环」。

    返回 (module_cycles, self_loops, cycle_details)：
      module_cycles  多模块 SCC（尺寸 ≥ sc_min）→ 模块间循环依赖，属架构腐化，参与健康分扣分
      self_loops     单模块分量且模块内存在符号互调/自环 → 模块内自环，
                     是大型单体正常协作形态（如 core/role_boundary 内部函数互调），
                     不当作循环依赖、不扣健康分（ 复核：原口径把模块内互调
                     全计入 cycles，致大型单体 health 被压到 0.0 过度悲观）
      cycle_details  每个环的最小真环路径 + 关键边 + 大环提示（外部反馈：环报得太粗
                     无法判断真伪，需展示最小环与具体边）
    """
    module_cycles: List[List[str]] = []
    self_loops: List[str] = []
    cycle_details: List[Dict] = []
    # 自环模块即使无跨模块边也不在 mod_adj，需并入 SCC 节点集才能被识别
    scc_adj = dict(mod_adj)
    for module in self_edges:
        scc_adj.setdefault(module, [])
    for comp in find_sccs(scc_adj):
        if len(comp) >= 2 and len(comp) >= sc_min:
            module_cycles.append(comp)
            min_cycle = _min_cycle_path(mod_adj, comp)
            cycle_details.append({
                "modules": comp,
                "min_cycle": min_cycle,
                "key_edges": _key_edges(min_cycle) if min_cycle else [],
                "size": len(comp),
                "hint_large_scc": len(comp) > _CYCLE_HINT_THRESHOLD,
            })
        elif len(comp) == 1 and comp[0] in self_edges:
            self_loops.append(comp[0])
    return module_cycles, self_loops, cycle_details
```

### coderef-ai/core/arch_audit.py · L460-L491

```python
def _health_summary(cycles: list, god: list, layer_viol: list, large: list,
                    no_code: bool = False) -> dict:
    """架构健康度（0-10）：循环/上帝模块/分层违例/异常规模扣分。

    O-D2：当项目无任何代码模块（知识图谱 nodes=0，纯文档+少量脚本项目
    常见）时健康度"不适用"。此时 health 置 None、health_label 置"无代码"，
    并附加 status 提示"无代码可评"，避免"空项目得分满分 10.0"掩盖
    "项目为空 / 尚未完成代码建图"的真实信息。该分支不影响 nodes>0 的
    正常评分逻辑（no_code=False 时行为与原实现完全一致）。
    """
    if no_code:
        return {
            "health": None, "health_label": "无代码",
            "cycles": len(cycles), "god_modules": len(god),
            "layer_violations": len(layer_viol), "large_modules": len(large),
            # Minor(CodeRabbit 复审)：no_code 也可能源于图谱只剩 test/tests 模块（nodes>0），
            # 不能声称 nodes=0。统一表述为"无非测试代码模块（测试模块除外）"。
            "status": "无代码可评（无非测试代码模块；健康度不适用）",
        }
    score = 10.0
    score -= min(6.0, len(cycles) * ARCH_HEALTH_WEIGHT_CYCLE)
    score -= min(2.0, len(god) * ARCH_HEALTH_WEIGHT_GOD)
    score -= min(2.0, len(layer_viol) * ARCH_HEALTH_WEIGHT_LAYER)
    score -= min(2.0, len(large) * ARCH_HEALTH_WEIGHT_LARGE)
    health = round(max(0.0, score), 1)
    label = ("优秀" if health >= 8.5 else "良好" if health >= 7.0 else
             "中等" if health >= 5.0 else "堪忧")
    return {
        "health": health, "health_label": label,
        "cycles": len(cycles), "god_modules": len(god),
        "layer_violations": len(layer_viol), "large_modules": len(large),
    }
```

### coderef-ai/core/arch_audit.py · L768-L828

```python
def audit(project_path: str, db_path: str = None,
          fan_out_threshold: int = None,
          large_symbol_threshold: int = None,
          scc_min_size: int = None,
          exclude_dirs: Optional[List[str]] = None) -> dict:
    """架构腐化诊断主入口。

    Args:
        project_path: 目标项目路径
        db_path: 知识图谱 db（缺省自动定位）
        fan_out_threshold: 上帝模块扇出阈值（缺省取 settings）
        large_symbol_threshold: 异常模块规模符号阈值（缺省取 settings）
        scc_min_size: 循环依赖 SCC 最小尺寸（缺省取 settings）
        exclude_dirs: 需排除的目录相对路径列表（whitelist dir 实时生效，
            加载图谱后过滤，避免旧图谱未排除的备份目录噪声进入诊断）。

    Returns:
        结构化诊断 dict：graph_stats / cycles / god_modules / fan_top /
        layer_violations / large_modules / summary（含 health 0-10）。
    """
    fo_t = fan_out_threshold if fan_out_threshold is not None else ARCH_GOD_FAN_OUT_THRESHOLD
    ls_t = large_symbol_threshold if large_symbol_threshold is not None else ARCH_LARGE_MODULE_SYMBOL_THRESHOLD
    sc_min = scc_min_size if scc_min_size is not None else ARCH_SCC_CYCLE_MIN_SIZE

    db = db_path or locate_kg_db(project_path)
    result = {"project_path": project_path, "tool": "coderef_arch_audit",
              "graph_stats": {"has_kg": False}, "summary": {}, "ok": False}
    if not db or not os.path.exists(db):
        result["summary"] = "知识图谱不存在，需先构建（coderef_audit / coderef_memory(action=sync)）"
        return result

    nodes, adj = load_graph(db)
    if exclude_dirs:
        nodes, adj = filter_excluded(nodes, adj, project_path, exclude_dirs)
    result["graph_stats"] = {
        "has_kg": True, "nodes": len(nodes),
        "calls_edges": sum(len(v) for v in adj.values()),
    }

    mod_adj, self_edges = build_module_graph(nodes, adj, project_path)
    result["graph_stats"]["modules"] = len(mod_adj)
    # 口径显式化（外部审计 D-9）：同一项目在不同工具里出现 4 个「模块数」，
    # 差异不是数据错，而是统计口径不同。把口径写进返回值，避免读者互相校对。
    result["graph_stats"]["modules_in_call_graph"] = len(mod_adj)
    result["graph_stats"]["modules_total"] = sum(
        1 for n in nodes.values() if n.get("type") == "module")
    result["graph_stats"]["scope_note"] = (
        "modules_total=图谱中的模块节点总数；modules_in_call_graph=参与调用关系的模块数"
        "（测试模块与无调用模块不计）；两者不同属正常口径差异")

    # 1) 循环依赖（模块级 SCC：模块间真循环 + 模块内自环分流，自环不扣健康分）
    module_cycles, self_loops, cycle_details = _find_cycles(mod_adj, self_edges, sc_min)
    # O-C3 + Major(CodeRabbit 复审)：同直接父包的子包互引（如 route/gin↔route/client_side）
    #  在业务上是同一模块/层内部的组件纠缠，单独透出为 package_cycles 作补充观察；
    #  但它们仍是文件级的真实循环依赖，不能因同包就完全不扣健康分。因此把全部
    #  module_cycles（含包内环）计入 cycles 参与扣分，package_cycles 仅作分类透出。
    package_cycles = [comp for comp in module_cycles
                      if len({_parent_package(m) for m in comp}) == 1]
    result["cycles"] = module_cycles
    result["cycle_details"] = cycle_details
    result["package_cycles"] = package_cycles
```

### coderef-ai/core/code_knowledge_graph.py · L1069-L1076

```python
            # 导入边：仅当 import 目标是项目内真实存在的模块才建边
            for imp in getattr(cf, "imports", []):
                target_mod = _resolve_import_target(imp, mod_ids)
                if not target_mod:
                    continue
                self._upsert_edge(KGEdge(
                    source=module_id, target=target_mod, type="IMPORTS",
                    props={"full": imp}))
```

### coderef-ai/core/code_knowledge_graph.py · L1142-L1191

```python
            # 调用关系 → CALLS 边
            for call in getattr(ar, "calls", []):
                # 尝试找到调用所在的函数（nodes 表行号优先，AST 结构兜底）
                caller_id = self._find_containing_node(rel, call.line)
                if not caller_id:
                    caller_id = self._ast_containing_method_id(
                        ar, module_key, call.line, class_ids)
                elif caller_id.startswith("class:"):
                    # 命中类节点说明调用位于类体内，但方法节点行号缺失/不准
                    # （如结构分析未收录该方法）时，类节点会把调用者粗化到类，
                    # 使 self/cls/实例化调用的作用域解析全部失效。用 AST 结构
                    # 定位到具体方法节点（且该节点确实已注册）才替换；否则保留
                    # 类节点，不退化成更粗的 module。
                    _ast_caller = self._ast_containing_method_id(
                        ar, module_key, call.line, class_ids)
                    if _ast_caller and self._node_exists(_ast_caller):
                        caller_id = _ast_caller
                if not caller_id:
                    caller_id = f"mod:{module_key}"

                # 被调用者解析优先级：
                #   1) self/cls 调用 → 按调用者所在模块+类构造完整方法 id；
                #   2) 实例化对象方法调用 → 从 import + 实例化推导变量宿主类；
                #   3) import 作用域解析 → 仅当被调符号确实由本文件的 import 引入，
                #      或就是本模块内的函数/类方法时才建边；
                #   4) 其余（datetime.now / params.get / json.dump / 任意属性链）
                #      一律放弃：按裸名全局匹配会把全仓同名调用吸到同一个 helper，
                #      外部实测 check 一个函数占 52% CALLS、66% 跨模块边无 import 依据。
                # 悬空防御：caller/callee 定位可能合成不存在的 id，建边前校验。
                if not self._node_exists(caller_id):
                    caller_id = f"mod:{module_key}"
                callee_id = None
                first, _, rest = call.func_name.partition(".")
                if first in ("self", "cls") and rest:
                    mid = self._caller_method_id(caller_id, rest)
                    callee_id = self._resolve_method_variant(mid) if mid else None
                if not callee_id:
                    callee_id = self._resolve_instance_call(call, var_host, caller_id)
                if not callee_id:
                    callee_id = self._resolve_scoped_call(
                        call.func_name, module_key, import_scope, function_hosts,
                        caller_id=caller_id)
                if callee_id and not self._node_exists(callee_id):
                    callee_id = None  # 悬空防御：不存在的 callee 不建边
                if callee_id:
                    self._upsert_edge(KGEdge(
                        source=caller_id, target=callee_id, type="CALLS",
                        props={"line": call.line, "full_name": call.func_name,
                               "keyword_args": list(getattr(call, "keyword_args", []))}))
                    n += 1
```

### coderef-ai/core/code_knowledge_graph.py · L1313-L1334

```python
    def _enrich_ast_symbol_props(self, ast_results: dict, only_files=None) -> None:
        """把 AST 侧的装饰器/导出/注册事实并入已存在的结构分析节点。"""
        for file_path, ar in ast_results.items():
            if only_files is not None and self._norm_path(file_path) not in only_files:
                continue
            if self._is_excluded(file_path):
                continue
            module_key = _module_key(self.project_path, file_path)

            # 函数内延迟导入只做标注，不建 IMPORTS 边：它不是模块导入期依赖，
            # 建边会让静态图报出假的"运行时循环依赖"、污染架构分层。
            lazy_mods = sorted({
                (getattr(imp, "module", "") or "")
                for imp in (list(getattr(ar, "local_imports", None) or [])
                            + list(getattr(ar, "imports", None) or []))
                if getattr(imp, "lazy", False) and getattr(imp, "module", "")
            })
            if lazy_mods:
                self._merge_node_props(
                    f"mod:{module_key}",
                    {"deferred_imports": lazy_mods,
                     "deferred_imports_note": "函数内延迟导入（非模块导入期依赖，不建 IMPORTS 边）"})
```

### coderef-ai/core/handlers_arch.py · L148-L155

```python
def _arch_audit(a: dict) -> str:
    """架构腐化诊断（coderef_arch_audit）—— 复用知识图谱 CALLS 边做模块级静态诊断"""
    from core.arch_audit import audit as arch_audit
    pp = a["project_path"]
    r = arch_audit(pp)
    r["tool"] = "coderef_arch_audit"
    r["project_path"] = pp
    return json.dumps(r, ensure_ascii=False)
```

### coderef-dsh/src/tools/declarations/arch-audit.js · L41-L49

```javascript
    description: [
      '用户说「审查一下架构现状」「哪个模块是活跃真身、哪些是孤本」「只看诊断、不要替我决定」「这个项目架构现在健康吗」时调用本工具。',
      '架构腐化诊断：基于知识图谱的 CALLS 边做模块级静态诊断，输出四类架构症状——',
      '循环依赖（cycles）、上帝模块（god_modules）、分层违例（layer_violations）、异常规模模块（large_modules），',
      '并聚合成 0–10 的架构健康度（summary.health）。纯静态、确定性，不调用模型，不替人做决定。',
      '',
      '结果里的健康度只在该项目**确实存在调用边**时才有意义：零条调用边时内核仍会给出"优秀"，',
      '那是建图失败的样子。本工具在零边时会拒绝输出结论，并在结论里写明依据了多少条调用边。',
      '同步等待诊断完成再返回；相对路径会按项目根解析。若内核报错/未执行，会把 status、task_id 与真实 error 一起透出。',
```

### coderef-dsh/src/tools/declarations/arch-audit.js · L116-L146

```javascript
  const stats = result.graph_stats
  if (!isObject(stats) || stats.has_kg !== true) {
    return {
      ok: false,
      reason: '知识图谱不存在（graph_stats.has_kg ≠ true），未产出架构健康度；'
        + '请先构建知识图谱（coderef_audit / coderef_memory(action=sync)）',
    }
  }

  const edges = stats.calls_edges
  if (typeof edges !== 'number' || !Number.isFinite(edges)) {
    return {
      ok: false,
      reason: '返回体缺少 graph_stats.calls_edges（调用边数），无法判断健康度由多少数据支撑',
    }
  }
  if (edges === 0) {
    return {
      ok: false,
      reason: '图谱零条边（calls_edges=0），架构健康度不可评：零边既可能是代码确实无跨模块调用，'
        + '也可能是建图失败——内核在零边时仍会给满分，不能把它当成架构结论',
    }
  }
  const inGraph = stats.modules_in_call_graph
  if (typeof inGraph === 'number' && inGraph === 0) {
    return {
      ok: false,
      reason: '图谱零条边（modules_in_call_graph=0，模块未进入调用图），架构健康度不可评：'
        + '可能是建图失败，不是代码健康',
    }
  }
```

### coderef-dsh/src/tools/declarations/arch-audit.js · L179-L225

```javascript
export function renderArchAudit(result) {
  // 与 assert 同源：信封解包后再渲染，否则模型只看到"没有结果"。
  const payload = unwrapSpill(result)
  if (payload !== null) result = payload
  // render 是可被单独调用的：null 或缺失健康度的输入不该让渲染层抛异常。
  if (!isObject(result) || !isObject(result.summary) || typeof result.summary.health !== 'number') {
    return [{ type: 'text', text: '这次没有可展示的架构诊断结果。' }]
  }
  const stats = isObject(result?.graph_stats) ? result.graph_stats : {}
  const summary = isObject(result?.summary) ? result.summary : {}
  const lines = []

  lines.push(`架构健康度 ${summary.health} / 10（${summary.health_label}）`)
  lines.push(
    `依据：${stats.calls_edges ?? '?'} 条调用边，参与调用图的模块 ${stats.modules_in_call_graph ?? '?'} 个`
    + `（图谱节点 ${stats.nodes ?? '?'} 个）`,
  )
  lines.push('')
  lines.push(
    `循环依赖 ${countOf(summary.cycles, result.cycles)} · 上帝模块 ${countOf(summary.god_modules, result.god_modules)}`
    + ` · 分层违例 ${countOf(summary.layer_violations, result.layer_violations)}`
    + ` · 大文件 ${countOf(summary.large_modules, result.large_modules)}`,
  )

  const details = []
  for (const cycle of asArray(result.cycles)) {
    details.push(`- 循环依赖：${asArray(cycle).join(' → ')}`)
  }
  for (const god of asArray(result.god_modules)) {
    details.push(`- 上帝模块：${god?.module ?? '?'}（扇出 ${god?.fan_out ?? '?'} / 扇入 ${god?.fan_in ?? '?'}）`)
  }
  for (const violation of asArray(result.layer_violations)) {
    details.push(`- 分层违例：${violation?.from ?? '?'} → ${violation?.to ?? '?'}（${violation?.reason ?? '未说明'}）`)
  }
  for (const large of asArray(result.large_modules)) {
    details.push(`- 大文件：${large?.module ?? '?'}（${large?.symbols ?? '?'} 个符号）`)
  }
  if (details.length > 0) {
    lines.push('')
    lines.push(...details.slice(0, 40))
    if (details.length > 40) lines.push(`…另有 ${details.length - 40} 条同类症状未列出`)
  }

  lines.push('')
  lines.push('注：健康度由调用图驱动，上面标注的调用边数就是这个分数的样本量；样本太小则分数不可信。')
  return [{ type: 'text', text: lines.join('\n') }]
}
```

### coderef-dsh/src/report/arch-digest.js · L137-L189

```javascript
function stronglyConnected(nodes, next) {
  const visited = new Set()
  const order = []
  for (const start of nodes) {
    if (visited.has(start)) continue
    visited.add(start)
    /** @type {Array<[string, number]>} */
    const stack = [[start, 0]]
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      const list = next(frame[0])
      if (frame[1] < list.length) {
        const w = list[frame[1]]
        frame[1] += 1
        if (!visited.has(w)) {
          visited.add(w)
          stack.push([w, 0])
        }
      } else {
        order.push(frame[0])
        stack.pop()
      }
    }
  }

  const reverse = new Map()
  for (const v of nodes) reverse.set(v, [])
  for (const v of nodes) {
    for (const w of next(v)) if (reverse.has(w)) reverse.get(w).push(v)
  }

  const comps = []
  const seen = new Set()
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const start = order[i]
    if (seen.has(start)) continue
    seen.add(start)
    const comp = []
    const stack = [start]
    while (stack.length > 0) {
      const v = stack.pop()
      comp.push(v)
      for (const w of reverse.get(v) ?? []) {
        if (!seen.has(w)) {
          seen.add(w)
          stack.push(w)
        }
      }
    }
    comps.push(comp)
  }
  return comps
}
```

### coderef-dsh/src/report/arch-digest.js · L294-L404

```javascript
/**
 * 人话架构图的核心：把 summary + 图谱关系算成一份「可渲染的事实」。
 *
 * @param {object} [input]
 * @param {string} [input.project]
 * @param {string} [input.generatedAt]
 * @param {Record<string, unknown>} [input.summary] peer_summary 的 summary
 * @param {object|null} [input.graph] `{ modules, pairs, imports, coverage }`
 * @returns {object} digest
 */
export function buildArchDigest(input = {}) {
  const safe = isRecord(input) ? input : {}
  const project = asText(safe.project)
  const generatedAt = asText(safe.generatedAt)
  const summary = readSummary(safe.summary)
  const rawGraph = isRecord(safe.graph) ? safe.graph : null

  const modules = rawGraph ? readModules(rawGraph.modules) : []
  const calls = rawGraph ? readEdges(rawGraph.pairs ?? rawGraph.calls) : []
  const imports = rawGraph ? readEdges(rawGraph.imports) : []
  const coverageRaw = rawGraph && isRecord(rawGraph.coverage) ? rawGraph.coverage : null

  // 只有真的拿到关系，才敢叫「能画图」；只给计数就只给计数。
  const hasGraph = rawGraph !== null && (calls.length > 0 || imports.length > 0)
  const status = hasGraph ? 'full' : rawGraph !== null || summary.cycles !== null || summary.godModules !== null || summary.largeModules !== null
    ? 'summary'
    : 'empty'

  const digest = {
    status,
    project,
    generatedAt,
    judgment: '',
    tone: 'steady',
    headline: null,
    cycles: { count: summary.cycles, realCount: null, noisyCount: 0, pairs: [] },
    keyCycle: null,
    god: { count: summary.godModules, list: [], realCount: null },
    big: { count: summary.largeModules, top: [], realCount: null, noisyCount: 0, testCount: 0 },
    areas: [],
    arcs: [],
    coverage: {
      files: toCount(coverageRaw?.files) ?? toCount(summary.files),
      modules: toCount(coverageRaw?.modules),
      calls: toCount(coverageRaw?.calls),
      imports: toCount(coverageRaw?.imports),
    },
  }

  if (!hasGraph) return finalizeDigest(digest, summary)

  // ---- 模块规模 ----
  const symbols = new Map()
  for (const m of modules) symbols.set(m.name, m.symbols)
  for (const e of [...calls, ...imports]) {
    if (!symbols.has(e.from)) symbols.set(e.from, 0)
    if (!symbols.has(e.to)) symbols.set(e.to, 0)
  }

  const relation = calls.length > 0 ? calls : imports
  const next = adjacency(relation)
  const nodes = [...symbols.keys()]
  const comps = stronglyConnected(nodes, next)
  const cycleComps = comps.filter((c) => c.length >= 2)

  const callCount = new Map()
  for (const e of relation) callCount.set(`${e.from}\u0000${e.to}`, e.count)

  const pairs = []
  for (const comp of cycleComps) {
    if (comp.length === 2) {
      const [a, b] = comp
      const ab = callCount.get(`${a}\u0000${b}`) ?? 0
      const ba = callCount.get(`${b}\u0000${a}`) ?? 0
      pairs.push({
        modules: [a, b],
        a, b,
        aName: shortModuleName(a),
        bName: shortModuleName(b),
        aToB: ab,
        bToA: ba,
        example: exampleOf(relation, a, b),
        isNoise: isNoisyModule(a) && isNoisyModule(b),
        isTest: isTestModule(a) || isTestModule(b),
      })
    } else {
      const path = cyclePath(comp, next)
      pairs.push({
        modules: comp,
        a: comp[0],
        b: comp[1] ?? comp[0],
        aName: shortModuleName(comp[0]),
        bName: comp[1] ? shortModuleName(comp[1]) : shortModuleName(comp[0]),
        aToB: 0,
        bToA: 0,
        path: path.map(shortModuleName),
        example: null,
        isNoise: comp.every(isNoisyModule),
        isTest: comp.some(isTestModule),
      })
    }
  }
  pairs.sort((x, y) => (y.aToB + y.bToA) - (x.aToB + x.bToA) || y.modules.length - x.modules.length)
  digest.cycles = {
    count: pairs.length,
    realCount: pairs.filter((p) => !p.isNoise && !p.isTest).length,
    noisyCount: pairs.filter((p) => p.isNoise).length,
    testCount: pairs.filter((p) => p.isTest && !p.isNoise).length,
    pairs,
  }
  digest.keyCycle = pairs.find((p) => !p.isNoise && !p.isTest) ?? pairs.find((p) => !p.isNoise) ?? null
```

### coderef-dsh/src/report/arch-digest.js · L1057-L1089

```javascript
    const calls = db.prepare("SELECT source, target FROM edges WHERE type = 'CALLS'").all()
    const imports = db.prepare("SELECT source, target FROM edges WHERE type = 'IMPORTS'").all()

    const pairKey = (a, b) => `${a}\u0000${b}`
    const pairs = new Map()
    for (const edge of calls) {
      const from = moduleOf(edge.source)
      const to = moduleOf(edge.target)
      if (!from || !to || from === to) continue
      if (isTopTest(from) || isTopTest(to)) continue
      const key = pairKey(from, to)
      const prev = pairs.get(key)
      if (prev) prev.count += 1
      else {
        const fromNode = nodes.get(edge.source)
        const toNode = nodes.get(edge.target)
        pairs.set(key, {
          from,
          to,
          count: 1,
          example: { fromFunc: fromNode?.name ?? '', toFunc: toNode?.name ?? '' },
        })
      }
    }

    const importPairs = new Map()
    for (const edge of imports) {
      const from = moduleOf(edge.source)
      const to = moduleOf(edge.target)
      if (!from || !to || from === to) continue
      const key = pairKey(from, to)
      importPairs.set(key, (importPairs.get(key) ?? 0) + 1)
    }
```

### coderef-ai/core/arch_gap_analyzer.py · L847-L874

```python
def _collect_cycles(arch: dict) -> List[dict]:
    """循环依赖（复用 arch_audit，过滤纯测试模块组成的环）。"""
    out: List[dict] = []
    cycle_details = arch.get("cycle_details", [])
    for idx, cyc in enumerate(arch.get("cycles", [])):
        prod = [m for m in cyc if not _is_test_module(m)]
        if not prod:
            continue  # 环完全由测试模块组成，对齐目标不关注
        detail = f"循环依赖: {' → '.join(cyc)}"
        min_cycle = None
        key_edges = []
        if idx < len(cycle_details):
            cd = cycle_details[idx]
            min_cycle = cd.get("min_cycle")
            key_edges = cd.get("key_edges") or []
            if min_cycle:
                detail += f"；最小真环: {' → '.join(min_cycle)}"
            if cd.get("hint_large_scc"):
                detail += "；该环节点数较多，可能是整个子图被圈为强连通分量而非局部循环，请核对是否真需重构"
        out.append({
            "type": "cycle",
            "severity": SEVERITY["cycle"],
            "modules": cyc,
            "min_cycle": min_cycle,
            "key_edges": key_edges,
            "detail": detail,
        })
    return out
```

### coderef-ai/core/arch_alignment_verifier.py · L147-L153

```python
        for g in gap_result.get("gaps", []):
            if g.get("type") == "dependency_violation":
                violation_edges += 1
            elif g.get("type") == "cycle":
                # 环中边近似 = 环长-1（保守）
                violation_edges += max(1, len(g.get("modules", [])) - 1)
        dependency = max(0.0, 1.0 - violation_edges / max(1, module_edges))
```

### coderef-dsh/src/tools/declarations/arch-gap.js · L204-L219

```javascript
  const show = value => (Number.isFinite(value) ? value : '未提供')
  lines.push(
    `对齐度：角色覆盖 ${show(alignment.role_coverage)}，模块归属 ${show(alignment.module_assigned)}`
    + `（生产模块 ${show(alignment.modules_production)} 个，依据 ${show(stats.calls_edges)} 条调用边）`,
  )

  const gaps = Array.isArray(result.gaps) ? result.gaps : []
  if (gaps.length > 0) {
    lines.push('')
    for (const gap of gaps.slice(0, 40)) {
      const where = gap?.module ?? gap?.role_id ?? gap?.flow_id ?? ''
      const detail = gap?.detail ?? gap?.reason ?? gap?.hint ?? ''
      lines.push(`- [${gap?.severity ?? '未标注'}] ${gap?.type ?? '差距'}${where ? ` · ${where}` : ''}：${detail}`)
    }
    if (gaps.length > 40) lines.push(`…另有 ${gaps.length - 40} 条差距未列出`)
  }
```

### coderef-dsh/src/tools/factory.js · L230-L244

```javascript
    // 5. Render for the model.
    let content
    try {
      content = renderResult === undefined ? defaultRender(result) : renderResult(result, args)
    } catch (error) {
      return failure(`渲染失败（${describeError(error)}）`)
    }
    if (!Array.isArray(content)) {
      return failure('渲染失败（render 必须返回内容块数组）')
    }
    return {
      isError: false,
      content,
      ...(typeof verdict.summary === 'string' ? { summary: verdict.summary } : {}),
    }
```

### coderef-ai/tests/test_precision_lazy_import.py · L100-L118

```python
    def test_lazy_import_creates_no_edge(self):
        """反例：函数/方法内延迟导入不建跨模块 IMPORTS 边。"""
        kg = self._build_kg()
        edges = {(r["source"], r["target"]) for r in kg._conn.execute(
            "SELECT source, target FROM edges WHERE type='IMPORTS'")}
        self.assertNotIn(("mod:pkg/a", "mod:pkg/c"), edges,
                         "函数内 import pkg.c 不是模块级依赖")
        self.assertNotIn(("mod:pkg/a", "mod:pkg/d"), edges,
                         "方法内 import pkg.d 不是模块级依赖")

    def test_lazy_import_annotated_on_module_node(self):
        """延迟导入不丢信息：模块节点 detail 标注函数内延迟导入。"""
        kg = self._build_kg()
        row = kg._conn.execute(
            "SELECT props FROM nodes WHERE id='mod:pkg/a'").fetchone()
        self.assertIsNotNone(row)
        props = json.loads(row["props"])
        self.assertEqual(sorted(props.get("deferred_imports", [])), ["pkg.c", "pkg.d"])
        self.assertIn("延迟导入", props.get("deferred_imports_note", ""))
```

### coderef-ai/tests/test_feedback_fixes.py · L128-L156

```python
class MinCyclePathTest(unittest.TestCase):
    """最小真环：SCC 内提取最短闭环，而非超长无序列表。"""

    def test_shortest_cycle_found(self):
        # 分层开放引用网络：app(3) → core(2) → utils(1) → app(3)
        graph = {
            "app/main": ["core/scheduler"],
            "core/scheduler": ["utils/helper"],
            "utils/helper": ["app/main"],
        }
        comp = ["app/main", "core/scheduler", "utils/helper"]
        cyc = _min_cycle_path(graph, comp)
        self.assertIsNotNone(cyc)
        # 首尾相同构成闭环
        self.assertEqual(cyc[0], cyc[-1])
        # 最小环只含 3 个不同节点 + 回到起点
        self.assertEqual(len(cyc), 4)
        self.assertEqual(set(cyc), set(comp))

    def test_larger_scc_still_min_cycle(self):
        # 大 SCC 中仍提取最短闭环，而非全量节点
        nodes = [f"m{i}" for i in range(20)]
        graph = {nodes[i]: [nodes[(i + 1) % 20]] for i in range(20)}
        # 额外加一条捷径 m0 → m2，形成更短环 m0→m2→m3→...→m0
        graph["m0"] = ["m1", "m2"]
        cyc = _min_cycle_path(graph, nodes)
        self.assertIsNotNone(cyc)
        # 全量环为 21 元素（20 节点 + 起点）；捷径环为 20 元素，应更短
        self.assertLess(len(cyc), 21)
```

## 7. 文件与行号索引

| 文件 | 行号 | 片段内容（中性描述） |
|---|---|---|
| `coderef-ai/config/settings.py` | L32-L39 | 架构诊断阈值与健康度权重常量 |
| `coderef-ai/core/graph_closure.py` | L21-L42 | load_graph：读取 nodes 与 edges |
| `coderef-ai/core/arch_audit.py` | L143-L181 | build_module_graph：把 adj 聚合为模块图 |
| `coderef-ai/core/arch_audit.py` | L202-L262 | find_sccs 与 DFS / 反向图实现 |
| `coderef-ai/core/arch_audit.py` | L289-L371 | _min_cycle_path、_key_edges、_find_cycles |
| `coderef-ai/core/arch_audit.py` | L460-L491 | _health_summary 计分 |
| `coderef-ai/core/arch_audit.py` | L768-L828 | audit 主入口与 cycles 字段赋值 |
| `coderef-ai/core/code_knowledge_graph.py` | L1069-L1076 | IMPORTS 边创建 |
| `coderef-ai/core/code_knowledge_graph.py` | L1142-L1191 | CALLS 边创建与被调方解析 |
| `coderef-ai/core/code_knowledge_graph.py` | L1313-L1334 | 函数内延迟导入的 props 标注 |
| `coderef-ai/core/handlers_arch.py` | L148-L155 | coderef_arch_audit 处理器 |
| `coderef-dsh/src/tools/declarations/arch-audit.js` | L41-L49 | 工具描述 |
| `coderef-dsh/src/tools/declarations/arch-audit.js` | L116-L146 | assert 中的 calls_edges / modules_in_call_graph 检查 |
| `coderef-dsh/src/tools/declarations/arch-audit.js` | L179-L225 | render 输出 |
| `coderef-dsh/src/report/arch-digest.js` | L137-L189 | stronglyConnected 实现 |
| `coderef-dsh/src/report/arch-digest.js` | L294-L404 | buildArchDigest 的 relation 选择与 cycles 计算 |
| `coderef-dsh/src/report/arch-digest.js` | L1057-L1089 | readKgGraph 读取 CALLS / IMPORTS |
| `coderef-ai/core/arch_gap_analyzer.py` | L847-L874 | _collect_cycles |
| `coderef-ai/core/arch_alignment_verifier.py` | L147-L153 | cycle 计入 violation_edges |
| `coderef-dsh/src/tools/declarations/arch-gap.js` | L204-L219 | render 输出 gap.detail |
| `coderef-dsh/src/tools/factory.js` | L230-L244 | render 结果作为模型内容 |
| `coderef-ai/tests/test_precision_lazy_import.py` | L100-L118 | 延迟导入不建边与 props 标注测试 |
| `coderef-ai/tests/test_feedback_fixes.py` | L128-L156 | 最小真环测试 |
