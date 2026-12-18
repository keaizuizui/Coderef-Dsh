# -*- coding: utf-8 -*-
"""路径穿越污点判定（PATH-TAINT）回归：正例、反例与正则精炼入口。"""

import os
import re
import tempfile
import unittest

from core.asa_scan import _refine_secpt, _scan_file, _scan_path_traversal_ast
from core.path_taint import analyze_javascript, analyze_python


def _pt(risks):
    return [r for r in risks if r.risk_id == "AGENT-SEC-PT"]


def _verdicts(code, name="sample.py"):
    return analyze_python(code, name).line_verdicts


class TestPythonSourceToSink(unittest.TestCase):
    """正例：不可信源经传播到达 IO 汇，且无白名单校验，必须保持 high。"""

    def test_request_args_join_open_high(self):
        code = (
            "from flask import request\n"
            "import os\n"
            "def download(root):\n"
            "    return open(os.path.join(root, request.args[\"f\"]))\n"
        )
        findings = analyze_python(code, "a.py").findings
        self.assertEqual([f.severity for f in findings], ["high"])

    def test_fstring_concat_high(self):
        code = (
            "from flask import request\n"
            "def download(root):\n"
            "    return open(f\"{root}/{request.args['f']}\")\n"
        )
        self.assertEqual([f.severity for f in analyze_python(code).findings], ["high"])

    def test_argv_env_upload_file_content_high(self):
        cases = [
            "import os, sys\ndef f(root):\n    return open(os.path.join(root, sys.argv[1]))\n",
            "import os\ndef f(root):\n    return open(os.path.join(root, os.environ['F']))\n",
            "from flask import request\nimport os\ndef f(root):\n"
            "    return open(os.path.join(root, request.files['u'].filename))\n",
            "import os\nCONFIG_PATH = 'config.json'\n"
            "def f(root):\n    name = open(CONFIG_PATH).read()\n"
            "    return open(os.path.join(root, name))\n",
        ]
        for code in cases:
            with self.subTest(code=code):
                findings = analyze_python(code).findings
                self.assertIn("high", [f.severity for f in findings])

    def test_one_and_two_hop_call_high(self):
        one = (
            "from flask import request\n"
            "import os\n"
            "def load(root, name):\n"
            "    return open(os.path.join(root, name))\n"
            "def handler(root):\n"
            "    return load(root, request.args['f'])\n"
        )
        two = (
            "from flask import request\n"
            "import os\n"
            "def inner(root, leaf):\n"
            "    return open(os.path.join(root, leaf))\n"
            "def outer(root, mid):\n"
            "    return inner(root, mid)\n"
            "def handler(root):\n"
            "    return outer(root, request.args['f'])\n"
        )
        for code in (one, two):
            with self.subTest(code=code):
                self.assertEqual(
                    [f.severity for f in analyze_python(code).findings], ["high"])

    def test_route_path_param_high(self):
        code = (
            "import os\n"
            "from flask import Flask, send_file\n"
            "app = Flask(__name__)\n"
            "@app.route('/files/<path:name>')\n"
            "def download(name):\n"
            "    return send_file(os.path.join(app.root_path, name))\n"
        )
        self.assertEqual([f.severity for f in analyze_python(code).findings], ["high"])


class TestPythonDowngradeAndDrop(unittest.TestCase):
    """反例：静态不报，有校验/来源未证降 low 并写明理由。"""

    def test_static_join_not_reported(self):
        code = (
            "import os\n"
            "def load(project_path):\n"
            "    return os.path.join(project_path, '.coderef', 'target_arch.json')\n"
        )
        self.assertEqual(analyze_python(code).findings, [])

    def test_basename_downgrades(self):
        code = (
            "from flask import request\n"
            "import os\n"
            "def f(root):\n"
            "    return open(os.path.join(root, os.path.basename(request.args['f'])))\n"
        )
        findings = analyze_python(code).findings
        self.assertEqual([f.severity for f in findings], ["low"])
        self.assertIn("basename", findings[0].detail)

    def test_resolve_prefix_check_downgrades(self):
        code = (
            "from flask import request\n"
            "import os\n"
            "def f(root):\n"
            "    p = os.path.realpath(os.path.join(root, request.args['f']))\n"
            "    if not p.startswith(os.path.realpath(root)):\n"
            "        raise ValueError('out of root')\n"
            "    return open(p)\n"
        )
        findings = analyze_python(code).findings
        self.assertEqual([f.severity for f in findings], ["low"])
        self.assertIn("校验", findings[0].detail)

    def test_fixed_enum_downgrades(self):
        code = (
            "from flask import request\n"
            "import os\n"
            "ALLOWED = {'a.txt', 'b.txt'}\n"
            "def f(root):\n"
            "    name = request.args['f']\n"
            "    if name not in ALLOWED:\n"
            "        raise ValueError('bad')\n"
            "    return open(os.path.join(root, name))\n"
        )
        findings = analyze_python(code).findings
        self.assertEqual([f.severity for f in findings], ["low"])
        self.assertIn("校验", findings[0].detail)

    def test_unproven_param_low_with_reason(self):
        code = (
            "import os\n"
            "def load(base, name):\n"
            "    return os.path.join(base, name)\n"
        )
        findings = analyze_python(code).findings
        self.assertEqual([f.severity for f in findings], ["low"])
        self.assertIn("来源未证", findings[0].detail)


class TestJavaScriptTaint(unittest.TestCase):
    def test_request_query_send_file_high(self):
        code = (
            "const path = require('path')\n"
            "app.get('/f', (req, res) => {\n"
            "  res.sendFile(path.join(root, req.query.f))\n"
            "})\n"
        )
        self.assertEqual(
            [f.severity for f in analyze_javascript(code, "a.js").findings], ["high"])

    def test_static_join_not_reported(self):
        code = "const p = path.join(__dirname, 'dist', 'index.js')\n"
        self.assertEqual(analyze_javascript(code, "a.js").findings, [])

    def test_basename_downgrades(self):
        code = (
            "const f = (req, res) => {\n"
            "  fs.readFileSync(path.join(root, path.basename(req.query.f)))\n"
            "}\n"
        )
        findings = analyze_javascript(code, "a.js").findings
        self.assertEqual([f.severity for f in findings], ["low"])
        self.assertIn("校验", findings[0].detail)

    def test_write_data_from_read_file_is_not_path(self):
        code = (
            "const text = fs.readFileSync(path.join(__dirname, 'x.txt'), 'utf8')\n"
            "fs.writeFileSync(path.join(__dirname, 'x.txt'), text)\n"
        )
        self.assertEqual(analyze_javascript(code, "a.js").findings, [])

    def test_unproven_param_low(self):
        code = "function load(root, name) { return fs.readFileSync(path.join(root, name)) }\n"
        findings = analyze_javascript(code, "a.js").findings
        self.assertEqual([f.severity for f in findings], ["low"])


class TestCrossModuleTaint(unittest.TestCase):
    """跨模块 1–2 跳：源在调用方，汇在被引模块；净化后不升级。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = self._tmp.name
        os.makedirs(os.path.join(self.root, "pkg"), exist_ok=True)

    def tearDown(self):
        self._tmp.cleanup()

    def _write(self, rel, code):
        path = os.path.join(self.root, rel)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(code)
        return path

    def _analyze(self, rel):
        from core.path_taint_cross import PathTaintProject
        project = PathTaintProject(self.root)
        path = os.path.join(self.root, rel)
        with open(path, encoding="utf-8") as fh:
            content = fh.read()
        return project.result_for(content, path)

    def test_one_hop_param_high(self):
        self._write("pkg/io.py",
                    "import os\n"
                    "def load(root, name):\n"
                    "    return open(os.path.join(root, name)).read()\n")
        self._write("pkg/app.py",
                    "from flask import request\n"
                    "from .io import load\n"
                    "def handler(root):\n"
                    "    return load(root, request.args['f'])\n")
        findings = self._analyze("pkg/app.py").findings
        self.assertEqual([f.severity for f in findings], ["high"])
        self.assertIn("跨模块", findings[0].detail)

    def test_two_hop_param_medium(self):
        self._write("pkg/deep.py",
                    "import os\n"
                    "def write_out(root, name):\n"
                    "    return open(os.path.join(root, name), 'w')\n")
        self._write("pkg/mid.py",
                    "from .deep import write_out\n"
                    "def forward(root, leaf):\n"
                    "    return write_out(root, leaf)\n")
        self._write("pkg/app.py",
                    "from flask import request\n"
                    "from .mid import forward\n"
                    "def handler(root):\n"
                    "    return forward(root, request.args['f'])\n")
        findings = self._analyze("pkg/app.py").findings
        self.assertEqual([f.severity for f in findings], ["medium"])
        self.assertIn("2 跳", findings[0].detail)

    def test_returned_source_high(self):
        self._write("pkg/src.py",
                    "from flask import request\n"
                    "def get_name():\n"
                    "    return request.args['f']\n")
        self._write("pkg/app.py",
                    "import os\n"
                    "from .src import get_name\n"
                    "def handler(root):\n"
                    "    name = get_name()\n"
                    "    return open(os.path.join(root, name))\n")
        findings = self._analyze("pkg/app.py").findings
        self.assertEqual([f.severity for f in findings], ["high"])

    def test_sanitized_callee_not_upgraded(self):
        self._write("pkg/io.py",
                    "import os\n"
                    "def load(root, name):\n"
                    "    return open(os.path.join(root, os.path.basename(name)))\n")
        self._write("pkg/app.py",
                    "from flask import request\n"
                    "from .io import load\n"
                    "def handler(root):\n"
                    "    return load(root, request.args['f'])\n")
        self.assertEqual(self._analyze("pkg/app.py").findings, [])

    def test_unresolved_stays_low_with_cross_module_note(self):
        self._write("pkg/io.py",
                    "import os\n"
                    "def load(root, name):\n"
                    "    return open(os.path.join(root, name))\n")
        self._write("pkg/app.py",
                    "import os\n"
                    "from .io import load\n"
                    "def handler(root, name):\n"
                    "    load(root, name)\n"
                    "    return open(os.path.join(root, name))\n")
        findings = self._analyze("pkg/app.py").findings
        self.assertTrue(findings)
        self.assertTrue(all(f.severity == "low" for f in findings), findings)
        self.assertIn("跨模块未证", findings[0].detail)


class TestSanitizerRecognition(unittest.TestCase):
    """净化点识别：basename / realpath+前缀 / resolve+relative_to / 枚举。

    os.fsdecode 只做字节→str，不剥离 `..`，不属于净化点。
    """

    def _severity(self, code):
        return [f.severity for f in analyze_python(code).findings]

    def test_realpath_prefix_check_on_call_receiver(self):
        code = (
            "import os\n"
            "from flask import request\n"
            "def f(root):\n"
            "    p = os.path.join(root, request.args['f'])\n"
            "    if not os.path.realpath(p).startswith(os.path.realpath(root)):\n"
            "        raise ValueError('out of root')\n"
            "    return open(p)\n"
        )
        self.assertEqual(self._severity(code), ["low"])

    def test_resolve_then_relative_to(self):
        code = (
            "from pathlib import Path\n"
            "from flask import request\n"
            "def f(root):\n"
            "    p = (Path(root) / request.args['f']).resolve()\n"
            "    p.relative_to(Path(root).resolve())\n"
            "    return open(p)\n"
        )
        self.assertEqual(self._severity(code), ["low"])

    def test_is_relative_to_condition(self):
        code = (
            "from pathlib import Path\n"
            "from flask import request\n"
            "def f(root):\n"
            "    p = (Path(root) / request.args['f']).resolve()\n"
            "    if not p.is_relative_to(Path(root).resolve()):\n"
            "        raise ValueError('bad')\n"
            "    return open(p)\n"
        )
        self.assertEqual(self._severity(code), ["low"])

    def test_fsdecode_alone_not_sanitized(self):
        """单用 fsdecode 后接 open：只换编码不剥离 `..`，按未净化保持 high。"""
        code = (
            "import os\n"
            "from flask import request\n"
            "def f(root):\n"
            "    return open(os.path.join(root, os.fsdecode(request.args['f'])))\n"
        )
        self.assertEqual(self._severity(code), ["high"])

    def test_no_check_keeps_high(self):
        code = (
            "from pathlib import Path\n"
            "from flask import request\n"
            "def f(root):\n"
            "    p = (Path(root) / request.args['f']).resolve()\n"
            "    return open(p)\n"
        )
        self.assertEqual(self._severity(code), ["high"])


class TestArithmeticDivisionNotPath(unittest.TestCase):
    """`a / b` 是算术除法，不是路径拼接；此前把自审 low 从个位推到数百条。"""

    def test_numeric_division_not_reported(self):
        for code in (
            "def f(a, b):\n    return a / b\n",
            "def f(total, count):\n    ratio = len(total) / count\n    return ratio\n",
            "def f(a, b):\n    return round(a / b, 2)\n",
        ):
            with self.subTest(code=code):
                self.assertEqual(analyze_python(code).findings, [])

    def test_pathlib_div_still_reported(self):
        code = (
            "from pathlib import Path\n"
            "def f(root, name):\n"
            "    return open(Path(root) / name)\n"
        )
        self.assertEqual([f.severity for f in analyze_python(code).findings], ["low"])


class TestScannerIntegration(unittest.TestCase):
    def test_ast_scanner_keeps_high_for_request(self):
        code = (
            "from flask import request\n"
            "import os\n"
            "def f(root):\n"
            "    return open(os.path.join(root, request.args['f']))\n"
        )
        risks = _scan_path_traversal_ast("/tmp/proj/a.py", code)
        self.assertEqual([r.severity for r in risks], ["high"])

    def test_ast_scanner_drops_static(self):
        code = (
            "import os\n"
            "def load(project_path):\n"
            "    return os.path.join(project_path, '.coderef', 'target_arch.json')\n"
        )
        self.assertEqual(_scan_path_traversal_ast("/tmp/proj/b.py", code), [])

    def test_scan_file_refines_regex_hit(self):
        high = (
            "from flask import request\n"
            "import os\n"
            "def f(history_root):\n"
            "    return open(os.path.join(history_root, request.args['f']))\n"
        )
        low = (
            "import os\n"
            "def f(history_root, name):\n"
            "    return open(os.path.join(history_root, name))\n"
        )
        static = (
            "import os\n"
            "def f(history_root):\n"
            "    return os.path.join(history_root, '.coderef', 'x.json')\n"
        )
        self.assertEqual([r.severity for r in _pt(_scan_file("/tmp/a.py", high))], ["high"])
        self.assertEqual([r.severity for r in _pt(_scan_file("/tmp/b.py", low))], ["low"])
        self.assertEqual(_pt(_scan_file("/tmp/c.py", static)), [])

    def test_refine_entry_drops_static_line(self):
        line = "path = os.path.join(project_path, '.coderef', 'target_arch.json')"
        verdict = _refine_secpt([line], 0, line, 0, re.match(r"os\.path\.join", line),
                                "/tmp/proj/d.py")
        self.assertEqual(verdict[0], "drop")


if __name__ == "__main__":
    unittest.main()
