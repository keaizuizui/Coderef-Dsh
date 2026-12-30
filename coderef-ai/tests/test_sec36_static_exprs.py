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


class Sec36StaticBypassBlockedTest(unittest.TestCase):
    """CodeRabbit major（#17 静态可执行判定过宽）7 类漏报面回归：均应维持 blocker。"""

    def _assert_blocker(self, code):
        risks = _sec36(code)
        self.assertTrue(risks, "应判为动态并报 blocker：" + code)
        self.assertEqual(risks[0].severity, "blocker")

    def _assert_not_flagged(self, code):
        self.assertEqual(_sec36(code), [], "静态形态不应误报：" + code)

    def test_iterator_variable_reassigned_after_declaration(self):
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "let commands = ['node']\n"
            "commands = getCommands()\n"
            "for (const c of commands) { spawnSync(c, ['--version']) }\n"
        )
        self._assert_blocker(code)

    def test_array_destructure_elision_keeps_index(self):
        # `[, command]` 中 command 绑定到 index 1（userInput），不能错绑到 index 0='node'
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "for (const [, command] of [['node', userInput]]) {\n"
            "  spawnSync(command, ['--version'])\n"
            "}\n"
        )
        self._assert_blocker(code)
        ok = (
            "import { spawnSync } from 'node:child_process'\n"
            "for (const [, command] of [['node', 'git']]) {\n"
            "  spawnSync(command, ['--version'])\n"
            "}\n"
        )
        self._assert_not_flagged(ok)

    def test_object_literal_property_last_assignment_wins(self):
        # JS 同名属性后写覆盖前写：最终值 userInput 是动态
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "const commands = [{ exe: 'node', exe: userInput }]\n"
            "for (const { exe } of commands) {\n"
            "  spawnSync(exe, ['--version'])\n"
            "}\n"
        )
        self._assert_blocker(code)
        # 反向（后写为静态值 'node'）最终值静态，不误报
        ok = (
            "import { spawnSync } from 'node:child_process'\n"
            "const commands = [{ exe: getCmd(), exe: 'node' }]\n"
            "for (const { exe } of commands) {\n"
            "  spawnSync(exe, ['--version'])\n"
            "}\n"
        )
        self._assert_not_flagged(ok)

    def test_object_spread_in_iterable_element_blocks(self):
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "const commands = [{ exe: 'node', ...options }]\n"
            "for (const { exe } of commands) {\n"
            "  spawnSync(exe, ['--version'])\n"
            "}\n"
        )
        self._assert_blocker(code)

    def test_param_default_and_loop_binding_reassigned(self):
        param = (
            "import { spawnSync } from 'node:child_process'\n"
            "function run(command = 'node') {\n"
            "  command = userInput\n"
            "  return spawnSync(command, ['--version'])\n"
            "}\n"
            "run()\n"
        )
        self._assert_blocker(param)
        loop = (
            "import { spawnSync } from 'node:child_process'\n"
            "const commands = ['node']\n"
            "for (let c of commands) {\n"
            "  c = getCmd()\n"
            "  spawnSync(c, ['--version'])\n"
            "}\n"
        )
        self._assert_blocker(loop)

    def test_helper_call_arg_object_spread_blocks(self):
        code = (
            "import { spawnSync } from 'node:child_process'\n"
            "function run({ exe = 'node' } = {}) {\n"
            "  return spawnSync(exe, ['--version'])\n"
            "}\n"
            "run({ exe: 'node', ...options })\n"
        )
        self._assert_blocker(code)

    def test_helper_alias_or_escape_blocks(self):
        alias = (
            "import { spawnSync } from 'node:child_process'\n"
            "function run(command = 'node') {\n"
            "  return spawnSync(command, ['--version'])\n"
            "}\n"
            "const invoke = run\n"
            "invoke(userInput)\n"
        )
        self._assert_blocker(alias)
        callback = (
            "import { spawnSync } from 'node:child_process'\n"
            "function run(command = 'node') {\n"
            "  return spawnSync(command, ['--version'])\n"
            "}\n"
            "items.forEach(run)\n"
        )
        self._assert_blocker(callback)
        exported = (
            "import { spawnSync } from 'node:child_process'\n"
            "export function run(command = 'node') {\n"
            "  return spawnSync(command, ['--version'])\n"
            "}\n"
        )
        self._assert_blocker(exported)
        # 对照：无逃逸且无调用点时，静态默认值仍按静态处理（不误报）
        only_default = (
            "import { spawnSync } from 'node:child_process'\n"
            "function run(command = 'node') {\n"
            "  return spawnSync(command, ['--version'])\n"
            "}\n"
        )
        self._assert_not_flagged(only_default)

    def test_destructure_default_unknown_source_blocks(self):
        unknown = (
            "import { spawnSync } from 'node:child_process'\n"
            "function f() {\n"
            "  const { command = 'node' } = loadOptions()\n"
            "  spawnSync(command, ['--version'])\n"
            "}\n"
        )
        self._assert_blocker(unknown)
        # 对照：来源为 {} / 明确字面量时仍按静态默认值处理
        empty = (
            "import { spawnSync } from 'node:child_process'\n"
            "const { command = 'node' } = {}\n"
            "spawnSync(command, ['--version'])\n"
        )
        self._assert_not_flagged(empty)
        literal = (
            "import { spawnSync } from 'node:child_process'\n"
            "const { command = 'node' } = { command: 'git' }\n"
            "spawnSync(command, ['--version'])\n"
        )
        self._assert_not_flagged(literal)


if __name__ == "__main__":
    unittest.main()
