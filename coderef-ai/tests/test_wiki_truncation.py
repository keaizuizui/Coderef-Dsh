# -*- coding: utf-8 -*-
"""issue #27 回归：截断文档不得当成功落盘/写成功状态。

真实事故（6.6.20）：
- README.md 末行 `- **环境形态**：据参考说明，是 1 个主`
- MODULES/<module>.md 末行 `- **地位**：其余 7 `
- USAGE.md 末行 `- 通过清理函数收尾，避免测试`
三篇明显在句中截断的文档仍被当成成功，`.last-update.json` 记录 docCount 成功，
WIKI_INDEX 正常链接，scorecard 的 docs 维度按文件数计入覆盖。

覆盖：
1. `_looks_truncated` 能识别三类真实结尾 + 尾随空格 + 悬空章节标题；
2. 合法短列表/表格/闭合代码块/英文完整句/闭合加粗不误判；
3. `_emit` 对截断正文写失败占位并披露；
4. `_llm_ask` 对截断输出重试后丢弃，不把截断内容返回给落盘；
5. 出现截断文档时不写 `.last-update.json`，完整文档正常写成功；
6. scorecard `_dim_docs` 不把失败占位/截断占位算作文档覆盖。
"""
import json
import os
import sys
import tempfile
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)


class TruncationDetectionTest(unittest.TestCase):
    def test_three_real_endings_detected(self):
        from core.wiki_generator import _looks_truncated
        cases = (
            "# README\n\n- **环境形态**：据参考说明，是 1 个主",
            "# 模块\n\n- **地位**：其余 7 ",
            "# 文档\n\n- 通过清理函数收尾，避免测试",
        )
        for text in cases:
            with self.subTest(text=text[-24:]):
                self.assertTrue(_looks_truncated(text), f"截断漏判: {text!r}")

    def test_trailing_space_and_dangling_heading_detected(self):
        from core.wiki_generator import _looks_truncated
        self.assertTrue(_looks_truncated("# 文档\n\n- 其余 7 "))
        self.assertTrue(_looks_truncated("# 文档\n\n- 共 3 个"))
        self.assertTrue(_looks_truncated("# 文档\n\n## 三、功能"))
        self.assertTrue(_looks_truncated("# 文档\n\n### 详细步骤"))
        self.assertTrue(_looks_truncated("# 文档\n\n- 这是一个比较长的中文列表项没有任何标点收尾"))

    def test_valid_short_list_and_structural_endings_not_flagged(self):
        from core.wiki_generator import _looks_truncated
        good = (
            "# 文档\n\n- 支持自定义",
            "# 文档\n\n- 所有任务均在运行中",
            "# 文档\n\n- 仅在测试环境中",
            "# 文档\n\n- 完整的一条结论。",
            "# 文档\n\n- **加粗标题**：正文完整。",
            "# 文档\n\n1. 这是完整说明。",
            "# 文档\n\n| a | b |\n|---|---|",
            "# 文档\n\n```python\nprint(1)\n```",
            "# 文档\n\nRun the command to start the service.",
            "# 文档\n\n**总结**",
            "# 文档\n\n- 共 3 个模块。",
        )
        for text in good:
            with self.subTest(text=text[-24:]):
                self.assertFalse(_looks_truncated(text), f"完整文档误判: {text!r}")

    def test_complete_short_list_items_not_misjudged_truncated(self):
        """CodeRabbit major：完整短列表项 / 英文并列名词短语不得误判截断。"""
        from core.wiki_generator import _looks_truncated
        good = (
            "# 文档\n\n- 支持自动生成项目使用文档",
            "# 文档\n\n- Python, JavaScript and TypeScript",
            "# 文档\n\n- 支持 Python, JavaScript 和 TypeScript",
            "# 文档\n\n- 支持自动生成项目使用文档与示例",
        )
        for text in good:
            with self.subTest(text=text[-24:]):
                self.assertFalse(_looks_truncated(text), f"完整列表项误判: {text!r}")
        # 真实截断样本仍须判截断
        truncated = (
            "# 文档\n\n- **环境形态**：据参考说明，是 1 个主",
            "# 文档\n\n- **地位**：其余 7 ",
            "# 文档\n\n- 通过清理函数收尾，避免测试",
            "# 文档\n\n- 通过清理函数收尾,避免测试",
        )
        for text in truncated:
            with self.subTest(text=text[-24:]):
                self.assertTrue(_looks_truncated(text), f"截断漏判: {text!r}")


class EmitTruncationGateTest(unittest.TestCase):
    def test_emit_replaces_each_real_ending_with_placeholder(self):
        from core.wiki_generator import WikiGenerator, WikiResult
        for name, ending in (
            ("README.md", "- **环境形态**：据参考说明，是 1 个主"),
            ("MODULES/m.md", "- **地位**：其余 7 "),
            ("USAGE.md", "- 通过清理函数收尾，避免测试"),
        ):
            with self.subTest(name=name):
                gen = WikiGenerator()
                result = WikiResult(project_path="p", project_name="p",
                                    output_dir="o")
                with tempfile.TemporaryDirectory() as tmp:
                    docs = []
                    gen._emit(docs, tmp, name, "# 文档\n\n" + ending)
                    fp = os.path.join(tmp, name)
                    written = open(fp, encoding="utf-8").read()
                    self.assertIn("生成失败", written)
                    self.assertNotIn(ending, written)
                    self.assertIn(name, gen._truncated_docs)
                    gen._summarize_failures(result)
                    self.assertTrue(any("截断" in e for e in result.errors),
                                    result.errors)

    def test_llm_ask_drops_truncated_after_retries(self):
        from core.wiki_generator import WikiGenerator

        class _TruncatedLLM:
            def __init__(self):
                self.calls = 0

            def chat_completion(self, *a, **k):
                self.calls += 1
                # 三类真实结尾（issue #27 原文末行）轮流返回，确保重试后仍判截断
                endings = (
                    "- **环境形态**：据参考说明，是 1 个主",
                    "- **地位**：其余 7 ",
                    "- 通过清理函数收尾，避免测试",
                )
                return "# 文档\n\n" + endings[(self.calls - 1) % 3]

            @staticmethod
            def is_error_response(t):
                return False

        llm = _TruncatedLLM()
        gen = WikiGenerator(llm_client=llm)
        self.assertEqual(gen._llm_ask("s", "u"), "")
        self.assertEqual(llm.calls, 3, "截断应走既有两轮重试路径")
        self.assertIn("截断", gen._last_llm_error)


class LastUpdateSuccessGateTest(unittest.TestCase):
    def test_truncated_doc_does_not_write_last_update(self):
        from core.wiki_generator import WikiGenerator, WikiResult
        gen = WikiGenerator()
        with tempfile.TemporaryDirectory() as tmp:
            wiki = os.path.join(tmp, "wiki")
            os.makedirs(wiki)
            # 先模拟一次旧的成功状态，验证本次失败不会把新状态写成功
            old = os.path.join(wiki, ".last-update.json")
            with open(old, "w", encoding="utf-8") as f:
                json.dump({"gitHead": "old", "docCount": 1}, f)
            gen._truncated_docs = ["README.md"]
            result = WikiResult(project_path=tmp, project_name="p",
                                output_dir=wiki, documents=["README.md"])
            gen._finalize_generation(tmp, wiki, False, False, None, result,
                                     full_run=False)
            self.assertFalse(os.path.exists(old),
                             "失败/截断时不得保留表示成功的 .last-update.json")
            self.assertTrue(any("截断" in e for e in result.errors))

    def test_complete_docs_write_last_update_success(self):
        from core.wiki_generator import WikiGenerator, WikiResult
        gen = WikiGenerator()
        with tempfile.TemporaryDirectory() as tmp:
            wiki = os.path.join(tmp, "wiki")
            os.makedirs(wiki)
            docs = []
            gen._emit(docs, wiki, "README.md", "# 项目\n\n这是一份完整的说明文档。")
            gen._emit(docs, wiki, "USAGE.md", "# 使用\n\n- 直接运行即可。")
            result = WikiResult(project_path=tmp, project_name="p",
                                output_dir=wiki, documents=list(docs))
            gen._finalize_generation(tmp, wiki, False, False, None, result,
                                     full_run=False)
            self.assertEqual(result.errors, [])
            lu = os.path.join(wiki, ".last-update.json")
            self.assertTrue(os.path.exists(lu), "完整文档应正常写成功状态文件")
            data = json.load(open(lu, encoding="utf-8"))
            self.assertEqual(data.get("docCount"), 2)


class GenerateFailurePathTest(unittest.TestCase):
    """端到端：README 截断时结果应部分失败、不留成功状态、索引不把占位当正常链接。"""

    def test_truncated_readme_marks_partial_failure(self):
        from core.wiki_generator import WikiGenerator

        class _ReadmeTruncatedLLM:
            def __init__(self):
                self.readme_calls = 0

            def is_available(self):
                return True

            def reset_budget(self):
                return None

            def is_error_response(self, text):
                return False

            def chat_completion(self, messages, max_tokens=0, temperature=0):
                user = "".join(str(m.get("content", "")) for m in messages
                               if m.get("role") == "user")
                if "编写 README.md 文档" in user:
                    self.readme_calls += 1
                    # issue #27 真实截断结尾：重试两轮仍截断
                    return "# README\n\n- **环境形态**：据参考说明，是 1 个主"
                return "# 文档\n\n这是完整的正文说明。\n"

        with tempfile.TemporaryDirectory() as tmp:
            proj = os.path.join(tmp, "proj")
            os.makedirs(proj)
            with open(os.path.join(proj, "app.py"), "w", encoding="utf-8") as f:
                f.write("def main():\n    return 0\n\nif __name__ == '__main__':\n    main()\n")
            llm = _ReadmeTruncatedLLM()
            gen = WikiGenerator(llm_client=llm)
            cache = os.path.join(tmp, "_cache")
            os.makedirs(cache, exist_ok=True)
            gen._project_cache_path = lambda p: cache
            wiki = os.path.join(proj, "docs", "wiki")
            result = gen.generate(proj, output_dir=wiki,
                                  include_subprojects=False,
                                  cross_verify=False, mode="full")
            self.assertEqual(llm.readme_calls, 3, "截断应走两轮重试")
            joined = " ".join(result.errors)
            self.assertIn("README.md", joined, result.errors)
            self.assertIn("截断", joined, result.errors)
            self.assertFalse(os.path.exists(os.path.join(wiki, ".last-update.json")),
                             "出现截断文档时不得写成功 .last-update.json")
            readme = open(os.path.join(wiki, "README.md"), encoding="utf-8").read()
            self.assertIn("生成失败", readme)
            index = open(os.path.join(wiki, "WIKI_INDEX.md"), encoding="utf-8").read()
            self.assertIn("README（⚠️ 生成失败", index)
            self.assertNotIn("[📖 README](README.md)", index)


class ScorecardDocsCoverageTest(unittest.TestCase):
    def test_placeholders_not_counted_as_coverage(self):
        from core.scorecard import _dim_docs
        with tempfile.TemporaryDirectory() as tmp:
            wiki = os.path.join(tmp, "docs", "wiki")
            os.makedirs(wiki)
            with open(os.path.join(wiki, "README.md"), "w", encoding="utf-8") as f:
                f.write("# README\n\n完整文档。\n")
            with open(os.path.join(wiki, "USAGE.md"), "w", encoding="utf-8") as f:
                f.write("# USAGE\n\n> ⚠️ 本文档生成失败：模型返回了推理过程或空内容。\n")
            dim = _dim_docs(tmp, 4)
            self.assertEqual(dim.get("status"), "ok")
            self.assertEqual(dim["raw"].get("md_files"), 1,
                             "失败占位不得计入文档覆盖文件数")
            self.assertEqual(dim["raw"].get("placeholder_docs"), 1)
            self.assertEqual(dim.get("score"), 25)

    def test_all_placeholders_unknown_not_full_credit(self):
        from core.scorecard import _dim_docs
        with tempfile.TemporaryDirectory() as tmp:
            wiki = os.path.join(tmp, "docs", "wiki")
            os.makedirs(wiki)
            for name in ("README.md", "USAGE.md"):
                with open(os.path.join(wiki, name), "w", encoding="utf-8") as f:
                    f.write("# x\n\n> ⚠️ 本文档生成失败：模型返回了推理过程或空内容。\n")
            dim = _dim_docs(tmp, 2)
            self.assertEqual(dim.get("status"), "unknown")
            self.assertIsNone(dim.get("score"))


class CancelPathInvalidatesLastUpdateTest(unittest.TestCase):
    """CodeRabbit major：progress_cb 取消/异常绕过 finalize 时也要失效成功检查点。"""

    class _Cancel(Exception):
        pass

    class _OkLLM:
        def is_available(self):
            return True

        def reset_budget(self):
            return None

        def is_error_response(self, text):
            return False

        def chat_completion(self, messages, max_tokens=0, temperature=0):
            return "# 文档\n\n这是完整的正文说明。\n"

    def _project(self, tmp, wiki):
        proj = os.path.join(tmp, "proj")
        os.makedirs(proj, exist_ok=True)
        with open(os.path.join(proj, "app.py"), "w", encoding="utf-8") as f:
            f.write("def main():\n    return 0\n\nif __name__ == '__main__':\n    main()\n")
        os.makedirs(wiki, exist_ok=True)
        old = os.path.join(wiki, ".last-update.json")
        with open(old, "w", encoding="utf-8") as f:
            json.dump({"gitHead": "old", "docCount": 1}, f)
        cache = os.path.join(tmp, "_cache")
        os.makedirs(cache, exist_ok=True)
        return proj, old, cache

    def test_progress_cb_cancel_invalidates_success_checkpoint(self):
        from core.wiki_generator import WikiGenerator

        with tempfile.TemporaryDirectory() as tmp:
            wiki = os.path.join(tmp, "proj", "docs", "wiki")
            proj, old, cache = self._project(tmp, wiki)
            gen = WikiGenerator(llm_client=self._OkLLM())
            gen._project_cache_path = lambda p: cache

            class _Cb:
                def __call__(self, *a, **k):
                    raise CancelPathInvalidatesLastUpdateTest._Cancel()

            with self.assertRaises(self._Cancel):
                gen.generate(proj, output_dir=wiki, include_subprojects=False,
                             cross_verify=False, mode="full", progress_cb=_Cb())
            self.assertFalse(
                os.path.exists(old),
                "取消绕过 finalize 时也必须失效旧 .last-update.json 成功标记")

    def test_cancel_in_incremental_branch_also_invalidates(self):
        from unittest import mock
        from core.wiki_generator import WikiGenerator

        with tempfile.TemporaryDirectory() as tmp:
            wiki = os.path.join(tmp, "proj", "docs", "wiki")
            proj, old, cache = self._project(tmp, wiki)
            gen = WikiGenerator(llm_client=self._OkLLM())
            gen._project_cache_path = lambda p: cache
            with mock.patch("core.wiki_generator._decide_incremental",
                            return_value=("git", True, ["app.py"])), \
                    mock.patch.object(WikiGenerator, "_incremental_update",
                                      side_effect=self._Cancel()):
                with self.assertRaises(self._Cancel):
                    gen.generate(proj, output_dir=wiki, include_subprojects=False,
                                 cross_verify=False, mode="auto")
            self.assertFalse(os.path.exists(old),
                             "增量分支取消同样必须失效旧成功标记")


if __name__ == "__main__":
    unittest.main()
