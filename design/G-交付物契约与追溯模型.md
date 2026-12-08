# G：交付物契约与追溯模型

> 2026-11-26。阶段二设计件，对应《6.X 开发计划 v2》G 项（计划 v2 第 66 行）。
> **本轮只出设计，不产生代码改动；不新增埋点、不新增落盘字段。**
>
> 本文只回答两件事：
> 1. 五阶段「交什么算合格」——现有 skill 层只强制「必须交付、必须问、必须等」（`confirmation.js`、`stages.js`），**没有定义交付物的合格标准**。本文件补上这个定义。
> 2. 工作项 → 意图 → 变更 → 验证 → 归档的血缘，**能只靠现有产物重建到什么程度**；算不出的环节明确写「算不出」，不发明一个 ID 字段然后假装它已经存在。

## 判定原则（先立规矩）

1. **机器只能判「交付物存在」，判不了「交付物充分」。** 本契约里所有标记为「机器」的验收标准，判定范围严格限于：文件存在且非空、结构合法、字段存在且类型正确、引用可解析、驱动数据量非零。「捋清了没有」「方案是否合理」「证据的语义真值」一律归人。
2. **正面结论必须有驱动数据。** 驱动量为 0 时，一律降级为「数据不足，不可评」，不接受 `ok:true` + 空数据 + 不解释。这条直接复用 `gates.js` 的 `DEGRADED_TEXT = '数据不足，不可评'`。
3. **不新增埋点。** 每条「机器可判」都必须指向一个现有产物里的现有字段；若某环节没有可关联字段，写「不可判」，不写「建议加个字段以后就能判」。
4. **不复制 `gov_*` 状态机。** 追溯是跨系统的**连接层**，不是第二套工作项状态。工作项的状态仍然只在 `gov_issue.status` + `issue_event` 里；本文不定义任何「追溯状态」。

---

## 1. 五阶段必交物总表

五个阶段取自 `6X-接入矩阵.md` 第 200–207 行的主链（① map-pipeline → ② define-target → ③ refactor-along → ④ verify-advance → ⑤ health-cycle）。G1/G2/G3 转场门按矩阵第 209、205–206 行保留原义。

| 阶段 | 必交物 | 机械可判字段（现有产物） | 留给人 |
|---|---|---|---|
| ① 捋管线（map-pipeline） | **管线清单**（入口→步骤→出口）+ **证据索引**（每个节点 `file:line`） | 清单文件存在且非空；每条记录含 `from`/`to`/`step`；证据符合 `file:line` 格式；`file` 在仓库内存在；行号不超过文件实际行数；入口数 ≥1 且出口数 ≥1 | 是否真的「捋清了」L0–L3；真身判定（fan_in 高的那个是不是真入口）——两者均无客观谓词（`6X-接入矩阵.md` 第 218、220 行） |
| ② 定标（define-target） | **target_arch**（由人确认生效）+ **依据/草案来源** | `<project>/.coderef/target_arch.json` 存在且为合法 JSON；含 `tech_roles`/`business_flows`/`constraints` 数组字段与 `version`（字段名取自 `target-arch-get.js:110-117`）；`coderef_target_arch_get` 返回 `status:'completed'` 且 `path` 非空（`target-arch-get.js:84-89`）；AI 草案不得直接写盘（`target-arch-set.js:5-11`，schema 只有 `action:'propose'`） | 目标架构是否合理、约束是否充分；AI 草案是否可信；**人是否真的确认过——当前不可机器判，见 §5 断裂 D4** |
| ③ 照管线治理（refactor-along） | **变更清单**（改了哪些路径）+ **G1 转 probe 证据**（七步非空 + 确定性核验） | 变更清单存在且非空；每条变更含 `path` 且路径在 git/备份范围内（沿用治理护栏）；`verify_findings` 每条 `verdict ∈ {confirmed, refuted, 已证实, 已驳回}` 且带 `reason`/`evidence`（`probe.js:44-45,166-181`） | 改动是否符合目标架构；哪条是误报（白名单准入由人拍板，`probe.js:18-20`）；**变更能否指回具体差距、G1 是否真的转场——当前不可机器判，见 §5 断裂 D5/D6** |
| ④ 验通推进（verify-advance） | **验证报告**（对齐分数 + 核验结论）+ **闭环判据三项** | 报告文件存在且非空；`arch_verify.score` 为数值且不是「未执行」（`score=0` 在未执行时不是评分，见审计第 106 行）；驱动数据量 >0（如 `graph_stats.calls_edges>0` 或 `findings.length>0`）；`verify_findings` verdict 为确定性结论 | 分数是否「够好」；测试复核是否充分；**闭环三项（module_assigned 上升 / gap 下降 / flow_verify 收敛）能否对齐到同一次验证——当前不可机器判，见 §5 断裂 D7** |
| ⑤ 周期体检（health-cycle） | **体检报告**（本期统计）+ **跨期复发数据** + 可复用设计候选 | `health_cycle` 有本期记录；`issue_event` 至少一条 `action` 记录；`gov_issue.recurred` 字段可计算（字段在库中真实存在）；资产候选满足「≥2 workflow 采用 + evidence」 | 哪些设计值得沉淀为资产；复发是否代表治理失效；**资产候选的采用计数当前无产物可算，见 §5 断裂 D8** |

### 验收标准逐条表（含计数）

判定方栏目：**M** = 现有产物即可机器判；**B** = 规格上可机器判但现有产物缺字段/缺落盘，**当前判不了**（不是「以后加字段就能判」的建议）；**H** = 留给人。

| 编号 | 验收标准 | 判定方 | 依据的现有产物/字段 |
|---|---|---|---|
| M1-1 | 管线清单文件存在且字节数 >0 | M | 交付物文件本身 |
| M1-2 | 每条管线记录含 `from`/`to`/`step` 字符串 | M | 清单结构 |
| M1-3 | 每条节点证据匹配 `file:line` 格式 | M | 证据索引文本 |
| M1-4 | 证据指向的 `file` 在仓库内存在 | M | 文件系统 |
| M1-5 | 行号 ≤ 该文件实际行数 | M | 文件系统 |
| M1-6 | 入口数 ≥1 且出口数 ≥1 | M | 清单结构 |
| H1-1 | L0–L3 是否真的捋清 | H | 无客观谓词 |
| H1-2 | 真身判定 | H | fan_in 只是线索，不是判据 |
| M2-1 | `target_arch.json` 存在且为合法 JSON | M | 文件系统 |
| M2-2 | `tech_roles` 是数组且非空 | M | `target-arch-get.js:90-92,119` |
| M2-3 | `business_flows` 是数组 | M | `target-arch-get.js:112` |
| M2-4 | `constraints` 是数组 | M | `target-arch-get.js:113` |
| M2-5 | `version` 字段存在 | M | `target-arch-get.js:115` |
| M2-6 | 读取返回 `status:'completed'` 且 `path` 非空 | M | `target-arch-get.js:84-89` |
| B2-7 | 人确认记录存在（门状态 = confirmed） | **B** | 确认记录只在 `confirmation.js` 内存 Map，无落盘 |
| H2-1 | 目标架构是否合理、约束是否充分 | H | — |
| H2-2 | AI 草案是否可信 | H | — |
| M3-1 | 变更清单存在且非空 | M | 交付物文件本身 |
| M3-2 | 每条变更 `path` 在 git/备份范围内 | M | 治理护栏（路径禁止面） |
| B3-3 | 每条变更指回一条差距项 | **B** | 变更产物无 `gap_ref`；`gov_issue.gap_key` 无对外键 |
| B3-4 | G1 转场证据：probe 七步均有非空证据 | **B** | `probe.js:210-213` 的 `evidence` 是内存 Map，无落盘 |
| M3-5 | 核验 verdict 为确定性结论且带 `reason`/`evidence` | M（仅调用时） | `probe.js:166-181`；事后追溯不可，见 D6 |
| H3-1 | 改动是否符合目标架构 | H | — |
| H3-2 | 哪条是误报 | H | `probe.js:19` 明写留给人 |
| M4-1 | `score` 为数值且不是「未执行」 | M | `arch_verify` 返回体/声明 |
| M4-2 | 验证报告存在且非空 | M | 交付物文件本身 |
| M4-3 | 驱动数据量 >0 | M | `gates.js:71-108` 的 `readDrivingData` |
| B4-4 | 闭环三项能对齐到同一次验证 | **B** | 三项分属不同产物，无共同关联键 |
| M4-5 | `verify_findings` verdict 确定性且带理由/证据 | M（仅调用时） | 同 M3-5 |
| H4-1 | 分数是否够好 | H | — |
| H4-2 | 测试复核是否充分 | H | — |
| M5-1 | `health_cycle` 有本期记录 | M | `governance.db` 表存在（当前为空库，判为否） |
| M5-2 | `issue_event` 至少一条 `action` | M | 同上 |
| M5-3 | `gov_issue.recurred` 可计算 | M | 表字段真实存在 |
| B5-4 | 资产候选满足「≥2 workflow + evidence」 | **B** | `asset` 在 `allowlist.js:34` 是禁止/静默空工具，无采用计数产物 |
| H5-1 | 哪些设计值得沉淀 | H | `6X-接入矩阵.md` 第 196 行「宁缺毋滥」 |
| H5-2 | 复发是否代表治理失效 | H | — |

**计数：37 条 = M 22 条 + B 5 条 + H 10 条。** 其中 M 的 22 条里有 2 条（M3-5 / M4-5）只在调用当场可判，事后追溯不可判——已分别计入 §5 的断裂。B 的 5 条是「本应有机器判据但现有产物不支持」，本轮**不通过发明字段把它们转成 M**。

---

## 2. 假交付物清单（零数据正面结论）

「交付物存在」不等于「交付物充分」。以下返回体**看起来像合格交付物，实际是零数据正面结论**，必须拒绝，不能作为确认门的依据。清单来源是 `失败模式审计.md` 第 44–50 行、`6X-接入矩阵.md` 第 339–347 / 463–471 行，以及 `allowlist.js:29-39` 的禁止名单。

| 工具 | 零数据时的实际返回 | 为什么不算交付 | 正确处置 |
|---|---|---|---|
| `coderef_arch_audit` | 图谱存在但 0 条 CALLS 边 → `ok:true`、`graph_stats.calls_edges:0`、`summary.health:10`、`health_label:'优秀'` | 零边既可能是真无调用，也可能是建图坏了；工具无法区分却给满分。同工具在 5786 边项目上判 `1.0 堪忧` | 走 `gates.js:114-128`：`calls_edges<=0` → `count:0`，降级「数据不足，不可评」 |
| `coderef_gov_issues` | 从未 `gov_start` → `ok:true`、`count:0`、`status_counts` 全 0，**无「尚未建档」说明** | 把「没跑过治理」伪装成「治理很干净」 | 无 `cycle_id` 且全 0 → 丢弃，不注入 |
| `coderef_dispatch_metrics` | 无 `.coderef/audit_log` → `status:'ok'`、`total_calls:0`、`gate.hit_rate:0`，只有通用 note | 「0 拦截/0 命中」读起来像健康，实际是没数据；note 解释来源但没点破空 | `metrics.js:192-193` 已有正确措辞：「尚无审计记录，闸门命中率不可算」 |
| `coderef_gov_workspace` | 零治理数据、`last_cycle:''` → `ok:true`、`aggregate.health_hint:'良好'` | 与 `arch_audit` 零边给 10 分同构；`allowlist.js:30` 已列禁止 | 永不进 resident；作为参数交付物时也判不合格 |
| `coderef_audit_advisor` | 零节点零边、kg 不存在 → `verdict:'healthy'`，detail 却承认「基于空信号」 | 自认空信号仍给健康标签 | 同上，`allowlist.js:31` |
| `coderef_gov_report` / `coderef_gov_board` | 全零 issues、`summary:null` | 空台账生成的报告不含可被验证的治理事实 | `allowlist.js:32-33` |
| `coderef_asset` / `coderef_whitelist` | 静默空 | 拿不到采用证据，无法过「≥2 workflow + evidence」沉淀门槛 | `allowlist.js:34-35` |
| `coderef_change_guard` | `findings:[]` + `summary:''` + `at:''` + `degraded:false` | **无法区分「执行后无发现」与「根本没跑」**——这是 `DREAM.md:20` 记录的真实未决问题 | 要求 `status:'not_run'` 或明确「未执行」；`degraded:false` 不算通过 |
| `coderef_docs` | 150 次有界轮询仍 `running`、进度 3/3 | 终态不可达，报告没有结论 | `allowlist.js:36`；`6X-接入矩阵.md` 第 506 行 |
| `coderef_interpret` / `coderef_version` | 坏路径上建出目录 → `ok:true, score:null` | 路径副作用 + 空分数，patch 0004 欠账 | `allowlist.js:37-38`；插件 `backend.call` 已拦坏路径 |

**共同形态**：`ok:true`（或 `status:'ok'`）+ 空数据 + 不解释，或空数据 + 正面标签。这比静默空更危险——静默空至少不主动说「好」。机械判定规则统一为一条：**找不到非零驱动数据字段 → 判「数据不足，不可评」，不判「通过」**。

---

## 3. 追溯链路（工作项 → 意图 → 变更 → 验证 → 归档）

目标链路与各段的真实连接情况：

```
  [意图资产]  intent/*.json  .proposals/*.json
      id / tier / status / supersedes / compiles_to / provenance.from
         │
         │ (A) 无外键 —— gov_issue 没有 intent_id
         ▼
  [工作项]   governance.db: health_cycle / gov_issue / issue_event
      gov_issue.id · gap_key · cycle_id · status · snapshot
      issue_event.issue_id · action · actor · at · detail
         │
         │ (B) 无字段 —— 变更产物不写 issue_id / gap_key
         ▼
  [变更]     git commit（客观） / trace.recordWrite（内存，不落盘）
      git:<hash>  ← 只在梦的 evidence 里被引用
         │
         │ (C) 无桥接 —— verify_findings 结果不写回变更或工作项
         ▼
  [验证]     verify_findings / arch_verify 返回体（不落盘）
      梦笔记 notes.json 的 status / checks / evidence  ← 唯一有核验血落的产物
         │
         │ (D) 无回写 —— 验证结果不写 gov_issue.status
         ▼
  [归档]     gov_issue.status='Archived' + issue_event(action)
```

**旁支（唯一真实可用的血缘）**：梦 → 意图是可重建的。`seeds.jsonl` 的 `evidence:["file:intent/L0-0001.json"]`、`notes.json` 的 `evidence:["seed:...","git:...","file:..."]` 与 `derived_from`，构成一条可解析的引用链；`notes.json` 的 `status`/`reason`/`checks` 记录了核验结果。但它是**证据引用链**，不是工作项血缘——它证明「某条梦笔记引用了 L0-0001」，不证明「某工作项由 L0-0001 驱动」。

**旁支（工具调用侧）**：`audit_log/*.jsonl` 每行有 `ts`/`session`/`tool`/`gate`/`blocked`，能重建「某个内核进程在什么时间调了什么工具、内核闸门 G-A/G-B/G-C 是否命中」。但 `gate.hits` 是 `dispatch_chains.yaml` 里的 dispatcher 闸门 ID（`dispatcher.py:43-46`），**不是意图 id，也不是插件 guard 的拒绝记录**。把它当「意图被违反的证据」会读出错结论。

---

## 4. 逐环节的现有产物与关联键

| 环节 | 现有产物 | 关联键 | 能重建？ |
|---|---|---|---|
| 意图定义 | `intent/*.json`、`.proposals/*.json` | `id`、`tier`、`status`、`supersedes`（草案→被替代意图）、`provenance.from`（L1-0006 → L2-0004） | **能**（同一系统内 ID 完整）。只能重建意图之间的继承/派生，不能连到工作项 |
| 工作项建档 | `governance.db` → `health_cycle`、`gov_issue` | `health_cycle.id`、`gov_issue.id`、`cycle_id`、`gap_key`、`first_detected`、`last_seen` | **能**（库内可查）。当前库为空表：有 schema、无记录——「治理过什么」目前无数据可重建 |
| 工作项流转 | `issue_event` | `issue_id`、`action`、`actor`、`at`、`detail` | **能**（表内）；`detail` 是自由文本，语义不可机械判定 |
| 意图 → guard 拒绝 | `deny.js:23-31` 把 `ruleId`（注释写明是 intent id 或内置判定 id）交给 `trace.recordDenial` | `ruleId`、`session` | **不能**。拒绝只进内存计数，返回文本不落盘；`audit_log` 的 `gate.hits` 是 G-A/B/C，命名空间不通 |
| 变更落地 | `trace.js:65-74` 的 `recordWrite`；git 历史 | `session`、仓库相对路径；`git:<hash>` | **不能**。trace 明确「never persisted」（`trace.js:11`）；git hash 只出现在梦笔记的 `evidence` 里，工作项不引用它 |
| 探查链（G1） | `probe.js:210-213` 的 `evidence`、`l2Transitions` | `session` → `stageId` → 证据 | **不能**。纯内存 Map，重启即丢，无落盘产物 |
| 验证 | `verify_findings` / `arch_verify` 返回体；`notes.json` 的 `status`/`checks` | verdict、reason、evidence 引用串 | **部分**。梦笔记的核验可重建；面向具体变更/工作项的验证结论无落盘、无关联键 |
| 阶段与确认 | `stages.js:82` 的 `positions`、`confirmation.js:141` 的 `states` | `sessionId` → `stageId` | **不能**。两处都是进程内 Map，且 `confirmation.js:144-148` 的 `ctx.effect` 在会话结束时 `clear()` |
| 工具调用与闸门 | `.coderef/audit_log/<day>.jsonl` | `ts`、`session`、`tool`、`gate.result`、`gate.hits`、`blocked.gate/reason` | **能**（自身可查）；只能连到内核进程，连不到工作项/意图（见下） |
| 梦 → 证据 | `DREAM.md`、`notes.json`、`seeds.jsonl` | `seed:<id>`、`git:<hash>`、`file:<path>`、`derived_from` | **能**。这是现有唯一跨系统可解析的引用链 |
| 归档 | `gov_issue.status`、`issue_event.action` | `issue_id`、`at` | **能**（库内），但没有「依据哪次验证」的字段 |

**session 主键是三套，互不对齐**：
- `audit_log.py:38` 的 `SESSION_ID` 是**内核进程级** 8 位 ID，同一进程内所有调用共享；
- `stages.js` / `confirmation.js` / `trace.js` / `probe.js` 的 session 来自 `sessionKey(exec)`，即**宿主 agent session id**（`deny.js:11-13`）；
- `governance.db` / `intent/*.json` / `notes.json` **根本没有 session 字段**。

三者都长得像短 hex 串，但语义不同、无映射表，不能靠格式相同就当作同一个键。

---

## 5. 血缘断裂点（诚实清单）

以下环节 **算不出**，原因是现有产物里没有可关联字段。按「不新增埋点」要求，本文不给它们发明 ID。

| # | 断裂 | 为什么算不出 | 拒绝发明的字段 |
|---|---|---|---|
| D1 | 工作项 → 意图 | `gov_issue` 无 `intent_id`；`gap_key` 来自差距扫描（`gap_type`/`module`/`role_id`/`flow_id`），与 `L0-0001` 这类 ID 不同源、无映射 | 不给 `gov_issue` 加 `intent_id` |
| D2 | 意图 → 变更 | `deny.js` 的 `ruleId` 虽可能是 intent id，但拒绝记录只在内存 `trace.denials` 计数；返回的理由文本不落盘到任何统一产物 | 不给拒绝记录发明 `denial_id` 或落盘事件 |
| D3 | audit_log → 意图 | `gate.hits` 是内核 dispatcher 的 `G-A/G-B/G-C`；`blocked.gate` 也是内核闸门。与插件 guard 的意图拒绝是两套系统 | 不把 `G-*` 冒充意图 guard 记录，也不给 `gate.hits` 编造 intent 映射 |
| D4 | 阶段确认 → 交付物 | `confirmation.js` 的 `GateRecord`（含 `stage`/`state`/`at`/`selected`）只在内存；会话结束被 `clear()`。无落盘可证明「这个人当时确认过这份交付物」 | 不给 GateRecord 加 `artifact_id` / 落盘桥 |
| D5 | 变更 → 差距/工作项 | 变更清单若存在也没有指回 `gap_key` 的字段；`issue_event.detail` 是自由文本，不保证写、也不保证可解析 | 不给变更清单加 `gap_ref` / `issue_id` |
| D6 | G1 转 probe → 事后追溯 | `probe.js` 七步证据和 `l2Transitions` 是内存 Map；`status()` 当场能答，重启后无处可查。`verify_findings` 的确定性 verdict 只在调用返回体里 | 不给 probe 证据加 `probe_run_id` 或落盘文件 |
| D7 | 验证 → 闭环三项 | `module_assigned` 上升、`gap` 下降、`flow_verify` 收敛分属不同产物，没有共同关联键或同一时间戳；无法证明三者来自同一轮验证 | 不给三项编造统一的 `cycle_snapshot_id` |
| D8 | 资产沉淀门槛 | `asset` 静默空且在禁止名单；「≥2 workflow 采用」的采用计数没有任何现有产物承载 | 不给 asset 发明 `adoption_count` |
| D9 | session 贯通 | 三套 session 语义不同（内核进程 / 宿主 agent / 无），无映射表 | 不发明统一 `trace_id` 强行对齐三套 session |
| D10 | 梦的时间对齐 | `DREAM.md:2` 的生成时间（13:43:41）与 `notes.json` 的 `updated_at`（15:43:52）是两次不同时刻；DREAM.md 是渲染快照，notes 是存储态 | 不发明 `dream_run_id` 把两者伪造成同一次运行 |

**可用血缘的边界**：只有「意图 → 意图」「工作项 → 工作项」「梦 → 证据引用」三段能重建。工作项到意图、变更到验证、验证到归档三段全断。任何声称「端到端可追溯」的说法，在现有产物上都不成立。

---

## 6. 进程内状态的追溯含义

以下状态全部是**进程内 Map/闭包变量，重启即丢**。它们对「当下判定」有效（这正是它们被设计出来的原因），但**不能作为追溯证据**——追溯要求事后从磁盘重建，而它们事后不存在。

| 状态 | 位置 | 内容 | 对追溯的后果 |
|---|---|---|---|
| 阶段位置 | `stages.js:81-82` `positions: Map<sessionId, index>` | 会话当前在第几阶段 | 重启后回到第 ① 阶段；无法证明「当时推进到了 ④」 |
| 确认记录 | `confirmation.js:140-141` `states: Map<sessionId, Map<stage, GateRecord>>` | 每阶段的 confirmed/skipped/pending/unavailable、选项、选中项、时间 | `ctx.effect` 在会话结束时 `clear()`（`confirmation.js:144-148`）；「人确认过」无法事后举证 |
| 拒绝计数 | `trace.js:29-31` `pending` / `denials`，注释第 11 行明写「never persisted」 | 每意图被拒次数、每文件写入次数 | 升级提示（3 次=循环）只对当前进程有效；历史拒绝次数归零，误拦率无法从产物统计 |
| 探查链证据 | `probe.js:210-213` `evidence` / `l2Transitions` | 七步非空证据、L2 升级理由 | G1 是否真的转过场，事后无法查证 |
| 梦的运行态 | `dream.js:52-58` `runs`/`lastAt`/`lastStatus`/`lastError`/`lastSummary` | 本次会话跑了几次梦、结果如何 | 梦的**结论**落盘在 notes.json，但**跑没跑、跳过还是失败**只在内存；`SKIP`（无 LLM 配置）会被误当成「没做过梦」 |
| 自证指标 | `metrics.js:85-86` `facts`，`polls`/`lastError` | 闸门命中率、注入命中率的最近一次测量 | 指标由 `audit_log` 可重算（这是好事），但「当时注入给人看的是哪个数」不可重建 |
| 治理摘要 | `governance.js:25-28` `lastLine`/`lastAt`/`lastError` | 上一轮注入的治理一句话 | 治理库为空时它刻意不说话，这本身无法被记录：事后分不清「没注入」和「注入失败」 |
| 巡检去重 | `scan-probe.js:80-81` `seen: Set<file:line:rule>` | 已注入过的高危条目 | 重启后 Set 清空，同一条 finding 会被**二次注入**；无法从产物判断某条告警是否新 |
| 审计会话号 | `audit_log.py:38` `SESSION_ID` | 内核进程级会话标识 | 这是**落盘**的，但它是进程级而非工作项级；进程重启即换新值，跨会话串联断裂 |

**结论**：进程内状态适合做「本轮判定」，不适合做「历史证据」。追溯模型只认落盘产物；上面九项在追溯里一律按「不存在」处理，而不是按「值为空」处理——两者含义不同（见 §2）。

---

## 7. 本轮不实现的边界

1. **不写代码、不改任何 `.js`/`.mjs`/内核源码**，三份阶段二设计文档只落在 `mods/design/`。
2. **不新增埋点、不新增落盘字段**。§5 的 10 个断裂点保持断裂；本文明确拒绝的字段不实现，也不以「建议将来加」的形式偷偷引入。
3. **不复制 `gov_*` 状态机**。追溯是跨系统连接层，不定义第五种 `gov_issue.status`，也不接管 `Detected→Confirmed→Fixing→Verified` 的流转。
4. **不实现「交付物充分性」的机器判定**。M 类 22 条只判存在/结构/引用/驱动量；H 类 10 条永远留给人，不包装成断言。现有确认门也只强制「必须交付、必须问、必须等」，明确「不判断交付物够不够」（`6X-接入矩阵.md` 第 391 行）。
5. **不修内核的零数据正面结论缺陷**。`arch_audit` / `gov_workspace` / `audit_advisor` 等仍会返回正面标签；契约层面拒绝接受它们，但内核行为不在本轮范围。
6. **不覆盖未接工具的追溯**。`execute`/dispatcher 链、`gov_pipeline`、`arch_audit`/`scan` 的 resident 化等尚未接（`6X-接入矩阵.md` 第 442–443 行、`6X-开发计划v2.md` 第 86–93 行），它们的产物不存在，本文不为不存在的产物设计关联键。
7. **不把梦当结论**。`DREAM.md:2` 已写明「梦是假设：引用前先核验 evidence，不得当作审计结论转述」；追溯里梦的 notes 只能作为「假设及其核验记录」，不能作为验证环节的完成证明。
