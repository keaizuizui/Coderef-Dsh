# -*- coding: utf-8 -*-
"""依赖映射与清单范围精度（missing_module / unused_dep）。

实测问题：
  - `cv2` / `fitz` / `PIL` 被判缺失，实际是 opencv-python / PyMuPDF / Pillow；
    而真正缺失的 pythoncom 被同批噪声淹没；
  - 只读仓库根 requirements.txt，子目录 / 子项目的清单不读，
    dotenv / uvicorn / openpyxl 被误报缺失；
  - monorepo 成员包互相掩盖：A 包的声明让 B 包的缺失消失，
    B 包的 import 让 A 包的未使用声明消失。

正例 = 已声明（含映射名、子目录 / 子项目清单）不报缺失；
反例 = 真缺失仍报、成员包的声明不越界掩盖。
"""

import os
import shutil
import tempfile
import unittest

from core.resource_gap_detector import ResourceGapDetector


class DepScopeTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="rg_scope_")
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)

    def _write(self, rel, content=""):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path) or self.root, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)

    def _gaps(self, category):
        detector = ResourceGapDetector()
        detector.detect(self.root)
        return [(g.item, os.path.relpath(g.file_path, self.root))
                for g in detector._gaps if g.category == category]

    def _missing(self):
        return [item for item, _ in self._gaps("missing_module")]

    # ─── 映射：requirements 分支也认 _PACKAGE_IMPORT_MAP ───────────

    def test_requirements_import_name_mapping(self):
        """正例：requirements 里声明 opencv-python / python-dotenv / PyMuPDF，
        代码 import cv2 / dotenv / fitz 不算缺失。"""
        self._write("requirements.txt",
                    "opencv-python==4.9.0\npython-dotenv>=1.0\nPyMuPDF>=1.24\n")
        self._write("app.py", """\
import cv2
import fitz
from dotenv import load_dotenv
""")
        missing = self._missing()
        self.assertEqual(missing, [], missing)

    def test_undeclared_import_still_missing(self):
        """反例：清单里没有的 import 仍报缺失。"""
        self._write("requirements.txt", "opencv-python==4.9.0\n")
        self._write("app.py", "import cv2\nimport pythoncom_xyz\n")
        missing = self._missing()
        self.assertIn("pythoncom_xyz", missing)
        self.assertNotIn("cv2", missing)

    # ─── 子目录 / 子项目清单 ───────────────────────────────────────

    def test_subdir_requirements_variants(self):
        """正例：子目录里的 requirements-dev.txt / requirements.txt 都参与判定。"""
        self._write("services/api/requirements-dev.txt", "uvicorn>=0.20\n")
        self._write("services/worker/requirements.txt", "openpyxl>=3.1\n")
        self._write("services/api/app.py", "import uvicorn\n")
        self._write("services/worker/task.py", "import openpyxl\n")
        missing = self._missing()
        self.assertEqual(missing, [], missing)

    def test_subproject_pyproject(self):
        """正例：子项目 pyproject.toml 声明的依赖不报缺失。"""
        self._write("packages/report/pyproject.toml", """\
[project]
name = "report"
dependencies = ["openpyxl>=3.1"]
""")
        self._write("packages/report/build.py", "import openpyxl\n")
        missing = self._missing()
        self.assertEqual(missing, [], missing)

    def test_subdir_import_still_missing_when_undeclared(self):
        """反例：子目录代码 import 未声明依赖仍报缺失。"""
        self._write("services/api/requirements.txt", "uvicorn>=0.20\n")
        self._write("services/api/app.py", "import uvicorn\nimport missing_in_member_xyz\n")
        missing = self._missing()
        self.assertIn("missing_in_member_xyz", missing)

    # ─── monorepo 成员包不互相掩盖 ─────────────────────────────────

    def test_member_manifest_does_not_mask_other_member(self):
        """反例：A 包声明 helper_lib，B 包 import 它仍算 B 的缺失。"""
        self._write("pkg_a/requirements.txt", "helper_lib_masked==1.0\n")
        self._write("pkg_a/a.py", "VALUE = 1\n")
        self._write("pkg_b/app.py", "import helper_lib_masked\n")
        gaps = self._gaps("missing_module")
        self.assertIn(("helper_lib_masked", os.path.join("pkg_b", "app.py")), gaps)

    def test_member_own_declaration_covers_own_import(self):
        """正例：A 包声明且自用 helper_lib，不报缺失。"""
        self._write("pkg_a/requirements.txt", "helper_lib_masked==1.0\n")
        self._write("pkg_a/a.py", "import helper_lib_masked\n")
        missing = self._missing()
        self.assertEqual(missing, [], missing)

    def test_root_manifest_covers_members(self):
        """正例：根清单对全仓生效，成员包 import 根声明依赖不算缺失。"""
        self._write("requirements.txt", "shared_lib_root==2.0\n")
        self._write("pkg_b/app.py", "import shared_lib_root\n")
        missing = self._missing()
        self.assertEqual(missing, [], missing)

    def test_unused_dep_not_masked_by_other_member(self):
        """反例：A 包声明 masked_pkg，只有 B 包 import → A 的声明仍算未使用。"""
        self._write("pkg_a/requirements.txt", "masked_pkg_xyz==1.0\n")
        self._write("pkg_a/a.py", "VALUE = 1\n")
        self._write("pkg_b/app.py", "import masked_pkg_xyz\n")
        unused = self._gaps("unused_dep")
        self.assertIn(("masked_pkg_xyz", os.path.join("pkg_a", "requirements.txt")), unused)

    def test_unused_dep_root_scope_covers_members(self):
        """正例：根清单声明的包被任一成员 import 即算已使用。"""
        self._write("requirements.txt", "shared_unused_root==2.0\n")
        self._write("pkg_b/app.py", "import shared_unused_root\n")
        unused = self._gaps("unused_dep")
        self.assertEqual(unused, [], unused)


if __name__ == "__main__":
    unittest.main()
