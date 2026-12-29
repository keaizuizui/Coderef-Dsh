# -*- coding: utf-8 -*-
"""issue #26 回归：混合 Node/JS 工作区不能只按 .py 盘点并给出高置信度错误总览。

6.6.20 实测：同一目录有 16 个 .py、48 个 .js、94 个 .mjs、7 个 .cjs、5 个 .ts、
6 个 .jsx 以及多个 package.json / client.js，Wiki 却写成「16 个 Python 文件、
1 个模块、没有网页界面」并标 confidence: high。

覆盖：
1. `_discover_modules` / `_build_code_metadata` 识别多语言代码文件、Node 目录、
   多个 package.json 子项目，排除 node_modules/.git/dist/.coderef/cache/tmp；
2. 文件总数与语言分布反映真实情况，模块数不再只有 Python 模块；
3. 事实数据/首页披露「仅对 Python 做 AST 级文档」范围限制，检测到 HTML/JS
   客户端源码时明确存在网页界面，不再出现「未检测到 Web 框架/没有网页界面」；
4. 混合工作区整体 front matter confidence 降级（非 high），纯 Python 仍 high；
5. 根目录无源码、只有子目录多项目的聚合工作区被识别为多项目而非唯一模块。
"""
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


class _FakeCompleteLLM:
    """所有文档都返回完整 Markdown 的假 LLM（不触发截断/重试）。"""

    def __init__(self):
        self.calls = 0

    def is_available(self):
        return True

    def reset_budget(self):
        return None

    def is_error_response(self, text):
        return False

    def chat_completion(self, messages, max_tokens=0, temperature=0):
        self.calls += 1
        return "# 文档\n\n这是完整的正文说明。\n"


def _make_mixed_project(root):
    # Python 工具
    _write(root, "root_tool.py", "def helper():\n    return 1\n")
    _write(root, "tools/main.py",
           "def main():\n    return 0\n\nif __name__ == '__main__':\n    main()\n")
    _write(root, "tools/helper.py", "def utility():\n    return 2\n")
    # Node/DSH 插件与浏览器端源码（多个 package.json）
    _write(root, "plugins/a/package.json", '{"name": "plugin-a"}\n')
    _write(root, "plugins/a/index.js", "export function start() { return 1 }\n")
    _write(root, "plugins/a/client.js",
           "document.querySelector('#app').addEventListener('click', () => {});\n")
    _write(root, "plugins/a/view.jsx", "export const View = () => <div/>;\n")
    _write(root, "plugins/a/types.ts", "export type Id = string;\n")
    _write(root, "plugins/b/package.json", '{"name": "plugin-b"}\n')
    _write(root, "plugins/b/run.mjs", "export default function run() {}\n")
    _write(root, "plugins/b/util.cjs", "module.exports = { x: 1 };\n")
    # 前端页面（HTML 计入界面判断，不混入代码文件总数）
    _write(root, "web/index.html", "<!doctype html><div id='app'></div>\n")
    _write(root, "web/app.js", "console.log('web');\n")
    # 应被排除的目录
    _write(root, "node_modules/pkg/x.js", "module.exports = 1;\n")
    _write(root, ".git/x.js", "1\n")
    _write(root, "dist/bundle.js", "1\n")
    _write(root, ".coderef/x.js", "1\n")
    _write(root, "cache/x.js", "1\n")
    _write(root, "tmp/x.js", "1\n")


class MultilangDiscoveryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        _make_mixed_project(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def test_discover_modules_counts_all_languages_and_modules(self):
        from core.wiki_generator import WikiGenerator
        gen = WikiGenerator()
        modules = gen._discover_modules(self.root)
        names = {m.name for m in modules}
        self.assertEqual(names, {"root", "tools", "plugins", "web"}, names)
        total = sum(m.file_count for m in modules)
        self.assertEqual(total, 10,
                         f"应盘点 10 个多语言代码文件（排除依赖/构建/缓存目录）: "
                         f"{[(m.name, m.file_count) for m in modules]}")
        merged = {}
        for m in modules:
            for ext, n in m.language_stats.items():
                merged[ext] = merged.get(ext, 0) + n
        self.assertEqual(merged, {
            ".py": 3, ".js": 3, ".jsx": 1, ".ts": 1, ".mjs": 1, ".cjs": 1,
        }, merged)
        plugins = next(m for m in modules if m.name == "plugins")
        self.assertEqual(plugins.file_count, 6)
        self.assertEqual(plugins.py_files, [])
        self.assertTrue(plugins.language_stats.get(".mjs"))

    def test_discover_subprojects_recognizes_package_json(self):
        from core.wiki_generator import WikiGenerator
        gen = WikiGenerator()
        subs = gen._discover_subprojects(self.root)
        rels = {os.path.relpath(p, self.root).replace("\\", "/") for p in subs}
        self.assertEqual(rels, {"plugins/a", "plugins/b"}, rels)

    def test_metadata_frontend_and_scope_note(self):
        from core.wiki_generator import WikiGenerator, WIKI_SCOPE_NOTE
        gen = WikiGenerator()
        modules = gen._discover_modules(self.root)
        meta = gen._build_code_metadata(modules, self.root, skip_cache=True)
        self.assertEqual(meta.total_files, 10)
        self.assertEqual(meta.non_python_files, 7)
        self.assertTrue(meta.has_frontend_source,
                        "有 HTML/client.js/JSX 源码时必须判定有前端界面")
        self.assertTrue(any("client.js" in e or "index.html" in e or "view.jsx" in e
                            for e in meta.frontend_evidence), meta.frontend_evidence)
        self.assertIn(WIKI_SCOPE_NOTE, meta.scope_note)

        arch = gen._make_arch_overview(meta, {})
        self.assertIn("语言分布", arch)
        self.assertIn("Python 3", arch)
        self.assertIn("JavaScript", arch)
        self.assertIn(WIKI_SCOPE_NOTE, arch)
        self.assertIn("存在网页界面", arch)
        self.assertNotIn("未检测到 Web 框架", arch)
        self.assertNotIn("16 个 Python 文件", arch)

        summary = gen._build_project_summary("proj", modules, {})
        self.assertIn("代码文件总数: 10", summary)
        self.assertIn("语言分布", summary)
        self.assertIn(WIKI_SCOPE_NOTE, summary)
        self.assertNotIn("唯一模块", summary)
        self.assertNotIn("只有 1 个", summary)


class MultilangGenerateTest(unittest.TestCase):
    def _gen(self, tmp):
        from core.wiki_generator import WikiGenerator
        gen = WikiGenerator(llm_client=_FakeCompleteLLM())
        cache = os.path.join(tmp, "_cache")
        os.makedirs(cache, exist_ok=True)
        gen._project_cache_path = lambda p: cache
        return gen

    def test_generate_reports_multilang_scope_medium_confidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = os.path.join(tmp, "proj")
            os.makedirs(proj)
            _make_mixed_project(proj)
            gen = self._gen(tmp)
            wiki = os.path.join(proj, "docs", "wiki")
            result = gen.generate(proj, output_dir=wiki, include_subprojects=False,
                                  cross_verify=False, mode="full")
            self.assertEqual(result.errors, [], result.errors)
            self.assertEqual(result.total_files, 10)
            self.assertEqual(result.language_stats.get(".py"), 3)
            self.assertEqual(result.language_stats.get(".mjs"), 1)
            self.assertEqual(result.scope_note,
                             "仅对 Python 模块做 AST 级文档，JS/TS 等其他语言仅计入文件盘点"
                             "（未做 AST 级深度分析）")
            self.assertFalse(result.aggregate_workspace)
            self.assertTrue(any("范围限制" in w for w in result.warnings),
                            result.warnings)
            # 整体错误归因已降级：front matter confidence 不再是 high
            for rel in ("README.md", "OVERVIEW.md", "ARCHITECTURE.md"):
                text = open(os.path.join(wiki, rel), encoding="utf-8").read()
                self.assertIn('confidence: "medium"', text,
                              f"{rel} 在混合工作区不应标 high: {text[:200]}")
            index = open(os.path.join(wiki, "WIKI_INDEX.md"), encoding="utf-8").read()
            self.assertIn("代码盘点：10 个代码文件", index)
            self.assertIn("范围限制", index)
            self.assertIn("存在网页界面", index)
            self.assertIn("**plugins**", index)
            self.assertIn("6 个文件", index)
            # 正常完整文档仍成功写 .last-update.json
            self.assertTrue(os.path.exists(os.path.join(wiki, ".last-update.json")))

    def test_pure_python_regression_keeps_high_confidence_and_no_scope_note(self):
        with tempfile.TemporaryDirectory() as tmp:
            proj = os.path.join(tmp, "pyp")
            os.makedirs(proj)
            _write(proj, "app.py",
                   "def main():\n    return 0\n\nif __name__ == '__main__':\n    main()\n")
            _write(proj, "pkg/a.py", "def a():\n    return 1\n")
            _write(proj, "pkg/b.py", "def b():\n    return 2\n")
            gen = self._gen(tmp)
            wiki = os.path.join(proj, "docs", "wiki")
            result = gen.generate(proj, output_dir=wiki, include_subprojects=False,
                                  cross_verify=False, mode="full")
            self.assertEqual(result.errors, [], result.errors)
            self.assertEqual(result.total_files, 3)
            self.assertEqual(result.language_stats, {".py": 3})
            self.assertEqual(result.scope_note, "")
            self.assertFalse(any("范围限制" in w for w in result.warnings))
            readme = open(os.path.join(wiki, "README.md"), encoding="utf-8").read()
            self.assertIn('confidence: "high"', readme)
            index = open(os.path.join(wiki, "WIKI_INDEX.md"), encoding="utf-8").read()
            self.assertNotIn("范围限制", index)


class AggregateWorkspaceTest(unittest.TestCase):
    def test_root_without_code_and_multiple_nested_subprojects(self):
        from core.wiki_generator import WikiGenerator
        with tempfile.TemporaryDirectory() as tmp:
            proj = os.path.join(tmp, "agg")
            os.makedirs(proj)
            # 根目录无源码；group 下两个独立 Node/Python 子项目（多个 package.json/
            # pyproject.toml）——旧实现会写成「唯一模块 1 个」
            _write(proj, "group/proj_a/package.json", '{"name": "a"}\n')
            _write(proj, "group/proj_a/index.js", "export const a = 1;\n")
            _write(proj, "group/proj_b/package.json", '{"name": "b"}\n')
            _write(proj, "group/proj_b/index.mjs", "export const b = 2;\n")
            gen = WikiGenerator(llm_client=_FakeCompleteLLM())
            cache = os.path.join(tmp, "_cache")
            os.makedirs(cache, exist_ok=True)
            gen._project_cache_path = lambda p: cache
            subs = gen._discover_subprojects(proj)
            self.assertEqual(len(subs), 2, subs)
            wiki = os.path.join(proj, "docs", "wiki")
            result = gen.generate(proj, output_dir=wiki, include_subprojects=False,
                                  cross_verify=False, mode="full")
            self.assertEqual(result.errors, [], result.errors)
            self.assertTrue(result.aggregate_workspace,
                            "根目录无源码 + 多子项目必须识别为聚合工作区")
            self.assertTrue(any("聚合工作区" in w for w in result.warnings),
                            result.warnings)
            index = open(os.path.join(wiki, "WIKI_INDEX.md"), encoding="utf-8").read()
            self.assertIn("聚合工作区", index)
            self.assertNotIn("唯一模块", index)
            # 聚合工作区整体 confidence 同样降级
            readme = open(os.path.join(wiki, "README.md"), encoding="utf-8").read()
            self.assertIn('confidence: "medium"', readme)


if __name__ == "__main__":
    unittest.main()
