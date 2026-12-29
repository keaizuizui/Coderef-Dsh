# -*- coding: utf-8 -*-
"""AGENT-SEC-37 只认全局 eval / new Function，不误报 client.eval() 这类对象方法（issue #8 回归）。"""
import os
import sys
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.asa_scan import _scan_file


def _ids(content, ext=".js"):
    return [r.risk_id for r in _scan_file("sample" + ext, content, ext)]


class EvalReceiverTest(unittest.TestCase):
    def test_redis_client_eval_not_flagged(self):
        code = (
            "const result = await client.eval(ACQUIRE_SCRIPT, {\n"
            "  keys,\n  arguments\n})\n"
            "await client.eval(RELEASE_SCRIPT, {\n  keys, arguments\n})\n"
        )
        ids = _ids(code)
        self.assertNotIn("AGENT-SEC-37", ids)
        self.assertNotIn("IRON-SEC-06", ids)

    def test_global_eval_still_flagged(self):
        for snippet in (
            "const x = eval(userInput)",
            "window.eval(userInput)",
            "globalThis.eval(userInput)",
            "self.eval(userInput)",
            "const f = new Function(userInput)",
        ):
            with self.subTest(snippet=snippet):
                self.assertIn("AGENT-SEC-37", _ids(snippet + "\n"))

    def test_unrelated_object_method_eval_not_flagged(self):
        self.assertNotIn("AGENT-SEC-37", _ids("obj.eval(code)\nwindow.x.eval(code)\n"))


if __name__ == "__main__":
    unittest.main()
