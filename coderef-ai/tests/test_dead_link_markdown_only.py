# -*- coding: utf-8 -*-
"""integ/dead_link 只认显式 Markdown 链接，不把反引号模板/计划路径判死链（issue #11 回归）。"""
import os
import sys
import tempfile
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.integrity_checker import IntegrityChecker


def _write(project, rel, content):
    path = os.path.join(project, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)


class DeadLinkMarkdownOnlyTest(unittest.TestCase):
    def _dead(self, project):
        return IntegrityChecker()._check_dead_links(project)

    def test_backtick_tokens_are_not_dead_links(self):
        with tempfile.TemporaryDirectory() as project:
            _write(project, "docs/guide.md", "# guide\n")
            _write(project, "docs/demo.md", (
                "后续计划 `capabilities/registry.json`；模板占位 `AGENTS.md`。\n"
                "真实文件是 `myrepo/docs/guide.md`。\n"
            ))
            self.assertEqual(self._dead(project), [])

    def test_real_dead_markdown_link_reported_with_real_line(self):
        with tempfile.TemporaryDirectory() as project:
            _write(project, "docs/guide.md", "# guide\n")
            _write(project, "docs/demo.md", (
                "# demo\n"
                "\n"
                "看这里 [不存在的文档](missing.md)。\n"
                "存在的是 [guide](guide.md)。\n"
            ))
            issues = self._dead(project)
            self.assertEqual(len(issues), 1)
            self.assertEqual(issues[0].line, 3)
            self.assertIn("missing.md", issues[0].content)

    def test_fenced_code_and_inline_code_skipped(self):
        with tempfile.TemporaryDirectory() as project:
            _write(project, "docs/demo.md", (
                "```md\n"
                "[示例](missing-in-fence.md)\n"
                "```\n"
                "行内示例 `[x](missing-inline.md)` 不是链接。\n"
            ))
            self.assertEqual(self._dead(project), [])


if __name__ == "__main__":
    unittest.main()
