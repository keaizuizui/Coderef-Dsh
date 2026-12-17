# -*- coding: utf-8 -*-
"""monorepo 工作区成员识别：packages/docs 不能再被当作通用文档目录跳过。

实测问题：自动定标展开 target_modules 时，`packages/docs` 因为目录名叫 docs
命中通用文档目录规则，整包被漏掉（zod 的 docs 包有 45 个 TS 源文件）。

正例 = 带 package.json 的成员包被展开；反例 = 普通 docs 产物目录仍跳过。
"""

import os
import shutil
import tempfile
import unittest

from core.arch_templates import _expand_module_specs, _is_workspace_package


class WorkspaceDocsPackageTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="arch_ws_")
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)

    def write(self, rel, content=""):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path) or self.root, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return path

    def test_packages_docs_is_expanded(self):
        """正例：packages/docs 带 package.json 时是成员包，必须进 target_modules。"""
        self.write("packages/docs/package.json", '{"name": "@x/docs"}')
        self.write("packages/docs/loaders/a.ts", "export const a = 1\n")
        self.assertTrue(_is_workspace_package(self.root, "packages/docs"))
        specs = _expand_module_specs(self.root, "packages")
        self.assertIn("packages/docs", specs)
        self.assertIn("packages/docs/loaders", specs)

    def test_plain_docs_still_skipped(self):
        """反例：普通 docs/ 产物目录（无包清单）仍应跳过，避免 target 膨胀。"""
        self.write("packages/docs/index.md", "# doc\n")
        self.assertFalse(_is_workspace_package(self.root, "packages/docs"))
        specs = _expand_module_specs(self.root, "packages")
        self.assertNotIn("packages/docs", specs)


if __name__ == "__main__":
    unittest.main()
