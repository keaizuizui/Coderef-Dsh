# 只读诊断路由：审计 / 图谱 / 架构

这三条路由的共同点：**只出诊断，不动代码**。任何「要不要改」的决定由人做。

## 1. 审计（`coderef_audit` / `coderef_scan`）

- 首次全量用 `coderef_audit`（11 个检测器 + 建图谱）；写完一个模块想自查用
  `coderef_scan`（先 `coderef_scan_list` 看维度）。
- 增量还是全量拿不准，问 `coderef_audit_advisor`。
- **零命中是一个需要核对的结论**：先看图谱/审计产物是否存在（见「图谱不存在」陷阱），
  再谈「没发现问题」。
- `coderef_review` / `coderef_eval` 是 LLM 软判断：可以引用，但不能覆盖静态工具的
  确定性结果。

## 2. 图谱（`coderef_query`）

- 支持 callers / callees / impact / search；一个查询顶十次 grep，也省 10–100 倍 token。
- 回答的是**静态可见的调用关系**：动态导入、装饰器注册、工厂登记要靠
  `coderef_dynamic_probe` 补。别把「图谱没有」直接说成「没人调用」。
- 图谱不存在时它会如实说「请先跑审计」——那是状态，不是故障。

## 3. 架构（`coderef_arch_audit` / `coderef_arch_gap` / `coderef_flow_verify`）

- `coderef_arch_audit`：0–10 健康度 + 四类腐化（循环依赖 / 上帝模块 / 分层违例 / 模块过大）。
- `coderef_arch_gap`：确定性差距清单。
- `coderef_flow_verify`：答「入口 A 的管线覆盖没覆盖步骤 B→C」，四个状态
  `ordered / in_pipeline / outside / missing`。
- 想给人看：`coderef_arch_canvas`（业务树 + 泳道）或 `coderef_flow_canvas`。
- `missing` / `outside` 是**诚实状态**，不是「工具坏了」；不要为了好看改写成「已覆盖」。

## 常见误判

| 现象 | 正确解读 | 错误解读 |
|---|---|---|
| 零命中 | 需要核对产物是否生成 | 「项目没问题」 |
| 图谱无结果 | 静态不可见，可能动态调用 | 「没人调用」 |
| `SKIP` | 没配置 LLM，这一维度没跑 | 「通过」 |
| `missing` 步骤 | 流程确实缺这一步 | 「工具误报」 |

## 出口

- 结论要给人看：`coderef_interpret(action=health)` 或 `coderef_report`，只回路径。
- 结论要成批修：转到 `references/governance.md`。
- 结论要沉淀：转到 `references/asset.md`。
- 每条结论引用前，回工具取当次结果——**注入不是证据**。
