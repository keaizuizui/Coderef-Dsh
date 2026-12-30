# -*- coding: utf-8 -*-
"""issue #36：审计报告里「疑似误报」的后续指引必须与 coderef_whitelist 的真实能力一致。

旧文案只写「确认无误后调用 coderef_whitelist(action=add) 反馈」，而宿主工具要求
用户授权登记（user_authorization），且宽口径（整条规则/整个文件）仍由人工执行。
这里从渲染入口 `_fmt` 取真实输出，钉住三件事：
  1. 指引包含受控 add 的完整参数提示（含 user_authorization）；
  2. 明确无授权会被拒绝（不能静默自我豁免）；
  3. 旧的无条件 action=add 文案已移除，宽口径仍指回人工脚本 fp-entry.mjs。
"""
import os
import sys
import unittest

PROJECT_ROOT = os.environ.get(
    "CODEREF_SRC", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.pr_models import PipeResult  # noqa: E402
from core.pr_render import _fmt  # noqa: E402


class WhitelistAgentAddHintTest(unittest.TestCase):

    def _report_text(self):
        r = PipeResult(project_path="/tmp/p")
        r.functional_review = {
            "llm_available": True,
            "overall": {"verdict": "pass", "summary": "ok"},
            "dimension_reviews": [],
            "recommendation": "",
            "screen": {
                "ran": True,
                "summary": {"suspected_fp": 1, "needs_review": 0, "confirmed": 0},
                "candidates": [{
                    "rule": "AGENT-SEC-36",
                    "file": "src/a.js",
                    "line": 12,
                    "category": "injection",
                }],
            },
        }
        return _fmt(r, "审计")

    def test_hint_carries_user_authorization_parameter(self):
        text = self._report_text()
        self.assertIn(
            "coderef_whitelist(action=add, rule_id=..., file=..., line=..., reason=..., user_authorization=...)",
            text,
        )
        self.assertIn("user_authorization", text)

    def test_hint_states_unauthorized_is_rejected(self):
        text = self._report_text()
        self.assertIn("会被拒绝", text)
        self.assertIn("AI 不能自行豁免", text)

    def test_old_bare_add_hint_is_gone(self):
        text = self._report_text()
        self.assertNotIn(
            "确认无误后调用 `coderef_whitelist(action=add)` 反馈，下次自动过滤。", text)
        # 不再出现「无条件 action=add」这种与工具授权要求冲突的裸提示
        self.assertNotIn("`coderef_whitelist(action=add)`", text)

    def test_broad_scope_still_points_to_manual_script(self):
        text = self._report_text()
        self.assertIn("fp-entry.mjs add --kind rule|file --confirm-broad", text)
        self.assertIn("宽口径", text)


if __name__ == "__main__":
    unittest.main()
