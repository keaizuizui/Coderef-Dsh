# -*- coding: utf-8 -*-
"""归档/证据目录扫描边界回归（issue #4 检测器组·第 4 条）。

问题：docs/验收证据、legacy、third_party 等归档目录默认纳入扫描，放大了架构
与 XSS 计数。要求：
  - 归档/证据目录默认不扫，且可配置（CODEREF_SCAN_IGNORE_DIRS）；
  - 真实代码目录不受影响；
  - 报告首屏明确声明扫描边界。
"""

import os
import shutil
import tempfile
import unittest
from unittest import mock

from core.code_analyzer import CodeAnalyzer, _scan_archive_ignore_dirs
from core.pr_whitelist import _build_scope_text


class ArchiveDirIgnoreTest(unittest.TestCase):
    def setUp(self):
        self.proj = tempfile.mkdtemp(prefix="precision_boundary_")
        self._write("src/app.py", "def run():\n    return 1\n")
        self._write("docs/evidence/sample.py", "def demo():\n    return 2\n")
        self._write("legacy/old.py", "def old():\n    return 3\n")
        self._write("archive/v1/old.py", "def old1():\n    return 4\n")
        self.addCleanup(shutil.rmtree, self.proj, True)

    def _write(self, rel, content):
        path = os.path.join(self.proj, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return path

    def test_default_ignore_dirs_include_archive(self):
        """正例：IGNORE_DIRS 明确包含 docs / legacy 等归档目录。"""
        for name in ("docs", "legacy", "archive"):
            self.assertIn(name, CodeAnalyzer.IGNORE_DIRS)

    def test_archive_files_not_scanned(self):
        """正例：docs/legacy/archive 下的代码文件默认不进入扫描结果。"""
        files = CodeAnalyzer().scan_directory(self.proj)
        rels = {os.path.relpath(f, self.proj).replace("\\", "/") for f in files}
        self.assertEqual(rels, {"src/app.py"})

    def test_real_code_dir_still_scanned(self):
        """反例：真实代码目录不能被归档规则误伤。"""
        files = CodeAnalyzer().scan_directory(self.proj)
        self.assertTrue(any(f.endswith("src/app.py") for f in files))

    def test_ignore_dirs_configurable_by_env(self):
        """可配置：CODEREF_SCAN_IGNORE_DIRS="" 时 docs/legacy 重新纳入扫描。"""
        self.assertEqual(_scan_archive_ignore_dirs(), {"docs", "legacy", "archive",
                                                       "archived", "evidence", "验收证据"})
        with mock.patch.dict(os.environ, {"CODEREF_SCAN_IGNORE_DIRS": ""}, clear=False):
            self.assertEqual(_scan_archive_ignore_dirs(), set())
            rels = {os.path.relpath(f, self.proj).replace("\\", "/")
                    for f in CodeAnalyzer().scan_directory(self.proj)}
        self.assertIn("docs/evidence/sample.py", rels)
        self.assertIn("legacy/old.py", rels)


class ScopeTextBoundaryTest(unittest.TestCase):
    def test_scope_text_declares_boundary(self):
        """报告首屏：审计范围说明必须声明归档目录扫描边界。"""
        proj = tempfile.mkdtemp(prefix="precision_scope_")
        self.addCleanup(shutil.rmtree, proj, True)
        with open(os.path.join(proj, "app.py"), "w", encoding="utf-8") as f:
            f.write("def run():\n    return 1\n")
        text = _build_scope_text(proj, 1)
        self.assertIn("扫描边界", text)
        self.assertIn("docs", text)
        self.assertIn("分析 1 个代码文件", text)

    def test_scope_text_still_counts_files(self):
        """反例：边界声明不能挤掉文件统计本身。"""
        text = _build_scope_text(tempfile.mkdtemp(prefix="precision_scope2_"), 0)
        self.assertIn("0 个代码文件", text)


if __name__ == "__main__":
    unittest.main()
