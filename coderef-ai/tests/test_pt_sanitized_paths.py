# -*- coding: utf-8 -*-
"""AGENT-SEC-PT 路径污点误报收敛回归（issue #19）。

覆盖三类降级：同文件白名单校验 helper 返回字段、process.env 配置根目录、
测试/夹具范围文件；同时保留 HTTP/argv 未净化路径穿越正例 high，
以及「同结构但未经校验的 parsed.name」对照仍为 high。
"""
import os
import sys
import unittest

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.asa_scan import _scan_file
from core.path_taint import analyze_javascript


def _pt(risks):
    return [r for r in risks if r.risk_id == "AGENT-SEC-PT"]


SKILL_IMPORT_TEMPLATE = (
    "// 技能导入（结构对齐 issue #19 packages/dsh-skill-center/index.js）\n"
    "const path = require('path')\n"
    "const fs = require('fs')\n"
    "__VALIDATOR__\n"
    "function importSkill(payload, text) {\n"
    "  const skillsDir = process.env.DSH_SKILL_CENTER_SKILLS_DIR || defaultSkillsDir\n"
    "  const parsed = parseSkillDocument(text)\n"
    "  if (!parsed) throw new Error('invalid skill')\n"
    "  const target = path.join(skillsDir, parsed.name)\n"
    "  const temp = path.join(path.dirname(skillsDir), "
    "`.skills-import-${parsed.name}-${process.pid}`)\n"
    "  fs.cpSync(sourceDir, temp, { recursive: true, errorOnExist: true })\n"
    "  fs.renameSync(temp, target)\n"
    "}\n"
)

VALID_VALIDATOR = (
    "const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/\n"
    "function parseSkillDocument(text) {\n"
    "  const data = JSON.parse(text)\n"
    "  const name = String(data.name || '').trim()\n"
    "  const description = String(data.description || '').trim()\n"
    "  if (!NAME_RE.test(name) || !description) return null\n"
    "  return { name, description }\n"
    "}"
)

UNVALIDATED = (
    "function parseSkillDocument(text) {\n"
    "  const data = JSON.parse(text)\n"
    "  const name = String(data.name || '').trim()\n"
    "  return { name }\n"
    "}"
)

WEAK_REGEX_VALIDATOR = (
    "const NAME_RE = /^[a-z0-9.]+$/\n"
    "function parseSkillDocument(text) {\n"
    "  const data = JSON.parse(text)\n"
    "  const name = String(data.name || '').trim()\n"
    "  if (!NAME_RE.test(name)) return null\n"
    "  return { name }\n"
    "}"
)

# 读取被读文件内容作为 text，使 parsed.name 未校验时确有非 env 级污点来源
READ_TEXT_TEMPLATE = (
    "const fs = require('fs')\n"
    "const path = require('path')\n"
    "__VALIDATOR__\n"
    "function importSkill(skillFile) {\n"
    "  const skillsDir = process.env.DSH_SKILL_CENTER_SKILLS_DIR || defaultSkillsDir\n"
    "  const text = fs.readFileSync(skillFile, 'utf8')\n"
    "  const parsed = parseSkillDocument(text)\n"
    "  const target = path.join(skillsDir, parsed.name)\n"
    "  fs.renameSync(target, target)\n"
    "}\n"
)


class TestSecPtSanitizedPaths(unittest.TestCase):
    def _js(self, code, path="packages/dsh-skill-center/index.js"):
        return analyze_javascript(code, path)

    def test_validated_name_helper_not_high(self):
        code = SKILL_IMPORT_TEMPLATE.replace("__VALIDATOR__", VALID_VALIDATOR)
        res = self._js(code)
        self.assertNotIn("high", [f.severity for f in res.findings], res.findings)
        self.assertTrue(res.findings, "应保留降级后的提示条目")
        self.assertTrue(all("process.env" in f.detail or "校验" in f.detail
                            for f in res.findings))
        # _scan_file 入口（_scan_crosslang_file → analyze_javascript）同样不报 high
        risks = _pt(_scan_file("packages/dsh-skill-center/index.js", code, ".js"))
        self.assertNotIn("high", [r.severity for r in risks])

    def test_validated_helper_with_file_content_text_not_high(self):
        # text 来自被读文件内容（有污点），但 parsed.name 经 NAME_RE 校验 → 不报 high
        code = READ_TEXT_TEMPLATE.replace("__VALIDATOR__", VALID_VALIDATOR)
        res = self._js(code)
        self.assertNotIn("high", [f.severity for f in res.findings], res.findings)

    def test_unvalidated_name_still_high(self):
        code = READ_TEXT_TEMPLATE.replace("__VALIDATOR__", UNVALIDATED)
        res = self._js(code)
        self.assertIn("high", [f.severity for f in res.findings], res.findings)

    def test_weak_regex_not_treated_as_whitelist(self):
        # 含 `.` 通配（可匹配 `/` 与 `..`）的正则不算路径段白名单
        code = READ_TEXT_TEMPLATE.replace("__VALIDATOR__", WEAK_REGEX_VALIDATOR)
        res = self._js(code)
        self.assertIn("high", [f.severity for f in res.findings], res.findings)

    def test_destructured_validated_field_not_high(self):
        code = (
            "const path = require('path')\n"
            "const fs = require('fs')\n"
            "const NAME_RE = /^[a-z0-9-]+$/\n"
            "function parseSkillDocument(text) {\n"
            "  const name = text.trim()\n"
            "  if (!NAME_RE.test(name)) return null\n"
            "  return { name }\n"
            "}\n"
            "function load(req, text) {\n"
            "  const skillsDir = process.env.SKILLS_DIR || defaultDir\n"
            "  const { name } = parseSkillDocument(text)\n"
            "  fs.readFileSync(path.join(skillsDir, name), 'utf8')\n"
            "}\n"
        )
        res = self._js(code)
        self.assertNotIn("high", [f.severity for f in res.findings], res.findings)

    def test_test_scope_files_low_with_reason(self):
        code = (
            "const path = require('path')\n"
            "const fs = require('fs')\n"
            "const os = require('os')\n"
            "function f(req) {\n"
            "  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-'))\n"
            "  fs.readFileSync(path.join(req.body.dir, '../' + req.query.name))\n"
            "  fs.writeFileSync(path.join(root, req.query.file), 'x')\n"
            "}\n"
        )
        for path in ("scripts/test-install-skills.mjs",
                     "scripts/test-capture.mjs",
                     "test/plugin-metadata.test.mjs",
                     "packages/x/__tests__/a.spec.ts",
                     "web/src/foo.spec.js"):
            with self.subTest(path=path):
                res = analyze_javascript(code, path)
                self.assertTrue(res.findings, path)
                self.assertTrue(all(f.severity != "high" for f in res.findings), res.findings)
                self.assertTrue(all("测试/夹具" in f.detail for f in res.findings), res.findings)
        # 同一代码在生产文件仍为 high
        prod = analyze_javascript(code, "packages/server/routes.js")
        self.assertIn("high", [f.severity for f in prod.findings])

    def test_env_config_root_only_downgraded(self):
        code = (
            "const path = require('path')\n"
            "const fs = require('fs')\n"
            "function load(name) {\n"
            "  const root = process.env.DATA_DIR || defaultDir\n"
            "  return fs.readFileSync(path.join(root, 'sub', name))\n"
            "}\n"
        )
        res = self._js(code)
        self.assertTrue(res.findings, "应保留降级后的提示条目")
        self.assertTrue(all(f.severity == "low" for f in res.findings), res.findings)


class TestSecPtPositiveKept(unittest.TestCase):
    """真实路径穿越正例仍报 high。"""

    def test_http_request_path_join_high(self):
        code = (
            "const path = require('path')\n"
            "const fs = require('fs')\n"
            "function f(req) {\n"
            "  fs.readFileSync(path.join(req.body.dir, '../' + req.query.name))\n"
            "}\n"
        )
        res = analyze_javascript(code, "packages/server/handler.js")
        self.assertEqual([f.severity for f in res.findings], ["high"])

    def test_process_argv_unsanitized_high(self):
        code = (
            "const path = require('path')\n"
            "const fs = require('fs')\n"
            "const target = path.join(baseDir, process.argv[2])\n"
            "fs.readFileSync(target)\n"
        )
        res = analyze_javascript(code, "bin/tool.js")
        self.assertEqual([f.severity for f in res.findings], ["high"])

    def test_env_root_with_http_segment_still_high(self):
        code = (
            "const path = require('path')\n"
            "const fs = require('fs')\n"
            "function f(req) {\n"
            "  fs.readFileSync(path.join(process.env.DATA_DIR, req.query.file))\n"
            "}\n"
        )
        res = analyze_javascript(code, "packages/server/handler.js")
        self.assertEqual([f.severity for f in res.findings], ["high"])

    def test_scan_file_keeps_high_for_http_js(self):
        code = (
            "const path = require('path')\n"
            "const fs = require('fs')\n"
            "app.get('/f', (req, res) => {\n"
            "  res.sendFile(path.join(root, req.query.f))\n"
            "})\n"
        )
        risks = _pt(_scan_file("packages/app/server.js", code, ".js"))
        self.assertEqual([r.severity for r in risks], ["high"])


if __name__ == "__main__":
    unittest.main()
