# -*- coding: utf-8 -*-
"""创新传播（inn）传播修复回归：
  - Q1 聚合口径：_scan_tool 返回的 findings 带 count/kind，summary 带 findings_weighted
    与驱动量（analyzed_modules / clusters），供 dsh 消费端正确判读；
  - Q2 驱动量 / _is_code_dir：有子目录的非代码顶层目录不再被整棵剪掉；叶子目录低 .py 占比仍剪；
  - Q3 kind=advice：_inn 的传播缺口是建议项而非缺陷（与 _simp/_matu 建议项一致）；
  - Q4 functional_review：innovation_propagation 维度走确定性 inn 检测器 signals，
    无 LLM 时降级给出结构化结论；未评估（模块/聚类不足）标 unknown，不说 healthy。
"""

import json
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

from core.innovation_propagation_detector import InnovationPropagationDetector
from core.pr_models import Finding, PipeResult, Tier


def _fake_detector_class(sigs_count=4, clusters=(2, 3), gaps=()):
    """构造可注入的检测器替身：不走真实 AST/LLM。"""
    class FakeDetector:
        def __init__(self, *a, **kw):
            self.gaps = list(gaps)

        def detect(self, project_path, use_llm=True, **kw):
            assert use_llm is False, "审计/功能审查只用纯结构检测，不得引 LLM"
            return ""

        def collect_signatures(self, project_path):
            return [object() for _ in range(sigs_count)]

        def cluster_modules(self, signatures):
            out = []
            for n in clusters:
                out.append([object() for _ in range(n)])
            return out

    return FakeDetector


def _gap(module="settings", pattern="输入校验链（validate → sanitize → normalize）"):
    return SimpleNamespace(
        target_file=f"/proj/{module}.py", target_module=module,
        pattern=SimpleNamespace(pattern_name=pattern),
        suggestion=f"模块 {module} 缺少「{pattern}」。",
    )


class InnStageTest(unittest.TestCase):
    """Q2/Q3：_inn 产出 kind=advice + 驱动量 inn_stats。"""

    def test_inn_findings_are_advice_and_stats_recorded(self):
        from core.pr_stages import _inn
        r = PipeResult(project_path="PROJ")
        fake = _fake_detector_class(sigs_count=4, clusters=(2, 3), gaps=[_gap(), _gap("fetch")])
        with tempfile.TemporaryDirectory() as td, \
                mock.patch("core.innovation_propagation_detector.InnovationPropagationDetector", fake), \
                mock.patch("core.pr_stages._save"):
            r.project_path = td
            _inn(td, r, set())
        self.assertEqual(len(r.findings), 2)
        for f in r.findings:
            self.assertEqual(f.tool, "inn")
            self.assertEqual(f.kind, "advice")
            self.assertEqual(f.severity, "medium")
            self.assertEqual(f.tier, Tier.MEDIUM)
        self.assertEqual(r.inn_stats, {"analyzed_modules": 4, "clusters": 2})

    def test_inn_zero_clusters_stats_is_driving_zero(self):
        from core.pr_stages import _inn
        r = PipeResult(project_path="PROJ")
        fake = _fake_detector_class(sigs_count=0, clusters=(), gaps=[])
        with tempfile.TemporaryDirectory() as td, \
                mock.patch("core.innovation_propagation_detector.InnovationPropagationDetector", fake), \
                mock.patch("core.pr_stages._save"):
            _inn(td, r, set())
        self.assertEqual(r.inn_stats, {"analyzed_modules": 0, "clusters": 0})


class ScanToolSummaryTest(unittest.TestCase):
    """Q1/Q2/Q3：_scan_tool 序列化 kind、驱动量，summary.findings_weighted 保持加权口径。"""

    def test_scan_tool_serializes_kind_and_driving(self):
        from core.handlers_misc import _scan_tool
        r = PipeResult(project_path="PROJ", total_files=250, total_lines=1143,
                       elapsed=12.1)
        r.findings = [Finding(
            id="inn-0", tool="inn", category="propagation_gap",
            severity="medium", file_path="/proj/settings.py", line=0,
            title="同类 30 条（代表：settings 缺少 输入校验链 模式）",
            detail="模块 settings 缺少「输入校验链」。",
            suggestion="参考 business_semantics 的实现方式。",
            kind="advice", tier=Tier.MEDIUM, count=30,
            locations=["/proj/settings.py:0"],
        )]
        r.inn_stats = {"analyzed_modules": 239, "clusters": 1}
        with mock.patch("core.pipeline_runner.Pipe.run_single", return_value=r), \
                mock.patch("core.handlers_misc._env_with_freshness", side_effect=lambda env, *a: env):
            out = json.loads(_scan_tool({"tool": "inn", "project_path": "/proj"}))
        self.assertEqual(out["dimension"], "inn")
        self.assertEqual(out["findings"][0]["kind"], "advice")
        self.assertEqual(out["findings"][0]["count"], 30)
        self.assertEqual(out["summary"]["findings"], 1)
        self.assertEqual(out["summary"]["findings_weighted"], 30)
        self.assertEqual(out["summary"]["analyzed_modules"], 239)
        self.assertEqual(out["summary"]["clusters"], 1)

    def test_scan_tool_without_inn_stats_omits_driving(self):
        from core.handlers_misc import _scan_tool
        r = PipeResult(project_path="PROJ", total_files=12, total_lines=100)
        with mock.patch("core.pipeline_runner.Pipe.run_single", return_value=r), \
                mock.patch("core.handlers_misc._env_with_freshness", side_effect=lambda env, *a: env):
            out = json.loads(_scan_tool({"tool": "td", "project_path": "/proj"}))
        self.assertNotIn("analyzed_modules", out["summary"])
        self.assertNotIn("clusters", out["summary"])


class IsCodeDirTest(unittest.TestCase):
    """Q2：_is_code_dir 语义 = 是否下钻；顶层非代码多但子树有码不再误杀。"""

    def test_top_level_mixed_with_code_subdir_is_descended(self):
        d = InnovationPropagationDetector()
        with tempfile.TemporaryDirectory() as td:
            # 模拟单仓根/coderef-ai 顶层：2 个 .py + 9 个文档/配置 (<20%)，但有子目录放代码
            for i in range(2):
                open(os.path.join(td, f"mod{i}.py"), "w").close()
            for i in range(9):
                open(os.path.join(td, f"doc{i}.md"), "w").close()
            os.makedirs(os.path.join(td, "pkg"))
            with open(os.path.join(td, "pkg", "a.py"), "w") as f:
                f.write("def a():\n    return 1\n")
            self.assertTrue(d._is_code_dir(td))

    def test_leaf_docs_dir_still_pruned(self):
        d = InnovationPropagationDetector()
        with tempfile.TemporaryDirectory() as td:
            open(os.path.join(td, "a.py"), "w").close()
            for i in range(9):
                open(os.path.join(td, f"d{i}.md"), "w").close()
            self.assertFalse(d._is_code_dir(td), "叶子目录 .py 占比过低仍应剪掉")


class FunctionalReviewInnSignalsTest(unittest.TestCase):
    """Q4：functional_review 的 innovation_propagation 走确定性 inn 检测器 signals。"""

    def _strategy(self):
        return {
            "strategy": "full", "reason": "r", "changes": {}, "impact": {}, "kg": {},
            "dimensions_focus": [{"dimension": "innovation_propagation", "label": "创新设计传播"}],
        }

    def test_collect_signals_from_detector(self):
        from core.functional_review import FunctionalReviewer
        fr = FunctionalReviewer()
        fake = _fake_detector_class(sigs_count=4, clusters=(2, 3), gaps=[_gap()])
        with mock.patch("core.innovation_propagation_detector.InnovationPropagationDetector", fake):
            ctx = fr._collect_context("PROJ", self._strategy(), {})
        s = ctx["signals"]
        self.assertTrue(s["inn_assessed"])
        self.assertEqual(s["inn_analyzed_modules"], 4)
        self.assertEqual(s["inn_clusters"], 2)
        self.assertEqual(s["inn_gap_count"], 1)
        self.assertEqual(s["inn_top_gaps"], ["settings 缺少 输入校验链（validate → sanitize → normalize） 模式"])
        # prompt 带出确定性信号
        prompt = fr._build_prompt("PROJ", ctx, [])
        self.assertIn("创新传播确定性信号", prompt)
        self.assertIn("settings 缺少 输入校验链", prompt)

    def test_no_focus_no_detector_run(self):
        from core.functional_review import FunctionalReviewer
        fr = FunctionalReviewer()
        with mock.patch.object(fr, "_collect_inn_signals") as m:
            ctx = fr._collect_context("PROJ", {"strategy": "full", "dimensions_focus": []}, {})
        m.assert_not_called()
        self.assertNotIn("inn_assessed", ctx["signals"])

    def test_degrade_attention_when_gaps(self):
        from core.functional_review import FunctionalReviewer
        fr = FunctionalReviewer()
        fr._collect_inn_signals = lambda p: {
            "inn_assessed": True, "inn_analyzed_modules": 51, "inn_clusters": 1,
            "inn_gap_count": 3, "inn_top_gaps": ["settings 缺少 X 模式"],
        }
        ctx = fr._collect_context("PROJ", self._strategy(), {})
        with mock.patch("core.functional_review._llm_available", return_value=False):
            res = fr.review("PROJ", self._strategy())
        dr = res["dimension_reviews"][0]
        self.assertEqual(dr["verdict"], "attention")
        self.assertIn("检测到 3 处创新传播缺口", dr["summary"])
        self.assertIn("settings 缺少 X 模式", dr["detail"])
        self.assertEqual(res["overall"]["verdict"], "attention")
        self.assertIn("inn_gap_count", res["signals"])

    def test_degrade_healthy_when_assessed_zero_gaps(self):
        from core.functional_review import FunctionalReviewer
        fr = FunctionalReviewer()
        fr._collect_inn_signals = lambda p: {
            "inn_assessed": True, "inn_analyzed_modules": 10, "inn_clusters": 2,
            "inn_gap_count": 0, "inn_top_gaps": [],
        }
        with mock.patch("core.functional_review._llm_available", return_value=False):
            res = fr.review("PROJ", self._strategy())
        dr = res["dimension_reviews"][0]
        self.assertEqual(dr["verdict"], "healthy")
        self.assertIn("未检测到创新传播缺口", dr["summary"])
        self.assertEqual(res["overall"]["verdict"], "healthy")

    def test_degrade_unknown_when_not_assessed(self):
        from core.functional_review import FunctionalReviewer
        fr = FunctionalReviewer()
        fr._collect_inn_signals = lambda p: {
            "inn_assessed": False, "inn_analyzed_modules": 0, "inn_clusters": 0,
            "inn_gap_count": 0, "inn_top_gaps": [],
        }
        with mock.patch("core.functional_review._llm_available", return_value=False):
            res = fr.review("PROJ", self._strategy())
        dr = res["dimension_reviews"][0]
        self.assertEqual(dr["verdict"], "unknown")
        self.assertNotEqual(dr["verdict"], "healthy")
        self.assertIn("未评估", dr["summary"])
        # 未评估也不能让整体读成 healthy
        self.assertEqual(res["overall"]["verdict"], "attention")

    def test_detector_failure_degrades_to_not_assessed(self):
        from core.functional_review import FunctionalReviewer
        fr = FunctionalReviewer()
        class Boom:
            def __init__(self, *a, **kw):
                raise RuntimeError("boom")
        with mock.patch("core.innovation_propagation_detector.InnovationPropagationDetector", Boom):
            out = fr._collect_inn_signals("PROJ")
        self.assertFalse(out["inn_assessed"])
        self.assertEqual(out["inn_gap_count"], 0)


if __name__ == "__main__":
    unittest.main()
