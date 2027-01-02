# 确定性上下文供给层契约（6.7.0）

> 一句话：**CodeRef 不止是审计报告插件，而是面向 AI 的「确定性代码上下文供给层」**——
> 把编译好、可核验、带证据的代码事实供给模型；判定不靠模型猜，不知道就写不知道。
>
> 本文件是 6.7.0 的对外口径（承接 `docs/audit-agent.md` §9 的机器接口与 §10 的 6.7.0 核对）。
> 前因与吸纳来源见工作区调研报告（RAGFlow agent-native database 对标）。

## 1. 三层分工

| 层 | 谁 | 负责什么 | 不做什么 |
|---|---|---|---|
| 模型层 | 大语言模型 | 理解、解释、合成人话 | 不判定代码事实、不编造证据 |
| harness 层 | 宿主 DSH（`dsh` / `dsh-skill-center` 等） | 编排：决定何时调工具、何时注入、何时停、人闸与角色 | 不生产事实、不改判定口径 |
| 供给层 | **CodeRef（插件 + 内核）** | 供给编译过、受治理、可追溯的代码事实（结论 + 证据 + 血统 + 门槛） | 不替模型下结论、不改被测源码 |

一句话：**harness 编排，CodeRef 供给事实，模型只负责理解与表达**。

## 2. 交付单位：ClaimBundle（结论—证据成对）

没有可定位出处的说法不是结论，只是**线索**。带出处的结论一律成对交付：

```jsonc
{
  "claim": "命令注入（AGENT-SEC-01）",          // 一句结论
  "evidence": {
    "file": "src/server/files.js",               // 相对项目根
    "line": 42,                                   // 可缺省（文件级结论）
    "fp": "sha256:1a2b3c4d",                      // 文件内容指纹：sha256 前 8 位（复用 evidence-fingerprint，不另造哈希）
    "freshness": "fresh"                          // fresh | stale | missing | unproven
  },
  "located": true                                 // false = 未定位（只能当线索，不当作已核实的结论）
}
```

- **`freshness` 语义（6.7.1 统一口径）**：`fresh`（文件指纹与记录一致；**没有历史记录指纹时以本次现算快照标 `fresh`**——只表示此刻可读、指纹可算，不代表与过去一致）；`stale`（记录了指纹且与现在不一致 → 旧结论需复检）；`missing`（文件不在了）；`unproven`（根外/读不到/算不出可用指纹，无法给出可复算依据）。（`claim-evidence.js` 与本节一致：无记录指纹 → `fresh`。）
- **无定位**（没有文件路径）：`located=false`、`evidence=null`，报告里写「证据：未定位（只作线索，不当作已核实的结论）」，**不冒充结论**。
- 渲染规则：人话报告「定位」行附 `证据 sha256:xxxxxxxx · fresh`；注入里的架构身份证据引用附 `［sha256:xxxxxxxx · fresh］`。其余注入遵守既有口径「只报类别与件数，细节回工具取」。
- **「怎么验」一行（6.7.2）**：人话报告中命中映射的条目在「定位 / 证据」之后可多一行 `怎么验（建议验证，未执行）`——按规则族给一句最小验证动作；**当前审计报告实际覆盖 `AGENT-SEC` 的边界（11/25/26/70）与注入类两族**；`PARAM-*`（参数四值）/ `CHANGE-*`（错误修法用例 / 引用搜索）映射属守卫码、为守卫拒绝预留，不会出现在由内核 findings 生成的审计报告里；未归类不出行（宁缺勿编）；它是**尚未执行的建议**，不是「已验证」（`report/verify-hints.js`）。

## 3. 三种交付面

| 交付面 | 形态 | 契约位置 |
|---|---|---|
| ① 常驻注入 | `agent/pre-step` 每轮（相关回合）注入四段摘要 + 证据门槛提示 + 结构证据；预算 `maxDigestBytes=4000` | `coderef-dsh/src/context/index.js` |
| ② 成果清单 / 只读路由 | `GET /plugin/coderef/artifacts?session=<id>`：8 类成果（report-plain / audit / wiki / canvas / knowledge / memory / intent / governance），带 `status`、`source`、`coverage`、`provenance` | `docs/audit-agent.md` §9.1、`coderef-dsh/src/artifacts/` |
| ③ 机器接口（团队接入） | 内核 MCP stdio（`python -m core.mcp_server`）→ `tools/list`/`tools/call`；只读 HTTP；落盘产物（`.coderef/`、`docs/wiki/`） | `docs/audit-agent.md` §9、§10 |

### 3.1 成果血统（provenance，6.6.39）

`artifacts[]` 的非 missing 条目带 `provenance`：

```jsonc
{
  "generator": "report/plain-page（人话报告页生成器）", // 固定可读的生成方
  "generatedAt": 1798604437394,                        // 最新产物文件 mtime；拿不到退回 updatedAt，再没有 null
  "files": [                                           // 最多 3 个真实产物文件
    { "path": ".coderef/report/plain/index.html", "fingerprint": "sha256:5930259b", "bytes": 681, "mtime": 1798604437393 }
  ],
  "stale": "unknown",                                  // true | false | "unknown"
  "note": "产物未记录来源指纹，无法自动判断是否过期；可用文件指纹复核产物是否被改动"
}
```

- `stale` 只在有确定依据时给 `true`：**人话报告页比最新 `audit_findings_*.json` 更旧 → true**（提示可能已过期）。
- 没有记录来源指纹的成果如实写 `unknown`，**不把「不知道」说成「未过期」**。
- 侧栏「成果」页展示：生成方 / 来源指纹 / 是否过期（`true` 琥珀提示，`unknown` 写未知）。

## 4. 门槛、策略与回放（6.6.37–6.6.41）

| 机制 | 值 / 行为 | 备注 |
|---|---|---|
| 相关性门 `injectMode` | `auto`（默认：仅与项目/代码/审计/治理/白名单等相关回合注入）/ `always` / `off` | 缺 `messages` 的旧宿主保持旧行为 |
| 记忆契约 G-E / `CODEREF_AUTO_SETUP`（6.7.9 口径登记） | dsh 以上下文注入替代「写 AGENTS.md 规则文件」：`CODEREF_AUTO_SETUP=0`（不自动写项目规则文件）；内核 G-E 仅在「已装记忆契约（5.x 老项目）」时为真 → 新项目不触发 G-E 是设计一致；**不恢复 AUTO_SETUP** | 如未来要 G-E 在 dsh 生效，需先定义「dsh 语境下的记忆契约」 |
| 工作方向门 `workDirection` | 宿主服务/事件或静态 `options.workDirection`；`writing` → 工具 0、守卫 0、注入 0 字节、自动审计关 | 切回 `coding`/`all` 自动恢复；服务缺失向后兼容 |
| 证据门槛 `evidence-gate` | 四态 `none`（没审计过）/ `insufficient`（过期或全无定位）/ `partial` / `sufficient`；只有前两态注入一行 `[证据不足] 原因 → 下一步：\`coderef_audit\`` | 不编结论、不沉默 |
| 熔断 `circuit-breaker` | 连续失败 3 次 → 跳过 60 秒；冷却到期只放 1 个探针；成功关闭、失败重开 | 熔断期间 = 不做这道门（保持旧行为、不丢证据） |
| 工具策略 `toolPolicy` | `full`（默认 66 条不变）/ `core`（核心 14 条）/ `auto`（开治理闭环或配角色 → full，否则 core） | 默认不变；`writing` 仍最优先 0 工具 |
| 事件日志与回放（6.6.41 / 6.7.1 收紧） | `.coderef/dsh/events/events-YYYYMMDD.jsonl`（独立目录，不写 `audit_log/`）只追加（`seq`/`ts`/`kind`/`payload`；按天 + 数值序号滚动）；**默认不落用户消息原文**（`inject_relevance` 默认只记 `latestChars`/`latestSha1`/`related`，6.7.5 起附 `policy`/`determination`，不落原文）；`scripts/replay-events.mjs` 重算 `evidence_gate` 与 `inject_relevance` 并 diff（无原文时只做结构自洽校验） | 退出码 0 无漂移 / 1 有漂移 / 2 无日志；单写者假设（并发写不保证 seq 唯一）；当前覆盖 pre-step 两门 + 6.7.8 的 `guard_decision`（守卫拒绝/抛错只记 `ruleId`/`decision`/`tool`/`argsSha1`，不落参数原文/路径；允许的决定不记；回放只做结构自洽校验）；fork 留 6.7.x |
| 门三态 `policy` / `determination`（6.7.5，trustgraph 借鉴） | 统一三态 `allowed` / `filtered` / `violation`；pre-step 事件只增 `policy` + `determination` 两个字段（相关性门 `false` → `filtered`；证据门槛 `none`/`insufficient` → `filtered`；其余 `allowed`）；`policyEvaluation()` 产出 `policy.evaluation` 事件形状（非法输入 → `null`，不编状态） | **只记录，不改任何门既有判定**；6.7.6 起未知状态返回 `null`（不再 fail-open 成 `allowed`），`policyEvaluation(null)` 返回 `null`；replay 仍只比既有字段（带三态字段的事件 0 漂移；实测条均 +53 B，见 `docs/experiments/trustgraph-ab-6.7.5.md`） |
| 规则本体 `rules/ontology.js`（6.7.5） | v1.0 登记 17 条（active 16 + observed 1：`FALSY-01`）；`validateRulesOntology()` 与真源（`param-rules.json`、`CHANGE-01..06`、`verify-hints` 检查类）交叉校验（6.7.6 起**双向**：本体多出的幽灵 guard/code、未知或重复 `hintClass`、与 `verify-hints` 映射不符、title 漂移均报错；CHANGE 真源为 `guards/change.js` 导出的 `CHANGE_RULE_IDS`），漂移即报错；`observation` 不得 `active`，必须带 `scanner` + 正/反例；`isFindingRule('FALSY-01') === false`；空真源拒绝给 ok（exit 2） | 运行时真源不变（`param-rules.json` / `verify-hints.js`）；本体只是登记册 + 校验；`falsy-scan` 扫描前读本体，本体未登记 / `deprecated` → 自动停用 |
| 上下文包 + PROV 映射（6.7.5，opt-in） | `scripts/context-bundle.mjs [项目根] [--out <file>]` 输出 `coderef.context-bundle/1`：8 类产物（`provenance` + `prov`：`prov:Entity` → `prov:wasGeneratedBy`（`prov:Activity{atTime, wasAssociatedWith(Agent)}`）→ `prov:wasDerivedFrom`（源文件 + `sha256` 短指纹））+ `rulesOntology` 摘要 + `digest`（去 digest 后的规范 JSON sha256，与 `JSON.stringify` 语义对齐；`verifyBundleDigest` 可校验篡改） | 纯只读、默认只打 stdout（`--out <file>` / `--out=<file>` 才写文件）；`project` 只留 basename（不含用户路径）；不进入注入 / UI / 判定路径；同输入两次构建 digest 相同 |
| 守卫事件 + 材料指纹 + 脱敏闸门（6.7.8 收尾） | `guard_decision`（只记 `ruleId`/`decision`/`tool`/`argsSha1`，不落原文；回放只做结构校验）；`report/material-fingerprint.js`（`snapshotMaterial` / `verifyMaterial`，未接实时流程）；`report/redact.js` 接到 `context-bundle` 输出前（fail-closed） | 均为主机本地 / 只读；不改默认判定 |
| 材料指纹接入 verify + `audit.with_dashboard` + gov-pipeline 人侧 CLI（6.7.9 收口） | `coderef_verify_findings` 顶层 `material_guard {ok, checked, changed[], missing[]}`（核验前快照 / 后复算；ok=false → `material_note` + 报告一行；不改 verdict）；`coderef_audit` 可选 `with_dashboard`（`dashboard_path`）；`scripts/gov-pipeline.mjs` 人工 CLI（默认 `auto_verified=false`，模型不暴露 `gov_pipeline`） | 只读 / 人工入口；`arch-digest.js` 已删（孤儿清理）；`deniable.js` 保留（刻意未接线） |
| 宿主模型跟随（6.7.10） | `src/llm-model.js`：目标模型 = 偏好 `~/.coderef/dsh-llm.json` 或 DSH 当前默认（`agentDefaultModel.currentSelection()`）；支持表仅 `opencode-go`（OpenAI 兼容 `https://opencode.ai/inference/go/openai/v1`，凭据 `OPENCODE_GO_API_KEY` 经 `ctx.get('credentials').resolve` 取、只进内存 env）；`src/index.js` 把 `CODEREF_MODEL` / `CODEREF_PROVIDER=openai` / `CODEREF_BASE_URL` / `CODEREF_API_KEY` 合并进 kernel env 覆盖原值 | 任何解析失败都退化为不覆盖（内核沿用原 env）；侧栏「LLM 模型」组（`/plugin/coderef/config` 的 `llm` / `llmChoice`）；保存后重启 DSH 生效 |
| 宿主模型跟随 DSH 辅助模型（6.7.11，取代 6.7.10 偏好） | `bindCoderefAuxiliary(ctx)`：`auxiliaryModel` 服务 `bindSlot` 任务 `coderef`（`defaultModel:'auxiliary'` → 跟随 DSH「设置 → 模型 → 默认辅助模型」；可在任务模型控件单改）；根 `cordis.patch.yml` 加 `auxiliary-model-coderef` 行（`@deepseek-ai/dsh-auxiliary-model/slot`）；`slot.resolve(primary)` → `{provider,model}` → 支持表（opencode-go）+ credentials → kernel env | 不再写本地偏好（`~/.coderef/dsh-llm.json` 废弃）；解析失败回退原 env（`source=env-fallback` + warning）；侧栏设置页只读展示 |
| 支持表扩全（6.7.12） | `LLM_SUPPORTED_PROVIDERS`：`deepseek-official`（`https://api.deepseek.com/v1`；`CODEREF_API_KEY` / `DEEPSEEK_API_KEY`）、`opencode-go`、`sensenova`（`https://token.sensenova.cn/v1`；`SENSENOVA_API_KEY`）；`<provider>-vision` 归一基础 provider；`deepseek-account` 不支持（账号 token `x-dsh-auth-token`）→ warning | 凭据 `apiKeyRefs` 依次 `credentials.resolve(ref)` → 环境变量 `ref`；解析失败回退原 env（`source=env-fallback`） |

## 5. 可复跑验证（不用信我们的话）

| 你能验什么 | 命令 |
|---|---|
| 宿主侧全量测试 | `cd coderef-dsh && node test/run-all.mjs` |
| 内核测试 | `cd coderef-ai && python -m pytest -q` |
| 结论—证据 / 证据门槛 / 工具策略 / 血统 / 回放 | `node test/claim-evidence.mjs` · `evidence-gate.mjs` · `tool-policy.mjs` · `artifacts-provenance.mjs` · `replay-events.mjs` |
| 注入 / 成果三路成本 | `node scripts/context-econ.mjs <项目根> [--json]` |
| 配对 A/B 汇总（6.7.2） | `node scripts/context-econ.mjs --pairs <pairs.json> [--json]` |
| 「显式 0 被当缺省」观察扫描（opt-in，6.7.4 / 6.7.5 读规则本体） | `node scripts/falsy-scan.mjs <项目根> [--json]`（只读；观察候选，不进 findings；本体里 `FALSY-01` 未登记或 `deprecated` → 自动停用） |
| 规则本体校验（6.7.5） | `node scripts/rules-ontology.mjs [--json]`（exit 0 一致 / 1 漂移 / 2 读不到真源） |
| 上下文包导出（6.7.5，opt-in） | `node scripts/context-bundle.mjs <项目根> [--out <file>]`（默认 stdout JSON；`--out` / `--out=` 才写文件；`digest` 自校验；6.7.8 起有**脱敏闸门**：命中私钥 / 令牌 / 用户绝对路径即 stderr 报类型 + exit 2，不写出文件） |
| 范围层人工入口（6.7.7） | `node scripts/scope-entry.mjs add <pattern> --kind <exclude_glob|ignore_lib|include_override> [--reason …]`（`remove` / `list` / `verify`；`--dry-run` / `--json`） |
| 核心模块规则人工入口（6.7.7） | `node scripts/core-rules.mjs show\|set\|reset [--dry-run] [--json]`（写内核 `core_rules_<hash>.json` 真实位置） |
| 治理流水线人工入口（6.7.9） | `node scripts/gov-pipeline.mjs --issue-ids a,b [--auto-verified true] [--json]`（默认 `auto_verified=false`；模型仍不暴露 `gov_pipeline`） |
| 怎么验提示映射（6.7.2） | `node test/verify-hints.mjs` |
| 判定回放 diff | `node scripts/replay-events.mjs <项目根> [--json]` |
| 文档声明—证据 | `node test/docs-claims.mjs` |
| 版本一致性 / UI 产物新鲜度 | `node test/version-consistency.mjs` · `cd coderef-ui && node test/bundle-fresh.mjs` |
| 插件体检 | `dsh-plugin-toolkit doctor <仓库根>`（或 `--remote keaizuizui/Coderef-Dsh`） |

## 6. 明确不做（边界）

1. **不默认向量检索**：确定性静态分析 + 图谱 + grep 是主路；不为了「智能」引入 embedding 召回作结论。
2. **不让模型做判定**：不用 LLM 抽取结论/claim 来替代确定性检测；LLM 只做翻人话、合成 Wiki、梦等合成位。
3. **不伪装不知道**：指纹读不到、文件缺失、新鲜度未知 → 写 `missing` / `unproven` / `unknown`，不编数字、不说「没问题」。
4. **不替人决定、不改被测源码**：旁路观察，唯一例外是被测项目无 git 时本地 `git init`；规则/意图只能人改，AI 只能提议案。
5. **不造假授权**：`coderef_whitelist(action=add)` 需用户本会话原话片段（宿主记录核对）+ 审计留痕。
6. **不接收外部 PR**：只接受 issue；外部 PR 由 `pr-policy.yml` 自动评论并关闭（见 README「关于协作」）。
7. **不恢复 AGENTS.md 自动写**：`CODEREF_AUTO_SETUP=0` 维持（注入替代规则文件）；G-E 仅对 5.x 遗留项目生效。
8. **不把 `gov_pipeline` 暴露给模型、不启 `gov_report open_server`**：批量自动 Verified 会绕过「一人一签」（人可用 `scripts/gov-pipeline.mjs`，默认不自动 Verified）；常驻 http.server 属宿主生命周期，静态看板可用 `file://` 打开。

## 7. 与 6.6.x 的对应关系（一张表）

| 6.7.0 概念 | 引入版本 | 落点 |
|---|---|---|
| 结论—证据成对（claim–evidence） | 6.6.36 | `report/claim-evidence.js`、`tech-plain.js`、`context/index.js` |
| 证据门槛 + 熔断 | 6.6.37 | `context/evidence-gate.js`、`context/circuit-breaker.js` |
| 工具按需暴露（toolPolicy） | 6.6.38 | `tools/tool-policy.js`、`work-direction.js` |
| 成果血统（provenance） | 6.6.39 | `artifacts/collect.js`、`artifacts-tab.js` |
| 上下文经济学度量 | 6.6.40 | `report/context-econ.js`、`scripts/context-econ.mjs`、`docs/experiments/context-economics-6.6.40.md` |
| 事件溯源 + 回放 | 6.6.41 | `replay/event-log.js`、`replay/replay.js`、`scripts/replay-events.mjs` |
| 「怎么验」提示 + 配对 A/B 协议 | 6.7.2 | `report/verify-hints.js`、`tech-plain.js`、`context-econ.js`（`summarizePairedAb` / `--pairs`）、`docs/experiments/context-economics-6.6.40.md` §四 |
| 门三态 + 规则本体 + PROV 映射 + 上下文包（trustgraph 借鉴） | 6.7.5 | `context/policy-tri.js`、`rules/ontology.js`、`report/prov.js`、`report/context-bundle.js`、`scripts/context-bundle.mjs`、`scripts/rules-ontology.mjs`、`docs/experiments/trustgraph-ab-6.7.5.md` |
| 悬空项收尾：`guard_decision` 事件回放 + `report/material-fingerprint.js` + `report/redact.js`（context-bundle fail-closed 闸门）+ 孤儿模块结论 | 6.7.8 | `guards/guard-event.js`、`replay/replay.js`、`report/{material-fingerprint,redact}.js`、`scripts/context-bundle.mjs` |
| 遗留收口：材料指纹接入 verify、`audit.with_dashboard`、gov-pipeline 人侧 CLI、孤儿 `arch-digest.js` 删除、决策登记（G-E / gov_report） | 6.7.9 | `core/verify_findings.py`、`tools/declarations/{verify-findings,audit}.js`、`scripts/gov-pipeline.mjs` |
| 侧栏模型设置 / 跟随 DSH 默认（v4.1） | 6.7.10 | `llm-model.js`、`index.js`（kernel env 注入）、`config-route.js`（`llm` / `llmChoice`）、`coderef-ui/src/client/config-page.js` |
| 改用 DSH 辅助模型（bindSlot 任务 `coderef` + `auxiliary-model-coderef` 行） | 6.7.11 | `llm-model.js`（`bindCoderefAuxiliary` / `resolveLlmForHost`）、`cordis.patch.yml`、`config-route.js`、`config-page.js` |
| 支持表扩全（DeepSeek API / SenseNova / opencode-go + `-vision`） | 6.7.12 | `llm-model.js`（`LLM_SUPPORTED_PROVIDERS` / `resolveCredentialForSpec` / `VISION_PROVIDER_SUFFIX`） |
| 宿主回植（F1–F4 / R9 / R10）：声明按需追加 `gate_warnings` 与 `envelope` / 新鲜度硬戳；`remind` 常驻探针 + 宿主守卫指纹；`operation_memory` 只读子集；scope-entry / core-rules 人工脚本；`canvas-annotate action=template`；`gov_pipeline` 有意不暴露 | 6.7.7 | `tools/kernel-notices.js`、`resident/remind.js`、`guards/host-state.js`、`scripts/scope-entry.mjs`、`scripts/core-rules.mjs`、`declarations/{operation-memory,canvas-annotate,frontend}.js`、`core/discipline_recall.py` |
| review 修复（4 major + minor）+ 创新传播 Q1–Q4（加权口径 / 驱动量 / `advice` / `functional_review`）+ 回植 R1–R3（评估台入口 / 死引用 / 画布参数） | 6.7.6 | `report/context-bundle.js`、`rules/ontology.js`、`report/innovation-digest.js`、`core/innovation_propagation_detector.py`、`core/functional_review.py`、`core/report_panels.py`、`coderef-ui/src/client/sidebar.js`、`tools/declarations/{arch-canvas,flow-canvas}.js` |
| **确定性上下文供给层契约** | **6.7.0** | **本文件** + `docs/audit-agent.md` §10 |
