# -*- coding: utf-8 -*-
"""IRON-SEC-01 不把静态点号 i18n 键（shortKey 等）误报为硬编码凭据（issue #13 回归）。"""
import os
import sys
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.code_models import CodeFile
from core.governance_checks import _check_security


def _sec(path, code):
    return [v for v in _check_security(CodeFile(file_path=path, language="javascript", raw_content=code))
            if v.rule_id == "IRON-SEC-01"]


class CredentialI18nKeyTest(unittest.TestCase):
    def test_static_dotted_i18n_key_not_reported(self):
        code = "const shortKey = 'short.skill.center.label'\nconst shortLabel = t(shortKey)\n"
        self.assertEqual(_sec("/tmp/proj/i18n.js", code), [])

    def test_hyphen_and_plain_lowercase_keys_not_reported(self):
        self.assertEqual(_sec("/tmp/proj/a.js", "const shortKey = 'short-skill-center-label'\n"), [])
        self.assertEqual(_sec("/tmp/proj/b.js", "const shortKey = 'shortskillcenterlabel'\n"), [])

    def test_high_entropy_key_still_reported(self):
        code = "const apiKey = 'QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2'\n"
        found = _sec("/tmp/proj/key.js", code)
        self.assertGreaterEqual(len(found), 1)
        self.assertEqual(found[0].severity, "critical")

    def test_template_interpolation_still_not_reported(self):
        code = "const turnKey = `${payload.turn}:${digestHash(digest)}`\n"
        self.assertEqual(_sec("/tmp/proj/ctx.js", code), [])


if __name__ == "__main__":
    unittest.main()
