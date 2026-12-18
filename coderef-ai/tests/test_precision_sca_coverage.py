# -*- coding: utf-8 -*-
"""SCA 覆盖口径回归（issue #4 检测器组·第 5 条）。

问题：版本比较不可用（未装 packaging / 范围约束 / 版本未知）或漏洞库未覆盖
（离线、OSV 失败且本地库未收录）时，仍输出「未发现已知漏洞」。

复现 issue 里的现象：同一 python-multipart 包，`>=0.0.9`（范围约束）不命中，
`==0.0.18`（精确版本）命中——根因是范围约束会跳过 OSV 精确查询，旧实现把
「没查」渲染成「没漏洞」。本文件锁住修复后的口径。
"""

import os
import shutil
import tempfile
import unittest
from unittest import mock

from core.pr_models import PipeResult
from core.pr_stages import _sca
from core.sca_checker import (
    DependencyVulnerability, SCAReport, SCAChecker, _version_compare_state,
)


def _report(**kw):
    data = dict(project_path="/tmp/proj", total_deps=1, scanned_deps=1,
                vulnerable_deps=0, total_vulnerabilities=0, dependencies=[])
    data.update(kw)
    return SCAReport(**data)


class VersionCompareStateTest(unittest.TestCase):
    def test_latest_version_not_comparable(self):
        """正例：无版本约束（latest）没有可比对象。"""
        state, reason = _version_compare_state("latest", "<2.0.0")
        self.assertIsNone(state)
        self.assertIn("版本未知", reason)

    def test_packaging_missing_not_comparable(self):
        """正例：packaging 未安装时不得假装比过。"""
        with mock.patch("core.sca_checker.Version", None):
            state, reason = _version_compare_state("1.0.0", "<2.0.0")
        self.assertIsNone(state)
        self.assertIn("packaging", reason)

    def test_real_compare_still_works(self):
        """反例：正常版本比较必须给出确定结果。"""
        self.assertEqual(_version_compare_state("0.0.6", "<0.0.7")[0], True)
        self.assertEqual(_version_compare_state("0.0.18", "<0.0.7")[0], False)


class MultipartReproductionTest(unittest.TestCase):
    """复现 0.0.9 不命中 / 0.0.18 命中，并定位到约束生成。"""

    def _checker(self):
        checker = SCAChecker(offline=False)

        def fake_osv(package, version, ecosystem="PyPI"):
            if version == "0.0.18":
                return [DependencyVulnerability(
                    package=package, version=version, cve_id="CVE-2026-53539",
                    severity="high", summary="multipart 解析拒绝服务",
                    fixed_version="0.0.30")], True
            return [], True

        checker._query_osv = fake_osv
        return checker

    def test_range_constraint_is_unverified_not_clean(self):
        """正例（复现）：python-multipart>=0.0.9 不再输出「未发现漏洞」。"""
        checker = self._checker()
        vulns, gap = checker._check_vulnerability(
            "python-multipart", "0.0.9", ">=")
        self.assertEqual(vulns, [])
        self.assertTrue(gap, "范围约束未锁定实际版本，必须标为未覆盖")
        self.assertIn("范围约束", gap)

    def test_pinned_version_hits(self):
        """反例（复现）：python-multipart==0.0.18 精确版本会命中 CVE。"""
        checker = self._checker()
        vulns, gap = checker._check_vulnerability("python-multipart", "0.0.18", "")
        self.assertEqual([v.cve_id for v in vulns], ["CVE-2026-53539"])
        self.assertEqual(gap, "", "有命中时不需要再声明覆盖缺口")

    def test_offline_unlisted_package_is_unverified(self):
        """正例：离线 + 本地库未收录时不能声称已核查。"""
        checker = SCAChecker(offline=True)
        vulns, gap = checker._check_vulnerability("definitely-not-listed-pkg", "1.0.0", "")
        self.assertEqual(vulns, [])
        self.assertTrue(gap)
        self.assertIn("离线", gap)

    def test_pinned_local_db_package_is_verified(self):
        """反例：本地库收录且版本可比时，比过无命中就是真的核查过。"""
        checker = SCAChecker(offline=True)
        vulns, gap = checker._check_vulnerability("python-multipart", "0.0.18", "")
        self.assertEqual(vulns, [])
        self.assertEqual(gap, "")


class ScaReportWordingTest(unittest.TestCase):
    def test_unverified_report_does_not_claim_clean(self):
        """正例：存在未覆盖依赖时，报告不得输出「未发现已知漏洞」。"""
        checker = SCAChecker(offline=True)
        text = checker.to_report(_report(unverified_deps=[{
            "package": "python-multipart", "version": "0.0.9",
            "reason": "版本为范围约束 >=0.0.9，实际安装版本未知"}]))
        self.assertIn("未覆盖/无法比较", text)
        self.assertNotIn("✅ 未发现已知漏洞", text)
        self.assertIn("python-multipart", text)

    def test_verified_report_keeps_clean_claim(self):
        """反例：全部依赖都完成比对时，仍应给出明确的「未发现已知漏洞」。"""
        text = SCAChecker(offline=True).to_report(_report())
        self.assertIn("✅ 未发现已知漏洞", text)
        self.assertIn("完成比对 1 个", text)


class ScaStageFindingTest(unittest.TestCase):
    """管线 pr_stages._sca 的汇总文案必须与覆盖口径同步。"""

    def setUp(self):
        self.proj = tempfile.mkdtemp(prefix="precision_sca_")
        self.addCleanup(shutil.rmtree, self.proj, True)

    def _run_stage(self, report):
        class FakeChecker:
            def __init__(self, *a, **kw):
                pass

            def scan(self, project_path):
                self.report = report
                return report

        result = PipeResult(project_path=self.proj)
        with mock.patch("core.sca_checker.SCAChecker", FakeChecker):
            _sca(self.proj, result, set())
        return result

    def test_stage_reports_unverified(self):
        """正例：未覆盖依赖数目进入汇总 finding，不再说「未发现漏洞」。"""
        result = self._run_stage(_report(unverified_deps=[{
            "package": "python-multipart", "version": "0.0.9",
            "reason": "版本为范围约束 >=0.0.9，实际安装版本未知"}]))
        titles = " ".join(f.title for f in result.findings if f.tool == "sca")
        details = " ".join(f.detail for f in result.findings if f.tool == "sca")
        self.assertIn("未覆盖/无法比较", titles)
        self.assertIn("不能判定为无漏洞", details)
        self.assertNotIn("未发现已知漏洞", titles)

    def test_stage_no_dependency_list(self):
        """正例：没有依赖清单时不能报「扫描 0 个依赖，未发现漏洞」。"""
        result = self._run_stage(_report(total_deps=0, scanned_deps=0,
                                         dependencies=[]))
        titles = " ".join(f.title for f in result.findings if f.tool == "sca")
        self.assertIn("未覆盖", titles)
        self.assertNotIn("未发现已知漏洞", titles)

    def test_stage_verified_keeps_clean_claim(self):
        """反例：全覆盖且无漏洞时保留正常结论。"""
        result = self._run_stage(_report())
        titles = " ".join(f.title for f in result.findings if f.tool == "sca")
        self.assertIn("未发现已知漏洞", titles)


if __name__ == "__main__":
    unittest.main()
