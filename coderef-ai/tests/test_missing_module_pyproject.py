# -*- coding: utf-8 -*-
"""missing_module 要认 pyproject.toml（含 optional / dependency-groups）。

实测问题：flask 的依赖全写在 pyproject.toml（主依赖 + optional + 依赖组），
只查 requirements.txt 的检测器把 Werkzeug/itsdangerous/blinker 等真实依赖
报成「缺失模块」。

正例 = pyproject 主依赖 / optional / dependency-groups 里的包不再报缺失；
反例 = 真正没声明的 import 仍必须报缺失。
"""

import os
import shutil
import tempfile
import unittest

from core.resource_gap_detector import ResourceGapDetector


class PyprojectMissingModuleTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="rg_pyproject_")
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)

    def _write(self, rel, content=""):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path) or self.root, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)

    def _missing(self):
        detector = ResourceGapDetector()
        detector.detect(self.root)
        return [g.item for g in detector._gaps if g.category == "missing_module"]

    def test_pyproject_dependencies_are_not_missing(self):
        """正例：主依赖 / optional / dependency-groups 全部视为已声明。"""
        self._write("pyproject.toml", """\
[project]
name = "demo"
dependencies = ["prod_dep_pkg>=1.0"]

[project.optional-dependencies]
async = ["optional_dep_pkg"]

[dependency-groups]
tests = ["group_dep_pkg"]
docs = ["docs_dep_pkg"]
""")
        self._write("app.py", """\
import prod_dep_pkg
import optional_dep_pkg
import group_dep_pkg
import docs_dep_pkg
""")
        missing = self._missing()
        self.assertEqual(missing, [], f"已声明的依赖不应报缺失：{missing}")

    def test_undeclared_import_still_reported(self):
        """反例：没写进任何依赖清单的 import 仍要报 missing_module。"""
        self._write("pyproject.toml", """\
[project]
name = "demo"
dependencies = ["prod_dep_pkg>=1.0"]
""")
        self._write("app.py", "import prod_dep_pkg\nimport definitely_missing_pkg\n")
        missing = self._missing()
        self.assertIn("definitely_missing_pkg", missing)
        self.assertNotIn("prod_dep_pkg", missing)

    def _severity_map(self):
        detector = ResourceGapDetector()
        detector.detect(self.root)
        return {g.item: g.severity for g in detector._gaps
                if g.category == "missing_module"}

    def test_non_runtime_missing_modules_downgraded_to_low(self):
        """flask 实测三类：TYPE_CHECKING 下的 typeshed、docs 依赖、测试现场生成模块。

        分类本来是对的，级别不应继续算 high；其余真实缺失必须保持原级别。
        """
        self._write("src/app.py", """\
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from _typeshed.wsgi import WSGIEnvironment

import actually_missing_runtime
""")
        self._write("docs/conf.py", "from docutils.nodes import reference\n")
        self._write("tests/test_app.py", """\
def test_dynamic_module(tmp_path):
    (tmp_path / "made_up_app.py").write_text("x = 1")
    from made_up_app import x
    assert x == 1
""")
        severity = self._severity_map()
        self.assertEqual(severity.get("_typeshed.wsgi"), "low", severity)
        self.assertEqual(severity.get("docutils.nodes"), "low", severity)
        self.assertEqual(severity.get("made_up_app"), "low", severity)
        self.assertEqual(severity.get("actually_missing_runtime"), "high",
                         "真实运行期缺失不能被一刀切降级")


if __name__ == "__main__":
    unittest.main()
