# -*- coding: utf-8 -*-
"""Node/DSH 插件不再按 Python AI 服务模板审计（issue #12 回归）。

覆盖：
- MAT-TEST-01 识别 node --test / node:test
- MAT-CI-03 识别 package.json scripts
- MAT-CI-02（Dockerfile）与 MAT-CFG-02（.env.example）在 Node 项目标 not_applicable（不计分）
- AGENT-RESILIENCE-* 对 Node 项目 / 无 LLM 信号的 Python 项目不再整组报缺
- 真实 Python LLM 服务仍报韧性缺口（不误伤）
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
from core.asa_scan import _check_resilience_gaps


def _write(root, rel, content):
    path = os.path.join(root, rel)
    os.makedirs(os.path.dirname(path) or root, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)


class NodeStackAuditTest(unittest.TestCase):
    def _node_fixture(self, root):
        _write(root, "package.json", json.dumps({
            "name": "fixture",
            "scripts": {"test": "node --test", "build": "node build.mjs"},
            "devDependencies": {},
        }))
        _write(root, "package-lock.json", "{}")
        _write(root, ".github/workflows/ci.yml", "name: ci\n")
        _write(root, "test/a.test.mjs", "import test from 'node:test'\n")
        _write(root, "scripts/helper.py", "print('helper')\n")
        _write(root, ".gitignore", "node_modules/\n")

    def test_node_builtin_test_and_scripts_recognized(self):
        with tempfile.TemporaryDirectory() as root:
            self._node_fixture(root)
            rep = ProjectMaturityChecker().check(root)
            checks = {c.check_id: c for c in rep.checks}
            self.assertEqual(checks["MAT-TEST-01"].status, "pass")
            self.assertEqual(checks["MAT-CI-03"].status, "pass")
            self.assertEqual(checks["MAT-CI-02"].status, "not_applicable")
            self.assertEqual(checks["MAT-CFG-02"].status, "not_applicable")

    def test_node_fixture_has_no_python_ai_resilience_gaps(self):
        with tempfile.TemporaryDirectory() as root:
            self._node_fixture(root)
            ids = {g.risk_id for g in _check_resilience_gaps(root)}
            for gap in ("AGENT-RESILIENCE-05", "AGENT-RESILIENCE-06",
                        "AGENT-RESILIENCE-08", "AGENT-RESILIENCE-10"):
                self.assertNotIn(gap, ids)

    def test_python_llm_service_still_reports_resilience_gaps(self):
        with tempfile.TemporaryDirectory() as root:
            _write(root, "requirements.txt", "openai\n")
            _write(root, "app.py", (
                "from openai import OpenAI\n"
                "client = OpenAI()\n"
                "def run():\n"
                "    return client.chat.completions.create(model='x', messages=[])\n"
            ))
            ids = {g.risk_id for g in _check_resilience_gaps(root)}
            self.assertIn("AGENT-RESILIENCE-05", ids)


if __name__ == "__main__":
    unittest.main()
