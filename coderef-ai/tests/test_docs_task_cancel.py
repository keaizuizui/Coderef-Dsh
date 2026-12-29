# -*- coding: utf-8 -*-
"""issue #25 回归：coderef_docs 后台任务 / 协作式取消 / 状态判定（标准库 unittest，零新依赖）。

覆盖：
1. docs handler：
   - 返回体带 task_id / status / partial；正常完成是 completed + partial=False。
   - 部分失败是 partial_failed + partial=True，仍带 task_id。
   - 非法枚举结构化拒绝仍带 task_id / partial=False。
   - 取消检查点抛出 TaskCancelled 时，handler 接住并回 status=cancelled + partial=True，
     绝不标成 completed。
2. _call / _bg / _tsk / _task_cancel 生命周期：
   - background=True 立即回 running + task_id，不阻塞。
   - coderef_task_status 运行中回 running。
   - coderef_task_cancel 后：线程仍在收尾时状态已是 cancelled；到达阶段检查点后
     线程退出，最终 task_status 仍是 cancelled（不是 completed），content 里的
     docs 正文也是 status=cancelled / partial=True / 同一 task_id。
   - 正常后台 docs 任务跑完：task_status 为 completed，content 是 docs 正文且带 task_id。

不真跑 20 分钟：用 stub 的 Pipe.docs + 线程事件模拟耗时步骤与检查点。
运行方式:
    python -m pytest tests/test_docs_task_cancel.py -q
    或 python -m unittest tests.test_docs_task_cancel
"""
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from types import SimpleNamespace
from unittest import mock

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from core.mcp_server import Server
from core.pipeline_runner import Pipe, PipeResult, TaskCancelled


def _ok_wiki(docs=None):
    return SimpleNamespace(
        output_dir="/tmp/wiki-out",
        documents=list(docs if docs is not None else ["README.md", "ARCHITECTURE.md"]),
        module_count=2,
        warnings=[],
        subproject_results=[],
        errors=[],
    )


class DocsHandlerTest(unittest.TestCase):
    """docs handler（_run_inner）返回体：task_id/status/partial 与取消语义。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.project = self._tmp.name
        self.server = Server()

    def tearDown(self):
        self._tmp.cleanup()

    def _run_handler(self, extra_args=None, progress_cb=None):
        args = {"project_path": self.project, "wiki_style": "comprehensive"}
        args.update(extra_args or {})
        raw = self.server._run_inner("coderef_docs", args, progress_cb=progress_cb)
        return json.loads(raw)

    def test_completed_body_carries_task_id_and_partial_false(self):
        result = PipeResult(project_path=self.project)
        result.report = "文档探查报告"
        result.wiki_result = _ok_wiki()
        with mock.patch.object(Pipe, "docs", new=lambda self_, *a, **kw: result):
            data = self._run_handler({"_task_id": "docs-t-complete"})
        self.assertEqual(data["status"], "completed")
        self.assertEqual(data["task_id"], "docs-t-complete")
        self.assertIs(data["partial"], False)
        self.assertEqual(data["wiki"]["documents"], ["README.md", "ARCHITECTURE.md"])
        self.assertEqual(data["errors"], [])

    def test_partial_failed_body_has_partial_true_and_task_id(self):
        result = PipeResult(project_path=self.project)
        result.errors.append("wiki: MODULES/x.md 生成失败")
        result.wiki_result = _ok_wiki(["README.md"])
        with mock.patch.object(Pipe, "docs", new=lambda self_, *a, **kw: result):
            data = self._run_handler({"_task_id": "docs-t-partial"})
        self.assertEqual(data["status"], "partial_failed")
        self.assertEqual(data["task_id"], "docs-t-partial")
        self.assertIs(data["partial"], True)
        self.assertEqual(len(data["errors"]), 1)

    def test_invalid_enum_error_carries_task_id(self):
        data = self._run_handler({"wiki_style": "bogus", "_task_id": "docs-t-bad"})
        self.assertEqual(data["status"], "error")
        self.assertEqual(data["task_id"], "docs-t-bad")
        self.assertIs(data["partial"], False)
        self.assertIn("非法 wiki_style", data["error"])
        data2 = self._run_handler({"mode": "bogus", "_task_id": "docs-t-bad2"})
        self.assertEqual(data2["status"], "error")
        self.assertEqual(data2["task_id"], "docs-t-bad2")
        self.assertIn("非法 mode", data2["error"])

    def test_cancelled_at_checkpoint_is_not_completed(self):
        """progress_cb 在检查点抛 TaskCancelled：handler 回 cancelled/partial，不标 completed。"""
        seen = {"progress": 0}
        cancelled = {"flag": False}

        def prog(stage, done, total, detail=None):
            seen["progress"] += 1
            if cancelled["flag"]:
                raise TaskCancelled()

        def fake_docs(self_, p, output_dir=None, wiki_style="comprehensive",
                      include_subprojects=True, enable_agent_pointer=False,
                      cross_verify=True, cross_entry_spec="class:pipeline_runner:Pipe",
                      progress_cb=None, mode="auto"):
            progress_cb("扫描", 1, 3, "1 文件")
            cancelled["flag"] = True
            progress_cb("wiki生成", 2, 3, "进入逐模块生成")  # 检查点抛 TaskCancelled
            raise AssertionError("取消后不应继续执行")

        with mock.patch.object(Pipe, "docs", new=fake_docs):
            data = self._run_handler({"_task_id": "docs-t-cancel"}, progress_cb=prog)
        self.assertEqual(seen["progress"], 2)
        self.assertEqual(data["status"], "cancelled")
        self.assertNotEqual(data["status"], "completed")
        self.assertEqual(data["task_id"], "docs-t-cancel")
        self.assertIs(data["partial"], True)
        self.assertTrue(any("取消" in e for e in data["errors"]))
        self.assertEqual(data["wiki"]["documents"], [])
        self.assertIn("output_dir", data["wiki"])


class DocsTaskLifecycleTest(unittest.TestCase):
    """真实 _call/_bg/_tsk/_task_cancel：后台 docs 任务创建/查询/取消/最终状态。"""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.project = self._tmp.name
        self.server = Server()

    def tearDown(self):
        self._tmp.cleanup()

    def _patch_gates(self):
        """跳过与本测试无关的自动 setup / 前置闸门（只测 docs 任务生命周期）。"""
        stack = [
            mock.patch("core.mcp_server._maybe_auto_setup", return_value=None),
            mock.patch("core.preconditions.evaluate",
                       return_value={"blocked": False, "hits": [], "checked": False}),
            mock.patch("core.audit_log.record", return_value=None),
            # 避免首次重工具调用触发 LLM 客户端初始化（与本测试无关且耗时不稳）
            mock.patch("core.memory_digest.inject_once", return_value=None),
        ]
        for p in stack:
            p.start()
            self.addCleanup(p.stop)

    def _call_tool(self, name, arguments):
        resp = self.server._call(1, {"name": name, "arguments": arguments})
        text = resp["result"]["content"][0]["text"]
        return json.loads(text)

    def _wait_until(self, predicate, timeout=5.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if predicate():
                return True
            time.sleep(0.02)
        return predicate()

    def test_background_docs_create_status_cancel_final_not_completed(self):
        self._patch_gates()
        entered = threading.Event()
        release = threading.Event()

        def fake_docs(self_, p, output_dir=None, wiki_style="comprehensive",
                      include_subprojects=True, enable_agent_pointer=False,
                      cross_verify=True, cross_entry_spec="class:pipeline_runner:Pipe",
                      progress_cb=None, mode="auto"):
            entered.set()
            # 模拟耗时步骤：直到测试放行才走到下一个检查点
            if not release.wait(timeout=10):
                raise AssertionError("测试未放行取消步骤")
            progress_cb("wiki生成", 2, 3, "进入逐模块生成")  # rc.cancelled=True → 抛 TaskCancelled
            raise AssertionError("取消后不应继续执行")

        with mock.patch.object(Pipe, "docs", new=fake_docs):
            started = self._call_tool("coderef_docs", {
                "project_path": self.project,
                "background": True,
                "wait": False,
            })
            self.assertEqual(started["status"], "running")
            tid = started.get("task_id")
            self.assertTrue(tid, f"应返回 task_id: {started}")
            self.assertTrue(entered.wait(10), "后台线程应已进入 docs 执行")

            running = self._call_tool("coderef_task_status", {"task_id": tid})
            self.assertEqual(running["status"], "running")
            self.assertEqual(running["task_id"], tid)

            cancel = self._call_tool("coderef_task_cancel", {"task_id": tid})
            self.assertEqual(cancel["status"], "cancelled")
            self.assertIn("已请求取消", cancel["message"])

            # 线程仍在收尾：状态已是 cancelled，不会误报 running/completed
            finishing = self._call_tool("coderef_task_status", {"task_id": tid})
            self.assertEqual(finishing["status"], "cancelled")

            release.set()
            with self.server._locked_tasks() as tasks:
                thread = tasks[tid]["thread"]
            self.assertTrue(self._wait_until(lambda: not thread.is_alive(), timeout=5),
                            "取消后线程应在检查点退出")

            final = self._call_tool("coderef_task_status", {"task_id": tid})
            self.assertEqual(final["status"], "cancelled")
            self.assertNotEqual(final["status"], "completed")
            self.assertEqual(final["task_id"], tid)
            body = json.loads(final["content"])
            self.assertEqual(body["status"], "cancelled")
            self.assertNotEqual(body["status"], "completed")
            self.assertEqual(body["task_id"], tid)
            self.assertIs(body["partial"], True)
            self.assertTrue(any("取消" in e for e in body["errors"]))

            # 已完成取消后再查询，仍是 cancelled（不退化成 completed）
            again = self._call_tool("coderef_task_cancel", {"task_id": tid})
            self.assertEqual(again["status"], "cancelled")

    def test_background_docs_success_completes_with_task_id(self):
        self._patch_gates()

        def fake_docs(self_, p, output_dir=None, wiki_style="comprehensive",
                      include_subprojects=True, enable_agent_pointer=False,
                      cross_verify=True, cross_entry_spec="class:pipeline_runner:Pipe",
                      progress_cb=None, mode="auto"):
            progress_cb("扫描", 1, 3, "1 文件")
            progress_cb("知识图谱", 2, 3, "构建调用图")
            progress_cb("wiki生成", 3, 3, "wiki 生成完成")
            result = PipeResult(project_path=p)
            result.report = "文档探查报告"
            result.wiki_result = _ok_wiki()
            return result

        with mock.patch.object(Pipe, "docs", new=fake_docs):
            started = self._call_tool("coderef_docs", {
                "project_path": self.project,
                "background": True,
            })
            self.assertEqual(started["status"], "running")
            tid = started["task_id"]

            with self.server._locked_tasks() as tasks:
                thread = tasks[tid]["thread"]
            self.assertTrue(self._wait_until(lambda: not thread.is_alive(), timeout=5),
                            "后台 docs 应很快完成")

            final = self._call_tool("coderef_task_status", {"task_id": tid})
            self.assertEqual(final["status"], "completed")
            body = json.loads(final["content"])
            self.assertEqual(body["status"], "completed")
            self.assertEqual(body["task_id"], tid)
            self.assertIs(body["partial"], False)
            self.assertEqual(body["wiki"]["documents"], ["README.md", "ARCHITECTURE.md"])

    def test_cancel_unknown_task_is_reported_not_faked(self):
        result = self._call_tool("coderef_task_cancel", {"task_id": "nope-1234"})
        self.assertIn("error", result)
        self.assertIn("不存在", result["error"])

    def test_cancel_requested_right_before_docs_finishes_is_still_not_completed(self):
        """取消请求发出后 docs 恰好跑完（未再经过检查点）：最终仍是 cancelled，不是 completed。"""
        self._patch_gates()
        entered = threading.Event()
        release = threading.Event()

        def fake_docs(self_, p, output_dir=None, wiki_style="comprehensive",
                      include_subprojects=True, enable_agent_pointer=False,
                      cross_verify=True, cross_entry_spec="class:pipeline_runner:Pipe",
                      progress_cb=None, mode="auto"):
            entered.set()
            if not release.wait(timeout=10):
                raise AssertionError("测试未放行")
            result = PipeResult(project_path=p)
            result.report = "文档探查报告"
            result.wiki_result = _ok_wiki()
            return result

        with mock.patch.object(Pipe, "docs", new=fake_docs):
            started = self._call_tool("coderef_docs", {
                "project_path": self.project,
                "background": True,
            })
            tid = started["task_id"]
            self.assertTrue(entered.wait(10), "后台线程应已进入 docs 执行")
            cancel = self._call_tool("coderef_task_cancel", {"task_id": tid})
            self.assertEqual(cancel["status"], "cancelled")
            release.set()
            with self.server._locked_tasks() as tasks:
                thread = tasks[tid]["thread"]
            self.assertTrue(self._wait_until(lambda: not thread.is_alive(), timeout=5),
                            "后台 docs 应很快结束")

            final = self._call_tool("coderef_task_status", {"task_id": tid})
            self.assertEqual(final["status"], "cancelled")
            self.assertNotEqual(final["status"], "completed")
            body = json.loads(final["content"])
            self.assertEqual(body["status"], "cancelled")
            self.assertNotEqual(body["status"], "completed")
            self.assertIs(body["partial"], True)
            self.assertEqual(body["task_id"], tid)


if __name__ == "__main__":
    unittest.main()
