# -*- coding: utf-8 -*-
"""架构身份文件产出者（coderef_arch_identity）。

为什么单独成模块：渲染层 `coderef-dsh/src/context/index.js:134` 的
`renderArchitectureIdentity()` 已经会读 `<project>/.coderef/arch/identity.json`，
但内核一直没有产出者，页面永远显示「无架构身份数据」。这里补上**显式触发**的
确定性产出：复用 `arch_insight.identity_insight` 的同名类副本分组，但**不照搬**它的
verdict —— 那个函数把「图内零调用者」直接说成「生产入口候选」，属于没有证据的
推断（违反项目铁律 1）。本模块只把有 inbound CALLS 证据的副本标为活跃真身，
其余一律写「未知」，把最终归属留给读这段信号的人。

不做自动触发：不挂到每轮对话、不 hook 注入链路；图谱缺失时也不自动构建
（`ensure_kg` 会全量重扫，很烧资源），只如实写 unknown 状态。
"""

import json
import os
from typing import Dict, List, Optional

# 与消费方 src/index.js:1265 的默认 reader 路径严格对齐。
IDENTITY_REL_PATH = os.path.join(".coderef", "arch", "identity.json")
SCHEMA_VERSION = 1


def _empty_payload(status: str, reason: str) -> Dict:
    """无候选时的结构化降级：identity 为空，reason 说明为什么没判。"""
    return {
        "schema_version": SCHEMA_VERSION,
        "generated_by": "coderef_arch_identity",
        "status": status,
        "reason": reason,
        "identity": [],
    }


def _norm_ref(raw) -> Optional[Dict]:
    """把图谱引用压成渲染层只认的三字段；坏值不猜测、直接丢弃。"""
    if not isinstance(raw, dict):
        return None
    file = str(raw.get("file") or "").replace("\\", "/").strip()
    sym = str(raw.get("sym") or "").strip()
    try:
        line = int(raw.get("line") or 0)
    except (TypeError, ValueError):
        line = 0
    if not file and not sym:
        return None
    return {"file": file, "line": line, "sym": sym}


def _verdict_for(copy: Dict, refs: List[Dict]) -> str:
    """只输出有证据支撑的 verdict。

    refs 已排除测试文件且最多 6 条，因此：
    - 有生产 ref → 活跃真身（用「至少」避免把截断的 refs 当成精确计数）；
    - callers>0 但无生产 ref → 仅测试引用（图内确有测试侧调用者）；
    - 零调用者 → 未知。零入度既可能是入口也可能是死代码，不能替人下结论。
    """
    callers = int(copy.get("callers") or 0)
    if refs:
        return f"活跃真身（至少 {len(refs)} 处生产引用）"
    if callers > 0:
        return f"仅测试引用（至少 {callers} 处测试调用，生产引用 0）"
    return "未知（无图内调用者，身份未证实）"


def _abs_norm(project_path: str, fp: str) -> str:
    """图谱里的 file_path 可能是绝对 Windows 路径或项目相对路径，统一比较口径。"""
    text = str(fp or "").replace("\\", "/")
    if not text:
        return ""
    if os.path.isabs(text):
        return os.path.normcase(os.path.normpath(text))
    return os.path.normcase(os.path.normpath(os.path.join(project_path, text)))


def _augment_with_method_evidence(project_path: str, db_path: str,
                                  items: List[Dict]) -> None:
    """把「类的实例方法被外部调用」也算作该副本的生产证据。

    为什么需要这层：真实图谱的 CALLS 绝大多数指向 method/function 节点，
    类节点本身几乎零入度。只看 `identity_insight` 的类级 callers 会把正在使用的
    核心类误报成「无调用者 → 未知」。这里只做保守归属：方法名含该类短名且
    与类副本同文件；同类内部调用不计入（自调用不能证明谁是生产真身）。
    """
    try:
        from core.graph_closure import load_graph
        from core.arch_insight import _is_test_file
        nodes, adj = load_graph(db_path)
    except Exception:  # noqa: BLE001 —— 读图失败就退回原有证据，不伪造新结论
        return

    for item in items or []:
        short = str(item.get("name") or "").split(".")[-1]
        if not short:
            continue
        for copy in item.get("copies") or []:
            target_file = _abs_norm(project_path, copy.get("file"))
            method_ids = [
                nid for nid, node in nodes.items()
                if node.get("type") == "method"
                and short in str(node.get("name") or "").split(".")[:-1]
                and _abs_norm(project_path, node.get("file_path")) == target_file
            ]
            seen_sources = set()
            extra_refs = []
            for mid in method_ids:
                for src in adj.get(mid, []):
                    if src in seen_sources:
                        continue
                    sn = nodes.get(src) or {}
                    src_file = _abs_norm(project_path, sn.get("file_path"))
                    src_name = str(sn.get("name") or "")
                    # 同一个类自己调自己的方法：不算证据，否则两个副本都会"自证活跃"。
                    if src_file == target_file and short in src_name.split(".")[:-1]:
                        continue
                    seen_sources.add(src)
                    if _is_test_file(src_file):
                        copy["callers"] = int(copy.get("callers") or 0) + 1
                    else:
                        extra_refs.append({
                            "file": src_file.replace("\\", "/"),
                            "line": int(sn.get("start_line") or 0),
                            "sym": src_name,
                        })

            # Windows 盘符/目录大小写不敏感：统一小写去重，避免同一处证据显示三次。
            by_key = {(str(r.get("file") or "").lower(), r.get("line"), r.get("sym")): r
                      for r in (copy.get("refs") or []) if isinstance(r, dict)}
            for ref in extra_refs:
                by_key.setdefault(
                    (str(ref["file"]).lower(), ref["line"], ref["sym"]), ref)
            copy["refs"] = sorted(
                by_key.values(),
                key=lambda r: (str(r.get("file") or ""),
                               int(r.get("line") or 0), str(r.get("sym") or "")))[:6]


def _to_identity_items(raw_items: List[Dict], limit: int) -> List[Dict]:
    """把 arch_insight 的分组转成渲染层直接可消费的对象数组。"""
    items: List[Dict] = []
    for raw in raw_items or []:
        name = str(raw.get("name") or "").strip()
        copies: List[Dict] = []
        for c in raw.get("copies") or []:
            c_refs = [r for r in (_norm_ref(x) for x in (c.get("refs") or [])) if r]
            verdict = _verdict_for(c, c_refs)
            copies.append({
                "file": str(c.get("file") or "").replace("\\", "/"),
                "line": int(c.get("line") or 0),
                "mod": str(c.get("mod") or ""),
                "callers": int(c.get("callers") or 0),
                "verdict": verdict,
                "refs": c_refs,
            })
        if not copies:
            continue

        # item 级 verdicts 去重保序：渲染层会把 item.verdicts 与 copies[].verdict 合并，
        # 重复只会让同一句话在上下文里出现两次。
        verdicts: List[str] = []
        for c in copies:
            if c["verdict"] not in verdicts:
                verdicts.append(c["verdict"])

        # 引用去重与排序在 _augment_with_method_evidence 里完成，保证同输入同字节。
        # 不在 item.refs 再挂一份：渲染层会把 item.refs 与 copies[].refs 合并，
        # 同一证据挂两处会重复占用「最多展示 3 条」的位子；证据只留在 copies 里。

        # class_name / name 都给：渲染层用 `class_name ?? name`，arch_audit 的紧凑
        # identity 用前者，arch_insight 的分组用后者，两个契约都不需要调用方适配。
        items.append({
            "class_name": name,
            "name": name,
            "verdicts": verdicts,
            "copies": copies,
            "refs": [],
        })
        if len(items) >= limit:
            break
    return items


def build_identity(project_path: str, db_path: Optional[str] = None,
                   max_items: int = 20) -> Dict:
    """构造文件内容（不落盘）。图谱不存在时不自动构建，只写 unknown。"""
    try:
        limit = max(1, int(max_items or 20))
    except (TypeError, ValueError):
        limit = 20

    if db_path is None:
        # 只取 `CodeKnowledgeGraph` 计算出的路径，不调用 ensure_kg：后者在缺库时会
        # 触发全量 memory_sync，那是「每次对话烧资源」的根源。
        from core.flow_verify import _kg_db_path
        db_path = _kg_db_path(project_path)
    if not db_path or not os.path.isfile(db_path):
        return _empty_payload(
            "unknown",
            "知识图谱不存在，未自动构建；架构身份未判定（如需判定请先显式构建图谱）",
        )

    try:
        from core.arch_insight import identity_insight
        insight = identity_insight(project_path, db_path=db_path, max_items=limit)
    except Exception as exc:  # noqa: BLE001 —— 图谱坏/版本旧时如实降级，不伪造结论
        return _empty_payload(
            "unknown", f"身份判定执行失败：{type(exc).__name__}: {exc}")

    if not insight.get("ok"):
        return _empty_payload("unknown", "知识图谱不可用，架构身份未判定")

    items = insight.get("items") or []
    _augment_with_method_evidence(project_path, db_path, items)
    return {
        "schema_version": SCHEMA_VERSION,
        "generated_by": "coderef_arch_identity",
        "status": "ok",
        "reason": (
            "仅依据知识图谱 CALLS 证据（含实例方法的外部调用）：有生产引用标活跃真身，"
            "仅测试引用如实标注，零调用者一律写未知；不代表归属已定"
        ),
        "identity": _to_identity_items(items, limit),
    }


def write_identity(project_path: str, payload: Dict) -> str:
    """写入 `<project>/.coderef/arch/identity.json`；内容相同则跳过写入。

    跳过写入不是优化花招：幂等要求重复产出连 mtime 都不变，也避免无意义地
    刷新 watcher/缓存。排序键 + 固定缩进保证同输入同字节。
    """
    target = os.path.join(os.path.abspath(project_path), IDENTITY_REL_PATH)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n"

    if os.path.isfile(target):
        with open(target, "r", encoding="utf-8") as f:
            if f.read() == text:
                return target

    tmp = target + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    os.replace(tmp, target)
    return target


def generate_arch_identity(project_path: str, db_path: Optional[str] = None,
                           max_items: int = 20) -> Dict:
    """显式工具入口调用的实现：生成 + 落盘 + 返回可 JSON 化的摘要。"""
    payload = build_identity(project_path, db_path=db_path, max_items=max_items)
    target = write_identity(project_path, payload)
    result = dict(payload)
    result["path"] = os.path.relpath(
        target, os.path.abspath(project_path)).replace("\\", "/")
    result["count"] = len(payload.get("identity") or [])
    return result
