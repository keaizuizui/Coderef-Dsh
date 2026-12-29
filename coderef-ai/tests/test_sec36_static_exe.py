# -*- coding: utf-8 -*-
"""AGENT-SEC-36 识别 process.execPath 等静态可执行文件 + 参数数组调用（issue #10 回归）。"""
import os
import sys
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.asa_scan import _scan_file


def _sec36(code):
    return [r for r in _scan_file("sample.mjs", code, ".mjs") if r.risk_id == "AGENT-SEC-36"]


class Sec36StaticExeTest(unittest.TestCase):
    def test_static_exec_path_with_arg_array_not_flagged(self):
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "const r = spawnSync(process.execPath, ['--check', path.join(stageDir, script)], { encoding: 'utf8' })\n"
        )
        self.assertEqual(_sec36(code), [])

    def test_const_alias_of_exec_path_not_flagged(self):
        code = (
            "const exe = process.execPath\n"
            "spawnSync(exe, ['--check', 'a.js'], { encoding: 'utf8' })\n"
        )
        self.assertEqual(_sec36(code), [])

    def test_env_executable_smoke_script_not_flagged(self):
        code = (
            "const electron = process.env.DSH_NODE_EXECUTABLE\n"
            "const script = 'console.log(1)'\n"
            "const result = spawnSync(electron, ['-e', script], {\n"
            "  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },\n"
            "  encoding: 'utf8', timeout: 20000,\n"
            "})\n"
        )
        self.assertEqual(_sec36(code), [])

    def test_dynamic_command_still_blocker(self):
        cases = [
            "execSync(`rm -rf ${name}`)\n",
            "execSync('rm -rf ' + name)\n",
            "execSync(dynamicCmd)\n",
            "spawnSync('node', ['-e', x], { shell: true })\n",
        ]
        for snippet in cases:
            with self.subTest(snippet=snippet.strip()):
                risks = _sec36(snippet)
                self.assertTrue(risks, snippet)
                self.assertEqual(risks[0].severity, "blocker")


if __name__ == "__main__":
    unittest.main()
