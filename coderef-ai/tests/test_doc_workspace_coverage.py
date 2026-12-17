# -*- coding: utf-8 -*-
"""文档覆盖率要认工作区文档目录（packages/docs），不能只认根 docs/。

实测问题：zod 这类 monorepo 的真实文档在 `packages/docs`，完整性检查仍报
「项目没有 docs/ 目录」（high），把已有文档判成缺失。

正例 = 有 packages/docs 时不报「没有 docs/」，且代码目录能被文档名匹配；
反例 = 真正没有文档目录时仍如实报告。
"""

import os
import shutil
import tempfile
import unittest

from core.integrity_checker import IntegrityChecker


class WorkspaceDocsCoverageTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="integ_docs_")
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)

    def _write(self, rel, content=""):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path) or self.root, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)

    def _doc_issues(self):
        checker = IntegrityChecker()
        checker.check(self.root)
        return [i for i in checker.issues if i.category == "doc_coverage"]

    def test_packages_docs_is_recognized(self):
        """正例：monorepo 文档在 packages/docs 时不再报「没有 docs/」。"""
        self._write("packages/docs/content/core.mdx", "# core\n")
        self._write("packages/core/a.py", "x = 1\n")
        self._write("packages/core/b.py", "y = 2\n")
        issues = self._doc_issues()
        self.assertFalse(
            any("没有 docs/" in i.content for i in issues),
            f"packages/docs 已是真实文档目录：{[i.content for i in issues]}")
        # core 目录有同名文档，不应再被判缺失
        self.assertFalse(
            any("packages/core" in i.content for i in issues),
            f"文档名能匹配 core 目录：{[i.content for i in issues]}")

    def test_no_docs_anywhere_still_reported(self):
        """反例：确实没有任何文档目录时，仍报缺 docs/。"""
        self._write("core/a.py", "x = 1\n")
        issues = self._doc_issues()
        self.assertTrue(
            any("没有 docs/" in i.content for i in issues),
            f"没有文档目录必须如实报告：{[i.content for i in issues]}")


if __name__ == "__main__":
    unittest.main()
