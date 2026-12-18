# -*- coding: utf-8 -*-
"""Finding.rule 字段回归（issue #4 检测器组·第 6 条）。

Finding 只有人类可读的 title（规则号藏在 `[XXX]` 前缀里），下游各自用正则
解析标题，标题一改就断。要求：rule 成为结构化字段，从 title 前缀回填，
序列化往返不丢，下游按字段读取。
"""

import unittest

from core.pipeline_runner import _rule_id_of
from core.pr_models import Finding
from core.pr_whitelist import _finding_from_dict, _finding_to_dict


class FindingRuleFieldTest(unittest.TestCase):
    def test_rule_backfilled_from_title_prefix(self):
        """正例：构造时从 `[RULE] ...` 回填 rule。"""
        f = Finding(id="1", tool="gov", category="security",
                    title="[IRON-SEC-06] 危险函数调用(eval)", detail="")
        self.assertEqual(f.rule, "IRON-SEC-06")

    def test_no_prefix_leaves_rule_empty(self):
        """反例：无前缀标题不臆造规则号。"""
        f = Finding(id="2", tool="td", category="long_function",
                    title="函数 big() 共 150 行", detail="")
        self.assertEqual(f.rule, "")

    def test_explicit_rule_wins(self):
        """显式传入的 rule 不被标题覆盖（调用方可精确指定）。"""
        f = Finding(id="3", tool="gov", category="quality",
                    title="[IRON-QUAL-01] 函数过长", rule="CUSTOM-01")
        self.assertEqual(f.rule, "CUSTOM-01")

    def test_rule_id_of_reads_field_not_title(self):
        """下游按字段读取：标题被改写后仍能拿到原规则号。"""
        f = Finding(id="4", tool="agent", category="tool_misuse",
                    title="[AGENT-SEC-37] 动态代码执行")
        f.title = "已合并：同类 3 条"      # 模拟聚合层改写标题
        self.assertEqual(_rule_id_of(f), "AGENT-SEC-37")

    def test_dict_roundtrip_keeps_rule(self):
        """序列化往返保留 rule 字段。"""
        f = Finding(id="5", tool="gov", category="quality",
                    title="[IRON-QUAL-01] 函数过长")
        data = _finding_to_dict(f)
        self.assertEqual(data["rule"], "IRON-QUAL-01")
        back = _finding_from_dict(data)
        self.assertEqual(back.rule, "IRON-QUAL-01")

    def test_legacy_dict_without_rule_backfilled(self):
        """兼容旧 findings.json：缺 rule 字段时从 title 前缀回填。"""
        legacy = {"id": "6", "tool": "gov", "category": "quality",
                  "title": "[IRON-QUAL-02] 参数过多", "detail": ""}
        self.assertEqual(_finding_from_dict(legacy).rule, "IRON-QUAL-02")


if __name__ == "__main__":
    unittest.main()
