# -*- coding: utf-8 -*-
"""检测器语言分派回归（issue #4 检测器组·第 1 条）。

问题：eval/exec 正则不区分语言、也不区分「定义」与「调用」，导致
  - Go `func (c *Conn) Exec(` / Java/JS `Exec(` 被当成 Python `exec()`；
  - Python `def eval(self, js)` 方法定义被当成危险执行；
  - `json.loads(..., ensure_ascii=False)` 被当成不安全反序列化。

每条都成对断言：正例 = 过去误报的形态不再上报；反例 = 真危险形态继续上报。
"""

import unittest

from core.asa_scan import _scan_file
from core.code_models import CodeFile
from core.governance_checks import _check_security


def _gov(path, language, content):
    cf = CodeFile(file_path=path, language=language, raw_content=content)
    return [(v.rule_id, v.rule_name) for v in _check_security(cf)]


def _asa(content, ext=".py"):
    return [r.risk_id for r in _scan_file("/tmp/proj/sample" + ext, content, ext)]


class EvalExecLanguageDispatchTest(unittest.TestCase):
    """IRON-SEC-06 的 eval/exec 只对 Python 生效，且不认定义行。"""

    def test_go_exec_method_not_reported(self):
        """正例：Go 的同名方法 Exec( 不是 Python 动态执行。"""
        code = (
            "func (c *Conn) Exec(cmd string) error {\n"
            "\treturn c.run(cmd)\n"
            "}\n"
        )
        self.assertEqual(_gov("/tmp/proj/conn.go", "go", code), [])

    def test_go_exec_command_still_reported_by_cross_lang_rule(self):
        """反例：Go 真正的命令执行 exec.Command( 仍由跨语言规则上报。"""
        code = "out, err := exec.Command(\"sh\", \"-c\", userInput).Output()\n"
        rules = _gov("/tmp/proj/run.go", "go", code)
        self.assertIn("IRON-SEC-17", [r for r, _ in rules],
                      "跨语言命令执行规则不能被语言分派误伤")

    def test_js_exec_method_not_reported(self):
        """正例：JS 业务方法 Exec( 不再按 Python exec 上报。"""
        code = "function run(client) {\n  return client.Exec('select 1')\n}\n"
        self.assertEqual(_gov("/tmp/proj/client.js", "javascript", code), [])

    def test_python_method_definition_not_reported(self):
        """正例：`def eval(self, js)` 是方法定义，不是动态执行。"""
        code = (
            "class Interpreter:\n"
            "    def eval(self, js):\n"
            "        return js\n"
        )
        self.assertEqual(_gov("/tmp/proj/interp.py", "python", code), [])

    def test_python_real_eval_still_reported(self):
        """反例：Python 真实 eval 调用必须继续上报。"""
        code = "def run(expr):\n    return eval(expr)\n"
        rules = _gov("/tmp/proj/runner.py", "python", code)
        self.assertIn(("IRON-SEC-06", "危险函数调用(eval)"), rules)

    def test_python_real_exec_still_reported(self):
        """反例：Python 真实 exec 调用必须继续上报。"""
        code = "def run(code, ns):\n    exec(code, ns)\n"
        rules = _gov("/tmp/proj/runner.py", "python", code)
        self.assertIn(("IRON-SEC-06", "危险函数调用(exec)"), rules)


class JsonLoadsNotDeserializationTest(unittest.TestCase):
    """AGENT-SEC-23 只覆盖 pickle/yaml，不再把 json.loads 当不安全反序列化。"""

    def test_json_loads_ensure_ascii_not_reported(self):
        """正例：json.loads(..., ensure_ascii=False) 是合法 JSON 读取。"""
        code = "import json\ndata = json.loads(payload, ensure_ascii=False)\n"
        self.assertNotIn("AGENT-SEC-23", _asa(code))

    def test_yaml_load_still_reported(self):
        """反例：yaml.load 仍是不安全反序列化。"""
        code = "import yaml\ndata = yaml.load(stream)\n"
        self.assertIn("AGENT-SEC-23", _asa(code))

    def test_pickle_loads_still_reported(self):
        """反例：pickle.loads 仍是不安全反序列化。"""
        code = "import pickle\ndata = pickle.loads(raw)\n"
        self.assertIn("AGENT-SEC-23", _asa(code))


if __name__ == "__main__":
    unittest.main()
