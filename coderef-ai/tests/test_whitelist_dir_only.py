# -*- coding: utf-8 -*-
"""误报白名单语义回归（6.X 快照，6.2.0 起）。

背景与迁移口径：
- 6.2.0 起 `wl_<hash>.json` **只保留 dir 范围排除语义**，不再作为误报登记；
  误报判定的唯一真源是项目内 `.coderef/dsh/false-positives.json`（fp-store）。
- 旧实现把 file/rule/category 三个子串条件按 AND 匹配；三个条件全空时
  （典型：只带 dir 的目录排除条目）直接 `return True`，一条目录条目就会把
  **整份报告**吞掉。

本测试钉住：
1. dir 条目只排除它覆盖的目录，不再吞掉整份报告；
2. 空条目不得命中；
3. 只有 file/rule/category 的历史条目不再作为误报登记（迁移后必须走 fp-store）。
"""
import os
import sys
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.pr_models import Finding, Tier
from core.pr_whitelist import _match_whitelist


def _finding(**overrides):
    base = dict(
        id="f1",
        tool="agent",
        category="security",
        severity="high",
        file_path="src/run.js",
        line=2,
        title="[AGENT-SEC-36] 命令注入（Node）",
        detail="execFileSync 参数数组",
        suggestion="",
        tier=Tier.HIGH,
    )
    base.update(overrides)
    return Finding(**base)


class MatchWhitelistDirScopeTest(unittest.TestCase):
    def test_dir_only_entry_does_not_swallow_report(self):
        # 文件不在该目录下：不得命中（旧实现会 return True 吞掉整份报告）
        self.assertFalse(_match_whitelist(_finding(), [{"dir": "_refactor_backup"}]))

    def test_dir_entry_matches_only_paths_inside_that_dir(self):
        entry = {"dir": "_refactor_backup"}
        inside = _finding(file_path="_refactor_backup/src/run.js")
        self.assertTrue(_match_whitelist(inside, [entry]))
        outside = _finding(file_path="src/run.js")
        self.assertFalse(_match_whitelist(outside, [entry]))

    def test_multi_segment_dir_matches_prefix(self):
        entry = {"dir": "vendor/legacy"}
        self.assertTrue(_match_whitelist(_finding(file_path="vendor/legacy/a.js"), [entry]))
        self.assertFalse(_match_whitelist(_finding(file_path="vendor/other/a.js"), [entry]))

    def test_empty_entry_never_matches(self):
        self.assertFalse(_match_whitelist(_finding(), [{}]))

    def test_empty_entry_does_not_block_later_dir_entry(self):
        wl = [{}, {"dir": "src"}]
        self.assertTrue(_match_whitelist(_finding(), wl))

    def test_file_rule_category_only_entries_are_no_longer_false_positive_registration(self):
        # 迁移口径：旧条目（只带 file/rule/category）不再作为误报登记；
        # 需要继续放过时重新登记到项目 fp-store。
        self.assertFalse(_match_whitelist(_finding(), [{"file": "src/run.js"}]))
        self.assertFalse(_match_whitelist(_finding(), [{"rule": "命令注入"}]))
        self.assertFalse(_match_whitelist(_finding(), [{"category": "security"}]))
        self.assertFalse(_match_whitelist(
            _finding(), [{"file": "src/run.js", "rule": "命令注入"}]))


if __name__ == "__main__":
    unittest.main()
