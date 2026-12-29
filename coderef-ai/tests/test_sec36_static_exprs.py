# -*- coding: utf-8 -*-
"""AGENT-SEC-36 静态可执行文件表达式扩展识别（issue #17 回归）。

覆盖 issue 中 5 类真实误报模式：条件表达式、静态命令表 for-of 解构别名、
helper 参数（调用点实参/默认值）、process.env 默认值包装、对象解构默认值；
同时保留动态命令拼接 / shell: true / 未知命令的 blocker 结论。
"""
import os
import sys
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.asa_scan import _scan_file


def _sec36(code):
    return [r for r in _scan_file("sample.mjs", code, ".mjs") if r.risk_id == "AGENT-SEC-36"]


class Sec36StaticExprsTest(unittest.TestCase):
    def test_ternary_both_branches_static_not_flagged(self):
        # 模式 1：const ps = process.platform === 'win32' ? '...' : 'pwsh'
        code = (
            "import { spawn } from 'node:child_process'\n"
            "const ps = process.platform === 'win32' ? 'win-shell.exe' : 'sh'\n"
            "spawn(ps, ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' })\n"
        )
        self.assertEqual(_sec36(code), [])

    def test_helper_param_call_sites_and_ternary_candidates_not_flagged(self):
        # 模式 2：helper 参数（同文件调用点实参均静态）+ 条件表达式生成的候选数组
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "function runInstallerWith(shell, args) {\n"
            "  return spawnSync(shell, args, { encoding: 'utf8' })\n"
            "}\n"
            "const ps = process.platform === 'win32' ? 'win-shell.exe' : 'sh'\n"
            "runInstallerWith(ps, ['-NoProfile', '-Command', 'exit 0'])\n"
            "runInstallerWith('sh', ['-NoProfile', '-Command', 'exit 0'])\n"
            "const candidates = process.platform === 'win32' ? ['win-shell.exe'] : ['sh']\n"
            "for (const candidate of candidates) {\n"
            "  spawnSync(candidate, ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' })\n"
            "}\n"
        )
        self.assertEqual(_sec36(code), [])

    def test_for_of_static_command_table_destructure_not_flagged(self):
        # 模式 3：commands 静态数组表 + for (const [command, args] of commands)
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "const node = process.execPath\n"
            "const commands = [\n"
            "  [node, ['--check', 'a.js']],\n"
            "  ['npm', ['--version']],\n"
            "]\n"
            "for (const [command, args] of commands) {\n"
            "  const r = spawnSync(command, args, { encoding: 'utf8' })\n"
            "}\n"
        )
        self.assertEqual(_sec36(code), [])

    def test_helper_param_with_env_default_wrapper_not_flagged(self):
        # 模式 4：run(command, args) 的调用点实参为 process.env.PYTHON || 'python'
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "function run(command, args, opts = {}) {\n"
            "  return spawnSync(command, args, { encoding: 'utf8', ...opts })\n"
            "}\n"
            "const python = process.env.PYTHON || 'python'\n"
            "run(python, ['-m', 'pytest'])\n"
            "run(process.execPath, ['--version'])\n"
            "run(process.env.NODE_BIN || process.env.ALT_NODE || 'node', ['-v'])\n"
        )
        self.assertEqual(_sec36(code), [])

    def test_destructured_option_default_not_flagged(self):
        # 模式 5：{ ghBin = 'gh' } = {} 参数默认值 / 选项解构默认值
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "function api(endpoint, { ghBin = 'gh' } = {}) {\n"
            "  return spawnSync(ghBin, ['api', '-H', 'Accept: application/json', endpoint],\n"
            "    { encoding: 'utf8' })\n"
            "}\n"
            "const { ghBin = 'gh' } = {}\n"
            "spawnSync(ghBin, ['api', 'repos/x'], { encoding: 'utf8' })\n"
            "api('/repos/x/releases/latest')\n"
            "api('/repos/y', {})\n"
        )
        self.assertEqual(_sec36(code), [])

    def test_multiline_ternary_and_arrow_helper_not_flagged(self):
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "const ps = process.platform === 'win32'\n"
            "  ? 'win-shell.exe'\n"
            "  : 'sh'\n"
            "spawnSync(ps, ['-NoProfile', '-Command', 'exit 0'])\n"
            "const run = (command, args) => spawnSync(command, args, { encoding: 'utf8' })\n"
            "run('git', ['status'])\n"
        )
        self.assertEqual(_sec36(code), [])


class Sec36StillBlockerTest(unittest.TestCase):
    def _assert_blocker(self, code):
        risks = _sec36(code)
        self.assertTrue(risks, code)
        self.assertEqual(risks[0].severity, "blocker")

    def test_dynamic_command_still_blocker(self):
        cases = [
            "execSync(`rm -rf ${name}`)\n",
            "spawnSync('node', ['-e', x], { shell: true })\n",
            "spawnSync(userInput, ['--version'])\n",
            # 条件表达式含未知分支
            "const ps = process.platform === 'win32' ? getShell() : 'pwsh'\n"
            "spawnSync(ps, ['--version'])\n",
            # || 默认值链含未知候选
            "const py = process.env.PYTHON || userInput\n"
            "spawnSync(py, ['--version'])\n",
            # 声明后被重新赋值为动态值
            "let cmd = 'node'\ncmd = process.argv[2]\nspawnSync(cmd, ['--version'])\n",
            # helper 参数存在动态调用点（任一调用点未知即不算静态）
            "function run(command, args) { return spawnSync(command, args) }\n"
            "run(getCommand(), ['--version'])\n",
            # 静态命令表里混入动态命令
            "const node = process.execPath\n"
            "const commands = [[node, ['--version']], [getCmd(), ['x']]]\n"
            "for (const [command, args] of commands) { spawnSync(command, args) }\n",
            # 对象解构默认值被调用点动态覆盖
            "function api(ep, { ghBin = 'gh' } = {}) { return spawnSync(ghBin, ['api', ep]) }\n"
            "api('/x', { ghBin: userInput })\n",
            # helper 调用点实参为未知成员表达式
            "function run(command, args) { return spawnSync(command, args) }\n"
            "run(opts.node, ['--version'])\n",
            # for-of 迭代源为未知调用（Object.keys 等）
            "for (const command of listCommands()) { spawnSync(command, ['--version']) }\n",
        ]
        for snippet in cases:
            with self.subTest(snippet=snippet.strip()[:40]):
                self._assert_blocker(snippet)


if __name__ == "__main__":
    unittest.main()
