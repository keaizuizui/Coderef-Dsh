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


if __name__ == "__main__":
    unittest.main()
