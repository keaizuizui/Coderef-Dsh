# AK：任务领取协议 v0（只定义协议，不启动子 agent）

> 2026-11-29，阶段十二 AK 批。**本设计不启动子 agent**，只回答"任务从哪来"这一个最后一公里问题：
> 人给意图之后，谁把它拆成任务卡、agent 怎么领、审计者复核什么、人批什么。
> 本文不改任何代码、不改任何已有 md、不改 `docs-claims.json`、不碰内核；只读它们。
>
> 前提判断沿用用户结论：36 个工具的迁移已覆盖完整链路，**搬运工具不是瓶颈**，本协议不再搬工具。
> 本协议也不宣布"多 agent 组织已就绪"——N 文档的门槛判定仍是 `已就绪 3 / 待 0 / 未满足 5`
> （锚点 `mods/design/N-多agent协议v1.md:80-88`，那是 N 文档的判定，不是本协议的启用许可）。

---

## 1. 一句话定位（这协议解决什么/不解决什么）

**定位**：把"任务卡"还原成现有代码里已经存在的四元组 `session + intent_id + tier + work_item_id`，
规定它的**唯一权威来源是人**、agent 只能按 `stage.position().stageId` 知道自己当前在哪一阶段，
并明确确认门与写权 scope 的批/不批边界。

- **解决**：任务卡从哪来、谁有权拆、agent 靠什么字段领活、审计者复核哪类证据、人必须批哪些动作。
- **不解决**：不提供"把一句自然语言自动拆成多张任务卡"的工具；不提供任务队列 / claim / ack；
  不修复 G 文档 D1–D10 任何一条血缘断裂；不补任何落盘桥；不让审计者批准；不让子 agent 进入系统。
- **明确写**：**本设计不启动子 agent**。全文只定义协议语义，不定义编排、分派、调度逻辑。
- **诚实标注**：文中凡写"现有机制可跑"均附代码锚点；凡没有代码对应的，一律写"**需新机制**"，
  不把"协议说清楚了"伪装成"功能已实现"。

---

## 2. 五个问题的答案（逐条）

### 问题 1：任务卡从哪来？人给意图后，谁拆成任务卡？复用 `intent_bind` 的什么语义？

**答案：任务卡不是一个新产物，它就是 `intent_bind` 已经落盘的那个四元组。拆卡权在人，不在 agent。**

复用的 `intent_bind` 语义共五条，逐条都有代码锚点：

| 复用的语义 | 代码锚点 | 本协议怎么用 |
|---|---|---|
| **任务卡身份 = `session / intent_id / tier / work_item_id` 四元组** | `src/intent/binding.js:143-149` 落盘对象只有这五个键（含 `bound_at`）；`src/tools/declarations/intent-bind.js:109-118` required 为 `session/intent_id/tier` | 任务卡 = 一次绑定的结果。**不发明 `task_card_id`** |
| **绑定是人的意图决策声明，AI 不得替代人发起、不得推断任务范围** | `intent-bind.js:104-107` description 明写"只有人确认要开始某个任务时，才由人通过宿主调用本工具" | "拆卡"的权威动作由人做；agent 只能提示人去绑，不能自己绑 |
| **tier 显式给出，不默认 L0；无绑定返回 `null`** | `intent-bind.js:15-16,38-40`；`binding.js:5-6,80-103` | "没领活"就是没领，不伪造默认范围 |
| **幂等 + 冲突不覆盖** | `binding.js:106-110,124-140` 同 intent 重复绑定幂等、不同 intent 返回冲突且需人 `clear` | 同一会话不会被两张卡串掉；改卡必须先由人清除旧绑定 |
| **内存/磁盘双读，以磁盘为准** | `binding.js:10-12,80-103` | 任务卡以落盘 `.coderef/dsh/intent/<session>.json` 为追溯依据，不以 agent 自述为准 |

**结论**：人给意图后，任务卡来自人已预置的意图资产 `intent/<intent_id>.json`（K 文档示例 `intent/L1-0007.json`，
锚点 `mods/design/K-协作最小闭环时序.md:39-40`），由人调用已注册的 `coderef_intent_bind`
（`src/tools/registry.js:40,84` 已接线）把它绑到会话。若意图资产尚不存在，把自然语言写成合法 intent 资产
是**需新机制**（当前代码没有从文本生成意图卡的工具）——本协议只标缺口，不假装它已存在。

---

### 问题 2：谁拆？是人不拆、agent 拆、还是预定义模板？给出判定标准，不许含糊

**判定标准只有一条：这次"拆"是否改写任务范围（`intent_id` / `tier` / `work_item_id`）？**
按此谓词三分，互斥，不存在第四种模式：

| 情形 | 判定 | 谁做 | 依据 / 机制（代码锚点） |
|---|---|---|---|
| 拆的结果**改变任务范围**（决定这个会话做哪个任务、什么层级、哪个工作项） | 是"定范围" | **人**，且只能人 | `intent-bind.js:104-107` 明禁 AI 发起/推断；`binding.js:113-154` 只有 `bind()` 能写范围，改卡需人 `clear`（`binding.js:156-167`） |
| 拆的结果只是**提建议**（改措辞、补验收标准、加约束） | 不是"定范围" | **agent**，但只能写草案 `intent/.proposals/**` | `src/roles/write-scope.js:30,122` 草案通道对所有角色开放；草案不生效，生效仍需人移入 `intent/`（K 文档步 6，`:60`） |
| 拆的结果只是**按固定生命周期走下一步** | 不是"拆任务" | **预定义模板** = `GOVERNANCE_STAGES` 五阶段 | `src/tools/stage.js:12-18` 固定五阶段（捋管线→定标→照管线治理→验通推进→周期体检），无新字段、无动态生成 |
| agent 运行时把意图拆成多张卡并自动分派 | 不存在此模式 | **禁止** | 无任何代码对应。若要做即"需新机制"，且直接违反 `intent-bind.js:104-107` 的人决策语义 |

**一句话**：**改范围 = 人；改草案 = agent（仅草案通道）；走流程 = 固定五阶段模板。**
agent 永远不是"拆任务卡"的主体，它是"领已存在的卡 + 在卡内写码 + 对草案提修订"的主体。

---

### 问题 3：agent 怎么领？从哪个队列/状态领？复用 `stage` 阶段门的哪个字段？不发明新字段

**答案：没有队列。agent 领活 = 人的绑定确定"哪张卡"，`stage.position()` 确定"卡内哪一阶段"。**

- **卡的身份**复用 `intent_bind` 的 `intent_id` / `tier` / `work_item_id`（`binding.js:143-149`）。
  `work_item_id` 就是现成的工作项/卡号，**不发明 `task_card_id`**。
- **领活状态**复用 `stage` 阶段门的 **`StagePosition.stageId`**（`src/skill/stages.js:37-42,128-139`）：
  agent 调 `coderef_stage action=status`（`src/tools/stage.js:37-41,63-65`）拿到 `stageMachine.summary(session)`，
  其内 `position(session).stageId` 就是当前阶段。
- **同字段族复用的三个状态位**（全部现成，不新增）：
  - `StagePosition.awaitingConfirmation`（`stages.js:137`）= 卡在我这、等人确认；
  - `StagePosition.confirmed`（`stages.js:132-137`）= 可推进；
  - `Stage.requiresConfirmation`（`stages.js:33,78`）= 该阶段是否必须人确认。
- **推进**复用 `canEnter` / `enter`（`stages.js:151-164,173-196`）：不可跳级、未确认不得进下一阶段。

**诚实边界（不许含糊）**：
- 当前代码**没有**"多卡队列 / claim / ack / 待领池"。要让一个会话同时领多张卡、或跨会话抢卡，
  是**需新机制**（无代码锚点），本协议不设计它，也不为它发明 `queue_id` / `claim_id` / `status` 新字段。
- 因此"从哪个队列领"的准确回答是：**从人绑定的那一张卡领，状态从 `stage.position().stageId` 读；
  没有队列，多卡队列属需新机制。**

**G 文档拒绝过的字段一律不复活**：`artifact_id`、`gap_ref`、`trace_id`、`adoption_count`
（锚点 `mods/design/G-交付物契约与追溯模型.md:166-175`），以及 `probe_run_id`、`cycle_snapshot_id`、
`dream_run_id`、`denial_id`、`issue_id`。本协议新增字段数为 **0**。

---

### 问题 4：审计者复核什么？复核产物还是过程？复用现有 `verify_findings` / 审计报告口 / `roleGuards`

**答案：复核"已落盘或可确定性重跑的产物/证据"，不复核进行中的过程，更不判断"充分性"。**

| 复核对象 | 复用机制（代码锚点） | 约束 |
|---|---|---|
| 论断是否成立：**自己重跑** `verify_findings`，不采信主 AI 转述的 verdict | `src/tools/declarations/verify-findings.js:92-103,218-286`（verdict 仅 `confirmed` 算证据，`unknown` 不算）；K 文档 `:90` 明确"审计者核心职责" | 结论只在调用返回体、不落盘（G-D6），报告引用须带调用时间 |
| 拒绝记录 | `dsh-guard.jsonl`（`.coderef/audit_log/`），读口见 `src/observation/denial-log.js`；K 文档 `:22,58` | 只读；核对拒绝是否有对应草案补救 |
| 草案 | `intent/.proposals/**`（`write-scope.js:30,122` 全员可读可提） | 只读；草案不生效 |
| 阶段状态 / 确认过程**留下的痕** | `stateOf`（`src/skill/confirmation.js:469-471`）、`.coderef/dsh/stage/<session>.jsonl` 的 attempt 镜像（`confirmation.js:618-698`、`stages.js:265-316`） | **只读痕，不是判过程**：镜像只记"发生了确认动作"，不记"谁批的"（N3 残留，K 文档 `:28,62`） |
| 报告写口 | `createAuditorGuard` 默认报告目录 `.coderef/audit-reports/**`（`src/roles/auditor.js:134,163`；`src/index.js:461` 注册） | 唯一写口；写源码/配置/意图/梦/治理状态被拒并点名资源类别（`auditor.js:116-125,161-171`） |
| 不得批准 | `isApproval`（`auditor.js:102-107`）拒绝 `confirm/approve/advance`，理由："审计者不可批准" | 批准权唯一属人（F §0 / §2 A6） |
| 角色守卫启用条件 | `roleGuards === true` 才注册（`src/index.js:102,460-470`）；`createRoleGuard` fail-closed（`src/roles/index.js:34-77`）；角色只来自 `options.roles` 映射，不采信自述（`index.js:164-170`） | **缺口**：`exec.agent.role='auditor'` 注入未接线（K 文档 `:64,80-82`），角色判不出时守卫按设计跳过 → 此处是**需新机制（仅角色注入）**，不能假装审计者已在环 |
| LLM 产物 | `coderef_audit_advisor` 的 `functional_review`（`src/tools/declarations/audit-advisor.js:120-121`） | 摘要只说"有建议"，绝不复述为事实；确定性字段才当证据 |

**零数据纪律**：无可核验证据时，审计结论一律降级为"数据不足，不可评"（F §6-11，K 文档 `:64`），
不写"通过"。审计者**不复核"人批得对不对"**——那是人的决定，不是审计者的判定。

---

### 问题 5：人批什么？复用确认门 + 写权 scope，明确哪些必须人批、哪些可自动

**复用 `confirmation.js` 的确认门 + `write-scope.js` 的写权 scope，边界如下（每一条都有锚点）：**

**必须人批（机器只能强制"必须交付、必须问、必须等"，不能替人判充分性）：**

| 必须人批的动作 | 机制与锚点 |
|---|---|
| 任务范围绑定（intent_id / tier / work_item_id） | `intent-bind.js:104-107` 显式禁止 AI 发起绑定 |
| 阶段推进的确认 | `src/skill/confirmation.js:489-522`：`confirm()` 必须有 `answeredBy`（来自 `askTimed`，`confirmation.js:155-163,387-395`）+ 经 `options.roles` 映射的调用者（`confirmation.js:136-145,496-515`）；缺一即 fail-closed 不写 `confirmed:true` |
| 意图资产生效（草案 `.proposals/` → `intent/` 的移入） | 草案通道不生效、生效需人（`write-scope.js:30`；K 文档 `:60`） |
| 采纳 / 归档拍板 | 判定本身留给人（K 文档 `:67`；F §6 无客观谓词） |
| 写权 scope 的授予（`writeScopes`）与角色映射（`options.roles`） | `src/index.js:106-108,164-170,462-469`；默认 `EMPTY_SCOPE` 全只读（`write-scope.js:27`） |

**可自动（在授予范围内，无需每次人批）：**

| 可自动的动作 | 机制与锚点 |
|---|---|
| scope 内源码写入 | `createWriteScopeGuard` 逐项 glob 放行（`write-scope.js:88-131`）；五道路径 guard 只判路径 |
| 草案写入 `intent/.proposals/**` | `DRAFT_CHANNEL` 对所有角色开放（`write-scope.js:30,122`） |
| `verify_findings` 确定性核验、指标报告 | `verify-findings.js:92-103`；`src/metrics/` 白名单只读源 |
| 阶段 `advance` 的机械推进、采纳后的 `gov_transition` / `binding.clear` | `stage.js:92-106`、`stages.js:173-196`；K 文档 `:67`（机械部分） |

**不得自动（fail-closed）：**

- `skip` / 超时 / 无提问通道**不能当确认**：`confirmation.js:344-352,408-416,549-561`；
- 审计者不能批准：`auditor.js:102-107,143-149`；
- 未确认不得进下一阶段：`stages.js:151-164`；
- `confirm()` 自述无凭据必须拒绝：`confirmation.js:489-515`。

---

## 3. 完整时序（人给意图 → … → 归档）

> 每步标三选一：**现有机制可跑 / 需新机制 / 留给人**。
> "需新机制"只写缺的那一小块，不写成整个环节都缺。角色只有 **人 / 主 AI / 审计者**；**子 agent 不出现**。

| # | 发起→响应 | 动作 | 机制标注 |
|---|---|---|---|
| 1 | 人→宿主 | 人给意图，调用 `coderef_intent_bind` 把会话绑到 `intent_id/tier/work_item_id` | **留给人**：工具面已接线（`registry.js:40,84`；`intent-bind.js:94-129`），但绑定是人的意图决策，AI 不得发起（`intent-bind.js:104-107`） |
| 2 | 意图资产→任务卡 | 任务卡 = 已存在的 `intent/<intent_id>.json` 四元组；无绑定即无卡 | **现有机制可跑**（`binding.js:143-149,80-103`）；若意图尚不存在，自然语言→合法 intent 资产 = **需新机制**（无此工具） |
| 3 | 主 AI←宿主 | 开工前读注入上下文：意图段、resident 段、梦段、`stage.summary()` | **现有机制可跑**（`src/context/index.js` pre-step；`stage.js:63-65`） |
| 4 | agent→阶段门 | agent 领活：`coderef_stage action=status` → `position().stageId` 得当前阶段 | **现有机制可跑**（`stage.js:63-65`；`stages.js:128-139`）；多卡队列 / claim / ack = **需新机制**（无代码） |
| 5 | 人→配置 | 开 `governance:true` / `roleGuards:true`，配 `options.roles` 与 `writeScopes` | **留给人**（配置）；实现现有（`index.js:102,164-170,460-470,511-513`） |
| 6 | 主 AI→guard | 在 scope 内写码（如编辑源码） | **现有机制可跑**（`write-scope.js:88-131` + 五道路径 guard） |
| 7 | 主 AI→guard→草案 | 试图改意图资产被拒，改走 `intent/.proposals/**` 提修订（草案不生效） | **现有机制可跑**（`write-scope.js:30,122`；K 文档 `:58-60`） |
| 8 | 主 AI→verify_findings | 对"修复有效"的论断做确定性核验，拿 verdict/reason/evidence | **现有机制可跑**（`verify-findings.js:92-103,218-286`；结论不落盘见 G-D6） |
| 9 | 主 AI→确认门→人 | 提交阶段交付物（简报+清单/路径），请求确认门 | **现有机制可跑**（`stage.js:72-90`；`confirmation.js:312-449`；attempt 镜像落盘 `stage/<session>.jsonl`） |
| 10 | 人→确认门 | 人读交付物与 diff，答复确认（或要求返工）；无 `answeredBy` 不写 `confirmed:true` | **留给人**：批准权唯一属人；fail-closed 在 `confirmation.js:489-522` |
| 11 | 人→审计者 | 另开独立会话 `s-audit-1`，注入 `exec.agent.role='auditor'` 指派只读复核 | **需新机制（仅角色注入）**：守卫本体已实现（`auditor.js`），注入未接线（K 文档 `:64,80-82`）；指派动作**留给人** |
| 12 | 审计者→证据 | 只读复核：重跑 `verify_findings`、读 `dsh-guard.jsonl`、草案、`stateOf`/attempt 痕；零数据 → 不可评 | **现有机制可跑**（前提步 11）；`verify-findings.js`、`auditor.js:159`、`confirmation.js:469-471` |
| 13 | 审计者→报告目录 | 写 `.coderef/audit-reports/<date>-<session>.md`：核对结果、证据缺口、不可评项 | **现有机制可跑**（`auditor.js:134,163`；`isApproval` 拒绝批准 `:102-107,143-149`） |
| 14 | 人→归档→追溯 | 人拍板采纳；机械执行 `gov_transition` + `binding.clear('s-primary')`；事后从落盘产物重建 | **留给人**（拍板：`confirmation.js:496-515` 凭据语义 / K 文档 `:67`）+ **现有机制可跑**（机械：`binding.js:156-167`）；能重建到哪环见 §5 |

**计数**：14 步 = **现有机制可跑 9 步**（2/3/4/6/7/8/9/12/13）
+ **需新机制 1 步**（11 角色注入；另有两处局部缺口：步 2 自然语言拆卡、步 4 多卡队列）
+ **留给人 4 步**（1/5/10/14 的声明、配置、批准、拍板）。
步 14 的机械部分挂在现有机制，拍板部分挂在人；步 12/13 的前提挂在步 11 的角色注入。

---

## 4. 机制映射表（每一步 → 现有代码文件:函数 或 "需新机制"）

### 4.1 必须复用的六个机制（一个不漏，全部给代码锚点）

| 必复用机制 | 代码锚点 | 本协议里的角色 |
|---|---|---|
| 意图绑定 `coderef_intent_bind` | `src/tools/declarations/intent-bind.js:94` `intentBindToolSpec`；`src/intent/binding.js:113` `createIntentBinding.bind`；注册 `src/tools/registry.js:40,84` | 步 1/2：任务卡身份与人的绑定权 |
| 阶段门五阶段机 | `src/tools/stage.js:12-18` `GOVERNANCE_STAGES`、`:27` `createStageToolDefinition`；`src/skill/stages.js:70` `createStageMachine`、`:128-139` `position` | 步 4/9/14：领活状态与推进 |
| 确认门 | `src/skill/confirmation.js:182` `createConfirmationGate`（`:489-522` `confirm`、`:531-564` `requireConfirmed`、`:155-163` `answeredBy`） | 步 9/10/14：人批与 fail-closed |
| 写权 scope | `src/roles/write-scope.js:88` `createWriteScopeGuard`（`:27` `EMPTY_SCOPE`、`:30` `DRAFT_CHANNEL`、`:122` 草案放行） | 步 5/6/7：默认只读、逐项授予、草案通道 |
| 角色映射 `options.roles` | `src/index.js:164-170` roleMap；`confirmation.js:136-145` `mappedCallerRole`；`write-scope.js:47-55` `mappedRole`；`createRoleGuard` `src/roles/index.js:34-77` | 步 5/10/11：唯一角色来源，不采信自述 |
| 审计 `createAuditorGuard` + 报告口 | `src/roles/auditor.js:134` `createAuditorGuard`（`:163` 报告目录、`:102-107` `isApproval`）；注册 `src/index.js:461`；报告口 `.coderef/audit-reports/**` | 步 11/12/13：只读复核 + 唯一写口 |

### 4.2 十四步逐步映射

| # | 映射到代码 / 需新机制 |
|---|---|
| 1 | `intent-bind.js:94` `intentBindToolSpec`（`buildBindArgs:30`）→ `binding.js:113` `bind`；动作留给人 |
| 2 | `binding.js:143-149,80-103`；缺口"自然语言→intent 资产" = **需新机制** |
| 3 | `src/context/index.js` pre-step；`stage.js:63-65` `summary` |
| 4 | `stage.js:63-65` `status`；`stages.js:128-139` `position.stageId`；缺口"多卡队列" = **需新机制** |
| 5 | `index.js:102,164-170,106-108,460-470,511-513`；配置留给人 |
| 6 | `write-scope.js:88-131` `createWriteScopeGuard`；五道路径 guard `index.js:120-124` |
| 7 | `write-scope.js:30,122` `DRAFT_CHANNEL`；`binding.js` INTENT-ASSET 侧由 guard 拒写现状 |
| 8 | `verify-findings.js:92` `verifyFindingsToolSpec`、`:218` `assertVerifyFindingsResult` |
| 9 | `stage.js:72-106` `confirm/advance`；`confirmation.js:312-449` `request`；`:618-698` `createPersistentConfirmation` |
| 10 | `confirmation.js:489-522` `confirm`（`answeredBy` + `options.roles` fail-closed）；人批 |
| 11 | **需新机制（仅角色注入 `exec.agent.role='auditor'`）**；守卫本体 `auditor.js:134` 已实现；`roles/index.js:34-77` fail-closed |
| 12 | `verify-findings.js`、`src/observation/denial-log.js`、`confirmation.js:469-471` `stateOf`；`auditor.js:159` 只读 |
| 13 | `auditor.js:134,163,161-171` 报告目录白名单；`isApproval:102-107` 拒批 |
| 14 | `binding.js:156-167` `clear`；`gov_transition`（K 文档 `:67`）；追溯白名单 `src/metrics/` `sources`；拍板留给人 |

---

## 5. 仍断裂点清单（对照 G 的 D1–D10，哪些仍断）

**结论：本协议不修复 G 文档的任何一条断裂，也不为其发明任何字段。** 对照表（G 原文锚点
`mods/design/G-交付物契约与追溯模型.md:160-177`）：

| # | G 的断裂 | 本协议是否修复 | 说明 |
|---|---|---|---|
| D1 | 工作项 → 意图 | **仍断** | 本协议复用 `work_item_id` 作为卡号（`binding.js:143-149`），但 `gov_issue` 无 `intent_id`，不同源、无映射；不给 `gov_issue` 加 `intent_id` |
| D2 | 意图 → 变更 | **仍断** | 拒绝记录只在内存 trace / `dsh-guard.jsonl`，本协议不发明 `denial_id` 或落盘事件 |
| D3 | audit_log → 意图 | **仍断** | 内核 `G-A/G-B/G-C` 与插件 guard 是两套系统，不混、不编造映射 |
| D4 | 阶段确认 → 交付物 | **仍断** | `GateRecord` 含 `answeredBy` 但只在内存、会话结束 `clear()`；attempt 镜像只记"发生了"，不记"谁批的"。本协议复用 `answeredBy` 做 fail-closed，**不加 `artifact_id` / 落盘桥** |
| D5 | 变更 → 差距/工作项 | **仍断** | 草案不携带可解析的 `gap_ref`；不给变更清单加 `gap_ref` / `issue_id` |
| D6 | G1 转 probe → 事后追溯 | **仍断** | `verify_findings` 的 verdict 只在返回体；审计者报告须带调用时间，但无统一落盘 |
| D7 | 验证 → 闭环三项 | **仍断** | `module_assigned` / `gap` / `flow_verify` 无共同关联键 |
| D8 | 资产沉淀门槛 | **仍断** | 采用计数无现有产物承载；不发明 `adoption_count` |
| D9 | session 贯通 | **仍断** | 内核进程 session / 宿主 agent session / 无 session 三套并存；本协议不发明 `trace_id` 强行对齐 |
| D10 | 梦的时间对齐 | **仍断** | `DREAM.md` 渲染快照与 `notes.json` 存储态是两次时刻；不发明 `dream_run_id` |

**本协议自身新增的、明确未解决的缺口**（同样标"需新机制"，不粉饰）：
1. **自然语言 → 合法 intent 资产**没有工具（步 2）——"拆卡"的前置动作仍靠人写。
2. **多卡队列 / claim / ack** 没有代码（步 4）——本协议只定义单卡单会话的领取语义。
3. **审计者角色注入**未接线（步 11）——守卫写了但 `exec.agent.role` 判不出时按设计跳过。
4. **`confirm()` 的调用者凭据**只来自 `options.roles` 映射 + `answeredBy`，且 `answeredBy` 不落盘（D4）——
   跨会话无法举证"这个人当时批了这份交付物"。

**可用血缘边界不变**：只有"意图→意图""工作项→工作项""梦→证据引用"三段能重建（G `:177`）。
任何"端到端可追溯"的说法在现有产物上仍不成立。

---

## 6. 明确不做

1. **不启动子 agent。** 本设计不启动子 agent、不定义子 agent 的编排/分派/调度、不给子 agent 授予写权。
   角色只有人 / 主 AI / 审计者（N 文档 F §5 七条先决未全绿，锚点 `:80-88`）。
2. **不写"多 agent 组织已就绪"。** 协议只是把"任务从哪来"说清楚，不是启用许可，也不宣布任何角色已启用。
3. **不动态角色生成。** 角色唯一来源是 `options.roles` 显式映射（`index.js:164-170`）；不读工具参数 / agent 自述；
   未知角色按设计跳过 guard（fail-closed 只对已知角色生效，`roles/index.js:49-52`）。
4. **不跨项目。** 所有绑定/阶段/确认/审计状态都在单一项目根 `.coderef/` 下；无跨项目任务卡路由。
5. **不自动批准。** 批准权唯一属人；`skip`/超时/降级/自述都不是确认（`confirmation.js:344-352,408-416,489-515`）；
   审计者不得批准（`auditor.js:102-107`）。
6. **不发明新埋点 / 新字段。** G 拒绝的 `artifact_id` / `gap_ref` / `trace_id` / `adoption_count` 不复活；
   也不新增 `task_card_id` / `queue_id` / `claim_id` / `probe_run_id` / `cycle_snapshot_id` / `dream_run_id` /
   `denial_id` / `issue_id`。本协议新增字段数 = 0。
7. **不继续搬工具。** 36 个工具覆盖完整链路已是既有事实；本协议只规定语义与边界，不注册新工具、不改内核、
   不改 `docs-claims.json`、不改任何已有 md 与代码。
