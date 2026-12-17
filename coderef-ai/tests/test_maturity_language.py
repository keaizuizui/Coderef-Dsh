# -*- coding: utf-8 -*-
"""成熟度检测器的语言口径：JS 仓用 JS 证据，Python 仓仍用 Python 证据。

实测问题：拿 Python 口径扫 zod（vitest / tsconfig / prettier / process.env /
pnpm lock）得到 5 条 medium 误报（测试框架、测试文件、日志、环境变量、依赖声明）。

正例 = JS 证据能被识别；反例 = Python 仓没有 pytest 时仍判缺失（不假通过）。
"""

import json
import os
import shutil
import tempfile
import unittest

from core.project_maturity_checker import ProjectMaturityChecker


class MaturityLanguageTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="matu_lang_")
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)

    def write(self, rel, content=""):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path) or self.root, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return path

    def _checks(self):
        return {c.check_id: c for c in
                ProjectMaturityChecker().check(self.root).checks}

    def test_js_project_uses_js_evidence(self):
        """正例：JS 仓的 vitest / tsconfig / prettier / process.env 都能被识别。"""
        self.write("package.json", json.dumps({
            "name": "js-proj",
            "devDependencies": {
                "vitest": "^2.0.0", "typescript": "^5.0.0",
                "prettier": "^3.0.0", "husky": "^9.0.0",
            },
            "dependencies": {"dotenv": "^16.0.0"},
        }))
        self.write("src/a.test.ts", "import { test } from 'vitest'\n")
        self.write("src/log.ts", "console.log(process.env.NODE_ENV)\n")
        self.write("tsconfig.json", "{}")
        self.write("pnpm-lock.yaml", "lockfileVersion: 9\n")
        checks = self._checks()
        for cid in ("MAT-TEST-01", "MAT-TEST-02", "MAT-TEST-03",
                    "MAT-CFG-01", "MAT-DEP-01", "MAT-DEP-02",
                    "MAT-QLY-01", "MAT-QLY-02", "MAT-QLY-03"):
            self.assertEqual(checks[cid].status, "pass",
                             f"{cid} 应通过：{checks[cid].detail}")

    def test_js_logging_via_console_only(self):
        """正例：只用了 console 的 JS 仓也算有日志系统（Node 原生）。"""
        self.write("package.json", '{"name":"x","devDependencies":{"vitest":"^2.0.0"}}')
        self.write("src/a.ts", "export const f = () => console.error('boom')\n")
        self.assertEqual(self._checks()["MAT-MON-01"].status, "pass")

    def test_python_project_still_uses_python_evidence(self):
        """反例：Python 仓没有 pytest 时仍应判缺失，不能因修复而假通过。"""
        self.write("requirements.txt", "flask\n")
        self.write("app.py", "def run():\n    return 1\n")
        checks = self._checks()
        self.assertEqual(checks["MAT-TEST-01"].status, "fail")
        self.assertEqual(checks["MAT-TEST-02"].status, "fail")
        self.assertEqual(checks["MAT-DEP-01"].status, "pass")


if __name__ == "__main__":
    unittest.main()
