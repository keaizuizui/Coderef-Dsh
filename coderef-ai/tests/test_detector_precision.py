# -*- coding: utf-8 -*-
"""检测器判据精度回归（正例 = 不再误报，反例 = 真问题仍报）。

每个用例对应一条本轮修正的判据，成对断言：
  - 正例：过去被误报的形态，现在不再上报；
  - 反例：同一规则的真实危险形态，必须继续上报（防止为了降噪而漏报）。

覆盖修正：
  1. 规则表自指（多行 re.compile 元数据）
  2. 命令执行/动态执行的标识符边界
  3. 参数化 SQL（f-string 仅内插 ? 占位符/列名构造器）
  4. 通用 write_text 不再等同 .env 明文落盘
  5. "根 + 固定后缀"路径拼接不算穿越；相对 import 不算穿越
  6. 模板字面量插值不算硬编码凭据
  7. 测试夹具不按生产凭据/危险调用上报
  8. dead_code：测试函数/公开 API/被引用私有函数不报，零引用私有函数报
  9. TODO 标记大小写敏感
 10. 静态 HTML 模板生成器识别（innerHTML 降级依据）
 11. 子项目 requirements 参与"已声明依赖"判定
"""

import os
import tempfile
import unittest
from types import SimpleNamespace

from core.asa_scan import _scan_file, _scan_path_traversal_ast
from core.blind_spot_detector import BlindSpotDetector
from core.code_models import CodeFile, CodeFunction
from core.code_simplifier import CodeSimplifier
from core.governance_checks import _check_security, _is_static_html_generator
from core.integrity_checker import IntegrityChecker


def _gov(path, content):
    cf = CodeFile(file_path=path, language="python", raw_content=content)
    return _check_security(cf)


class TestSelfReference(unittest.TestCase):
    """1. 检测器规则表（含元数据行）不能被自身规则命中。"""

    def test_rule_table_not_reported(self):
        code = (
            "import re\n"
            "LLM_EXEC_PATTERNS = [\n"
            "    (re.compile(r'\\bShellTool\\b', re.IGNORECASE),\n"
            "     \"AGENT-SEC-LMEXEC\", \"命令执行（LangChain ShellTool）\", \"blocker\",\n"
            "     \"检测到 LangChain ShellTool 把 LLM 输入交给 Shell\"),\n"
            "]\n"
        )
        risks = _scan_file("/tmp/proj/rules.py", code, ".py")
        self.assertEqual([r for r in risks if r.risk_id == "AGENT-SEC-LMEXEC"], [])

    def test_real_shelltool_still_reported(self):
        code = "from langchain.agents import ShellTool\nllm_tool = ShellTool(verbose=True)\n"
        risks = _scan_file("/tmp/proj/agent.py", code, ".py")
        self.assertTrue([r for r in risks if r.risk_id == "AGENT-SEC-LMEXEC"])


class TestCommandBoundary(unittest.TestCase):
    """2. 标识符里的 eval/exec 不是动态执行调用。"""

    def test_identifier_names_not_reported(self):
        code = (
            "def _detect_eval_exec(rel_path):\n"
            "    return rel_path\n"
            "def runEval(scene):\n"
            "    return scene\n"
        )
        risks = _scan_file("/tmp/proj/helpers.py", code, ".py")
        self.assertEqual([r for r in risks if r.risk_id == "AGENT-SEC-07"], [])

    def test_real_exec_still_reported(self):
        code = "def run(code, ns):\n    exec(code, ns)\n"
        risks = _scan_file("/tmp/proj/runner.py", code, ".py")
        self.assertTrue([r for r in risks if r.risk_id == "AGENT-SEC-07"])


class TestParameterizedSQL(unittest.TestCase):
    """3. f-string 只内插 ? 占位符/列名构造器 = 参数化查询。"""

    def test_placeholder_builder_not_reported(self):
        code = (
            "def delete(conn, ids):\n"
            "    for start in range(0, len(ids), 400):\n"
            "        chunk = ids[start:start + 400]\n"
            "        marks = \",\".join(\"?\" * len(chunk))\n"
            "        conn.execute(f\"DELETE FROM nodes WHERE id IN ({marks})\", chunk)\n"
        )
        self.assertEqual(_gov("/tmp/proj/db.py", code), [])

    def test_column_builder_not_reported(self):
        code = (
            "def set_meta(conn, ups, issue_id):\n"
            "    cols = \", \".join(f\"{k}=?\" for k in ups)\n"
            "    vals = list(ups.values()) + [issue_id]\n"
            "    conn.execute(f\"UPDATE gov_issue SET {cols} WHERE id=?\", vals)\n"
        )
        self.assertEqual(_gov("/tmp/proj/store.py", code), [])

    def test_plain_fstring_still_reported(self):
        code = (
            "def find(conn, node_id):\n"
            "    conn.execute(f\"DELETE FROM nodes WHERE id = {node_id}\")\n"
        )
        found = [v for v in _gov("/tmp/proj/db2.py", code) if v.rule_id == "IRON-SEC-02"]
        self.assertTrue(found)


class TestGenericWriteHelper(unittest.TestCase):
    """4. 通用 write_text 不是 .env 明文落盘。"""

    def test_generic_write_text_not_reported(self):
        code = (
            "def _write_text(path, text):\n"
            "    return path.write_text(text, encoding=\"utf-8\")\n"
            "err = _write_text(doc_path, md)\n"
        )
        risks = _scan_file("/tmp/proj/dream.py", code, ".py")
        self.assertEqual(
            [r for r in risks if r.risk_id == "AGENT-SEC-SECRET"], [])

    def test_env_write_still_reported(self):
        code = "def save(path, value):\n    with open(\".env\", \"w\") as f:\n        f.write(value)\n"
        risks = _scan_file("/tmp/proj/env_writer.py", code, ".py")
        self.assertTrue([r for r in risks if r.risk_id == "AGENT-SEC-SECRET"])


class TestFixedSuffixPath(unittest.TestCase):
    """5. 根目录 + 固定后缀不是路径穿越。"""

    def test_root_plus_fixed_suffix_not_reported(self):
        code = (
            "import os\n"
            "def load(project_path):\n"
            "    return os.path.join(project_path, \".coderef\", \"target_arch.json\")\n"
        )
        risks = _scan_path_traversal_ast("/tmp/proj/arch.py", code)
        self.assertEqual(risks, [])

    def test_dynamic_segment_still_reported(self):
        code = (
            "import os\n"
            "def load(base, name):\n"
            "    return os.path.join(base, name)\n"
        )
        risks = _scan_path_traversal_ast("/tmp/proj/arch2.py", code)
        self.assertTrue(risks)

    def test_relative_import_not_traversal(self):
        code = "import { api } from '../harness-api.js'\n"
        self.assertEqual(_gov("/tmp/proj/cards.js", code), [])

    def test_dynamic_dotdot_open_still_reported(self):
        code = "def read(name):\n    return open(\"../\" + name).read()\n"
        found = [v for v in _gov("/tmp/proj/fs.py", code) if v.rule_id == "IRON-SEC-08"]
        self.assertTrue(found)


class TestCredentialInterpolation(unittest.TestCase):
    """6. 模板字面量插值不是硬编码凭据。"""

    def test_turn_key_not_reported(self):
        code = (
            "function turn(payload, digestHash, digest) {\n"
            "  const turnKey = `${payload.turn}:${digestHash(digest)}`\n"
            "  return turnKey\n"
            "}\n"
        )
        self.assertEqual(_gov("/tmp/proj/context.js", code), [])

    def test_literal_key_still_reported(self):
        code = 'const apiKey = "sk-1234567890abcdef"\n'
        found = [v for v in _gov("/tmp/proj/key.js", code) if v.rule_id == "IRON-SEC-01"]
        self.assertTrue(found)


class TestTestScope(unittest.TestCase):
    """7. 测试夹具里的样本不按生产凭据/危险调用上报。"""

    def test_fixture_scope_skipped(self):
        code = 'API_KEY = "sk-test-1234567890abcdef"\nresult = eval(code)\n'
        self.assertEqual(_gov("/tmp/proj/tests/fixtures/sample.py", code), [])

    def test_production_scope_still_reported(self):
        code = 'API_KEY = "sk-test-1234567890abcdef"\n'
        found = [v for v in _gov("/tmp/proj/core/config.py", code)
                 if v.rule_id == "IRON-SEC-01"]
        self.assertTrue(found)


class TestDeadCode(unittest.TestCase):
    """8. dead_code 的测试/公开 API/引用判定。"""

    def _analysis(self, files):
        return SimpleNamespace(files=files)

    def test_test_and_public_and_referenced_skipped(self):
        test_file = CodeFile(
            file_path="/tmp/proj/tests/test_x.py", language="python",
            raw_content="def test_a():\n    a = 1\n    b = 2\n    return a + b\n")
        test_file.functions = [CodeFunction("test_a", 1, 4)]
        pub_file = CodeFile(
            file_path="/tmp/proj/api.py", language="python",
            raw_content="def public_api():\n    a = 1\n    b = 2\n    return a\n")
        pub_file.functions = [CodeFunction("public_api", 1, 4)]
        used_file = CodeFile(
            file_path="/tmp/proj/use.py", language="python",
            raw_content="def _helper():\n    a = 1\n    b = 2\n    return a\n"
                        "def caller():\n    return _helper()\n")
        used_file.functions = [CodeFunction("_helper", 1, 4),
                               CodeFunction("caller", 5, 6)]
        items = CodeSimplifier()._detect_dead_functions(
            self._analysis([test_file, pub_file, used_file]))
        self.assertEqual(items, [])

    def test_unreferenced_private_reported(self):
        dead_file = CodeFile(
            file_path="/tmp/proj/private.py", language="python",
            raw_content="def _never_used():\n    a = 1\n    b = 2\n    c = 3\n    return a\n")
        dead_file.functions = [CodeFunction("_never_used", 1, 5)]
        items = CodeSimplifier()._detect_dead_functions(self._analysis([dead_file]))
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0].title.startswith("[DEAD-FUNC]"))
        self.assertEqual(items[0].severity, "low")


class TestTodoCaseSensitive(unittest.TestCase):
    """9. 小写叙述性 bug 不是未完成标记。"""

    def _run(self, content):
        with tempfile.TemporaryDirectory() as d:
            fp = os.path.join(d, "sample.py")
            with open(fp, "w", encoding="utf-8") as f:
                f.write(content)
            ic = IntegrityChecker()
            ic._all_py_files = [fp]
            return ic._check_todo_fixme(d)

    def test_lowercase_bug_not_reported(self):
        self.assertEqual(self._run("# 保留 bug 注释语义供追溯。\n"), [])

    def test_uppercase_todo_still_reported(self):
        issues = self._run("# TODO: 接入真实数据源\n")
        self.assertTrue(issues)


class TestStaticHtmlGenerator(unittest.TestCase):
    """10. 静态 HTML 模板生成器识别（XSS 降级依据）。"""

    def test_underscore_template_detected(self):
        self.assertTrue(_is_static_html_generator('_HTML_TEMPLATE = r"""<!DOCTYPE html>'))

    def test_plain_server_not_detected(self):
        self.assertFalse(_is_static_html_generator("def handler(req):\n    return req.body\n"))


class TestDeclaredDependencies(unittest.TestCase):
    """11. 子项目 requirements 参与已声明依赖判定。"""

    def test_subproject_requirements(self):
        with tempfile.TemporaryDirectory() as d:
            sub = os.path.join(d, "kernel")
            os.makedirs(sub)
            with open(os.path.join(sub, "requirements.txt"), "w", encoding="utf-8") as f:
                f.write("numpy>=1.26\nloguru>=0.7\n")
            declared = BlindSpotDetector._declared_dependencies(d)
            self.assertIn("numpy", declared)
            self.assertIn("loguru", declared)


if __name__ == "__main__":
    unittest.main()
