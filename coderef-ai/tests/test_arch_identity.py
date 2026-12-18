# -*- coding: utf-8 -*-
"""架构身份文件产出者测试。

覆盖消费契约的四件事：文件落在 `readArchitecture` 读的路径、结构能被
`renderArchitectureIdentity()` 直接渲染、证据不足写未知、重复跑幂等。
图谱用小型临时项目真建，再注入两条明确来源的 CALLS 边：
生产函数 → app.Engine（有证据）、测试函数 → legacy.Engine（仅测试证据），
Worker 两个副本零调用者（必须未知）。
"""

import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path

from core.arch_identity import IDENTITY_REL_PATH, generate_arch_identity
from core.code_analyzer import CodeAnalyzer
from core.code_knowledge_graph import CodeKnowledgeGraph

# 消费方只读不改：这里仅把它的真实渲染函数拿来验契约，不复制一份实现到测试里。
_CONSUMER = (Path(__file__).resolve().parents[2] / "coderef-dsh" / "src"
             / "context" / "index.js")

_NODE_RENDER = """
import { readFileSync } from 'node:fs'
import { renderArchitectureIdentity } from '__CONTEXT_URL__'
const parsed = JSON.parse(readFileSync(process.argv[1], 'utf8'))
const items = Array.isArray(parsed) ? parsed : parsed?.identity
if (!Array.isArray(items)) process.exit(3)
const out = renderArchitectureIdentity(items)
if (!out.includes('[架构身份]') || out.includes('无架构身份数据')) process.exit(4)
console.log(out)
"""

_SOURCES = {
    "app/core.py": "class Engine:\n    def run(self):\n        return 1\n",
    # 目录名不能叫 legacy/：6.5.x 起 legacy/docs 等归档目录默认不参与扫描
    # （issue #4 扫描边界），这里用 oldimpl/ 表达同一语义的「旧实现副本」。
    "oldimpl/core.py": "class Engine:\n    def run(self):\n        return 2\n",
    "app/worker.py": "class Worker:\n    def run(self):\n        return 3\n",
    "oldimpl/worker.py": "class Worker:\n    def run(self):\n        return 4\n",
    "main.py": "from app.core import Engine\ndef main():\n    return Engine().run()\n",
    "tests/test_main.py": (
        "from oldimpl.core import Engine\ndef test_x():\n    assert Engine().run()\n"),
}


class ArchIdentityTest(unittest.TestCase):
    def setUp(self):
        self.proj = tempfile.mkdtemp(prefix="arch_identity_")
        self.addCleanup(shutil.rmtree, self.proj, ignore_errors=True)
        for rel, text in _SOURCES.items():
            path = os.path.join(self.proj, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)

        self.db_path = os.path.join(self.proj, ".coderef", "kg", "test.db")
        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)
        kg = CodeKnowledgeGraph(self.proj, db_path=self.db_path)
        try:
            kg.build(
                analysis=CodeAnalyzer().analyze_project(
                    self.proj, force_reanalyze=True),
                builder="arch-identity-test")
        finally:
            kg.close()

        # 静态分析结果默认不会把类实例化连到 class 节点，手工补两条边把证据坐实；
        # 只补这两条，Worker 保持零调用者，专门验「未知」。
        con = sqlite3.connect(self.db_path)
        try:
            for source, target in (
                ("func:main:main", "class:app/core:Engine"),
                ("func:tests/test_main:test_x", "class:oldimpl/core:Engine"),
            ):
                con.execute(
                    "DELETE FROM edges WHERE source=? AND target=? AND type='CALLS'",
                    (source, target))
                con.execute(
                    "INSERT INTO edges(source,target,type,props) VALUES(?,?,?,?)",
                    (source, target, "CALLS", '{"line": 3}'))
            con.commit()
        finally:
            con.close()

    def _target(self):
        return os.path.join(self.proj, IDENTITY_REL_PATH)

    def _load(self):
        with open(self._target(), "r", encoding="utf-8") as f:
            return json.load(f)

    def _item(self, data, name):
        return next(i for i in data["identity"] if i["class_name"] == name)

    def test_generated_file_matches_consumer_contract_and_renders(self):
        result = generate_arch_identity(self.proj, db_path=self.db_path)
        self.assertEqual(result["status"], "ok")
        self.assertGreaterEqual(result["count"], 2)
        self.assertTrue(os.path.isfile(self._target()))

        data = self._load()
        self.assertEqual(data["schema_version"], 1)
        self.assertEqual(data["generated_by"], "coderef_arch_identity")
        self.assertIsInstance(data["identity"], list)
        for item in data["identity"]:
            self.assertIsInstance(item.get("class_name"), str)
            self.assertIsInstance(item.get("verdicts"), list)
            self.assertTrue(item["verdicts"])
            self.assertIsInstance(item.get("copies"), list)
            self.assertTrue(item["copies"])
            self.assertIsInstance(item.get("refs"), list)
            for copy in item["copies"]:
                self.assertIsInstance(copy.get("verdict"), str)
                self.assertIsInstance(copy.get("refs"), list)
            for ref in item["refs"] + [r for c in item["copies"] for r in c["refs"]]:
                self.assertEqual(set(ref), {"file", "line", "sym"})
                self.assertIsInstance(ref["line"], int)

        engine = self._item(data, "Engine")
        verdicts = [v for c in engine["copies"] for v in (c["verdict"],)]
        self.assertTrue(any(v.startswith("活跃真身") for v in verdicts))
        self.assertTrue(
            any(c["refs"] for c in engine["copies"]),
            "活跃真身必须有可追溯证据，不能只给一句结论")
        self.assertTrue(
            all(not c["refs"] for c in self._item(data, "Worker")["copies"]),
            "零调用者副本不得凭空附上证据")
        self.assertTrue(any(v.startswith("仅测试引用") for v in verdicts))
        self.assertFalse(any("生产入口候选" in v for v in verdicts),
                         "零调用者不能被包装成生产入口候选")

        node = shutil.which("node")
        if not node:
            self.skipTest("未找到 node，无法调用真实渲染层验证消费契约")
        script = _NODE_RENDER.replace("__CONTEXT_URL__", _CONSUMER.as_uri())
        proc = subprocess.run(
            [node, "--input-type=module", "-e", script, self._target()],
            capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("[架构身份]", proc.stdout)
        self.assertNotIn("无架构身份数据", proc.stdout)
        self.assertIn("活跃真身", proc.stdout)
        self.assertIn("未知（无图内调用者", proc.stdout)

    def test_insufficient_evidence_is_reported_as_unknown(self):
        generate_arch_identity(self.proj, db_path=self.db_path)
        worker = self._item(self._load(), "Worker")
        self.assertTrue(worker["verdicts"])
        self.assertTrue(
            all(v.startswith("未知（") for v in worker["verdicts"]),
            f"零调用者副本必须写未知，实际: {worker['verdicts']}")

    def test_missing_graph_writes_unknown_without_auto_building(self):
        empty = tempfile.mkdtemp(prefix="arch_identity_empty_")
        self.addCleanup(shutil.rmtree, empty, ignore_errors=True)
        missing_db = os.path.join(empty, "no", "kg.db")
        result = generate_arch_identity(empty, db_path=missing_db)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["count"], 0)
        self.assertFalse(os.path.exists(missing_db),
                         "显式缺库时不得暗中触发全量构建")
        with open(os.path.join(empty, IDENTITY_REL_PATH), "r", encoding="utf-8") as f:
            degraded = json.load(f)
        self.assertEqual(degraded["identity"], [])
        self.assertIn("未自动构建", degraded["reason"])

    def test_repeat_generation_is_byte_and_mtime_idempotent(self):
        generate_arch_identity(self.proj, db_path=self.db_path)
        first = Path(self._target()).read_bytes()
        first_mtime = os.stat(self._target()).st_mtime_ns
        generate_arch_identity(self.proj, db_path=self.db_path)
        self.assertEqual(Path(self._target()).read_bytes(), first)
        self.assertEqual(os.stat(self._target()).st_mtime_ns, first_mtime)

    def test_tool_entry_is_registered(self):
        from core.mcp_server import Server
        server = Server()
        self.assertIn("coderef_arch_identity", server._handlers)
        schemas = [t for t in server._tools
                   if isinstance(t, dict) and t.get("name") == "coderef_arch_identity"]
        self.assertEqual(len(schemas), 1)
        self.assertEqual(schemas[0]["inputSchema"]["required"], ["project_path"])


if __name__ == "__main__":
    unittest.main()
