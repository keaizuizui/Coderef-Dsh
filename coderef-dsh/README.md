# coderef-dsh

CodeRef 的 DeepSeek Harness 宿主层。

**架构只有一句话**：Python 内核原样保留，插件只在宿主接缝处加东西。

```
dsh 插件（JS 薄壳，不 import 任何 @deepseek-ai/dsh-*）
  ├── guards            拒绝工具调用      ← 5.x 的 MCP 做不到
  ├── agent/pre-step    每轮注入意图与梦   ← 5.x 靠模型自觉
  ├── tools/execute     观测真实执行       ← 5.x 完全看不见
  ├── resident          回合结束后自己跑     ← 5.x 要模型调用
  └── 内嵌 stdio client ──▶ CodeRef 6.0.1（判定层）
                             audit / scan / architecture / flow_verify
                             dream（job 契约、五种证据核验、DREAM.md 六节）
                             memory_index / operation_memory
```

内核是**同一个 Python 进程、同一份代码**，既有 handler 不另写一套。插件不复制任何检测器、不复制 dream 的归约逻辑——复制就等于制造第二个事实来源。

> 5.x 的 MCP server 本来就是 Python 进程 + venv，只是由宿主 spawn；现在改由插件 spawn。同一份负担，没有新增。

---

## 插件只做四件 5.x 做不到的事

1. **能拒绝** —— `ctx.tools.guard()` 是单调判定，返回理由即拒绝，顺序无法翻案；
2. **能主动送** —— `agent/pre-step` 每轮把意图摘要与 `DREAM.md` 作为 durable user 消息注入；
3. **能看见** —— `tools/execute` waterfall 记录每一次真实落地的写入；
4. **能自己跑** —— 回合结束后自动触发内核深检，结果下一轮已经在手里。

插件自己**不**往被治理项目写规则文件（`AGENTS.md` / `CLAUDE.md` / `.cursor/rules` 一律不碰）；
若内核的自动注入写 `AGENTS.md`，可用 `CODEREF_AUTO_SETUP=0` 关掉。

## 意图三档

| 档 | 能否进 guard | 编译目标 |
|---|---|---|
| `L0` 决策 | 能，出现即判 | `forbid_paths` / `forbid_imports` |
| `L1` 约束 | 能，编译成验收检查 | `verified_by` |
| `L2` 课题 | **不能** | `skill_hint` + `open_questions` |

`L2` 携带 `compiles_to` 会被 schema 直接拒绝——这条铁律写在代码里，不是写在文档里。

### 草案与定稿的状态机

`intent/` 是人的定稿，`intent/.proposals/` 是 AI 的草案。两者**字段同构、校验相同**，差别在位置与状态：

| status | 含义 | 能否带 `compiles_to` | 是否生效 |
|---|---|---|---|
| `confirmed` | 已确认 | 能 | **是**（守卫加载） |
| `proposed` | 已起草，未获批准 | 能（**预览**通过后会编译成什么） | 否 |
| `open` | 还没想清楚 | **不能** | 否 |
| `retired` | 已退役 | 不能 | 否 |

`proposed` 这一档是补出来的：如果草案不允许携带 `compiles_to`，人就无法在批准前看到"这条会被编译成哪条断言"，等于闭着眼签字。而 `open` 仍禁止编译——**没想清楚**和**想清楚了但没人批**是两件事。

加载器只读 `intent/` 且只取 `confirmed`，所以草案无论写得多完整都不会生效。

## 五种守卫

| 守卫 | 拦什么 | 判据来源 |
|---|---|---|
| `intent-asset` | AI 改写 `intent/**` | 内建：意图属于人 |
| `intent-paths` | 写入命中 L0/L1 的 `forbid_paths` | 意图资产 |
| `intent-imports` | 新增依赖命中 L0/L1 的 `forbid_imports` | 意图资产 |
| `change` | 删除测试文件（CHANGE-01）；整文件重写砍掉一半以上校验/异常处理（CHANGE-02） | 内建回归判据 |
| `shell` | `bash`/`pwsh` 里的写入动作指向禁止路径 | 意图资产（启发式，双条件） |

内建判据自带 `CHANGE-0n` 编号，拒绝时绝不冒充人的决定。

守卫挂在 `tools/execute` 上，覆盖 `write` / `edit` / `apply_patch` / `str_replace_editor` / `bash` / `pwsh` 这几类工具调用；不在这几类里的调用照常放行。

## 草案通道：拒绝要给出路

AI **不能**写 `intent/*.json`（人的决定），但**能**写 `intent/.proposals/*.json`。拒绝因此变成指引：

> 出路：把草案写到 `intent/.proposals/<id>.json`，由人确认后移入 `intent/`。

草案不进守卫、不当作约束，摘要只多一行「另有 N 条草案待人工确认」。**模型提出，人决定。**

## 常驻循环

MCP 形态的根本缺陷是**拉取式**：模型不调用，什么都不会发生。所以"有守卫"实际等于"模型想起来才有守卫"。

常驻层把这个方向反过来了：

| 环节 | 做法 |
|---|---|
| 触发 | 回合开始（`agent/pre-step`）时若发现上一回合有写入，排队一次巩固 |
| 去抖 | 8 秒内的连续写入合并成一次（`residentDebounceMs`） |
| 限频 | 两次之间至少 180 秒（`residentIntervalMs`），长会话不会打爆内核 |
| 执行 | 调内核的 `coderef_change_guard`——**它自己算 git diff**，不需要模型贴 |
| 等待 | 内核大多把重活丢成后台任务，这里带 deadline 轮询，不泄漏 |
| 送达 | 结果缓存在内存，下一轮注入一行 `[常驻] 深检发现 N 条退化（…）` |

注入有**优先级**，不是拼完再砍：`resident > dream > intent > memory`。紧预算时先丢环境事实，再截梦，再截意图摘要（但意图一旦出现必须保住 L0）；`resident` 是 atomic，永不被丢。呈现顺序仍是「意图在前、梦在后」——先立规矩再说联想。

同一轮还并行跑两条：

| 线 | 触发 | 代价 |
|---|---|---|
| **图谱刷新** | `node:fs.watch` 命中源码扩展名 → 去抖 5s → 限频 120s | 内核做**文件级增量**（mtime+size 快照），只重建依赖方，很便宜，默认开 |
| **梦** | `due` 为真（内核判定该补）→ 限频 2h → 每进程最多 1 次 | 一次 LLM 调用，**要花钱，默认关**（`dreamAutoRun: true` 才开） |

图谱这条值得记一笔：内核本来就有 `coderef_memory(action="sync", mode="incr")`，5.x 的"图谱无法常驻"其实是**没人调**，不是没有能力。

模型全程不需要"想起来"。

同一层还读两样东西并一起注入：内核的 `memory_digest`（环境事实，含梦的联想）和 `DREAM.md`（梦的产出）。两者都只读不改，失败各自隔离——内核慢、死、或抛错，代价是这一次巩固，绝不是这个回合。

## 观测层

挂在 `tools/execute` 上，**只读不改**。它回答单次调用看不到的三件事：同一意图被拒到第 3 次时升级为「停止重试」；下一轮摘要多一行「上回合改动」；CHANGE-02 触发时能归因到「本回合第 N 次改动同一文件」。

观测失败不影响调用、注入失败退化为无上下文；但**意图、写入、角色等强制守卫自身抛异常时一律拒绝**，并记录 `guard_error`，不能因为策略判定坏了就变成放行。只有明确标记为建议性质的检测才允许失败时不阻断。

## 梦（读端）

梦的**生成**完全在核心里：job 契约（`pitfall`/`recap`/`routing`/`triage`/…）、五种证据格式（`file:`/`git:`/`audit:`/`seed:`/`dispatch:`）、`claim_type` 决定状态上限、`DREAM.md` 六节与 800 token 预算、TTL 与 `false_memory_check`——这些都在 `core/dream.py`。

插件只做一件事：**读 `<project>/.coderef/dream/DREAM.md` 并原样引用**。

- 引用而非摘要——转述一份梦就是造第二份梦；
- 没有梦就什么都不说，不即兴补一段；
- 读取失败只丢梦，不牵连意图摘要；
- 注入上限 `maxDigestBytes`，超出显式标注截断。

## 审计工具

`coderef_audit` 是内核的薄转发：`backend.call('coderef_audit', {project_path, background:false})`。大结果内核会落盘并回路径，工具如实转达「请用 read 查看」，不截断、不摘要。

内核不可用时该工具报 `kernel unavailable`，**守卫照常工作**——工具注册和内核启动都不阻塞插件加载。

## 能力自检：不允许"看起来正常"

为了不让能力缺失悄悄发生，加了 `src/health/capability.js`：启动时探一次内核统计，**能力缺失就在注入最前面说**。

| 条件 | graph | 注入行 |
|---|---|---|
| `edge_count > 0` | `full` | 不出现 |
| `node_count > 0 && edge_count === 0` | `files-only` | `[能力] 图谱仅文件级（零条边），影响面查询不可用` |
| `node_count === 0` | `empty` | `[能力] 图谱为空，影响面/调用链查询不可用` |
| 内核不可达 / 返回非对象 | `unknown` | `[能力] 内核不可达，图谱查询与审计不可用` |

它排在其他注入之前——模型必须先知道"影响面查不了"，再看任何影响面结论。

实测：图谱健康时 `graph: full`，注入行为空（不制造噪音）。**状态变了文案跟着变，不是写死的。**

## Skill 编排层（5.x 的纪律，6.x 的机制）

5.x 的 5 份 skill 不是工具说明书，是**编排协议**。这一层把它们变成机制：

| 模块 | 做什么 | 关键取舍 |
|---|---|---|
| `skill/confirmation.js` | 软确认门：产出交付物 → 停下问人 → 未确认不得进下一阶段 | 宿主没有 `ctx.userQuestions` 时**诚实降级**为 inject 模式，`requireConfirmed` 仍拒绝但理由写「确认门不可用」，不冒充「你没确认」 |
| `skill/stages.js` | 五阶段状态机（map→target→refactor→verify→health） | 只放行下一个阶段，不许跳级；**确认归属于产出它的阶段**（反过来会死锁） |
| `skill/dream-protocol.js` | 开工提醒 + 关键节点 seed | 每回合最多 3 条、每条 ≤200 字；**只提醒去看梦，不把梦的内容复制进提示词** |

**明确不能机制化的**：「捋清了」「哪个是真身」「交付物够不够」——这些没有客观标准。
硬做成门会得到一个**假门**：拒绝得理直气壮，拒绝的却不是真正的问题。
所以本层强制的是「必须交付、必须问、必须等」，不强制「交付得够好」。

### 阶段门的作用面很窄

**不做全局写入拦截**。5.x 的门是「每阶段之间」，而 dsh 判断不了「这次调用属于哪个阶段」；
若改成「未确认不许写」，日常开发会被拦死。所以拒绝只落在**推进阶段**这个动作上，
由 `coderef_stage` 工具承接，其余一切照常可观察。

```yaml
config:
  governance: true     # 默认关闭：它会改变协作节奏，用户没要求就不开
```

### probe / asset：已机制化，但不接成模型工具

`createProbeChain` 与 `createAssetChain` 已实现并导出，复用**同一个** `stage.js` 阶段机
（不造第二套状态）。asset 刻意**不提供任何 apply/commit/write 通道**——
`replicate()` 只返回缺口报告，标注「未采用 ≠ 该采用」。

它们只作为代码层机制存在，**没有注册成模型工具**：什么时候触发探查链、怎么向模型回报升级结论，
属于协作层的交互语义，不是一个工具定义能说清的。少一个半吊子工具，就少一层没人遵守的约定。

## 内核补丁

内核按 6.0.1 **原样使用**，例外是 5 个内核补丁（`coderef-dsh/patches/` 4 个 + `mods/patches/` 1 个）：

| 补丁 | 内容 | 为什么必须改 |
|---|---|---|
| `0005-interpret-path.patch` | `coderef_interpret` 的坏路径落盘：路径校验前置到 `Server._run()` 开头、任何写盘动作之前，沿用既有例外语义；`_run_inner` 里的原校验保留为第二道闸 | 坏路径原会先被 `preconditions.evaluate` / `memory_digest.inject_once` / `mark_fact` / `audit.record` 建出 `.coderef/`、`cache/kg/`，随后 `_validate_project_path` 的 `isdir` 检查反而通过，返回 `ok:true/unknown` 掩盖问题 |
| `0004-dispatch-lineage.patch` | dispatch 产物携带血缘 ID（`intent_id` / `work_item_id`）：task record / status / report 带上调用方传入的血缘，使 dispatch 产物能指回任务范围声明 | 补 G §5 的 dispatch 血缘断裂；只透传，不校验、不推断；没有传就是空串 |
| `0003-project-path-contract.patch` | `scan_list` 的 `project_path` 改为可选但**给了就必须有效** | 它在路径校验的例外名单里，会用坏路径调 `audit_log`——而 `audit_log` 的读路径**先把 `.coderef/audit_log/` 建出来**，坏路径被物化成合法目录，之后其他工具再校验就通过了。**「6 个工具建目录」的元凶其实只有这 1 个** |
| `0002-ast-graph-symbols.patch` | JS/TS 的 tree-sitter 后端、解析器兼容层、图谱符号节点补建、import 作用域路径修复、`query_impact` 路径归一化 | 标准库 `ast` 只认 Python，图谱对 JS/TS **恒为零条边**；且 Windows 上 `query_impact` 因反斜杠路径恒返回 0。两处都不报错 |
| `0001-seed-evidence-and-lineage.patch` | `seed` 接受并持久化 `evidence`；note 继承 seed 的证据；意图引用封顶 hypothesis；note 记 `derived_from` | `_seed_impl` 原本只有 `(pp, text, kind, source)`，**传进去的 evidence 被静默丢弃**。seed 是梦料唯一的显式入口，入口不带证据，后面所有 note 只能引用 `seed:id` 自己引用自己 |

补丁附带三条证据规则，缺一条闭环就不成立：

1. **证据继承** —— 候选引用 `seed:id` 时，该 seed 自带的 evidence 自动并入 note；
2. **意图不得背书** —— 引用 `file:intent/…` 的 note 最高只能是 `hypothesis`。文件存在只证明"人这样决定过"，不证明"梦的联想成立"；
3. **记血缘** —— note 记 `derived_from`，为"梦推导的意图反过来给梦作证"这条自证链留出排除依据。

补丁还包含第 5 项：**`false_memory_check` 用血缘闭包排除自证链**。note 引用的意图若其 `derived_from` 与本 note 的祖先 seed 有交集，该证据不计入可核验，note 降级为 `hypothesis`，reason 写"自证链：引用由本梦推导出的意图"。闭包是迭代式、防环的；意图文件格式变化按空集合降级，不误判。

实测：投一条 `evidence:["file:intent/L0-0001.json"]` 的 seed，产出的 note 是
`evidence:["seed:…","file:intent/L0-0001.json"]`、`status:hypothesis`、`derived_from:["seed-…"]`。

内核自带的 unittest 套件在打补丁后仍全过。

## 安装

```sh
dsh plugin --profile web add "file:<此目录绝对路径>"
```

> **改了源码必须重装。** `file:` 依赖在 pnpm 下是**复制**而不是符号链接，装完 `node_modules/coderef-dsh` 是一份独立副本，源目录再改不生效。
>
> ```sh
> dsh plugin --profile web remove coderef-dsh
> dsh plugin --profile web add "file:D:/CodeRef-Dsh/mods/coderef-dsh"
> ```
>
> 判断是否装对了很简单：改一行源码，重装，看行为有没有跟着变。

```yaml
- insert:
    - id: coderef-dsh
      name: 'coderef-dsh'
      config:
        projectRoot: <被治理项目根>
        intentDir: <被治理项目根>/intent
        kernelCommand: <venv>/Scripts/python.exe
        kernelCwd: <CodeRef 检出根>
```

## 配置

| 字段 | 默认 | 含义 |
|---|---|---|
| `projectRoot` | `process.cwd()` | 相对路径基准，也是仓库相对匹配基准 |
| `intentDir` | `<projectRoot>/intent` | 意图资产目录；缺失告警，不静默 |
| `protectedPatterns` | `['intent/**']` | 只允许人改写的路径 |
| `proposalPatterns` | `['intent/.proposals/**']` | 允许 AI 起草本的例外 |
| `kernelCommand` | `env CODEREF_PYTHON` 或 `python` | 内核解释器 |
| `kernelCwd` | `env CODEREF_HOME` 或 `projectRoot` | 内核检出根（`-m core.mcp_server` 要能 import） |
| `kernelProfile` | `'lite'` | 内核工具面（`lite` 12 / `full` 58） |
| `kernel` | `true` | 关掉则完全不启动内核 |
| `auditTool` | `true` | 是否注册 `coderef_audit` |
| `changeGuard` | `'all'` | `'all'` / `'test-deletion'` / `'off'` |
| `shellGuard` | `true` | 关掉则不再检查 shell 命令 |
| `maxDigestBytes` | `4000` | 每轮注入上限 |
| `getHumanIdentity` | 无 | 可选的宿主可信身份读取函数；不能读取模型自报的 `confirmedBy/actor`。未提供时，需要人身份的签字/调度会明确拒绝或要求宿主确认 |
| `stateDir` | `projectRoot` | 持久化任务租约的项目状态目录；默认写入 `<stateDir>/.coderef/dsh/task-queue/` |
| `leaseMs` | `1800000` | 任务领取租约，默认 30 分钟；同 session 幂等续期，其他 session 在有效期内不能接管 |

### 安全使用边界

**本地、单用户、单项目使用：当前修复已覆盖主要的写入绕过路径，不需要继续扩修。** 守卫仍不是 OS 级沙箱；如果模型能执行任意 Shell，仍建议宿主或操作系统对 `intent/`、审计库和治理数据库做只读挂载或权限隔离。

以下场景在开放前还需要部署级加固：

- **远程 MCP、HTTP 或多租户服务**：先统一 `project_path/output_dir/target` 的允许根目录与真实路径校验，不能把调用方给的绝对目录当作已授权目录。
- **多人或多主机共同领取任务**：当前持久租约使用本地文件锁，适用于同一文件系统上的单主机；不保证 NFS、多主机或多租户强互斥。
- **多项目线程池/异步并发**：白名单已按项目保存快照，但无文件路径的旧检测调用仍需显式传递项目上下文；不要把这层缓存隔离当成完整的租户隔离。
- **真实人审签字**：宿主必须提供经过认证的 `getHumanIdentity`。`session_id`、工具参数里的 `actor/confirmedBy` 和模型自述都不是人身份。
- **崩溃遗留的 `claims.json.lock`**：不会被自动抢占；确认没有发布进程后，由运维人员清理，避免误删仍在使用的锁。

## 测试

```sh
# 一键全量：每文件一行「文件 | 结果 | 耗时 | 通过数」，末行给合计
node test/run-all.mjs

# 或单跑：每份测试在末行自己报「N checks passed」
node test/smoke.mjs              # glob / schema / load / compile / 守卫 / 观测 / 草案 / 工具
node test/skill.mjs              # 软确认门 / 阶段机 / 梦协议
node test/factory.mjs            # 通用内核工具工厂（含真内核）
node test/declarations-p0.mjs    # verify_findings / dispatch_metrics
node test/declarations-gov.mjs   # 治理族七工具（含真内核）
node test/declarations-arch.mjs  # 架构族六工具（含真内核）
node test/declarations-p1.mjs    # P1 十二工具（含真内核）
node test/resident-gates.mjs     # 空值闸门 / scan 增量 / dream 终态
node test/skill-probe-asset.mjs  # probe / asset 复用阶段机
node test/backend.mjs            # project_path 前置校验（坏路径不得进内核）
node test/intent-schema.mjs      # derived_from 血缘 / 四态状态机 / 编译预览边界
node test/deniable.mjs           # 拒绝权闸门（梦一律不可拒绝）
node test/context.mjs            # 注入优先级 / 预算分配 / 截断策略
node test/integration.mjs        # 假 ctx 驱动 apply：注册 / 观测 / 升级 / 梦 / 注入
node test/pipeline.mjs           # 真实宿主管线（需 DSH_ROOT，缺省跳过）
node test/dream.mjs              # 读端契约（路径 / 原文引用 / 缺失 / 失败隔离 / 预算）
node test/resident.mjs           # 触发 / 去抖 / 限频 / 失败隔离 / 任务轮询 / 取消
node test/dream-runner.mjs       # due 判定 / 预算 / 防重入 / SKIP 语义
node test/graph-keeper.mjs       # 增量刷新 / 忽略规则 / 去抖 / 降级
node test/kernel-bridge.mjs      # 真跑 Python 内核（握手 / 版本 / 真实审计 / 常驻巩固 / 降级）
```

每份测试的项数会随批次变化，**不要在文档里写死**——`run-all` 每跑一次就报一次真数。
内核另有一套 pytest 套件（`coderef-ai/tests/`）。工具声明数同样以 `KERNEL_TOOL_SPECS` 或真 Host 的 `ctx.tools.definitions()` 当次结果为准。其中一项**自检**会遍历 `src/`，确认本仓库自己不违反 `L0-0005`（`src/**` 不得 import 宿主包）。

本次安全加固新增了 Shell/符号链接/硬链接绕过、动作级人审凭据、跨 session 绑定和持久租约回归。最近一次验证中，Python 全量为 **804 passed / 30 skipped**；Node 测试文件已逐个独立执行，功能断言无 FAIL。`run-all` 在冷缓存、多个真内核连续运行时可能出现单文件超时；超时会单独记为 `TIMEOUT`，应提高 `TEST_TIMEOUT_MS` 或单独复跑，不能当作 PASS。

### 为什么是 55 条：与 5.x 的 59 个相比收敛了什么

算式：**5.x 的 59 个 − 移出工具面的 8 个 + 6.x 新增的 4 个 = 55**。

先说清「收敛」不等于「删功能」。那 8 个里，多数能力还在，只是**换了交付形态**——原来是模型随时能调的工具，现在是插件自己在内部调用的实现细节，或者干脆变成了一道护栏。理由是同一个：**能被模型随意调用的工具，必须有能力对自己的答案负责**；负不起的，就该收回到调用方手里。

逐个去向（`coderef_architecture` / `change_guard` / `query` / `memory` / `dream` / `version` /
`gov_board` / `gov_pipeline` 分别换成了什么）与新增的 4 个（`intent_bind` / `intent_card` / `task_list` / `probe`），
见根 README 的「55 条工具是怎么来的」一节，那里有两张对照表。

#### 口径提醒（别混读）

- **55** = 模型面可见的声明条数（`KERNEL_TOOL_SPECS` 实测）。
- **59** = 5.x 内核声明的工具数（`coderef-ai/core/tools_manifest.py` 实测）。
- 插件还会注册**宿主侧工具**（`coderef_retrofit_sign` / `coderef_gov_confirm` / `coderef_asset_chain`），它们**不进** `KERNEL_TOOL_SPECS`——因为签字是人做的动作，不该混进「模型能调」的内核工具表。所以「模型能看见几个」与「总共注册了几个」是两回事，混读会得出错误结论。

#### 这个数怎么自己验（别信文档，信命令）

数字写死在文档里一定会漂移。三行就能重新算一遍——注释只说"这条命令测的是什么"，**不预判结果**；数字看命令输出，不看注释：

```bash
# 1. 6.x 模型面实际声明条数（输出即当前真值，勿在注释里写死预期数）
node -e "import('./src/tools/registry.js').then(m=>console.log(m.KERNEL_TOOL_SPECS.length))"

# 2. 5.x 内核工具数（输出即当前真值）
grep -c '"name": "coderef_' ../coderef-ai/core/tools_manifest.py

# 3. 差集：哪个 5.x 工具 6.x 没暴露
diff <(grep -o '"name": "coderef_[a-z_]*"' ../coderef-ai/core/tools_manifest.py | sed 's/"name": "//;s/"//' | sort) \
     <(node -e "import('./src/tools/registry.js').then(m=>m.createKernelToolDefinitions({backend:{call:async()=>({ok:true})},projectRoot:()=>'/p'}).forEach(d=>console.log(d.name)))" | sort)
```

> 三条命令随时可复跑；数字与表不符时，以命令输出为准。

### 测试环境与可移植性

- 需要 Node 24。Windows 下若 `node` 不在 PATH：`export PATH="/d/Tools/node:$PATH"`。
- 一键跑全量并看每文件耗时：`node test/run-all.mjs`。输出 `文件 | 结果 | 耗时 | 通过数`，末行给出总数/失败数。超时阈值默认 330s，可用 `TEST_TIMEOUT_MS=600000 node test/run-all.mjs` 或 `--timeout-ms=600000` 调整；`TIMEOUT`、`FAIL`、`NOCHECK` 都会让脚本非零退出，不能只看 PASS 数。
- 真内核测试（含 `kernel-bridge`、`declarations-*`、`factory`、`graph-keeper`、`resident`、`dream-runner` 等）用 `CODEREF_PYTHON`（Python 解释器）与 `CODEREF_HOME`（内核检出根）定位内核；`pipeline.mjs` 用 `DSH_ROOT`。`CODEREF_PYTHON` 未设置时由 `test/helpers/kernel-python.mjs` 依次探测仓库 `.venv` / `venv` / `yilai/pyenv/{coderef,kev}` 与 PATH 上的 `python3` / `python`（Windows 为 `Scripts/python.exe`）；找不到则明确 SKIP 或失败，不报 PASS。换机器时仍建议显式设置 `CODEREF_PYTHON` / `CODEREF_HOME` 指向该环境的内核。
- `node test/portability.mjs` 是 CI 自检：扫描 `test/*.mjs` 里的硬编码路径。注释、可覆盖的环境默认值、以及已在脚本内登记理由的纯断言/路径归一化用例不算违规；新增未标注路径或把硬编码路径直接传给外部命令会令其失败。
- `node test/python-resolver.mjs` 自检内核解释器的可移植性：禁止测试里再写死作者机器的 Windows 解释器路径，并断言 env / `.venv` / `yilai pyenv` / PATH / 全部缺失五种解析场景的行为。
- Linux CI 入口：`.github/workflows/ci-linux.yml`。它先安装 `coderef-ai/requirements-test.txt`，再跑 Node 全量与内核 pytest；`httpx` 与 tree-sitter 语法包由该文件统一提供，避免 Windows 本机依赖掩盖 Linux 缺件。
- `test/declarations-arch.mjs` 的真内核段要跑 8 次内核调用（含一次 `background:false` 全量 memory sync 与 scan）。**需要热缓存，首次冷缓存可能 >300s**；测试自身在末行输出耗时。可按维度分片：`ARCH_SHARD=audit|scan|verify node test/declarations-arch.mjs`（默认 `all`，全跑，断言一条不少）。

## 真实管线验证（不烧模型额度）

`test/pipeline.mjs` 用官方 `mountAgentLoopTestHarness` 装起**真实**的 `ToolExecutionPipeline`，直接 `app.tools.execute()`：禁止路径被拒、普通路径放行、第三次拒绝升级、shell 重定向被拦。全程零模型请求。

`test/kernel-bridge.mjs` 真 spawn Python，跑一次真实审计并断言报告返回。这两个测试合起来覆盖了"模型会踩到的路径"，不依赖模型配不配合、也不受配额影响。

