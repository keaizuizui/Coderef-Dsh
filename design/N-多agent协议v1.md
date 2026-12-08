# N：多 agent 协议 v1（只写先决条件）

> 2026-11-27，阶段六 N 批文档。**只定义"启动子 agent 之前必须满足什么"**，
> 不设计编排逻辑、不发明新埋点、不写代码、不宣布任何角色已启用。
>
> 所有命令均在 `coderef-dsh/` 根目录执行（`cd D:/CodeRef-Dsh/mods/coderef-dsh`），
> 格式统一为 `node test/xxx.mjs`，已逐个对 `test/` 目录实存文件核对并实跑通过。
> "期望输出摘要"只写判定口径，**不写死通过数**；实时数字以 `node test/run-all.mjs` 为准。

---

## 0. 一句话结论

**未满足，不启动。** 判定分布：**已就绪 3 / 待 0 / 未满足 5**（见 §1.5）。F §5 七条先决里，注册/内容断言/白名单闸门与角色身份映射（M1 完成，2026-11-27）可复跑验证，
但确认门 10 轮真实会话、批准凭据、角色 trace 里的 role id 等仍未满足。本文是**门槛清单**，不是启用许可。

---

## 1. 启动子 agent 前的全绿判定命令清单

### 1.0 地基条件：docs-claims 全绿

| 命令 | 期望输出摘要 | 状态 |
|---|---|---|
| `node test/docs-claims.mjs` | 每条 claim 的 `evidence.file` 存在，且 `contains` / `mustContain` 命中、`mustNotContain` 不出现；逐条打印 `ok <claim>` 并以 `N checks passed` 收尾。任一不符则列出"不可信的声明（正文说'已'，证据说'未'）"并以非 0 退出。 | **已就绪（可复跑）** |

这是地基：文档里任何"已实现 / 已就绪 / 已修"若无证据、或证据说"未"，后续判定全部不成立。
本清单不绕过它；`docs-claims.json` 不由本协议修改。

### 1.1 工具面与注册（对应 F §5 第 ① 条）

| 命令 | 期望输出摘要 | 状态 |
|---|---|---|
| `node test/pipeline.mjs` | 真 host 上"每个已声明内核工具都注册成功"、"stage 工具的 schema 被真 host 接受"；注册失败的工具会被显式告知模型。 | 已就绪（命令层） |
| `node test/factory.mjs` | 逐声明生成定义、重名声明被拒绝、无 `assert` 的声明被拒绝、未通过断言的答案不交给模型。 | 已就绪（命令层） |
| `node test/declarations-p0.mjs`、`node test/declarations-p1.mjs`、`node test/declarations-gov.mjs`、`node test/declarations-arch.mjs` | 每个工具断言**返回体具体字段**（核验结论、命中率、工作项状态、零边拒绝等），不是"调用成功"。 | 已就绪（命令层） |
| `node test/run-all.mjs` | 全部 PASS、FAIL 0 / TIMEOUT 0；通过数实时读取，不写死。 | 已就绪（可复跑） |

**注意（关键区分）**：以上命令只证明"**已声明的工具都注册成功且逐个有内容断言**"。
F §5 ① 的语义要求是"子 agent 所需工具 100% 注册且逐个有内容断言，且覆盖够支撑分工"。
当前口径为 59 总数 / 39 计划内 / 35 已接 / 4 差（实时数以 `run-all.mjs` 为准），"分工退化为分头调同一个工具"的
结构性问题没有消失。**命令可复跑 ≠ "够分工"已满足**：后者判不了，按 F §5 判未满足。

### 1.2 角色身份映射（已就绪（M1 完成，2026-11-27））

| 命令 | 期望输出摘要 | 状态 |
|---|---|---|
| `node test/roles.mjs` | `decide()` 抛错→拒绝且理由含角色名与规则名；审计者写源码/配置/梦→拒绝、写报告目录→放行；路径绕过 `..`/符号链接→拒绝；缺独立 session、缺交付物、缺退出条件→逐项列出并拒绝；未知角色→跳过 guard + warn；`options.roleGuards !== true 时一个都不注册`。 | **已就绪（M1 完成，2026-11-27）** |

**状态说明**：M1 的"身份映射"按里程碑判**已就绪（M1 完成，2026-11-27）**，依据是 `roles` 显式配置映射与覆盖伪造 `agent.role` 的断言。
但该测试验证的是"角色 guard 被显式开启后的行为"，**不是**"`exec` 里能自动读出 `agent.role`"。
源码事实：`src/roles/index.js:13` 明写 `exec.agent.role is not wired up yet`；`src/index.js` 锚点 `options.roleGuards === true`（P 批并行改码中，2026-11-28 复核在 422 行，行号以锚点为准）角色 guard 默认不注册。
`assertSubagentPrerequisites` 只检查独立 session / 交付物 / 退出条件三条声明，
其源码自述"**This is NOT role identity (N5) and NOT scope enforcement**"。
**trace 里带角色 id（F §5 ⑦）不在 M1 范围**：P 批正在补 role 字段，完成后复测，见 §1.4 ⑦——不得据此把 §1.4 ⑦ 预写成已就绪。

> 术语澄清：此处的 **M1 指 M 批里程碑的身份映射能力**，**不是** F §3 的 M1
> （`ctx.tools.guard()` 五道路径守卫——那套已实现，但只判路径，不判调用者角色）。

### 1.3 确认门长会话轮次（未满足——尚无 10 轮真实会话记录）

| 命令 | 期望输出摘要 | 状态 |
|---|---|---|
| `node test/skill.mjs` | 确认门 `confirmed` / `skipped` / `pending` / `unavailable` / `adjusted` 各终态互斥；`requireConfirmed` 在未确认、跳过、pending、降级时均拒绝且理由写明依据与出路；`timeout=-1` 走阻塞通道；阶段不可跳级、会话间隔离。 | 命令可复跑 |
| `node test/telemetry.mjs` | 确认与阶段的 attempt 落盘、共享同一 session 文件；**落盘失败不改变内存判定**（fail-open 不污染门本身）。 | 命令可复跑 |

**状态说明**：上面只覆盖**单轮内的状态转移**。F §5 ④ 要求"内容断言与空值闸门在 **10 轮长会话**中不退化为噪音"。
**没有命令能证明这一条，也没有 10 轮真实会话记录**。故判 **未满足——尚无 10 轮真实会话记录**，
不得用单测全绿替代长会话验收。

### 1.4 其余先决条件的判定（相关命令只覆盖部分行为，整条仍判未满足）

| F §5 条 | 可跑的相关命令 | 判定 |
|---|---|---|
| ③ 静默失败不放大 | `node test/resident-allowlist.mjs`、`node test/resident-gates.mjs` | 闸门本身存在可复跑；**"子 agent 不得绕过空值闸门"无任何命令验证** → 未满足 |
| ⑤ 批准权不分散（N3） | `node test/skill.mjs`（确认门终态） | `confirm()` 凭据绑定未落地；无"调用者凭据"命令 → 未满足 |
| ⑥ 写权默认只读 + 草案 | `node test/roles.mjs`（审计者写拒绝） | 仅显式开启时有效；无逐 agent scope 授予命令 → 未满足 |
| ⑦ 可归因（trace 带角色 id） | `node test/telemetry.mjs`（attempt 落盘）；P1 的 `node test/denial-role.mjs`（`dsh-guard.jsonl` 的映射 role 四条断言） | P1 已在 guard 拒绝日志写入映射得到的 `role`（非自述），但 `src/observation/trace.js` 仍无 role，P2 复测/全量验收 pending → **未满足**；**P 批处理中，完成后复测**，不写"已解决" |

### 1.5 判定分布

| 状态 | 条目数 | 条目 |
|---|---|---|
| 已就绪 | **3** | ① 地基 docs-claims 全绿（§1.0，`node test/docs-claims.mjs`）；② 工具面与注册的命令层验证（§1.1，`node test/pipeline.mjs` / `node test/factory.mjs` / `node test/declarations-p0.mjs` / `node test/declarations-p1.mjs` / `node test/declarations-gov.mjs` / `node test/declarations-arch.mjs` / `node test/run-all.mjs`）；③ 角色身份映射（§1.2，`node test/roles.mjs`，M1 完成 2026-11-27） |
| 待 | **0** | 无 |
| 未满足 | **5** | "够分工"语义（§1.1）、静默失败不放大（§1.4 ③）、10 轮长会话（§1.3）、批准权不分散（§1.4 ⑤）、写权/可归因（§1.4 ⑥⑦；角色 trace 的 role id 由 P 批补，完成后复测） |

**结论：已就绪 3 / 待 0 / 未满足 5。F §5 七条未全绿，不启动任何子 agent 组织。**

---

## 2. 硬规则（违反即视为协议失效）

1. **并行必须隔离**：多 agent 并行要么各自**独立 worktree**，要么有**严格的文件所有权声明**（逐文件列出 owner）。
   **禁止两个 agent 写同一文件**——包括"一个写正文、一个补注释"这类看似无害的重叠。
2. **启始声明必填**：每个子 agent 启动时必须声明独立 `session.id`、非空交付物路径、非空退出条件；
   三者缺一即拒绝，且 session id 不得与主 AI 共用（`node test/roles.mjs` 的 `assertSubagentPrerequisites` 三条）。
3. **没有可判身份就没有写权**：在 `exec.agent.role` 可判且 `roleGuards === true` 之前，子 agent 一律按主 AI 处理，
   不授予独立写权；角色 guard 必须 fail-closed，不能沿用 fail-open 包装。
4. **判不准的不进 guard**：沿用 F §6——"捋清了""阶段归属"等无客观谓词的东西只进 inject / 人拍板；
   真身按 F §6 #2 的唯一权威表述：内核 `arch_audit.identity` 已确定性产出结构化 verdict + 证据，
   但裸 `fan_in` 只是信号不是判据、最终归属由人拍板。两者在多 agent 场景下都不得写成断言。

### 来源案例（这两条不是假设，是真实事故）

- **lineage 修复曾被并行 agent 覆盖丢失，而文档照常写"已修"**。
  记录见 `6X-开发计划v2.md:215` 与 `coderef-dsh/README.md:3`。
  这是硬规则 1 的直接来源：没有独立 worktree / 文件所有权，代码会被并行 writer 静默回滚，
  而文档仍停在"已完成"的旧结论上。
- **K 文档新旧结论并存**。`design/K-协作最小闭环时序.md:59` 明写
  "本表编制时的'需新机制'结论已过时"，但旧结论仍留在正文表格里。
  这是硬规则 1 在**文档侧**的同类事故：并行 agent 各改一段，新旧结论同时留在同一文件，
  读者无法判断哪条为准。因此文件所有权声明必须覆盖文档，不只覆盖源码。

**证据纪律配套**：每次并行改动后跑 `node test/docs-claims.mjs`，
让"正文说已修、证据说未修"当场失败，而不是等下一次外部评审发现。

---

## 3. 不是终局声明

**双角色闭环（人/主 AI/审计者）≠ 多 agent 组织。**

- 前者是 F §1 的角色定义与"审计者只读"结论，可由现有路径级机制部分兑现；
- 后者要求 **F §5 七条先决全部全绿**，当前不满足（见 1.5）。

不得把"确认门单测全绿""角色 guard 单测全绿""docs-claims 全绿"读成"多 agent 组织已就绪"。
本文的清单只是**启动前的闸门**，不是启动许可，也不构成对编排方式、分派策略、调度逻辑的任何设计。

---

## 4. 明确不写的东西（本轮边界）

- 不发明新埋点、不新增 trace 字段、不设计编排/分派/调度逻辑、不写代码。
- 不定义子 agent 的权限授予流程或多 agent 之间的消息协议。
- 不在本文宣布任何工具"已实现/已就绪"；凡无处附证据命令或 docs-claims 条目的，一律写"待 M 批 / 未满足"。
- 不修改 `docs-claims.json`、不修改 F/G/H/K 等已有设计文档、不修改 `coderef-dsh/` 下任何文件。
