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
    "hasFlowLanes", "layoutFlowLanes", "layoutLanes", "layoutLayered", "layoutForce",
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

    def _run(self, nodes, edges, script_tail, canvas_width=1200, data=None,
             extra_funcs="", extra_globals=""):
        if not self.node:
            self.skipTest("未找到 node，无法执行画布布局 JS")
        harness = "\n".join([
            "let pendingPre = null;",
            "let selected = new Set(), history = [], redoStack = [];",
            f"const CANVAS = {{ width: {canvas_width}, height: 900 }};",
            f"const DATA = {json.dumps(data or {'lanes': [], 'stage_bands': []})};",
            "const MIN_READABLE_PX = 24, MAX_ROW_NODES = 12;",
            "const toasts = [];",
            "function toast(m){ toasts.push(m); }",
            "function render(){} function fitView(){} function initNav(){}",
            f"let nodes = {json.dumps(nodes)};",
            f"let edges = {json.dumps(edges)};",
            extra_globals,
            self.funcs,
            extra_funcs,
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
        res = self._run(self._flow_nodes(),
                        [{"from": "cell:user_ui:trigger", "to": "cell:user_ui:pay"}], script)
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


    def _multi_row_nodes(self, tier=""):
        """21 个宽 150 的节点（画布 1400 → 每行 7 个，共 3 行），初始坐标是力导向后的非零随机位。"""
        return [
            {"id": f"n{i}", "label": f"节点{i}", "type": "cell", "layer": "cell",
             "tier": tier, "x": 905 + i * 7, "y": 703 + i * 5, "w": 150, "h": 60}
            for i in range(21)
        ]

    _MULTI_ROW_SCRIPT = """
const out = {};
const initial = pos();
layoutLayered();
out.l1 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
layoutForce();
out.force = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
layoutLayered();
out.l2 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
layoutLayered();
out.l3 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
out.initial = initial;
console.log(JSON.stringify(out));
"""

    def _assert_multi_row(self, tier, expected_toast):
        nodes = self._multi_row_nodes(tier)
        res = self._run(nodes, [{"from": "n0", "to": "n1"}],
                        self._MULTI_ROW_SCRIPT, canvas_width=1400)
        initial, l1, force, l2, l3 = (res["initial"], res["l1"], res["force"],
                                      res["l2"], res["l3"])
        # 1) 分层后所有非 pinned 节点都被重新放置，且确实拆成多行（≥3 个不同 y）
        self.assertEqual(l1["history"], 1)
        self.assertGreaterEqual(len({p[1] for p in l1["pos"].values()}), 3,
                                f"21 个节点应拆成至少 3 行：{sorted({p[1] for p in l1['pos'].values()})}")
        stuck = [nid for nid, p in l1["pos"].items() if p == initial[nid]]
        self.assertEqual(stuck, [], f"分层后不应有节点停在初始坐标：{stuck}")
        # 2) 力导向与分层坐标不同
        self.assertNotEqual(force["pos"], l1["pos"])
        # 3) 力导向后再分层：每个节点都回到确定的分层坐标，不残留力导向坐标
        self.assertEqual(l2["pos"], l1["pos"], "多行分层结果应可重现且覆盖全部节点")
        self.assertEqual(l2["history"], 3)
        self.assertEqual(l2["toast"], expected_toast)
        self.assertEqual(l3["pos"], l1["pos"])
        self.assertEqual(l3["history"], 3, "重复分层无变化不得再入撤销栈")
        self.assertEqual(l3["toast"], "已是最新布局")

    def test_multi_row_layered_flow_canvas_all_nodes_placed(self):
        """tier 为空的流程画布（#31 实测形态）：多行拆分后所有节点都要被放置。"""
        self._assert_multi_row("", "已分层布局")

    def test_multi_row_lanes_tier_branch_all_nodes_placed(self):
        """tier 非空的泳道分支：同一泳道超过一行时所有节点都要被放置。"""
        self._assert_multi_row("service", "已分层布局(三层泳道)")


    def _flow_grid_fixture(self):
        """21 个 actor×stage 格子节点（3 角色 × 7 阶段），坐标与 arch_flow 初始值同源。"""
        actors = ["user_ui", "api", "worker"]
        stages = ["trigger", "validate", "execute", "persist", "notify", "deliver", "unlabeled"]
        lanes = [{"id": a, "name": a, "y": 110 + j * 80, "h": 80, "count": 7}
                 for j, a in enumerate(actors)]
        stage_bands = [{"id": s, "name": s, "x": 120 + i * 168, "w": 150, "count": 3}
                       for i, s in enumerate(stages)]
        nodes = []
        for j, a in enumerate(actors):
            for i, s in enumerate(stages):
                nodes.append({
                    "id": f"cell:{a}:{s}", "type": "cell", "label": "2 个模块",
                    "layer": "cell", "tier": "",
                    "x": stage_bands[i]["x"], "y": lanes[j]["y"] + 16,
                    "w": 150, "h": 64,
                    "props": {"actor": a, "stage": s},
                })
        edges = [
            {"id": "e1", "from": "cell:user_ui:trigger", "to": "cell:api:validate"},
            {"id": "e2", "from": "cell:api:validate", "to": "cell:worker:execute"},
        ]
        return nodes, edges, {"lanes": lanes, "stage_bands": stage_bands}

    def test_flow_canvas_layered_restores_actor_stage_lanes(self):
        """#32：流程画布分层布局必须按 actor 行 × stage 列恢复，而不是通用 7×3 网格。"""
        nodes, edges, data = self._flow_grid_fixture()
        script = """
const out = {};
out.initial = pos();
layoutLayered();
out.l0 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
layoutForce();
out.force = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
layoutLayered();
out.l1 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
layoutLayered();
out.l2 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
console.log(JSON.stringify(out));
"""
        res = self._run(nodes, edges, script, canvas_width=1400, data=data)
        initial, l0, force, l1, l2 = (res["initial"], res["l0"], res["force"],
                                     res["l1"], res["l2"])
        self.assertEqual(l0["pos"], initial, "已在泳道位置时再分层应不变")
        self.assertEqual(l0["history"], 0)
        self.assertEqual(l0["toast"], "已是最新布局")
        self.assertNotEqual(force["pos"], initial, "有连线时力导向应改变坐标")
        self.assertEqual(force["history"], 1)
        self.assertEqual(force["toast"], "已力导向布局")
        self.assertEqual(l1["pos"], initial, "分层布局应恢复 actor 行 × stage 列的初始坐标")
        self.assertEqual(l1["history"], 2)
        self.assertEqual(l1["toast"], "已分层布局(角色×阶段泳道)")
        # 明确断言行列语义：3 个 actor 行、7 个 stage 列，且每个节点的坐标与自身 actor/stage 对齐
        self.assertEqual(len({p[1] for p in l1["pos"].values()}), 3, "应保留 3 条角色行，而非压成 7×3 通用网格")
        self.assertEqual(len({p[0] for p in l1["pos"].values()}), 7, "应保留 7 个阶段列")
        lane_y = {l["id"]: l["y"] + 16 for l in data["lanes"]}
        stage_x = {s["id"]: s["x"] for s in data["stage_bands"]}
        for n in nodes:
            x, y = l1["pos"][n["id"]]
            self.assertAlmostEqual(x, stage_x[n["props"]["stage"]], places=2)
            self.assertAlmostEqual(y, lane_y[n["props"]["actor"]], places=2)
        # 角色行不等于按 label 排序形成的均匀 7 列网格：同一行应有同 actor 的 7 个节点
        row_actors = {}
        for n in nodes:
            row_actors.setdefault(l1["pos"][n["id"]][1], set()).add(n["props"]["actor"])
        self.assertTrue(all(len(v) == 1 for v in row_actors.values()),
                        f"每一行只能是一个 actor 的节点：{row_actors}")
        self.assertEqual(l2["pos"], initial)
        self.assertEqual(l2["history"], 2)
        self.assertEqual(l2["toast"], "已是最新布局")

    def test_flow_canvas_zero_edges_force_is_refused(self):
        """#32：0 条连线时力导向不得覆盖泳道布局，也不得入撤销栈，并给出原因。"""
        nodes, _edges, data = self._flow_grid_fixture()
        script = """
const initial = pos();
layoutForce();
console.log(JSON.stringify({ initial, moved: pos(), history: history.length, toast: toasts[toasts.length-1] }));
"""
        res = self._run(nodes, [], script, canvas_width=1400, data=data)
        self.assertEqual(res["moved"], res["initial"], "0 连线时力导向不得移动节点")
        self.assertEqual(res["history"], 0, "0 连线拒绝执行不得写撤销栈")
        self.assertIn("没有连线", res["toast"])

    def test_flow_canvas_duplicate_same_cell_offsets_copy(self):
        """同格多节点（复制带 actor/stage 的节点）分层布局后必须错位，不能完全重叠。"""
        nodes, edges, data = self._flow_grid_fixture()
        src = nodes[0]
        dup = {
            "id": "cell:user_ui:trigger-copy", "type": "cell", "label": "2 个模块 (副本)",
            "layer": "cell", "tier": "",
            "x": src["x"] + 30, "y": src["y"] + 30, "w": 150, "h": 64,
            "props": {"actor": src["props"]["actor"], "stage": src["props"]["stage"]},
        }
        script = """
const out = {};
layoutLayered();
out.l1 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
layoutLayered();
out.l2 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
console.log(JSON.stringify(out));
"""
        res = self._run(nodes + [dup], edges, script, canvas_width=1400, data=data)
        p_src = res["l1"]["pos"][src["id"]]
        p_dup = res["l1"]["pos"][dup["id"]]
        self.assertEqual(p_src, [src["x"], src["y"]], "原节点应回到原泳道坐标")
        self.assertNotEqual(p_dup, p_src, "同格副本不能与原节点完全重叠")
        self.assertEqual(p_dup[0] - p_src[0], 24)
        self.assertEqual(p_dup[1] - p_src[1], 24)
        self.assertEqual(res["l2"]["pos"], res["l1"]["pos"], "错位结果应可重现")
        self.assertEqual(res["l2"]["history"], res["l1"]["history"], "重复分层无变化不得入撤销栈")
        self.assertEqual(res["l2"]["toast"], "已是最新布局")

    def test_flow_canvas_unmapped_node_gets_fallback_position(self):
        """流程画布上无 actor/stage 的节点也要被安置（不再留在任意坐标）。"""
        nodes, edges, data = self._flow_grid_fixture()
        extra = {"id": "new-node", "type": "node", "label": "新节点",
                 "x": 17, "y": 19, "w": 180, "h": 60,
                 "layer": "default", "props": {}}
        script = """
const out = {};
layoutLayered();
out.l1 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
layoutLayered();
out.l2 = { pos: pos(), history: history.length, toast: toasts[toasts.length-1] };
console.log(JSON.stringify(out));
"""
        res = self._run(nodes + [extra], edges, script, canvas_width=1400, data=data)
        l1, l2 = res["l1"], res["l2"]
        self.assertNotEqual(l1["pos"]["new-node"], [17, 19],
                            "未映射 actor/stage 的节点也要被泳道布局安置")
        max_bottom = max(l["y"] + l["h"] for l in data["lanes"])
        self.assertGreater(l1["pos"]["new-node"][1], max_bottom,
                           "兜底行应放在所有泳道下方，不压住泳道格子")
        # 已映射节点仍按 actor 行 × stage 列原位
        lane_y = {l["id"]: l["y"] + 16 for l in data["lanes"]}
        stage_x = {s["id"]: s["x"] for s in data["stage_bands"]}
        p = l1["pos"]["cell:api:validate"]
        self.assertAlmostEqual(p[0], stage_x["validate"], places=2)
        self.assertAlmostEqual(p[1], lane_y["api"], places=2)
        self.assertEqual(l2["pos"], l1["pos"])
        self.assertEqual(l2["history"], l1["history"])
        self.assertEqual(l2["toast"], "已是最新布局")

    def test_menu_add_node_on_flow_canvas_gets_default_props_and_lane_position(self):
        """流程画布上「添加节点」给默认 actor/stage 并按泳道格错位安置。"""
        nodes, edges, data = self._flow_grid_fixture()
        html = render_canvas({"canvas": {"title": "t"}, "nodes": nodes, "edges": edges})
        extra_funcs = "\n".join([
            _extract_function(html, "menuAddNode"),
            _extract_function(html, "menuDuplicate"),
        ])
        script = """
ctxTarget = { kind: 'canvas', wx: 500, wy: 400 };
menuAddNode();
const added = nodes[nodes.length - 1];
const addedProps = Object.assign({}, added.props);
layoutLayered();
const base = nodes.find(n => n.id === 'cell:user_ui:trigger');
const after = nodes.find(n => n.id === added.id);
console.log(JSON.stringify({
  props: addedProps,
  addedPos: [Math.round(after.x * 100) / 100, Math.round(after.y * 100) / 100],
  basePos: [base.x, base.y],
}));
"""
        res = self._run(nodes, edges, script, canvas_width=1400, data=data,
                        extra_funcs=extra_funcs,
                        extra_globals=("let ctxTarget = null; function openProps(){}"))
        self.assertEqual(res["props"].get("actor"), data["lanes"][0]["id"])
        self.assertEqual(res["props"].get("stage"), data["stage_bands"][0]["id"])
        self.assertNotEqual(res["addedPos"], res["basePos"],
                            "新节点应被安置且不与同格已有节点重叠")
        self.assertEqual(res["addedPos"][0] - res["basePos"][0], 24)
        self.assertEqual(res["addedPos"][1] - res["basePos"][1], 24)

    def test_zero_edges_force_button_marked_disabled_in_html(self):
        html = render_canvas({"canvas": {"title": "t"}, "nodes": [], "edges": []})
        self.assertIn('id="btnLayoutForce"', html)
        self.assertIn("function syncForceButton()", html)
        self.assertIn("当前画布没有连线，无法力导向布局", html)
        self.assertIn("syncForceButton();", html)


if __name__ == "__main__":
    unittest.main()
