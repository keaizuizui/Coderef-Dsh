# -*- coding: utf-8 -*-
"""SCA 依赖口径修正：工作区/本地协议与 pnpm 锁文件。

实测问题：zod 这类 monorepo 的 package.json 用 `workspace:*` 声明内部包，
SCA 把它当远端依赖去查 OSV；同时 pnpm-lock.yaml 不在锁文件名单里，导致所有
范围约束被误报成"依赖未锁定"。

正例 = 本地协议跳过、pnpm lock 生效；反例 = 无 lock 时范围约束仍要报。
"""

import json
import os
import shutil
import tempfile
import unittest

from core.sca_checker import SCAChecker, _detect_unpinned_deps


class SCALocalProtocolTest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="sca_p2_")
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)

    def write(self, rel, content):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path) or self.root, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(content)
        return path

    def test_workspace_and_file_protocols_skipped(self):
        """正例：workspace:* / file: / portal: / catalog: 不当作远端依赖。"""
        pkg = self.write("package.json", json.dumps({
            "dependencies": {
                "zod": "workspace:*",
                "local-pkg": "file:../local",
                "portal-pkg": "portal:../portal",
                "real-dep": "^4.17.20",
            },
            "devDependencies": {"catalog-dep": "catalog:", "vitest": "^2.0.0"},
        }))
        deps = SCAChecker(offline=True)._parse_package_json(pkg)
        self.assertEqual({d.package for d in deps}, {"real-dep", "vitest"},
                         "工作区/本地协议不是远端依赖，必须跳过")

    def test_pnpm_lock_counts_as_lockfile(self):
        """正例：pnpm-lock.yaml 存在时，范围约束不再报"未锁定"。"""
        pkg = self.write("package.json", json.dumps({
            "dependencies": {"react": "^18.3.1"},
        }))
        deps = SCAChecker(offline=True)._parse_package_json(pkg)
        self.assertEqual(len(_detect_unpinned_deps(deps, [pkg])), 1)
        lock = self.write("pnpm-lock.yaml", "lockfileVersion: 9\n")
        self.assertEqual(_detect_unpinned_deps(deps, [pkg, lock]), [],
                         "pnpm-lock.yaml 应被识别为锁文件")

    def test_range_without_lock_still_reported(self):
        """反例：没有锁文件时，范围约束仍必须报"依赖未锁定"。"""
        pkg = self.write("package.json", json.dumps({
            "dependencies": {"react": "^18.3.1"},
        }))
        deps = SCAChecker(offline=True)._parse_package_json(pkg)
        out = _detect_unpinned_deps(deps, [pkg])
        self.assertEqual([x["package"] for x in out], ["react"])


if __name__ == "__main__":
    unittest.main()
