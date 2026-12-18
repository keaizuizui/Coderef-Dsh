# -*- coding: utf-8 -*-
"""同源规则重复计数回归（issue #4 检测器组·第 2 条）。

同一函数体同时被「函数过长(IRON-QUAL-01)」「过长函数(>80/ >100 行)」
「圈复杂度过高」各报一条时，条目数会被放大 3~4 倍。要求：
  - 同一实体 + 同一位置的同源规则合并成 1 条；
  - detail 保留全部规则名（规则维度不丢），count 为组内计数之和；
  - 不同位置、不同实体、不同规则不合并。
"""

import unittest

from core.pipeline_runner import _dedup_same_entity_rules
from core.pr_models import Finding, Tier


def _f(idx, tool, category, line, title, detail, severity="medium",
       kind="defect", file_path="/tmp/proj/a.py"):
    return Finding(id=idx, tool=tool, category=category, severity=severity,
                   file_path=file_path, line=line, title=title, detail=detail,
                   kind=kind, tier=Tier(severity))


def _same_entity_findings():
    return [
        _f("gov-1", "gov", "quality", 10,
           "[IRON-QUAL-01] 函数过长",
           "函数 big() 有 150 行，超过 100 行阈值。"),
        _f("td-1", "td", "long_function", 10,
           "函数 big() 共 150 行，超过 100 行阈值",
           "函数 big() 共 150 行", severity="low"),
        _f("td-2", "td", "high_complexity", 10,
           "函数 big() 圈复杂度为 25（阈值 10），共 150 行",
           "函数 big() 圈复杂度为 25", severity="high"),
        _f("simp-1", "simp", "large_function", 10,
           "过长函数: big()（150行）",
           "函数体 150 行，超出 80 行上限", kind="advice"),
    ]


class SameEntityRuleMergeTest(unittest.TestCase):
    def test_same_entity_same_location_merged(self):
        """正例：同函数同位置的 4 条同源规则合并成 1 条。"""
        out = _dedup_same_entity_rules(_same_entity_findings())
        self.assertEqual(len(out), 1)
        item = out[0]
        self.assertEqual(item.count, 4, "count 应为组内计数之和，违规次数不能丢")
        self.assertEqual(item.severity, "high", "严重度取组内最高")
        self.assertEqual(item.kind, "defect", "含缺陷项时合并结果仍为缺陷项")
        # 规则维度不丢：4 条规则名都必须在 detail 里
        for label in ("IRON-QUAL-01", "过长函数", "圈复杂度过高"):
            self.assertIn(label, item.detail)
        self.assertIn("同源规则合并", item.detail)

    def test_different_location_not_merged(self):
        """反例：同一函数的另一个位置（不同 line）必须独立保留。"""
        findings = _same_entity_findings() + [
            _f("td-9", "td", "long_function", 80,
               "函数 big() 共 120 行，超过 100 行阈值",
               "函数 big() 共 120 行", severity="low"),
        ]
        out = _dedup_same_entity_rules(findings)
        self.assertEqual(len(out), 2)
        self.assertEqual(sorted(f.line for f in out), [10, 80])

    def test_different_entity_same_line_not_merged(self):
        """反例：行号相同但函数名不同，不是同一实体，不能合并。"""
        findings = _same_entity_findings() + [
            _f("td-8", "td", "long_function", 10,
               "函数 other() 共 150 行，超过 100 行阈值",
               "函数 other() 共 150 行", severity="low"),
        ]
        out = _dedup_same_entity_rules(findings)
        self.assertEqual(len(out), 2)
        names = " ".join(f.detail for f in out)
        self.assertIn("big()", names)
        self.assertIn("other()", names)

    def test_unrelated_rule_same_location_kept(self):
        """反例：同位置但非同类规则（如参数过多）不参与合并。"""
        findings = _same_entity_findings() + [
            _f("gov-2", "gov", "quality", 10,
               "[IRON-QUAL-02] 参数过多",
               "函数 big() 有 8 个参数，超过阈值。"),
        ]
        out = _dedup_same_entity_rules(findings)
        rules = [f.rule for f in out]
        self.assertIn("IRON-QUAL-02", rules, "参数过多是独立规则，不能被合并吞掉")
        self.assertEqual(len(out), 2)

    def test_empty_input(self):
        """边界：空列表原样返回。"""
        self.assertEqual(_dedup_same_entity_rules([]), [])

    def test_merge_is_idempotent(self):
        """重复降噪不重复追加合并说明（避免 detail 膨胀）。"""
        once = _dedup_same_entity_rules(_same_entity_findings())
        twice = _dedup_same_entity_rules(once)
        self.assertEqual(len(twice), 1)
        self.assertEqual(twice[0].detail.count("同源规则合并"), 1)


if __name__ == "__main__":
    unittest.main()
