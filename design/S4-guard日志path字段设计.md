# S4：`dsh-guard.jsonl` 是否加 `path` 字段 —— 两案并列设计

> 阶段十五 S4 批（追溯补强设计）。**只出设计，不改代码、不改任何既有 md、不改 `docs-claims.json`、不改内核。** 本轮唯一新建文件即本文。
> 本文不替人拍板：方案 A / B 并列，代价各自列明，末尾「待用户拍板」。
> 不发明任何新字段：`trace_id` / `artifact_id` / `gap_ref` / `issue_id` / `denial_id` / `probe_run_id` / `git_hash` / `work_item_id`（往 guard 日志里加）均不在本文建议内。

---

## 0. 先纠一个关键事实（否则改动清单会开错）

`dsh-guard.jsonl` **不是** `recordDenial` 写的。两套东西必须分清：

| 名字 | 写哪里 | 真实调用点（grep 核实） |
|---|---|---|
| `denialLog.record(kind, event)` | 落盘 `.coderef/audit_log/dsh-guard.jsonl` | 生产：`src/index.js:264`（guard_denial）、`:275`（guard_error）、`:297`（guard_error / ROLE-GUARD）、`:301`（guard_denial / ROLE-GUARD）；测试直连：`test/telemetry.mjs:86,109,134` |
| `trace.recordDenial(session, ruleId, role)` | **只进内存** `trace.denials` 计数（`src/observation/trace.js:118-122`） | 生产：`src/guards/deny.js:28`、`src/roles/subagent.js:117`；测试：`test/smoke.mjs:297-298`、`test/trace-role.mjs:24,36,41,67,74`、`test/roles.mjs:150`（stub） |

所以「给 `dsh-guard.jsonl` 加 path」的落点是 `denial-log.js` 的 record 结构 + `index.js` 的 event 构造；`recordDenial` 调用点只在「要不要同步改内存 trace」这个子问题里才相关。**本文把两组调用点都列全，但默认不把内存 trace 的改动算进 A 的最小面。**

---

## 1. 事实基线（全部 grep / 读码核实）

- 字段全集：`src/observation/denial-log.js:57-70` 逐行写出 `ts`、`session`、`turn`、`rule_id`、`tool`、`kind`、`intent_id`、`reason`，加条件字段 `role`（`:62-63`）。**无 path、无 git hash、无 work_item_id**。即旧记录 8 字段（无 role）/ 9 字段（有 role）。
- `role` 的写法是「缺值就不写字段名」（`:62-63`），这是兼容性模板。
- event 构造：`guarded()` 在 `src/index.js:253-259`，`roleGuarded()` 在 `:284-290`，都只有 session/role/turn/tool；4 个 `record` 调用靠 `...event` 展开。
- guard 判定时**已经**握着被拒路径，来源全是现有 `exec.arguments`：
  - `touchedPaths(exec.name, exec.arguments)`（`src/guards/patch.js:48-63`）：`write`/`edit` 取 `args.file_path`；`apply_patch` 取 `args.input` 解析；`str_replace_editor` 取 `args.path`（`command==='view'` 排除）。已被 `src/guards/index.js:41,86`、`src/roles/auditor.js:81`、`src/roles/write-scope.js:117` 使用。
  - `publishedText`（`src/guards/imports.js:64-85`）同样取 `file_path`/`path`/apply_patch 头，判定处已算出 `rel`（`:102-103`）。
  - `src/guards/change.js:87` `exec.arguments?.file_path`；`:74` `removedPaths`；`:107` 用 `relativeTo` 得到相对路径。
  - `src/guards/index.js:47,93` 的 `rel` 就是匹配用的相对路径。
  - **例外**：shell 守卫只从 `exec.arguments` 拿命令行文本（`src/guards/shell.js:30` → `patch.js:86-92`），不静态解析路径（见 `shell.js:4-8` 注释）。shell 拒绝的 path 只能为空——这是「不新增采集」约束下的硬边界。
- git 侧复核：仓库共 27219 条提交，`--grep=work_item_id` / `--grep=L0-0001` / `--grep=GOV-` 合计 0 命中（与 R7 §3 R4 一致）。
- 术语校准：团队口径说「D6 的一半」，但 `mods/design/G-交付物契约与追溯模型.md:171` 的 D6 是「G1 转 probe → 事后追溯」（内存 probe 证据 / verdict 不落盘），**不是**拒绝记录到文件的断点。本文讨论的断点对应 `mods/design/R7-追溯最小关联设计.md:105` §5.3 与 §3 R3（`:67`）。加 path 不改变 D6 的判定。

---

## 2. 方案 A：加 `path`

### A.1 改动清单（最小面）

| # | 文件:行号 | 改什么 | 是否必需 |
|---|---|---|---|
| A1 | `src/observation/denial-log.js:57-70` | 在 append 对象里增加可选 `path`，沿用 `role` 的条件写字段风格（`:62-63`）：仅当 `typeof event?.path === 'string' && event.path.length > 0` 时写 `path`，否则字段名不存在 | 必需 |
| A2 | `src/index.js:253-259`（`guarded()` 的 event） | 增加 `path`，从 `resolved.name` + `resolved.arguments` 用现有 `touchedPaths()` 取第一项；取不到写空/不写 | 必需（覆盖 `:264`、`:275` 两个 record 调用） |
| A3 | `src/index.js:284-290`（`roleGuarded()` 的 event） | 同上，覆盖 `:297`、`:301` | 必需 |

4 个 `denialLog.record` 生产调用点（`src/index.js:264,275,297,301`）都通过 `...event` 展开，**不需要逐个改**；`read()`（`:78-108`）也无需改（`JSON.parse` 原样返回）。

**改动量口径（汇报用）**：生产代码 2 个文件 / 3 处代码点；`denialLog.record` 的生产调用点 4 处但 0 处需逐个改；测试直连 `denialLog.record` 的 3 处（`test/telemetry.mjs:86,109,134`）也不需要为 path 改调用，只改断言（见 A.4）。

**若坚持把「所有 `recordDenial` 调用点」也改**（即同步内存 trace，不是 JSONL 必需）：生产 2 处（`src/guards/deny.js:28`、`src/roles/subagent.js:117`）+ 测试 8 处（`test/smoke.mjs:297,298`；`test/trace-role.mjs:24,36,41,67,74`；`test/roles.mjs:150` 是 stub），并要改 `src/observation/trace.js:118-122` 的签名与 `denialEntries()`（`:151-156`）。**这会把改动面从 3 处扩大到 13+ 处，本文不推荐也不决定。**

### A.2 path 从哪取（只用已有 `exec.arguments`，不新增采集）

在 `guarded()` / `roleGuarded()` 里复用 `touchedPaths(resolved?.name, resolved?.arguments)`（已由 `src/guards/index.js:19` 导出），取 `paths[0]`。它覆盖 `write`/`edit`/`apply_patch`/`str_replace_editor`，且**这些守卫判定时本来就算过同一个值**（`src/guards/index.js:41,86`、`src/guards/imports.js:96`、`src/guards/change.js:87`、`src/roles/auditor.js:81`、`src/roles/write-scope.js:117`）——记录的是判定已有事实，不是发明新语义，也不新增埋点。

硬约束：**path 提取不得破坏 fail-open**。`test/telemetry.mjs:170-183` 用 `arguments` 为 Proxy 的 exec 让 guard 抛错，断言 `guards[0](throwing) === undefined` 且落 `guard_error`。event 构造在 `try` 之外（`src/index.js:253-259` / `:284-290`），若裸调 `touchedPaths` 会因 Proxy 抛错而把整个 wrapper 打炸。因此提取必须包在独立 try/catch（或挪进 try 后回写），失败时 path 留空——这是 A 方案的必做实现约束，不是可选优化。

**例外与空值**：shell 守卫的 path 为空（`src/guards/shell.js:4-8,30`）；`guard_error` 是异常不是拒绝，path 可能为空；`apply_patch` 多文件时 `touchedPaths` 返回多条，取 `[0]` 只记第一条——是否改成数组是待拍板子项，本文不决定。

### A.3 兼容性（旧记录怎么读）

- 写侧：旧 8 字段（无 role）/ 9 字段（有 role）记录继续原样产生；A1 只在 event 带 path 时多写字段。历史文件不回填、不迁移。
- 读侧：`read()`（`src/observation/denial-log.js:78-108`）不设默认值、不拒绝缺 path 的行；消费者必须用 `typeof entry.path === 'string'` 判断，缺 path 时行为与今天完全一致。
- 不得把「缺 path」读成「没有文件被拒」——与 R7 §5.6（`R7:108`）的 best-effort 缺口同理：证据缺失不等于事件没发生。
- 字段集合从 8/9 → 9/10（path 可选），字段名冲突时不覆盖既有键。

### A.4 能救回什么 / 代价

**救回（仅这些）**

- 拒绝记录 → 被拒文件路径（意图资产 / 意图 / import / change / write-scope / auditor 类），R7 §5.3（`R7:105`）从「断」变为「部分通」。
- 可按 path 聚合回答「哪类文件最常被拒」、同一文件反复被拒的次数——之前只能按 `rule_id` 聚合。
- `role` / `session` 的既有 join 不变，不改变任何判定逻辑。

**仍救不回（必须与 A 同时说明）**

- **加 path 后仍不能自动连到 git commit**：内核不写 commit hash，commit message 在 27219 条提交里对 `work_item_id`/`L0-0001`/`GOV-` 0 命中；R7 §5.4（`R7:106`）与 §3 R4（`R7:68`）仍是「断」。能做的只是时间窗/路径的人工推断，不是证据。
- path 是**工具参数声明的目标**，被拒意味着没写入；它不是变更产物，不能当「已改文件」证据。
- R7 §5.1/5.2（工作项↔治理库、gap_key↔intent_id）、§5.5（非意图类拒绝 intent_id 为空）、§5.6（写失败丢证据）、§5.7（三套 session）、§5.8（变更↔差距/工作项）全部不变。
- G §5 的 D1–D10 判定全部不变；D2 的「意图→变更」仍未修复（`G:167`）；不宣布端到端可追溯（`G:177`）。
- shell 拒绝、多文件 apply_patch 只记首路径、`guard_error` 无 path 等子集限制。

**代价清单**

1. 改动面：生产 2 文件 / 3 处；若同步 trace 则 13+ 处（A.1）。
2. JSONL schema 变化：可选字段 path 进入 schema；老 fixture（如 `test/metrics.mjs:62`、`test/metrics-snapshot.mjs:195` 的 `writeJsonl`）多一个字段无害，但精确 key 集合断言会失败。
3. 测试影响：`test/telemetry.mjs:85-106` 的 `assert.deepEqual(Object.keys(entry).sort(), [...8 keys])`（`:95-97`）必须更新；Proxy fail-open 用例（`:170-183`）必须仍然通过；`test/denial-role.mjs:73-75,85-86`、`test/trace-role.mjs:115-118`、`test/guard-behavior.mjs:88`、`test/r1-human-role.mjs:123,154` 只读具体字段，预计不受影响。建议新增：path 落盘、缺 path 兼容、shell path 为空、Proxy 不破坏 fail-open 四项断言。
4. trace 与 denial-log 字段一致性：`denialEntries()`（`src/observation/trace.js:151-156`）返回 `{ruleId,count,role}`，没有 path；加 path 后两者结构更不一致。要么接受「内存用于升级判定、落盘用于事后度量，结构不必对齐」，要么同步改 trace（扩大改动面）。**这是待拍板子问题，本文不选。**

### A.5 可选落点 A2（判定时精确传 path，不推荐也不决定）

另一种做法：在每个 `deny()` 调用点把 path 传进 `deny()`（`src/guards/index.js:51,99`、`src/guards/change.js:76,108`、`src/guards/imports.js:113`、`src/guards/shell.js:41` 等），再改 `src/guards/deny.js:23-32` 签名与 `trace.recordDenial` 透传，最后在 `src/index.js` 的 4 个 `record` 处取用。优点是能拿到 guard 判定时的 `rel`（已规范化）而不是重新解析；缺点是改动面大、要动 `deny()` 与 trace，**超出「不新增埋点」的最小语义**。本文并列登记，不替人选择。

---

## 3. 方案 B：不加 `path`

保持现状：`dsh-guard.jsonl` 字段全集仍是 `src/observation/denial-log.js:57-70` 的 8/9 字段，追溯止于「意图级拒绝」（R7 结论原文 `R7:5`、`:112`、`:125`）。收益是 0 代码改动、0 schema 变化、0 测试断言改动，拒绝记录的语义保持纯粹（只记判定，不记调用方声明的目标）。

**代价（永远答不了的问题）**

- R7 §5.3 / §3 R3（`R7:67,105`）：一条拒绝 ↔ 被拒文件 / 提交——永远断；「哪类文件最常被拒」永远算不出。
- R7 §5.4 / §3 R4（`R7:68,106`）：commit ↔ 意图 / 工作项 / session——永远断（A 方案也救不了，但 B 连路径这一半也没有）。
- R7 §5.5（`R7:107`）：非意图类拒绝（`ROLE-GUARD` / `CHANGE-0x` / `INTENT-ASSET` / `guard_error`）的 `intent_id` 为空——永远断。
- G §5 D2（`G:167`）：意图 → 变更——继续断；D1（`G:166`）工作项 → 意图、D5（`G:170`）变更 → 差距/工作项也继续断。
- R7 §5.6（`R7:108`）：缺记录 ≠ 未拒绝——继续断；§5.7（`R7:109`）三套 session 不通——继续断；§5.8（`R7:110`）变更↔差距/工作项——继续断。
- 结论口径不变：K §5 的 D1/D2「部分缓解，未修复」、G §5 第 177 行「端到端可追溯不成立」继续有效。

---

## 4. 两案共同局限（选 A 也不消失）

1. 内核不写 commit hash；commit message 无关联 token（27219 提交 / 0 命中）——拒绝记录到 commit 之间**没有**证据链，只有时间窗推断。
2. guard 日志写入 best-effort（`src/observation/denial-log.js:7-8,37-44`），写失败只 warn；证据可能缺失。
3. path 来自工具参数声明，不等于磁盘实际变更；被拒 = 未写入。
4. 三套 session 语义不同、无映射（G D9，`G:174`；R7 §5.7，`R7:109`）。
5. `work_item_id` 可为空、不与治理库校验（R7 §4.2，`R7:90-92`）；`gap_key` 与 `L0-*` 不同源（G D1，`G:166`）。
6. 非意图类拒绝 `intent_id` 为 `''`（`src/index.js:86-92,250,264-269,275,297,301`；R7 §5.5，`R7:107`）。
7. shell 命令不可静态解析路径（`src/guards/shell.js:4-8`）。
8. 不宣布 D1/D2 修复、不宣布端到端可追溯；本设计不实现任何「需新机制」项。

---

## 5. 待用户拍板（本文不替人决定）

| # | 待决问题 | 本文立场 |
|---|---|---|
| P1 | 加还是不加 path（方案 A / B） | 两案并列，无推荐 |
| P2 | 若加：用 A.1 单点取 `touchedPaths`（覆盖 4 个 record 调用）还是 A.5 逐 `deny()` 传参 | 并列登记，不选 |
| P3 | 若加：path 缺值写空串还是不写字段；多文件 apply_patch 记首条还是数组 | 建议沿用 role 的「缺值不写字段」，但**不拍板** |
| P4 | 若加：是否同步改内存 trace（`deny()` + 13+ 调用点）以对齐字段 | 列为子问题，不选 |
| P5 | 若加：是否接受更新 `test/telemetry.mjs:95-97` 的 key 集合断言 | 列为必然后果，不替人同意 |
| P6 | 是否重新给断点编号（团队口径 D6 vs G §5 原文的 probe D6） | 仅指出术语差异，不改任何文档 |

**明确拒绝替人决定的部分**：是否值得为「拒绝记录 → 被拒文件」这半跳追溯付出 JSONL schema 变化和测试断言改动；path 算「已有事实的记录」还是「新语义的引入」；是否把改动面扩大到内存 trace 与全部 `recordDenial` 调用点；是否改测试断言与文档编号。**以上全部留给拍板。**

---

一句话：**方案 A 用现有 `exec.arguments` 把「拒绝 → 被拒文件」这一跳补成部分可追，但到 git commit 仍断；方案 B 零改动，但这一跳永远断。选哪个由用户拍板，本文不做选择。**
