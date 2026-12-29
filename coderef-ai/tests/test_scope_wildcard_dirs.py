# -*- coding: utf-8 -*-
"""scope 通配符目录规则 `skills/*/scripts/**` 覆盖目录自身（issue #15 回归）。

覆盖：
- 含通配符的 `dir/**` 规则同时排除其下文件与末端/中间目录自身
- `filter_findings` 过滤目录级 finding，保留正常文件与项目级（空 file_path）finding
- 既有字面量 `evals/**`、`include_override` 行为不回归
"""
import json
import os
import sys
import tempfile
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core import scope as scope_mod
from core.pr_models import Finding


def _write(project, name, content):
    path = os.path.join(project, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    return path


def _scope(project, rules):
    _write(project, ".coderef/scope.json", json.dumps({"version": 1, "rules": rules}))


def _finding(fid, file_path, title="test"):
    return Finding(id=fid, tool="agent", category="test", severity="high",
                   file_path=file_path, line=1, title=title)


class ScopeWildcardDirsTest(unittest.TestCase):
    def test_wildcard_dir_rule_matches_files_and_dir_itself(self):
        with tempfile.TemporaryDirectory() as project:
            _scope(project, [
                {"kind": "exclude_glob", "pattern": "skills/*/scripts/**", "reason": "repro"},
            ])
            # 其下文件（含嵌套）与目录自身都应被排除
            self.assertTrue(scope_mod.is_excluded(project, "skills/brooks-test/scripts/a.py"))
            self.assertTrue(scope_mod.is_excluded(project, "skills/brooks-test/scripts"))
            self.assertTrue(scope_mod.is_excluded(project, "skills/brooks-verify/scripts"))
            self.assertTrue(scope_mod.is_excluded(project, "skills/gh-fix-ci/scripts"))
            self.assertTrue(scope_mod.is_excluded(project, "skills/brooks-test/scripts/sub/b.py"))
            # 不相关路径不应被误伤
            self.assertFalse(scope_mod.is_excluded(project, "skills/brooks-test/SKILL.md"))
            self.assertFalse(scope_mod.is_excluded(project, "skills/brooks-test"))
            self.assertFalse(scope_mod.is_excluded(project, "other/scripts/a.py"))
            self.assertFalse(scope_mod.is_excluded(project, "src/app.py"))

    def test_filter_findings_drops_directory_level_findings(self):
        with tempfile.TemporaryDirectory() as project:
            _scope(project, [
                {"kind": "exclude_glob", "pattern": "skills/*/scripts/**", "reason": "repro"},
            ])
            findings = [
                _finding("f1", "skills/brooks-test/scripts", "doc_blindspot"),
                _finding("f2", "skills/brooks-verify/scripts", "doc_coverage"),
                _finding("f3", "skills/gh-address-comments/scripts", "doc_blindspot"),
                _finding("f4", "skills/brooks-test/SKILL.md", "doc_coverage"),
                _finding("f5", "", "project_level"),
            ]
            kept = scope_mod.filter_findings(project, findings)
            self.assertEqual([f.id for f in kept], ["f4", "f5"])

            # dict 形态的目录级 finding 同样被过滤，空 file_path 保留
            kept_dict = scope_mod.filter_findings(project, [
                {"file_path": "skills/brooks-test/scripts", "rule": "doc_blindspot"},
                {"file_path": "skills/brooks-test/SKILL.md", "rule": "doc_coverage"},
                {"file_path": "", "rule": "project_level"},
            ])
            self.assertEqual([d["rule"] for d in kept_dict], ["doc_coverage", "project_level"])

    def test_literal_dir_glob_and_include_override_regression(self):
        with tempfile.TemporaryDirectory() as project:
            _scope(project, [
                {"kind": "exclude_glob", "pattern": "evals/**", "reason": "repro"},
                {"kind": "exclude_glob", "pattern": "skills/*/scripts/**", "reason": "repro"},
                {"kind": "include_override", "pattern": "evals/keep.py", "reason": "keep"},
                {"kind": "include_override", "pattern": "skills/brooks-test/scripts/keep.py",
                 "reason": "keep"},
            ])
            # 字面量 dir/** 仍覆盖目录自身与后代
            self.assertTrue(scope_mod.is_excluded(project, "evals"))
            self.assertTrue(scope_mod.is_excluded(project, "evals/fixture.py"))
            self.assertTrue(scope_mod.is_excluded(project, "evals/sub/x.py"))
            self.assertFalse(scope_mod.is_excluded(project, "evals/keep.py"))
            # 通配符目录规则下 include_override 仍优先找回指定文件
            self.assertTrue(scope_mod.is_excluded(project, "skills/brooks-test/scripts"))
            self.assertTrue(scope_mod.is_excluded(project, "skills/brooks-test/scripts/a.py"))
            self.assertFalse(scope_mod.is_excluded(project, "skills/brooks-test/scripts/keep.py"))
            self.assertFalse(scope_mod.is_excluded(project, "app.py"))


if __name__ == "__main__":
    unittest.main()
