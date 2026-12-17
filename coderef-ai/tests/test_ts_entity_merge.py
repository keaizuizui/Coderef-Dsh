# -*- coding: utf-8 -*-
"""TS 同名类型声明不得被 `class:<模块>:<名>` 合并（P0 图谱事实）。

实测问题：zod 517 个文件里 AST 算出 1778 份类型声明，图谱只落 1636 个
class 节点 —— 同一文件里 namespace 内外的同名类型/声明合并共用同一个 id，
被 INSERT OR REPLACE 覆盖，142 份声明在图里消失。

正例 = 同名同文件声明各自成为独立节点（名字仍可读，id 带 kind/行号区分）；
反例 = 唯一名保持原 id、Python 类 id 口径不变，且不产生匿名节点/悬空边。
"""

import os
import shutil
import tempfile
import unittest

from core.ast_parser import AstParser
from core.code_analyzer import CodeAnalyzer
from core.code_knowledge_graph import CodeKnowledgeGraph

_DUP_TS = """\
export interface Box { a: string }

export namespace Inner {
  export interface Box { b: number }
  export interface Box { c: boolean }
}

export type Box = string

export namespace Scope {
  export class Worker {
    run(): number { return 1 }
  }
}

export class Worker {
  run(): number { return 2 }
}
"""

_PY = """\
class Widget:
    def draw(self):
        return 1
"""

_OVERLOAD_TS = """\
export class JSONSchemaGenerator {
  get counter(): number { return 1 }
  set counter(value: number) {}
  "~validate"(data: unknown): void {}
  other(): void {}
}
"""


class TSSameNameEntityTest(unittest.TestCase):
    def setUp(self):
        try:
            import tree_sitter  # noqa: F401
            import tree_sitter_typescript  # noqa: F401
        except ImportError as exc:  # pragma: no cover - 缺件时显式跳过
            self.skipTest(f"缺可选依赖 tree-sitter（{exc.name or exc}）")
        self.proj = tempfile.mkdtemp(prefix="kg_dup_")
        os.makedirs(os.path.join(self.proj, ".kgdb"), exist_ok=True)
        self.kg = CodeKnowledgeGraph(
            self.proj, db_path=os.path.join(self.proj, ".kgdb", "kg.db"))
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

    def _rows(self, sql, params=()):
        return [tuple(r) for r in self.kg._conn.execute(sql, params).fetchall()]

    def test_same_name_declarations_are_kept_apart(self):
        """正例：同文件同名 interface/type/class 各自成节点，方法 id 不互撞。"""
        self._write("src/dup.ts", _DUP_TS)
        ast_results = self._build()
        decls = [c for ar in ast_results.values() for c in ar.classes
                 if c.name and c.name != "<anonymous>"]
        self.assertEqual(len(decls), 6, "AST 应解析出 6 份类型声明")

        class_rows = self._rows(
            "SELECT id, name FROM nodes WHERE type='class' ORDER BY id")
        self.assertEqual(len(class_rows), len(decls),
                         f"每份声明都必须有独立节点：{class_rows}")
        self.assertEqual([r[1] for r in class_rows], ["Box"] * 4 + ["Worker"] * 2)
        self.assertEqual(len({r[0] for r in class_rows}), len(class_rows),
                         "同名声明的节点 id 不能重复")

        box_ids = [r[0] for r in class_rows if r[1] == "Box"]
        self.assertEqual(len([i for i in box_ids if "#interface@" in i]), 3)
        self.assertEqual(len([i for i in box_ids if "#type_alias@" in i]), 1)

        # 两个同名 Worker 各有 run 方法，方法节点也必须分开且都有 CONTAINS 边。
        methods = self._rows(
            "SELECT id, name FROM nodes WHERE type='method' AND name='Worker.run'")
        self.assertEqual(len(methods), 2, methods)
        contains = self._rows(
            "SELECT source, target FROM edges WHERE type='CONTAINS'")
        for cid, _name in [r for r in class_rows if r[1] == "Worker"]:
            self.assertTrue(any(src == cid and tgt.startswith("method:") and
                                tgt.endswith(".run") for src, tgt in contains),
                            f"{cid} 缺少到 run 方法的 CONTAINS 边")

        self.assertEqual(
            self._rows("SELECT COUNT(*) FROM nodes WHERE name='<anonymous>'")[0][0], 0)
        dangling = self._rows(
            "SELECT COUNT(*) FROM edges WHERE source NOT IN (SELECT id FROM nodes) "
            "OR target NOT IN (SELECT id FROM nodes)")[0][0]
        self.assertEqual(dangling, 0, "去歧义后的 id 不得产生悬空边")

    def test_unique_names_and_python_ids_unchanged(self):
        """反例：唯一名不加后缀；Python 类 id 仍为 class:<模块>:<类名>。"""
        self._write("src/base.ts", "export interface Shape { area(): number }\n")
        self._write("pkg/mod.py", _PY)
        self._build()
        ids = {r[0] for r in self._rows("SELECT id FROM nodes WHERE type='class'")}
        self.assertIn("class:src/base:Shape", ids)
        self.assertIn("class:pkg/mod:Widget", ids)
        self.assertFalse(any("#" in i for i in ids), f"唯一名不应带作用域后缀：{ids}")

    def test_ts_same_name_methods_are_kept_apart(self):
        """正例：同名方法（getter/setter 这类成对声明）各自成节点，不再互相覆盖。

        zod 实测：解析层 288 条 method 声明，建图只落 286 个节点——
        `JSONSchemaGenerator.counter` 的 getter/setter 共用
        `method:<模块>:<类>.counter` 一个 id，被 INSERT OR REPLACE 覆盖。
        """
        self._write("src/overload.ts", _OVERLOAD_TS)
        self._build()
        methods = self._rows(
            "SELECT id, name, start_line FROM nodes WHERE type='method' ORDER BY start_line")
        # getter + setter + 字符串键方法 + other() = 4 份声明，必须 4 个节点。
        self.assertEqual(len(methods), 4, methods)
        self.assertEqual(len({r[0] for r in methods}), len(methods), "方法 id 不能重复")
        counter = [r for r in methods if r[1] == "JSONSchemaGenerator.counter"]
        self.assertEqual(len(counter), 2, counter)
        self.assertEqual([r[2] for r in counter], [2, 3])
        self.assertTrue(all("#@%d" % line in r[0] for r, line in zip(counter, (2, 3))),
                        "同名方法 id 应带起始行区分")
        self.assertIn("JSONSchemaGenerator.~validate", {r[1] for r in methods},
                      "字符串键方法必须取到名字，不能退化成 <anonymous> 被跳过")
        other = [r for r in methods if r[1] == "JSONSchemaGenerator.other"]
        self.assertEqual([r[0] for r in other], ["method:src/overload:JSONSchemaGenerator.other"],
                         "唯一名方法 id 不应带后缀")

        contains = self._rows("SELECT source, target FROM edges WHERE type='CONTAINS'")
        class_id = "class:src/overload:JSONSchemaGenerator"
        for mid, _name, _line in methods:
            self.assertIn((class_id, mid), contains, f"{mid} 缺少类→方法的 CONTAINS 边")
        self.assertEqual(
            self._rows("SELECT COUNT(*) FROM nodes WHERE name='<anonymous>'")[0][0], 0)
        self.assertEqual(
            self._rows("SELECT COUNT(*) FROM edges WHERE source NOT IN (SELECT id FROM nodes) "
                       "OR target NOT IN (SELECT id FROM nodes)")[0][0], 0,
            "重载去歧义不得产生悬空边")


if __name__ == "__main__":
    unittest.main()
