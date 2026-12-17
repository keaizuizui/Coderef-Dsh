# -*- coding: utf-8 -*-
"""TS/JS 符号进图测试（P0 图谱事实）。

实际问题：tree-sitter 给 TS 类名的节点类型是 `type_identifier`，而 `_class_from`
只认 `identifier`，类名全部退化成 `<anonymous>` 后被建图跳过（zod 37 个类全丢）。
同时方法节点此前因为「没有 parent_class」被 `_register_ast_symbols` 整体跳过。
本文件锁住：类 / 抽象类 / 接口 / 类型别名 / 方法都必须进图，且匿名声明不得混入。
"""

import os
import shutil
import tempfile
import unittest

from core.ast_parser import AstParser
from core.code_analyzer import CodeAnalyzer
from core.code_knowledge_graph import CodeKnowledgeGraph

_BASE_TS = """\
export interface Shape { area(): number }
export type Kind = "a" | "b"
export abstract class Base implements Shape {
  describe(): string { return "base" }
}
"""

_CIRCLE_TS = """\
import { Base, Shape } from "./base"

export class Circle extends Base {
  constructor(private r: number) { super() }
  area(): number { return 3.14 * this.r * this.r }
}
"""

_PLAIN_JS = """\
class Plain {
  run() { return 1 }
}
"""

_ANON_TS = """\
const Anonymous = class {
  hidden() { return 0 }
}
"""


class _TSGraphBase(unittest.TestCase):
    def setUp(self):
        try:
            import tree_sitter  # noqa: F401
            import tree_sitter_typescript  # noqa: F401
        except ImportError as exc:  # pragma: no cover - 缺件时显式跳过
            self.skipTest(f"缺可选依赖 tree-sitter（{exc.name or exc}）")
        self.proj = tempfile.mkdtemp(prefix="kg_ts_")
        db_dir = os.path.join(self.proj, ".kgdb")
        os.makedirs(db_dir, exist_ok=True)
        self.db_path = os.path.join(db_dir, "kg.db")
        self.kg = CodeKnowledgeGraph(self.proj, db_path=self.db_path)
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        try:
            self.kg.close()
        finally:
            shutil.rmtree(self.proj, ignore_errors=True)

    def _write(self, name, content):
        path = os.path.join(self.proj, name)
        os.makedirs(os.path.dirname(path) or self.proj, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return path

    def _build(self):
        analysis = CodeAnalyzer().analyze_project(self.proj, force_reanalyze=True)
        parser = AstParser(project_root=self.proj)
        ast_results = {}
        for cf in getattr(analysis, "files", []):
            ar = parser.parse(cf.file_path)
            if ar:
                ast_results[cf.file_path] = ar
        self.kg.build(analysis=analysis, ast_results=ast_results, builder="test")
        return ast_results

    def _nodes(self, ntype=None):
        sql = "SELECT id, name, props FROM nodes"
        rows = self.kg._conn.execute(sql).fetchall()
        if ntype is None:
            return [tuple(r) for r in rows]
        return [tuple(r) for r in rows if r["id"].startswith(ntype + ":")]

    def _edges(self, etype):
        return [tuple(r) for r in self.kg._conn.execute(
            "SELECT source, target FROM edges WHERE type=?", (etype,)).fetchall()]


class TSSymbolParseTest(_TSGraphBase):
    """解析层：名字/种类/方法必须取到（正例）。"""

    def test_ts_declarations_use_type_identifier_name(self):
        self._write("src/base.ts", _BASE_TS)
        ar = AstParser(project_root=self.proj).parse(
            os.path.join(self.proj, "src", "base.ts"))
        self.assertIsNotNone(ar)
        by_name = {c.name: c for c in ar.classes}
        self.assertIn("Base", by_name, "TS 类名必须取到 type_identifier，不能是 <anonymous>")
        self.assertIn("Shape", by_name)
        self.assertIn("Kind", by_name)
        self.assertNotIn("<anonymous>", by_name)
        self.assertEqual(by_name["Shape"].kind, "interface")
        self.assertEqual(by_name["Kind"].kind, "type_alias")
        self.assertEqual([m.name for m in by_name["Base"].methods], ["describe"])

    def test_js_class_name_still_identifier(self):
        """反例守卫：JS 类名走 identifier，别为了 TS 把 JS 改坏。"""
        self._write("plain.js", _PLAIN_JS)
        ar = AstParser(project_root=self.proj).parse(
            os.path.join(self.proj, "plain.js"))
        names = [c.name for c in ar.classes]
        self.assertEqual(names, ["Plain"])
        self.assertEqual([m.name for m in ar.classes[0].methods], ["run"])


class TSGraphSymbolNodesTest(_TSGraphBase):
    """建图层：类 / 方法 / 接口 / 类型别名都要有实体（正例）。"""

    def test_classes_methods_interfaces_type_aliases_enter_graph(self):
        self._write("src/base.ts", _BASE_TS)
        self._write("src/circle.ts", _CIRCLE_TS)
        self._build()
        ids = {nid for nid, _name, _props in self._nodes()}
        self.assertIn("class:src/base:Base", ids)
        self.assertIn("class:src/base:Shape", ids)
        self.assertIn("class:src/base:Kind", ids)
        self.assertIn("class:src/circle:Circle", ids)
        self.assertIn("method:src/base:Base.describe", ids)
        self.assertIn("method:src/circle:Circle.area", ids)
        self.assertIn("method:src/circle:Circle.constructor", ids)

    def test_anonymous_class_does_not_enter_graph(self):
        """反例：匿名类表达式不得以 <anonymous> 混进图谱。"""
        self._write("src/base.ts", _BASE_TS)
        self._write("src/anon.ts", _ANON_TS)
        self._build()
        names = [name for _nid, name, _props in self._nodes("class")]
        self.assertNotIn("<anonymous>", names)
        ids = {nid for nid, _name, _props in self._nodes()}
        self.assertTrue(all("<anonymous>" not in nid for nid in ids))


class TSEdgeTest(_TSGraphBase):
    """建边层：TS 必须有 IMPORTS / CONTAINS / INHERITS（正例）。"""

    def test_ts_edges_are_built(self):
        self._write("src/base.ts", _BASE_TS)
        self._write("src/circle.ts", _CIRCLE_TS)
        self._build()

        imports = set(self._edges("IMPORTS"))
        self.assertIn(("mod:src/circle", "mod:src/base"), imports,
                      "相对 import 应建 module→module 的 IMPORTS 边")

        contains = set(self._edges("CONTAINS"))
        self.assertIn(("mod:src/circle", "class:src/circle:Circle"), contains)
        self.assertIn(("mod:src/base", "class:src/base:Base"), contains)
        self.assertIn(("class:src/circle:Circle", "method:src/circle:Circle.area"),
                      contains, "类→方法必须有 CONTAINS")

        inherits = set(self._edges("INHERITS"))
        self.assertIn(("class:src/circle:Circle", "class:src/base:Base"), inherits)
        self.assertIn(("class:src/base:Base", "class:src/base:Shape"), inherits,
                      "implements 的接口同属项目内类型，应建 INHERITS")

    def test_ts_external_and_unresolved_are_not_linked(self):
        """反例：第三方/无法解析的 import 与外部基类不得造孤儿边。"""
        self._write("src/base.ts", _BASE_TS)
        self._write("src/ext.ts", """\
import { readFileSync } from "node:fs"
import { z } from "zod"
import { Nope } from "./does-not-exist"

export class Ext extends SomeExternalBase {
  read() { return 1 }
}
""")
        self._build()

        imports = set(self._edges("IMPORTS"))
        self.assertFalse(any(src == "mod:src/ext" for src, _tgt in imports),
                         "node:fs / zod / 不存在的相对路径都不应建 IMPORTS 边")
        inherits = set(self._edges("INHERITS"))
        self.assertEqual([e for e in inherits if e[0] == "class:src/ext:Ext"], [],
                         "外部基类不应建 INHERITS 边")

        # 所有边端点都必须真实存在（防悬空边）
        node_ids = {nid for nid, _name, _props in self._nodes()}
        for etype in ("IMPORTS", "CONTAINS", "INHERITS"):
            for src, tgt in self._edges(etype):
                self.assertIn(src, node_ids, f"{etype} 源节点不存在: {src}")
                self.assertIn(tgt, node_ids, f"{etype} 目标节点不存在: {tgt}")


if __name__ == "__main__":
    unittest.main()
