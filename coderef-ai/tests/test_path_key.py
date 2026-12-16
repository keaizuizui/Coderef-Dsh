# -*- coding: utf-8 -*-
"""U-71 回归：项目路径大小写 / 分隔符变体必须落到同一份派生标识。

Windows 下 `D:\\proj` 与 `d:\\proj` 是同一项目。旧实现直接
`md5(abspath(path))`，两者会得到两个哈希 → 图谱库 / 审计发现 / 状态文件
被拆成两套，`locate_kg_db` 定位不到已建图并触发 G-B 误报。
"""
import os
import sys
import tempfile
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.path_key import project_key


class ProjectKeyTest(unittest.TestCase):
    def test_separator_and_case_variants_follow_platform_normcase(self):
        """平台语义：Windows 折大小写，POSIX 不折（大小写是不同文件）。"""
        p = r"D:\CodeRef-GoodJob\Coderef-Ai-master"
        if os.name == "nt":
            self.assertEqual(project_key(p), project_key(p.lower()))
            self.assertEqual(project_key(p), project_key(p.replace("\\", "/")))
        else:
            # POSIX 区分大小写，且反斜杠只是普通文件名字符：两种变体是不同的
            # 路径。直接断言差异，而不是借 Windows 的 normcase 语义要求它们相等。
            self.assertNotEqual(project_key(p), project_key(p.lower()))
            self.assertNotEqual(project_key(p), project_key(p.replace("\\", "/")))
        # 尾部分隔符在任何平台都由 abspath/normpath 消掉。
        self.assertEqual(project_key(p), project_key(p + os.sep))

    def test_relative_path_normalized(self):
        cwd = os.getcwd()
        self.assertEqual(project_key("."), project_key(cwd))

    def test_home_tilde_expanded(self):
        """U-88：`~/proj` 必须展开为 home，而不是 <cwd>/~/proj。"""
        home = os.path.expanduser("~")
        self.assertEqual(project_key("~/proj"),
                         project_key(os.path.join(home, "proj")))


class DerivedArtifactNameTest(unittest.TestCase):
    def test_phash_follows_platform_case(self):
        from core.pr_whitelist import _phash
        if os.name == "nt":
            self.assertEqual(_phash(r"D:\proj"), _phash(r"d:\proj"))
        else:
            self.assertNotEqual(_phash(r"D:\proj"), _phash(r"d:\proj"))

    def test_memory_state_path_follows_platform_case(self):
        from core.memory_layer import memory_layer
        from core.review_strategy import review_advisor
        a = memory_layer._state_path(r"D:\proj")
        b = memory_layer._state_path(r"d:\proj")
        if os.name == "nt":
            self.assertEqual(a, b)
        else:
            self.assertNotEqual(a, b)
        sel = getattr(review_advisor, "_state_path", None)
        if sel is not None:
            if os.name == "nt":
                self.assertEqual(sel(r"D:\proj"), sel(r"d:\proj"))
            else:
                self.assertNotEqual(sel(r"D:\proj"), sel(r"d:\proj"))


class KgDbCaseVariantTest(unittest.TestCase):
    """用例分两种平台语义：大小写不敏感则同一库，敏感则必须是两套库。"""

    def _variants(self, tmp):
        """同一目录名的大小写变体：不敏感 FS 指向同一目录，POSIX 指向另一目录。"""
        lower = os.path.join(tmp, "proj")
        os.makedirs(lower, exist_ok=True)
        upper = os.path.join(tmp, "PROJ")
        return lower, upper, os.path.exists(upper)

    def test_kg_db_name_follows_filesystem_case_semantics(self):
        from core.code_knowledge_graph import CodeKnowledgeGraph
        with tempfile.TemporaryDirectory() as tmp:
            lower, upper, insensitive = self._variants(tmp)
            a = CodeKnowledgeGraph(lower).db_path
            b = CodeKnowledgeGraph(upper).db_path
            if insensitive:
                self.assertEqual(os.path.basename(a), os.path.basename(b),
                                 "大小写不敏感文件系统上，同一项目必须共用一套图谱库")
            else:
                self.assertNotEqual(os.path.basename(a), os.path.basename(b),
                                    "区分大小写的文件系统上，两条路径是不同项目，不得共用图谱库")
            self.assertTrue(os.path.isdir(os.path.dirname(a)))

    def test_locate_kg_db_follows_filesystem_case_semantics(self):
        from core.arch_audit import locate_kg_db
        from core.code_knowledge_graph import CodeKnowledgeGraph
        with tempfile.TemporaryDirectory() as tmp:
            lower, upper, insensitive = self._variants(tmp)
            kg = CodeKnowledgeGraph(lower)
            kg._init_schema()
            kg.close()
            located = locate_kg_db(upper)
            if insensitive:
                self.assertEqual(os.path.basename(located or ""),
                                 os.path.basename(kg.db_path),
                                 "大小写变体应定位到同一库")
            else:
                self.assertIsNone(located,
                                  "区分大小写的文件系统上，大小写变体不得定位到另一项目的库")


class LegacyIndexDbTest(unittest.TestCase):
    """U-92：`.coderef/index/coderef_kg_*.db` 历史库必须与现行库分目录，防误读。"""

    def test_legacy_kg_db_moved_into_legacy_dir(self):
        from core.code_knowledge_graph import CodeKnowledgeGraph
        with tempfile.TemporaryDirectory() as tmp:
            idx = os.path.join(tmp, ".coderef", "index")
            os.makedirs(idx)
            legacy = os.path.join(idx, "coderef_kg_aaaaaaaaaaaa.db")
            with open(legacy, "wb") as f:
                f.write(b"legacy")
            CodeKnowledgeGraph(tmp)
            self.assertFalse(os.path.exists(legacy))
            self.assertTrue(os.path.exists(
                os.path.join(idx, "legacy", "coderef_kg_aaaaaaaaaaaa.db")))
            # 现行库仍落在 cache/kg，不受迁移影响
            self.assertIn(os.path.join("cache", "kg"),
                          CodeKnowledgeGraph(tmp).db_path)

    def test_legacy_cache_kg_moved_current_kept(self):
        """U-92 扩展：cache/kg 旧 key 库也要归档，当前库自身不得被移动。"""
        import hashlib
        from core.code_knowledge_graph import CodeKnowledgeGraph
        with tempfile.TemporaryDirectory() as tmp:
            kgdir = os.path.join(tmp, "cache", "kg")
            os.makedirs(kgdir)
            cur = hashlib.md5(project_key(tmp).encode()).hexdigest()[:12]
            cur_db = os.path.join(kgdir, cur + ".db")
            old_db = os.path.join(kgdir, "b409b7992e01.db")
            for p in (cur_db, old_db):
                with open(p, "wb") as f:
                    f.write(b"x")
            CodeKnowledgeGraph(tmp)
            self.assertTrue(os.path.exists(cur_db))
            self.assertFalse(os.path.exists(old_db))
            self.assertTrue(os.path.exists(
                os.path.join(kgdir, "legacy", "b409b7992e01.db")))


    def test_canonical_db_protected_when_db_path_points_legacy(self):
        """显式 db_path 指向旧库时，默认落点的现行库不能被迁移。"""
        import hashlib
        from core.code_knowledge_graph import CodeKnowledgeGraph
        with tempfile.TemporaryDirectory() as tmp:
            kgdir = os.path.join(tmp, "cache", "kg")
            os.makedirs(kgdir)
            cur = hashlib.md5(project_key(tmp).encode()).hexdigest()[:12]
            canonical = os.path.join(kgdir, cur + ".db")
            legacy = os.path.join(kgdir, "b409b7992e01.db")
            for p in (canonical, legacy):
                with open(p, "wb") as f:
                    f.write(b"x")
            CodeKnowledgeGraph(tmp, db_path=legacy)
            self.assertTrue(os.path.exists(canonical))
            self.assertTrue(os.path.exists(legacy))


class UpgradeNoteTest(unittest.TestCase):
    def test_version_carries_one_line_upgrade_sentence(self):
        """用户规模小，不做自动迁移：version 直接给一句可转告编程 AI 的话。"""
        import json
        from core.mcp_server import _version
        out = json.loads(_version({}))
        line = (out.get("upgrade_note") or {}).get("tell_your_ai", "")
        self.assertIn("5.21.18", line)
        self.assertIn("coderef_audit", line)
        self.assertIn("coderef_operation_memory(action=sync", line)


class KgStatsHonestyTest(unittest.TestCase):
    def test_full_build_returns_db_counts(self):
        """全量构建返回的 nodes/edges 必须是落库真值，不能用内存累加器。"""
        from unittest import mock
        from core.code_knowledge_graph import CodeKnowledgeGraph
        with tempfile.TemporaryDirectory() as tmp:
            kg = CodeKnowledgeGraph(tmp)
            kg._init_schema()

            def _fake(analysis, stats, only):
                stats["nodes"] += 99
                stats["edges"] += 99

            with mock.patch.object(kg, "_build_from_analysis", side_effect=_fake):
                out = kg.build(analysis=object())
            self.assertEqual(out["nodes"], 0)
            self.assertEqual(out["edges"], 0)
            kg.close()


if __name__ == "__main__":
    unittest.main()
