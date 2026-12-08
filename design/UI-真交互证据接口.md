# UI 真交互证据接口

> 2026-11-30。目的：让 UI 能核验「AI 说做了的事真的调用了工具」，而不是只渲染模型自述。
> 结论：**dsh 原生已有完整证据链，不需要新增埋点或新建索引**。UI 只需接入。

## 1. 已有能力（不要重复造轮子）

| 能力 | 位置 | 说明 |
|---|---|---|
| `tool/call` 事件 | `packages/core/session/src/types.ts:369` | `{turn, step, callId, name, arguments}`，`arguments` 是模型原样产出的 JSON 字符串 |
| `tool/result` 事件 | 同文件 `:378-392` | `{turn, step, message, error?, meta?}`，`error:{name,code,reason?}` 是结构化失败身份 |
| 会话只读查询 | `packages/experimental/tool-session-query` | 五个工具：`session_search` / `session_event_search` / `session_trace` / `session_event_trace` / `session_event_read` |
| 查询引擎 | `packages/session-query/session-query/src/` | `readColdSessionLog`、`buildSessionEventRecords`、`buildSessionEventSearchDocuments`、`extractSessionEventText` |
| 会话内工具行 UI | `packages/client/ui-tool` | ToolRow / details-row / diff-card / spill-policy-terminal 等 |
| 运行诊断 | `packages/experimental/inspector` | Chrome DevTools + CDP，NodeJS 诊断（**不是**工具调用轨迹，别混用） |

## 2. 关键发现：`tool/call` 是 `log-only`

实测（`verify-session-evidence.mjs`）：

- `tool/call` 的 `surface = 'log-only'` —— **不在模型上下文里，但日志可查**
- `tool/result` 的 `surface = 'current'` —— 结果展示在对话里

这是理想的审计形态：模型看不到自己的调用记录被单独留存，人可以在事后查到。
UI 的证据面板应明确标注「此条来自日志，非对话正文」。

## 3. UI 能拿到的字段

### 3.1 结构化字段（用 `session_event_read` 读原始事件）

| 字段 | 来源 | 用途 |
|---|---|---|
| `callId` | `tool/call.data.callId` | **真调用的唯一标识**，与 `tool/result` 配对；这是「真调用 vs 编造」的分界线 |
| `name` | `tool/call.data.name` | 工具名，如 `coderef_audit` |
| `arguments` | `tool/call.data.arguments` | 模型原样参数（JSON 字符串，未解析） |
| `turn` / `step` | 两事件都有 | 定位在对话中的位置 |
| `message.content` | `tool/result.data.message` | 结果文本 |
| `error.name` / `error.code` / `error.reason` | `tool/result.data.error` | 结构化失败身份 |
| `time` | 事件层 | 时间戳 |

### 3.2 全文检索字段（用 `session_event_search`）

`buildSessionEventSearchDocuments` 产出 `{sessionId, seq, type, time, surface, text}`：

- `tool/call` 的 `text` = `name` + `arguments`（实测：`"coderef_audit\n{\"project_path\":\"/repo\"}"`）
- `tool/result` 的 `text` = 结果内容 + `error.name` + `error.code`（实测：`"内核请求超时\nKernelError\nETIMEDOUT"`）

**注意**：搜索文档里**没有** `callId`——要结构化 ID 必须读原始事件。

## 4. 权限边界：项目级助理天然合规

`tool-session-query` 的 README 与 `packages/experimental/tool-session-query/src/workspace-access.ts:96-97`：

- 该包是 **opt-in**，启用后每次模型请求增加固定指引与五个工具 schema
- 授权单位是 **cwd（项目根），不是 session**：同会话比 cwd，跨会话只要
  `caller.header.cwd === target.header.cwd` 就允许（`workspace-access.ts:96-97`）
- 没有 cwd 的调用方只能检查自己
- 搜索会排除调用方会话，达到结果上限时要求缩小查询

**结论**：项目级助理挂载时绑定项目 cwd，查同项目下所有会话就是**合法的同 cwd 查询**，
不是"跨会话越权"。这是会话级助理才会遇到的问题——我们做的是项目级助理，天然对齐。

### 4.1 唯一的边界：projectRoot 与会话 cwd 可能分叉

实测（2026-11-30）：

| 项 | 来源 | 默认值 |
|---|---|---|
| 插件 `projectRoot` | `mods/coderef-dsh/src/index.js:133` | `resolve(options.projectRoot ?? process.cwd())` |
| 会话 `header.cwd` | `packages/core/session/src/index.ts:1276`，源头 `session-controller` 的 cwd 参数 | 启动会话时的工作目录 |

**默认同源**（都来自启动时的工作目录）。但若用户显式配了 `options.projectRoot`
与会话 cwd 不同，梦 AI 按项目 A 建、证据查询按 cwd B 授权，就会查不到。

**要求**：UI/助理绑定项目时必须用**同一个 cwd 值**——要么都用会话 cwd，
要么在配置分叉时显式提示"证据查询按会话 cwd，梦 AI 记忆按 projectRoot，两者不一致"。
不许静默假设它们相等。

## 5. 构造/过滤事件时的三个坑（实测踩过）

写 UI 的查询逻辑时如果自己构造事件流（测试/回放场景），必须满足：

1. `seq` 从 0 **连续**——否则 `foldSurface` 报 `not contiguous`
2. `tool/call` 是 log-only，**不能带 `surfaceOp`**
3. `tool/result` 是 surface-eligible，**必须带 `surfaceOp:'append'`**（`user/message` 同理）

直接调 `extractSessionEventText(event)` 不需要完整事件流——它只读单个事件的数据。

## 6. 给 UI 的建议接入方式

```
证据面板（按需展开，非常驻）——项目级，不是会话级
  ├─ 入口：梦 AI 助理的「看依据」/ 侧边栏「这个项目的依据」
  ├─ 查询范围：同一 cwd（项目根）下的所有会话，跨会话聚合
  ├─ 查询：session_search 找同 cwd 会话
  │        → session_event_search 按工具名/项目路径检索
  │        → session_event_read 读原始事件拿 callId
  ├─ 展示：会话 / callId 缩写 / 工具名 / 时间 / 参数摘要 / 结果状态 / error.code
  └─ 标注：「来自项目会话日志（log-only），非对话正文」
```

**不要**把证据面板做成常驻——用户明确说不做常驻内部机制。
它是按需审计入口：平时不出现，人被追问或想核验时才展开。

## 7. 与「项目级梦 AI 侧边小助理」的关系

**两者都是项目级，不是会话级**——这是本轮最重要的定位修正：

- 梦 AI 的记忆本来就是按 `project_path` 组织的（`core/dream_memory.py:30-38`
  的 `_pp(project_path)` / `index_path(project_path)`），同项目所有会话读同一份
  `decisions/pitfalls/notes`——**项目在就在，会话结束不影响**
- 证据查询的授权单位也是 cwd（项目根），同项目所有会话可查

| | 会话级（错误理解） | 项目级（正确定位） |
|---|---|---|
| 证据查询 | 当前会话的 `tool/call` | 同 cwd 下**所有会话**的 `tool/call` 聚合 |
| 助理记忆 | 这次对话的上下文 | 项目持久化的 `decisions/pitfalls/notes` |
| 生命周期 | 会话结束就没了 | 项目在就在 |

两者都是侧边形态，但不是一回事：

- **梦 AI 助理**：异步观察/决策/猜测，说话带证据语气，可追问
- **证据面板**：结构化调用记录，回答"这个项目里真的做了吗"

梦 AI 说「我注意到 X」时，旁边的「看依据」跳到**证据面板**，
列出同项目所有会话里关于 X 的 `tool/call` + `tool/result`。这条连线是 UI 的关键交互——
它把"助理说的话"和"项目里真发生过的事"绑起来。

## 8. 本轮验证（三份）

| 脚本 | 结果 | 口径 |
|---|---|---|
| `verify-session-evidence.mjs` | 6 checks | 合成事件，验证 dsh 事件提取 API 的**形状**（log-only 等）；非真会话 |
| `verify-project-evidence.mjs` | 4 checks | **真实 `ctx.sessionQuery` 端到端**——装配 cordis Context + SessionStore + ProjectionRegistry + SessionQueryEngine，三个真实内存会话 |
| `verify-project-dream.mjs` | 3 checks | 断言 1 真内核；断言 2 真内核调用 + 契约/形状级结论（**未验证"写入后跨会话读取"**）；断言 3 真内核字段 + 源码级分级 |

### 项目级证据检索已实测成立

`verify-project-evidence.mjs` 证明：

- 同 cwd 的两个会话，`tool/call` 可用 `ctx.sessionQuery.filterSessions([{kind:'cwd',values:[cwd]}])`
  → `filterEvents` → `readEvent` 聚合检索
- 不同 cwd 的会话被隔离；授权边界（同 cwd 目标通过、跨 cwd 目标被拒）成立
- 聚合结果带 `callId` / `name` / `time` / `surface='log-only'`——UI 证据面板字段齐全

**预设纠错**：本文先前版本说"零依赖跑不了 `SessionQueryEngine`，只能退一步做纯函数形状验证"——
**错了**。真实引擎是 Cordis Service（`static inject=['sessions']`），装配 Context + SessionStore +
ProjectionRegistry 后即可用，无需 sqlite 后端（sqlite 只负责排序全文搜索，非 cwd 聚合所需）。

**统一边界**：三份脚本的事件都是按 `packages/core/session/src/types.ts:369` 真实形状**合成**的，
非模型真实产生的工具调用；SQLite 持久化冷会话与实际 UI 权限环境未覆盖。
**口径纪律**：形状验证就是形状验证，不冒充真内核/真会话能力验证。
