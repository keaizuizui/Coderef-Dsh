# -*- coding: utf-8 -*-
"""MAT-CFG-03 敏感内容扫描跳过测试夹具并尊重 scope.json（issue #16 回归）。

覆盖：
- Node 项目根目录 x.test.mjs 与 tests/x.test.mjs 中的假密钥常量不触发 MAT-CFG-03 fail
- src/config.js 中真实硬编码高熵 key 仍报 fail
- 被 .coderef/scope.json exclude_glob 排除的文件中的密钥不触发
- 其它 _scan_content 调用方（如 MAT-TEST-01）语义不变
"""
import json
import os
import sys
import tempfile
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.project_maturity_checker import ProjectMaturityChecker


def _write(project, rel, content):
    path = os.path.join(project, rel)
    os.makedirs(os.path.dirname(path) or project, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)


def _checks(project):
    rep = ProjectMaturityChecker().check(project)
    return {c.check_id: c for c in rep.checks}


class MatCfg03TestScopeTest(unittest.TestCase):
    FAKE_SECRET = "oc_sk_test_do_not_leak_1234567890"
    REAL_KEY = "QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2"

    def _base(self, project, scripts=None):
        _write(project, "package.json", json.dumps({
            "name": "fixture",
            "scripts": scripts or {"test": "node --test"},
            "devDependencies": {},
        }))

    def test_root_test_mjs_fake_secret_not_flagged(self):
        with tempfile.TemporaryDirectory() as project:
            self._base(project)
            _write(project, "x.test.mjs",
                   "import test from 'node:test'\n"
                   f"const SECRET = '{self.FAKE_SECRET}'\n"
                   "test('redacts secret', () => {})\n")
            checks = _checks(project)
            self.assertEqual(checks["MAT-CFG-03"].status, "pass")
            # 其它 _scan_content 调用方（MAT-TEST-01 识别 node:test）不受影响
            self.assertEqual(checks["MAT-TEST-01"].status, "pass")

    def test_tests_dir_fake_secret_not_flagged(self):
        with tempfile.TemporaryDirectory() as project:
            self._base(project)
            _write(project, "packages/dsh-opencode-dashboard/test/data.test.mjs",
                   f"const SECRET = '{self.FAKE_SECRET}'\n")
            _write(project, "tests/helper.js",
                   f"const secret = '{self.FAKE_SECRET}'\n")
            checks = _checks(project)
            self.assertEqual(checks["MAT-CFG-03"].status, "pass")

    def test_real_key_in_src_config_still_fails(self):
        with tempfile.TemporaryDirectory() as project:
            self._base(project)
            _write(project, "src/config.js",
                   f"const API_KEY = '{self.REAL_KEY}'\n")
            checks = _checks(project)
            self.assertEqual(checks["MAT-CFG-03"].status, "fail")

    def test_scope_excluded_file_secret_not_flagged(self):
        with tempfile.TemporaryDirectory() as project:
            self._base(project)
            _write(project, ".coderef/scope.json", json.dumps({
                "version": 1,
                "rules": [{"kind": "exclude_glob", "pattern": "src/generated/**",
                           "reason": "generated fixture"}],
            }))
            _write(project, "src/generated/config.js",
                   f"const API_KEY = '{self.REAL_KEY}'\n")
            checks = _checks(project)
            self.assertEqual(checks["MAT-CFG-03"].status, "pass")

    def test_scope_still_reports_non_excluded_real_key(self):
        with tempfile.TemporaryDirectory() as project:
            self._base(project)
            _write(project, ".coderef/scope.json", json.dumps({
                "version": 1,
                "rules": [{"kind": "exclude_glob", "pattern": "src/generated/**",
                           "reason": "generated fixture"}],
            }))
            _write(project, "src/config.js",
                   f"const API_KEY = '{self.REAL_KEY}'\n")
            checks = _checks(project)
            self.assertEqual(checks["MAT-CFG-03"].status, "fail")


if __name__ == "__main__":
    unittest.main()
