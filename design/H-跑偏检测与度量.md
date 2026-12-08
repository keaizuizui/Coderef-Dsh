# H：跑偏检测与度量

> 阶段二设计件，2026-11-26。**只做设计，本轮不产生任何代码改动。**
>
> 硬约束（来自 `6X-开发计划v2.md` 阶段二表与验收标准第 3、4 条）：
> 1. 每个指标**必须能从现有产物算出，不新增埋点**；
> 2. 算不出的指标必须写"**算不出、本轮不可做**"，不许偷偷发明埋点后假装已有；
> 3. 驱动数据量为 0 时降级为"数据不足，不可评"，不得给正面结论。
>
> 本设计的核心结论先摆在前面：**"跑偏"与"遵守"在现有产物里大多没有落盘证据，
> 因此四个指标按严格口径全部判为"算不出"。** 本文给出每个指标可落地的近似口径，
> 但拒绝把近似口径冒充成指标本名——冒充正是失败模式审计里
> `gov_workspace health_hint:"良好"`、`audit_advisor verdict:"healthy"` 那类正面假结论。

## 事实基线（先厘清产物，否则设计会建立在幻觉上）

| 产物 | 形态 | 关键字段 | 是否落盘 |
|---|---|---|---|
| 内核审计日志 | `.coderef/audit_log/YYYYMMDD.jsonl`，每行一 JSON | `ts`、`session`、`tool`、`gate{result,hits,mode}`、`memory_digest{injected,available}`、`freshness{stale_reason,code_newer,refresh_action}`、`scope{rules}`、`blocked{gate,reason}`（`coderef-ai/core/audit_log.py:7-15`） | **是** |
| `coderef_dispatch_metrics` 聚合 | 上述 JSONL 的只读聚合 | `total_calls`、`gate{checked,hits,hit_rate}`、`blocked{count,by_gate}`、`memory{injected,available,hit_rate}`、`freshness`、`scope{calls_with_rules,max_rules}`、`dispatcher{total,by_status}`（`audit_log.py:164-203`） | 是（派生） |
| 调度任务轨迹 | `.coderef/dispatch/*.json` | `status`（completed / error / cancelled / running）（`audit_log.py:99-115`） | **是** |
| 插件意图资产 | `intent/*.json`（confirmed 才生效）、`intent/.proposals/*.json` | `tier`（L0/L1/L2）、`status`、`compiles_to.kind`（forbid_paths / forbid_imports / verified_by）、`patterns`、`modules`、`skill_hint`（`src/intent/schema.js:25,113-163`；`load.js:80`） | 是（配置，不是事件） |
| 插件观察 trace | `createTrace()` 的内存 Map | `denialCount/denialEntries`、`writeCount`、`takeTurnChanges`（`src/observation/trace.js:81-133`） | **否**，`trace.js:11` 明确"never persisted" |
| 上下文注入分段 | pre-step 的 user 消息 | health / resident / intent / dream / memory / skill / extra 七段，`assembleSections` 返回 `dropped`/`truncated`（`src/context/index.js:99-156,286-302`） | 随会话回放，非结构化产品 |

三条必须记住的边界：

1. **插件守卫拒绝 ≠ 内核 `blocked`。** 插件的 `L0-*`/`L1-*`/`CHANGE-*`/`INTENT-ASSET` 拒绝走 `deny()` → `trace.recordDenial()`（`src/guards/deny.js:23-32`），**只在内存**；内核 `blocked` 是另一套闸门记录。两者不可混算。
2. **审计日志不记工具参数、不记路径。** 它只有 `tool` 名，没有 `arguments`/`path`，所以无法从日志还原"这次调用碰了哪个文件"。
3. **确认门与阶段机也不落盘。** `confirmation.js` 的 GateRecord、`stage.js` 的推进状态都是 session → stage 的内存 Map，没有验收尝试次数的持久化。

---

## 1. 跑偏的三种可判定形态

"跑偏"定义为：**当前任务行为与 L0–L2 意图范围之间的偏离**。现状守卫只能按**路径/导入**硬拦（`deny`），不能按**任务范围**拦；因此下面先给三种**能从现有产物判定**的形态，再给明确**判不出**的形态。

### 形态 1：硬约束冲撞（guard denial）——判得出

- **判据**：一次工具调用的 `touchedPaths`/`publishedText`/shell 命令命中了已确认意图（`L0 forbid_paths`、`L1 forbid_imports`）或内建判据（`CHANGE-01` 删测试、`CHANGE-02` 大幅削弱校验、`INTENT-ASSET` 改意图资产），守卫返回拒绝。
- **判定来源**：`deny()` 调用前先 `trace.recordDenial(session, ruleId)`（`src/guards/deny.js:23-32`）；可读字段为 `trace.denialCount(session, ruleId)` / `denialEntries(session)`（`src/observation/trace.js:81-116`）。`ruleId` 前缀区分来源：`L0-*`/`L1-*`/`CHANGE-0n`/`INTENT-ASSET`。拒绝回执本身也写明"coderef-dsh 守卫拒绝"（`src/guards/index.js:64-73`、`change.js:76-82,108-115`、`imports.js:113-119`、`shell.js:41-48`）。
- **判定强度**：确定性，可判得出。
- **边界**：**只在内存 trace 中，不落盘**。所以"本会话有没有发生"判得出，"跨会话累计多少次 / 什么比例"**算不出**。

### 形态 2：同一意图重复冲撞（loop）——判得出

- **判据**：同一 `ruleId` 在同一会话被拒 **≥ 2 次**。这正是 `escalationNote(alreadyRefused)` 的阈值：`alreadyRefused < 2` 沉默，`>= 2` 追加"停止重试"警告（`src/observation/trace.js:149-156`）。
- **判定来源**：`trace.denialCount(session, ruleId) >= 2`，或拒绝回执中出现 `⚠ 同一意图本会话已被拒绝 N 次` 文本（`deny.js:30`）。
- **判定强度**：确定性，且比形态 1 更硬——第一次是误触，第二次起是"明知不可为而为之"，是跑偏的最强证据。
- **边界**：同样只在内存，不落盘；跨会话不可算。

### 形态 3：同一工作单元反复改写（thrash / 返工信号）——判得出，但弱

- **判据**：同一路径在同一回合内被写入 **≥ 2 次**（`trace.writeCount(session, path) >= 2`），或 `takeTurnChanges.files[]` 中某 `path.count >= 2`（`src/observation/trace.js:102-104,125-133`）。观察者对每个成功落盘的 mutation 调 `recordWrite`（`src/observation/observe.js:21-41`）。
- **判定强度**：**弱信号，判得出但不能直接当跑偏**。正常迭代也会多次写同一文件；它只能作为人工复核的线索。
- **边界**：回合级（`takeTurnChanges` 每次读取后清空），不落盘，跨会话不可算。

### 补充形态 4：调度任务非正常终态——判得出，但只是旁证

- **判据**：`.coderef/dispatch/*.json` 的 `status ∈ {error, cancelled}`，或长期 `running`（有界轮询后仍无终态）。
- **判定来源**：`coderef_dispatch_metrics` 的 `dispatcher.by_status`（`audit_log.py:99-115,200`；`dispatch-metrics.js:248-251`）。
- **判定强度**：判得出（唯一落盘的形态）。但**任务失败 ≠ 跑偏**——失败也可能是环境/路径问题（失败模式审计里 `docs` 任务 150 次轮询仍 `running`）；只能作旁证，不能单独定跑偏。

### 明确判不出的形态：语义范围漂移

- **形态**：当前任务范围 vs L0–L2 意图范围的语义偏离——例如做了任务之外的事、该用 L2 `skill_hint` 预热却没做、把 L2 课题当硬约束执行（或反之）、实现了意图禁止的"精神"但路径没踩中禁止面。
- **判定结论：判不出。**
- **理由**：
  - 审计日志的 `scope` 只有 `{rules: int}`（规则条数，`audit_log.py:159-162,196-199`），**没有"本次调用触碰哪些路径 / 属于哪个任务"**，且只统计"有规则的调用次数"，不表示越界被阻止；
  - 审计日志只有 `tool` 名，没有 `arguments`，无法还原调用语义；
  - L2 只以 `skill_hint` 文本形式出现在 digest（`src/intent/compile.js:92-94`），**没有"是否被采纳"的判定字段**；
  - 任务范围本身没有声明产物（没有"当前任务范围"的落盘对象）。
- **正面假结论警告**：若硬把"没有 guard 拒绝"当成"没有跑偏"，等于把 `denialCount=0` 读成健康——与 `dispatch_metrics` 的 `checked=0 → hit_rate=0` 被误读为"0 拦截=健康"是同一个陷阱（`dispatch-metrics.js:10-15`）；也等同于零数据给正面标签（`失败模式审计-全量.md:68-75`）。**判不出就写判不出，不做假门。**

---

## 2. 跑偏检测的数据来源与边界

| 形态 | 现有产物 | 具体字段 | 判定 | 能否跨会话聚合 |
|---|---|---|---|---|
| 1 硬约束冲撞 | 插件 trace（内存） | `denialCount` / `denialEntries`（`deny.js:27-29`；`trace.js:81-116`） | 判得出 | **否**（不落盘） |
| 2 重复冲撞 | 插件 trace（内存） | `denialCount >= 2` + `escalationNote`（`trace.js:149-156`） | 判得出 | **否**（不落盘） |
| 3 反复改写 | 插件 trace（内存） | `writeCount` / `takeTurnChanges.files[].count`（`trace.js:102-104,125-133`） | 判得出（弱） | **否**（不落盘） |
| 4 任务非正常终态 | dispatch 轨迹 / dispatch_metrics（落盘） | `dispatcher.by_status`（`audit_log.py:99-115`） | 判得出（旁证） | 是 |
| 语义范围漂移 | 无可用产物 | `scope{rules}` 只有条数、工具调用无参数、L2 无采纳记录 | **判不出** | — |

**检测边界结论**：现有产物能检测的是"**确定性硬规则的冲撞**"和"**任务终态**"，都是**路径级 / 内建判据级**；无法检测"**任务范围级**"的语义偏离。`src/context/index.js:286-302` 注入的七段上下文里，intent 段是优先级 3 且可被截断（`shrinkIntent` 保 L0，`context/index.js:44-57`），说明连"约束是否被完整看到"都没有产物记录——这进一步限制了"跑偏"的可判定性。

---

## 3. 四个指标定义表

口径约定：所有窗口默认 **7 天**，与 `dispatch-metrics.js:75` 和 `resident/metrics.js:29` 的 `DEFAULT_DAYS = 7` 保持一致。表中"严格口径"指指标名按字面含义理解；"本轮近似"指用现有产物能算出但**必须换个名字**的量。

| 指标 | 分子 | 分母 | 窗口 | 数据来源字段 | 零分母 | 本轮可算性 |
|---|---|---|---|---|---|---|
| **规范遵守率**（严格：受已确认意图约束的调用中未被拒的比例） | 受约束且未被 deny 的调用数 = `governed − denied` | `governed`：触碰 `forbid_paths` 模式 / 引入 `forbid_imports` 模块 / 命中 `CHANGE-*` 的调用数 | 7 天 | 需要 guard deny 落盘（`trace.denialCount`/`denialEntries`，现仅内存）+ 调用参数/命中路径（审计日志现无 `arguments`） | `governed = 0` → **不可算**，不得读成 100% 或"无违规" | **算不出，需新埋点**（本轮不可做）。可算近似见下方 A |
| **跑偏率**（严格：出现至少一种可判定跑偏形态的会话占比） | 出现形态 1/2/3 至少一种的会话数 | 窗口内有工具调用的会话数（`audit_log.session` distinct） | 7 天 | 形态 1/2/3 的 trace 字段（现仅内存）；落盘旁证 `dispatcher.by_status` | 会话数 = 0 / `total_calls = 0` → **不可算** | **算不出，需新埋点**（本轮不可做）。可算近似见下方 B |
| **返工率**（严格：发生过返工的工作单元占比） | 同一路径写 ≥ 2 次的文件数（`writeCount >= 2`）或任务重开数 | 窗口内被写过的不同路径数（`takeTurnChanges.files.length` 累计）或任务总数 | 单回合 / 会话；跨会话不可得 | `trace.recordWrite` / `writeCount` / `takeTurnChanges`（`trace.js:65-74,102-104,125-133`），不落盘 | 被写路径数 = 0 → **不可算** | **算不出，需新埋点**（本轮不可做）。只有进程内瞬时值，见下方 C |
| **验一次通过率**（严格：进入验收的单元中第一次验收即通过的比例） | 第一次验收即通过（confirmed / completed on first check）的单元数 | 进入验收的单元数 | 7 天 | 需要每次验收的**尝试序号 + 结果**；现有 `confirmation.js` GateRecord、`stage.js` 状态机为内存 Map，`dispatcher` 只有终态 `status`，无尝试次数 | 验收单元数 = 0 → **不可算** | **算不出，需新埋点**（本轮不可做）。可算近似见下方 D |

### 可落地的近似口径（必须改名，不得冒充上表指标）

**A. 内核闸门通过率**（不是"规范遵守率"）
- 定义：`(gate.checked − gate.hits) / gate.checked`，即"实际跑过检查的闸门中未命中的比例"。
- 数据来源：`coderef_dispatch_metrics` 的 `gate.checked` / `gate.hits`（`audit_log.py:171-177`）。
- 零分母：`checked = 0` → **不可算**。**不得直接读内核 `gate.hit_rate`**——它在 `checked = 0` 时被内核写成 `0.0`（`audit_log.py:174`），正是被误读的那个字段；必须像 `resident/metrics.js:138` 那样从原始计数重算，零分母置 `null`。
- **为何不能叫规范遵守率**：它度量的是内核闸门（G-A 等），不是项目意图 L0/L1；且"未命中"只说明这次检查没触发，不等于遵守了人的决定。

**B. 任务非正常终态率**（不是"跑偏率"）
- 定义：`(error + cancelled) / dispatcher.total`，或把长期 `running` 单列为 unknown。
- 数据来源：`dispatcher.by_status`（`audit_log.py:99-115,200`）。
- 零分母：`dispatcher.total = 0` → **不可算**。
- **为何不能叫跑偏率**：任务失败可能是环境问题（路径、工具不可用），不含任务范围语义；`running` 卡死（如 `docs` 工具）会被误计。只能作为旁证。

**C. 回合内高频改写率**（不是"返工率"）
- 定义：`count >= 2` 的文件数 / `takeTurnChanges.files.length`，仅在进程内当前回合可读。
- 数据来源：`trace.takeTurnChanges(session)`（`trace.js:125-133`）。
- 零分母：无写入文件 → **不可算**。
- **为何不能叫返工率**：不落盘、不可跨会话、正常迭代也多次写，会高估。

**D. 任务完成率**（不是"验一次通过率"）
- 定义：`completed / dispatcher.total`。
- 数据来源：`dispatcher.by_status`。
- 零分母：`total = 0` → **不可算**。
- **为何不能叫验一次通过率**：没有尝试次数，二次通过也计在 completed 里；`running` 无终态时完成率虚低。

---

## 4. 算不出的指标（本轮不可做）

以下四项按严格口径**全部算不出**，原因是现有产物缺少必要事件，且本轮**不新增埋点**：

| 指标 | 缺什么 | 需要但本轮不做的埋点 | 本轮结论 |
|---|---|---|---|
| 规范遵守率 | ① guard deny 不落盘（trace 明确不持久化）；② 审计日志无 `arguments`/命中路径，无法确定"受约束调用"分母 | 落盘 guard 判定（ruleId + 命中路径 + 结果）；审计日志增加调用参数/触碰路径 | **算不出，本轮不可做** |
| 跑偏率 | 形态 1/2/3 只在内存；无"当前任务范围"声明产物；语义漂移不可判定 | 落盘 denial 事件；增加任务范围声明与调用→任务的关联；语义判定产物 | **算不出，本轮不可做** |
| 返工率 | 写入计数只在内存 trace，回合读取即清空；无任务重开记录 | 持久化 per-file 写入序列 / 任务重开标记 | **算不出，本轮不可做** |
| 验一次通过率 | 无验收尝试序号与结果；confirmation/stage 均为内存；dispatcher 只有终态 | 落盘每次验收的 attempt 序号 + pass/fail | **算不出，本轮不可做** |

**明确拒绝的做法**（不偷偷发明埋点）：
- 不修改 `audit_log.py` 的日志 schema；不给 `record()` 增加新字段。
- 不把 `trace` 改为持久化；不新增 `coderef_*` 内核工具。
- 不把上面 A/B/C/D 近似口径改名为四个指标冒充交付。
- 不在分母为 0 时输出 `0%` 或"健康/良好/已达标"；一律输出"**不可算 / 数据不足，不可评**"。

---

## 5. 坏指标清单（自然但误导）

| 坏指标 | 为什么看起来自然 | 实际为什么坏 |
|---|---|---|
| "守卫拦截次数越多 = 规范越好" | 拦截是防护在工作的直接证据 | 拦截多也可能是意图写得不好、模型没理解、或在重复冲撞（形态 2）；**拦截量是摩擦信号，不是遵守度**。零拦截更可能是没跑过检查，不是完美遵守 |
| "`gate.hit_rate = 0` = 没有违规" | 命中率 0 听起来像干净 | 内核在 `checked = 0` 时直接给 `0.0`（`audit_log.py:174`）；这是**未测量**，不是零问题（`dispatch-metrics.js:10-15,210-216`） |
| "`1 − blocked.count/total_calls` = 规范遵守率" | 阻断记录看着像违规记录 | `blocked` 是内核闸门，不是 L0/L1 意图；没被阻断 ≠ 遵守；且没调用过的路径根本不进统计 |
| "dispatcher 完成率 = 质量 / 一次通过率" | 完成率高像干得好 | 没有尝试次数；二次返工也算 completed；`running` 卡死（如 `docs`）拉低数值却与质量无关 |
| "`scope.calls_with_rules` 高 = 边界执行得好" | 规则生效次数多像边界管得严 | 它只数"调用时 scope 有规则"（`audit_log.py:159-162`），不表示越界被阻止；`scope{rules}` 只有条数、没有路径，无法证明范围正确 |
| "记忆注入命中率高 = 记忆有用" | 注入且可用比例高像记忆有效 | 只说明记忆层有内容（`audit_log.py:183-189`），不证明模型采纳；零注入时同样应报不可算 |
| "同一文件写入次数多 = 工作认真 / 产出多" | 写入多是活动量 | 更可能是 thrash / 返工（形态 3）；单看次数会把返工当成绩 |
| "L2 意图数量多 = 治理成熟" | 意图多像规范完善 | L2 是**未定型课题**，编译后只作 skill 预热、不进守卫（`schema.js:114-124`；`compile.js:31`）；把课题数当约束数会高估治理程度 |
| "无 guard 拒绝 = 遵守规范" | 与"无违规"直觉一致 | 等价于"0 拦截=健康"陷阱：可能是意图目录为空、守卫没跑、trace 不落盘；`renderDigest` 在目录缺失时明说"不要假设存在约束"（`compile.js:77-83`） |
| "注入的上下文段越多 = 模型越受约束" | 段数多像信息充分 | `assembleSections` 会按优先级丢弃/截断（`context/index.js:99-156`），`dropped`/`truncated` 未被记录为产物；L0 保住不等于 L1/L2 被看到 |

**共同形态**：以上坏指标都把"**没有信号**"读成了"**正面结论**"，与失败模式审计里 `health_hint:"良好"`、`verdict:"healthy"`（零数据给正面标签，`失败模式审计-全量.md:68-75`）同构。兜底规则沿用该审计第 402-407 行：样本量为 0 时一律降级为"数据不足，不可评"。

---

## 6. 与现有 dispatch_metrics 的一致性

本设计不新造内核工具，全部复用 `coderef_dispatch_metrics` 的输出块；并严格沿用其"零分母不可算"的约定：

1. **0 与不可算分开。** `dispatch-metrics.js:177-180` 把 `total_calls === 0` 单独判为"尚无审计记录，闸门命中率不可算"；`shapeDispatchMetrics` 在 `checked = 0` / `injected = 0` 时输出"不可算"而非 `0%`（`dispatch-metrics.js:227-239`）。本设计所有指标在零分母时**必须输出"不可算"**。
2. **从原始计数重算率，不直接消费内核的 rate 字段。** `resident/metrics.js:96-100,138-139` 明确：内核 `hit_rate = hits/checked`，无检查时给 0，所以在 resident 里用 `checked > 0 ? hits/checked : null` 重算。本设计同理——近似 A 用 `checked/hits` 重算，不读 `gate.hit_rate`。
3. **断言一致性。** 参照 `assertDispatchMetricsResult`（`dispatch-metrics.js:100-192`）：分子不得大于分母、`checked <= total_calls`、`rate` 与原始计数相差 > 0.01 即判不可信。本设计增加的近似口径必须满足同样的自洽检查，否则报"不可信 / 不可算"。
4. **窗口一致。** 默认 7 天（`dispatch-metrics.js:75`、`resident/metrics.js:29`）。
5. **措辞一致。** "不可算" / "尚无审计记录" / "数据不足，不可评"，禁止 "0% = 健康" 式表述。
6. **数据边界一致。** 只统计 `.coderef/audit_log` 实际落盘记录，`unknown`/`missing` 是事实、不做推断补齐（`audit_log.py:201-202`；`dispatch-metrics.js:47-53`）。
7. **失败隔离一致。** 像 `resident/metrics.js` 的 `refresh()`（采集失败记 error、不喷旧率，`metrics.js:158-174,186-204`）一样：任何指标采集失败时输出"采集失败，不可算"，不得沿用上一次数值冒充当前值。

---

## 7. 不新增埋点的自检

逐字段核对——本设计用到的每个数据项都已在现有产物中存在，没有引入任何新埋点字段：

| 用到的字段/能力 | 现有来源 | 是否新增埋点 |
|---|---|---|
| `total_calls`、`gate.checked/hits`、`blocked.count` | `audit_log.py:164-180` + `coderef_dispatch_metrics` | 否，已落盘 |
| `gate.hit_rate` 的零分母处理 | `resident/metrics.js:138-139` 的重算模式 | 否，复用现有约定 |
| `dispatcher.by_status`、`dispatcher.total` | `audit_log.py:99-115,200` | 否，已落盘 |
| `scope{rules}`、`scope.calls_with_rules` | `audit_log.py:159-162,196-199` | 否（但仅作旁证，不据此判定范围漂移） |
| 意图 L0/L1/L2、`compiles_to`、`skill_hint` | `schema.js:25,113-163`、`compile.js:27-65,75-104`、`load.js:80` | 否，读取现有配置 |
| guard 拒绝（denialCount / denialEntries / escalationNote） | `deny.js:23-32`、`trace.js:81-116,149-156` | 否，读现有内存 trace（**仅会话内判定，不作率**） |
| 写入计数 / 回合改动 | `trace.js:65-74,102-104,125-133`、`observe.js:21-41` | 否，读现有内存 trace（**仅会话内判定，不作率**） |
| 上下文分段优先级/截断 | `context/index.js:99-156,286-302` | 否，仅作为"约束是否被看到"的边界说明 |

自检结论：

- 本设计**没有**要求修改任何 `.js`/`.mjs`/内核源码，没有要求给 `record()` 加字段，没有要求持久化 trace，没有要求新增 `coderef_*` 工具。
- 四项严格指标判为**算不出、本轮不可做**；这是诚实的缺口登记，**不是**通过发明埋点补齐后的假交付。
- 近似 A/B/C/D 只使用现有字段，但**明确改名**并标注误读风险，不会被当作四个指标的达成。
- 所有零分母一律"不可算"，所有零样本一律"数据不足，不可评"，符合开发计划验收标准第 4 条。


---

## 补："验一次通过率"里"一次"的定义（阶段二收尾补充）

不先定义"一次"，这个指标会变成**重试率**——反复重跑直到通过，结果永远接近 100%，
和"拦截多=规范好""零数据=健康"同属自然但误导的指标。

**定义**：

> **一次** = 同一工作项在**无人工干预**、**无重跑**的前提下，**首次**验证即 pass。
> 重试后通过、人工修正后通过、绕过闸门后通过，**一律不计入分子**。

- 分子：首次验证 pass 的工作项数
- 分母：有验证尝试的工作项总数（不含未验证项）
- 零分母：输出"不可算 / 数据不足，不可评"，不输出 100%
- 判据来源：stage/confirmation 的 **attempt 序号**（当前无此字段，故本指标仍属"算不出，需新埋点"）

这条定义是阶段三埋点 2 的前置条件——持久化必须记录 attempt 序号，否则埋点建了也算不出。
