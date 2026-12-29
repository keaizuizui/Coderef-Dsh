# -*- coding: utf-8 -*-
"""issue #28 回归：ENTRIES 只放真正用户入口、清理整篇围栏、相对链接、证据与源码一致。

6.6.20 实测：
- 内部 helper `kill_port`（3 个定义、2 处调用）被当成业务入口生成
  `ENTRIES/<module>_kill_port.md`；
- 整篇入口文档被 ``` 包住，渲染成代码块；
- `WIKI_INDEX.md` 的入口链接是盘符绝对路径；
- 文档声称「只确证一处/没有调用方」，与源码 3 定义 2 调用不符。
"""
import ast
import os
import re
import sys
import tempfile
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)


def _write(root, rel, content):
    fp = os.path.join(root, rel)
    os.makedirs(os.path.dirname(fp) or root, exist_ok=True)
    with open(fp, "w", encoding="utf-8") as f:
        f.write(content)
    return fp


def _make_fixture(root):
    """evals/benchmarks/redis 下 3 个 kill_port 定义 + 2 处调用 + 真实 main 入口。"""
    _write(root, "evals/benchmarks/redis/cluster-bench.py", (
        "import signal\n\n"
        "def kill_port(port, sig=signal.SIGKILL):\n"
        "    return port\n\n"
        "def main():\n"
        "    return 0\n\n"
        "if __name__ == '__main__':\n"
        "    main()\n"
    ))
    _write(root, "evals/benchmarks/redis/cluster-resilience.py", (
        "import signal\n\n"
        "def kill_port(port, sig=signal.SIGKILL):\n"
        "    return port\n\n"
        "def restart(port):\n"
        "    owner = {'port': port}\n"
        "    kill_port(owner['port'], signal.SIGKILL)\n\n"
        "def main():\n"
        "    restart(1)\n\n"
        "if __name__ == '__main__':\n"
        "    main()\n"
    ))
    _write(root, "evals/benchmarks/redis/sentinel-bench.py", (
        "MASTER_PORT = 6379\n\n"
        "def kill_port(port):\n"
        "    return port\n\n"
        "def main():\n"
        "    kill_port(MASTER_PORT)\n\n"
        "if __name__ == '__main__':\n"
        "    main()\n"
    ))


class _FakeLLM:
    def __init__(self, response):
        self.response = response
        self.prompts = []

    def is_available(self):
        return True

    def reset_budget(self):
        return None

    def is_error_response(self, text):
        return False

    def chat_completion(self, messages, max_tokens=0, temperature=0):
        self.prompts.append(messages)
        return self.response


def _build_meta(root, cache):
    from core.wiki_generator import WikiGenerator
    gen = WikiGenerator()
    os.makedirs(cache, exist_ok=True)
    gen._project_cache_path = lambda p: cache
    modules = gen._discover_modules(root)
    meta = gen._build_code_metadata(modules, root, skip_cache=True)
    return gen, modules, meta


class EntryDiscoveryTest(unittest.TestCase):
    def test_only_real_main_entry_not_helper(self):
        from core.wiki_generator import _build_symbol_index
        with tempfile.TemporaryDirectory() as tmp:
            proj = os.path.join(tmp, "proj")
            os.makedirs(proj)
            _make_fixture(proj)

            index = _build_symbol_index(proj)
            self.assertEqual(len(index["defs"].get("kill_port", [])), 3,
                             index["defs"].get("kill_port"))
            self.assertEqual(len(index["calls"].get("kill_port", [])), 2,
                             index["calls"].get("kill_port"))

            gen, modules, meta = _build_meta(proj, os.path.join(tmp, "cache"))
            entries = gen._discover_entry_points(meta)
            self.assertTrue(entries, "fixture 有真实 main 入口，应生成入口文档")
            self.assertTrue(any(e.get("func") == "main" for e in entries), entries)
            for e in entries:
                self.assertNotIn("kill_port", e.get("key", ""),
                                 f"helper 不得成为 ENTRIES 入口: {e}")
                self.assertNotEqual(e.get("func"), "kill_port")
                self.assertNotIn("kill_port", os.path.basename(e.get("entry_file", "")))

    def test_main_block_calling_helper_does_not_name_entry_after_helper(self):
        from core.wiki_generator import WikiGenerator
        with tempfile.TemporaryDirectory() as tmp:
            proj = os.path.join(tmp, "solo")
            os.makedirs(proj)
            _write(proj, "bench/solo.py", (
                "def kill_port(port):\n"
                "    return port\n\n"
                "if __name__ == '__main__':\n"
                "    kill_port(6379)\n"
            ))
            gen = WikiGenerator()
            os.makedirs(os.path.join(tmp, "cache"), exist_ok=True)
            gen._project_cache_path = lambda p: os.path.join(tmp, "cache")
            modules = gen._discover_modules(proj)
            meta = gen._build_code_metadata(modules, proj, skip_cache=True)
            entries = gen._discover_entry_points(meta)
            for e in entries:
                self.assertNotIn("kill_port", e.get("key", ""), entries)
                self.assertNotEqual(e.get("func"), "kill_port")


class EntryDocEvidenceAndFenceTest(unittest.TestCase):
    FENCED_DOC = (
        "```markdown\n"
        "# 入口流程\n\n"
        "这是入口的人话说明。\n\n"
        "```python\n"
        "print(1)\n"
        "```\n\n"
        "结束。\n"
        "```"
    )

    def test_entry_doc_strips_whole_fence_keeps_inner_and_evidence_counts(self):
        from core.wiki_generator import WikiGenerator
        with tempfile.TemporaryDirectory() as tmp:
            proj = os.path.join(tmp, "proj")
            os.makedirs(proj)
            _make_fixture(proj)
            gen, modules, meta = _build_meta(proj, os.path.join(tmp, "cache"))
            entries = gen._discover_entry_points(meta)
            entry = next(e for e in entries if e.get("func") == "main")
            llm = _FakeLLM(self.FENCED_DOC)
            gen._llm = llm
            chain = [{
                "name": "kill_port",
                "file": "evals/benchmarks/redis/cluster-resilience.py",
                "line": 12, "doc": "",
            }]
            doc = gen._generate_entry_doc("proj", entry, chain,
                                          "comprehensive", meta)
            self.assertTrue(doc.startswith("# 入口流程"),
                            f"外层围栏必须被清理: {doc[:80]!r}")
            self.assertNotIn("```markdown", doc)
            self.assertIn("```python\nprint(1)\n```", doc,
                          "文档内部正当的代码块必须保留")
            self.assertIn("kill_port", doc)
            self.assertIn("定义 3 个", doc, doc[-1200:])
            self.assertIn("调用 2 处", doc, doc[-1200:])
            self.assertIn("cluster-bench.py:", doc)
            self.assertIn("证据附录", doc)
            # 传给 LLM 的提示里也必须带完整定义/调用数量，不能只给图谱一处
            prompt_text = str(llm.prompts[-1])
            self.assertIn("定义 3 个", prompt_text)
            self.assertIn("调用 2 处", prompt_text)

    def test_emit_strips_outer_fence_for_entry_doc(self):
        from core.wiki_generator import WikiGenerator
        gen = WikiGenerator()
        with tempfile.TemporaryDirectory() as tmp:
            docs = []
            gen._emit(docs, tmp, "ENTRIES/evals_main.md",
                      "```markdown\n# 入口流程\n\n正文说明。\n```")
            text = open(os.path.join(tmp, "ENTRIES", "evals_main.md"),
                        encoding="utf-8").read()
            self.assertNotIn("```markdown", text)
            self.assertIn("# 入口流程", text)
            self.assertIn("正文说明。", text)
            body = text.split("---", 2)[-1].strip()
            self.assertFalse(body.startswith("```"),
                             f"front matter 后正文不得再以围栏开头: {body[:40]!r}")


class WikiIndexRelativeLinkTest(unittest.TestCase):
    def test_entry_and_flow_links_are_relative_and_failed_docs_not_linked(self):
        from core.wiki_generator import WikiGenerator, WikiResult
        gen = WikiGenerator()
        with tempfile.TemporaryDirectory() as tmp:
            wiki = os.path.join(tmp, "proj", "docs", "wiki")
            os.makedirs(wiki)
            entry_rel = os.path.join(wiki, "ENTRIES", "evals_main.md")
            flow_rel = os.path.join(wiki, "FLOWS", "a__b.md")
            docs = [os.path.join(wiki, "README.md"), entry_rel, flow_rel]
            result = WikiResult(project_path=os.path.dirname(os.path.dirname(wiki)),
                                project_name="proj", output_dir=wiki,
                                documents=list(docs))
            index = gen._build_wiki_index("proj", [], docs, result)
            self.assertIn("](ENTRIES/evals_main.md)", index)
            self.assertIn("](FLOWS/a__b.md)", index)
            self.assertNotIn(tmp.replace("\\", "/"), index.replace("\\", "/"))
            self.assertIsNone(re.search(r"\]\([A-Za-z]:[\\/]", index),
                              f"不得输出盘符绝对路径链接: {index}")

            # 截断/失败占位文档不作为正常入口链接展示
            gen._truncated_docs = ["ENTRIES/evals_main.md"]
            index2 = gen._build_wiki_index("proj", [], docs, result)
            self.assertNotIn("](ENTRIES/evals_main.md)", index2)
            self.assertIn("入口流程（⚠️ 生成失败", index2)


if __name__ == "__main__":
    unittest.main()
