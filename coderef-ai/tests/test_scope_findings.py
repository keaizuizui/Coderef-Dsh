# -*- coding: utf-8 -*-
"""scope.json 统一作用于 findings（issue #7 回归）。

覆盖：
- `dir/**` 规则同时匹配 `dir` 目录自身（目录级 finding）
- `filter_findings` 丢弃被排除文件/目录，保留项目级（空 file_path）
- `_denoise` 汇聚前按 scope 过滤并记录 `scope_filtered`
- `_load_findings_json` 复用旧产物时按当前 scope 过滤（改 scope 后 no_change 不返回旧 findings）

运行：python -m unittest tests.test_scope_findings -v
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
from core.pr_models import Finding, PipeResult
from core.pr_stages import _denoise
from core.pipeline_runner import Pipe, _load_findings_json
from core.pr_whitelist import project_findings_json_path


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


class ScopeFindingsTest(unittest.TestCase):
    def test_dir_glob_covers_directory_itself(self):
        with tempfile.TemporaryDirectory() as project:
            _scope(project, [{"kind": "exclude_glob", "pattern": "evals/**", "reason": "repro"}])
            self.assertTrue(scope_mod.is_excluded(project, "evals/fixture.py"))
            self.assertTrue(scope_mod.is_excluded(project, "evals"))
            self.assertTrue(scope_mod.is_excluded(project, "evals/sub/x.py"))
            self.assertFalse(scope_mod.is_excluded(project, "app.py"))

    def test_include_override_wins_for_directory_and_file(self):
        with tempfile.TemporaryDirectory() as project:
            _scope(project, [
                {"kind": "exclude_glob", "pattern": "evals/**", "reason": "repro"},
                {"kind": "include_override", "pattern": "evals/keep.py", "reason": "keep"},
            ])
            self.assertTrue(scope_mod.is_excluded(project, "evals/fixture.py"))
            self.assertFalse(scope_mod.is_excluded(project, "evals/keep.py"))

    def test_filter_findings_drops_excluded_and_keeps_project_level(self):
        with tempfile.TemporaryDirectory() as project:
            _scope(project, [{"kind": "exclude_glob", "pattern": "evals/**", "reason": "repro"}])
            findings = [
                _finding("a1", "evals/fixture.py"),
                _finding("a2", "evals"),
                _finding("a3", "app.py"),
                _finding("a4", ""),
            ]
            kept = scope_mod.filter_findings(project, findings)
            self.assertEqual([f.id for f in kept], ["a3", "a4"])

    def test_denoise_applies_scope_and_counts(self):
        with tempfile.TemporaryDirectory() as project:
            _scope(project, [{"kind": "exclude_glob", "pattern": "evals/**", "reason": "repro"}])
            r = PipeResult(project_path=project, findings=[
                _finding("a1", "evals/fixture.py"),
                _finding("a2", "evals"),
                _finding("a3", "app.py"),
                _finding("a4", ""),
            ])
            _denoise(r)
            self.assertEqual(sorted(f.id for f in r.findings), ["a3", "a4"])
            self.assertEqual(getattr(r, "scope_filtered", 0), 2)

    def test_load_findings_json_filters_by_current_scope(self):
        with tempfile.TemporaryDirectory() as project:
            _scope(project, [{"kind": "exclude_glob", "pattern": "evals/**", "reason": "repro"}])
            path = project_findings_json_path(project)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                json.dump({
                    "total_files": 1, "total_lines": 2, "scan_ts": "", "kg_built_at": "",
                    "findings": [
                        {"id": "old-1", "tool": "agent", "category": "test", "severity": "high",
                         "file_path": "evals/fixture.py", "line": 1, "title": "x"},
                        {"id": "old-2", "tool": "agent", "category": "test", "severity": "high",
                         "file_path": "app.py", "line": 1, "title": "y"},
                    ],
                }, f)
            r = PipeResult(project_path=project)
            ok = _load_findings_json(project, r)
            self.assertTrue(ok)
            self.assertEqual([f.id for f in r.findings], ["old-2"])


if __name__ == "__main__":
    unittest.main()
