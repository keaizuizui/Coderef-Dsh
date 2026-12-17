# -*- coding: utf-8 -*-
"""未定标时架构对齐度口径测试。

实际问题：zod 这类仓没有设置 target_arch 时，arch_canvas 输出「311 个代码模块
未建模 / 对齐度 0%」。前一半是缺失目标架构导致的「全部未归属」，后一半是把
module_assigned 缺失强行渲染成 0%——都会被读成代码质量问题。

本文件锁住两条口径：
  - 未定标：calibrated=False，module_assigned/role_coverage 为 None（不可比），
    不做游离/未建模判定，arch_canvas summary 的 alignment 不得是 0.0；
  - 已定标：仍按真实模块归属计算，未覆盖模块照常报 unassigned（防一刀切）。
"""

import os
import shutil
import tempfile
import unittest

from core.arch_gap_analyzer import analyze_gap
from core.arch_view import build_arch_data
from core.code_analyzer import CodeAnalyzer
from core.code_knowledge_graph import CodeKnowledgeGraph

_SOURCES = {
    "app/core.py": "def run():\n    return 1\n",
    "app/util.py": "def helper():\n    return 2\n",
    "app/main.py": "from app.core import run\ndef main():\n    return run()\n",
}


class UncalibratedAlignmentTest(unittest.TestCase):
    def setUp(self):
        self.proj = tempfile.mkdtemp(prefix="arch_uncal_")
        self.addCleanup(shutil.rmtree, self.proj, ignore_errors=True)
        for rel, text in _SOURCES.items():
            path = os.path.join(self.proj, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
        kg = CodeKnowledgeGraph(self.proj)  # 默认落点：<proj>/cache/kg/<hash>.db
        try:
            kg.build(analysis=CodeAnalyzer().analyze_project(
                self.proj, force_reanalyze=True), builder="uncal-test")
        finally:
            kg.close()

    def test_uncalibrated_reports_not_comparable(self):
        """正例：没有 tech_roles 时对齐度不可比，不产出 0%。"""
        r = analyze_gap(self.proj, {})
        al = r["alignment"]
        self.assertFalse(al["calibrated"])
        self.assertIsNone(al["module_assigned"], "未定标不得给出 0.0 的对齐度")
        self.assertIsNone(al["role_coverage"])
        self.assertGreater(al["modules_production"], 0, "模块数仍应如实给出")
        # 未定标不做游离/未建模判定，否则会把全部生产模块报成「未建模」
        self.assertEqual(r["summary"]["unassigned_total"], 0)
        self.assertEqual(r["summary"]["unassigned_unmodeled"], 0)
        self.assertEqual(
            [g for g in r["gaps"] if g.get("type") == "unassigned"], [])
        self.assertTrue(any("尚未设置目标架构" in g
                            for g in r.get("coverage_guidance") or []))

    def test_arch_canvas_summary_is_not_zero_percent(self):
        """正例：arch_canvas 数据层不得把未定标渲染成 alignment=0.0。"""
        data = build_arch_data(self.proj)
        summary = data["summary"]
        self.assertFalse(summary["calibrated"])
        self.assertNotEqual(summary["alignment"], 0.0)
        self.assertIsNone(summary["alignment"])
        self.assertIsNone(summary["role_coverage"])

    def test_calibrated_still_reports_uncovered_modules(self):
        """反例守卫：已定标时仍要按真实归属报未覆盖模块，不能一起静默。"""
        target = {
            "version": "5.0",
            "project": os.path.basename(self.proj),
            "tech_roles": [{
                "id": "r_app",
                "name": "应用层",
                "target_modules": list(_SOURCES),
            }],
        }
        r = analyze_gap(self.proj, target)
        al = r["alignment"]
        self.assertTrue(al["calibrated"])
        self.assertIsInstance(al["module_assigned"], float)
        self.assertGreaterEqual(al["module_assigned"], 0.0)

        # 只归属 app/core.py：其余模块仍应作为未建模/游离被报出
        target["tech_roles"][0]["target_modules"] = ["app/core"]
        r2 = analyze_gap(self.proj, target)
        self.assertGreater(r2["summary"]["unassigned_total"], 0,
                           "已定标时未覆盖模块必须照常报出")


if __name__ == "__main__":
    unittest.main()
