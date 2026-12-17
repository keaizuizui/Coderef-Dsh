# -*- coding: utf-8 -*-
"""OWASP 合规检查的误报白名单只读接线回归测试（交接文档 3.1）。

验证「同一误报不在审计与 OWASP 之间重复报」：
- analysis_whitelist.json：用内核真实的 save_analysis_whitelist 写入条目（仍然生效）；
- wl_<hash>.json：6.2.0 起只保留 dir 范围排除语义，file/rule/category 不再作为
  误报登记（迁移口径：需要放过的条目重新登记到项目 fp-store）。

测试只负责准备人工登记的白名单数据，不改动生产代码的写入能力。
"""
import os
import sys
import tempfile
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core import pr_whitelist
from core.cache_manager import AnalysisWhitelistEntry, cache_manager
from core.owasp_compliance import compute_owasp_compliance
from core.shared_filter import SharedFilter

# 基线高危：动态命令拼接（真命令注入），用于验证白名单压制机制。
# 注：6.3 起判据已能区分"静态命令 + 参数数组"（execFileSync('rm', [...]) 不再
# 上报），因此基线改用动态命令，保证"白名单生效"的测试前提仍然成立。
FALSE_POSITIVE = "const cp = require('child_process');\ncp.execSync(`rm -rf ${path}`);\n"
# 另一文件里的真风险，用于确认白名单只压掉登记过的文件
REAL_RISK = "function run(userInput) { return eval(userInput); }\n"


def _findings(project, filename):
    """只取目标文件产出的 OWASP findings。"""
    result = compute_owasp_compliance(project)
    return [(code, f)
            for code, category in result["categories"].items()
            for f in category["findings"]
            if f["file"] == filename]


class OwaspWhitelistTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.project = self._tmp.name
        with open(os.path.join(self.project, "bad.js"), "w", encoding="utf-8") as fh:
            fh.write(FALSE_POSITIVE)
        # 基线必须先真的报出来，否则「白名单生效」无法判定
        base = _findings(self.project, "bad.js")
        self.assertTrue(any("命令注入" in f["title"] for _, f in base),
                        f"基线未复现误报，测试前提不成立: {base}")

    def tearDown(self):
        # 清掉本测试落盘的白名单，避免污染同进程后续测试
        cache_manager.save_analysis_whitelist(self.project, [])
        SharedFilter.load_cache(self.project)
        pr_whitelist.whitelist_clear(self.project)
        self._tmp.cleanup()

    def test_analysis_whitelist_suppresses_registered_false_positive(self):
        """analysis_whitelist 里登记过的文件不再进入 OWASP findings。"""
        cache_manager.save_analysis_whitelist(
            self.project,
            [AnalysisWhitelistEntry(category="LLM08", file="bad.js",
                                    reason="execFileSync 参数数组不走 shell")])
        findings = _findings(self.project, "bad.js")
        self.assertEqual(findings, [],
                         f"已登记误报仍出现在 OWASP findings: {findings}")

    def test_audit_whitelist_is_no_longer_a_false_positive_registry(self):
        """6.2.0 迁移口径：wl 的 file/rule/category 不再放过任何发现。"""
        pr_whitelist.whitelist_add(
            self.project,
            [{"file": "bad.js", "rule": "命令注入", "category": "security"}])
        findings = _findings(self.project, "bad.js")
        self.assertTrue(
            any("命令注入" in f["title"] for _, f in findings),
            "旧 wl 条目仍被当成误报登记：迁移后应改登记到 .coderef/dsh/false-positives.json")

    def test_whitelist_does_not_suppress_unregistered_file(self):
        """白名单按文件生效，不能把未登记的同类风险一起压掉。"""
        with open(os.path.join(self.project, "other.js"), "w", encoding="utf-8") as fh:
            fh.write(REAL_RISK)
        cache_manager.save_analysis_whitelist(
            self.project,
            [AnalysisWhitelistEntry(category="LLM08", file="bad.js", reason="仅此文件是误报")])
        findings = _findings(self.project, "other.js")
        self.assertTrue(findings, "未登记文件的风险不应被白名单压掉")


if __name__ == "__main__":
    unittest.main()
