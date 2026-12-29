# -*- coding: utf-8 -*-
"""流程画布显式自动布局回归（issue #30）。

旧实现把 x/y 非零的节点当成“已放置/人工固定”，而画布生成器初始就写入了
非零泳道坐标，力导向后坐标同样非零 —— 于是「分层布局」变成空操作，却仍然
入撤销栈并提示「已分层布局」。修复后：显式布局重建所有自动节点（只跳过
显式 pinned 的节点），无变化时不入历史、提示「已是最新布局」。

测试把 render_canvas 输出里的布局函数抽出来，在 Node 里用最小全局桩真实执行
（检查坐标与撤销栈，不靠读源码正则）。无 node 环境时跳过。
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

from core.canvas_engine import render_canvas

_LAYOUT_FUNCS = (
    "snapshot", "recordPre", "commitChange", "finishLayout", "tierOrder",
    "layoutLanes", "layoutLayered", "layoutForce",
)


def _extract_function(html, name):
    idx = html.find(f"function {name}(")
    if idx < 0:
        raise AssertionError(f"render_canvas 输出里缺少函数 {name}")
    i = html.find("{", idx)
    depth = 0
    j = i
    while j < len(html):
        ch = html[j]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return html[idx:j + 1]
        j += 1
    raise AssertionError(f"函数 {name} 的大括号不配对")


class CanvasLayoutRelayoutTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.node = shutil.which("node")
        html = render_canvas({
            "canvas": {"title": "t"},
            "nodes": [{"id": "a", "x": 1, "y": 1, "w": 120, "h": 60}],
            "edges": [],
        })
        cls.funcs = "\n".join(_extract_function(html, n) for n in _LAYOUT_FUNCS)

    def _run(self, nodes, edges, script_tail):
        if not self.node:
            self.skipTest("未找到 node，无法执行画布布局 JS")
        harness = "\n".join([
            "let pendingPre = null;",
            "let selected = new Set(), history = [], redoStack = [];",
            "const CANVAS = { width: 1200, height: 900 };",
            "const DATA = { lanes: [], stage_bands: [] };",
            "const MIN_READABLE_PX = 24, MAX_ROW_NODES = 12;",
            "const toasts = [];",
            "function toast(m){ toasts.push(m); }",
            "function render(){} function fitView(){} function initNav(){}",
            f"let nodes = {json.dumps(nodes)};",
            f"let edges = {json.dumps(edges)};",
            self.funcs,
            "function pos(){ return Object.fromEntries(nodes.map(n => [n.id, [Math.round(n.x*100)/100, Math.round(n.y*100)/100]])); }",
            script_tail,
        ])
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False,
                                         encoding="utf-8") as f:
            f.write(harness)
            path = f.name
        try:
            proc = subprocess.run([self.node, path], capture_output=True,
                                  text=True, encoding="utf-8", timeout=30)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout.strip().splitlines()[-1])

    def _flow_nodes(self):
        """模拟 arch_flow 生成的初始节点：tier 为空、layer=cell、坐标非零。"""
        return [
            {"id": "cell:user_ui:trigger", "label": "触发", "type": "cell",
             "layer": "cell", "tier": "", "x": 120, "y": 118, "w": 180, "h": 70},
            {"id": "cell:user_ui:pay", "label": "支付", "type": "cell",
             "layer": "cell", "tier": "", "x": 360, "y": 118, "w": 180, "h": 70},
            {"id": "cell:admin:audit", "label": "审计", "type": "cell",
             "layer": "cell", "tier": "", "x": 120, "y": 260, "w": 180, "h": 70},
            {"id": "cell:admin:notify", "label": "通知", "type": "cell",
             "layer": "cell", "tier": "", "x": 360, "y": 260, "w": 180, "h": 70},
        ]

    def test_layered_force_layered_restores_positions_and_history(self):
        script = """
const out = [];
const initial = pos();
layoutLayered();
out.push({ step: 'layered1', pos: pos(), history: history.length, toast: toasts[toasts.length-1], initial });
layoutLayered();
out.push({ step: 'layered2', pos: pos(), history: history.length, toast: toasts[toasts.length-1] });
layoutForce();
out.push({ step: 'force', pos: pos(), history: history.length, toast: toasts[toasts.length-1] });
layoutLayered();
out.push({ step: 'layered3', pos: pos(), history: history.length, toast: toasts[toasts.length-1] });
console.log(JSON.stringify(out));
"""
        res = self._run(self._flow_nodes(), [], script)
        layered1, layered2, force, layered3 = res
        self.assertEqual(layered1["history"], 1)
        self.assertEqual(layered1["toast"], "已分层布局")
        self.assertNotEqual(layered1["pos"], layered1["initial"], "显式分层布局必须重排已有非零坐标的节点")
        self.assertEqual(layered2["pos"], layered1["pos"], "重复分层布局坐标不应变化")
        self.assertEqual(layered2["history"], 1, "无变化的布局不得增加撤销栈")
        self.assertEqual(layered2["toast"], "已是最新布局")
        self.assertNotEqual(force["pos"], layered1["pos"], "力导向应改变节点坐标")
        self.assertEqual(force["history"], 2)
        self.assertEqual(force["toast"], "已力导向布局")
        self.assertEqual(layered3["pos"], layered1["pos"], "力导向后点分层应回到确定的分层布局")
        self.assertEqual(layered3["history"], 3)
        self.assertEqual(layered3["toast"], "已分层布局")

    def test_tier_lanes_relayout_after_force(self):
        nodes = [
            {"id": "b1", "label": "业务1", "tier": "business", "x": 300, "y": 500, "w": 180, "h": 70},
            {"id": "b2", "label": "业务2", "tier": "business", "x": 600, "y": 520, "w": 180, "h": 70},
            {"id": "s1", "label": "服务1", "tier": "service", "x": 320, "y": 700, "w": 180, "h": 70},
            {"id": "c1", "label": "代码1", "tier": "code", "x": 340, "y": 900, "w": 180, "h": 70},
        ]
        edges = [{"from": "b1", "to": "s1"}, {"from": "s1", "to": "c1"}]
        script = """
const out = [];
layoutLayered();
out.push({ step: 'lanes1', pos: pos(), history: history.length, toast: toasts[toasts.length-1] });
layoutLayered();
out.push({ step: 'lanes2', pos: pos(), history: history.length, toast: toasts[toasts.length-1] });
layoutForce();
out.push({ step: 'force', pos: pos(), history: history.length, toast: toasts[toasts.length-1] });
layoutLayered();
out.push({ step: 'lanes3', pos: pos(), history: history.length, toast: toasts[toasts.length-1] });
console.log(JSON.stringify(out));
"""
        res = self._run(nodes, edges, script)
        lanes1, lanes2, force, lanes3 = res
        self.assertEqual(lanes1["toast"], "已分层布局(三层泳道)")
        self.assertEqual(lanes1["history"], 1)
        self.assertNotEqual(lanes1["pos"], {n["id"]: [n["x"], n["y"]] for n in nodes})
        # 泳道内业务层在服务层上方、服务层在代码层上方
        self.assertLess(lanes1["pos"]["b1"][1], lanes1["pos"]["s1"][1])
        self.assertLess(lanes1["pos"]["s1"][1], lanes1["pos"]["c1"][1])
        self.assertEqual(lanes2["pos"], lanes1["pos"])
        self.assertEqual(lanes2["history"], 1)
        self.assertEqual(lanes2["toast"], "已是最新布局")
        self.assertNotEqual(force["pos"], lanes1["pos"])
        self.assertEqual(lanes3["pos"], lanes1["pos"], "泳道布局在力导向后应可恢复")
        self.assertEqual(lanes3["toast"], "已分层布局(三层泳道)")

    def test_pinned_node_kept_and_all_pinned_is_noop(self):
        nodes = [
            {"id": "p1", "label": "固定", "layer": "cell", "tier": "", "x": 777, "y": 555,
             "w": 180, "h": 70, "pinned": True},
            {"id": "a1", "label": "自动1", "layer": "cell", "tier": "", "x": 300, "y": 500, "w": 180, "h": 70},
            {"id": "a2", "label": "自动2", "layer": "cell", "tier": "", "x": 600, "y": 500, "w": 180, "h": 70},
        ]
        script = """
const out = [];
layoutLayered();
out.push({ step: 'mixed', pos: pos(), history: history.length, toast: toasts[toasts.length-1] });
// 全部节点都钉住时，再点分层不应改坐标也不应入历史
nodes.forEach(n => { n.pinned = true; });
const before = pos();
const h0 = history.length;
layoutLayered();
out.push({ step: 'allpinned', before, pos: pos(), historyBefore: h0, history: history.length, toast: toasts[toasts.length-1] });
console.log(JSON.stringify(out));
"""
        res = self._run(nodes, [], script)
        mixed, allpinned = res
        self.assertEqual(mixed["pos"]["p1"], [777, 555], "pinned 节点应保留人工位置")
        self.assertNotEqual(mixed["pos"]["a1"], [300, 500], "非 pinned 节点应被重排")
        self.assertEqual(mixed["history"], 1)
        self.assertEqual(allpinned["pos"], allpinned["before"])
        self.assertEqual(allpinned["history"], allpinned["historyBefore"])
        self.assertEqual(allpinned["toast"], "已是最新布局")


if __name__ == "__main__":
    unittest.main()
