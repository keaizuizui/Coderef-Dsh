# -*- coding: utf-8 -*-
"""_burst_merge 标题归因回归：合并组不得张冠李戴。

背景：此前按 (tool, category, risk_id, severity) 合并后，标题直接沿用组内
第一条的 title，并只加 `[共 N 条]` 前缀。于是「函数 _domain_flow_model()」
这样的标题实际含 11 个不同函数，用户会以为只有那一个函数有问题。

约束：本次只改标题/位置呈现，**不改变分组键**——条目总数与严重度分布必须
与修改前一致（不能改成按 title 分组，让 231 条涨到 1,545 条）。

运行：python -m pytest tests/test_burst_merge_title.py
"""
import os
import sys
import unittest

PROJECT_ROOT = os.environ.get(
    "CODEREF_SRC",
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.pipeline_runner import Pipe, _burst_merge  # noqa: E402
from core.pr_models import Finding, Tier  # noqa: E402


def _finding(index, title, severity="medium", tier=Tier.MEDIUM, **kwargs):
    return Finding(
        id=f"f{index}", tool="gov", category="function",
        severity=severity, file_path=f"/proj/module_{index}.py",
        line=10 + index, title=title, detail="命中代码", tier=tier, **kwargs)


class BurstMergeTitleTest(unittest.TestCase):
    """正例（同一实体折叠）与反例（不同实体不得点名单个实体）。"""

    def test_same_entity_folds_into_one_title(self):
        title = "过长函数: _domain_flow_model()（120行）"
        findings = [_finding(i, title) for i in range(Pipe.BURST_THRESHOLD + 1)]

        merged = _burst_merge(findings)

        self.assertEqual(len(merged), 1, "同一实体的多条必须折叠成一个条目")
        self.assertIn("同类 9 条", merged[0].title)
        self.assertIn("_domain_flow_model()", merged[0].title)
        self.assertIn("同一实体", merged[0].title)
        self.assertNotIn("不同实体", merged[0].title)

    def test_different_entities_do_not_name_one_entity(self):
        titles = [f"过长函数: _domain_flow_model_{i}()（{100 + i}行）"
                  for i in range(11)]
        findings = [_finding(i, title) for i, title in enumerate(titles)]

        merged = _burst_merge(findings)

        self.assertEqual(len(merged), 1)
        title = merged[0].title
        self.assertIn("同类 11 条", title)
        self.assertIn("代表：", title)
        # 正例的对照：多个实体时标题必须给代表项并声明实体总数。
        self.assertIn("_domain_flow_model_0()", title)
        self.assertIn("_domain_flow_model_1()", title)
        self.assertIn("等", title)
        self.assertIn("共 11 个不同实体", title)
        # 不能只点一个实体名，也不能把第一条标题原样当整组标题。
        self.assertNotEqual(title.strip(), titles[0].strip())
        self.assertNotIn("_domain_flow_model_10()", title)

    def test_rule_prefix_and_entry_count_unchanged(self):
        findings = [_finding(i, f"[AGENT-SEC-30] 动态执行点 {i}")
                    for i in range(9)]
        findings += [_finding(100 + i, f"[GOV-{i}] 单条问题")
                     for i in range(3)]

        merged = _burst_merge(findings)

        # 分组键未改：9 条合并成 1 条 + 3 条未达阈值 → 4 个条目；
        # 严重度分布也不因标题改造而变化。
        self.assertEqual(len(merged), 4)
        self.assertEqual(sum(f.count for f in merged), 12)
        self.assertTrue(any(f.title.startswith("[AGENT-SEC-30] 同类 9 条")
                            for f in merged))
        self.assertEqual(sum(1 for f in merged if f.severity == "medium"), 4)

    def test_only_representative_location_kept(self):
        titles = [f"过长函数: fn_{i}()" for i in range(9)]
        findings = [_finding(i, title) for i, title in enumerate(titles)]

        merged = _burst_merge(findings)

        self.assertEqual(len(merged[0].locations), 1,
                         "location 只保留代表项，其余位置不应挂在同一条上")
        self.assertEqual(merged[0].locations[0],
                         f"{findings[0].file_path}:{findings[0].line}")
        self.assertIn("其余 8 处未逐条列出", merged[0].detail)

    def test_severity_still_split_and_max_preserved(self):
        low = [_finding(i, f"低危噪声 {i}", severity="low", tier=Tier.LOW)
               for i in range(9)]
        high = [_finding(100 + i, f"高危问题 {i}", severity="high", tier=Tier.HIGH)
                for i in range(9)]

        merged = _burst_merge(low + high)

        self.assertEqual(len(merged), 2, "不同 severity 不得合并成一条")
        self.assertEqual(sum(1 for f in merged if f.severity == "high"), 1)
        self.assertEqual(sum(1 for f in merged if f.severity == "low"), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
