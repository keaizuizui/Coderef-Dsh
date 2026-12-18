# -*- coding: utf-8 -*-
"""TS/JS 符号进图测试（P0 图谱事实）。

实际问题：tree-sitter 给 TS 类名的节点类型是 `type_identifier`，而 `_class_from`
只认 `identifier`，类名全部退化成 `<anonymous>` 后被建图跳过（zod 37 个类全丢）。
同时方法节点此前因为「没有 parent_class」被 `_register_ast_symbols` 整体跳过。
本文件锁住：类 / 抽象类 / 接口 / 类型别名 / 方法都必须进图，且匿名声明不得混入。
"""

import json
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

_ARROW_TS = """\
export const foo = () => 1
const api = { ping: () => 2 }
export default () => 3
const arr = [1].map(x => x)
export function useFoo() { return foo() }
export function usePing() { return api.ping() }
"""

_ARROW_EXPORT = """\
export const shared = () => 1
"""

_ARROW_IMPORT = """\
import { shared } from "./shared"
export function viaImport() { return shared() }
"""

# 链式临时对象：express.Router() / new Router() / app.route().get() / require 绑定
# 都算路由注册点；Promise.all()/arr.filter() 这类集合链式调用必须判负。
_CHAIN_ROUTE_TS = """\
export const onChain = () => 1
export const onNew = () => 2
export const onRoute = () => 3
export const onAlias = () => 4
export const onArr = () => 5
export const onPromise = () => 6

express.Router().get("/a", onChain)
new Router().post("/b", onNew)
app.route("/c").get(onRoute)
const svc = require("express")()
svc.put("/d", onAlias)

const arr = [1]
arr.filter(Boolean).get(onArr)
Promise.all([1]).get(onPromise)
"""

# 函数体局部命名箭头：名字带父作用域限定；闭包内引用可解析；匿名回调不入图。
_LOCAL_ARROW_TS = """\
export function outer() {
  const helper = () => 1
  const inner = () => helper()
  return inner()
}

export function other() {
  const inner = () => 2
  return inner()
}

export function usesCallback() {
  return [1].map(x => x)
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


class TSArrowFunctionTest(_TSGraphBase):
    """顶层箭头函数：有名进图、匿名回调不进图、调用边连得上（P0 事实）。"""

    def test_named_arrows_are_parsed_and_anonymous_callbacks_are_not(self):
        """正例：声明名/对象属性/default 兜底；反例：map 匿名回调不冒充函数实体。"""
        self._write("src/arrow.ts", _ARROW_TS)
        ar = AstParser(project_root=self.proj).parse(
            os.path.join(self.proj, "src", "arrow.ts"))
        self.assertIsNotNone(ar)
        funcs = {f.name: f for f in ar.functions}
        self.assertEqual(
            sorted(funcs), ["default", "foo", "ping", "useFoo", "usePing"],
            f"顶层箭头函数名单不符：{sorted(funcs)}")
        self.assertNotIn("arr", funcs, "arr.map(x => x) 的匿名回调不得借外层变量名入图")
        self.assertEqual(funcs["ping"].object_host, "api")
        self.assertTrue(funcs["foo"].exported)
        self.assertTrue(funcs["default"].exported)

    def test_named_arrows_enter_graph_and_calls_resolve(self):
        self._write("src/arrow.ts", _ARROW_TS)
        self._build()
        ids = {nid for nid, _name, _props in self._nodes()}
        for nid in ("func:src/arrow:foo", "func:src/arrow:ping",
                    "func:src/arrow:default"):
            self.assertIn(nid, ids)
        self.assertNotIn("<anonymous>", [name for _nid, name, _p in self._nodes()])
        calls = set(self._edges("CALLS"))
        self.assertIn(("func:src/arrow:useFoo", "func:src/arrow:foo"), calls)
        self.assertIn(("func:src/arrow:usePing", "func:src/arrow:ping"), calls,
                      "obj.foo() 必须按宿主对象连到对象属性箭头")

    def test_exported_arrow_resolves_across_modules(self):
        self._write("src/shared.ts", _ARROW_EXPORT)
        self._write("src/importer.ts", _ARROW_IMPORT)
        self._build()
        calls = set(self._edges("CALLS"))
        self.assertIn(("func:src/importer:viaImport", "func:src/shared:shared"),
                      calls, "export 后的跨模块调用要连到箭头函数实体")

    def test_arrow_graph_has_no_dangling_edges(self):
        self._write("src/arrow.ts", _ARROW_TS)
        self._write("src/shared.ts", _ARROW_EXPORT)
        self._write("src/importer.ts", _ARROW_IMPORT)
        self._build()
        node_ids = {nid for nid, _name, _props in self._nodes()}
        for etype in ("IMPORTS", "CONTAINS", "INHERITS", "CALLS"):
            for src, tgt in self._edges(etype):
                self.assertIn(src, node_ids, f"{etype} 源节点不存在: {src}")
                self.assertIn(tgt, node_ids, f"{etype} 目标节点不存在: {tgt}")

    def test_registration_and_export_props_enter_graph(self):
        """路由注册 / 导出 API 的事实要落到节点 props，供候选入口识别读取。"""
        self._write("src/api.ts", """\
export const handler = () => 1
app.get("/x", handler)
""")
        self._build()
        rows = [tuple(r) for r in self.kg._conn.execute(
            "SELECT props FROM nodes WHERE id='func:src/api:handler'").fetchall()]
        self.assertEqual(len(rows), 1, "注册式处理函数必须进图")
        props = json.loads(rows[0][0])
        self.assertEqual(props.get("registrations"), ["route"])
        self.assertTrue(props.get("exported"))


class TSChainRegistrationTest(_TSGraphBase):
    """链式临时对象的路由注册点：按调用链推断接收者类型，而不是只认固定名字。"""

    def test_chained_temp_objects_register_routes(self):
        """正例：Router()/new Router()/app.route().get()/require 绑定都登记。"""
        self._write("src/chain.ts", _CHAIN_ROUTE_TS)
        ar = AstParser(project_root=self.proj).parse(
            os.path.join(self.proj, "src", "chain.ts"))
        self.assertIsNotNone(ar)
        regs = {f.name: f.registrations for f in ar.functions}
        for name in ("onChain", "onNew", "onRoute", "onAlias"):
            self.assertEqual(regs.get(name), ["route"],
                             f"{name} 应由链式临时对象的注册调用登记为路由处理函数")

    def test_collection_and_promise_chains_are_not_routes(self):
        """反例：Promise.all()/arr.filter() 的链式调用不得误判成路由注册。"""
        self._write("src/chain.ts", _CHAIN_ROUTE_TS)
        ar = AstParser(project_root=self.proj).parse(
            os.path.join(self.proj, "src", "chain.ts"))
        regs = {f.name: f.registrations for f in ar.functions}
        for name in ("onArr", "onPromise"):
            self.assertEqual(regs.get(name, []), [],
                             f"{name} 不是路由处理函数，不能登记 registrations")

    def test_chain_registrations_land_in_graph_props(self):
        self._write("src/chain.ts", _CHAIN_ROUTE_TS)
        self._build()
        for name in ("onChain", "onNew", "onRoute", "onAlias"):
            rows = [tuple(r) for r in self.kg._conn.execute(
                "SELECT props FROM nodes WHERE id=?", (f"func:src/chain:{name}",)
            ).fetchall()]
            self.assertEqual(len(rows), 1, f"{name} 必须进图")
            props = json.loads(rows[0][0])
            self.assertEqual(props.get("registrations"), ["route"],
                             f"{name} 的注册事实必须落到节点 props")
        for name in ("onArr", "onPromise"):
            rows = [tuple(r) for r in self.kg._conn.execute(
                "SELECT props FROM nodes WHERE id=?", (f"func:src/chain:{name}",)
            ).fetchall()]
            self.assertEqual(len(rows), 1)
            self.assertNotIn("registrations", json.loads(rows[0][0]),
                             f"{name} 不得带注册标记")


class TSLocalArrowTest(_TSGraphBase):
    """函数体内的局部命名箭头：带作用域限定进图，调用按词法作用域解析。"""

    def test_local_arrows_are_named_with_parent_scope(self):
        """正例：outer.inner / outer.helper / other.inner；反例：map 匿名回调不冒充函数。"""
        self._write("src/local.ts", _LOCAL_ARROW_TS)
        ar = AstParser(project_root=self.proj).parse(
            os.path.join(self.proj, "src", "local.ts"))
        self.assertIsNotNone(ar)
        names = sorted(f.name for f in ar.functions)
        self.assertEqual(
            names, ["other", "other.inner", "outer", "outer.helper",
                    "outer.inner", "usesCallback"],
            f"局部箭头名单不符：{names}")
        self.assertNotIn("x", names, "arr.map(x => x) 的匿名回调不得入图")

    def test_local_arrows_enter_graph_and_calls_resolve_by_scope(self):
        self._write("src/local.ts", _LOCAL_ARROW_TS)
        self._build()
        ids = {nid for nid, _name, _props in self._nodes()}
        for nid in ("func:src/local:outer.inner",
                    "func:src/local:outer.helper",
                    "func:src/local:other.inner"):
            self.assertIn(nid, ids)
        calls = set(self._edges("CALLS"))
        self.assertIn(("func:src/local:outer", "func:src/local:outer.inner"), calls,
                      "外层函数里的 inner() 必须连到本作用域的局部箭头")
        self.assertIn(("func:src/local:other", "func:src/local:other.inner"), calls,
                      "other 里的 inner() 必须连到 other.inner")
        self.assertIn(("func:src/local:outer.inner", "func:src/local:outer.helper"),
                      calls, "闭包内的 helper() 应命中外层作用域的局部箭头")
        self.assertNotIn(("func:src/local:other", "func:src/local:outer.inner"), calls,
                         "跨作用域不得误连到别的函数的同名局部箭头")
        self.assertNotIn(("func:src/local:outer", "func:src/local:other.inner"), calls)

    def test_local_arrow_graph_has_no_dangling_or_anonymous(self):
        self._write("src/local.ts", _LOCAL_ARROW_TS)
        self._build()
        node_ids = {nid for nid, _name, _props in self._nodes()}
        self.assertNotIn("<anonymous>", [name for _nid, name, _p in self._nodes()])
        for etype in ("IMPORTS", "CONTAINS", "INHERITS", "CALLS"):
            for src, tgt in self._edges(etype):
                self.assertIn(src, node_ids, f"{etype} 源节点不存在: {src}")
                self.assertIn(tgt, node_ids, f"{etype} 目标节点不存在: {tgt}")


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
