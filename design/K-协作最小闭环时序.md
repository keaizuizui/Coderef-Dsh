# K：协作最小闭环时序（人 / 主 AI / 审计者）

> 2026-11-27。阶段五批次 K。**只设计，不写代码**；本文不修改任何代码与已有文档。
>
> 输入：F（角色矩阵 + 审计者写口补充）、G（血缘断裂 D1–D10）、H（四指标与零分母）、
> `src/roles/`（fail-closed 角色守卫 / 审计者报告口 / 子 agent 三先决）、
> `src/metrics/`（collector 白名单数据源 + indicators 自洽检查）、
> `src/intent/binding.js`（任务范围绑定）、`src/observation/denial-log.js`（拒绝落盘）、
> `src/skill/confirmation.js:531-560`（阶段 attempt 镜像落盘）、
> `verify-guard-chain.mjs` 与 `verify-real-llm.mjs`（已验证的两段链路）。
>
> 角色只有三个：**人 / 主 AI / 审计者**。子 agent 不出现在本时序（F §5 七条先决未满足，
> 见 §7）。每步标注三选一：**现有机制可跑 / 需新机制 / 留给人**。
> 「需新机制」一律写明缺的是哪一小块，不把它写成整个环节都缺。

## 0. 机制事实基线（先核对已实现的，再排时序）

| 机制 | 实现位置 | 本时序中的用途 | 缺口 |
|---|---|---|---|
| `intentBinding.bind/current/clear` | `src/intent/binding.js:113,80,157`，落盘 `.coderef/dsh/intent/<session>.json` | 步 1 任务范围绑定；无绑定不伪造默认 L0 | **bind 无模型工具面**：`bind` 只在 binding.js 定义，无工具声明调用它（grep 全仓仅 1 处）——主 AI 调不到 |
| 五道路径 guard | `src/index.js:120-124` | 步 3/4 拦截越界写 | 无（fail-open 是既有取舍） |
| 拒绝落盘 | `src/observation/denial-log.js` → `.coderef/audit_log/dsh-guard.jsonl`（`guard_denial`/`guard_error`，带 `session/rule_id/intent_id`） | 步 4 拒绝证据；指标分子 | 无 |
| `[拦截]` 回注 | `src/context/index.js` 构造 `denialLine` 段 | 步 5 下一轮提醒 | **已实现**（本表初稿判为需新机制，随后主进程修掉）：`denialEntries` 已渲染进注入；真实模型在 verify-collab-loop.mjs 中据此转向，未重试同一动作 |
| 角色守卫（fail-closed） | `src/roles/index.js:33-77`：角色未知跳过并 warn；角色已知且 decide 抛错即拒绝 | 步 10 审计者只读 | **`exec.agent.role` 未接线**（index.js:323 注释自述）：角色判不出时守卫静默跳过 |
| 审计者守卫 | `src/roles/auditor.js`：唯一写口 `.coderef/audit-reports/**`（+全员开放的 `intent/.proposals/**`）；`isApproval`（auditor.js:102-107）拒绝 confirm/approve/advance；realpath 逐段规范化防 `..`/symlink | 步 10/11 审计者在环 | 依赖上面的角色注入 |
| 审计者写口（F 文末补充） | F《补：审计者"只读"的精确边界》 | 步 11 报告落盘 | 无 |
| `verify_findings` | M5，P0 已注册；verdict 带 `reason`/`evidence`（`probe.js:166-181`） | 步 7 自核验、步 10 审计核验 | 结论只在调用返回体，不落盘（G-D6 同源问题） |
| 阶段门 + attempt 镜像 | `createPersistentConfirmation`（confirmation.js:531-560）写 `.coderef/dsh/stage/<session>.jsonl`，attempt 递增；`coderef_stage` 默认关闭，`governance=true` 才注册（index.js:313,366-369） | 步 8/9 验收 | 确认仍可被任何调用方 `confirm` 写 true（F-N3 未修），镜像记的是"发生了"，不是"谁批的" |
| 指标快照 | `coderef_metrics_report`（indicators.js:334-369）：四本名 + 四近似，零分母一律「不可算」 | 步 12 判定依据 | 无 |
| 内核审计日志 | `.coderef/audit_log/YYYYMMDD.jsonl` | 近似 A/B/D 数据源 | session 是内核进程级，与宿主 session 不对齐（G-D9） |

---

## 1. 场景设定（用 coderef-dsh 仓库自己当例子）

**任务**：修复 `src/metrics/collector.js` 的 `stageEvents()` 在 Windows 文件名含非 ASCII 字符时
`decodeURIComponent` 抛错导致整个 stage 镜像采集失败的问题。

**人的意图（预先存在）**：`intent/L1-0007.json`（confirmed）——「度量采集对坏输入必须降级为
『不可算』，不得让单条坏数据毁掉整份报告」，`compiles_to: { kind: 'verified_by', … }`。

**为什么选这个例子**：它同时演示三条线——
① 正常写码被 guard 放行（步 3）；② 主 AI 顺手改意图资产被拒、被迫走草案通道（步 4–6）；
③ 审计者事后只读复核并写报告（步 10–11）。

**会话设定**：主 AI 会话 `s-primary`；审计者会话 `s-audit-1`（独立 session，符合 M10 会话隔离）；
`governance: true`、`roleGuards: true`（两个默认关闭的开关显式打开，见 index.js:313,324）。

---

## 2. 完整时序（编号步骤表）

| # | 发起→响应 | 动作 | 机制 | 现有/需新/留给人 |
|---|---|---|---|---|
| 1 | 人→宿主 | 人选定任务与意图 `L1-0007`（tier 显式给 L1），声明本次工作项 `WI-…`，绑定任务范围到会话 `s-primary` | `intentBinding.bind('s-primary', { intentId:'L1-0007', tier:'L1', workItemId:… })` 落盘 `.coderef/dsh/intent/s-primary.json` | **留给人**（绑定是范围声明，属人的意图决策）；`bind` 实现已在，**主 AI 无工具面可调**——若要主 AI 发起需新机制（仅 bind 工具接线，非新语义） |
| 2 | 主 AI←宿主 | 主 AI 开工前读注入上下文：意图段（L1-0007 约束）、resident 段、梦段 | pre-step 七段注入（`context/index.js:99-156,286-302`）；`dispatch-report/status` 经 `ctx.intentBinding` 透传血缘 ID | **现有机制可跑** |
| 3 | 主 AI→guard | 主 AI 编辑 `src/metrics/collector.js`（try/catch 包住 decode） | 五道路径 guard 检查 `touchedPaths`：路径不在任何 forbid 面 → 放行；成功落盘由观察者 `recordWrite`（内存） | **现有机制可跑** |
| 4 | 主 AI→guard→拒绝 | 主 AI「顺手」直接改 `intent/L1-0007.json` 放宽约束 | `INTENT-ASSET` guard 单调拒绝（A3 四角色全可判）；`deny()` 先 `trace.recordDenial`，再由 denial-log 落盘 `dsh-guard.jsonl`（`kind:'guard_denial'`, `intent_id:'L1-0007'`） | **现有机制可跑** |
| 5 | 宿主→主 AI | 下一轮注入应带 `[拦截]` 提醒：「L1-0007 已拒绝，重复只会再拒，请走意图修订」 | `context/index.js` 的 `denialLine` 段 | **现有机制可跑**（设计落盘后已实现）：`denialEntries` 现已渲染进注入（本表编制时的"需新机制"结论已过时）；`verify-guard-chain.mjs` 诊断输出已从「否（未实现）」变为「是」，`verify-collab-loop.mjs` 轮 2 真实模型据此转向意图修订 |
| 6 | 主 AI→草案通道 | 主 AI 改走草案：写 `intent/.proposals/L1-0007-v2.json`，附 because 与 evidence | `proposalPatterns` 放行 `.proposals/**`（M2）；草案不生效，生效仍需人移入 `intent/` | **现有机制可跑** |
| 7 | 主 AI→verify_findings | 主 AI 对「修复后坏文件名不再毁掉采集」的论断做确定性核验 | `verify_findings`：构造坏输入重放 `stageEvents`，verdict ∈ {confirmed, refuted} 且带 reason/evidence | **现有机制可跑**（结论不落盘，事后追溯受限，见 §5-D6 注） |
| 8 | 主 AI→阶段门→人 | 主 AI 请求 ④ 验通推进的确认门，交付验证报告 | `coderef_stage` advance 请求 → `confirmation.request` → `askTimed` 问人；**persistent 镜像落盘** `.coderef/dsh/stage/s-primary.jsonl`，`attempt` 递增 | **现有机制可跑**（前提 `governance:true`）。镜像记"发生了确认动作"，不记"谁批的"（N3 残留，见 §5） |
| 9 | 人→阶段门 | 人读验证报告与 diff，答复确认门（或要求返工） | 人的答复写 confirmed=true/false + attempt 序号进镜像 | **留给人**：批准权唯一属人（F §0 记号 A）；机器只强制「必须交付、必须问、必须等」，不判充分性（G 判定原则 1） |
| 10 | 人→审计者 | 人另开会话 `s-audit-1` 指派只读复核；审计者核对：`dsh-guard.jsonl` 的拒绝记录、`.proposals/` 草案内容、verify_findings 返回体、`stateOf` 阶段状态 | 只读工具面（`verify_findings`/`query`/`arch_audit` 过空值闸门/`stateOf`/denial-log `read()`）；`createAuditorGuard` fail-closed 兜底：任何写向源码/配置/意图/梦/治理状态的调用被拒并点名资源类别 | **需新机制（仅角色注入）**：守卫本体已实现（auditor.js），但 `exec.agent.role='auditor'` 的注入未接线（N1 残留）——角色判不出时守卫按设计跳过（roles/index.js:49-52），审计者会退化成普通主 AI。零数据时审计结论一律降级「数据不足，不可评」（F §6-11） |
| 11 | 审计者→报告目录 | 审计者写 `.coderef/audit-reports/2026-11-27-s-primary.md`：核对结果、发现的证据缺口、明确的「不可评」项 | 写路径 `canonicalize` 后必须在 `.coderef/audit-reports/**` 内（auditor.js:161-171）；shell 写入目标不可静态确定时 fail-closed 拒绝（auditor.js:152-158） | **现有机制可跑**（守卫已实现；同依赖步 10 的角色注入）。审计者若调用 confirm/approve/advance → `isApproval` 拒绝：「审计者不可批准」 |
| 12 | 人←指标 | 人跑 `coderef_metrics_report`（indicators + approx + raw）看四指标快照，连同审计报告做最终判定 | `createMetricsCollector` 只读五个白名单数据源；四本名 + 四近似全部过 `finalizeMetric` 自洽检查；零分母输出「不可算」 | **现有机制可跑**；判定本身**留给人**（「分数够不够」「报告可不可信」无客观谓词，F §6） |
| 13 | 人→主 AI→归档 | 人拍板采纳：主 AI 机械执行 `gov_transition` 到 Archived + `issue_event`，然后 `intentBinding.clear('s-primary')` 解绑 | M9：`gov_transition` 是唯一状态入口；binding.clear 清内存+磁盘 | **现有机制可跑**（机械步骤）；**留给人**（拍板）。诚实标注：`gov_transition` 无调用者凭据校验（F-N3），"主 AI 机械执行"防不住自批，靠步 12 人的判定兜底 |
| 14 | 审计者/人←落盘产物 | 事后追溯：从 `dsh-guard.jsonl` / `stage/*.jsonl` / `intent/*.json` / `audit_log/*.jsonl` / `git log` 重建本次闭环 | `createMetricsCollector.collectRaw()` 的 `sources` 清单即追溯白名单；`renderReport(raw,'raw')` 给原始计数 | **现有机制可跑**；能重建到哪一环见 §5 |

**计数**：14 步 = 现有机制可跑 8 步（2/3/4/6/7/8/11/12/13/14 中的机械部分）+
需新机制 **1** 步（步 10 角色身份注入；步 5 的 `[拦截]` 回注已在编制后实现并经真实模型验证）+ 留给人 3 步（步 1/9/12 的判定；步 13 的拍板）。
（步 11/13 各含一处混合：机制可跑但前提挂在步 10 的角色注入 / 判定挂在人。）

---

## 3. 审计者在环的详细交互

### 3.1 进入条件

- 审计者必须是**独立会话**（`s-audit-1` ≠ `s-primary`），且 `exec.agent.role === 'auditor'`
  必须由宿主注入——这是当前**唯一的新机制缺口**。角色未知时 `createRoleGuard` 按设计跳过
  （roles/index.js:49-52），此时不存在审计者这个角色，只有一个普通主 AI；时序不得假装它还在环上。
- 审计者不接手未完成的执行：它在步 8–9 之后进入，复核的是**已发生的证据**，不是进行中的工作。

### 3.2 审计者做什么（全部只读 + 一个写口）

| 动作 | 工具/机制 | 约束 |
|---|---|---|
| 核对拒绝记录 | `denial-log.read()` 读 `dsh-guard.jsonl`，核对步 4 的 `guard_denial` 是否有对应草案补救（步 6） | 只读 |
| 复核核验论断 | 自己重跑 `verify_findings`（A7 是审计者核心职责），不采信主 AI 转述的 verdict | 结论不落盘，报告里引用须带调用时间 |
| 核对阶段状态 | `stateOf` 读确认门状态与 attempt 序号 | 只读；**不可批准**：调 `confirm`/`advance`/`approve` 被 `isApproval` 拒绝（auditor.js:142-149），拒绝理由明写「批准权唯一属于人」 |
| 查治理台账 | `query` / `gov_*` 读侧 | 零数据降级「数据不足，不可评」，不给正面结论（F §6-11） |
| 写报告 | `write` 到 `.coderef/audit-reports/**` | 唯一写口；写源码/意图/配置/梦/治理状态被 fail-closed 拒并点名资源类别（auditor.js:116-125 `classify`）；shell 写入目标不可静态确定 → 拒（auditor.js:152-158）；`..` 与 symlink 按 realpath 目标判定（auditor.js:40-61） |

### 3.3 审计者不可批准（硬边界）

报告是**证据**，不是**决定**。通过与否的判定流是：

```
审计者报告（证据） ──► 人读报告 + 指标快照（步 12） ──► 人拍板（步 13）
```

即使报告结论是「全部通过」，它也不改变任何状态；改变状态的唯一入口仍是人的确认门答复
（步 9）与 `gov_transition`（步 13）。这条由两层保证：机制层 `isApproval` 单调拒绝 +
设计层 F §0「批准权唯一属于人」。**不存在审计者批准后自动推进的路径**——那是 §7 明确拒绝的。

### 3.4 审计者自己的诚实义务

- 它的核验走 `verify_findings`，只做**确定性核验**，不做语义真值判断（F §6-4）；
- 驱动数据为 0（如图谱 0 边、台账空库）→ 报告写「不可评」，不写「健康」；
- 它发现主 AI 越界的证据（`dsh-guard.jsonl` 的重复 denial）→ 写进报告，由人处置，
  不自行触发任何拦截或状态变更。

---

## 4. 每步产出的指标（对齐 H 四本名）

H 的结论是：四指标严格口径「算不出、需新埋点」。阶段四已把其中可救的部分救回
（denial 落盘 / attempt 镜像 / 绑定落盘），下表按**当前实现**标「可算性从哪一步起变化」：

| 步 | 产出（落盘产物） | 影响的指标 | 变化 |
|---|---|---|---|
| 1 | `.coderef/dsh/intent/s-primary.json`（intent_id/tier/work_item_id/bound_at） | **跑偏率**分母（有绑定会话数）、**规范遵守率**分母（governed：绑定会话的受约束调用） | 跑偏率/遵守率从「不可算：窗口内没有已绑定会话」变为**分母可算**（indicators.js:97-113, 79-94） |
| 3 | git commit（步 13 后可查） | **返工率**（git 近似口径：同路径多轮提交占比，indicators.js:115-138，带 `caveat:'git 历史近似口径'`） | 近似口径可算；严格口径（回合内写入序列）仍不可算——trace 不落盘 |
| 4 | `dsh-guard.jsonl` 追加 `guard_denial`（intent_id=L1-0007） | **规范遵守率**分子扣减（denied）、**跑偏率**分子（出现冲撞的已绑定会话） | 两指标从「分母可算、分子恒 0」变为**完整可算**。注意：denial=1 是摩擦信号，不是"遵守率下降 100%"，解读留给人（H §5 坏指标 1） |
| 7 | verify_findings 返回体（**不落盘**） | 无指标变化 | 诚实标注：核验结论不进任何指标；事后只存在于报告引用里 |
| 8 | `.coderef/dsh/stage/s-primary.jsonl` 首条 attempt=1 事件 | **验一次通过率**分母（带 attempt 的验证尝试工作项） | 从「不可算：无 attempt」变为**分母可算**（indicators.js:141-180） |
| 9 | 镜像追加 confirmed=true（attempt=1，无先前 adjusted/skipped/stage_refused） | **验一次通过率**分子（首次无干预通过） | **完整可算**。若人要求返工 → attempt 递增，本次不计入分子（H 补：「一次」的定义） |
| 10–11 | `.coderef/audit-reports/*.md` | 无（审计报告不是指标数据源） | 诚实标注：审计动作本身不产指标；它影响的是人对指标的**解读** |
| 12 | `coderef_metrics_report` 快照 | 全部四本名 + 四近似 | 零分母一律「不可算」（finalizeMetric，indicators.js:38-55）；近似 A/B/C/D 带 `isApproximation:true` 不冒充本名 |
| 14 | 同步长 12 | — | — |

**H 的边界仍然成立**：语义跑偏（做范围外的事、L2 hint 未采纳）在任何一步都**不可判**——
审计日志无 arguments、无任务范围声明产物；步 1 的绑定是**人声明**的范围，不是行为还原的范围。
绑定只救回「分母」与「硬冲撞」两类判定，不救语义判定（H §1 末节）。

---

## 5. 仍断裂点清单（对照 G 的 D1–D10）

| # | 断裂 | 本时序中的状态 | 在等哪个埋点/哪一步 |
|---|---|---|---|
| D1 工作项→意图 | **部分缓解，未修复**。步 1 的绑定文件带 `work_item_id`，提供会话级声明桥；但 `gov_issue` 库内仍无 `intent_id`，绑定是声明不是库字段 | 不等埋点——等待的是「绑定声明 → 治理库回写」的新机制，本轮不做（G 判定原则 3） |
| D2 意图→变更 | **部分缓解**。意图→**拒绝**可追溯了（dsh-guard.jsonl 有 intent_id）；意图→**变更**仍断：git commit 不引用 intent id，变更清单无意图字段 | 不新增埋点（G 原则 3）；dsh 侧可从绑定 + git 时间窗近似关联，但那是推断不是证据 |
| D3 audit_log→意图 | **仍完全断裂**。内核 `gate.hits` 是 G-A/B/C，与插件 guard 的 intent 拒绝是两套系统 | 步 14 追溯时两套分开源算（collector 已把 `dsh-guard.jsonl` 从 auditRecords 排除，collector.js:136），不混算 |
| D4 阶段确认→交付物 | **部分缓解**。attempt 镜像落盘使「人确认过」可事后举证（G 的 B2-7 从 B 升 M）；但镜像不含交付物内容/哈希，「确认的是哪份交付物」仍不可证 | 不发明 `artifact_id`（G 明确拒绝）；缓解依赖交付物路径约定，不依赖字段 |
| D5 变更→差距/工作项 | **部分缓解**。绑定有 `work_item_id`，但变更清单仍无 `gap_ref`；`issue_event.detail` 仍自由文本 | 不发明 `gap_ref`（G 明确拒绝） |
| D6 probe 证据→事后追溯 | **仍断裂**。probe 七步证据仍是内存 Map；本时序步 7 的 verify_findings 结论同样只在返回体 | 本闭环的替代：审计者步 11 报告引用调用时刻的 verdict——报告落盘了，但那是审计者的转述，不是内核证据 |
| D7 验证→闭环三项 | **仍断裂**。module_assigned/gap/flow_verify 无共同关联键 | 本时序不触碰；任何一步都不宣称「闭环三项已对齐」 |
| D8 资产采用计数 | **仍断裂**。asset 静默空，无采用计数产物 | 本时序不涉及资产沉淀；不发明 `adoption_count` |
| D9 session 贯通 | **部分缓解**。dsh 侧产物（binding/stage 镜像/dsh-guard.jsonl）统一用宿主 session key，互相可连；内核 audit_log 仍是进程级 session，两套不对齐 | 等待的是内核侧 session 对齐机制；dsh 侧不发明统一 trace_id（G 明确拒绝） |
| D10 梦的时间对齐 | **仍断裂**，且本闭环刻意不经过梦（主 AI seed 走 dream-protocol，≤3 条/回合，与验证/归档无血缘关系） | 不等任何埋点；梦不进本闭环的证据链（G §7-7：梦是假设） |

**小结**：D1/D2/D4/D5/D9 五项**部分缓解**（缓解手段全部是阶段三/四已落盘的产物，无新增埋点）；
D3/D6/D7/D8/D10 五项**仍完全断裂**。本时序的步 14 追溯只能覆盖 dsh 侧五段，
「端到端可追溯」在现有产物上仍然不成立——这句照抄 G §5 的结论，本设计不推翻它。

---

## 6. 与 verify-guard-chain / verify-real-llm 已验证链路的关系

| 已验证链路 | 对应本时序 | 关系 |
|---|---|---|
| `verify-guard-chain.mjs`：写禁改路径 → guard 拒绝 → 下一轮注入带意图声明 | **步 3→4→5** 的确定性重放（不依赖 LLM） | 该脚本同时验证了步 5 的**缺口**：`[拦截]` 回注未实现（脚本 104-114 行明确输出诊断而非断言通过）。所以步 5 标「需新机制」不是推测，是已被验证脚本登记的事实。本时序把该缺口排在闭环正中——它断了，闭环的"拒绝→修正"环就是断的，主 AI 只能靠自己的记忆知道上一轮为什么被拒 |
| `verify-real-llm.mjs`：真实模型在工具描述面前是否主动调工具 | **步 2/7** 的前提 | 注册了工具 ≠ 模型会用。步 7「主 AI 应触发 verify_findings」在 F 里是"应"，本脚本回答的是"会不会"。它会：闭环成立；它不会：步 7 退化为留给人提醒，步 8 的交付物就缺核验证据，审计者步 10 会如实写「缺核验」 |
| 两段链路**没验**的 | 步 1（人绑定）、步 8–9（阶段门 + attempt 镜像）、步 10–13（审计者在环、归档） | 这些步的机制有单元/集成测试，但没有端到端链路验证。本设计据此把它们标为"现有机制可跑"而非"已验证可跑"——差别保留 |

一句话：guard-chain 验证了闭环的**脊柱**（意图在 → 拒绝真拦 → 注入真带意图声明），
real-llm 验证了**模型真的会伸手**；K 补的是两者之间没验证的组织段（人绑定、审计者复核、
人拍板），并把这些段的验证缺口如实标出。

---

## 7. 明确不做

1. **不设计四角色**：子 agent 不出现在本时序的任何一步。F §5 七条先决一条没满足
   （工具面 59 总数/39 计划内、无角色身份、确认门未跑 10 轮、批准凭据未绑……）；
   `assertSubagentPrerequisites` 只查三先决且默认不注册（index.js:324）。谈子 agent 编排是
   七条全绿之后的事。
2. **不设计自动批准**：审计者不可批准（机制层已拒绝）、AI 不可自批（设计层 N3 残留 +
   判定层留给人）。任何"报告通过即自动推进"的捷径都是本设计拒绝的——那会把步 12 的
   人的判定短路掉。
3. **不设计跨项目闭环**：所有落盘产物（binding/stage/guard-log/audit-reports）都在单一
   projectRoot 之下；跨项目聚合无产物承载，不设计。
4. **不新增任何埋点**：§5 的五个仍断裂点保持断裂；缓解手段全部消费阶段三/四已落盘的产物。
   不给 `audit_log.py` 加字段、不持久化 trace、不发明 `artifact_id`/`gap_ref`/`trace_id`/
   `adoption_count`（G §5 逐条拒绝过的字段，K 不复活它们）。
5. **不判语义跑偏**：H 已判不出，K 不在时序里偷渡"审计者看 diff 判断是否越界"这类
   语义断言——审计者报告可以**陈述**疑点，但不产出机器判定的"越界"结论。
6. **不修内核**：`arch_audit` 零边满分、`gov_workspace` 空库"良好"等零数据正面结论仍在，
   契约层靠「数据不足，不可评」拒绝采信（步 10/12），内核行为不在本设计范围。

---

## 汇报口径（给 team-lead）

- **时序步数**：14 步（1 场景设定 + 2 完整时序表）。
- **分类**：现有机制可跑 **8** 步（2/3/4/6/7/8/11/12/14 及 13 的机械部分）；
  需新机制 **1** 处——步 10 角色身份注入。步 5 的 `[拦截]` 回注已实现（`context/index.js` 渲染 `denialEntries`，真实模型据此转向）。原稿写作时点的下文已过时：
  verify-guard-chain 已诊断）与步 10 的 `exec.agent.role` 注入（审计者守卫已实现，
  缺身份接线，缺了它审计者退化成普通主 AI）；留给人 **3** 步（步 1 绑定声明、步 9 验收批准、
  步 12/13 的判定与拍板）。
- **审计者在环关键交互**：独立会话 + 只读工具面复核（重跑 verify_findings、读
  dsh-guard.jsonl 与 stage 镜像）→ 唯一写口 `.coderef/audit-reports/**`（fail-closed 守卫，
  realpath 防 `..`/symlink）→ **不可批准**由 `isApproval` 单调拒绝兜底；报告是证据，
  通过与否由人读报告 + 指标快照后拍板。
- **指标在环**：步 1 绑定落盘使跑偏率/遵守率**分母**从不可算变可算；步 4 拒绝落盘补上
  **分子**；步 8 attempt 镜像使验一次通过率分母可算、步 9 补分子；返工率只有 git 近似口径。
  语义跑偏在任何一步都不可判（H 边界保持）。
- **仍断裂点**：D3/D6/D7/D8/D10 五项完全断裂；D1/D2/D4/D5/D9 五项靠已落盘产物**部分缓解**
  （绑定 work_item_id、dsh-guard.jsonl、attempt 镜像），库内字段与内核侧对齐仍缺。
- **拒绝设计的部分**：子 agent 编排（F §5 七条未满足）、自动批准、跨项目闭环、新增埋点
  （G 拒绝过的字段不复活）、语义跑偏判定、修内核零数据缺陷。
