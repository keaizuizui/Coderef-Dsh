# -*- coding: utf-8 -*-
"""知识图谱符号节点补建测试。

背景：CodeAnalyzer 只提取 Python 的函数/类，JS/TS 项目因此只有 module 节点，
CALLS 建边前 `_node_exists(callee_id)` 校验全部失败，图谱零条边。
`_build_from_ast` 的 `_register_ast_symbols` 负责用 AST 结果补建缺失的
function/class 节点（id 约定与结构分析路径一致）。
"""

import os
import shutil
import tempfile
import unittest

from core.ast_parser import AstParser
from core.code_analyzer import CodeAnalyzer
from core.code_knowledge_graph import CodeKnowledgeGraph, _module_key

_A_JS = """\
import { greet } from './b.js'

export function run(name) {
  return greet(name)
}
"""

_B_JS = """\
export function greet(name) {
  return `hi ${name}`
}

export function shout(name) {
  return greet(name).toUpperCase()
}
"""


class KGSymbolNodesTest(unittest.TestCase):
    def setUp(self):
        # 这组用例验的是「JS/TS 符号节点能否从 AST 结果补建」，前提是本机装了
        # tree-sitter（可选依赖）。没装时 AST 解析器为空，补建逻辑根本不会触发——
        # 那不是代码回归，是缺件。按项目既有原则**显式 SKIP 并说明缺什么**，
        # 不让它红着（红着会被当成本次改动引入的缺陷），也不让它假绿。
        try:
            import tree_sitter  # noqa: F401
            import tree_sitter_javascript  # noqa: F401
        except ImportError as exc:
            self.skipTest(
                f"缺可选依赖 tree-sitter（{exc.name or exc}），"
                "JS 符号补建无从触发；装 tree_sitter + tree_sitter_javascript 后本条自动恢复",
            )
        self.proj = tempfile.mkdtemp(prefix="kg_symbols_")
        self._write("a.js", _A_JS)
        self._write("b.js", _B_JS)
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
        self.assertIn(os.path.join(self.proj, "a.js"),
                      {os.path.abspath(p) for p in ast_results},
                      "a.js 必须被 AST 解析到")
        stats = self.kg.build(analysis=analysis, ast_results=ast_results,
                              builder="test")
        return stats, ast_results

    def test_js_cross_file_call_creates_edge(self):
        """a.js 调 b.js 导出的函数 → 至少一条跨文件 CALLS 边。"""
        self._build()
        s = self.kg.get_stats()
        self.assertGreater(s["edge_count"], 0, "补建符号节点后应出现调用边")
        self.assertGreater(s["node_types"].get("function", 0), 0,
                           "应存在 function 节点")
        self.assertGreater(s["calls"], 0, "CALLS 边数应 > 0")

        key = _module_key(self.proj, os.path.join(self.proj, "a.js"))
        self.assertEqual(key, "a")
        callees = self.kg.query_callees("run")
        names = {n.name for n in callees.nodes}
        self.assertIn("greet", names, "run 应调用 b.js 的 greet")
        # 边必须真的跨模块，而不是退化成同文件自环
        row = self.kg._conn.execute(
            """SELECT e.source, e.target FROM edges e
               JOIN nodes t ON t.id = e.target
               WHERE e.type='CALLS' AND t.name='greet'
               AND e.source LIKE 'func:a:%'""").fetchone()
        self.assertIsNotNone(row)
        self.assertTrue(row["target"].startswith("func:b:"),
                        "greet 应落在 b 模块")

    def test_rebuild_is_idempotent(self):
        """重复构建不产生重复节点/边。"""
        stats1, _ = self._build()
        s1 = self.kg.get_stats()
        stats2, _ = self._build()
        s2 = self.kg.get_stats()
        self.assertEqual(s1["node_count"], s2["node_count"])
        self.assertEqual(s1["edge_count"], s2["edge_count"])
        self.assertEqual(stats1["nodes"], stats2["nodes"])

        # 同一 id 只允许一行（nodes.id 是主键，这里再显式验证）
        dup = self.kg._conn.execute(
            "SELECT id, COUNT(*) c FROM nodes GROUP BY id HAVING c > 1"
        ).fetchall()
        self.assertEqual(dup, [], "不得存在重复节点 id")
        # 同名函数节点在 a.js 中仍只有一条
        cnt = self.kg._conn.execute(
            "SELECT COUNT(*) FROM nodes WHERE id='func:a:run'").fetchone()[0]
        self.assertEqual(cnt, 1)

    def test_existing_node_not_overwritten(self):
        """已存在的 function 节点不被 AST 补建覆盖。"""
        _, ast_results = self._build()
        nid = "func:a:run"
        before = self.kg._conn.execute(
            "SELECT name, file_path, start_line, props FROM nodes WHERE id=?",
            (nid,)).fetchone()
        self.assertIsNotNone(before)
        total_before = self.kg.get_stats()["node_count"]

        # 打标记后再次补建：存在即跳过，不得覆盖字段
        self.kg._conn.execute(
            "UPDATE nodes SET start_line=999, props=? WHERE id=?",
            ('{"marker": "keep"}', nid))
        self.kg._conn.commit()
        added = self.kg._register_ast_symbols(ast_results)
        self.kg._conn.commit()

        self.assertEqual(added, 0, "节点均已存在时不应新增")
        after = self.kg._conn.execute(
            "SELECT start_line, props FROM nodes WHERE id=?", (nid,)).fetchone()
        self.assertEqual(after["start_line"], 999)
        self.assertEqual(after["props"], '{"marker": "keep"}')
        self.assertEqual(self.kg.get_stats()["node_count"], total_before)


if __name__ == "__main__":
    unittest.main()
