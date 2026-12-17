# -*- coding: utf-8 -*-
"""同一处 eval 被两条规则重复上报的回归。

实测问题：`eval("print(" + user + ")")` 同时命中 IRON-SEC-03（命令注入风险）
与 IRON-SEC-06（危险函数调用 eval），同一行报两条。

正例 = 同一行 eval 只报一次（IRON-SEC-06）；反例 = os.system 拼接仍报命令注入。
"""

import unittest

from core.code_models import CodeFile
from core.governance_checks import _check_security


def _hits(code, line):
    cf = CodeFile(file_path="/tmp/e.py", language="python", raw_content=code)
    return [v for v in _check_security(cf) if v.line_number == line]


class EvalDuplicateTest(unittest.TestCase):
    def test_eval_reported_once(self):
        """正例：同一行 eval 只产生一条违规（危险函数调用）。"""
        code = 'def h(user):\n    eval("print(" + user + ")")\n'
        hits = _hits(code, 2)
        self.assertEqual(
            len(hits), 1,
            f"同一行不应重复上报：{[(v.rule_id, v.rule_name) for v in hits]}")
        self.assertEqual(hits[0].rule_id, "IRON-SEC-06")

    def test_command_injection_still_reported(self):
        """反例：移除 eval 后，真正的命令拼接仍必须上报。"""
        code = 'import os\ndef h(user):\n    os.system("ls " + user)\n'
        ids = {v.rule_id for v in _hits(code, 3)}
        self.assertIn("IRON-SEC-03", ids)


if __name__ == "__main__":
    unittest.main()
