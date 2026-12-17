# -*- coding: utf-8 -*-
"""入口搜索召回：确定性排序 + 测试/示例符号在截断前剔除。

实测问题：`search` 只有 LIMIT、没有 ORDER BY，测试里的同名符号占满名额，
flask 的 cli.main 被挤出候选，只剩少数入口。这里锁住：
  正例 = 20 个测试 main 不会挤掉生产 main，且两次查询顺序一致；
  反例 = 名字/路径只是含 main 的正常代码（contest）不被误当测试剔除。
"""

import os
import shutil
import tempfile
import unittest

from core.code_knowledge_graph import CodeKnowledgeGraph, KGNode


class SearchRecallTest(unittest.TestCase):
    def setUp(self):
        self.proj = tempfile.mkdtemp(prefix="kg_search_")
        os.makedirs(os.path.join(self.proj, ".kgdb"), exist_ok=True)
        self.kg = CodeKnowledgeGraph(
            self.proj, db_path=os.path.join(self.proj, ".kgdb", "kg.db"))
        self.kg.build(builder="test")
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        try:
            self.kg.close()
        finally:
            shutil.rmtree(self.proj, ignore_errors=True)

    def _add(self, nid, name, path, line, ntype="function"):
        self.kg._upsert_node(KGNode(
            id=nid, type=ntype, name=name,
            file_path=os.path.join(self.proj, path), start_line=line))

    def _ids(self, result):
        return [n.id for n in result.nodes]

    def test_tests_do_not_fill_the_limit(self):
        """正例：20 条测试 main 先被剔除，生产 main 仍能召回。"""
        for i in range(20):
            self._add(f"func:tests/test_{i}:main", "main",
                      f"tests/test_{i}.py", i + 1)
        self._add("func:src/cli:main", "main", "src/cli.py", 100)
        self._add("func:examples/demo:main", "main", "examples/demo.py", 5)

        first = self.kg.search("main", 20)
        second = self.kg.search("main", 20)
        self.assertEqual(self._ids(first), self._ids(second),
                         "同一图谱两次搜索必须给出同一顺序")
        self.assertEqual(self._ids(first), ["func:src/cli:main"],
                         f"测试/示例符号不应占用名额：{self._ids(first)}")
        self.assertEqual(first.total, 1)

    def test_normal_path_containing_keyword_is_not_noise(self):
        """反例：contest 这类正常目录不是测试目录，不能被误剔除。"""
        self._add("func:src/contest/main:main", "main",
                  "src/contest/main.py", 10)
        got = self._ids(self.kg.search("main", 20))
        self.assertIn("func:src/contest/main:main", got)

    def test_order_is_stable_and_purposeful(self):
        """正例：精确名优先，其次按类型/文件/行号排序。"""
        self._add("func:z/late:domain_main", "domain_main", "z/late.py", 9)
        self._add("func:b/two:main", "main", "b/two.py", 20)
        self._add("func:a/one:main", "main", "a/one.py", 30)
        self._add("class:c/cls:MainApp", "MainApp", "c/cls.py", 1, "class")
        got = self._ids(self.kg.search("main", 20))
        self.assertEqual(got, [
            "func:a/one:main", "func:b/two:main",
            "class:c/cls:MainApp", "func:z/late:domain_main",
        ], f"排序不符合约定：{got}")


if __name__ == "__main__":
    unittest.main()
