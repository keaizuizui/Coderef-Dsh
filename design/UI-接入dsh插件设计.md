# UI 如何真正接进 deepseek-Hermes（dsh）

> 阶段二十三 B 批 · 只读调研 + 设计文档 · 2026-12-01
>
> **本轮不修改任何生产代码**：不改 `packages/**`、`src/**`、`test/**`、任何既有 md、内核、`docs-claims.json`。
> 唯一新建文件就是本文档。**方案待用户拍板后再动手。**

标记约定：**✅ 已核实**＝有 `文件:行号` 证据；**⚠️ 推测**＝基于已核实事实的推断，仍需验证；**未找到**＝本轮调研没有找到，不编造。

---

## 0. 结论先行

**要把 UI 真正接进 dsh，必须做一个独立的 Client 侧 Cordis 插件（静态包），用 `ctx.slots.inject(...)` 注册到 dsh 已有的 slot；`mods/ui-prototype.html` 这种独立静态页永远接不进去——它不在 dsh 的 Client 插件组合里，也没有 `ctx`、没有 slot、没有 `ctx.remote`。**

对齐用户说的「隔壁那个测试插件」：`packages/experimental/terminal-panel`（Host 侧后端 + 工具）配 `packages/client/ui-sidebar-terminal`（Client 侧右侧栏标签页），两者**是两个包**，通过 `packages/api/terminal-controller` 这个专门 API 包通信，再由一个 bundle/profile 把整组挂起来（`packages/experimental/terminal-panel/README.zh.md:28-39`；`packages/bundle/web-app/cordis.patch.yml:331`）。我们的 `coderef-dsh` 现在只做了 Host 那一半（`mods/coderef-dsh/src/index.js:61-64`），缺的就是 Client 那一半。

---

## 1. 调研证据（逐项）

### 1.1 Client 插件的标准结构 ✅ 已核实

参考包 A：`@deepseek-ai/dsh-client-ui-sidebar-terminal`（最贴近「隔壁测试插件」的 Client 半）

| 要素 | 证据 |
|---|---|
| 包入口导出 `apply` / `inject` | `packages/client/ui-sidebar-terminal/src/client/index.ts:24`（`inject = ['slots','locale','sidebarRight','sidebarRightTabs','webTerminals','theme','shortcuts']`）、`:30`（`export function apply(ctx: Context)`） |
| 子依赖通过 `import type {} from ...` 做声明合并拉进类型面 | `packages/client/ui-sidebar-terminal/src/client/index.ts:2-12` |
| 用 `ctx.effect()` 承担生命周期 | `packages/client/ui-sidebar-terminal/src/client/index.ts:34-39,55,71,72,76,87,95,100,128` |
| 注册表类型可通过 `declare module` 扩展 | `packages/client/ui-sidebar-terminal/src/client/face.ts:20-25`（扩展 `SidebarRightTabParamsMap`） |
| 文案走 locale 字典，不硬编码 | `packages/client/ui-sidebar-terminal/src/client/index.ts:54,71`（`ctx.locale.bind(namespace)` / `ctx.locale.register(...)`）；AGENTS.md:159（`verify-client-ui-i18n` 拒绝硬编码） |
| Web 组合里挂载它的真实配置行 | `packages/bundle/web-app/cordis.patch.yml:330-331`（`- id: ui-sidebar-terminal` / `name: '@deepseek-ai/dsh-client-ui-sidebar-terminal'`） |

参考包 B：`@deepseek-ai/dsh-client-ui-tool`（最简 slot 注入样例）

| 要素 | 证据 |
|---|---|
| 最小 inject | `packages/client/ui-tool/src/client/apply.ts:24`（`inject = ['slots','remote','sessions']`） |
| 一次注入 + 注册 | `packages/client/ui-tool/src/client/apply.ts:37-45`（`ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name, key, locale, children, inject }, ToolCallTree))`） |
| 子视图作为子插件挂 | `packages/client/ui-tool/src/client/apply.ts:47-56`（`ctx.plugin(bashToolview)` … `ctx.plugin(askQuestionToolview)`） |
| 包根只导出 `apply`/`inject` 与类型 | `packages/client/ui-tool/src/client/index.ts:1-6` |
| Web 组合挂载行 | `packages/bundle/web-app/cordis.patch.yml:379-380` |

**Host 侧与 Client 侧不是一回事** ✅：`mods/coderef-dsh/package.json:1-10` 只有 `./src/index.js` 一个导出、没有 `./client`；`mods/coderef-dsh/src/index.js:64` 的 `inject = ['tools','agents']` 是 Host 服务；`mods/coderef-dsh/src/index.js:11-12` 明确写道「Deliberately free of `@deepseek-ai/dsh-*` imports at runtime」。注意 `mods/coderef-dsh/src/backend/client.js` **不是** DSH Client 插件——它只是到 Python 内核的 JSON-RPC 管道客户端（`mods/coderef-dsh/src/backend/client.js:1-7,54,206-225`）。

### 1.2 可用的 slot 注入点 ✅ 已核实

权威目录：`packages/extensions/cordis-client-runner/src/client/slot-catalog.ts`（每一行都带 `key`/`kind`/`scope`/`source` 字段）。

| slot 名 | kind / scope | 用途 | 证据 |
|---|---|---|---|
| `conversation.chat.node` | keyed / session | 对话节点渲染；已被 `tool-call`、`user`、`assistant-step` 等占满 | `apply.ts:37`；`slot-catalog.ts:498-568` |
| `tool.call.toolview` | keyed（上一项的子 slot） | **业务工具卡片按 wire 工具名注册 aqui**，正是 coderef 工具最直接的入口 | `apply.ts:42`；`packages/client/ui-tool/README.zh.md:38-50`；`docs/cookbook/adding-a-tool.md:94-98` |
| `sidebar.right.pane.tab` | keyed / session | **右侧栏标签页正文**，terminal/document/files/plan/forge/timeline 都挂这里；`keyDomain` 是开放的（无编译期 key 集合） | `packages/client/ui-sidebar-terminal/src/client/index.ts:95-99`；`slot-catalog.ts:4788-4846`（占用者列表 `:4828-4843`） |
| `sidebar.right.pane.tab.title` | keyed / session | 标签页标题 chip | `index.ts:100-102`；`slot-catalog.ts:4849-4902` |
| `sidebar.right.tab.guide.entry` | keyed | 新建标签页的开始页入口 | `index.ts:87-94`；`slot-catalog.ts:5349-5395` |
| `sidebar.right.tab.guide` / `.actions` | chain / list | 开始页容器与操作区 | `slot-catalog.ts:5248-5345` |
| `sidebar.right.tab.menu.item` | list | 标签页菜单项 | `slot-catalog.ts:5399-5457` |
| `conversation.session.header.actions` | list / session | 会话头部操作（terminal 用它监听 Agent 终端） | `index.ts:128-143`；`slot-catalog.ts:2093-2154` |
| `conversation.session.header.actions.subagent.footer` | list | 上一项的子 slot | `slot-catalog.ts:2158-2214` |
| `sidebar.panellist` | list / root | **左侧栏面板行**；同一 id 寻址 root `main` keyed slot | `packages/client/ui-sidebar/README.zh.md:42` |
| `sidebar.panellist.actions` | list / root | 左侧栏「更多」按钮菜单 | `README.zh.md:44`；`slot-catalog.ts:4781-4785` |
| `sidebar.workspaces` / `sidebar.settings` | slot | 左侧栏工作区列表 / 底部设置席位 | `README.zh.md:30,83,95` |
| `sidebar.brand.mark` / `sidebar.brand.name` / `sidebar.toggle.badge` / `sidebar.session.action` | single / HOC | 品牌、折叠徽标、新建会话行装饰 | `README.zh.md:38,50,52` |
| `shell.leading` / `shell.overlay` | 窗口 chrome | 顶部左侧控件 / shell 覆盖层 | `README.zh.md:60`；`ui-sidebar-terminal/src/client/index.ts:165`（overlay 用法被注释，未启用） |
| `conversation.chat.message.images` | — | 消息图片 | `slot-catalog.ts:488-495` |

**未找到**：任何名为 `dream.*`、`coderef.*`、`metrics.*`、`evidence.*` 的现成 slot；也没有「通用数据面板」slot。新增 slot 需要由某个 owner 包先声明，不是插件单方面能造的（声明纪律见 `packages/client/ui-slots/README.zh.md:46-48`：声明即认领、未声明的 slot 注册会在加载时抛错）。

### 1.3 Host → Client 数据通路 ✅ 已核实

已存在的五种通路：

| 通路 | 形态 | 证据 |
|---|---|---|
| 固定 Host 事实 | `ctx.remote.$host`（`RemoteHostFacts`，含 `home` / `isLoopback`） | `packages/api/gateway/src/client/index.ts:117,120-121,204` |
| 快照包装 | `HostObservable<T>` = `{ getSnapshot, subscribe }`，由插件自己把 `ctx.remote.$host` 包成 observable 交给 UI | `ui-tool/src/client/apply.ts:31-34`；`ui-workspace/src/client/index.ts:189-190`；`ui-sidebar-terminal/src/client/face.ts:4,11,17` |
| 转发 Host 事件 | `ctx.remote.$on('key', handler)`，合法键集由 `API_REMOTE_FORWARDED_EVENTS` 单一名单决定 | `packages/api/remotes/src/remote-events.ts:27-59`；`packages/api/remotes/README.zh.md:41-43`；`packages/extensions/ui-cordis/src/client/index.ts:75-77` |
| 流式读取 | `ctx.remote.$stream({ name, open: signal => remote.X.watch(req, signal), ended, carrierFailed })` | `packages/client/ui-trajectory/src/client/watch-tool-result.ts:17-48` |
| 专用 API 包 | 例如 terminal 的 `ctx.webTerminals` 由 `dsh-api-terminal-controller` 的 Client 半提供，插件只声明 inject 即用 | `ui-sidebar-terminal/src/client/index.ts:24,49`；`packages/api/terminal-controller/src/client/index.ts:322` |

关于「工具结果」这一条 ✅：`tool/call` / `tool/result` 是会话事件（`packages/core/session/src/types.ts:369,378-392`），`tool/call` 为 log-only，`tool/result` 携带 `message` / `error` / `meta`；Web Client **不消费** Host 的 `presentCall`/`presentResult`，而是从 raw event + 持久化的 `result.meta` 派生卡片（`docs/cookbook/adding-a-tool.md:68-98`）。`ctx.remote.toolResults.watch({sessionId, seq}, signal)` 只能按给定的 `seq` 观察**单个**工具结果（`ui-trajectory/src/client/watch-tool-result.ts:22-47`），不是跨会话数据接口。

**未找到**：
- 通用的「Client 调用任意 Host 工具」Remote——在 `packages/api/remotes/src/client/index.ts:201-211` 的挂载清单中没有 tools/invoke 类 namespace；仓库内也未找到 `remote.tools` / `tools/call` 形式的 Client API。
- 任何 `coderef.*` / `dream.*` / `sessionQuery` 的 Remote namespace（同上挂载清单）。
- 现成的 coderef 数据给 Client 消费——三个工具的产出目前只有「模型可见文本」：`coderef_metrics_report` 的 output schema 只有 `{report: string}`（`mods/coderef-dsh/src/metrics/indicators.js:353-361`），`coderef_gov_report` 的 `render` 只产出文本且刻意不把整份 HTML 塞进上下文（`mods/coderef-dsh/src/tools/declarations/gov-report.js:100-102,162-239`）。

### 1.4 profile 挂载 ✅ 已核实

| 事实 | 证据 |
|---|---|
| coderef-dsh 当前就是一条 Host patch insert，带 `projectRoot`/`intentDir`/`kernelCommand` 等配置 | `mods/live-test2.patch.yml:1-11` |
| bundle 通过 `$DSH_HOME/profiles/<name>/package.json` 的 `dsh.profile.bundles` 启用，重启 profile 生效 | `packages/experimental/terminal-bundle/README.zh.md:24-26` |
| terminal 类插件用 `cordis:group` + `isolate.terminals` 把后端、面板、工具放同一组 | `packages/experimental/terminal-panel/README.zh.md:28-39` |
| Web 客户端 roster 由 `dsh.client` 行扫描进 `window.__DSH_BOOT__`；client UI 插件作为普通行列在 `cordis.patch.yml` | `packages/bundle/web-app/cordis.patch.yml:32-34`，示例行 `:330-331,379-380` |
| patch 以 id 覆盖，profile 自己的 patch 与 `--patch` 在后；应用只能由 dsh profile 启动 | `packages/bundle/web-app/cordis.patch.yml:1-8`；AGENTS.md:13 |
| 裸插件名必须出现在 resolver manifest 的 `dependencies`，由 `verify-cordis-config` 强制 | AGENTS.md:133 |
| 新增 Remote namespace 依赖源码生成的 `/remote` 产物，并需 facade 显式 `$mount` | `packages/api/remotes/README.zh.md`（「构建边界」节）；`packages/api/remotes/src/client/index.ts:198-223` |

### 1.5 三个 coderef 工具与 UI 的关系 ✅ 已核实

| 工具 | 真实注册点 | 产出形状（已核实） | UI 可用性 |
|---|---|---|---|
| `coderef_operation_memory` | `mods/coderef-dsh/src/index.js:501-525` 经 `createKernelToolDefinitions` 注册 | `recover` 返回 `{status, env_tools[{name,path,location,note}], resources, decisions, conventions, pitfalls, notes, hint}`；render 成文本 | 文本可直接进通用工具卡片；结构化字段目前只在 Host 内存中，Client 拿不到 |
| `coderef_gov_report` | 同 `:501-525` | 四种返回形状（spill 路径 / HTML 产物路径 / `board_html_str` 整份 HTML / `{ok,active_cycle,summary,trend,status_counts,_issues}`）；render 只回路径 + 关键数字 | **不能**直接把 `board_html_str` 塞进 UI；需另行提供结构化摘要或让 Client 打开产物文件（`gov-report.js:8-18,172-239`） |
| `coderef_metrics_report` | `mods/coderef-dsh/src/index.js:531-541` | `{report: string}`，文本里有四个本名指标与四个近似口径，零分母输出「不可算」 | 只有文本，无结构化字段（`indicators.js:18-31,334-368`） |

三个工具都通过 `ctx.tools.register(...)` 注册在 Host（`index.js:518,534,548`），结果会进 Session 日志（`packages/core/session/src/types.ts:378-392`）。这意味着**「把结果渲染进对话」不需要新桥**；「把结构化指标渲染进侧栏」需要新桥或新增 `presentationMeta`。

---

## 2. 四种可行方案对比

| # | 方案 | 形态 | 是否「接进 dsh」 | 数据通路 | 代价 / 边界 |
|---|---|---|---|---|---|
| **A** | **真 Client slot 插件（对话内）**：新建 `dsh-client-ui-coderef`，把 `coderef_*` wire 名注册进 `tool.call.toolview` | 对话里的工具卡片 | ✅ 是（Client 插件 + profile 挂载） | 复用已有 `tool/call`/`tool/result` raw event + `result.meta`；无需新 Remote | 小：1 个 Client 包 + 几张卡片 + i18n + 测试。但要展示结构化数据需给 Host 工具补 `presentationMeta`（`docs/cookbook/adding-a-tool.md:94-98`） |
| **B** | **terminal-panel 式右侧栏插件**：新建 Client 包，注册 `sidebarRightTabs.register({kind:'coderef'})` + `sidebar.right.pane.tab/.title/.guide.entry`，人可旁观/展开 | 右侧栏标签页（与隔壁测试插件同形态） | ✅ 是，且最贴合用户描述 | ⚠️ 需要一条**窄的 Host→Client 供数通道**：新 Remote namespace 或新转发事件（现有清单无 coderef 数据） | 中到大：Host 侧 Remote 贡献 + typert `/remote` 生成 + facade 挂载（`packages/api/remotes/src/client/index.ts:201-211`） + Client 包 + profile/bundle 行 + i18n + 测试；触碰 pre-stable API |
| **C** | **纯 Host 工具 + 现有 UI 渲染**：不改任何插件结构，只让模型调用三个工具、UI 用通用/内置工具卡片呈现 | 对话文本卡片 | ⚠️ 部分：UI 确实在 dsh 内，但不是「梦 AI 侧边助理」形态 | 完全走 `tool/result` 文本 | 最小：零 Client 新包、零新桥。但看不到结构化看板、没有侧栏常驻入口，且 `board_html_str` 不得进上下文（`gov-report.js:8-18`） |
| **D** | **动态 Cordis 浏览器半**（`ui-cordis` + `cordis-client-runner`）：Host 动态包提供纯 JS browser half，`ctx.slots` 注册 UI | 页面内动态装载的面板/卡片 | ✅ 是，但非静态 bundle 形态 | `host.call(method,args)` 调自己的 Host 半 | 中：不新增静态包、不改 bundle roster；但 browser half **纯 JS、无 import、无 JSX**，刷新页面定义不恢复（`packages/extensions/cordis-client-runner/README.zh.md:12,30-32,38-40`），且要用 `sidebarRightTabs` 属 ⚠️ 推测（guard 允许声明服务但未见现成先例，`cordis-client-runner/src/client/guard.ts:194-217`）。适合做验证原型，不宜直接当生产形态 |

### 推荐

**推荐方案 B 作为目标态，但用 A 做第 0 个里程碑（先证明「真的挂进 dsh」），再补一条窄 Remote 完成侧栏。**

理由：

1. 用户要的是「像隔壁测试插件那样挂进 dsh」，唯一与该形态严格一致的是 B——`sidebar.right.pane.tab` + `sidebarRightTabs.register` 就是 terminal-panel 的 Client 半做的事（`ui-sidebar-terminal/src/client/index.ts:72-75,95-102`）。
2. A 是 B 的零风险前置：slot 名、注册方式、wire 工具名配对全部已核实（`ui-tool/README.zh.md:38-50`），不需要碰 pre-stable API，可以先把「独立 HTML 页 → dsh 内 UI」这件事变成真事实。
3. 三个 coderef 工具的结果目前只有文本（§1.5），B 的价值必须建立在「有结构化数据可看」上；直接上 B 会卡在数据桥，先做 A 能让用户尽快看到效果并据此拍板数据口径。
4. D 只当备选：它绕开静态 bundle 挂载，但牺牲了 TypeScript、React、模块 import 与刷新后恢复（`packages/extensions/cordis-client-runner/README.zh.md:30-32,38-40`）。

工作量量级（**仅为量级判断，不是时间估算**）：
- A：小（一个 Client 包 + 若干 card 组件 + locale + client 测试）。
- B：中到大（新增 Host Remote 贡献与代码生成 + facade `$mount` + Client 包 + profile/bundle patch + i18n + client 测试 + consumer 更新与 upgrade guide）。
- D：中（动态包 + browser half 源码 + 审批/运行 UI 接线），但需先验证 `sidebarRightTabs` 可达性。

---

## 3. 最小可行步骤（每步可验证）

> 全部是**后续实施建议**，本轮一步都不执行。

**第 0 步｜先确认「挂进去」的最小闭环（方案 A）**
1. 新建 Client 包骨架：`src/client/index.ts` 导出 `apply`/`inject = ['slots']`，`package.json` 声明 face 专用 tsconfig（AGENTS.md:150）。
2. 对 `coderef_operation_memory` / `coderef_gov_report` / `coderef_metrics_report` 三个 wire 名各注册一个 `tool.call.toolview` 条目，按 `ui-tool/README.zh.md:40-50` 的 owner 载荷读 `callId`/`phase`/`args`/结果文本。
3. 在 Web 组合 patch 增加一行 client 插件（照 `packages/bundle/web-app/cordis.patch.yml:379-380` 的 `ui-tool` 行），并在 resolver manifest 的 `dependencies` 加上包名（AGENTS.md:133）。
4. **验证**：在 dsh profile 下启动 Web，让模型调用这三个工具，确认 UI 出现专用卡片而不是 generic fallback；`verify-client-ui-i18n` 通过。

**第 1 步｜把侧栏形状做出来（方案 B 的 UI 半）**
5. Client 插件增加 `inject: [... 'sidebarRight','sidebarRightTabs','locale', ...]`（照 `ui-sidebar-terminal/src/client/index.ts:24`）。
6. `ctx.sidebarRightTabs.register({ id, kind:'coderef', multiple:true, priority:' builtin'|'extension', title, guide })`（`index.ts:72-75`；契约 `ui-sidebar-right/src/client/tab-registry.ts:253-280`）。
7. 注册 `sidebar.right.pane.tab` / `.title` / `sidebar.right.tab.guide.entry` 三个 slot 条目（`index.ts:87-102`）；需要导航参数类型时照 `face.ts:20-25` 用 `declare module` 扩展 `SidebarRightTabParamsMap`。
8. **验证**：右侧栏出现 coderef 标签页、开始页有入口、能开多个标签、刷新后布局保留（侧栏持久化由 `ui-sidebar-right` 负责，`ui-sidebar-terminal/README.zh.md:36`）。此步可先用 mock 数据验证 UI，不接真数据。

**第 2 步｜补数据桥（最关键，需用户先拍板口径）**
9. 二选一（推荐前者）：
   - **9a 新窄 Remote**：在 coderef-dsh（或新 API 包）里定义只读 `coderefSnapshot(session/projectRoot)` 与 `watch` 流，经 typert 生成 `/remote`，在 `packages/api/remotes/src/client/index.ts:201-211` 的清单里 `$mount` 它；Client 侧 `ctx.remote.$stream(...)` 订阅（`watch-tool-result.ts:25-30`）。**注意**这打破 `mods/coderef-dsh/src/index.js:11-12` 的「零 dsh 运行时 import」原则，需用户明确同意。
   - **9b 转发事件**：在 `packages/api/remotes/src/remote-events.ts:27-59` 加一条 `coderef/snapshot-changed`（`packages/api/remotes/README.zh.md:41-43` 说「多转发一个事件只需在该数组里加一项」），Client 用 `ctx.remote.$on` 收到后重新读取；但这同样触碰 pre-stable API，且事件 payload 只能带小摘要，不能带看板 HTML。
10. 给三个工具补 `output.presentationMeta`（`docs/cookbook/adding-a-tool.md:94-98`），让结构化字段随 `tool/result.meta` 落盘，UI 卡片可复现；**不要**把 `board_html_str` 写进 Remote 或 meta（`gov-report.js:8-18`）。
11. **验证**：真内核跑一次后，侧栏数字与工具文本一致；零分母显示「不可算」而不是 0%（`indicators.js:38-55`）；报告产物路径可从 UI 打开。

**第 3 步｜权限与治理收口**
12. 所有 Client 读取走 `ctx.remoteAccess` / 事件 `resources` 边界（`ui-workspace/src/client/index.ts:170,322`；`remote-events.ts:19-26`）；证据查询按会话 cwd 而非 session 隔离，并在配置分叉时显式提示（`mods/design/UI-真交互证据接口.md:63-77`；`packages/experimental/tool-session-query/src/workspace-access.ts:96-97`）。
13. 若改了 pre-stable API 或持久化类型：更新所有 consumer 并写 upgrade guide（AGENTS.md:5-11）；Client UI 文案全部走 locale（AGENTS.md:159）。

---

## 4. 数据通路图（文字版）

```
┌─ 梦 AI 数据 ──────────────────────────────────────────────────────────┐
│ Python 内核 mods/coderef-ai/core/dream_memory.py:263-310  recover()    │
│   （字段来源见 mods/coderef-dsh/src/tools/declarations/                 │
│      operation-memory.js:10-28）                                        │
│   → JSON-RPC 管道  mods/coderef-dsh/src/backend/client.js:206-225       │
│   → Host 工具 coderef_operation_memory                                 │
│      mods/coderef-dsh/src/tools/declarations/operation-memory.js:45-127 │
│      （env_tools/decisions/…）                                           │
│   → tool/call + tool/result 事件  packages/core/session/src/types.ts:   │
│              :369,378-392  → Session page/follow → Client              │
│   → ① 对话卡片：tool.call.toolview（已有通路，apply.ts:42）             │
│   → ② 侧栏：⚠️ 需第 2 步的新 Remote / 转发事件（现有无桥）              │
└───────────────────────────────────────────────────────────────────────┘

┌─ 证据数据（真调用 vs 编造） ──────────────────────────────────────────┐
│ tool/call（log-only，含 callId/name/arguments）                        │
│   packages/core/session/src/types.ts:369                              │
│   → 会话日志 → Host ctx.sessionQuery / tool-session-query             │
│      mods/design/UI-真交互证据接口.md:29-48,137-145                    │
│      workspace-access.ts:96-97（授权单位 = 会话 cwd）                  │
│   → ⚠️ Client 无直接 sessionQuery Remote（挂载清单无此项）；            │
│      目前只能由模型调 Host 工具后，把结果文本/摘要渲染进对话；          │
│      要做「看依据」侧栏必须走第 2 步的新桥                             │
└───────────────────────────────────────────────────────────────────────┘

┌─ 进度 / 评分数据 ─────────────────────────────────────────────────────┐
│ 落盘证据：.coderef/audit_log/*.jsonl、intent bindings、stage attempt、  │
│           git 历史  → mods/coderef-dsh/src/metrics/collector.js        │
│   → coderef_metrics_report                                             │
│      mods/coderef-dsh/src/metrics/indicators.js:334-368                │
│      （四个本名指标 + 四个近似口径，零分母=null）                      │
│   → coderef_gov_report                                                 │
│      mods/coderef-dsh/src/tools/declarations/gov-report.js:44-102      │
│      （摘要数字 + HTML 产物路径；board_html_str 不进上下文）           │
│   → ① 对话卡片（文本，已有通路）                                       │
│   → ② 侧栏评分卡：需 presentationMeta 或新 Remote（第 2 步）           │
└───────────────────────────────────────────────────────────────────────┘

共同落点：Client 插件（packages/client/…）→ slot 渲染 → dsh Web/Desktop UI
挂载方式：dsh profile 的 bundle / cordis.patch.yml（不是独立 html 文件）
```

---

## 5. 风险与未决项

1. **pre-stable API**：新增 slot 条目只是 `ctx.slots.inject` + `declare module` 声明合并（`ui-slots/README.zh.md:46-48,58`）；但新增 Remote namespace / 转发事件会改 `packages/api/remotes/**`，按 AGENTS.md:5-11 必须更新所有 consumer，外部可感知的破坏性变更还要写 upgrade guide。**需用户拍板是否接受改上游**。
2. **架构原则冲突**：`mods/coderef-dsh/src/index.js:11-12` 刻意让 Host 插件零 `@deepseek-ai/dsh-*` 运行时 import 以隔离上游 pre-stable 变更；方案 B 的数据桥必然打破这一点（Remote 贡献需要生成产物与 facade 挂载）。替代做法是另建一个薄 API 包，但仍是新包 + 新依赖。**这是最需要用户拍板的一项。**
3. **数据口径**：`board_html_str` 是整份 HTML，禁止进模型上下文与 Remote/meta（`gov-report.js:8-18`）；四个近似口径必须改名并带 `isApproximation`/`proxyFor`（`indicators.js:18-31,187-196`）；零分母必须显示「不可算」（`indicators.js:38-55`）。UI 设计若把这些当成正面结论，就是失真。
4. **权限边界**：Client 读到的数据必须经 `ctx.remoteAccess` / 事件 `resources`（`remote-events.ts:19-26`）；证据面板按 cwd 而非 session 授权（`UI-真交互证据接口.md:50-77`）；`projectRoot` 与会话 cwd 可能分叉，不能静默假设相等（同文档 `:63-77`）。
5. **profile 挂载**：client 插件必须在 Web/Desktop 组合的 `cordis.patch.yml` 有行，并出现在 resolver manifest `dependencies`（AGENTS.md:133）；独立 HTML 或 package bin 启动都不合规（AGENTS.md:13）。Application-only-by-profile 意味着验证必须走真实 dsh profile。
6. **UI 工程纪律**：Client UI 文案必须 locale-owned（AGENTS.md:159）；UI 改动要走 `dsh-client-ui-ux` skill（AGENTS.md:160）；Host presenter 保持纯函数、Web 卡片从 raw event 派生（`docs/cookbook/adding-a-tool.md:86-98`）。
7. **未找到 / 待验证**：没有现成的 coderef slot、coderef Remote、通用工具调用 Remote；动态 browser half 能否拿到 `sidebarRightTabs` 未验证（§2 方案 D）；`toolResults.watch` 只能按 seq 看单条结果，不能做跨会话聚合（§1.3）。

---

## 6. 本轮交代

- **已做**：只读调研 + 本文档（唯一新建文件 `mods/design/UI-接入dsh插件设计.md`）。
- **未做**：没有改任何 `packages/**`、`src/**`、`test/**`、既有 md、内核、`docs-claims.json`；没有新建任何 Client 包或 patch；没有运行会改动仓库的脚本；没有写生产代码。
- **等待**：用户拍板方案（A / B / D，以及是否接受改上游 Remote / 转发事件、是否接受 coderef-dsh 引入 dsh 依赖），之后才进入实施。
