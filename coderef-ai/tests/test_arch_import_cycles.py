# -*- coding: utf-8 -*-
"""架构环检测必须同时消费 CALLS 与 IMPORTS 边（issue #6）。

旧口径只读 CALLS：26 个模块纯 import 成环时 calls_edges=0，arch_audit 报 0 环、
health 10.0「优秀」，整张导入图漏报。本组用例钉住正反例：

  - 26 模块纯 import 环 → import_cycles=1 / size=26 / 健康度不再 10.0；
  - 删一条 import → 0；
  - 两模块互调 → call_cycles=1 / size=2；
  - 同一对模块 import+call → 去重为一条并标 kind=import+call；
  - 函数内延迟 import 不进 import_cycles（保住 test_precision_lazy_import.py）；
  - TYPE_CHECKING 归 type_only 默认不计；
  - test/ 与白名单目录排除；
  - __init__ 纯再导出不虚增环。
"""

import os
import shutil
import tempfile
import unittest

from core.arch_audit import audit
from core.ast_parser import AstParser
from core.code_analyzer import CodeAnalyzer
from core.code_knowledge_graph import CodeKnowledgeGraph


class _ProjectCase(unittest.TestCase):
    def setUp(self):
        self.proj = tempfile.mkdtemp(prefix="arch_import_cycle_")
        self.addCleanup(shutil.rmtree, self.proj, ignore_errors=True)
        self.db = os.path.join(self.proj, ".kg", "kg.db")

    def write(self, rel, content):
        path = os.path.join(self.proj, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return path

    def build(self):
        analysis = CodeAnalyzer().analyze_project(self.proj, force_reanalyze=True)
        parser = AstParser(project_root=self.proj)
        asts = {}
        for cf in analysis.files:
            ar = parser.parse(cf.file_path)
            if ar:
                asts[cf.file_path] = ar
        kg = CodeKnowledgeGraph(self.proj, db_path=self.db)
        self.addCleanup(kg.close)
        kg.build(analysis=analysis, ast_results=asts, builder="test")
        return audit(self.proj, db_path=self.db)

    def import_edges(self):
        import sqlite3
        con = sqlite3.connect(self.db)
        try:
            return {(r[0], r[1]) for r in con.execute(
                "SELECT source,target FROM edges WHERE type='IMPORTS'")}
        finally:
            con.close()


class ImportCycleTest(_ProjectCase):
    def test_26_module_pure_import_cycle_is_reported(self):
        n = 26
        for i in range(n):
            j = (i + 1) % n
            self.write(f"m{i}.py",
                       f"from m{j} import f{j}\n\n\ndef f{i}():\n    return {i}\n")
        result = self.build()

        self.assertEqual(result["graph_stats"]["calls_edges"], 0,
                         "纯 import 环不应有 CALLS 边，这正是旧口径漏报的形状")
        self.assertEqual(result["graph_stats"]["imports_edges"], n)
        self.assertEqual(len(result["import_cycles"]), 1)
        self.assertEqual(len(result["call_cycles"]), 0)
        self.assertEqual(len(result["cycles"]), 1)
        detail = result["cycle_details"][0]
        self.assertEqual(detail["kind"], "import")
        self.assertEqual(detail["size"], n)
        self.assertTrue(detail["hint_large_scc"])
        self.assertEqual(set(detail["modules"]), {f"m{i}" for i in range(n)})
        self.assertEqual(len(detail["min_cycle"]), n + 1)
        self.assertLess(result["summary"]["health"], 10.0)
        self.assertNotEqual(result["summary"]["health_label"], "优秀")
        self.assertEqual(result["summary"]["import_cycles"], 1)

    def test_removing_one_import_breaks_cycle(self):
        n = 5
        for i in range(n):
            j = (i + 1) % n
            self.write(f"m{i}.py",
                       f"from m{j} import f{j}\n\n\ndef f{i}():\n    return {i}\n")
        broken = self.build()
        self.assertEqual(len(broken["import_cycles"]), 1)

        # 删掉 m2 → m3 的 import：环断开
        self.write("m2.py", "def f2():\n    return 2\n")
        result = self.build()
        self.assertEqual(len(result["import_cycles"]), 0)
        self.assertEqual(result["cycle_details"], [])
        self.assertEqual(result["summary"]["health"], 10.0)


class CallCycleTest(_ProjectCase):
    def test_two_module_mutual_calls_detected(self):
        # Go 的跨文件调用不产生 IMPORTS 边，用来单独验证 CALLS 图路径。
        self.write("a.go", "package main\n\nfunc A() {\n    B()\n}\n")
        self.write("b.go", "package main\n\nfunc B() {\n    A()\n}\n")
        result = self.build()

        self.assertEqual(len(result["call_cycles"]), 1)
        self.assertEqual(len(result["import_cycles"]), 0)
        detail = result["cycle_details"][0]
        self.assertEqual(detail["kind"], "call")
        self.assertEqual(detail["size"], 2)
        self.assertEqual(set(detail["modules"]), {"a", "b"})


class DedupImportAndCallTest(_ProjectCase):
    def test_same_pair_import_and_call_is_deduped(self):
        self.write("a.py", "from b import g\n\n\ndef f():\n    return g()\n")
        self.write("b.py", "from a import f\n\n\ndef g():\n    return f()\n")
        result = self.build()

        self.assertEqual(len(result["import_cycles"]), 1)
        self.assertEqual(len(result["call_cycles"]), 1)
        self.assertEqual(len(result["cycles"]), 1, "同一对模块不能重复计两条环")
        detail = result["cycle_details"][0]
        self.assertEqual(detail["kind"], "import+call")
        self.assertEqual(detail["size"], 2)


class DeferredImportTest(_ProjectCase):
    def _files(self):
        self.write("a.py",
                   "def f():\n    from b import g\n    return g()\n")
        self.write("b.py", "from a import f\n\n\ndef g():\n    return f()\n")

    def test_lazy_import_not_in_import_cycles_but_annotated(self):
        self._files()
        result = self.build()

        self.assertEqual(len(result["import_cycles"]), 0,
                         "函数内延迟导入不是模块导入期依赖")
        self.assertIn("a", result["deferred_import_refs"])
        self.assertIn("b", result["deferred_import_refs"]["a"])

    def test_include_deferred_opts_into_cycle_detection(self):
        self._files()
        self.build()
        result = audit(self.proj, db_path=self.db, include_deferred=True)

        self.assertEqual(len(result["import_cycles"]), 1)
        self.assertIn("import", result["cycle_details"][0]["kind"])


class ExclusionTest(_ProjectCase):
    def test_type_checking_is_not_a_runtime_import(self):
        self.write(
            "a.py",
            "from typing import TYPE_CHECKING\n"
            "if TYPE_CHECKING:\n"
            "    from b import X\n\n\n"
            "def f():\n    return 1\n")
        self.write("b.py", "from a import f\n\n\nclass X:\n    pass\n")
        result = self.build()

        self.assertEqual(len(result["import_cycles"]), 0)
        self.assertNotIn(("mod:a", "mod:b"), self.import_edges())

    def test_test_dir_and_whitelist_are_excluded(self):
        self.write("test/a.py", "from test.b import g\n\n\ndef f():\n    return g()\n")
        self.write("test/b.py", "from test.a import f\n\n\ndef g():\n    return f()\n")
        self.write("backup/a.py", "from backup.b import g\n\n\ndef f():\n    return g()\n")
        self.write("backup/b.py", "from backup.a import f\n\n\ndef g():\n    return f()\n")
        self.write("src/x.py", "def x():\n    return 1\n")

        self.build()
        result = audit(self.proj, db_path=self.db, exclude_dirs=["backup"])
        self.assertEqual(len(result["import_cycles"]), 0)
        self.assertEqual(len(result["call_cycles"]), 0)


class PureInitReexportTest(_ProjectCase):
    def test_pure_init_reexport_does_not_create_cycle(self):
        self.write("pkg/__init__.py", "from pkg.a import A\n")
        self.write("pkg/a.py", "import pkg.__init__\n\n\nclass A:\n    pass\n")
        result = self.build()

        # 原始图谱里两条 IMPORTS 都在；环检测应只保留 a → __init__，不把
        # 「包再导出 + 子模块 import 包」误报成导入期环。
        self.assertIn(("mod:pkg/__init__", "mod:pkg/a"), self.import_edges())
        self.assertIn(("mod:pkg/a", "mod:pkg/__init__"), self.import_edges())
        self.assertEqual(len(result["import_cycles"]), 0)


if __name__ == "__main__":
    unittest.main()
