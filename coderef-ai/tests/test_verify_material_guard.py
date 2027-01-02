# -*- coding: utf-8 -*-
"""verify_findings 核验期间材料快照守护（收尾包 G）。

覆盖：
- _snapshot_materials / _verify_materials 纯函数（sha256、canonical 排序、缺失/被改/被删/根外路径）；
- FindingsVerifier.verify / verify_findings 顶层挂 material_guard（ok=false 时附 material_note），
  不改既有 verdict / tally 语义；
- render_report / render_html 在 ok=false 时给出提示，ok=true 时输出不变。

口径与 coderef-dsh/src/report/material-fingerprint.js 一致。
"""
import hashlib
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.verify_findings import (
    FindingsVerifier, verify_findings, render_report, render_html,
    _snapshot_materials, _verify_materials, _normalize_material_path,
    MATERIAL_CHANGED_NOTE, VERDICT_FILE_ONLY,
)


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        h.update(f.read())
    return h.hexdigest()


class TestMaterialSnapshotFunctions(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="coderef_matguard_")
        self.root = os.path.join(self.tmp, "proj")
        os.makedirs(os.path.join(self.root, "sub"), exist_ok=True)
        self.a = os.path.join(self.root, "a.py")
        self.b = os.path.join(self.root, "b.py")
        with open(self.a, "w", encoding="utf-8") as f:
            f.write("a = 1\n")
        with open(self.b, "w", encoding="utf-8") as f:
            f.write("b = 1\n")
        self.outside = os.path.join(self.tmp, "outside.txt")
        with open(self.outside, "w", encoding="utf-8") as f:
            f.write("secret\n")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_snapshot_dedups_and_sorts_canonically(self):
        findings = [
            {"file": "b.py"},
            {"file": "a.py"},
            {"file": "a.py"},           # 重复
            {"file": "  a.py  "},       # 空白
            {"file": ""},
            {"file": None},
            {"title": "no file"},
            "not-a-dict",
        ]
        snap = _snapshot_materials(self.root, findings)
        self.assertEqual(list(snap.keys()), ["a.py", "b.py"])   # 字典序（canonical）
        self.assertEqual(snap["a.py"], _sha256(self.a))
        self.assertEqual(snap["b.py"], _sha256(self.b))
        # 与 findings 顺序无关
        snap2 = _snapshot_materials(self.root, list(reversed(findings)))
        self.assertEqual(snap, snap2)

    def test_snapshot_normalizes_backslash_relative_path(self):
        snap = _snapshot_materials(self.root, [{"file": "sub\\..\\a.py"}])
        self.assertEqual(list(snap.keys()), ["a.py"])

    def test_snapshot_excludes_paths_outside_root(self):
        abs_inside = self.a
        for raw in [
            "../outside.txt",
            "sub/../../outside.txt",
            self.outside,
            abs_inside,                 # 绝对路径一律不纳入（同 Node 模块）
            "C:/Windows/win.ini",
            "\\\\server\\share\\x.py",
        ]:
            self.assertIsNone(_normalize_material_path(self.root, raw), raw)
        snap = _snapshot_materials(self.root, [
            {"file": "../outside.txt"},
            {"file": self.outside},
            {"file": "C:/Windows/win.ini"},
        ])
        self.assertEqual(snap, {})

    def test_snapshot_missing_file_recorded_as_missing(self):
        snap = _snapshot_materials(self.root, [{"file": "ghost.py"}, {"file": "a.py"}])
        self.assertEqual(snap, {"ghost.py": "missing", "a.py": _sha256(self.a)})
        guard = _verify_materials(self.root, snap)
        self.assertTrue(guard["ok"])        # 一直缺失 → 一致（不虚报变化）
        self.assertEqual(guard["checked"], 2)
        self.assertEqual(guard["changed"], [])
        self.assertEqual(guard["missing"], [])

    def test_snapshot_skips_directories(self):
        snap = _snapshot_materials(self.root, [{"file": "sub"}, {"file": "a.py"}])
        self.assertEqual(list(snap.keys()), ["a.py"])

    def test_verify_unchanged_ok(self):
        snap = _snapshot_materials(self.root, [{"file": "b.py"}, {"file": "a.py"}])
        guard = _verify_materials(self.root, snap)
        self.assertEqual(guard, {"ok": True, "checked": 2, "changed": [], "missing": []})

    def test_verify_changed_after_edit(self):
        snap = _snapshot_materials(self.root, [{"file": "a.py"}, {"file": "b.py"}])
        with open(self.a, "a", encoding="utf-8") as f:
            f.write("# edited\n")
        guard = _verify_materials(self.root, snap)
        self.assertFalse(guard["ok"])
        self.assertEqual(guard["checked"], 2)
        self.assertEqual(guard["changed"], ["a.py"])
        self.assertEqual(guard["missing"], [])

    def test_verify_deleted_goes_to_missing(self):
        snap = _snapshot_materials(self.root, [{"file": "a.py"}, {"file": "b.py"}])
        os.remove(self.a)
        guard = _verify_materials(self.root, snap)
        self.assertFalse(guard["ok"])
        self.assertEqual(guard["changed"], [])
        self.assertEqual(guard["missing"], ["a.py"])

    def test_verify_missing_file_appearing_counts_as_changed(self):
        snap = _snapshot_materials(self.root, [{"file": "ghost.py"}])
        self.assertEqual(snap, {"ghost.py": "missing"})
        with open(os.path.join(self.root, "ghost.py"), "w", encoding="utf-8") as f:
            f.write("now here\n")
        guard = _verify_materials(self.root, snap)
        self.assertFalse(guard["ok"])
        self.assertEqual(guard["changed"], ["ghost.py"])

    def test_verify_materials_tolerates_malformed_snapshot(self):
        guard = _verify_materials(self.root, None)
        self.assertEqual(guard, {"ok": True, "checked": 0, "changed": [], "missing": []})


class TestVerifyMaterialGuardIntegration(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="coderef_matguard_it_")
        self.missing_db = os.path.join(self.tmp, "kg_missing.db")
        self.a = os.path.join(self.tmp, "a.py")
        with open(self.a, "w", encoding="utf-8") as f:
            f.write("x = 1\n")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _fv_graphok(self):
        fv = FindingsVerifier(self.tmp, db_path=self.missing_db)
        fv.graph_exists = True      # 模拟图谱存在（kg=None，符号查不到）
        return fv

    def test_verify_attaches_ok_guard_and_no_note(self):
        out = self._fv_graphok().verify([{"title": "t", "file": "a.py"}])
        self.assertTrue(out["ok"])
        self.assertEqual(out["material_guard"],
                         {"ok": True, "checked": 1, "changed": [], "missing": []})
        self.assertNotIn("material_note", out)
        self.assertEqual(out["results"][0]["verdict"], VERDICT_FILE_ONLY)
        self.assertEqual(out["tally"]["file_exists_only"], 1)

    def test_verify_marks_changed_during_verification_without_touching_verdict(self):
        fv = self._fv_graphok()
        orig = fv.verify_one

        def mutating(finding, entry=None):
            r = orig(finding, entry=entry)
            with open(self.a, "a", encoding="utf-8") as f:
                f.write("y = 2  # edited while verifying\n")
            return r

        with mock.patch.object(fv, "verify_one", side_effect=mutating):
            out = fv.verify([{"title": "t", "file": "a.py"}])
        self.assertTrue(out["ok"])
        self.assertEqual(out["material_guard"],
                         {"ok": False, "checked": 1, "changed": ["a.py"], "missing": []})
        self.assertEqual(out["material_note"], MATERIAL_CHANGED_NOTE)
        self.assertIn("复算", out["material_note"])
        # 既有 verdict / tally 语义不被篡改，只做标注
        self.assertEqual(out["results"][0]["verdict"], VERDICT_FILE_ONLY)
        self.assertEqual(out["tally"], {"confirmed": 0, "refuted": 0,
                                        "partially_confirmed": 0,
                                        "file_exists_only": 1, "unverifiable": 0})

    def test_verify_findings_top_level_carries_material_guard(self):
        out = verify_findings(self.tmp, [{"title": "t", "file": "a.py"}],
                              db_path=self.missing_db)
        self.assertFalse(out["ok"])   # 无图谱分支
        self.assertIn("material_guard", out)
        self.assertTrue(out["material_guard"]["ok"])
        self.assertEqual(out["material_guard"]["checked"], 1)

    def test_render_report_and_html_guard_line(self):
        # 带符号论断 → partially_confirmed（render_report 既有图例只覆盖四种 verdict）
        base = self._fv_graphok().verify(
            [{"title": "t", "file": "a.py", "symbols": ["zzz_missing"]}])
        ok_text = render_report(base)
        ok_html = render_html(base)
        self.assertNotIn("核验期间", ok_text)
        self.assertNotIn("结论需复算", ok_html)

        guarded = dict(base)
        guarded["material_guard"] = {"ok": False, "checked": 1,
                                     "changed": ["a.py"], "missing": []}
        guarded["material_note"] = MATERIAL_CHANGED_NOTE
        text = render_report(guarded)
        html = render_html(guarded)
        self.assertIn("⚠ 材料在核验期间发生变化（changed: a.py）→ 结论需复算", text)
        self.assertIn("结论需复算", html)
        self.assertIn("a.py", html)
        # 只加一行提示，既有结论行照旧
        self.assertIn("#1「t」", text)

        # 无 material_guard 字段 → 与 ok=true 输出逐字相同
        bare = {k: v for k, v in base.items() if k != "material_guard"}
        self.assertEqual(render_report(bare), ok_text)
        self.assertEqual(render_html(bare), ok_html)


if __name__ == "__main__":
    unittest.main()
