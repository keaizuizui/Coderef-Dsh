# -*- coding: utf-8 -*-
"""5.21.22 自证链（lineage）单元测试。

覆盖：
- `build_lineage`：单跳 / 两跳传递 / 环不死循环 / 从 evidence 回落；
- `_read_intent_lineage`：正常、缺字段、非法 JSON、文件不存在、越界引用；
- `false_memory_check`：直接自证与两跳自证都降级为 hypothesis，
  正常引用不被误伤，缺 `derived_from` 的老意图文件按空集合兼容。

运行方式：
    python -m unittest tests.test_lineage
"""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core import dream


def _cfg(**over):
    cfg = dict(dream.DEFAULT_CONFIG)
    cfg.update({
        "enabled": True, "run_on_startup": False, "max_notes": 40,
        "ttl_days": 30, "min_interval_hours": 0, "config_source": "test",
    })
    cfg.update(over)
    return cfg


def _write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)


def _write_raw(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def _write_seeds(project, items):
    """直接写 seeds.jsonl（seed() 不会产出 derived_from，只能手工构造）。"""
    path = dream._path(project, dream.SEEDS_FILE)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        for item in items:
            f.write(json.dumps(item, ensure_ascii=False) + "\n")


def _intent(project, name):
    return os.path.join(project, "intent", name + ".json")


def _note(note_id, evidence, derived_from=None, status="verified"):
    note = {
        "id": note_id, "kind": "rule", "job": "pitfall",
        "claim_type": "fact", "text": f"笔记 {note_id}",
        "evidence": list(evidence), "confidence": 0.9,
        "status": status, "created_at": dream._now(), "last_hit_at": "",
    }
    if derived_from is not None:
        note["derived_from"] = list(derived_from)
    return note


class LineageAlgorithmTest(unittest.TestCase):
    """纯函数部分：不落盘、不跑 job。"""

    # 1. 单跳 + derived_from 缺失时从 seed: 证据回落
    def test_build_lineage_single_hop(self):
        seeds = {"seed-a": {"id": "seed-a", "derived_from": []}}
        note = {"derived_from": ["seed-a"], "evidence": []}
        self.assertEqual(dream.build_lineage(note, {}, seeds), {"seed-a"})

        fallback = {"evidence": ["seed:seed-a", "file:a.py"]}
        self.assertEqual(dream.build_lineage(fallback, {}, seeds), {"seed-a"})

    # 2. 两跳传递：note → seed-a → seed-b → seed-c
    def test_build_lineage_two_hops(self):
        seeds = {
            "seed-a": {"id": "seed-a", "derived_from": ["seed-b"]},
            "seed-b": {"id": "seed-b", "derived_from": ["seed-c"]},
            "seed-c": {"id": "seed-c", "derived_from": []},
        }
        note = {"derived_from": ["seed-a"]}
        self.assertEqual(dream.build_lineage(note, {}, seeds),
                         {"seed-a", "seed-b", "seed-c"})

    # 3. 环 a→b→a：必须终止，且集合正确
    def test_build_lineage_cycle_terminates(self):
        seeds = {
            "seed-a": {"id": "seed-a", "derived_from": ["seed-b"]},
            "seed-b": {"id": "seed-b", "derived_from": ["seed-a"]},
        }
        self.assertEqual(dream.build_lineage({"derived_from": ["seed-a"]},
                                             {}, seeds),
                         {"seed-a", "seed-b"})
        # 自环同样不卡住
        self.assertEqual(dream.build_lineage({"derived_from": ["seed-a"]},
                                             {}, {"seed-a": {
                                                 "derived_from": ["seed-a"]}}),
                         {"seed-a"})


class IntentLineageReadTest(unittest.TestCase):
    """意图资产是外部 JSON：读取只许降级，不许抛异常。"""

    # 4a. 正常：取 derived_from
    def test_read_intent_lineage_ok(self):
        with tempfile.TemporaryDirectory() as project:
            _write_json(_intent(project, "ok"),
                        {"derived_from": ["seed-a", "seed-b"]})
            got = dream._read_intent_lineage(project, "file:intent/ok.json")
            self.assertEqual(got, {"seed-a", "seed-b"})

    # 4b. 缺字段 → 空集合
    def test_read_intent_lineage_missing_field(self):
        with tempfile.TemporaryDirectory() as project:
            _write_json(_intent(project, "legacy"),
                        {"title": "老意图"})
            self.assertEqual(
                dream._read_intent_lineage(project, "file:intent/legacy.json"),
                set())

    # 4c. 非法 JSON → 空集合
    def test_read_intent_lineage_bad_json(self):
        with tempfile.TemporaryDirectory() as project:
            _write_raw(_intent(project, "broken"), "{not json")
            self.assertEqual(
                dream._read_intent_lineage(project, "file:intent/broken.json"),
                set())

    # 4d. 文件不存在 / 非意图引用 / 越界引用 → 空集合
    def test_read_intent_lineage_missing_or_foreign(self):
        with tempfile.TemporaryDirectory() as project:
            self.assertEqual(dream._read_intent_lineage(
                project, "file:intent/none.json"), set())
            self.assertEqual(dream._read_intent_lineage(project, "file:a.py"),
                             set())
            self.assertEqual(dream._read_intent_lineage(
                project, "file:../intent/escape.json"), set())
            self.assertEqual(dream._read_intent_lineage(project, "seed:x"),
                             set())


class SelfProofCheckTest(unittest.TestCase):
    """false_memory_check 里的自证链排除。"""

    def _run(self, project):
        res = dream.run(project, trigger="manual", job="false_memory_check")
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["job"], "false_memory_check")
        return res, dream._load_notes(project)

    # 5. 直接自证：意图的 derived_from 命中 note 自己的血缘 → 降级
    def test_direct_self_proof_downgraded(self):
        with tempfile.TemporaryDirectory() as project, \
                mock.patch.object(dream, "load_config", return_value=_cfg()):
            _write_seeds(project, [{"id": "seed-a", "text": "一次踩坑",
                                    "kind": "pitfall", "evidence": []}])
            _write_json(_intent(project, "direct"),
                        {"derived_from": ["seed-a"]})
            note = _note("dream-direct", ["file:intent/direct.json"],
                         derived_from=["seed-a"])
            dream._save_notes(project, [note])

            res, saved = self._run(project)
            self.assertEqual(saved[0]["status"], "hypothesis")
            self.assertIn("自证链", saved[0]["reason"])
            self.assertGreaterEqual(res["downgraded"], 1)
            self.assertEqual(res["self_proof"], 1)
            self.assertIn("file:intent/direct.json",
                          res["self_proof_items"][0]["refs"])

    # 6. 两跳自证：note←seed-a←seed-b，意图由 seed-b 推导
    def test_two_hop_self_proof_downgraded(self):
        with tempfile.TemporaryDirectory() as project, \
                mock.patch.object(dream, "load_config", return_value=_cfg()):
            _write_seeds(project, [
                {"id": "seed-a", "text": "转述一次踩坑", "kind": "pitfall",
                 "evidence": [], "derived_from": ["seed-b"]},
                {"id": "seed-b", "text": "最初的踩坑", "kind": "pitfall",
                 "evidence": [], "derived_from": []},
            ])
            _write_json(_intent(project, "hop2"),
                        {"derived_from": ["seed-b"]})
            note = _note("dream-hop2", ["file:intent/hop2.json"],
                         derived_from=["seed-a"])
            dream._save_notes(project, [note])

            res, saved = self._run(project)
            self.assertEqual(saved[0]["status"], "hypothesis")
            self.assertIn("自证链", saved[0]["reason"])
            self.assertEqual(res["self_proof"], 1)

    # 7. 正常引用不误伤：意图血缘与 note 血缘无交集 → 保持 verified
    def test_unrelated_intent_not_affected(self):
        with tempfile.TemporaryDirectory() as project, \
                mock.patch.object(dream, "load_config", return_value=_cfg()):
            _write_seeds(project, [{"id": "seed-a", "text": "一次踩坑",
                                    "kind": "pitfall", "evidence": []}])
            _write_json(_intent(project, "other"),
                        {"derived_from": ["seed-unrelated"]})
            note = _note("dream-ok", ["file:intent/other.json"],
                         derived_from=["seed-a"])
            dream._save_notes(project, [note])

            res, saved = self._run(project)
            self.assertEqual(saved[0]["status"], "verified")
            self.assertNotIn("自证链", str(saved[0].get("reason") or ""))
            self.assertEqual(res["downgraded"], 0)
            self.assertEqual(res["self_proof"], 0)

    # 8. 老意图文件缺 derived_from → 按空集合兼容，不崩也不误伤
    def test_legacy_intent_without_field(self):
        with tempfile.TemporaryDirectory() as project, \
                mock.patch.object(dream, "load_config", return_value=_cfg()):
            _write_seeds(project, [{"id": "seed-a", "text": "一次踩坑",
                                    "kind": "pitfall", "evidence": []}])
            _write_json(_intent(project, "legacy"),
                        {"title": "老格式意图", "decision": "先这样"})
            note = _note("dream-legacy", ["file:intent/legacy.json"],
                         derived_from=["seed-a"])
            dream._save_notes(project, [note])

            res, saved = self._run(project)
            self.assertEqual(saved[0]["status"], "verified")
            self.assertEqual(res["self_proof"], 0)


if __name__ == "__main__":
    unittest.main()
