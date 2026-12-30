# -*- coding: utf-8 -*-
"""文档类 IRON-SEC-01 误报收敛：占位符/通用说明/历史讨论不报，真实高熵密钥仍报（issue #18 回归）。

覆盖：
- `export LANGFUSE_SECRET_KEY=sk-lf-...` 等占位符不报「文档明文密钥赋值」
- “在 shell 或 `.env` 设置凭据”通用说明、`[ -n "$LANGFUSE_SECRET_KEY" ]` 存在性检查不报
- CHANGELOG 回顾“历史 `.env` 写入误判与 `shortKey` i18n 误报”等讨论语境不报
- 真实可复制的高熵密钥字面量（export OPENAI_API_KEY=... / openai_key = "..."）仍报 critical
"""
import os
import sys
import tempfile
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.governance_checks import _scan_doc_secrets


def _write(project, rel, content):
    path = os.path.join(project, rel)
    os.makedirs(os.path.dirname(path) or project, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)


def _sec(violations):
    return [v for v in violations if v.rule_id == "IRON-SEC-01"]


class DocSecretPlaceholdersTest(unittest.TestCase):
    def test_placeholders_generic_guidance_and_changelog_discussion_not_reported(self):
        with tempfile.TemporaryDirectory() as project:
            _write(project, "CHANGELOG.md", (
                "# CHANGELOG\n"
                "- 修复历史 `.env` 写入误判与 `shortKey` i18n 误报，并说明不要在文档中写入 "
                "`LANGFUSE_SECRET_KEY`。\n"
                "- 占位符 `export LANGFUSE_SECRET_KEY=sk-lf-...` 与 `OPENAI_API_KEY=your_api_key` "
                "不再误报。\n"
            ))
            _write(project, "skills/langfuse/SKILL.md", (
                "# Langfuse\n\n"
                "```bash\n"
                "export LANGFUSE_SECRET_KEY=sk-lf-...\n"
                "export LANGFUSE_PUBLIC_KEY=pk-lf-...\n"
                "```\n\n"
                "If not set, ask the user to set them in their shell or a `.env` file.\n"
                "Check presence only with `[ -n \"$LANGFUSE_SECRET_KEY\" ]` before listing "
                "`LANGFUSE_SECRET_KEY` in a `.env` file.\n"
            ))
            _write(project, "skills/langfuse/references/cli.md", (
                "```bash\n"
                "export LANGFUSE_SECRET_KEY=sk-lf-...\n"
                "```\n"
            ))
            _write(project, "skills/langfuse/references/prompt-migration.md", (
                "If credentials are missing, ask the user to set them in their shell or a "
                "`.env` file (API_KEY); never paste them into chat.\n"
            ))
            _write(project, "skills/migrate-to-langfuse/SKILL.md", (
                "Verify credentials by presence only (e.g. `[ -n \"$LANGFUSE_SECRET_KEY\" ]`).\n"
            ))
            _write(project, "placeholders.md", (
                "OPENAI_API_KEY=<your_key>\n"
                "OPENAI_API_KEY=your_api_key_here\n"
                "OPENAI_API_KEY=xxxxxxxxxxxxxxxx\n"
                "OPENAI_API_KEY=$OPENAI_API_KEY\n"
                "OPENAI_API_KEY=changeme\n"
                "openai_key = \"your-api-key-here\"\n"
                "api_key = \"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\"\n"
                "secret = \"abcdefghijklmnop\"\n"
            ))
            self.assertEqual(_sec(_scan_doc_secrets(project)), [])

    def test_real_secret_literals_still_reported_critical(self):
        with tempfile.TemporaryDirectory() as project:
            _write(project, "setup.md", (
                "export OPENAI_API_KEY=QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2\n"
                "openai_key = \"QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2\"\n"
            ))
            found = _sec(_scan_doc_secrets(project))
            lines = [v.line_content for v in found]
            self.assertTrue(any("export OPENAI_API_KEY=QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2" in ln
                                for ln in lines), lines)
            self.assertTrue(any("openai_key" in ln and "QwXK" in ln for ln in lines), lines)
            self.assertTrue(all(v.severity == "critical" for v in found))

    def test_real_secret_with_sk_prefix_still_reported(self):
        with tempfile.TemporaryDirectory() as project:
            _write(project, "setup.md",
                   "export LANGFUSE_SECRET_KEY=sk-lf-9f8e7d6c5b4a3210fedcba9876543210\n")
            found = _sec(_scan_doc_secrets(project))
            self.assertGreaterEqual(len(found), 1)
            self.assertEqual(found[0].severity, "critical")

    def test_real_secret_guidance_to_env_file_still_reported(self):
        with tempfile.TemporaryDirectory() as project:
            _write(project, "setup.md",
                   "把 `OPENAI_API_KEY=QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2` 写入 `.env` 即可。\n")
            found = _sec(_scan_doc_secrets(project))
            self.assertGreaterEqual(len(found), 1)
            self.assertTrue(any(v.severity == "critical" for v in found))

    def test_discussion_context_low_entropy_candidate_not_reported(self):
        with tempfile.TemporaryDirectory() as project:
            _write(project, "CHANGELOG.md", (
                "# CHANGELOG\n"
                "历史误报记录：`OPENAI_API_KEY=AaBbCcDd12345678` 曾被判为密钥，实际只是测试值。\n"
            ))
            self.assertEqual(_sec(_scan_doc_secrets(project)), [])

    def test_strong_secret_still_reported_even_in_discussion_context(self):
        with tempfile.TemporaryDirectory() as project:
            _write(project, "CHANGELOG.md", (
                "# CHANGELOG\n"
                "历史误报说明中提到真实泄露的 "
                "`export OPENAI_API_KEY=QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2`，仍应上报。\n"
            ))
            found = _sec(_scan_doc_secrets(project))
            self.assertGreaterEqual(len(found), 1)
            self.assertEqual(found[0].severity, "critical")


class DocSecretBypassBlockedTest(unittest.TestCase):
    """CodeRabbit major（#18 文档密钥扫描过宽豁免）3 类漏报面回归：真实密钥仍应上报。"""

    def test_second_assignment_on_same_line_still_reported(self):
        """同一行先占位符后真实密钥：不能因第一个匹配是占位符就跳过整行。"""
        with tempfile.TemporaryDirectory() as project:
            _write(project, "setup.md", (
                "export OPENAI_API_KEY=sk-lf-... "
                "export LANGFUSE_SECRET_KEY=QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2\n"
            ))
            found = _sec(_scan_doc_secrets(project))
            self.assertGreaterEqual(len(found), 1, "同行的第二个真实密钥不得被漏报")
            self.assertTrue(any(v.severity == "critical" for v in found))
            self.assertTrue(any("QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2" in v.line_content
                                for v in found))

    def test_same_line_placeholder_and_second_quoted_key_reported(self):
        """变量赋值型（带引号）同样逐个匹配：占位符在前不掩盖后面的真实密钥。"""
        with tempfile.TemporaryDirectory() as project:
            _write(project, "config.md", (
                "openai_key = \"your-api-key-here\"; backup_key = "
                "\"QwXKBkHZRJ4StIYr06hvUOLVu9AemFa2\"\n"
            ))
            found = _sec(_scan_doc_secrets(project))
            self.assertGreaterEqual(len(found), 1)
            self.assertTrue(any(v.severity == "critical" for v in found))

    def test_neighbor_discussion_line_does_not_suppress_real_credential(self):
        """上一行写「Do not commit credentials」不能压掉下一行的真实可复制凭据。"""
        with tempfile.TemporaryDirectory() as project:
            _write(project, "README.md", (
                "# Deploy\n\n"
                "Do not commit credentials to the repository. 不要提交凭据。\n"
                "export OPENAI_API_KEY=AaBbCcDd12345678\n"
            ))
            found = _sec(_scan_doc_secrets(project))
            self.assertGreaterEqual(len(found), 1, "邻行讨论语境不得抑制真实密钥")
            self.assertTrue(any("AaBbCcDd12345678" in v.line_content for v in found))

    def test_uppercase_random_credential_with_digits_reported(self):
        """纯大写含数字的随机凭据不是环境变量名，应按高熵密钥上报。"""
        with tempfile.TemporaryDirectory() as project:
            _write(project, "setup.md",
                   "export OPENAI_API_KEY=KJ8H2G4F9D0S3A7Q5W6E\n")
            found = _sec(_scan_doc_secrets(project))
            self.assertGreaterEqual(len(found), 1)
            self.assertEqual(found[0].severity, "critical")


if __name__ == "__main__":
    unittest.main()
