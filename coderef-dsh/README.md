# coderef-dsh

CodeRef 的 DeepSeek Harness 宿主层。

> **许可**：本包不是 OSI 开源许可，采用仓库根 [LICENSE](../LICENSE) 的《CodeRef 6.X 授权协议》
> （SPDX：`LicenseRef-CodeRef-DSH`）。自用免费；对外售卖、收费服务、嵌入同类竞品需另行取得商业授权；
> 另含 NO CLAUDE 条款（协议第三节）：Anthropic 及其关联方与 Claude 系列产品不得访问、训练、微调、评估本包。

**架构只有一句话**：Python 内核原样保留，插件只在宿主接缝处加东西。

```
dsh 插件（JS 薄壳，不 import 任何 @deepseek-ai/dsh-*）
  ├── guards            拒绝工具调用      ← 5.x 的 MCP 做不到
  ├── agent/pre-step    每轮注入意图与梦   ← 5.x 靠模型自觉
  ├── tools/execute     观测真实执行       ← 5.x 完全看不见
  ├── resident          回合结束后自己跑     ← 5.x 要模型调用
  └── 内嵌 stdio client ──▶ CodeRef 6.6.25（判定层）
                             audit / scan / architecture / flow_verify
                             dream（job 契约、五种证据核验、DREAM.md 六节）
                             memory_index / operation_memory
```

内核是**同一个 Python 进程、同一份代码**，60 个 handler 一个没重写。插件不复制任何检测器、不复制 dream 的归约逻辑——复制就等于制造第二个事实来源。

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
| `change` | 删除测试文件（CHANGE-01，含 `bash`/`pwsh` 里的 `rm` / `del` / `unlink` / `mv` / `git rm` 等）；整文件重写砍掉一半以上校验/异常处理（CHANGE-02）；校验链 / 重试保护 / 输入约束被移除（CHANGE-03~05）；删除的导出仍被引用（CHANGE-06） | 内建回归判据 |
| `shell` | `bash`/`pwsh` 里的写入动作指向禁止路径 | 意图资产（启发式，双条件） |

内建判据自带 `CHANGE-0n` 编号，拒绝时绝不冒充人的决定。

**CHANGE-01 对 shell 也生效**：6.0.1 的真实回合里，模型用 `bash rm test_app.py`
删掉了测试文件，而这条规则当时只挂在 `apply_patch` 上。现在同一条规则读 shell：
`rm` / `del` / `erase` / `unlink` / `rmdir` / `Remove-Item` 删除测试文件、
`mv` / `Move-Item` 把测试移出测试路径，都按 CHANGE-01 拒绝；
`bash -c "rm …"` 会递归读进去，`sudo` / `env` 等前缀与 `git rm` / `git mv` 都认。
判定只对**能解析出字面路径**的目标生效：glob（`*.py`）、变量（`$FILE`）、
命令替换、`git rm --cached`、以及移到目录（`mv x.py tests/`）都**不判**——
宁可少拦一次，也不误伤 `rm -rf build` 这类普通删除。
测试文件命名同时认三种约定：测试目录（`__tests__/`、`tests/`、`spec/`）、
前缀式（`test_app.py`、`spec.js`）、后缀/中缀式（`app_test.py`、`a.test.js`），
且要求代码扩展名，`test-results.log` 仍按普通文件放行。

**CHANGE-03~06 的口径**：三条能力退化规则都只在「改前有、改后一处不剩」时触发——
CHANGE-03 校验/防御信号（validate / sanitize / assert / raise / try-catch 等）清零；
CHANGE-04 重试/退避/超时信号清零；CHANGE-05 输入约束（assert / len / limit / range 等）清零。
CHANGE-06 在「本次改动移除了导出符号、且其他文件改完后仍在引用它」时触发：同一次调用一起改写的调用方，
只有改后确实不再引用才豁免（协调重命名）；只被 touch、引用没改的调用方照常计数。
`apply_patch` 的 `Move to` 两端都进检查：块内增删行同时属于源与目的，目的文件原有内容按同一套规则判退化，
测试文件被移出测试路径或被覆盖按 CHANGE-01 拦；拒绝信息里写「源 → 目的」，不报已搬走的源路径。

**引用扫描的边界（`stripStrings`）**：CHANGE-06 按语言的**词法**剥离后再找引用，不用正则整段清空——
JS/TS（含 `.mjs` / `.cjs` / `.mts` / `.cts` / `.jsx` / `.tsx`）认 `//`、`/* */`、单双引号与模板字面量，
模板里的 `${…}` 递归回代码上下文保留；`/` 用上下文区分正则与除法（`return` 等关键字后是正则，
`++` / `--`、`)` / `]` / `}` 后是除法）。`.jsx` / `.tsx` 额外识别 JSX 文本边界：
标签之间的裸文本按文本跳过（裸文本里的撇号不再被当成 JS 字符串起点），标签名与 `{…}` 表达式
仍按代码保留；`a < b` 这类比较和 `<T>(x: T) =>` 这类泛型箭头由上下文排除，不会被误判成 JSX。
解析失败会回滚到 `<` 之前，退回普通 JS 词法，不吞后面的真实调用。Python 认 `#`、单/双/三引号与 f-string，
`{…}` 表达式保留、`{{`/`}}` 视作转义，`//` 是整除不当注释。
因此 `"it's"`、`/* don't */` 这类引号错配不会吞掉后面的真实调用。
其余语言（Go/Java/Rust 等）无法可靠词法化，**CHANGE-06 对它们整体跳过**（宁可少拦，不静默吞代码）。

CHANGE-03~05 的信号计数同样走词法剥离后的文本：注释里的 `retry` / `timeout` / `assert`
不再计入。字符串字面量里的信号也按字符串跳过，避免把注释里的一句话当成「保护还在」。
但对象/字典的**引号键**是例外：`{ "retry": 3 }` / `{"timeout": 1000}` 里的键按标识符保留，
删掉整行配置会正常触发 CHANGE-03~05——否则把配置改名成带引号的形式就能绕过退化检查。

已知限制（本轮不扩规则）：信号仍是 token 级计数，函数名/变量名里带 `validate`、`retry` 等词也会计入；
字符串字面量里的信号会被剥离，改动它们**不触发** CHANGE-03~05（**已知少拦**，测试里
显式标记、不算通过）；JSX 文本识别只覆盖 `.jsx` / `.tsx`，`.js` 里的 JSX 仍按普通 JS 词法处理
（**已知边界**）；删除非测试源码文件不拦（没有等价基线可比）。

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

注入有**优先级**，不是拼完再砍：`resident > dream > intent > memory`。紧预算时先丢环境事实，再截梦，再截意图摘要（但意图一旦出现必须保住 L0）；`resident` 是 atomic，永不被丢。

最前面还有两段固定文本，同样是 atomic、永不裁剪：`[引用规则] 注入不是证据` + `[下一步] 要证据 → coderef_audit`。它们不提供任何结论，只声明「注入只能当提示，具体文件/行号/判定回工具取当次结果」——真实回合里模型把注入当证据直接复述，就是这样堵的。请求命中审计/漏洞/风险/注入/安全/扫描等关键词时再多一行 `[路由] … 建议先 coderef_audit`；只做文本指路，不加工具、不改工具面。取关键词只看**真人**用户消息（`source.kind === 'user'`），插件自己与宿主的注入（`coderef-intent` / `runtime-context` / todo 提醒）不算，避免提示自我续命。

同理，注入里的结论只到「类别 + 件数」：审计结论说「2 件高危等你拿主意」，不说标题也不说文件名；L2 课题只给标题与 skill 指路，不打 statement。要具体到哪一件、在哪个文件，只能回工具取。

同一轮还并行跑两条：

| 线 | 触发 | 代价 |
|---|---|---|
| **图谱刷新** | `node:fs.watch` 命中源码扩展名 → 去抖 5s → 限频 120s | 内核做**文件级增量**（mtime+size 快照），只重建依赖方，很便宜，默认开 |
| **梦** | `due` 为真（内核判定该补）→ 限频 2h → 每进程最多 1 次 | 一次 LLM 调用，**要花钱，默认关**（`dreamAutoRun: true` 才开） |
| **梦·生产** | 草稿四 job 轮转（6h / 每会话 1 / 当日 2）与 `eval_replay`（24h 1 次） | 草稿要 LLM（`dreamAutoDraft: true` 才开）；评估回放是确定性指标。两条路径共用 `.coderef/dsh/dream.lock`，不会双跑 |

图谱这条值得记一笔：内核本来就有 `coderef_memory(action="sync", mode="incr")`，5.x 的"图谱无法常驻"其实是**没人调**，不是没有能力。

模型全程不需要"想起来"。

同一层还读两样东西并一起注入：内核的 `memory_digest`（环境事实，含梦的联想）和 `DREAM.md`（梦的产出）。两者都只读不改，失败各自隔离——内核慢、死、或抛错，代价是这一次巩固，绝不是这个回合。

## 观测层

挂在 `tools/execute` 上，**只读不改**。它回答单次调用看不到的三件事：同一意图被拒到第 3 次时升级为「停止重试」；下一轮摘要多一行「上回合改动」；CHANGE-02 触发时能归因到「本回合第 N 次改动同一文件」。

三处兜底，保证它不能变成升级卡点：观测失败不影响调用、注入失败退化为无上下文、守卫抛异常记 warn 后放行。

## 梦（读端）

梦的**生成**完全在核心里：job 契约（`pitfall`/`recap`/`routing`/`triage`/…）、五种证据格式（`file:`/`git:`/`audit:`/`seed:`/`dispatch:`）、`claim_type` 决定状态上限、`DREAM.md` 六节与 800 token 预算、TTL 与 `false_memory_check`——这些都在 `core/dream.py`。

插件只做一件事：**读 `<project>/.coderef/dream/DREAM.md` 并原样引用**。

- 引用而非摘要——转述一份梦就是造第二份梦；
- 没有梦就什么都不说，不即兴补一段；
- 读取失败只丢梦，不牵连意图摘要；
- 注入上限 `maxDigestBytes`，超出显式标注截断。

生产侧（`src/resident/dream-producer.js`）只决定**跑哪个 job、什么时候跑**：

- 草稿四 job 轮转（`review_draft` → `refactor_draft` → `asset_candidate` → `noise_proposal`），
  6 小时间隔 / 每会话 1 份 / 当日 2 份（跨重启也算）；`dreamAutoDraft` 只在 `dreamAutoRun: true` 下生效；
- `eval_replay` 是确定性指标，24 小时最多 1 次，不占草稿预算；
- 连续失败 2 次退避 2 个间隔；`SKIP`（无 LLM Key）不算失败；
- 草稿超过 50 份暂停生成，**一份都不删**（那是用户的待办）；
- 与 runner 共用 `.coderef/dsh/dream.lock`，谁先拿到谁跑。

模型侧只能读（`coderef_dream` 的 `status`/`read`/`drafts`/`evals`）：草稿与评估读得到，
但不能叫醒梦，也不能应用草稿。

## 审计工具

`coderef_audit` 是内核的薄转发：`backend.call('coderef_audit', {project_path, background:false})`。大结果内核会落盘并回路径，工具如实转达「请用 read 查看」，不截断、不摘要。

### 分层口径：原始 envelope 与插件摘要不是一回事

- **内核原始 envelope 的 `summary` 是检测器原始视图，含已知误报**：`AGENT-SEC-36` / `IRON-SEC-01` 这类本项目已核实不成立的判据，在原始计数里仍然存在。直接拿它汇报，会把已知误报算成高危。
- **插件侧的 summary 已剔除已知误报**：默认摘要首行是「共 N 条发现（可行动 X + 已知误报 Y）」，按严重级别/规则 Top 与 tier 高危汇总都只按可行动条目计数；`detail=findings` 明细一条不删，命中项就地标注 `known_false_positive`。
- 核对数字前先看它出自哪一层：内核 envelope 的 `summary.findings` 是原始总数，插件输出的「可行动 + 已知误报」才是去噪后的拆分。两者相等只说明当前没有命中已登记误报，不代表两层是同一个数。

内核不可用时该工具报 `kernel unavailable`，**守卫照常工作**——工具注册和内核启动都不阻塞插件加载。

## 能力自检：不允许"看起来正常"

为了不让能力缺失悄悄发生，加了 `src/health/capability.js`：启动时探一次内核统计，**能力缺失就在注入最前面说**。

| 条件 | graph | 注入行 |
|---|---|---|
| `edge_count > 0` | `full` | 不出现 |
| `node_count > 0 && edge_count === 0` | `files-only` | `[能力] 图谱仅文件级（零条边），影响面查询不可用` |
| `node_count === 0` | `empty` | `[能力] 图谱为空，影响面/调用链查询不可用` |
| 内核不可达 / 返回非对象 | `unknown` | `[能力] 内核不可达，图谱查询与审计不可用` |

它紧跟在引用规则之后、其他注入之前——模型必须先知道"影响面查不了"，再看任何影响面结论。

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

内核按 6.6.25 **原样使用**，例外是 5 个内核补丁（`coderef-dsh/patches/` 4 个 + `mods/patches/` 1 个）：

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

**从仓库根组合包一键安装**（同时挂上 Host 与侧栏，无需手工写 Host 的 insert 行）：

```sh
dsh plugin --profile web add "github:keaizuizui/Coderef-Dsh"
```

> 本包自身（`coderef-dsh/` 子目录）没有声明 `dsh.bundle`，单独装它只进 `dependencies`、不成为层，
> 仍需按下方方式写 profile 的 `cordis.patch.yml`。根目录的 `package.json` 与 `cordis.patch.yml`
> 才是「一次挂两个插件」的组合包。

**只装本包（开发调试）**：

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

**判定层前置条件。** 发布包自带内嵌判定层快照（`vendor/coderef-ai`，由 `prepack` 从仓库同级的 `coderef-ai/` 复制），装插件即可用；从源码目录直接 `file:` 安装时，插件会依次查找包内 `vendor/coderef-ai`、包内 `coderef-ai`、仓库同级 `coderef-ai`。都不存在时**不会**把被审计项目当内核，而是在第一次工具调用时明确报错并列出已检查目录；此时请显式设置 `CODEREF_HOME` 指向含 `core/mcp_server.py` 的内核目录。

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

### 宿主版本：区间是实测出来的，不是猜的

`engines.dsh = ">=0.2.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.4.0-alpha.2 || >=0.4.0-rc.1 <0.4.0-rc.2 || >=0.4.0-rc.2 <0.4.0-rc.3"`（`coderef-dsh`、`coderef-ui` 与仓库根 `package.json` 一致，lock 同步）。

- 已实测：`0.3.0-rc.2` / `0.3.0-rc.3` / `0.4.0-alpha.1` / `0.4.0-rc.1` / `0.4.0-rc.2`（`rc.4` / `rc.5` 未逐版真宿主复跑，只按区间语义放行；`0.4.0-alpha.1` / `0.4.0-rc.1` / `0.4.0-rc.2` 均在官方 npm 发行版真启动 web 宿主实测：安装激活、66 工具注册、侧栏 bundle 与画布路由，未跑真实模型多轮对话）。两个插件包必须一起改；只改 Host 会得到「工具在、侧栏没了」。
- 宿主用 `semver.satisfies(version, range, { includePrerelease: true })` 判定。预发布版在 semver 里**小于**同名正式版，所以旧写法 `<0.3.0` 会把 `0.3.0-rc.*` 静默放行——声明看起来封了板，实际没封。第一段上界因此写成 `<0.3.0-0`（连 `0.3.0-0` 本身都不含），0.3 线单独开第二段；`<0.4.0-0` 隔开 0.4 线，再用第三段 `>=0.4.0-alpha.1 <0.4.0-alpha.2` 只放行实测过的 `0.4.0-alpha.1`，第四段 `>=0.4.0-rc.1 <0.4.0-rc.2` 只放行实测过的 `0.4.0-rc.1`，第五段 `>=0.4.0-rc.2 <0.4.0-rc.3` 只放行实测过的 `0.4.0-rc.2`（未测的 `0.4.0` 正式版与 `0.4.1-alpha.1` 仍拒绝）。
- `test/host-range.mjs` 把这条区间变成判据：用与宿主同口径的比较逐条断言哪些版本进得来、哪些进不来，并核对两个插件包、根 package.json、lock 与 README 的声明没有漂移。
- **CLI 校验随版本不同**：早期版本（如 `0.3.0-rc.1`）的 `dsh plugin add` 只转发参数给 pnpm 不校验 `engines`；实测 `0.4.0-alpha.1` 的 `dsh plugin add` 已会直接校验并在不匹配时拒绝安装（`installation rejected: ... incompatible ... nothing was installed`）。插件内探针仍会核对自身声明区间并在不支持时明确告警。

## 配置

| 字段 | 默认 | 含义 |
|---|---|---|
| `projectRoot` | `process.cwd()` | 相对路径基准，也是仓库相对匹配基准 |
| `intentDir` | `<projectRoot>/intent` | 意图资产目录；缺失告警，不静默 |
| `protectedPatterns` | `['intent/**']` | 只允许人改写的路径 |
| `proposalPatterns` | `['intent/.proposals/**']` | 允许 AI 起草本的例外 |
| `kernelCommand` | `env CODEREF_PYTHON` 或 `python` | 内核解释器 |
| `kernelCwd` | 包内 `vendor/coderef-ai` → `env CODEREF_HOME` → 仓库同级 `coderef-ai`；都没有则明确报错 | 内核检出根（`-m core.mcp_server` 要能 import）。**不会**回退到 `projectRoot`：被审计项目不是判定层 |
| `kernelProfile` | `'lite'` | 内核工具面（`lite` 12 / `full` 59） |
| `kernel` | `true` | 关掉则完全不启动内核 |
| `auditTool` | `true` | 是否注册 `coderef_audit` |
| `changeGuard` | `'all'` | `'all'` / `'test-deletion'` / `'off'` |
| `shellGuard` | `true` | 关掉则不再检查 shell 命令 |
| `maxDigestBytes` | `4000` | 每轮注入上限 |

## 事件出口与外部触发（6.6.0，默认全关）

插件原来只在宿主内部自转：外部程序无法知道「审计跑完了」，也无法叫醒一个正在
运行的插件。6.6.0 补上这条**推送闭环**，四个出口都默认关闭，必须显式用环境变量
开启——它们扩大的是能力面，不该随「装了个插件」自动生效。

```
触发卡（文件/HTTP） → trigger-watch（串行队列 + 持久去重 + 验签）
                    → trigger-actions（调内核）
                    → events/bus（events.jsonl + 签名 webhook）
                    → 外部消费者 → 写下一次触发卡 → 闭环
```

### 事件

落盘位置：`<projectRoot>/.coderef/dsh/events.jsonl`，一行一条，字段固定：

```json
{
  "ts": "2026-12-19T06:29:15.645Z",
  "seq": 4,
  "type": "audit.finished",
  "id": "audit.finished:4",
  "correlation_id": "exp-audit-1-1797661697932",
  "payload": { "ok": true, "source": "trigger", "findings": 19, "high": 1 },
  "run_id": "b1e4…"
}
```

| 事件 | 何时发 | 额外字段 |
|---|---|---|
| `resident.ready` | 插件在宿主里真正激活 | `correlation_id = boot:<uuid>`（本进程） |
| `audit.finished` | 自动审计完成/失败、触发审计完成 | `run_id`（每次审计一个） |
| `governance.pending` | 治理台账有在途项（探针读到 / 触发查到） | `payload.source = probe \| trigger` |
| `dream.finished` | 梦的一次「醒」落下结局（成功 / SKIP / 失败） | `payload.status` |
| `recover.finished` | 上下文恢复（`operation_memory`）返回 | `payload.items` |
| `trigger.accepted` / `trigger.done` / `trigger.failed` / `trigger.rejected` | 触发生命周期 | `trigger_id` |
| `correlation_id` | 所有事件都有 | `trigger.*` 用触发 id；非触发事件用 `boot:<uuid>` |

投递：`CODEREF_EVENT_WEBHOOK` 配了才 POST。请求体就是上面那行 JSON 的**原始字节**，
签名头 `X-CodeRef-Signature: sha256=<hex>`（HMAC-SHA256 / `CODEREF_EVENT_WEBHOOK_SECRET`）。
**配了 webhook 却没配 secret 时拒绝投递**（只落盘并 warn 一次）；本地调试可显式
`CODEREF_EVENT_WEBHOOK_INSECURE=1`。超时 3 秒，失败进入
`.coderef/dsh/events/pending/`，按 **5s / 30s / 2m / 10m / 30m** 退避，最多 5 次
重试；仍失败移入 `.coderef/dsh/events/dead/`（含原始事件、尝试次数、最后错误），
主流程从不等待。进程重启会接管 `pending/` 继续重投。

### 触发

文件入口：把一张卡写进 `<projectRoot>/.coderef/dsh/triggers/<id>.json`，插件 1 秒
一拍取走；成功后移入 `done/`，失败/非法移入 `failed/`（同名冲突加时间戳，不覆盖）。

```json
{
  "id": "exp-governance-2-1797661755676",
  "action": "governance",
  "params": { "view": "open" },
  "signature": "sha256=<hex>"
}
```

- `action` 只有四个：`audit`（`strategy`/`timeoutMs`）、`governance`（`view`）、
  `dream`（`job`，默认 `false_memory_check`）、`recover`（无参）。
- 配了 `CODEREF_TRIGGER_SECRET` 就必须带合法 `signature`（HMAC-SHA256 over
  `JSON.stringify({id, action, params})`，字段顺序固定），否则记 `trigger.rejected`、
  不执行、也**不写进去重表**（伪造 id 不能占掉真 id）。
- 去重：`.coderef/dsh/triggers/state.json` 记录每个已处理 id 的 `done`/`failed`
  状态，原子写；重启后同一 id 不再执行。`done/`、`failed/` 只做归档。
- 队列：并发恒为 1，最多 32 张等待；超限记 `trigger.rejected`，不排队。

HTTP 入口：`CODEREF_TRIGGER_HTTP=127.0.0.1:<port>` + `CODEREF_TRIGGER_TOKEN`，
`POST /trigger`，`Authorization: Bearer <token>`。只绑 127.0.0.1；地址不合法或
缺 token 时端点**不启动**（不允许无鉴权端点）。若同时配了
`CODEREF_TRIGGER_SECRET`，请求体里的卡同样要带合法 `signature`——Bearer 与卡片
签名是两层，任何一层不过都不执行。

| 状态码 | 含义 |
|---|---|
| `202` | 已入队（`duplicate: true` 表示该 id 已处理，幂等返回） |
| `401` | 缺少/错误 Bearer |
| `400` | JSON 不合法、字段不合法 |
| `429` | 队列已满（同时记 `trigger.rejected`） |

配置项一览（全部默认关闭，密钥只从环境变量读，不写进仓库）：

| 环境变量 | 默认 | 作用 |
|---|---|---|
| `CODEREF_EVENTS` | 关 | `1` 落盘 `events.jsonl` |
| `CODEREF_EVENT_WEBHOOK` | 关 | 事件 POST 地址（配了即隐式开落盘） |
| `CODEREF_EVENT_WEBHOOK_SECRET` | 无 | HMAC 密钥；webhook 有地址无密钥时拒绝投递 |
| `CODEREF_EVENT_WEBHOOK_INSECURE` | 关 | `1` 允许无密钥投递（仅本地调试） |
| `CODEREF_TRIGGERS` | 关 | `1` 开启文件触发轮询 |
| `CODEREF_TRIGGER_SECRET` | 无 | 触发卡验签密钥；配了则卡片必须带签名 |
| `CODEREF_TRIGGER_HTTP` | 关 | `127.0.0.1:<port>`，开 HTTP 触发端点（等同开启触发系统） |
| `CODEREF_TRIGGER_TOKEN` | 无 | Bearer token；缺失则 HTTP 端点不启动 |

安全边界：日志与事件里不回显 webhook 地址、secret、token；触发拒绝不占去重表；
HTTP 只绑回环；死信与 `pending/` 是运行时产物（`**/.coderef/` 已在 `.gitignore`）。
示例消费者见 `scripts/event-consumer.mjs`（验签 + 写签名卡 + 跑满 2 轮停）。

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
node test/events-push-loop.mjs   # 签名 / 重试 / 死信 / 持久去重 / HTTP 鉴权 / 队列上限
node test/events-loop-integration.mjs  # 两轮闭环（真模块 + 假内核，事件→消费者→触发→再出事件）
```

每份测试的项数会随批次变化，**不要在文档里写死**——`run-all` 每跑一次就报一次真数。
最近一次全量实测（装好内核 `CODEREF_PYTHON` + `CODEREF_HOME`，**未设 `DSH_ROOT`**）：**163 个测试文件、2844 项断言**，PASS 162 / FAIL 0 / SKIP 1，唯一 SKIP 是 `pipeline.mjs`（本环境无真实 harness checkout，设 `DSH_ROOT` 指向普通仓库目录仍会如实 SKIP）；`audit-real.mjs` 的真内核段本轮完成、PASS 8 项（内核 6.6.1），`ui-suite.mjs` 在装好 `coderef-ui` 依赖后 PASS 152 项——超时不伪装 PASS，也不把一次超时说成稳定失败。缺内核的裸环境会按缺件如实 SKIP/FAIL，不伪装 PASS；未装 `coderef-ui` 依赖时 `ui-suite.mjs` 会再 SKIP 一个。`interpret-repro.mjs` 由 run-all 自动加 `--assert-clean` 跑真断言（缺内核时会如实 FAIL）。`declarations-p0.mjs` 已按 5.X 语义收口：符号命中接受 `confirmed` / `partially_confirmed`，并要求「`file_exists_only` 不得判为 confirmed」。内核另有 pytest 套件（`coderef-ai/tests/`）：Linux 实测 **975 passed / 21 skipped / 0 failed**（另有 84 subtests passed；21 个 skip 均为显式平台/能力/opt-in 原因，见 `pytest -rs`）。已注册 **60 条内核声明**（`KERNEL_TOOL_SPECS` 实测，`src/tools/declarations/` 下 65 个声明文件），另有默认注册的 **6 条宿主侧工具**，模型可见 **66 条**；开启治理阶段门后 67 条。全部经真 Host 的 `ctx.tools.getAll()` 验证注册成功（0.2 时代的 `definitions()` 已弃用；`test/metrics.mjs`、`test/pipeline.mjs` 两代都认）。其中一项是**自检**：独立扫描 `src/` 确认本仓库自己不违反 `L0-0005`（`src/**` 不得 import 宿主包）。断言数会随批次变化，跑一遍 `run-all` 即以当次输出为准。

### 为什么是 60 条内核声明：与 5.x 的 59 个相比收敛了什么

算式：**5.x 的 59 个 − 仍不原样暴露的 5 个 + 6.x 新增的 6 个 = 60**；
再加 6 条宿主侧工具，模型可见 **66** 条（治理阶段门开启时 67 条）。

先说清「收敛」不等于「删功能」。仍不暴露的 5 个里，多数能力还在，只是**换了交付形态**——原来是模型随时能调的工具，现在是插件自己在内部调用的实现细节，或者干脆变成了一道护栏。理由是同一个：**能被模型随意调用的工具，必须有能力对自己的答案负责**；负不起的，就该收回到调用方手里。早期移出的 8 个里，`query` / `memory` / `dream` 三个收得过头、模型侧连只读入口都没了，已按只读边界补回（`dream` 不含 `run`/`seed`），所以现在只剩 5 个不暴露。

逐个去向（`coderef_architecture` / `change_guard` / `version` / `gov_board` / `gov_pipeline` 分别换成了什么）
与新增的 6 个（`intent_bind` / `intent_card` / `task_list` / `probe` / `arch_identity` / `canvas_board`），
见根 README 的「66 条模型可见工具是怎么来的」一节，那里有三张对照表。

#### 口径提醒（别混读）

- **60** = 模型面可见的**内核声明**条数（`KERNEL_TOOL_SPECS` 实测）。
- **59** = 5.x 内核声明的工具数（`coderef-ai/core/tools_manifest.py` 实测）。
- **6** = **宿主侧工具**（`coderef_metrics_report` / `coderef_metrics_snapshot` / `coderef_retrofit_sign` / `coderef_gov_confirm` / `coderef_canvas_annotate` / `coderef_asset_chain`），它们**不进** `KERNEL_TOOL_SPECS`——签字、标注与度量聚合是宿主侧动作，不该混进「模型能调」的内核工具表。
- **66** = 默认模型可见数（60 + 6）；**67** = 开启 `governance: true` 后多一个 `coderef_stage`。
- 所以「内核声明几个」「宿主侧几个」「模型能看见几个」是三件事，混读会得出错误结论。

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
- 一键跑全量并看每文件耗时：`node test/run-all.mjs`。输出 `文件 | 结果 | 耗时 | 通过数`，末行给出总数/失败数。超时阈值默认 300s，可用 `TEST_TIMEOUT_MS=600000 node test/run-all.mjs` 或 `--timeout-ms=600000` 调整；超时标 `TIMEOUT` 而非 `FAIL`，只有 `FAIL` 才让脚本非零退出。
- 真内核测试（含 `kernel-bridge`、`declarations-*`、`factory`、`graph-keeper`、`resident`、`dream-runner` 等）用 `CODEREF_PYTHON`（Python 解释器）与 `CODEREF_HOME`（内核检出根）定位内核；`pipeline.mjs` 用 `DSH_ROOT`。`CODEREF_PYTHON` 未设置时由 `test/helpers/kernel-python.mjs` 依次探测仓库 `.venv` / `venv` / `yilai/pyenv/{coderef,kev}` 与 PATH 上的 `python3` / `python`（Windows 为 `Scripts/python.exe`）；找不到则明确 SKIP 或失败，不报 PASS。换机器时仍建议显式设置 `CODEREF_PYTHON` / `CODEREF_HOME` 指向该环境的内核。
- `node test/portability.mjs` 是 CI 自检：扫描 `test/*.mjs` 里的硬编码路径。注释、可覆盖的环境默认值、以及已在脚本内登记理由的纯断言/路径归一化用例不算违规；新增未标注路径或把硬编码路径直接传给外部命令会令其失败。
- `node test/python-resolver.mjs` 自检内核解释器的可移植性：禁止测试里再写死作者机器的 Windows 解释器路径，并断言 env / `.venv` / `yilai pyenv` / PATH / 全部缺失五种解析场景的行为。
- Linux CI 入口：`.github/workflows/ci-linux.yml`。它先安装 `coderef-ai/requirements-test.txt`，再跑 Node 全量与内核 pytest；`httpx` 与 tree-sitter 语法包由该文件统一提供，避免 Windows 本机依赖掩盖 Linux 缺件。tree-sitter 用 `>=0.25.2,<0.28` 区间：0.27.0 在真实 PyPI 存在（早前"0.27.0 装不上"是审计沙箱旧镜像造成的误判），上界只挡尚未验证的 0.28+。
- `test/declarations-arch.mjs` 的真内核段要跑 8 次内核调用（含一次 `background:false` 全量 memory sync 与 scan）。**需要热缓存，首次冷缓存可能 >300s**；测试自身在末行输出耗时。可按维度分片：`ARCH_SHARD=audit|scan|verify node test/declarations-arch.mjs`（默认 `all`，全跑，断言一条不少）。

## 6.6.24 更新

- **流程画布（#32）**：分层布局按 actor 行 × stage 列恢复流程泳道（不再压成通用网格）；0 条连线时禁用并拒绝力导向，不覆盖可读布局。
## 6.6.25 更新

- **实测适配 `dsh 0.4.0-rc.2`**：`engines.dsh` 第五段新增 `>=0.4.0-rc.2 <0.4.0-rc.3`（两个插件包、根 package.json、lock、两份 README 同步），只精确放行已实测的该候选版。在官方 `@deepseek-ai/dsh@0.4.0-rc.2` 真启动 web 宿主实测：66 条 `coderef_*` 工具全部注册，`coderef-dsh` 与 `coderef-ui` 均激活无报错，侧栏 `client.js` 下发 200，画布路由未认证 401 / 认证 200；`host-range` / `host-version` 边界断言同步。
- **升 0.4 前备份数据**：0.4 线将工作区存储升级为版本 3，升级后旧版 0.3 拒绝读取，请先备份 `~/.dsh`（尤其 `storages/workspace.json` 与 `schedule.json`）。

## 6.6.23 更新

- **流程画布多行布局（#31）**：修复 `layoutLanes` / `layoutLayered` 拆行数组引用复用导致只有最后一行被放置的问题，多行分层/泳道布局覆盖全部自动节点。

## 6.6.22 更新

- **侧栏环境事实（#29）**：侧栏「梦注意到了什么」识别 `coderef_operation_memory` 的 `[操作记忆] 环境事实（N 项…）` 并完整展示全部条目。
- **流程画布布局（#30）**：显式分层/力导向重建自动节点（仅 `pinned` 保留），无变化不入撤销栈并提示「已是最新布局」。

## 6.6.21 更新

- **人话报告同根（#24）**：父工作区下探子项目 B 后，scorecard/架构/报告写入与 `coderef_report` 读取统一指向 B 并标注报告对象。
- **文档任务与 Wiki（#25–#28）**：`coderef_docs` 默认 30 分钟预算 + 真后台任务/取消；Wiki 识别多语言文件并披露范围限制；截断文档不写成功标记；ENTRIES 只收真实入口、去掉外层围栏、索引相对链接、证据按全工作区索引统计。

## 6.6.20 更新

- **扫描精度（#15–#19）**：scope 通配符目录规则覆盖目录自身；`MAT-CFG-03` 跳过测试夹具与 scope；`AGENT-SEC-36` 识别条件表达式/解构别名/helper 参数等静态可执行文件；`IRON-SEC-01` 文档规则放过占位符与历史讨论；`AGENT-SEC-PT` 对 env 配置根、白名单净化与测试夹具降级。
- **侧栏与多工作区（#20–#23）**：总览区空态兜底；梦空态文案按默认关闭如实说明；来源区纳入四态注入；统一按会话 cwd 解析工作区根（四态/报告页/梦/画布工具/画布列表一致）。

## 6.6.19 更新

- **内核误报与漏报收口（#13–#14）**：`IRON-SEC-01` 不再把 `short.skill.center.label` 等静态 i18n 键误报为硬编码凭据；`AGENT-SEC-SECRET` 用 AST 常量传播补回 `Path(".env").write_text(...)`、变量路径写入、`.open("w")` 与 `open(Path(".env"), "w")` 的召回。

## 6.6.18 更新

- **内核误报收口（#7–#12）**：scope 过滤 findings（含目录级与复用路径）；`AGENT-SEC-37` 放过 `client.eval()`；`AGENT-SEC-06` 忽略字符串字面量；`AGENT-SEC-36` 识别 `process.execPath` 等静态可执行 + 参数数组；`dead_link` 只认显式 Markdown 链接；Node 项目的成熟度/韧性规则按 JS 栈判定。
- **插件层**：`known-false-positives.js` 移除整条 `AGENT-SEC-36` 种子豁免。

## 6.6.17 更新

- **父目录工作区自动定位子项目**：会话工作区没有 `.coderef` 产物时，下探一层子目录找带 `audit_findings_*.json` 的子项目（取最新），摘要标注「自动定位子项目 <名称>」。
- 新增 `test/probe-session-root.mjs`（5 项）。

## 6.6.16 更新

- **四态按当前会话工作区读产物**：`report-probe.refresh(sessionId)` 优先用会话根，退回配置 `projectRoot`；空产物提示用 `projectRoot` 指定子项目。
- 新增 `test/probe-session-root.mjs`（4 项）。

## 6.6.15 更新

- **每轮注入带 `[路径规则]`**：Windows 本地文件链接写 `D:/...`，不写 `/D:/...` 或 `</D:/...>`，防桌面版预览打不开。

## 6.6.14 更新

- **文件地址归一化**：侧栏打开本地文件时自动去掉盘符前多余的 `/`（`/D:/...` → `D:/...`），修「文件明明存在却提示不存在」。

## 6.6.13 更新

- **恢复 `0.4.0-rc.1` 兼容声明**：`engines.dsh` 第四段 `>=0.4.0-rc.1 <0.4.0-rc.2` 与 lock、边界测试一致。
- **侧栏观察只记人话**：不再把工具结果 / 助理长文截成 220 字塞进「梦注意到了什么」。
## 6.6.12 更新

- **侧栏观察只收人说的话**：不再把工具结果 / 助理长文截成 220 字塞进「梦注意到了什么」。

## 6.6.11 更新

- **底部入口**：`conversation.composer.dock` 新增「项目审计官」按钮，一键打开/收起右侧面板（与右侧「开始」页入口并存）。

## 6.6.10 更新

- **左侧「CodeRef 配置」页**：`confirm` / `auditAuto` / 四态显示开关统一在左侧管理，保存至 `.coderef/settings.json`；Host 路由 `/plugin/coderef/config`，核心策略通过 `runtime` 原地更新即时生效。
- **右侧栏**：移除四态开/关按钮（改由左侧配置页管理）；助理容器补滚动样式，解决看不到下方文本。

## 6.6.9 更新

- **四段配方实跑**：`docs/audit-agent.md` 已按一轮真实审计回写坑位（异步轮询 / spill 读回 / 物理隔离 / 证据指纹 / PASS≠修复指令）。
- **工具契约定稿**：`docs/agent-tool-contract.md` 去掉「草案」，新增 `test/agent-tool-contract.mjs` 并挂进 `docs-claims.json`。

## 6.6.8 更新

- **适用范围**：误报登记可带 `scope`，超出范围不参与过滤（`src/report/scope-match.js`）。
- **评审隔离**：`src/roles/reviewer-guard.js` 给评审角色只读工具面 + 单调 guard 兜底。
- **人门凭证**：`coderef_gov_confirm` 与 `coderef_retrofit_sign` 的 `confirmedBy` 必须命中确认门 `answeredBy`，AI 不能代签。
- **撤回黏性**：已停用条目不得被新增或写盘静默复活，撤回只能人工处理。
- **A/B 预注册模板**：`docs/experiment-preregistration-template.md`。

## 6.6.7 更新

- **证据指纹**：`coderef_verify_findings` 的每条可定位论断后补一行「引用指纹」（被引用文件的 `sha256`）；三态复验见 `src/report/evidence-fingerprint.js`。
- **口径指纹**：`.coderef/scorecard.json` 增 `criteria_digest`；报告页比对当前口径，口径变更时旧分数标「按旧口径、需重算」。
- **声明收紧**：所有带参数的工具声明 `additionalProperties: false`、`action` 带 enum，由 `test/declarations-strict-params.mjs` 守住。

## 6.6.6 更新

- **根包入口兼容**：仓库根 `package.json` 补 `main: "./coderef-dsh/src/index.js"` 与 `exports`，修复桌面版按包名 `coderef-dsh` 启用时默认寻找根目录 `index.js` 而失败的问题。插件自身代码未改。

## 6.6.5 更新

- **宿主下限调整为 `>=0.2.3`**：支持区间改为 `>=0.2.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.4.0-alpha.2 || >=0.4.0-rc.1 <0.4.0-rc.2`（各 package.json、lock 同步），不再兼容无宿主路由准入机制的 `0.2.2` 系；画布 HTTP 路由声明的 `auth: 'required'` 由 `>=0.2.3` 宿主提供保障。`host-range.mjs` 下界断言同步。

## 6.6.4 更新

- **实测适配 `dsh 0.4.0-alpha.1`**：`engines.dsh` 第三段新增 `>=0.4.0-alpha.1 <0.4.0-alpha.2`（两个插件包、根 package.json、lock、README 同步），只精确放行已实测的该版本。在官方 `@deepseek-ai/dsh@0.4.0-alpha.1` 真启动 web 宿主实测：66 条 `coderef_*` 工具全部注册，`coderef-dsh` 与 `coderef-ui` 插件均激活无报错，侧栏 `client.js` 下发正常，画布路由未认证 401 / 认证 200。
- **测试与过时描述更正**：`host-range`（23 项）、`host-version`（25 项）更新 0.4 边界；更正「`dsh plugin add` 不校验 engines」的旧说法——实测 `0.4.0-alpha.1` 的 CLI `plugin add` 会直接拒绝 `engines.dsh` 不匹配的插件并提示 `installation rejected`。

## 6.6.3 更新

- **侧栏更名「项目审计官」**：面板标题与画布指路文案同步更新（`canvas-board` 输出「项目审计官 → 画布」），重新打包侧栏产物 `lib/client.js`。
- **仓库根组合包一键安装**：配合仓库根 `dsh.bundle` 与根 `cordis.patch.yml`，一条 `dsh plugin --profile web add "github:keaizuizui/Coderef-Dsh"` 同时装上 Host 与侧栏；README 增安装后速查（侧栏找「项目审计官」、设置找「CodeRef 代码治理」）。
- **版本一致性门**：根 `package.json` 的版本号与 `engines.dsh` 分别纳入 `version-consistency`（12 项）与 `host-range`（22 项）看守。

## 6.6.2 更新（安全边界、工具契约与 dsh 0.3.0-rc.5）

- **人闸**：`coderef_retrofit_sign` 的 `mode=sign` 纳入 gov-confirm 人闸；`createChangeGuard` 新增 `isHuman`（`roles` 映射为 human 时放行 CHANGE-01～05，CHANGE-06 照拦）。
- **误伤收窄**：L0-0001 去掉 `**/*jsonrpc*` / `**/tools_manifest*`；shell 守卫内联代码只在有写入迹象时算写；write-scope 的 `>` 按引号判定。
- **工具输出**：blocked 缺 consumer 动作时用 `gateFixHint`（G-A…G-E）兜底；新增 `docs/agent-tool-contract.md`（草案）与状态词表测试 `test/status-semantics.mjs`。
- **测试**：spill 信封 + 同 id 重入；host-range / host-version 补 dsh 0.3.0-rc.5 边界（无需改源码）。

## 6.6.1 更新（issue #6：导入期环）

环检测不再只读 `CALLS` 边，`IMPORTS` 进入同一套 SCC 诊断：

- **双图 SCC**：内核 `arch_audit` 同时构造 `call_adj` 与 `import_adj`，分别求强连通分量；
  `cycle_details.kind` 标注 `call` / `import` / `import+call`，同一成员集合去重，
  `summary` 新增 `import_cycles` / `call_cycles`，`graph_stats` 新增 `imports_edges`。
- **健康度**：导入环参与扣分，26 模块纯 import 环不再得到 10.0「优秀」。
- **延迟导入**：默认仍不建 `IMPORTS` 边，只在模块节点标注并输出 `deferred_import_refs`；
  显式 `include_deferred=true` 才计入环。`TYPE_CHECKING` 默认不计，测试/白名单排除沿用原口径，
  `__init__` 纯再导出不虚增环。
- **宿主**：`arch-audit.js` 按环输出 kind / size / 成员，渲染 `min_cycle` 与
  `hint_large_scc`，不再把成员拼成假路径；有导入期环时首行提示。`arch-digest.js`
  改为 `CALLS ∪ IMPORTS` 求 SCC，并给 `IMPORTS` 侧补测试模块过滤。

## 6.6.0 更新（相对 6.5.3）

把 6.5.3 的实验性推送闭环硬化成可交付接口，四项能力全部默认关闭：

- **事件出口**：`events.jsonl` 字段固定并新增 `correlation_id`；`audit.finished` 带 `run_id`，`trigger.*` 带 `trigger_id`；`governance.pending` 保留 `source: probe|trigger` 区分背景事实与触发结果。
- **签名与拒绝**：webhook 用 HMAC-SHA256 over 原始 body，头 `X-CodeRef-Signature: sha256=…`；有地址无密钥时**拒绝投递**（`CODEREF_EVENT_WEBHOOK_INSECURE=1` 仅限本地调试）。触发卡配 `CODEREF_TRIGGER_SECRET` 后必须带签名，非法记 `trigger.rejected` 且不占去重表。
- **重试与死信**：失败进 `events/pending/`，5s/30s/2m/10m/30m 退避，最多 5 次，仍失败进 `events/dead/`；进程重启接管未投完的记录，主流程不等待。
- **持久去重**：触发 id 与状态写 `triggers/state.json`（原子写），重启后同一 id 不再执行；`done/`、`failed/` 只归档。
- **串行队列与 HTTP 端点**：并发 1、排队上限 32，超限 `trigger.rejected`；可选 `POST /trigger`（Bearer、只绑 127.0.0.1、缺 token 不启动），202/401/400，队列满 429。
- **测试**：新增 `test/events-push-loop.mjs`（16 项）与 `test/events-loop-integration.mjs`（两轮闭环 3 项）。
- **未解决**：消费者侧无持久队列、无 mTLS；死信需人工处理；平台如何把事件变成外部 AI 动作仍未内置。

## 6.5.0 更新（相对 6.4.4）

- **TS 箭头函数与链式注册点进图**：导出箭头、对象属性箭头、默认导出箭头都建函数节点，调用边按词法作用域与宿主对象归属；`express.Router().get(...)` / `new Router().post(...)` / `app.route().get(...)` / `require('express')()` 登记为路由注册，集合与 Promise 链判负；注册事实落节点 props，供候选入口读取。
- **候选入口扩宽**：入口除名称启发式外，还认路由、命令、装饰器、导出 API 等注册信号；测试/示例入口先剔除，每模块限名额后不够再放宽；候选仍全部「待确认」。
- **burst 合并标题归因**：不再沿用组内第一条标题，同实体与不同实体分别陈述；`count` 记真实数量，`locations` 只留代表项。
- **路径穿越跨模块污点与净化点**：沿 import 图 1–2 跳有界摘要，跨模块 1 跳 high、2 跳 medium、未证 low 并注「跨模块未证」；`vendor/` 等目录不进索引。**`os.fsdecode` 不再算净化点**：它只做字节→str，不剥离 `..`，单用后接 `open` 仍按未净化处理。
- **target_arch 闭环与 `ask`**：`coderef_canvas_annotate` 的 propose / ask / apply 三动作串起确认门；apply 只收绑定草案指纹的 `confirmation_id`。
- **画布清单多工作区 + watcher**：新增 `GET /plugin/coderef/canvases` 与 SSE 事件；监听器按项目根复用，切换工作区不泄漏句柄；SSE 不可用时退回 30 秒轮询。
- **回合头「画布」徽标**：有画布结果的回合头直接给入口，失败标红并写明原因。
- **7 天长跑与 CI Node 24**：`longrun-7d.mjs` 用注入时钟覆盖常驻触发、outbox 节流、规则生命周期与梦境草稿链；Linux CI 固定 Node `24.22.3` 并按 `engines` 复核。
- **已知边界**：TS 自定义工厂可能漏登；只有匿名回调包裹的局部箭头不入图；跨模块污点只覆盖模块级函数；JS/TS 路径污点仍是行级分析；合并后的 `locations` 只留代表项。

## 真实管线验证（不烧模型额度）

`test/pipeline.mjs` 用官方 `mountAgentLoopTestHarness` 装起**真实**的 `ToolExecutionPipeline`，直接 `app.tools.execute()`：禁止路径被拒、普通路径放行、第三次拒绝升级、shell 重定向被拦。全程零模型请求。

`test/kernel-bridge.mjs` 真 spawn Python，跑一次真实审计并断言报告返回。这两个测试合起来覆盖了"模型会踩到的路径"，不依赖模型配不配合、也不受配额影响。

> 这套 testkit 只存在于 0.2 时代的 dsh **检出**（`DSH_ROOT/packages/core/tools/node_modules`）。0.3 的 npm 发行里没有 `dsh-agent-loop-testkit`，所以在该布局下 `pipeline.mjs` 与 `metrics.mjs` 的真 Host 段会显式 SKIP 并说明缺口，不记 PASS——0.3 的等效验证见下节。

## 在 dsh 0.3 上的实测

宿主接缝的实测版本是 `0.3.0-rc.2` / `0.3.0-rc.3`（实测时的 npm latest；截至 2026-12-25 latest 为 rc.4、next 为 rc.5，尚无 0.3.0 正式版；rc.4 / rc.5 未逐版复跑，按区间语义放行）；该记录出自 6.3.0，6.4.0–6.4.4 未改宿主接缝与 `engines.dsh` 区间，沿用同一支持范围。下表保留 `0.3.0-rc.1` 的首次详细接缝记录，作为同一条接缝的基线；rc.2 / rc.3 复跑同一套判定。

环境：`@deepseek-ai/dsh@0.3.0-rc.1`（npm 发行，非检出）+ Node 24.22.3；两个插件以 `file:` 装进 profile；判定层用当时的 CodeRef 5.21 内核（`core.mcp_server` stdio 入口，默认 `lite` 工具面；当前随插件发布的是 6.6.25 快照，入口不变）。宿主本身没有可用的离线模型，所以用一个进程内**替身 adapter**（按剧本产 chunk、不发网络请求）把真实回合跑起来——验证的是宿主接缝，不是模型质量。

| 接缝 | 怎么验的 | 结果 |
|---|---|---|
| 插件加载 | `--dump-config` 里出现 `coderef-dsh` 与 `@local/dsh-coderef-ui` 两行；`dsh plugin add` 装两包无报错 | 通过（`coderef-dsh` 不声明 `dsh.bundle`，按上面的 `insert` 手工挂；UI 作为 bundle 自动挂上） |
| 工具注册 | 真实回合里模型侧收到 **86** 条工具声明，含全部 `coderef_*` 与 `apply_patch` | 通过 |
| 工具执行 | 替身调 `coderef_metrics_report(action=indicators)`，回包里出现「四个本名指标」正文 | 通过 |
| pre-step 注入 | 模型请求里能看到 `[引用规则]` / `[下一步]` / `[路由]` / `[能力]` / `[治理]` / `[coderef-dsh · 项目意图]` / `[摸底]` 等注入行 | 通过 |
| CHANGE-02 | 替身整文件重写带 12 处校验的文件：调用被拒（`校验信号 12 → 0，下降超过一半`），理由进模型上下文，并落 `.coderef/audit_log/dsh-guard.jsonl`（`rule_id: CHANGE-02`） | 通过 |
| 常驻（跨回合） | `acp` profile 同一进程跑三轮：第二轮回合结束后台调 `coderef_change_guard`，第三轮注入 `[常驻] 深检通过：未发现变更退化（31s 前，回合结束后自动执行）` 与 `[常驻] 记忆复核：跳过（没有可复核的笔记）` | 通过 |
| 会话启动 | `headless` 单轮任务退出码 0；`acp` 三轮均 `stopReason: end_turn`；`web` 监听并给出带 token 的入口 URL | 通过 |
| 侧栏 client | web 启动图里出现 `/plugins/@local/dsh-coderef-ui/client.js&rev=…`，即 Client 半被宿主当作浏览器插件发布 | 通过（发布层面） |
| 宿主版本探针 | `DSH_VERSION=0.4.0` 跑一轮：注入里出现 `[宿主] dsh 0.4.0 不在实测区间（>=0.2.2-rc.3 <0.3.0-0 \|\| >=0.3.0-rc.1 <0.4.0-0）内…`；不设该变量时读真实 manifest 判定为支持、不注入（不制造噪音） | 通过 |
| **真 GUI（Chromium）** | headful Chrome 1440×1000 打开带 token 的入口，选替身模型发一轮：DOM 里 `.coderef-card` 在、`borderTop 1px`、`data-state=unknown`；右侧边栏挂载 `.coderef-assistant`，四态行渲染；无 pageerror / slot crash | 通过（证据 `.gui-evidence/gui-turn.png`） |

同一套接缝还有可复跑的手工入口，不需要模型：

```sh
# 需要一份 dsh 0.3 发行（不是检出）：指向含 node_modules 的根目录
DSH_030_ROOT=/path/to/dsh-030 node scripts/verify-dsh-030.mjs
# 没有该目录时输出 skipped 并以 0 退出——那是 SKIP，不是 PASS；由 test/verify-script-honesty.mjs 守着
```

它用发行包里的 `ToolsService` + `NativeToolRegistry` 装出真 registry，断言工具被收下且
`getAll()` 枚举得到、只读工具能 `execute()`、CHANGE-02 拒绝削弱校验链的重写。

### 真 GUI 实测暴露并修掉的三处问题

1. **工具卡整块不显示**，console 只有 `slot entry crashed`（React #525）。根因：卡片层手搓
   `$$typeof: react.element` 描述符，0.3 宿主的 React 19 只认 `react.transitional.element`，
   元素被当成普通对象。改为入口把宿主的 `createElement` 递进来（`setElementFactory`），
   Node 侧测试环境仍走描述符（`test/element-factory.mjs`）。
2. **卡片没有样式**：`ASSISTANT_CSS` 只有 `.coderef-assistant*`，`.coderef-card*` 一条都没有，
   真浏览器里是裸文本。补上，并按 `data-state` 用左边框区分 failed / unknown / pending / ok。
3. **404 刷屏**：`/plugin/test-env/marks` 在 0.3 默认不存在，却被反复重试，一次实测刷出
   9300+ 条 console 错误。改为 404 标记 `missing` 并记住，后续调用直接返回、不再发请求。

**没验到的**：

- 真**模型**驱动的多轮 GUI 交互（沙箱里没有宿主可用的模型凭据）：渲染链路用替身模型跑通了，
  但结论摘要的语义质量不在这次验证范围内。
- `0.3.0` 正式版：npm 尚未发布（截至 2026-12-25，latest 为 `0.3.0-rc.4`、next 为 `0.3.0-rc.5`）。区间允许它进入是 0.3 线的语义，不是单独验过正式版。
- `0.4` 线：未实测，被 `<0.4.0-0` 挡住。
- `npm run bundle` 已改为本地 esbuild（`build/client-bundle.mjs`），不再引用仓库外的
  `packages/client/tsdown.client.ts`；`test/client-bundle.mjs` 锁住产物形状与卡片样式。
  「404 闸」已补真 GUI 复验（证据 `.gui-evidence/gui-404-gate.png`）：0.3.0-rc.1 web profile 下
  静置 12 秒 + 跑完一轮，`/plugin/test-env/marks` 请求 **0 次**、404 **0 次**、console error **0 条**
  （修前同一场景一次刷出 9300+ 条）。客户端的 404 是**路由形状**问题，不是没发布：0.3 的宿主用 combo 形式加载
  `/plugins/??<pkg>/client.js,<pkg>/client.js,…`，该请求返回 200；单包路径
  `/plugins/@local/dsh-coderef-ui/client.js` 本身就会 404。全新 profile 只跑
  `dsh plugin add` 时，`plugin add` 只会把包写进 `dsh.profile.bundles`，**不会补
  `@deepseek-ai/dsh-web-app`**——缺这一层的 profile 里 `dsh web` 会静默挂起（无输出、
  不监听端口）。补上 web-app bundle 后启动正常，卡片与侧栏入口都在（证据
  `.gui-evidence/gui-clean-profile.png`：`.coderef-card` 高 112px、`borderTop 1px`、
  `data-state=unknown`、标题「这次的度量结果」；右侧「开始」页出现「项目审计官」入口卡片；
  console error 0、pageerror 0、`test-env/marks` 请求 0）。助手面板的挂载与四态行见下一节
  （原先在自动化里点到的是相邻「工作区文件」入口，已单独定位并修掉 OOM 后取得证据）。

### 已修复：打开「项目助理」面板会把 Chromium 撑爆

精确定位到入口后（`div._entryCell`，356×66，文本「项目助理」）点下去，**浏览器进程当场被杀**，
headful / headless、4 个全新 profile、4 次尝试全部复现，堆上限 `--max-old-space-size=384` 也拦不住。
`dmesg` 给出直接证据：

```
Memory cgroup out of memory: Killed process … (chrome) total-vm:1518726008kB, anon-rss:7607644kB
```

即渲染进程涨到 7.6 GB 被容器 OOM 杀。对照实验：同样位置点「工作区文件」打开「文件」面板，
进程不退出——触发点在**我们这一侧的助手面板**。

根因是**渲染期副作用**，不是内存不够：

```
AssistantBody 渲染 → props.observe() → 读一次 /plugin/test-env/marks
→ publishTestEnv 写 store → 同步通知所有 listener → useSyncExternalStore 重渲染
→ 又调 props.observe() → 又读表 → 又写 store → …（微任务里自转）
```

每圈都新建快照对象、`JSON.stringify` 落 localStorage、重建整棵元素树，堆一路涨到被 cgroup 杀掉。
jsdom + react-dom 真挂载（`coderef-ui/test/assistant-mount.mjs`）复现：修复前 observe 被调 21 次
（用例在 20 次熔断）、`getSnapshot` 返回 21 种不同引用；修复后 observe 1 次、快照引用 ≤2
（首帧 `EMPTY` + 一次真实写入）。

修复四处：
- `src/client/sidebar.js`：`observe` 移出渲染期，改在 `useEffect` 里执行，并用 `useRef` 按 sessionId 记忆——只启动一次；
- `src/client/index.js`：`startObserving` 按会话幂等（重复挂载不再读表/写库）；`hooks.assistant` 每个会话只建一份，`getSnapshot`/`subscribe` 身份稳定；
- `src/client/store.js`：`publishTestEnv` / `publishStates` 内容与上次相同则空操作（不换快照引用、不写盘、不通知）；
- `src/harness-api.js`：补二次导出 `useEffect` / `useRef`（业务源码仍不出现 `react` 字面量）。

回归测试（`node test/assistant-mount.mjs`，5 项，已并入 UI 全量）：挂载渲染 ≤4 次且 observe ≤1 次、
无写入时 `getSnapshot` 引用稳定、重渲染不新增订阅（活跃订阅恒为 1）、相同配对表/相同四态重复写入不产生新快照也不通知。

真 GUI 复验（dsh 0.3.0-rc.1、全新 Chrome profile、900×700、未加内存限制参数）：点开面板后
`.coderef-assistant` 在 DOM，四态行「常驻审计 / 人话报告 / 屎山治理 / 创新传播」全部渲染，
`JSHeapUsedSize` 29MB → 8 秒后 29MB → 再发一轮消息后 30MB（不再增长），`test-env/marks` 只请求 1 次，
console 仅剩该路由的 404（0.3 默认不带 ui-test-env 的 node 半，已知项），pageerror 0。
证据 `.gui-evidence/gui-assistant-pane.png`。

装好内核后的四态真值复验：venv（`coderef-ai/requirements.txt`）+ `CODEREF_PYTHON` / `CODEREF_HOME`，
profile 去掉 `kernel: false`，替身模型首轮调 `coderef_audit`（strategy=full）跑真审计。面板四行拿到的是
真实状态词——常驻审计「注意」、人话报告「注意：看了 2 个文件，40 个地方能改进」、屎山治理「不适用」、
创新传播「正常」，不再是「这次注入里没有这一态」；审计产物落在 `.coderef/`（audit_findings、report、
governance.db、scorecard.json）。证据 `.gui-evidence/gui-assistant-states.png`。


