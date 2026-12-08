# UI 接入 dsh —— L2 收敛版设计（升级成本优先）

> 阶段二十三 B2 批 · 只读调研 + 设计文档 · 2026-12-01
>
> **本轮不修改任何生产代码**：不改 `packages/**`、`src/**`、`test/**`、任何既有 md、内核、`docs-claims.json`，不改原版 `mods/design/UI-接入dsh插件设计.md`。唯一新建文件就是本文档。**方案待用户拍板后再动手。**

标记约定：

- 【文档规定】＝`特别设定文档.md` 明文要求，给出该文件行号；
- 【已核实】＝有代码/配置/版本 `文件:行号` 证据；
- 【推测】＝基于已核实事实的推断，仍需用真实 dsh 启动验证；
- 【未找到】＝本轮调研没有找到，不编造。

---

## 0. 结论先行

**按 L2 铁律，正确路径是：把 coderef 的 UI 半做成一个新的树外 L2 插件包（bundle），用 `dsh plugin --profile dev add "file:D:/CodeRef-Dsh/mods/xxx"` 装进独立 `dev` profile；插件里凡是 `import` 上游内部模块的地方，全部集中到唯一一个 `harness-api.ts` 二次导出；`package.json` 声明 `engines.dsh` 作为升级第一道闸门。整个方案在上游源码（`packages/**`）的改动目标为 0 行，风险敞口全部落在 `mods/` 自有文件与一份 `harness-api.ts`。**

原版设计最大的顾虑——「数据桥会打破 coderef-dsh 零 dsh 依赖原则」（原版 `:220`）——**方向错了**：纪律要求的不是「零依赖」，而是**依赖收敛到单文件**（`特别设定文档.md:315-319`）。所以 M2 的数据桥不是「要不要引入 dsh 依赖」的取舍题，而是「所有 dsh 依赖是否只出现在 `harness-api.ts`」的纪律题。用户约束「可以加依赖，但不能被捆绑到、更新困难」对应的解法正是：宽 `engines.dsh` 范围 + 单文件收敛 + diff 行数门禁，而不是拒绝依赖。

可行性与风险敞口一句话：

- 【已核实】两包结构（Host `terminal-panel` + Client `ui-sidebar-terminal`）真实存在且同版本 `0.2.2-rc.3`（`packages/experimental/terminal-panel/package.json:2,4`；`packages/client/ui-sidebar-terminal/package.json:2,4`），Web 组合挂载行为 `packages/bundle/web-app/cordis.patch.yml:330-331`；
- 【已核实】slot 名 `tool.call.toolview` / `sidebar.right.pane.tab` / `.title` / `sidebar.right.tab.guide.entry` 在 slot 目录中真实声明（`slot-catalog.ts:5971,4788,4849,5349`）；
- 【未找到】通用「Client 调任意 Host 工具」Remote（`packages/api/remotes/src/client/index.ts:201-211` 挂载清单无 tools/invoke、无 coderef、无 sessionQuery 类 namespace）→ 侧栏结构化数据必须新建窄桥；
- 【已核实】三个 coderef 工具目前只回文本/路径（`metrics` 输出仅 `{report:string}`，`indicators.js:353-361`；`gov_report` render 只回摘要文本，`gov-report.js:98-102`；结构化字段只在 Host）；
- 【文档规定】升级成本控制指标是 `git diff upstream/master --stat`，超 1000 行须重构回 L2/L3，目标几百行（`特别设定文档.md:192,419`）。本设计每里程碑预计 diff 量级见 §4：**上游源码 0 行；自有插件 M0 约 200–400 行、M1 约 300–600 行、M2 约 400–800 行**。

---

## 1. 纪律基线（逐条落实对照）

| # | 硬纪律（来源） | 本设计如何落实 |
|---|---|---|
| 1 | L2 树外安装是升级成本低的正道；L0 几乎零 / L1 零 / L2 低 / L3 低 / L4 高（文档 `:184-192`） | 全部新代码落 `mods/` 自有 bundle，走 L2；配置进独立 profile 的 patch 走 L0（§1）；不改 L1 tracked 指令 |
| 2 | API 收敛铁律：凡 `import` 上游内部模块，全部集中到 `harness-api.ts` 再二次导出（文档 `:315-319`） | §2 逐列给出 5 类 import、真实路径、证据，全部经 `harness-api.ts` |
| 3 | `engines.dsh` 必写，安装与 profile 启动校验，不声明被拒载（文档 `:293-304`） | §3 定版 `">=0.2.2-rc.3 <0.3.0"`，并给收紧策略 |
| 4 | 双 remote + master 只镜像；origin 是 fork、upstream 官方、master 永远等于 upstream（文档 `:417`） | §5 升级 SOP 第 1 步；定制在独立分支 |
| 5 | 盯 `git diff upstream/master --stat`，超 1000 行重构，目标几百行（文档 `:192,419`） | §4 每里程碑给 diff 量级；§5 第 7 步为强制门禁 |
| 6 | 锁基线 tag + 提交 `pnpm-lock.yaml`（文档 `:421`） | §5 第 8 步；建议 tag `base-0.2.2-rc.3` |
| 7 | 变更雷达 `docs/upgrade-guide/v*` 是每版本破坏性变更清单，升级前先读（文档 `:423`；`upgrading.md:12`） | §5 第 2 步；注意 vT 是「被离开的版本」不是目标版本 |
| 8 | 升级前备份 `$DSH_HOME`（文档 `:427`） | §5 第 3 步 |
| 9 | L4 只在能力接缝缺失时碰；顺序配置→插件→组合→源码；每处加 `// DSH-LOCAL: <原因>`（文档 `:390-411`） | §4 M2、§6 风险项：先试 L0/L2 路径，L4 单独论证 |
| 10 | 不改生成物（catalog、tsconfig paths 等），会被 verify 门禁打回（文档 `:407`） | §6 列明禁止改动清单 |
| 11 | profile 用独立 `dev`，别写进内置 web profile；patch 按 id 定位；`--dump-config` 是起点（文档 `:207-242`） | §4、§5 第 6 步；所有验证走 `--profile dev` |
| 12 | 树外安装 `dsh plugin --profile dev add "file:D:/CodeRef-Dsh/mods/xxx"`（文档 `:306-313`） | §4 M0 第 1 步；插件进 profile 不进上游仓库 |
| 13 | 参考 `dsh-doc/references/` 下 plugin-development / ui-plugin / host-plugin / upgrading（文档 `:327-336`） | 已读：`plugin-development.md`、`ui-plugin.md`、`host-plugin.md`、`upgrading.md`，结论融入各节 |

---

## 2. `harness-api.ts` 要收敛什么（逐列．含真实路径与证据）

【文档规定】上游公开 API 是 pre-stable，`packages/*` 接口随时会变；插件里凡是 `import` 上游内部模块，全部集中到一个 `harness-api.ts` 再二次导出；升级只修这一个文件（`特别设定文档.md:315-319`）。
【已核实】同类插件的真实 import 形态——`packages/client/ui-tool/src/client/apply.ts:2-8`（`Context` from `@deepseek-ai/cordis`、`HostObservable` from `@deepseek-ai/dsh-client-ui-slots`、多个 `import type {} from ...` 做声明合并）、`packages/client/ui-sidebar-terminal/src/client/index.ts:2-12`。

建议目录（`mods/coderef-ui/`，树外）：

```
mods/coderef-ui/
  package.json          # type: module, engines.dsh, dsh.client 段, dsh.bundle.patch
  cordis.patch.yml      # 按 id 插入 Host/Client 行
  src/harness-api.ts    ← 唯一允许 import 上游 packages 的文件
  src/index.js          # Host apply：只 import 本目录模块 + harness-api
  src/client/index.js   # Client apply：只 import 本目录模块 + harness-api
  locale/{en,zh}.json   # 所有可见文案（ui-plugin.md:13）
```

`harness-api.ts` 收敛清单（5 类；每类给真实路径与证据）：

| 类 | 上游模块 / 符号（真实路径） | 证据 | 收敛后对插件其余部分暴露 |
|---|---|---|---|
| ① slot 注册面 | `Context` from `@deepseek-ai/cordis`；`Slots` 服务（`ctx.slots.inject` / `ctx.slots.register`）；声明合并 `import type {} from '@deepseek-ai/dsh-client-ui-slots/client'` | `apply.ts:2,4-8,37-45`；`index.ts:3,87-102`；slot 目录 `slot-catalog.ts:5971,4788,4849,5349`；声明纪律 `ui-slots/README.zh.md:46-48` | `export const slots = { inject, register }`、`export type PlugContext`，对外不出现 `@deepseek-ai/*` 字样 |
| ② Remote 面 | `RemoteHostFacts` / `$host` / `$on` / `$stream` / `$mount` from `@deepseek-ai/dsh-api-remotes/client`；声明合并 `import type {} from '@deepseek-ai/dsh-api-remotes/client'` | `apply.ts:3,5,31-34`；挂载清单 `packages/api/remotes/src/client/index.ts:201-213`（`$mount` 在 `:212`）；转发事件白名单 `packages/api/remotes/src/remote-events.ts:27-59` | `export const remote = { hostFacts, on, stream, mount }`；M2 新增窄 Remote 只在本文件加一行 |
| ③ sessionQuery / 证据面 | `ctx.sessionQuery`（Host）；`packages/experimental/tool-session-query/src/workspace-access.ts:96-97`（授权单位＝会话 cwd）；`SessionId` from `@deepseek-ai/dsh-session/types` | `index.ts:6`；`mods/design/UI-真交互证据接口.md:29-48,137-145` | `export type SessionId` + `export const evidenceQuery`；Client 暂无对应 Remote（见 §6 未决） |
| ④ 侧栏类型面 | `SidebarRightTabParamsMap` / `TabId` from `@deepseek-ai/dsh-client-ui-sidebar-right/client`；`declare module` 扩展（`face.ts:20-25`）；locale / theme / shortcuts 服务声明合并 | `index.ts:5,7-12,72-75`；`face.ts:20-25` | `export type TabParamsMap` + `export const declareTabParams(...)`；导航参数类型只在本文件合并 |
| ⑤ bundle/组合面 | patch 行形态 `dsh.bundle.patch`、Host `apply(ctx, config)` / Client `dsh.client` 段（`platform`/`inject`/`./client` 导出） | `host-plugin.md:3,7-18,62`；`ui-plugin.md:3-5`；真实挂载行 `cordis.patch.yml:330-331,379-380` | 由 `package.json` + `cordis.patch.yml` 承载，不放 `harness-api.ts`；但 patch id 的字符串集中在本文件常量导出，避免散落 |

**约束**：`src/index.js` 与 `src/client/index.js` 中不得出现 `@deepseek-ai/dsh-*` 与 `@deepseek-ai/cordis` 的字面量（M0/M1 的 verify 断言可 `grep` 检查）。这是把「上游变了」的影响面从 N 处压缩到 1 处的可执行判据（文档 `:425`）。

**与 coderef-dsh 现状的关系**：`mods/coderef-dsh/src/index.js:11-12` 写着「Deliberately free of `@deepseek-ai/dsh-*` imports at runtime」，它目前 `inject = ['tools','agents']`（`:64`），纯 Host。按收敛纪律，**不必改动 coderef-dsh 的这句设计声明**——新桥的 dsh import 全在 `mods/coderef-ui/src/harness-api.ts`；Host 侧若需贡献 Remote，新增一个薄 Host 文件也只 import `harness-api.ts`。若最终决定把 Remote 贡献直接写进 coderef-dsh，则修改其顶部注释并同样收敛到单一 `harness-api.ts`，**这是需用户拍板项**（§6）。

---

## 3. `engines.dsh` 怎么定

【已核实】当前 dsh 版本 `0.2.2-rc.3`（`package.json:3`；两包版本同为 `0.2.2-rc.3`，见 §0）。
【文档规定】示例即 `"engines": { "dsh": ">=0.2.2-rc.3 <0.3.0" }`，并明确「不是可选项」，安装与 profile 启动时按范围校验，不声明或不匹配会被拒载（文档 `:293-304`）。

**建议定版**：

```json
{
  "name": "@local/dsh-coderef-ui",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "engines": { "dsh": ">=0.2.2-rc.3 <0.3.0" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "dsh.client": { "platform": "web", "immediately": false, "inject": ["slots", "locale", "remote"] }
}
```

理由与收紧策略：

- 用范围而非 pin，正是「可以加依赖但不被捆绑」的落点：升级到 0.2.x 后续版本不会被 `engines` 卡死，Install/启动闸门只在越界时拒载（文档 `:304`）。
- 【推测】pre-stable 下宽上界会削弱闸门：若观测到某版本改了 slot/Remote 形状，应把上界收紧到最后一个已验证版本（如 `<0.2.2-rc.4`），修完 `harness-api.ts` 并 verify 通过后再放宽。收紧是临时闸门动作，不是永久 pin。
- 【文档规定】`engines.dsh` 只是范围声明，不能当作精确起始版本；升级时要从 lockfile / 安装历史取精确版本来选变更雷达目录（`upgrading.md:10`）。

---

## 4. 三个里程碑（沿用渐进思路，每步给升级风险控制）

> 全部是**后续实施建议**，本轮一步都不执行。插件一律树外装进 `dev` profile（文档 `:306-313`、`plugin-development.md:3-5`：由 `install_bundle` / `dsh plugin` 接管 profile 目录，不手工写 profile 的 `package.json`/`cordis.patch.yml`）。
> **diff 量级均为「自有分支相对 upstream/master 的 `git diff --stat`」估计，不是工期估算。** 上游 `packages/**` 改动目标恒为 0 行。

### M0｜最小闭环：证明真挂进 dsh（工具结果在对话内渲染）

目标：把 `coderef_*` 三个 wire 名注册进 `tool.call.toolview`，让模型调用后 UI 出现专用卡片而非 generic fallback。这是原版方案 A（原版 `:145-149`），零新桥。

步骤：

1. 建 `mods/coderef-ui/` bundle 骨架；`package.json` 含 `engines.dsh`、`dsh.bundle.patch`、`dsh.client` 段；先写 `src/harness-api.ts`（§2 的 ①②④ 类，M0 不需要 ③⑤）。
2. `src/client/index.js` 只从 `harness-api.ts` 取 `slots`/`PlugContext`，对三个 wire 名各注册一条 `tool.call.toolview`，按 owner 载荷读 `callId`/`phase`/`args`/结果文本（证据 `ui-tool/src/client/apply.ts:37-45`；`ui-tool/README.zh.md:38-50`；slot 声明 `slot-catalog.ts:5971`）。
3. `cordis.patch.yml` 按 id 插入一条 client 行（照 `cordis.patch.yml:379-380` 的 `ui-tool` 行）；**patch 按 id 定位**（文档 `:224-226`）。
4. `dsh plugin --profile dev add "file:D:/CodeRef-Dsh/mods/coderef-ui"` 安装（文档 `:310`）；`dsh --profile dev --dump-config` 确认自己的行出现（文档 `:231-236`）。
5. 验证：真实 dsh profile 启动 Web，模型调用三个工具，UI 出专用卡片；`verify-client-ui-i18n` 通过；grep 断言 `src/**` 无 `@deepseek-ai/dsh-*` 字面量。

升级风险控制：只用已核实的 slot 名与 `declare module` 声明合并（`ui-slots/README.zh.md:46-48`），**不碰 pre-stable Remote**。升级只需核对 `harness-api.ts` 中 slot 名是否仍存在。**预计 diff：约 200–400 行**（1 个 Client 包 + 若干 card + locale + patch + manifest），远低于 1000 行红线。

### M1｜侧栏形状（client slot，先用 mock 数据）

目标：做出与原版「隔壁测试插件」同形态的右栏标签页——`sidebarRightTabs.register` + `sidebar.right.pane.tab` / `.title` / `sidebar.right.tab.guide.entry`（原版 `:151-155`），此步**不接真数据**，用 mock 验证 UI。

步骤：

6. `src/client/index.js` 经 `harness-api.ts` 拿到 `sidebarRightTabs`、`theme`、`shortcuts` 等服务（照 `ui-sidebar-terminal/src/client/index.ts:24` 的 `inject` 清单）；注册 tab 类型（`:72-75`）、三个 slot 条目（`:87-102`）。
7. 需要导航参数类型时，经 `harness-api.ts` 用 `declare module` 扩展 `SidebarRightTabParamsMap`（`face.ts:20-25`），不在组件里散落扩展。
8. 验证：右栏出现 coderef 标签页、开始页有入口、能开多个、刷新后布局保留（持久化由 `ui-sidebar-right` 负责，`ui-sidebar-terminal/README.zh.md:36`）；此步 mock 数据即可。

升级风险控制：侧栏参数类型 `SidebarRightTabParamsMap` 是 pre-stable（④类），**全部收敛在 `harness-api.ts`**；升级只核对该文件的类型面与 slot key。仍是 L2，不触发 `gen-*` / `verify-*` 门禁。**预计 diff：M0 基础上再约 300–600 行**；累计仍在几百行量级。

### M2｜窄数据桥（结构化数据）—— 唯一需要用户拍板的升级敏感步

目标：让侧栏看到结构化指标/治理摘要/证据列表，而不是文本。原版论证「未找到通用 Client→Host 工具 Remote，必须新建窄桥」（原版 `:85-88,157-162`）。

**先按接缝判断顺序排查**（文档 `:394-399`：配置→插件→组合→源码）：

1. **配置能否做到？** 不能——无现成 coderef slot / coderef Remote（原版 `:69,85-88`；`remotes client/index.ts:201-211` 无此类 namespace）。
2. **插件能否做到（L2）？** 优先试两条不碰上游源码的路径：
   - **2a 窄 Remote**：在自有 bundle 内定义只读 `coderefSnapshot(session/projectRoot)` 与 `watch`，经 typert 生成 `/remote`，在 facade 清单挂载（`remotes client/index.ts:201-213` 的 `$mount`），Client 用 `ctx.remote.$stream` 订阅（`watch-tool-result.ts:17-48`）。**所有 dsh import 只在 `harness-api.ts` 增加一行**；【推测】挂载清单是上游文件，可能需要 `$mount` 贡献点——若需改 `packages/api/remotes/**` 则升级为 L4（下方 3）。
   - **2b 转发事件**：在 `API_REMOTE_FORWARDED_EVENTS`（`remote-events.ts:27-59`）加一项 `coderef/snapshot-changed`，Client `ctx.remote.$on` 收到后重读；payload 只能带小摘要，不能带看板 HTML（`gov-report.js:8-18`）。同样触碰 pre-stable API。
   - **2c presentationMeta（最保守）**：给三个 Host 工具补 `output.presentationMeta`，让结构化字段随 `tool/result.meta` 落盘（`docs/cookbook/adding-a-tool.md:94-98`），UI 从 raw event 派生。这不建新桥，但只在「对话卡片」可见，侧栏常驻看板仍拿不到——**可能是 M2 的降级落地形态**，需用户拍板接受与否。
3. **组合能否做到（L3）？** 不能解决数据通路。
4. **都不行 → L4**：只有当 2a/2b 确需改 `packages/api/remotes/**` 源码生成链路与 facade 挂载时才算 L4；此时必须：加 `// DSH-LOCAL: <原因>` 注释（文档 `:405`）、改动集中单文件、更新所有 consumer 并写 upgrade guide（AGENTS.md:5-11）、不碰生成物（文档 `:407`）。**L4 会触发大量门禁**（`gen-tool-catalog` / `gen-config-catalog` / `gen-client-catalog` + `verify-*`，文档 `:411`），上游 diff 从 0 跳到数十~数百行，需在拍板时单独论证是否值得。

数据口径硬约束（原版 `:221`，证据）：`board_html_str` 整份 HTML 禁止进上下文与 Remote/meta（`gov-report.js:8-18`）；四个近似口径必须带 `isApproximation`/`proxyFor` 不冒充本名指标（`indicators.js:18-31,187-196`）；零分母显示「不可算」而非 0%（`indicators.js:38-55,353-361` 的描述行）。

验证：真内核跑一次后侧栏数字与工具文本一致；零分母显示「不可算」；报告产物路径可从 UI 打开。

升级风险控制：这是唯一可能把依赖写进上游文件的里程碑。**纪律要求即使如此也只改 `harness-api.ts` +（若不可避免）极少量带 `DSH-LOCAL` 标记的 L4 行**。**预计 diff：若保持纯 L2（2c 降级或纯自有 Remote）约 400–800 行；若触发 L4 另加数十~数百行上游 diff 并触发门禁，累计逼近 1000 行红线，必须在实施前由用户拍板。**

---

## 5. 升级 SOP（每次 dsh 升级后按顺序做）

【文档规定】六条纪律见 `特别设定文档.md:415-428`；参考 `upgrading.md` 的选目录规则。

1. **双 remote fetch，master 只镜像**：`git fetch upstream && git fetch origin`；`master` 永远等于 upstream/upstream/master，定制在独立分支，升级走 fetch + rebase，永不面对巨型冲突（文档 `:417`）。
2. **读变更雷达**：先精确确定当前与目标版本（范围不算精确版本，`upgrading.md:10`）；`docs/upgrade-guide/v<T>/` 中 vT 是**被离开的版本**、不是目标（`upgrading.md:12`），从起始版本目录读到目标前一目录、逐相邻版本推进；源检出无索引，读每个 `docs/upgrade-guide/v<T>/<item>/guide.md` 顶部 `description` 行（`upgrading.md:23-25`）。【已核实】本机现有目录 `v0.1.7-rc.2` … `v0.2.2-rc.2`（`docs/upgrade-guide/` 列表）。
3. **升级前备份 `$DSH_HOME`**：会话带版本持久化（SQLite `SCHEMA_VERSION`、事件 v3/v4 世代），新版本可能就地迁移且不回退（文档 `:427`）。
4. **更新依赖与 `engines.dsh`**：按需放宽范围（§3），保持范围声明而非 pin；提交 `pnpm-lock.yaml`。
5. **只修 `harness-api.ts`**：对照变更雷达逐条核 5 类 import（§2）；除该文件的适配外，不改任何插件业务代码；若确需 L4，加 `DSH-LOCAL` 注释并单独论证。
6. **跑 verify + 组合自检**：`dsh --profile dev --dump-config` 确认自己的行仍在（文档 `:231-236`）；跑 typecheck / `verify-*` 系列；确认 `verify-client-ui-i18n` 通过；grep 断言业务代码无上游 import 字面量。
7. **diff 行数检查（强制门禁）**：`git diff upstream/master --stat`；> 1000 行即触发重构回 L2/L3（文档 `:192,419`）；记录本次数值作为风险敞口台账。
8. **锁基线**：给当前可用版本打 tag（建议 `base-0.2.2-rc.3`）并提交 `pnpm-lock.yaml`，升级失败能一秒回退（文档 `:421`）。

---

## 6. 风险与未决

**pre-stable 高危 API**：

- Client slot 注册与 `declare module` 声明合并（①②类）——`ui-slots/README.zh.md:46-48` 明示「声明即认领、未声明即抛错」，key 拼写即契约；
- Remote namespace / `$mount` 清单（`packages/api/remotes/src/client/index.ts:201-213`）——新增 namespace 需代码生成 + facade 挂载，属 pre-stable 敏感区；
- `SidebarRightTabParamsMap` 类型面（`face.ts:20-25`）——升级可能改字段；
- `sessionQuery` ——【未找到】Client 侧 Direct Remote；证据路径按会话 cwd 授权（`workspace-access.ts:96-97`），`projectRoot` 与会话 cwd 可能分叉不能静默假设相等（`UI-真交互证据接口.md:63-77`）。

**会触发门禁的改动**：

- 改生成物（`docs/config-catalog.zh.md`、`docs/capability-seams.zh.md`、`scripts/gen-*` 产出、`tsconfig` paths）——`verify-*` 直接打回（文档 `:407`），绝对禁止；
- L4 改 `packages/**`——`gen-tool-catalog` / `gen-config-catalog` / `gen-client-catalog` 需重生成，`verify-*` 逐个校验（文档 `:411`）；
- 新增 Remote namespace / 转发事件——须更新所有 consumer 并写 upgrade guide（AGENTS.md:5-11）；
- Client UI 文案硬编码——`verify-client-ui-i18n` 拒绝（AGENTS.md:159；`ui-plugin.md:13`）。

**必须用户拍板的事项**：

1. **M2 数据桥形态**：2a 窄 Remote / 2b 转发事件 / 2c 仅 `presentationMeta` 降级（侧栏常驻看板拿不到结构化数据）三选一；是否接受为它引入 dsh 依赖（按收敛纪律，依赖只进 `harness-api.ts`，不再是「零依赖」问题）。
2. **是否接受 L4**：若 2a/2b 确需改 `packages/api/remotes/**`，是否接受上游 diff 与门禁代价；若不接受，则走 2c 降级。
3. **Remote 贡献落点**：放新薄插件包，还是直接写进 `mods/coderef-dsh`（后者需改其顶部「free of dsh imports」注释，但同样收敛到单文件）。
4. **数据口径**：确认 `board_html_str` 不进上下文、近似口径改名带标记、零分母显示「不可算」三项按原版 `:221` 执行。
5. **profile 落地**：独立 `dev` profile 的安装方式（`dsh plugin` 直接 add vs 经 `install_bundle`，后者见 `plugin-development.md:3-5`）——本机是否允许在 shell 里执行安装命令，需用户确认执行路径。

**未找到 / 待验证**：无现成 coderef slot / coderef Remote / 通用工具调用 Remote（原版 `:69,85-88`、`remotes client/index.ts:201-211`）；动态 browser half（`ui-cordis` + `cordis-client-runner`）能否拿到 `sidebarRightTabs` 属【推测】，原版 `:121` 已列备选，本设计不纳入主线；`toolResults.watch` 只能按 seq 看单条结果，不能做跨会话聚合（`watch-tool-result.ts:22-47`）。

---

## 7. 本轮交代

- **已做**：只读调研 + 本文档（唯一新建文件 `mods/design/UI-接入dsh插件设计-L2收敛版.md`）；已读 `特别设定文档.md`、原版接入设计、`dsh-doc/references/{plugin-development,ui-plugin,host-plugin,upgrading}.md`，并核实版本、两包结构、slot 目录、Remote 挂载清单、三工具返回形状、slot 声明纪律。
- **未做**：没有改任何 `packages/**`、`src/**`、`test/**`、既有 md、内核、`docs-claims.json`；没有新建任何 Client 包 / patch / `harness-api.ts`；没有运行会改动仓库的脚本；没有写生产代码；没有改原版设计。
- **等待**：用户拍板 §6 的 5 项（尤其 M2 桥形态与是否接受 L4），之后才进入实施。
