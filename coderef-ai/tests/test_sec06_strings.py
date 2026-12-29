# -*- coding: utf-8 -*-
"""AGENT-SEC-06 只认真实文件操作调用，不误报字符串字面量里的 API 名称（issue #9 回归）。"""
import os
import sys
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.asa_scan import _scan_file


def _sec06(code):
    return [r for r in _scan_file("sample.py", code, ".py") if r.risk_id == "AGENT-SEC-06"]


class Sec06StringsTest(unittest.TestCase):
    def test_string_literals_are_not_file_operations(self):
        code = (
            "def witness(good, before):\n"
            "    witnesses = []\n"
            "    witnesses.append(dict(mutations=[[\"os.rename\", good], [\"open\", good]],\n"
            "                          before=before, good=\"new\"))\n"
            "    events = [[event, \"p\"] for event in (\"os.remove\", \"open\")]\n"
            "    return witnesses, events\n"
        )
        self.assertEqual(_sec06(code), [])

    def test_real_file_operations_still_flagged_as_blocker(self):
        cases = {
            "os.remove(user_path)": "os.remove",
            "os.rename(a, b)": "os.rename",
            "shutil.rmtree(user_dir)": "shutil.rmtree",
        }
        for call, _ in cases.items():
            with self.subTest(call=call):
                risks = _sec06(call + "\n")
                self.assertEqual(len(risks), 1)
                self.assertEqual(risks[0].severity, "blocker")


if __name__ == "__main__":
    unittest.main()
