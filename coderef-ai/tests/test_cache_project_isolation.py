# -*- coding: utf-8 -*-
"""硬编码白名单的项目绑定回归：全局单例不得把 A 项目规则用于 B 项目。"""
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from core.cache_manager import (
    CacheManager,
    AnalysisWhitelistEntry,
    NamingExemptionEntry,
    SecurityWhitelistEntry,
)


class CacheProjectIsolationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.project_a = str(self.root / "project_a")
        self.project_b = str(self.root / "project_b")
        os.makedirs(self.project_a)
        os.makedirs(self.project_b)
        self.cache = object.__new__(CacheManager)
        self.cache._initialized = False
        with mock.patch("core.cache_manager._CACHE_ROOT",
                        self.root / "cache"):
            self.cache.__init__()
        self.cache.save_security_whitelist(
            self.project_a,
            [SecurityWhitelistEntry(rule_id="SEC-A", file="a.py", line=7,
                                    reason="A only")])
        self.cache.save_security_whitelist(
            self.project_b,
            [SecurityWhitelistEntry(rule_id="SEC-B", file="b.py", line=9,
                                    reason="B only")])
        self.cache.save_naming_exemptions(
            self.project_a, [NamingExemptionEntry(name="allow_a")])
        self.cache.save_naming_exemptions(
            self.project_b, [NamingExemptionEntry(name="allow_b")])

    def tearDown(self):
        self.tmp.cleanup()

    def test_alternating_load_and_absolute_file_query_do_not_cross_projects(self):
        self.cache.load_hardcoded(self.project_a)
        self.assertTrue(self.cache.is_security_whitelisted(
            "SEC-A", os.path.join(self.project_a, "a.py"), 7))
        self.cache.load_hardcoded(self.project_b)
        self.assertTrue(self.cache.is_security_whitelisted(
            "SEC-B", os.path.join(self.project_b, "b.py"), 9))

        # 不再重新 load：绝对文件路径必须选所属项目，而非“最后加载”的 B。
        self.assertTrue(self.cache.is_security_whitelisted(
            "SEC-A", os.path.join(self.project_a, "a.py"), 7))
        self.assertFalse(self.cache.is_security_whitelisted(
            "SEC-B", os.path.join(self.project_a, "a.py"), 9))
        self.assertFalse(self.cache.is_security_whitelisted(
            "SEC-A", os.path.join(self.project_b, "b.py"), 7))

    def test_explicit_project_and_scan_context_bind_global_queries(self):
        self.cache.load_hardcoded(self.project_a)
        self.cache.load_hardcoded(self.project_b)

        self.assertTrue(self.cache.is_naming_exempted(
            "allow_a", project_path=self.project_a))
        self.assertFalse(self.cache.is_naming_exempted(
            "allow_a", project_path=self.project_b))

        token = self.cache.bind_project(self.project_a)
        try:
            self.assertTrue(self.cache.is_naming_exempted("allow_a"))
            self.assertFalse(self.cache.is_naming_exempted("allow_b"))
        finally:
            self.cache.restore_project(token)

    def test_explicit_unloaded_project_query_does_not_replace_bound_context(self):
        from core.path_key import project_key

        self.cache.load_hardcoded(self.project_a)
        token = self.cache.bind_project(self.project_a)
        try:
            # B 尚未加载：该查询会现场读取 B，但只能影响本次显式查询。
            self.assertTrue(self.cache.is_naming_exempted(
                "allow_b", project_path=self.project_b))
            self.assertFalse(self.cache.is_naming_exempted(
                "allow_a", project_path=self.project_b))

            self.assertEqual(self.cache._scope.get(), project_key(self.project_a))
            self.assertEqual(self.cache._last_project_key,
                             project_key(self.project_a))
            self.assertTrue(self.cache.is_naming_exempted("allow_a"))
            self.assertFalse(self.cache.is_naming_exempted("allow_b"))
        finally:
            self.cache.restore_project(token)

    def test_shared_filter_load_cache_keeps_scan_context_after_b_query(self):
        from core import shared_filter
        from core.path_key import project_key

        with mock.patch.object(shared_filter, "cache_manager", self.cache):
            shared_filter.SharedFilter.load_cache(self.project_a)
            self.assertEqual(self.cache._scope.get(), project_key(self.project_a))
            self.assertTrue(shared_filter.SharedFilter.is_naming_exempted("allow_a"))

            self.assertTrue(shared_filter.SharedFilter.is_naming_exempted(
                "allow_b", project_path=self.project_b))
            self.assertTrue(shared_filter.SharedFilter.is_naming_exempted("allow_a"))
            self.assertFalse(shared_filter.SharedFilter.is_naming_exempted("allow_b"))

    def test_threaded_scans_keep_their_own_project_context(self):
        self.cache.load_hardcoded(self.project_a)
        self.cache.load_hardcoded(self.project_b)
        errors = []
        barrier = threading.Barrier(2)

        def worker(project, allowed, denied):
            token = None
            try:
                token = self.cache.bind_project(project)
                barrier.wait(timeout=5)
                for _ in range(100):
                    if not self.cache.is_naming_exempted(allowed):
                        errors.append(f"missing {allowed}")
                    if self.cache.is_naming_exempted(denied):
                        errors.append(f"leaked {denied}")
            except Exception as exc:  # noqa: BLE001
                errors.append(repr(exc))
            finally:
                if token is not None:
                    self.cache.restore_project(token)

        threads = [
            threading.Thread(target=worker,
                             args=(self.project_a, "allow_a", "allow_b")),
            threading.Thread(target=worker,
                             args=(self.project_b, "allow_b", "allow_a")),
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)
        self.assertFalse(any(t.is_alive() for t in threads), "线程未结束")
        self.assertEqual(errors, [])

    def test_unknown_absolute_path_does_not_fall_back_to_last_project(self):
        self.cache.load_hardcoded(self.project_a)
        outside = str(self.root / "elsewhere" / "a.py")
        self.assertFalse(self.cache.is_security_whitelisted("SEC-A", outside, 7))

    def test_clear_project_cache_removes_in_memory_snapshot(self):
        self.cache.load_hardcoded(self.project_a)
        self.assertTrue(self.cache.is_naming_exempted("allow_a"))
        self.cache.clear_project_cache(self.project_a)
        self.assertIsNone(self.cache._current_hash)
        self.assertFalse(self.cache.is_naming_exempted(
            "allow_a", project_path=self.project_a))


if __name__ == "__main__":
    unittest.main()
