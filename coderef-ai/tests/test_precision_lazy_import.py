# -*- coding: utf-8 -*-
"""函数内延迟导入不得成为模块依赖边（issue #4 检测器组·第 3 条）。

静态图把函数体内的 import 也当成模块导入，会报出并不存在的「运行时循环依赖」，
污染架构分层。要求：
  - 模块级 import 仍建跨模块 IMPORTS 边（正例：真依赖不能丢）；
  - 函数/方法体内的 import 不建跨模块 IMPORTS 边；
  - 该延迟导入在模块节点 detail 上标注（deferred_imports）。
"""

import json
import os
import shutil
import tempfile
import unittest

from core.ast_parser import AstParser
from core.code_analyzer import CodeAnalyzer
from core.code_knowledge_graph import CodeKnowledgeGraph

_B = "def top():\n    return 1\n"
_C = "def helper():\n    return 2\n"
_D = "def deep():\n    return 3\n"

# a.py：模块级依赖 b；函数内延迟导入 c；方法内延迟导入 d
_A = """\
from pkg.b import top


def lazy():
    from pkg.c import helper
    return helper()


class Holder:
    def run(self):
        import pkg.d
        return pkg.d.deep()
"""


class LazyImportTest(unittest.TestCase):
    def setUp(self):
        self.proj = tempfile.mkdtemp(prefix="precision_lazy_")
        self._write("pkg/__init__.py", "")
        self._write("pkg/b.py", _B)
        self._write("pkg/c.py", _C)
        self._write("pkg/d.py", _D)
        self._write("pkg/a.py", _A)
        self.addCleanup(shutil.rmtree, self.proj, True)

    def _write(self, rel, content):
        path = os.path.join(self.proj, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return path

    def test_ast_marks_only_function_body_imports_lazy(self):
        """正例：函数/方法体内 import 标 lazy；模块级（含 TYPE_CHECKING）不标。"""
        src = (
            "from typing import TYPE_CHECKING\n"
            "if TYPE_CHECKING:\n"
            "    from pkg.types_only import T\n"
            "\n"
            "def lazy():\n"
            "    from pkg.c import helper\n"
            "\n"
            "class Holder:\n"
            "    def run(self):\n"
            "        import pkg.d\n"
        )
        result = AstParser().parse_content(src, "a.py")
        lazy = {(i.module, i.lazy) for i in result.local_imports}
        self.assertIn(("pkg.c", True), lazy)
        self.assertIn(("pkg.d", True), lazy)
        self.assertIn(("pkg.types_only", False), lazy,
                      "模块级 TYPE_CHECKING 导入不是函数内延迟导入")

    def _build_kg(self):
        analysis = CodeAnalyzer().analyze_project(self.proj, force_reanalyze=True)
        parser = AstParser(project_root=self.proj)
        asts = {}
        for cf in analysis.files:
            ar = parser.parse(cf.file_path)
            if ar:
                asts[cf.file_path] = ar
        kg = CodeKnowledgeGraph(self.proj, db_path=os.path.join(self.proj, ".kg", "kg.db"))
        self.addCleanup(kg.close)
        kg.build(analysis=analysis, ast_results=asts, builder="test")
        return kg

    def test_module_import_creates_edge(self):
        """正例：模块级 import 仍建 IMPORTS 边（真依赖不能因本次收紧而丢）。"""
        kg = self._build_kg()
        edges = {(r["source"], r["target"]) for r in kg._conn.execute(
            "SELECT source, target FROM edges WHERE type='IMPORTS'")}
        self.assertIn(("mod:pkg/a", "mod:pkg/b"), edges)

    def test_lazy_import_creates_no_edge(self):
        """反例：函数/方法内延迟导入不建跨模块 IMPORTS 边。"""
        kg = self._build_kg()
        edges = {(r["source"], r["target"]) for r in kg._conn.execute(
            "SELECT source, target FROM edges WHERE type='IMPORTS'")}
        self.assertNotIn(("mod:pkg/a", "mod:pkg/c"), edges,
                         "函数内 import pkg.c 不是模块级依赖")
        self.assertNotIn(("mod:pkg/a", "mod:pkg/d"), edges,
                         "方法内 import pkg.d 不是模块级依赖")

    def test_lazy_import_annotated_on_module_node(self):
        """延迟导入不丢信息：模块节点 detail 标注函数内延迟导入。"""
        kg = self._build_kg()
        row = kg._conn.execute(
            "SELECT props FROM nodes WHERE id='mod:pkg/a'").fetchone()
        self.assertIsNotNone(row)
        props = json.loads(row["props"])
        self.assertEqual(sorted(props.get("deferred_imports", [])), ["pkg.c", "pkg.d"])
        self.assertIn("延迟导入", props.get("deferred_imports_note", ""))


if __name__ == "__main__":
    unittest.main()
