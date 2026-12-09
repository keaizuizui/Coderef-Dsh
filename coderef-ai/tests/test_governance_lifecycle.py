# -*- coding: utf-8 -*-
"""治理台账生命周期回归：过期记录自动归档 + 判定结论结构化。

对应两个真实缺陷：
1. 对象已被删除（如 src/resident/innovation-probe.js），Detected 记录仍挂在
   "待人确认"，永不收口；
2. 分析器已判"设计并存→保留"的结论只拼进 detail 字符串，台账侧仍按 Detected
   排队等人点，白耗确认位且无法追溯"为什么没问我"。

设计口径（与 governance_store 状态机自洽）：
  - 对象消失 → 直接 Archived（事件 auto_archive，写明"对象已消失，自动归档"）
  - 分析器 verdict=keep → 直接 Rejected（事件 auto_reject，理由写清设计并存）
  - 需要人判断的（verdict=review）→ 仍然 Detected
  - 记录一律不删除，只在 issue_event 里留痕
"""
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.governance_store import GovernanceStore, _evidence_key
from core.arch_gap_analyzer import (
    _detect_duplicates,
    _stamp_verdicts,
    VERDICT_FIX,
    VERDICT_KEEP,
    VERDICT_REVIEW,
)


# ═══════════════════════════════════════════════════════════════════
# 1. 判定结论结构化（arch_gap_analyzer）
# ═══════════════════════════════════════════════════════════════════

class TestVerdictStructuring(unittest.TestCase):
    """gap 必须自带 verdict/advice/scan_id，而不是把结论只写在 detail 里。"""

    def _ds(self, semantic="designed_parallel"):
        return {"ok": True, "clusters": [{
            "kind": "duplicate", "name": "isObject",
            "copies": [{"mod": "context", "file": "src/context/a.js", "line": 41},
                       {"mod": "resident", "file": "src/resident/b.js", "line": 259}],
            "max_sim": 1.0, "semantic_kind": semantic,
        }]}

    def _dup_gap(self, semantic):
        with mock.patch("core.pipeline_runner.whitelist_list", return_value=[]):
            return _detect_duplicates(
                "d:/proj", "d:/proj/kg.db",
                {"duplicate": True, "directory_duplicate": True},
                ds=self._ds(semantic))[0]

    def test_designed_parallel_marked_keep(self):
        g = self._dup_gap("designed_parallel")
        self.assertEqual(g["verdict"], VERDICT_KEEP)
        self.assertIn("设计并存", g["advice"])
        # detail 文案仍在（兼容旧消费者），但结论已不再只存在字符串里
        self.assertIn("保留", g["detail"])

    def test_true_duplicate_marked_fix(self):
        g = self._dup_gap("true_duplicate")
        self.assertEqual(g["verdict"], VERDICT_FIX)
        self.assertIn("收敛", g["advice"])

    def test_stamp_covers_every_gap(self):
        gaps = [{"type": "large_module", "module": "a"},
                {"type": "missing", "module": "b"},
                {"type": "cycle", "modules": ["x", "y"]}]
        _stamp_verdicts(gaps, "scan_abc")
        # 需要人判断的仍是 review，明确违反目标架构的是 fix
        self.assertEqual(gaps[0]["verdict"], VERDICT_REVIEW)
        self.assertEqual(gaps[1]["verdict"], VERDICT_FIX)
        for g in gaps:
            self.assertTrue(g["advice"])
            self.assertEqual(g["scan_id"], "scan_abc")   # 同一轮共用轮次标识

    def test_stamp_keeps_existing_verdict(self):
        gaps = [{"type": "duplicate", "verdict": VERDICT_KEEP, "advice": "x"}]
        _stamp_verdicts(gaps, "scan_1")
        self.assertEqual(gaps[0]["verdict"], VERDICT_KEEP)


# ═══════════════════════════════════════════════════════════════════
# 2. 台账生命周期（governance_store）
# ═══════════════════════════════════════════════════════════════════

class TestGovernanceLifecycle(unittest.TestCase):
    """临时项目目录 + 临时 SQLite：用真实文件存在性驱动失效判定。"""

    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="coderef_gov_life_")
        os.makedirs(os.path.join(self._tmp, "src"), exist_ok=True)
        self.store = GovernanceStore(self._tmp)

    def tearDown(self):
        self.store.close()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _touch(self, rel, content="// x\n"):
        p = os.path.join(self._tmp, rel.replace("/", os.sep))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            f.write(content)
        return p

    def _rm(self, rel):
        os.remove(os.path.join(self._tmp, rel.replace("/", os.sep)))

    def _gap(self, gtype="large_module", module="src/a", scan="scan_1", **kw):
        g = {"type": gtype, "module": module, "severity": "low",
             "detail": f"{gtype} @ {module}", "scan_id": scan}
        g.update(kw)
        return g

    # ── 问题 1：对象消失 → 自动归档（不删除记录） ──

    def test_vanished_object_archives_detected_issue(self):
        self._touch("src/a.js")
        iid, action = self.store.upsert_issue(self._gap())
        self.assertEqual(action, "created")
        self.assertEqual(self.store.get_issue(iid)["status"], "Detected")

        # 文件被删，知识图谱可能仍是旧的 → 下一轮仍报同一条 gap
        self._rm("src/a.js")
        iid2, action2 = self.store.upsert_issue(self._gap(scan="scan_2"))
        self.assertEqual(iid2, iid)
        self.assertEqual(action2, "skipped")

        iss = self.store.get_issue(iid)
        self.assertIsNotNone(iss, "记录不得被删除，历史必须留痕")
        self.assertEqual(iss["status"], "Archived")
        ev = self.store.issue_events(iid)[0]
        self.assertEqual(ev["action"], "auto_archive")
        self.assertIn("对象已消失，自动归档", ev["detail"])

    def test_vanished_object_archived_even_if_gap_still_reported(self):
        """知识图谱陈旧导致 gap 仍在报时，也不能被"复发"逻辑拉回 Detected。"""
        self._touch("src/a.js")
        iid, _ = self.store.upsert_issue(self._gap())
        self._rm("src/a.js")
        self.store.upsert_issue(self._gap(scan="scan_2"))
        self.store.upsert_issue(self._gap(scan="scan_3"))   # 再来一轮，仍在报
        iss = self.store.get_issue(iid)
        self.assertEqual(iss["status"], "Archived")
        self.assertEqual(iss["recurred"], 0)                # 不是"复发重开"

    def test_record_not_in_round_but_object_gone_archived(self):
        """本轮压根没再出现（图谱已重建）+ 文件不在 → 轮次对账归档。"""
        self._touch("src/gone.js")
        iid, _ = self.store.upsert_issue(self._gap(module="src/gone"))
        self._touch("src/b.js")
        self._rm("src/gone.js")
        # 本轮只报 b，a 已从扫描结果消失
        self.store.upsert_issue(self._gap(module="src/b", scan="scan_2"))
        self.assertEqual(self.store.get_issue(iid)["status"], "Archived")
        self.assertEqual(self.store.issue_events(iid)[0]["action"], "auto_archive")

    def test_object_still_there_not_archived(self):
        self._touch("src/a.js")
        iid, _ = self.store.upsert_issue(self._gap())
        _, action = self.store.upsert_issue(self._gap(scan="scan_2"))
        self.assertEqual(action, "kept")
        self.assertEqual(self.store.get_issue(iid)["status"], "Detected")

    def test_missing_type_never_auto_archived(self):
        """"职责缺失"的语义就是模块不存在，不能拿存在性判它失效。"""
        iid, action = self.store.upsert_issue(
            self._gap(gtype="missing", module="not/exist"))
        self.assertEqual(action, "created")
        self.store.upsert_issue(self._gap(module="src/b", scan="scan_2"))
        self.assertEqual(self.store.get_issue(iid)["status"], "Detected")

    def test_gap_without_scan_id_skips_disk_judgment(self):
        """非扫描产物（无 scan_id）不做磁盘失效臆测，保持旧行为。"""
        iid, action = self.store.upsert_issue(
            {"type": "god_module", "module": "src/nowhere", "detail": "x"})
        self.assertEqual(action, "created")
        self.assertEqual(self.store.get_issue(iid)["status"], "Detected")

    def test_duplicate_archived_only_when_all_copies_gone(self):
        self._touch("src/a.js")
        self._touch("src/b.js")
        gap = {"type": "duplicate", "symbol": "iso", "scan_id": "scan_1",
               "copies": ["ctx:src/a.js:41", "res:src/b.js:259"],
               "detail": "同构重复"}
        iid, _ = self.store.upsert_issue(gap)
        # 只删一份：重复问题仍在，不得归档
        self._rm("src/b.js")
        self.store.upsert_issue(dict(gap, scan_id="scan_2"))
        self.assertEqual(self.store.get_issue(iid)["status"], "Detected")
        # 全删：对象（这一簇实现）没了 → 归档
        self._rm("src/a.js")
        self.store.upsert_issue({"type": "god_module", "module": "src/x",
                                 "scan_id": "scan_3"})
        self.assertEqual(self.store.get_issue(iid)["status"], "Archived")

    def test_reconcile_same_scan_id_is_idempotent(self):
        self._touch("src/a.js")
        self.store.upsert_issue(self._gap())
        first = self.store.reconcile_vanished("scan_1")
        second = self.store.reconcile_vanished("scan_1")
        self.assertEqual(first["checked"], 0)      # 首轮导入已对账过
        self.assertEqual(second, {"checked": 0, "archived": [], "skipped": 0})

    # ── 问题 2：verdict=keep → 直接落地为 Rejected，不进待人确认 ──

    def _keep_gap(self, scan="scan_1", **kw):
        g = {"type": "duplicate", "symbol": "isObject", "scan_id": scan,
             "copies": ["context:src/context/a.js:41"],
             "semantic_kind": "designed_parallel", "verdict": VERDICT_KEEP,
             "advice": "平行管线/设计并存，保留",
             "detail": "同构重复（孪生）…（保留）"}
        g.update(kw)
        return g

    def test_keep_verdict_created_as_rejected(self):
        self._touch("src/context/a.js")
        iid, action = self.store.upsert_issue(self._keep_gap())
        self.assertEqual(action, "skipped")
        iss = self.store.get_issue(iid)
        self.assertEqual(iss["status"], "Rejected")
        self.assertIn("设计并存", iss["note"])
        events = self.store.issue_events(iid)
        self.assertEqual(events[0]["action"], "auto_reject")
        self.assertIn("不进入待人确认", events[0]["detail"])
        # 不在待人确认队列里
        self.assertNotIn(iid, [r["id"] for r in self.store.list_issues()])

    def test_keep_verdict_upgrades_legacy_detected(self):
        """改造前入队的 Detected（真实台账里 isObject 那条）→ 本次导入就地收口。"""
        self._touch("src/context/a.js")
        legacy = {k: v for k, v in self._keep_gap().items()
                  if k in ("type", "symbol", "copies", "detail")}
        iid, action = self.store.upsert_issue(legacy)
        self.assertEqual(action, "created")
        self.assertEqual(self.store.get_issue(iid)["status"], "Detected")

        iid2, action2 = self.store.upsert_issue(self._keep_gap(scan="scan_2"))
        self.assertEqual(iid2, iid)
        self.assertEqual(action2, "skipped")
        self.assertEqual(self.store.get_issue(iid)["status"], "Rejected")
        self.assertEqual(self.store.issue_events(iid)[0]["action"], "auto_reject")

    def test_keep_verdict_stays_rejected_on_evidence_drift(self):
        """keep 项不得因行号/轮次漂移被重新激活（否则豁免形同虚设）。"""
        self._touch("src/context/a.js")
        iid, _ = self.store.upsert_issue(self._keep_gap())
        iid2, action = self.store.upsert_issue(
            self._keep_gap(scan="scan_2", detail="行号变了",
                           copies=["context:src/context/a.js:99"]))
        self.assertEqual(iid2, iid)
        self.assertEqual(action, "skipped")
        self.assertEqual(self.store.get_issue(iid)["status"], "Rejected")

    def test_keep_verdict_does_not_downgrade_human_progress(self):
        self._touch("src/context/a.js")
        legacy = {k: v for k, v in self._keep_gap().items()
                  if k in ("type", "symbol", "copies", "detail")}
        iid, _ = self.store.upsert_issue(legacy)
        self.store.transition(iid, "Confirmed")
        _, action = self.store.upsert_issue(self._keep_gap(scan="scan_2"))
        self.assertEqual(action, "kept")
        self.assertEqual(self.store.get_issue(iid)["status"], "Confirmed")

    def test_review_verdict_still_detected(self):
        """需要人判断的（large_module 等）保持 Detected —— 行为未放宽。"""
        self._touch("src/a.js")
        iid, action = self.store.upsert_issue(
            self._gap(verdict=VERDICT_REVIEW, advice="是否拆分需人工判断"))
        self.assertEqual(action, "created")
        self.assertEqual(self.store.get_issue(iid)["status"], "Detected")

    # ── 证据指纹 ──

    def test_evidence_key_ignores_scan_id_only(self):
        a = json.dumps({"type": "missing", "module": "m", "scan_id": "s1"})
        b = json.dumps({"type": "missing", "module": "m", "scan_id": "s2"})
        c = json.dumps({"type": "missing", "module": "m2", "scan_id": "s2"})
        self.assertEqual(_evidence_key(a), _evidence_key(b))
        self.assertNotEqual(_evidence_key(a), _evidence_key(c))


if __name__ == "__main__":
    unittest.main()
