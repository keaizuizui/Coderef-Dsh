---
name: coderef
description: 在 CodeRef 6.X 常驻插件里编排确定性审计、知识图谱查询、架构诊断、治理立项与创新沉淀。用户问「这项目健康吗 / 谁在调用它 / 这块能不能动 / 这条流程还完整吗 / 有什么值得复用的设计」时使用。结论来自静态分析，不来自猜测。
---

# CodeRef 6.X 使用指南

6.X 不是一套 MCP 工具。判定层已经随插件装进宿主，`coderef_*` 工具直接可调，
结论还会主动写进下一轮上下文（`[常驻]` / `[拦截]` / `[能力]` 那几段）。
这个 skill 只回答一件事：**什么话该走哪条路由，以及哪些话不该由你说。**

## 三条铁律

1. **不编造结论。** 工具没返回的分数、命中数、模块名一律不写。没有数据就写
   「不可评」，不写「良好」「没问题」「应该是 0」。`unknown` 是结论，不是待办。
2. **先证据后结论。** 说「这段有问题」之前，先拿到证据：findings 的
   `file:line`、`coderef_query` 的调用点、`coderef_flow_verify` 的步骤状态。
   拿不到证据就只描述现象，并把「需要哪一步才能确认」写出来。
3. **报告只给路径，不替模型下结论。** `coderef_report` / `coderef_interpret`
   回的是页面路径与降级标记；健康分、维度评级由人打开页面看。不要替页面
   总结成「满分 / 良好」，也不要把 `SKIP` 说成「通过」。

## 五条路由

| 用户说的话 | 先调 | 出口 |
|---|---|---|
| 「这项目健康吗 / 有没有安全问题」 | `coderef_audit`（首次）或 `coderef_scan`（单维度） | findings + `coderef_interpret(action=health)` |
| 「谁调用了它 / 改这里会影响谁 / 这个符号在哪」 | `coderef_query`（callers / callees / impact / search） | 命中列表或「图谱里没有」 |
| 「架构乱不乱 / 能不能动这块 / 这条流程还完整吗」 | `coderef_arch_audit`、`coderef_flow_verify`、`coderef_arch_gap` | 确定性诊断，不改代码 |
| 「这个问题要成批修 / 立个项」 | `coderef_gov_start` → `coderef_gov_workspace` | 阶段机与人签字门 |
| 「有什么值得复用的设计 / 沉淀一下」 | `coderef_asset_chain`、`coderef_retrofit_sign` | 证据达标的资产候选 |

### 1. 审计 — 体检，不做判断

- 首次跑 `coderef_audit`（11 个检测器一次全量，构建图谱）；写完一个模块想自查
  用 `coderef_scan`（先 `coderef_scan_list` 看维度）。
- 想先知道该增量还是全量，问 `coderef_audit_advisor`。
- 零命中是**一个需要核对的结论**：先看图谱/审计产物是否存在（见陷阱 3），
  再谈「没发现问题」。
- 审查结论（`coderef_review` / `coderef_eval`）是 LLM 软判断，可以引用，但不能
  覆盖静态工具的确定性结果。

### 2. 图谱 — 用查询代替 grep

- `coderef_query` 支持 callers / callees / impact / search 等；一个查询顶十次
  grep，也省 10–100 倍 token。
- 图谱回答的是**静态可见的调用关系**：动态导入、装饰器注册、工厂登记要靠
  `coderef_dynamic_probe` 补，别把「图谱没有」直接说成「没人调用」。
- 图谱不存在时 `coderef_query` 会如实说「请先跑审计」，那是状态不是故障。

### 3. 架构 — 只诊断，不动手

- `coderef_arch_audit` 给 0–10 健康度与四类腐化（循环依赖 / 上帝模块 / 分层
  违例 / 模块过大）；`coderef_arch_gap` 给确定性差距；`coderef_flow_verify` 答
  「入口 A 的管线覆盖没覆盖步骤 B→C」（ordered / in_pipeline / outside / missing）。
- 想给人看，用 `coderef_arch_canvas`（业务树 + 泳道）或 `coderef_flow_canvas`。
- `missing` / `outside` 是诚实状态，不是「工具坏了」；不要为了好看改写成
  「已覆盖」。

### 4. 治理 — 有立项、有签字

- 只有用户明确要「成批修 / 立项」时才进 `coderef_gov_start`；单步推进不需要
  额外确认（默认 `confirm=auto` 本就不拦单步）。
- 阶段机的状态由宿主持有，问进度用 `coderef_gov_workspace`，别凭记忆复述。
- 「状态变更必须人签字」是制度不是障碍：`coderef_gov_transition` 需要
  `coderef_gov_confirm` 的确认记录，拿不到就停下来说清楚缺什么。
- `coderef_gov_pipeline` 不暴露给模型：批量自动化超出模型可见工具的职责。

### 5. 创新 — 有门槛的沉淀

- `coderef_asset_chain` 看已固化的创新资产；`coderef_retrofit_sign` 处理复刻
  签名/确认。门槛是「≥2 处采用 + 证据防污染」，达不到就说达不到。
- 复刻**不自动改源码**：给出候选与落点，改动仍走正常的变更守护。
- 资产数是 0 只说明「还没沉淀」，不等于「项目没有创新」。

## 三个陷阱

1. **MCP 已经移除。** 不要去找 `mcp__coderef__*`、不要假设有 MCP server 或
   `CODEREF_TOOL_PROFILE` 能切出另一套工具面；6.X 只有这些 `coderef_*` 工具。
   用户提到旧文档里的 MCP 入口时，直接说「6.X 不走 MCP」并给出对应工具名。
2. **lite profile。** 精简档只保留核心入口，部分工具不可见。工具不存在时先确认
   是不是 lite，而不是断言「这个产品没有这个能力」；需要深挖就请用户切回
   full，或走 `coderef_plan` / `coderef_execute` 链。
3. **图谱不存在 ≠ 0 命中。** 「图谱还没建」和「查了但没有」是两件事：前者要先
   `coderef_audit`，后者才是「这个符号没有调用者」。混为一谈会给出一个看起来
   确定、其实没查过的结论。

## 页面：两条路径，两个读者

| 路径 | 是什么 | 给谁 |
|---|---|---|
| `.coderef/report/plain/index.html` | 人话报告，**用户入口**（常驻层每轮维护） | 不懂代码的人 |
| `.coderef/report/html/index.html` | 五 Tab 页（概览 / 架构 / 产品 / UX / 技术），**技术深挖页** | 想看证据的人 |

- 工具只回路径，网页内容不进上下文；需要细节就读 `coderef_docs_read`。
- 页面比数据旧时会自己说「比本轮检查旧」，照实转述，不要补一句「应该是最新的」。

## 梦与记忆

- `coderef_dream` 是只读入口：`status` / `read` / `drafts` / `evals`。补梦由常驻层
  按时机触发，模型不能叫醒自己；草稿应用前必须用户确认。
- 梦是**假设**，不是审计结论。引用时标注「这是梦里的假设，证据是 …」。
- `coderef_memory` 的 query / quality 是只读能力；同步归后台。

## 交付前自检

- 结论里的每个数字都能指回一次工具调用或一个产物路径。
- 没跑过的维度写「不可评」，没配置 LLM 导致 `SKIP` 的照实说。
- 给用户的下一步只有一两件真要做的事，不铺十项待办。
