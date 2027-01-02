# 更新记录（CHANGELOG）

> 当前版本：**6.7.12** ｜ 判定层：**CodeRef 6.7.12** ｜ 排序：按版本倒序（新版本在上）。
>
> 本文件合并自两份原文档的历史更新段落：根 `README.md` 的 **6.6.25 – 6.1.0** 全部条目，以及 `coderef-dsh/README.md` 的 **6.6.x – 6.5.0** 条目（同一版本已并入，其独有细节以「补充（原 coderef-dsh/README.md 记录）」标注）。
> 5.X 及更早的更新记录见 [keaizuizui/CodeRef-AI](https://github.com/keaizuizui/CodeRef-AI)——5.X 已于 2026-11-16 封板，最终版 5.21.22。
> 面向使用者的功能速览见 [README.md](README.md)；宿主侧架构与契约见 [coderef-dsh/README.md](coderef-dsh/README.md)。

## 6.7.12 更新（支持表按 DSH 可选 provider 全景扩全：DeepSeek API / SenseNova / opencode-go + `<provider>-vision`）

6.7.11 只放了 `opencode-go` 一家；按 DSH 的模型选择器（DeepSeek 账号 / DeepSeek API / opencode-go / SenseNova 及各自「+ 自动识图」变体）扩全：

- **支持表扩全**（`src/llm-model.js` 的 `LLM_SUPPORTED_PROVIDERS`）：
  - `deepseek-official`（DeepSeek API）→ OpenAI 兼容 `https://api.deepseek.com/v1`，凭据 `CODEREF_API_KEY` / `DEEPSEEK_API_KEY`（`credentials.resolve` 或环境变量）；
  - `opencode-go` → `https://opencode.ai/inference/go/openai/v1`，`OPENCODE_GO_API_KEY`（不变）；
  - `sensenova`（SenseNova）→ `https://token.sensenova.cn/v1`，`SENSENOVA_API_KEY`；
  - **`<provider>-vision`**（+ 自动识图 变体，dsh-vision-router 生成）→ 自动归一到基础 provider 的接入点/凭据（模型 id 同源）；
  - `deepseek-account`（DeepSeek 账号）**不支持**——它用账号登录凭据（`x-dsh-auth-token`）不是 API key；warning 明确提示改选 DeepSeek API / opencode-go / SenseNova（当前回退环境变量）。
- **凭据解析**：每个 provider 的 `apiKeyRefs` 依次 `credentials.resolve(ref)` → 环境变量 `ref`（取第一个非空）；缺凭据 warning 文案同步。
- 测试：`test/llm-model.mjs` 27 → 29（支持表 / `-vision` 归一 / deepseek-official 走 env / sensenova-vision 走 credentials / deepseek-account 提示）。
- 回归：宿主 214 个测试文件、3464 项断言通过（PASS 210 / FAIL 3 项 Windows 既有 / SKIP 1；违规 3 项既有）；内核未改（1124 passed / 32 skipped / 1 既有）；UI 24 个测试文件；doctor 通过。

## 6.7.11 更新（改用 DSH 辅助模型：任务 `coderef` bindSlot + slot 行；撤销本地偏好文件）

6.7.10 的「本地偏好文件 `~/.coderef/dsh-llm.json`」是越权设计（替用户写死模型）；本版按 DSH 的**辅助模型（auxiliary-model）**体系改造，让模型由用户在 DSH 设置里自己选：

- **任务声明**：`coderef-dsh/src/llm-model.js` 新增 `bindCoderefAuxiliary(ctx)`——通过 `readService(ctx,'auxiliaryModel')` 取服务并用 `svc.constructor.bindSlot(ctx, { id:'coderef', label:'CodeRef：梦 / Wiki / 人话报告等', defaultModel:'auxiliary', defaultEffort:'inherit' }, 'bundle')` 声明任务（不 import `@deepseek-ai/*`，遵守 L0-0005）。
- **组合包偏好行**：根 `cordis.patch.yml` 新增 `auxiliary-model-coderef` / `name: '@deepseek-ai/dsh-auxiliary-model/slot'`——DSH 会据此在 CodeRef 的设置页签里渲染「任务模型」控件（可为 CodeRef 单独选模型 / 推理等级；未设时跟随「设置 → 模型」的**默认辅助模型**，本机当前即 DeepSeek V4.1 Flash）。
- **解析链**：`resolveLlmForHost({ ctx, slot })`：`slot.resolve(primary, signal)`（primary 取 `agentDefaultModel.currentSelection()`，超时 8s）→ `{route:{provider,model}}` → 支持表（目前仅 `opencode-go`：`https://opencode.ai/inference/go/openai/v1` + `OPENCODE_GO_API_KEY` 经 `credentials.resolve` 取）→ 生成 `CODEREF_MODEL` / `CODEREF_BASE_URL` / `CODEREF_PROVIDER='openai'` / `CODEREF_API_KEY` 注入 kernel env；任何失败退化为不覆盖（`view.effective.source='env-fallback'` + warning）。
- **撤销本地偏好**：删 `llmPreferencePath` / `readLlmPreference` / `writeLlmPreference` / `validateLlmChoice`；POST `/plugin/coderef/config` 不再接受 `llmChoice`（未知键 → 400）；`llm.preference` 恒 null、`llm.options` 恒 []；`effective.source` 只有 `auxiliary` / `env-fallback`；`~/.coderef/dsh-llm.json` 不再读写（残留文件不生效）。
- **侧栏设置页**：`config-page.js`「LLM 模型」组改为只读展示（CodeRef 使用的模型 / 来源 / warning + 指引：在 DSH「设置 → 模型」改默认辅助模型，或在本插件页签的任务模型里单独选）；删除下拉与 `llmChoice`；重建 `lib/client.js`。
- 测试：`llm-model` 27、`config-route-llm` 13；UI `config-llm` 13、`config-page` 7；UI 24 文件全过。
- 回归：宿主 214 个测试文件、3462 项断言通过（PASS 210 / FAIL 3 项 Windows 既有 / SKIP 1；违规 3 项既有）；内核未改（1124 passed / 32 skipped / 1 既有）；UI 24 个测试文件；doctor 通过。

## 6.7.10 更新（侧栏模型设置：CodeRef 跟随 DSH 当前默认 / 可选已配模型——对齐 v4.1 通道）

用户反馈「一直要用的是 v4.1」：CodeRef 之前读自己的 env（`CODEREF_MODEL=deepseek-v4-flash`，DeepSeek 官方接入点，官方 `/models` 只有 `deepseek-flash` / `deepseek-v4-pro`），而 DSH 默认是 `opencode-go / deepseek-v4.1-flash`。本版让 CodeRef 能跟随 DSH 的模型（方案 B）：

- **插件侧模型解析**（新 `src/llm-model.js`）：读 DSH 当前默认（`agentDefaultModel.currentSelection()`）与模型目录（`ctx.llm.listProviders()` / `listModels()`）；偏好文件 `~/.coderef/dsh-llm.json`（`{provider, model, updatedAt}`；无文件 = 跟随 DSH 默认）；支持表目前仅 `opencode-go`（OpenAI 兼容端点 `https://opencode.ai/inference/go/openai/v1`，凭据引用 `OPENCODE_GO_API_KEY`，经 `ctx.get('credentials').resolve(...)` 取，只进内存 env，不进日志 / 响应 / 落盘）。
- **内核 env 注入**（`src/index.js`）：`apply` 时解析一次，把 `CODEREF_MODEL` / `CODEREF_PROVIDER='openai'` / `CODEREF_BASE_URL` / `CODEREF_API_KEY` 合并进 kernel spawn env（覆盖原值）；任何一步失败（服务缺失 / provider 不在支持表 / 凭据解析不到）都退化为不覆盖（内核沿用原 env）——不会因模型设置弄坏启动。
- **配置路由**（`src/config-route.js`）：`GET /plugin/coderef/config` 新增 `llm: { dshCurrent, preference, effective{provider,model,baseUrl,source,warning?}, options[] }`（永不 500、永不含凭据值）；`POST` 新增 `llmChoice`（`null` = 跟随 DSH 默认；`{provider,model}` = 指定；非法 → 400 且不落盘），`llmChoice` 不进 `.coderef/settings.json`。
- **侧栏设置页**（`coderef-ui/src/client/config-page.js`「LLM 模型」组）：显示 DSH 当前默认与 CodeRef 生效模型（来源：侧栏选择 / 跟随 DSH 默认 / 回退到环境变量；有 warning 显示之）；下拉可「跟随 DSH 默认」或选某个已配置选项（不支持自动接入的标出）；保存提示「重启 DSH 后生效」；旧后端无 `llm` 字段时优雅降级。
- 测试：新 `test/llm-model.mjs`（25）、`test/config-route-llm.mjs`（13）、`coderef-ui/test/config-llm.mjs`（13，jsdom 挂载）；`config-page.mjs` +1；UI 重建 `lib/client.js`。
- 回归：宿主 214 个测试文件、3460 项断言通过（PASS 210 / FAIL 3 项 Windows 既有 / SKIP 1；违规 3 项既有）；内核未改（1124 passed / 32 skipped / 1 既有）；UI 24 个测试文件；doctor 通过。
- 本机：偏好已设 `opencode-go / deepseek-v4.1-flash`（`~/.coderef/dsh-llm.json`）；**重启 DSH 后**内核将以 v4.1 启动（日志 `kernel LLM ← deepseek-v4.1-flash @ https://opencode.ai/inference/go/openai/v1`）。

## 6.7.9 更新（遗留收口：材料指纹接入 verify、audit `with_dashboard`、gov-pipeline 人侧脚本、孤儿模块清理、决策登记）

按 6.7.8 后的遗留清单继续收口（均不改变模型可见默认行为）：

- **材料指纹接入 verify 实时流程**（ClearAI 悬空落地）：`core/verify_findings.py` 新增 `_snapshot_materials` / `_verify_materials`（与 `report/material-fingerprint.js` 同口径：只测根内普通文件、去重排序、内容 sha256、missing/unreadable 如实记）；`FindingsVerifier.verify` 核验前拍快照、结束后复算，结果顶层挂 `material_guard = {ok, checked, changed[], missing[]}`；仅 `ok === false` 时追加 `material_note`（「核验期间材料发生变化，结论需复算」）并在 `render_report` / `render_html` 各加一行提示；不改 `verdict` / `tally`。宿主 `declarations/verify-findings.js` render 在 `material_guard.ok === false` 时追加提示行（无字段 / ok 时输出逐字不变）。新 `tests/test_verify_material_guard.py`（14 例）+ `test/evidence-span.mjs`、`test/declarations-p0.mjs` 补例。
- **`coderef_audit.with_dashboard` 恢复**：`declarations/audit.js` 加可选 `with_dashboard`（boolean；仅显式 true 才送内核，默认不传、输出不变）；render 在返回 `dashboard_path` 非空时追加 `健康仪表盘（独立 HTML）：<路径>`；`test/audit-pagination.mjs` +3、`test/factory.mjs` 参数键清单更新。
- **`scripts/gov-pipeline.mjs` 人侧 CLI**（R7 落地形态；模型仍不暴露 `coderef_gov_pipeline`）：`--issue-ids`（必填）/ `--root` / `--changed-files` / `--auto-verified false|true`（**默认 false**，不替人自动流转 Verified）/ `--json` / `--kernel-dir` / `--python`；经内核 Python 走 `core.gov_pipeline.GovPipeline`（与 `_gov_pipeline` 同入口）；退出码 0 / 1 / 64；新测试 `test/gov-pipeline-cli.mjs`（10 项）。
- **孤儿模块清理**：删除 `report/arch-digest.js`（1161 行，src 零引用、已被 `arch-plain.js` 取代）与 `test/arch-digest.mjs`（25 断言）；`guards/deniable.js` 保留并登记「刻意未接线（`wired=false`，留给未来梦接入守卫；测试钉住零引用）」。
- **决策登记（不改行为）**：`CODEREF_AUTO_SETUP=0` 维持、G-E 仅对 5.x 遗留项目（已装记忆契约）生效——dsh 以注入替代写规则文件，G-E 不触发是设计一致（写入 `docs/context-supply.md` §4/§6）；`gov_report open_server/host/port` 维持不做（常驻 http.server 属宿主生命周期；静态看板可 file:// 打开）。
- 回归：宿主 212 个测试文件、3406 项断言通过（PASS 208 / FAIL 3 项 Windows 既有失败与基线一致 / SKIP 1）；内核 `pytest` 1124 项通过 / 32 项跳过（1 项 Windows 既有失败不变）；UI 23 个测试文件；doctor 通过。

## 6.7.8 更新（收尾悬空项：守卫事件回放 + 材料指纹 + 脱敏闸门 + 孤儿模块结论）

把 6.7.5 考古里「调研说要做但悬空」的三项做成最小可用（不改既有默认行为）：

- **守卫事件回放**（RAGFlow 6.6.41 悬空）：新 `src/guards/guard-event.js`（`fingerprintArgs`：规范化 JSON 的 sha1，键序无关，异常参数返回空串）；`src/index.js` 抽出 `recordReplayEvent` 并在 `guarded()` / `roleGuarded()` 拒绝/抛错时写 `kind:'guard_decision'` 事件（字段仅 `ruleId` / `decision`(deny|error) / `tool` / `argsSha1`——不落参数原文 / 路径 / 理由全文；允许的决定不记，防日志膨胀；写失败不影响守卫语义）；`replay/replay.js` 对 `guard_decision` 只做结构校验（合法 checked、畸形 skipped、永不 mismatched——判定无法纯重算，如实只做结构自洽）；`scripts/replay-events.mjs` 兼容。新测试 `test/guard-events.mjs`（6 项）。
- **材料指纹**（ClearAI 悬空）：新 `src/report/material-fingerprint.js`：`snapshotMaterial(projectRoot, files)`（根越界防护、排序去重、sha256 + bytes、缺失/不可读如实标记、总 digest）与 `verifyMaterial(projectRoot, snapshot)`（`ok` / `mismatches` / `missing`）；纯只读、确定性；尚未接入 audit / verify 实时流程（后续可在核验前后快照 + 复算作废）。新测试 `test/material-fingerprint.mjs`（6 项）。
- **脱敏闸门**（spidermap 悬空）：新 `src/report/redact.js`：`findSensitive` / `redactText`——覆盖私钥块、`sk-…`、`ghp_…`、`AKIA…`、`Bearer <token>`、`C:\Users\<name>` 绝对用户路径（不覆盖邮箱 / 高熵串，避免误伤，文件头写明）；接到 `scripts/context-bundle.mjs`：对外上下文包输出前统一检查，命中即 stderr 报类型 + exit 2、不写文件（**fail-closed**）；正常 bundle 原样通过。新测试 `test/redact-gate.mjs`（6 项）。
- **孤儿模块结论**（评估，不删）：`report/arch-digest.js`（1161 行「人话架构图」，依赖内核 `cache/kg/*.db` 与 `peer_summary.json`，src 零引用，报告页已走 `arch-plain.js`，功能重叠且无数据生产方接线）→ **建议删除或移出 `src/`**；`guards/deniable.js`（146 行，`wired=false` 刻意未接线，给未来梦接入守卫用，测试钉住零引用）→ **建议保留并文档登记「刻意未接线」**。
- 回归：宿主 212 个测试文件、3413 项断言通过（PASS 208 / FAIL 3 项 Windows 既有失败与基线一致 / SKIP 1）；内核未改（沿用 6.7.7：1110 passed / 32 skipped / 1 项 Windows 既有失败）；UI 23 个测试文件；doctor 通过。

## 6.7.7 更新（回植：闸门 / 信封说话、remind 接线、只读面与人工脚本入口——把沉睡机制接回可见面）

按五路考古的 F1–F4 / R4–R11 落地（宿主侧 + 工具侧），全部保持「不编、不越权、默认行为不突袭」：

- **F1 闸门说话**：新建 `src/tools/kernel-notices.js`（`gateWarningLines`）；`audit` / `scan` / `report` / `interpret` / `arch-gap` / `arch-verify` / `query` 7 条声明在 render 末尾**按需**追加 `context.gate_warnings`（最多 3 行：id / title / reason / 建议，按 id|reason 去重；无则输出逐字不变）。`preconditionMode` / `CODEREF_PRECONDITION_MODE=block` 为**显式**开关（仅 block 时把 `preconditions.mode=block` 合并进 `.coderef/guard_config.json`，缺省 warn 不碰文件）。
- **F2 信封 / 新鲜度硬戳**：同一 helper 的 `envelopeNoticeLines` 按需追加：`usable_for_decisions=false` → `cannot_conclude` + `blocked_by.human` 摘要；`freshness.code_newer` / `stale_reason` → `stale_reason` + `refresh_action`（也读 `query` 顶层 `freshness`）；`limitations` → KL 号并指向 `consumer_contract`。
- **F3 remind 接线**：新建 `src/resident/remind.js`（`createRemindProbe`）：仅 backend 可用且距上次超间隔（默认 10 分钟）才调 `coderef_execute(intent=remind)` + `coderef_dispatch_report`；仅 `forgotten` 非空时产出一行 `[提醒] 纪律复盘…` 注入；为空不改注入文本；`remindProbe:false` / `remindIntervalMs` 可调。`dispatch_report` 末尾加「可调 `coderef_execute(intent=remind)`」提示与 `consumer_contract` 摘要（3 条必读 + KL-01~09 指向）。
- **R9 变更守卫脱钩修复**：`core/discipline_recall.py` 的 `_guard_state` 同时接受宿主 `host_guard_fingerprint`，建议动作改为宿主可执行的 `coderef_audit…`；宿主新建 `src/guards/host-state.js`，在 `onMutation` 防抖取 git 指纹写 `.coderef/session_state.json` 的独立键 `host_guard_fingerprint`（保留 `facts`；非 git 不写）。
- **F4 `operation_memory` 只读面**：`declarations/operation-memory.js` 开放 `recover`（默认）/ `query` / `find` / `status` / `export` + `query_type` / `keyword` / `name` / `output_path`；`buildArgs` 拒绝 `sync` / `setup_*`；默认 recover 行为与文案不变。
- **R4 `scope` 人工入口**：新 `scripts/scope-entry.mjs`（add / remove / list / verify；写 `.coderef/scope.json` 与内核 scope 同形状；verify 复算排除数 / by_tool / 每条命中 / 可疑误伤；`--dry-run` / `--json`；exit 0/1/64/65）。**R5 `core_rules` 人工入口**：新 `scripts/core-rules.mjs`（show / set / reset；写内核 `wiki_generator._core_rules_path` 的真实位置）。
- **R6 目标架构模板**：`canvas-annotate` 增 `action=template` + `template=hexagonal|modular_monolith|detect`（按 `arch_templates.py` 同口径在宿主生成初稿，只写 `.coderef/canvas/.proposals/target-arch-<指纹>.json`，走 ask→apply 人闸）。
- **R8 `frontend.categories`**：删空转的 `categories`（内核不认）并对齐内核真实 findings 字段 / 类别；只做完整静态审查、不按维度筛选、不替代运行时。
- **R11 小口径**：`verify_findings` 加 `out_format=json|html|text`；`owasp` 加 `out_format=json|report`；`arch_audit` 加 `include_deferred`；`memory` 加只读 `action=status`；`gov_report open_server/host/port`、`gov_pipeline` **有意不暴露**（批量直判 Verified 会绕过一人一签；文档明示）。
- **收口 / 顺手**：`CODEREF_TOOL_PROFILE` 默认 `lite` → `full`（宿主不读内核 tools/list，工具面由 `toolPolicy` 决定；原双轨失效）；`canvas-annotate` 测试的两处 Windows 路径正则修正 → 既有失败由 4 项降为 3 项；新测试 `core-rules` 的硬编码 Python 路径改走环境变量（消除 suite-selfaudit 新违规）。
- 测试：新增 `kernel-notices`（10）、`operation-memory-actions`（9）、`remind-probe`（7）、`host-guard-state`（7）、`scope-entry`（10）、`core-rules`（10）、`canvas-template`（10）；内核 `test_discipline_recall.py` 加宿主指纹用例；`frontend`（5）、`owasp`（5）、`declarations-p0`（54）、`declarations-arch`（111）、`parity-tools`（27）更新。
- 回归：宿主 209 个测试文件、3392 项断言通过（PASS 205 / FAIL 3 项 Windows 既有失败与基线一致 / SKIP 1）；内核 `pytest` 1110 项通过 / 32 项跳过（1 项 Windows 既有失败不变）；UI 23 个测试文件；doctor 通过。

## 6.7.6 更新（review 修复 + 创新传播修正 + 回植 R1–R3：检查变真、噪声归零、评估台有入口）

针对 6.7.5 独立 review（0 blocker / 4 major / 12 minor / 7 nit）与五路考古的 P0 发现，一次补齐；内核同时修正创新传播两处错判：

- **review 4 个 major 全修**：`context-bundle.js` 的 `canonicalJson` 先 `JSON.stringify` 归一化再排序（缺字段输入落盘回读仍 `verifyBundleDigest === true`）；`rules-ontology.mjs` 真源 `rules` 空 / 缺键 / 非数组 → 报错 exit 2、拒绝给 ok；`rules/ontology.js` 补**反向校验**（本体多出的幽灵 guard/code、未知或重复 `hintClass`、`hintClass` 与 `verify-hints` 实际映射不符、title 与 `param-rules.json` 不一致均报错），`refs=null` 容错、非数组 refs 报错；`CHANGE-01..06` 真源改为 `guards/change.js` 新导出的 `CHANGE_RULE_IDS`（脚本与测试不再抄字面量）。
- **高价值 minor**：`getRule` / `observedRules` / `listRules` 一律返回独立拷贝（改返回值不污染登记册）；`policy-tri` 对未知输入返回 `null`（不再 fail-open 成 `allowed`）、`policyEvaluation(null)` 不抛；`prov.js` 过滤非法 `files` 项（不编 `entity/file/undefined`）、数组 provenance 不当真；`context-bundle` 入参（null / 非对象 artifact / `generatedBy:null`）与循环引用容错，`project` 只留 basename（不把用户名 / 绝对路径写进包与 digest），`--out=<file>` 等号写法可用、写失败 exit 2；`falsy-scan` 只认 `observation/observed`（`active` / 非 observation 也停用），`lookup` 返回 `undefined` / 非对象不抛；`isFindingRule` 对 hint 返回 false（注明「预留口径，当前无生产调用方」）；`docs-claims` 第 18 条拆为 3 条（规则本体 / 门三态 / PROV+上下文包；共 20 条）。
- **创新传播 Q1–Q4**：① `innovation-digest.js` 缺口数改按加权口径（`findings_weighted` / 逐条 `count` 取大，不再用 `findings.length`），能解析聚合标题 `同类 N 条（代表：…）`（不再误拆模块 / 模式）——30 处缺口不再显示「1 处」；测试换真实聚合夹具。② `coderef_scan(inn)` 的 summary 新增 `analyzed_modules` / `clusters`，dsh 闸门按驱动量判定（缺失 / 模块<2 / 聚类<1 → 「未评估 / 无法判断」，不再报「0 处」）；`_is_code_dir` 改为只剪「叶子目录且 .py 占比 < 0.20」，含子目录继续下钻 → 仓库根不再假零（0 → 382 签名 / 1 聚类 / 30 缺口；扫描约 1.5s → 7.5s）。③ `_inn` 的传播缺口 findings 标 `kind="advice"`（建议项不是缺陷项）。④ `functional_review` 的 `innovation_propagation` 维度接确定性 inn 检测器（`signals`: 评估状态 / 模块数 / 聚类数 / 缺口数 / top gaps；无 LLM 也出结论；未评估 → `unknown`）。
- **回植 R1（评估台入口）**：侧栏「报告」新增「项目评估台」卡（经 artifacts 清单核对 `.coderef/report/html/index.html`：存在 → 「打开评估台」走宿主 `openFile`；未生成 → 「还没生成」+「生成一次评估台」；清单读不到如实说明）；成果页人话报告卡在评估台存在时也带「打开评估台」动作。内核 F 轨（业务契合）/ U 轨（UX 走查）结果重新可达。
- **回植 R2（死引用）**：`report_panels.py` 不再点名已不暴露的 `coderef_architecture`（改「由架构分析管线生成」）；`artifacts/collect.js` 提示改点名 `coderef_audit` 与 `coderef_arch_identity`。
- **回植 R3（画布参数对齐）**：`arch_canvas` / `flow_canvas` 删除空转参数（`view` / `output` / `flow_id`），`title` 真正透传（内核 `_arch_canvas` / `_flow_canvas` 传 `title`）；`arch_canvas` 恢复 `format=html|data`（`data` 只回 `tree` + `semantics` 结构化、`flow_use_llm:false`、不写 HTML）。
- 测试：内核新增 `tests/test_innovation_propagation_fixes.py`（12 项）；宿主 `rules-ontology`（12）、`policy-tri`（5）、`context-bundle`（10）、`falsy-scan`（7）、`innovation-digest`（15）、`innovation-real-source`（22）+ UI `sidebar-redesign` 等更新；`docs-claims` 21 项。
- 回归：宿主 202 个测试文件、3298 项断言通过（PASS 197 / FAIL 4 项 Windows 既有失败与基线一致 / SKIP 1）；内核 `pytest` 1109 项通过 / 32 项跳过（1 项 Windows 既有失败不变）；UI 23 个测试文件；doctor 通过。

## 6.7.5 更新（trustgraph 借鉴四块：规则本体 / PROV 映射 / 门三态 / 上下文包——A/B 实测后全保留）

承接 2027-01-02 调研，按「全做 + A/B、效果好的保留」落地；四块都停在只读 / 可校验 / opt-in 一侧，不改变模型看到的注入文本与任何判定：

- **规则本体 v0**（`src/rules/ontology.js`、`scripts/rules-ontology.mjs [--json]`）：版本化登记册 17 条（guard 5 / code 6 / hint 5 / observation 1：`FALSY-01`）；`validateRulesOntology()` 与真源交叉校验（`param-rules.json` id、`CHANGE-01..06`、`verify-hints` 检查类），真源改了本体没跟即报错；`observation` 不得 `active`、必须带 `scanner` + 正/反例；`isFindingRule('FALSY-01') === false`（观察态不进 findings / 报告 / 指标）。
- **门三态**（`src/context/policy-tri.js`）：统一 `allowed` / `filtered` / `violation`；pre-step 的 `inject_relevance` / `evidence_gate` 事件只增 `policy` + `determination` 两字段（相关性门 false → filtered、证据门槛 none/insufficient → filtered，其余 allowed）；`policyEvaluation()` 产出 `policy.evaluation` 事件形状（非法输入 → null，不编状态）；不改任何门既有判定。
- **PROV 映射**（`src/report/prov.js`）：`toProvArtifact()` 把 artifacts 的 `provenance` 翻成 `prov:Entity` → `prov:wasGeneratedBy`（`prov:Activity{atTime, wasAssociatedWith(Agent)}`）→ `prov:wasDerivedFrom`（源文件 + `sha256` 短指纹）；无 provenance 只给基础 Entity。
- **可携带上下文包**（`src/report/context-bundle.js`、`scripts/context-bundle.mjs [项目根] [--out <file>]`）：`coderef.context-bundle/1` = 8 类产物（含 `prov`）+ 规则本体摘要 + `digest`（去 digest 后规范 JSON 的 sha256，`verifyBundleDigest` 防篡改）；只读、默认只打 stdout（`--out` 才写文件）、同输入两次构建 digest 相同。
- **falsy 扫描接入本体**：`scanProject` 扫描前读 `getRule('FALSY-01')`；未登记 / 非 observation / `deprecated` → `disabled:true` 不扫描；输出带 `rule` 字段与「规则本体」行（候选结果与 6.7.4 完全一致）。
- **A/B 实测（`docs/experiments/trustgraph-ab-6.7.5.md`）**：A=6.7.4 基线（v6.7.4 tag 源码）vs B=6.7.5——6 场景注入文本逐字一致（0 字节差）；11 条事件条均 +53 B、最大 +55 B，A / B / 混合回放 `checked=11/11/22`、`mismatched=0`；falsy 夹具与仓库候选完全一致（1/1、0/0），耗时在噪声内（0.864 vs 0.835ms）；本体校验 0.010ms/次、漂移可检出；bundle 4986 B（裸 collect JSON 5273 B，反小 287 B）、构建 0.091ms、digest 确定、篡改必败。**四块全部保留**。
- 新增测试 `test/rules-ontology.mjs`（6 项）、`test/policy-tri.mjs`（4 项）、`test/context-bundle.mjs`（5 项）；`test/falsy-scan.mjs` 6 → 7（规则本体门禁）；`docs-claims.json` 第 18 条；`docs/context-supply.md` §4/§5/§7、`docs/audit-agent.md` §10、README / `coderef-dsh/README.md` 同步。
- 回归：宿主 202 个测试文件、3267 项断言通过（4 项 Windows 既有失败与基线一致）；UI 23 未变；内核未改；doctor 通过。

## 6.7.4 更新（astra ② 的最可控试点：显式 0 被当缺省——离线观察扫描，opt-in）

不把「显式 false/0 被当缺省」直接做成审计规则，先做**最可控的观察形态**（默认不改变任何行为）：

- 新增 `src/report/falsy-scan.js` + `scripts/falsy-scan.mjs [项目根] [--json]`（只读、opt-in）：只匹配 JS/TS 的「计数 / 阈值类标识符 `||` 数字」（如 `opts.limit || 100`、`req.query.page || 1`、`maxRetries || 3`）。
- **收窄边界（误报控制）**：不含 `??`（不塌缩 false/0）；不含字符串默认值；非计数/阈值类名字（如 `account`）不报；注释与字符串里的文本先 mask 掉不算；跳过 `node_modules/.git/dist/build/coverage/vendor` 与隐藏目录、跳过 >256KB 文件；上限 300 文件 / 200 候选。
- **只产出观察候选**：输出明确标「未确认，不是 findings，不进报告 / 指标，不改任何文件」；每条带 `file:line`、`name || defaultValue` 与原文片段，人工复核后再谈是否转正式检测。
- 在本仓库试跑：扫 300 文件（触及文件上限截断）命中 0 条（无误报噪音）。
- 新增 `test/falsy-scan.mjs`（6 项：窄匹配正反例 / maskJsLine / 忽略目录与大文件 / 根不存在 / CLI --json 与文案）；README、`coderef-dsh/README.md`、`docs/context-supply.md` §5 同步。
- 回归：宿主 199 个测试文件、3247 项断言通过（4 项 Windows 既有失败与基线一致）；UI 23 未变；内核未改；doctor 通过。

## 6.7.3 更新（对今天新设计的 review 修复：回放边界 / 相关性词表 / 代理重订 / 配对取整）

对 6.7.1 + 6.7.2 做了一轮 review（本地自审 + 独立 review agent + WSL CodeRabbit 9 条），修复如下：

- **代理对象 + 活监听集合死循环（major）**：`work-direction.js` 在服务的 `onChange` 通知回调里若读到「新代理」（方法身份相同）不再退订 + 重订（某些宿主直接遍历活 Set，重订会被反复访问造成死循环 / 卡死方向切换）；回调结束后的正常 sync 再退旧订新。补 LiveSvc 测试。
- **回放边界**：`replay/event-log.js` 冷启动取 seq 时，若尾部 16KB 没有完整记录（单条事件 >16KB）回退整文件找回 seq，不把序号重置为 1；`replay/replay.js` 旧格式 `latest: ''` 事件仍计 `checked` 重放（期望 related=null），不 skipped。
- **相关性词表**：补回「人话报告」短语（「报告」收窄后，「生成人话报告 / 打开人话报告」会误判无关）。
- **成果血统**：intent provenance 名单对齐 `collectIntent` 的取文件规则（排除点开头的隐藏文件、`.json` 大小写不敏感、localeCompare 排序），不再把隐藏文件当规则文件。
- **配对 A/B**：通过率差改为先算 `(aPassed−bPassed)/n` 再取整（避免 0.67−0.33=0.34 的二次舍入误差）；`--pairs` 传非数组 JSON 明确报错退出 2。
- **文档口径**：README / `audit-agent.md` §10 写明「`evidence_gate` 完整重算；`inject_relevance` 默认无原文只做结构自洽校验、带原文才重算分类」；`docs/experiments/...md` §4.4 判读条件改为「A 组正确率不低于 B 组且 token 更低 → 支持注入」。
- **规则评审纪律（astra ④ 采纳）**：`skills/coderef/references/rules.md`「可转正候选」增加「必须带正 / 反例夹具（`testedOn` 测试同时断言命中与不命中）；缺夹具不给转正」；同步 `skills/manifest.json` 的哈希。
- **review 追加修复（agent + 自审）**：`--pairs=<file>` 等号写法也可用（不再落到默认模式量 cwd）；`summarizePairedAb` 只把「A/B 都是普通对象」计有效对（数组形 A/B 计 dropped），负数指标不进均值；`verify-hints` 去掉误归的 `AGENT-SEC-64`（SSRF 的验证不是特殊字符输入）、补同族 23/31/32/62；`relevanceEventKey` 改为 onEvent 成功后才记 key（写失败下一 step 重试）；event-log seq 只认非负整数、appendCache 上限 64 条；文档口径收紧——报告侧「怎么验」当前实际覆盖 `AGENT-SEC` 边界 / 注入两族，`PARAM-*` / `CHANGE-*` 映射属守卫码（README / context-supply / coderef-dsh README 同步）；docs 里 context-econ 测试项数与注释同步。
- 回归：宿主 198 个测试文件、3240 项断言通过（4 项 Windows 既有失败与基线一致）；UI 23 未变；内核未改；doctor 通过。

## 6.7.2 更新（astra-playbook 借鉴落地：finding「怎么验」一行 + 配对 A/B 协议）

承接 2027-01-02 调研（`study-astra-playbook-20270102.md`），只借方法不借数字：

- **报告每条问题加「怎么验」一行**：新增 `report/verify-hints.js`（纯映射、按规则族匹配、未归类不出行——宁缺勿编）；`tech-plain.js` 在「定位 / 证据」之后输出 `- **怎么验（建议验证，未执行）**：…`。五类检查：`PARAM-*` → 参数四值（缺字段 / 空串 / null / 显式 false 或 0）；`CHANGE-02..05` → 原例 + 戳穿错误修法的用例（修前失败修后通过）；`CHANGE-06` → 搜全部引用处逐个跑；`AGENT-SEC-11/25/26/70` → 阈值本身与两侧值（超时 / 限流 / 预算）；`AGENT-SEC-06/07/30/33..39/42/45/53/55/60/63/64/66/PT/LMEXEC` → 特殊字符输入各跑一次。措辞一律「建议验证、未执行」，不写「已验证」；旧调用 / 未归类规则输出不变。
- **配对 A/B 协议落进 6.6.40 的答对率空档**：`docs/experiments/context-economics-6.6.40.md` §四改写为「已定协议、未跑」——配对 + 逐对交替先后、同快照 / 隔离目录 / 工具白名单、耗时 / 输出 token 与功能通过数双指标、非缓存输入 token 对照、主动报严格子集与反向样本、剔除必须交代；`report/context-econ.js` 新增 `summarizePairedAb()`（配对差 = A−B；缺字段跳过不补 0）；CLI `scripts/context-econ.mjs --pairs <pairs.json> [--json]` 输出汇总表（只统计，不声称结果）。
- 新增 `test/verify-hints.mjs`（10 项）；`test/context-econ.mjs` 增配对汇总与 `--pairs` CLI 用例（12 项）；`docs/context-supply.md` §2/§5/§7 同步。
- 回归：宿主 198 个测试文件、3236 项断言通过（4 项 Windows 既有失败与基线一致）；UI 23 未变；内核未改；doctor 通过。

## 6.7.1 更新（深度 review 全量修复：事件日志 / 隐私 / 度量口径 / 相关性门）

深度 review（本地五轴技能 + WSL CodeRabbit 18 条 + 实测复现）后的全量修复版，无新功能：

- **事件日志不再污染度量**：事件改写 `.coderef/dsh/events/events-YYYYMMDD.jsonl`（原 `audit_log/` 会被 `metrics/collector.js` 的 `auditRecords()` 当内核审计记录读入，灌水规范遵守率）；`auditRecords()` 收紧为只认 `^\d{8}\.jsonl$`；补回归测试。
- **事件日志不落用户消息原文（隐私）**：`inject_relevance` 只记 `latestChars` / `latestSha1` / `related`（不再写 `latest` 全文），同一回合（turn + 消息 sha1 + 判定）只记一条；`replay` 有原文（旧事件/opt-in）时重算分类，无原文时只做结构自洽校验（不假装重算）。
- **事件日志滚动 / 序号 / 排序重写**：写到「数值最大序号」文件、放不下才新开下一个序号（不回头填旧文件）；先定目标+seq 再序列化（落盘 seq 与返回一致）；`event` 不能覆盖 `seq`/`ts`；`listEventFiles` 按（日期，数值序号）排序（`-10` 在 `-2` 后）；取上次 seq 只读文件尾部 16KB + 进程内缓存；单写者假设写入文档。
- **事件按会话工作区落盘**：`onEvent` 用 `contextOf(event.session)` 的根（退回配置根）。
- **`context-econ` 口径修正**：findings 超过 256KB 或非法 JSON → `ok:false` + 原因（不截断解析、不静默报 0）；有界读取；三路统一 **UTF-8 字节**（`injectionBytes`/`toolBytes`/`rawBytes`，字段改名）；token 粗估改「4 字节 ≈ 1」；`docs/experiments/context-economics-6.6.40.md` 单位/比值列/实测数字同步重测（ui-demo：A=643B / B=444B / C=470B，注入÷工具 1.45、注入÷原文 1.37——小夹具上注入更大，如实写明）。
- **契约口径统一**：`docs/context-supply.md` §2 与 `docs/audit-agent.md` §10 改为「无记录指纹时以本次现算快照标 `fresh`（不代表与历史一致）；`unproven` 仅限根外/读不到/算不出指纹」，与 `claim-evidence.js` 一致。
- **性能**：artifacts provenance 大文件（>2MB 如 governance.db）不哈希只记 bytes、同次收集按路径记忆化指纹、`newestMatching` 只查一次；`attachClaimEvidence` 同批共享指纹缓存；`directionGate.sync()` 每轮不再重复调（`isActive` 读 state）。
- **相关性门**：英文补 `security/vulnerab*/exploit/injection/xss/csrf/owasp/sast/sandbox`（`Find security vulnerabilities` 恢复判相关）；中文补开发口语（页面/按钮/样式/组件/路由/渲染/白屏/逻辑…）；「报告」收窄（「今天写了个报告」不再误判）。
- **其它**：`replay` 畸形已识别事件计 `skipped` 不计 `checked`；`isSameService` 改对象身份（同类新实例替换会重订 onChange）；provenance 意图文件用生效 `intentDir` 并列出 `*.json`（根外不列）；宿主不返回 disposer 时停用不谎报已注销（status 如实 + 只提醒一次）；`tech-plain` 复用 `unlocatedNote()`；删除死导出 `applyToolPolicy`；`docs/audit-agent.md` §6.1 澄清「插件层不提供 MCP 出口，内核仍自带 stdio MCP」。
- 测试：`replay-events`（15 项）、`context-econ`（9 项）、`artifacts-provenance`（13 项）、`tool-policy`（14 项）、`inject-relevance`（新词表正反例）、`work-direction`（isActive 读 state 断言）更新。
- 回归：宿主 197 个测试文件、3221 项断言通过（4 项 Windows 既有失败与基线一致）；UI 23 未变；内核未改；doctor 通过。

## 6.7.0 更新（收口：确定性上下文供给层对外契约）

- **对外契约 `docs/context-supply.md`**：三层分工（模型 / harness / 上下文供给层）；**ClaimBundle**（`claim + evidence{file,line,fp,freshness} + located`，无定位只作线索）；三种交付面（常驻注入 / artifacts 只读路由与成果页 / 机器接口 #37）；门槛·熔断·工具策略·事件回放速查表；可复跑验证命令；明确不做六条；与 6.6.x 的对应表。
- **`docs/audit-agent.md` 增 §10（6.7.0 口径）**：ClaimBundle、artifacts provenance、证据门槛与熔断、toolPolicy、事件回放、context-econ、建议接入基线 ≥6.7.0、6.6.34–6.6.41 相对 §9 的变化；`docs-claims.json` 增第 17 条声明（证据挂 `docs/context-supply.md`）。
- **本版不带新代码行为**：纯文档契约收口 + 版本号 6.6.41 → 6.7.0 + README 门面（定位补「确定性上下文供给层」、亮点表加一行、更多文档加入口）+ 测试基线更新。
- 6.6.36–6.6.41 回看：结论—证据成对（6.6.36）→ 证据门槛 + 熔断（6.6.37）→ 工具按需暴露 toolPolicy（6.6.38）→ 成果血统 provenance（6.6.39）→ 上下文经济学度量（6.6.40）→ 事件溯源 + 回放（6.6.41）。
- 回归：宿主 197 个测试文件、3212 项断言通过（4 项 Windows 既有失败与基线一致）；UI 23 个测试文件；内核 1097 passed / 32 skipped 未变；doctor 本地通过。

## 6.6.41 更新（事件溯源 + 回放：只追加判定流水，重放 diff 抓行为漂移）

- **新增 `replay/event-log.js`**：只追加 JSONL 事件日志 `.coderef/audit_log/events-YYYYMMDD.jsonl`——每条带 `seq`（文件内从 1 递增）与 `ts`；按天分文件、单文件超过 1MB 自动滚到 `-2`/`-3`；读取时坏行跳过并计数（`readEventFile` / `readEventFiles`）；目录不存在自动创建。
- **新增 `replay/replay.js`**：只重放纯确定性判定并与记录比对——`evidence_gate` 重算 `evaluateEvidenceGate` + `renderEvidenceGateLine`（比 `state` 与 `line`）；`inject_relevance` 在 `mode=auto` 且 `latest` 非空时重算 `isProjectRelated`（比 `related`）；其它 kind / 畸形事件计入 `skipped`（不认识就跳过、不假装通过）；不一致给出 `diffs`（字段 / 记录值 / 重放值）。
- **接线**：`context/index.js` 的 `createPreStepHandler` 新增可选 `onEvent`（记录失败吞掉、不影响本轮注入）；`index.js` 把它接到 `appendEvent` 写 `.coderef/audit_log/`。本轮只覆盖 pre-step 两门（证据门槛 / 相关性门），守卫事件与 fork/多后端留 6.7.x。
- **新增 `scripts/replay-events.mjs [项目根] [--json]`**：读日志 → 回放 → 打印/输出漂移摘要；退出码 0 无漂移 / 1 有漂移 / 2 没有事件日志。
- 新增 `test/replay-events.mjs`（10 项：追加与 seq / 坏行跳过 / 滚动 / 回放一致 / 篡改抓 diff / 相关性三态 / skipped / pre-step 接线零漂移 / onEvent 抛错不影响注入 / CLI 0·1·2）。
- 回归：宿主 197 个测试文件、3211 项断言通过（4 项 Windows 既有失败与基线一致）；UI 23 个测试文件未变；内核未改；doctor 通过。

## 6.6.40 更新（上下文经济学：注入 / 工具返回 / 直接读原文三路成本可量、可复跑）

- **新增 `report/context-econ.js` + `scripts/context-econ.mjs`**：量三路上下文成本——A 注入（跑真实 `createPreStepHandler` 装配出的样例 digest 字符数）、B 工具返回（最新 `audit_findings_*.json` 原始字节）、C 直接读原文（findings 引用的源文件合计字节）；token 只给 4 字符 ≈ 1 的粗估。支持 `--json`；没有审计数据时退出码 2 并说明原因，不打印假数字。
- **实测记录 `docs/experiments/context-economics-6.6.40.md`**：方法、复跑命令、示例夹具（`ui-demo`：4 条 findings，A=364 字符 / B=420 字节 / C=470 字节，仅演示量级）、以及**未测的一臂如实说明**——「有注入 vs 没注入」的答对率需要真实对话模型，本机没有，给出后续 A/B 设计与判读规则（不预注册结论、不引用 RAGFlow 的自报数字当自己的）。
- 新增 `test/context-econ.mjs`（8 项：token 粗估 / 比值与除零 / findings 两种形状 / 根外与缺失文件不计 / 取最新 findings / CLI `--json` / 无数据退出码 2）。
- 回归：宿主 196 个测试文件、3200 项断言通过（4 项 Windows 既有失败与基线一致）；UI 23 个测试文件未变；内核未改；doctor 通过。

## 6.6.39 更新（成果血统 provenance：生成方 / 产物指纹 / 是否过期）

- **后端 `artifacts/collect.js`**：8 类成果中非 missing 的条目新增 `provenance`——`generator`（固定可读的生成方标签）、`generatedAt`（最新产物文件 mtime，拿不到退回 updatedAt）、`files`（最多 3 个真实存在的产物文件：`path` + `fingerprint`（复用证据指纹的 sha256 短 8 位）+ `bytes`/`mtime`）、`stale` 与 `note`。
- **过期口径（不猜）**：只有「人话报告页比最新 `audit_findings_*.json` 更旧」才判 `stale: true`；其余一律 `'unknown'` 并写明「产物未记录来源指纹，无法自动判断是否过期」——不把「不知道」说成「未过期」。缺失（missing）的成果不附血统。
- **侧栏「成果」页**：卡片新增血统块（生成方 / 来源指纹 / 是否过期；stale=true 用琥珀色提示「可能已过期」，unknown 如实写未知）；`normalizeProvenance` 只做白名单归一，缺失/畸形不画块、不编造；`lib/client.js` 重建。
- 新增 `test/artifacts-provenance.mjs`（11 项：空项目不编血统 / 形状与指纹校验 / 报告旧于审计 → stale=true / 无记录 → unknown / 无审计可比 → unknown / 上限与自洽）与 UI `test/artifacts-provenance.mjs`（4 项：归一化 / 有血统渲染 / 无血统不画 / stale 与 unknown 口径）。
- 回归：宿主 195 个测试文件、3191 项断言通过（4 项 Windows 既有失败与基线一致）；UI 23 个测试文件全过；内核未改；doctor 通过。

## 6.6.38 更新（工具按需暴露：toolPolicy full / core / auto）

- **新增 `tools/tool-policy.js`**：`toolPolicy` 三档——`full`（默认，66 条工具全部不变，与 6.6.37 行为逐字一致）；`core`（固定 14 条核心工具：audit / scan / scan_list / report / interpret / scope / arch_identity / verify_findings / whitelist / operation_memory / memory / intent_card / task_status / task_cancel）；`auto`（开了治理闭环 `governance: true` 或配了 `roles` → `full`，否则 `core`）；非法值回退 `full` 并告警。
- **工作方向网关扩展 `setToolFilter(fn)`**：策略未选中的工具只入表、不注册到宿主（`registerTool` 返回 false）；策略放宽时补挂被隐藏的、收紧时注销已挂的；工具策略函数抛错 fail-open（照常暴露）；守卫不受策略影响；`status().tools.hidden` 可观测。与 #38 组合：`writing` 方向仍优先（0 工具），切回 `coding` 时只恢复策略允许的工具。
- **接线**：`index.js` 在创建网关后按 `options.toolPolicy` / `governance` / `roles` 解析并调用 `setToolFilter`；不传 `toolPolicy` 时行为不变。
- 新增 `test/tool-policy.mjs`（12 项：取值归一 / 核心清单锁定 / full·core·auto 解析 / 网关过滤与放宽·收紧 / 守卫不受影响 / 抛错 fail-open / 与 writing 组合 / 真实 apply 级 smoke 4 组）。
- 回归：宿主 194 个测试文件、3174 项断言通过（4 项 Windows 既有失败与基线一致）；内核 / UI 未改；doctor 通过。

## 6.6.37 更新（证据门槛 + 熔断：证据不足要明说，门坏了保旧行为）

- **证据门槛（`context/evidence-gate.js`，纯确定性）**：把「手头证据够不够当现状用」判成四态——`none`（没审计过/读不到）、`insufficient`（过期；或所有发现都无可定位文件）、`partial`（新鲜度/定位完整度未知）、`sufficient`（有数据、不过期、都有定位）。只有 `none` / `insufficient` 才在注入里加一行 `[证据不足] 原因 → 下一步：coderef_audit`，不拿过期数据冒充结论、也不沉默。
- **熔断（`context/circuit-breaker.js`）**：门槛数据源（及将来任何可失败判断）连续失败 3 次就跳过 60 秒、冷却到期只放 1 个探针；成功恢复、失败重新计时；熔断期间等于不做这道门＝保持旧行为（不丢证据、不拖慢每轮）。pre-step 接线的 `readEvidenceGate` 读取抛错即计数。
- **接线**：`createPreStepHandler` 新增可选 `readEvidenceGate`；`index.js` 用当前会话工作区 `report-probe.status()` 的 `available / fresh / high / medium / low` 映射快照（`located` 无此信息保持 null，不冒充「全部有定位」）。门槛在相关性门与方向门之后：无关回合、`injectMode: 'off'`、`writing` 方向都不读取也不注入。
- 新增 `test/evidence-gate.mjs`（16 项：四态判定 / 探针映射 / 提示行 / 熔断状态机 / 读取失败 3 次熔断 / pre-step 顺序）。
- 回归：宿主 193 个测试文件、3162 项断言通过（4 项 Windows 既有失败与基线一致）；内核 / UI 未改；doctor 通过。

## 6.6.36 更新（结论—证据成对：claim + 证据指针）

- **人话报告每条问题补证据指针**：`plain-page.js` 生成报告时按当前生效根给每条 finding 附带 `claimEvidence`（新模块 `report/claim-evidence.js`，复用 `evidence-fingerprint.js` 的 sha256 指纹，不另造哈希）：有文件 → 「定位」行追加 `证据 sha256:xxxxxxxx · fresh`；文件没了/越界/读不到 → `missing` / `unproven`；没有可定位文件的写一行「证据：未定位（只作线索，不当作已核实的结论）」。渲染器（`tech-plain.js`）只读不算、保持纯函数；旧调用方（没有 `claimEvidence` 字段）输出逐字不变。
- **注入里的可定位结论补指纹**：架构身份证据引用（`renderArchitectureIdentity`，注入里少数自带 file:line 的结论）在 `projectRoot` 可用时附 `［sha256:xxxxxxxx · fresh］`；读不到时保持原样或标 `missing`，不编造。其余注入内容继续遵守既有口径「只报类别与件数，要细节回工具」，不新列文件名。
- 新增 `test/claim-evidence.mjs`（17 项：短指纹与定位解析、`evidenceOf` 四态、记录指纹比对出 stale、项目根外 unproven、预算裁剪、报告与注入真实接线、无字段时输出不变）。
- 回归：宿主 192 个测试文件、3145 项断言通过（4 项 Windows 既有失败与基线一致）；内核 / UI 未改；doctor 通过。

## 6.6.35 更新（适配 dsh-skill-center 工作方向开关：#38）

- **可选服务 `workDirection`（#38）**：新增 `src/work-direction.js`。宿主（如 `dsh-skill-center`）可通过 Cordis 服务 `workDirection`（`get()` 返回 `coding` / `writing` / `all`；可选 `isProgramming()` 返回布尔值，给了就以它为准；可选 `onChange(listener)` 订阅）或事件 `work-direction/change` 告知当前工作方向；也可在插件配置里写静态 `workDirection` 兜底（不设=按 `coding` 处理，非法值告警并回退）。
- **非编程方向（`writing`）下整体停用**：经网关登记的全部模型可见工具（8 类注册点）与守卫（13 处：写守卫/角色守卫/人闸/参数判据）逐个调用宿主 disposer 注销，停用期间的新注册只缓存；`agent/pre-step` 整段跳过（0 字节注入，不调用任何 reader、不消费 trace 本轮变更、不占 oncePerTurn）；`autoAuditOn` 同时关闭。`recordUserNotice` 仍在门之前记录用户消息。
- **切回即恢复**：`coding` / `all`（或 `isProgramming()===true`）时按原注册顺序重新登记，工具集合/顺序与守卫数量与初始一致；服务缺失、未知方向或读取失败保持现状（active）并只提醒一次，向后兼容旧宿主；无服务时行为与 6.6.34 完全一致。
- **边界（如实说明）**：运行时撤销依赖 DSH 0.4 `ctx.tools.register/guard` 返回的 disposer；本机只在 mock 宿主验证了注销/重挂与 pre-step 0 字节，尚未在真实 DSH 0.4 活跃会话里验证「下一轮模型请求的工具 schema 是否实时消失」；`writing` 期间 resident/graph/dream 后台循环与三条只读 HTTP 路由未额外关闭（非模型可见）。
- **仓库治理**：新增 `.github/workflows/pr-policy.yml`——外部 PR（非 OWNER/MEMBER/COLLABORATOR）自动评论「只接受 issue」并关闭，引导改开 issue；不检出 PR 代码。
- 新增 `test/work-direction.mjs`（22 项：无服务/各方向/`isProgramming` 优先/onChange/事件/静态兜底/非法与未知方向/异常隔离/迟到服务/pre-step 0 字节/真实 `apply()` 下工具=0、守卫=0 与切回恢复）。回归：宿主 191 个测试文件、3127 项断言通过（4 项 Windows 既有失败与基线一致）；内核 1097 passed / 32 skipped（1 项 Windows 既有路径分隔符失败）；UI 22 文件全过；doctor。

## 6.6.34 更新（上下文注入按回合相关性克制，实测反馈）

- **默认 `injectMode: 'auto'`：纯讨论不再强制注入 `coderef-intent`**：pre-step 按本轮真人用户消息判断是否与项目/代码/审计/治理/白名单/报告/文件路径等相关；无关闲聊/讨论（例如「已经回复issue了，麻烦你看看」）直接跳过整段注入——不调用上下文 reader、不消费 turn changes；相关回合仍按原逻辑注入。
- 缺失 `messages` 的宿主/旧调用保持旧行为（照常注入）；`injectMode: 'always'` 恢复每轮注入，`'off'` 关闭注入；`recordUserNotice` 仍在相关性门之前执行，白名单授权硬门不受影响；守卫在工具调用时独立生效，不依赖注入。
- 新增 `context/relevance.js` 与 `test/inject-relevance.mjs`（12 项：分类正反例、截图同款讨论不注入、相关回合注入、跳过不消费 changes、always/off/无 messages/仅注入消息回退）；`audit-route-inject` 测试固定 `injectMode: 'always'` 验证格式与预算不回归；README / coderef-dsh README 同步。回归：宿主 190 文件同基线；内核 1092、UI 22；doctor。

## 6.6.33 更新（团队级接入契约文档：#37）

- 更新 `docs/audit-agent.md` 到 6.6.33 口径：engines 区间、当前工具面/能力说明；新增 **§9 团队级机器接口与接入边界（6.6.33 核对）**——可用机器入口（内核 MCP stdio / 插件只读 HTTP：artifacts、canvases、config / 落盘产物路径 / spill 信封语义）、0 findings 与完整性判定、`coderef.evidence/1` 字段映射、EvidencePackage 与 AuditorRecord 现状与分工、多仓/worktree/锁/副作用/commit 绑定边界、审计官数据与深链、版本能力探测与稳定契约清单。
- 面向 issue #37（Agent Team 2.0 团队级审计接入）逐项答复 C1–C6；本版仅文档与版本元数据变更，无代码行为变化。

## 6.6.32 更新（残余风险收口：授权硬门 + 跨进程锁 + 评审守卫接入）

- **授权硬门（#36 残余）**：新增 `context/user-notice.js`，pre-step 按会话记录最近 5 条真人用户消息（LRU 64 会话；只认 role=user 且 source.kind=user/无 source；空消息不覆盖旧记录）；`coderef_whitelist(action=add)` 与 `registerAgentAuthorizedFp` 双重校验：`user_authorization` 规范化空白后必须是最近用户消息之一的子串，缺记录/自编/过短/无会话一律拒绝且不写盘；工具描述与文档同步（不再是「只校验非空」。）
- **fp-store 跨进程锁**：新增 `withFpLock`（`.lock` 独占创建 `wx`、50ms 重试默认 2s、陈旧锁按 mtime>30s 或 pid ESRCH 清理、同进程可重入、finally 释放）；`registerFpEntry`/`commitFpEntry` 与 `fp-entry.mjs add/disable/promote` 都在锁内重新读-改-写；4 个 CLI 并发写测试全部保留条目、无锁残留。
- **评审角色守卫接入**：`index.js` 在 `roleGuardsEnabled` 分支注册 `createReviewerGuard`（默认仍关闭，不影响日常会话；roles 映射 reviewer 的会话拒绝 `coderef_whitelist(action=add)`、list 放行）；相关 guard 计数测试同步。
- **Windows 链接逃逸测试**：`artifacts-route-edges` 用目录 junction 真实覆盖 intent 条目越界分支（A3/A3b，19 项不再 SKIP）；`collectIntent` 有越界跳过时降为 `partial/partial`；`whitelist-agent-add` 文件逃逸分支用 junction 回退并硬断言至少一种链接方式可用。
- 回归：`whitelist-agent-add`（52）、`context-user-notice`（11）、`fp-store`（38，含锁 7）、`fp-lock-concurrency`（4）、`reviewer-guard`（13）、`roles`（17）、`artifacts-route-edges`（19）；内核 1092 passed / 32 skipped；宿主 189 文件同基线；UI 22 文件；doctor。

## 6.6.31 更新（第二轮 review 修复：白名单安全 + 成果页口径 + 记忆缓存）

- **白名单/fp-store（#36 复查）**：`disabledRevivedBy` 扩展到宽口径——人停用过的 `rule`/`file` 条目会拦住 AI 对同规则/同文件的新增 occurrence（不许逐点复活）；occurrence 目标做 realpath 归属校验（软链/junction 逃逸项目根直接拒绝，`fp-entry.mjs` 复用同一校验且错误不再栈崩）；`latestAuditFindings` 不抛、兼容顶层数组、预算占比闸门按真实 shape 计算；`writeFpStore` 唯一临时名 + 写后回读校验；CLI 禁止 `--source agent-authorized`，`validateEntry` 要求该来源必带授权审计字段；`whitelist` 文案明确授权校验属「合规约束 + 审计留痕」，不是密码学验证。
- **成果页/记忆（第二轮 review）**：`collectIntent` 对 `intent/` 与规则文件做 realpath 归属校验（越界软链拒绝读取）；成果状态统一为诚实 `partial`（人话报告读不了、identity 坏 JSON/目录占名、记忆混合坏行、意图全坏 JSON、Wiki 有 errors/遍历截断、审计文件超 256KB、治理文件占名等，不再出现「未读得了却标未生成」；`newestMatching` 先按 mtime 降序再截断；收集器异常逐项降级）；`memory/digest` 缓存按生效根分键、await 后写发起时根的账本、Map 限长；成果页隐藏页签不轮询/同数据不重渲染、切回补读、错误/提示区加 aria-live。
- 回归：`whitelist-agent-add`（39 项，含宽口径防复活、junction 逃逸、审计字段、预算）、`artifacts-route-edges`（17 项：softlink/junction intent、partial 口径、截断、坏 JSON、排序）、`memory-episode`（17）、`fp-store`（31）、`disabled-revival`（18）、`reviewer-guard`（13）；UI 22 文件全过并重建 `lib/client.js`；内核未变 1092 passed / 32 skipped。

## 6.6.30 更新（#36 受控 AI 误报登记通道）

- **恢复受控的 AI 误报登记**：`coderef_whitelist` 恢复 `action=add`（保留 list / core_rules_get 只读动作）；add 必须带 `user_authorization`（用户明确授权原文/转述，缺失/空/过短直接拒绝且不写盘）、`rule_id`、`file`、`line` 或 `snippet`、`reason`（≥12 字）；仅支持 `occurrence` 具体位置（宽口径 rule/file 仍走人工 `fp-entry.mjs --confirm-broad` 或提议→promote）。
- **写入宿主 fp-store 并留审计**：新模块 `src/report/fp-register.js` 统一指纹/定位/预算（活跃 ≤200、过滤占比 ≤30%）/防复活校验；登记条目 `source=agent-authorized`、`created_by=operator=agent`、`authorization_source=user-notice`、`authorization_note`、`session_id`、`created_at/expires_at`（默认 180 天）；`fp-entry.mjs` 复用同口径。
- **提示与权限一致**：`pr_render.py` 候选误报提示改为 `coderef_whitelist(action=add, rule_id, file, line, reason, user_authorization)` 并说明无授权会被拒、宽口径需人工；评审角色守卫拒绝 `coderef_whitelist(action=add)`（评审只判、不改标尺）；技术报告/规则账本区分「AI 获用户授权登记」。文档同步（README）。
- 回归：`whitelist-agent-add`（19 项：授权成功+fpMatcher 命中+审计字段、无授权/22 种非法入参拒绝不写盘、预算/占比/防复活、只读回归、展示区分）；内核 `test_whitelist_agent_add_hint`；内核全量 1092 passed / 32 skipped；宿主 185 测试文件同基线；UI 22 文件；doctor 本地/远程通过。

## 6.6.29 更新（成果可见性 + spidermap 借鉴）

- **成果清单只读路由**：新增 `GET/HEAD /plugin/coderef/artifacts`（auth required、只读、按会话根解析、退回配置根）；汇总 8 类真实产物：人话报告、审计发现、Wiki 文档、画布、知识图谱与架构、操作记忆与梦、意图规则、治理台账；每项带真实 `status/source/coverage/updatedAt/meta/items/actions`，缺失就写未生成与生成入口，坏文件标部分可用不编数字。
- **侧栏新增「成果」页签**（总览 / 报告 / 成果 / 观察 / 画布）：展示每类产物的状态（已生成/部分可用/草稿/未生成）、口径（确定性扫描/模型合成·未核实/人写规则/系统注入）、覆盖（已覆盖/部分覆盖/未覆盖）、更新时间、明细与打开/提问/切页签按钮；有读取失败、缺接口、空清单等诚实状态与重试。
- **spidermap 借鉴落地**：引入口径/覆盖徽章与图例（明确「未生成 ≠ 没有问题」），并新增「边界说明」卡（会做什么 / 绝不会做什么 / 数据在哪 / 需要你确认），把能力边界与数据落点直接告诉用户；观察页「环境事实」标签由「还没核实」改为「确定性扫描」。
- 回归：`artifacts-route`（12 项：全缺/部分/坏 JSON/会话根与回退/intentDir/405/只读快照）与 `artifacts-tab`（17 项：五页签、徽章、三类动作、降级、错误态、边界卡、不编造）；UI 22 文件全过并重建 `lib/client.js`；真实 DSH web 宿主（0.3.0-rc.2）实际点击验收通过。

## 6.6.28 更新（#35 复查：新内核 parent_context 声明不被 JS 兜底降级覆盖）

- **启发式 basename 降级修正**：`business_semantics.py` 在 summary 声明 `ambiguous_basename_policy: "parent_context"`（新内核已按父目录上下文归类通用 basename）；`canvas/pipeline.js` 在此声明下不再按 basename 一刀切把 `src/web/client`（用户界面）、`src/storage/client`（数据存储）降为未标注；旧内核/无声明时仍走 JS 兜底。`canvas-heuristic-draft.mjs` 增至 9 项（新增父目录上下文保留用例）。

## 6.6.27 更新（review 修复 + 展示口径纠正）

- **展示口径纠正**：`assets/banner.svg` 与 `assets/screenshot-1.png` 更新为 6.6.26 新侧栏真实渲染，创新传播改为真实 `inn` 口径「扫描了 135 个文件，没发现传播缺口（0 处）」，清除旧版「47 处小毛病」文案；README 的 dsh engines 徽章同步到 `0.4.0-rc.2`，并更新截图配文。
- **内核 review 修复**：`asa_scan` 堵住 7 类 `AGENT-SEC-36` 静态可执行判定绕过（迭代变量重赋值、数组解构空位、对象属性覆盖、参数/循环重赋值、对象 spread、函数别名逃逸、未知解构默认值）；`governance_checks` 修同行多赋值漏检、收紧文档讨论语境豁免到本行、修正全大写含数字凭据被误当变量名；`path_taint` 收紧白名单净化（必须使用校验返回值/失败分支拒绝、别名不保护整条 `path.join`、重赋值失效、拒绝顶层裸 `|` 弱锚定正则）；`wiki_generator` 取消/异常路径清理旧 `.last-update.json`；`wiki_text_quality` 修正完整短列表项与英文并列被误判截断；`canvas_engine` 同格复制节点错位、流程画布新增节点带默认 `props` 不重叠。
- **宿主/侧栏 review 修复**：`tech-plain` 规则号清洗只剥真实规则号（不再误伤 `params[userId]` / `items[0]` / 路径 `[id]`）；`MAT-CFG-03` 从工程补强清单拆出独立成问题块，one-thing 优先普通项（仅剩它时仍如实输出）；`findingRuleId` 统一用于误报识别/计数；`report` 工具技术报告与 plain 报告统一使用生效根；创新探针按项目根缓存、计算 `stale`、兼容任务信封、加载全局并发闸门 + 工作区上下文 LRU（上限 12）+ 卸载 close；`workspace-root` 会话回退配置根时不残留旧活跃根；记忆 episode 跟随下探后的生效根；`state-detail` 创新下钻工具改为 `coderef_scan` 并附 `toolArgs`；`cards.js` 空串 name 回退 title；稳定化时区/时间相关断言。
- 新增/更新回归：内核 1088 passed / 32 skipped（新增 23 项）；宿主新增 `workspace-contexts` 等用例（184 个测试文件，4 个 Windows 既有失败与基线一致）；UI 21 文件全过并重建 `lib/client.js`；doctor 本地/远程通过。

## 6.6.26 更新（展示升级 + 人话报告 + 创新传播 + 业务画布）：#33–#35

> 本版在 6.6.25（真宿主实测适配 dsh 0.4.0-rc.2）基础上叠加展示升级与 #33–#35 修复，6.6.25 的引擎区间与文档变更全部保留。

- **侧栏展示升级（浅色，不加深色主题）**：右栏改为「总览 / 报告 / 观察 / 画布」页签；总览显示四态状态卡 + 体检单式指标 tile（数值/进度条/不可算态）+ 来源卡片；报告页整合四态明细、流程进度与原文折叠；空态配行动按钮（跑体检/刷新人话报告/画业务画布/手动触发梦）；四态明细 `items` 兼容对象数组（创新缺口显示「名称（模块）」）。保留既有 #20/#21/#22/#29 全部行为。
- **#33 人话报告去模板化**：移除固定三问与二选一套话，改为「定位（规则+文件行）→ 实际触发 → 风险 → 建议动作」；补齐 21 条 MAT-* 与路径穿越等规则映射（`.gitignore` / README 不再套用错配类比）；`matu` 工程建议收敛为简短清单且不与「不用你管」重复；未运行流程折叠为一行不铺表格；合并重复的 `如果只做一件事` / `我按判定要处理的` 小标题。新增 `plain-report-quality`（12 项）。
- **#34 创新传播改用真实 `inn` 检测器**：四态 innovation 来自 `coderef_scan(tool="inn")`（支持后台任务轮询与限频），0 缺口显示 0 项正常、未运行/失败显示无法判断，不再拿 audit findings.suggestion 数量冒充；`stateDetail.innovation` 带 `at/scope/gaps/items/tool` 明细。新增 `innovation-real-source`（11 项）。
- **#35 业务画布启发式收口**：无 `target_arch`、0 候选、0 箭头、无回放时直接拒绝生成（返回原因与下一步）而不伪装正常画布；仍可出图的启发式场景强制标注「草稿 · 不可用」并禁用路径回放；`business_semantics` 启发式排除 `skills/**/assets/**`、docs、tests、templates、playwright 等非业务模块，卡片不再把模块名当业务动作。保留现有业务画布视觉风格。新增 `canvas-heuristic-draft`（8 项）与内核 `test_business_semantics_heuristic`（4 项）。
- **门面整理**：README 重写为面向用户的 443 行结构（banner/徽章/亮点表/真实截图/快速上手/适合与不适合/可靠性/FAQ）；历史更新全部拆到本 `CHANGELOG.md`；新增 `assets/banner.svg`、`assets/architecture.svg`。

## 6.6.25 更新（真宿主实测适配 dsh 0.4.0-rc.2）

- **新增实测支持 `dsh 0.4.0-rc.2`**：逐条对照 rc.2 新增官方中文升级指南（POSIX 上 `write` / `apply_patch` 新建文本文件权限由 `0600` 改为 `0644`，可通过 `umask 077` 收紧）与 0.4 系列破坏性变更，确认内核不违反 `L0-0005`；在官方 npm 发行版 `@deepseek-ai/dsh@0.4.0-rc.2` 真启动 web 宿主实测安装激活、两个 fiber 无报错、66 条 `coderef_*` 工具注册、侧栏 `client.js` 下发 200、画布路由 401/200。
- **兼容区间精确放行单个候选版**：第五段新增 `>=0.4.0-rc.2 <0.4.0-rc.3`（根 `package.json`、两个插件包、lock、两份 README 同步），只放行已实测的 `0.4.0-rc.2`，未测的 `0.4.0-alpha.2` / `alpha.3` / `0.4.0` 与 `0.4.1-alpha.1` 仍拒绝；`host-range` / `host-version` 边界断言同步。
- **升 0.4 前请备份**：0.4 线会把工作区存储升级为版本 3，升级后旧版 0.3 会拒绝读取。

---

## 6.6.24 更新（流程画布角色×阶段泳道 + 0 连线禁用）：#32

- **#32 分层布局恢复 actor×stage 泳道**：节点带 `props.actor`/`props.stage` 且画布数据有 `lanes`/`stage_bands` 时，`layoutLayered()` 走 `layoutFlowLanes()`，按角色行（`lane.y + 16`）× 阶段列（`stage_band.x`）恢复坐标（与 `arch_flow` 初始坐标同源），不再把 `tier` 为空的流程格子压成按 label 排序的通用 7×3 网格；提示「已分层布局(角色×阶段泳道)」。
- **#32 0 条连线时禁用「力导向」**：`layoutForce()` 在 `edges.length === 0` 时直接拒绝执行（不移动节点、不写撤销栈）并提示「当前画布没有连线，无法力导向布局」；工具栏「力导向」按钮由 `syncForceButton()` 随 `render()` 同步 `disabled`/说明 title。
- 新增回归：`test_canvas_layout_relayout.py` 增 3 项（3 角色×7 阶段 21 节点真实流程网格：力导向后分层完全恢复原坐标且每行只属一个角色、7 列；0 连线力导向不改坐标/不入历史/给出原因；HTML 带按钮同步逻辑）。既有 #30/#31 用例改为带 1 条连线以适配 0 连线拒绝语义。

## 6.6.23 更新（多行分层布局修复：#31）

- **#31 多行布局所有行都生效**：`canvas_engine.py` 的 `layoutLanes()` / `layoutLayered()` 拆行时原来 `rows.push(cur); cur.length = 0` 复用同一个数组引用，导致 `rows` 里每行都变成最后一行——21 个节点只重排最后 7 个，其余停在力导向坐标却提示「已分层布局」。现改为推入后 `cur = []` 新建行数组（`const rows = []; let cur = []`），多行分层/泳道布局覆盖全部非 `pinned` 节点。
- 新增回归：`test_canvas_layout_relayout.py` 补两项多行场景（21 个节点、每行 7 个共 3 行；`tier` 空与 `tier` 非空两条分支），断言全部节点从初始坐标重排、至少 3 个不同行 y、力导向后再分层每个节点都回到确定坐标、重复分层无变化不入撤销栈。

## 6.6.22 更新（侧栏环境事实 + 流程画布重新布局：#29–#30）

- **#29 侧栏识别 `coderef_operation_memory` 环境事实**：`parseMemorySections()` 新增 `[操作记忆] 环境事实（N 项…）` 分段识别，按「环境事实」分组完整展示全部条目（不再受前 4 条截断），真实的 `recover` 输出不再落成「我还没记下什么值得说的事」空态；原有 5 种梦笔记标签解析与展示保持不变。
- **#30 流程画布显式布局可重新排布**：`layoutLanes()` / `layoutLayered()` 不再以 `x===0 && y===0` 判断是否已放置，显式「分层布局」重建所有自动节点（仅 `pinned` 节点保留人工位置），力导向后可以回到确定的分层/泳道布局；布局前后无变化时不入撤销栈、只提示「已是最新布局」，不再空转却污染历史。
- 新增回归：`coderef-ui/test/sidebar-memory-env.mjs`（3 项，真实 recover 文本 + 5 种旧标签 + 混合场景）；`coderef-ai/tests/test_canvas_layout_relayout.py`（3 项，Node 实际执行画布布局 JS 断言坐标与撤销栈，覆盖泳道/分层两态与 `pinned`）；重建 `coderef-ui/lib/client.js`。

## 6.6.21 更新（人话报告同根 + 文档任务与 Wiki 收口：#24–#28）

- **#24 人话报告统一使用生效根**：父工作区自动下探子项目 B 后，probe、scorecard/refresher、架构健康分、报告写入路径与 `coderef_report` 读取全部切到 B，页面标注「报告对象：B（自动定位子项目）」，不再混用 A 的架构分项与 B 的 findings/freshness；A 自己有产物时仍用 A。
- **#25 `coderef_docs` 后台任务与超时一致**：默认预算提高到 30 分钟（不再被通用 600s 截断），统一按内核后台任务启动并轮询；显式 `background:true, wait:false` 立即返回 `task_id`；预算耗尽会取消任务并返回可追溯的 `timeout`/`cancelled` 状态，取消不再标记为 completed。
- **#26 Wiki 多语言盘点**：识别 `.py/.js/.mjs/.cjs/.ts/.tsx/.jsx` 及 HTML/前端信号与 Node `package.json` 子项目，给出准确的文件总数、语言分布与模块清单；有前端源码时不再断言「没有网页界面」；非 Python 文件仅计入盘点并明确标注范围限制；混合/聚合工作区置信度降为 medium 并提示多项目。
- **#27 Wiki 截断门禁**：列表项尾随空格、数量/名词悬空收尾、复句未闭合、悬空章节标题均判为截断；截断走失败占位/重试路径，不写成功 `.last-update.json` 并清除旧成功标记，`WIKI_INDEX` 标「⚠️ 生成失败」，`scorecard` 文档维度不把失败占位计为覆盖。
- **#28 ENTRIES 入口与索引**：只把真实入口（`main`/`cli`/`run`/`start` 等、`__main__` 入口、脚本级入口）放入 ENTRIES，过滤 `kill_port` 等内部 helper；入口文档清理整篇外层代码围栏；`WIKI_INDEX` 链接统一相对路径；入口证据基于全工作区定义/调用索引（如实列出多个定义与调用，区分「已索引文件未查到」与「确定没有」，非 Python 披露范围限制）。
- 新增回归：`report-child-root`（9 项）、`docs-background`（16 项）、`test_docs_task_cancel`（8 项）、`test_wiki_multilang`（6 项）、`test_wiki_truncation`（10 项）、`test_wiki_entries`（5 项）。

## 6.6.20 更新（扫描精度收口 + 侧栏与多工作区：#15–#23）

- **#15 `scope` 通配符目录规则覆盖目录自身**：`skills/*/scripts/**` 这类规则除文件外，同时排除 `skills/brooks-test/scripts` 等中间/末端目录自身（对带通配符的 base 做 glob 并覆盖祖先目录），目录级 finding 不再进入 audit/report。
- **#16 `MAT-CFG-03` 跳过测试夹具与 scope 排除范围**：敏感内容扫描复用 `is_test_scope` 口径并尊重 `.coderef/scope.json`；测试里的假密钥常量不再判 fail，生产源码真实硬编码密钥仍报。
- **#17 `AGENT-SEC-36` 扩展静态可执行文件识别**：支持条件表达式、数组/对象解构别名、静态命令表、同文件 helper 参数与默认值、`process.env.X || 'default'` 默认值链；`shell: true`、动态拼接与未知命令仍报 blocker。
- **#18 `IRON-SEC-01` 文档规则只对真实高熵密钥上报**：`sk-lf-...` 占位符、环境变量存在性检查、在 shell/`.env` 设置凭据的通用说明、历史误报讨论不再误报 critical；真实可复制的密钥字面量仍报。
- **#19 `AGENT-SEC-PT` 降噪**：`process.env` 配置根目录不再按 HTTP 级不可信来源报 high（降 low 并注明）；同文件白名单 helper（`^[a-z0-9-]+$` 校验后返回 `name`）视为净化；`*.test.*` / `test-*.mjs` / `__tests__` 等测试夹具文件命中降 low；真实路径穿越正例仍 high。
- **#20 侧栏「这个项目现在怎么样」空态兜底**：四态已注入但无流程行且无 metrics 时显示空态提示，不再只剩空标题。
- **#21 「梦」空态文案与实现一致**：自动梦默认关闭（需开启 `dreamAutoRun`），后台笔记不会自动出现在侧栏；只展示本会话对话观察与手动 `coderef_dream` / `coderef_operation_memory` 结果。
- **#22 「这些数字从哪来」纳入四态注入来源**：显示 Host 注入说明、收到时间与统计范围；有注入数字时不再说「还没有可以追溯的记录」。
- **#23 多工作区根统一解析**：新增 `workspace-root.js`，按当前会话 `header.cwd` 解析工作区、解析不到退回配置根；四态注入、报告页、梦、常驻探针、宿主画布工具与画布列表共用同一解析器，并按工作区隔离探针/报告/缓存。
- 新增回归：scope 通配符、MAT-CFG-03 测试范围、文档占位符、SEC-36 静态表达式、PT 净化/测试降级、侧栏空态（10 项）、宿主多工作区（10 项）；客户端产物 `coderef-ui/lib/client.js` 已按新源码重建。

## 6.6.19 更新（内核误报与漏报收口：#13–#14）

- **#13 `IRON-SEC-01` 不再把静态 i18n 键当硬编码凭据**：`core/governance_checks.py` 的名称判断支持前缀写法（`shortKey` 等），并排除「全小写 + 点/连字符/下划线/斜杠分词的纯字母低熵串」（`short.skill.center.label` / `short-skill-center-label` / `shortskillcenterlabel`）；真实高熵密钥（`apiKey = 'QwXK…'`）仍报 critical。
- **#14 `AGENT-SEC-SECRET` 补回 `.env` 写入召回**：`core/asa_scan.py` 新增 AST + 轻量常量传播 `_env_write_risks`，识别 `Path(".env").write_text(...)`、`env_path = Path(".env")` 后 `env_path.write_text(payload)`、`Path(base) / ".env"`、`Path(".env").open("w")`、`open(Path(".env"), "w")`；`conf.write_text(...)`（redis.conf）、`path.write_text(...)`（Review.lean）、源码字符串里的 `write_text`、仅凭变量名 `env_path` 的无来源写入均不报。
- 新增测试：`test_credential_i18n_key`（4）、`test_env_write_ast`（10）。

## 6.6.18 更新（内核误报与 scope 收口：#7–#12）

- **#7 `scope.json` 统一作用于 findings**：`core/scope.py` 新增 `filter_findings`，`dir/**` 规则同时覆盖目录本身（目录级 finding）；`_denoise` 汇聚前与 `_load_findings_json` 复用旧产物时都按当前 scope 过滤（项目级空 `file_path` 保留）。
- **#8 `AGENT-SEC-37` 不再误报 `client.eval()`**：只认裸 `eval(` 与 `window/globalThis/self/global.eval(` 与 `new Function(`，对象方法 `.eval(` 不再命中。
- **#9 `AGENT-SEC-06` 忽略字符串字面量**：用 `tokenize` 收集字符串区间，`"os.remove"` / `"os.rename"` 等数据字符串不再报 blocker，真实调用保持 blocker。
- **#10 `AGENT-SEC-36` 识别静态可执行文件**：`process.execPath` / `process.env.X` / 常量链 + 参数数组 + 无 `shell: true` 不再报 blocker；动态命令与 `shell: true` 仍报。插件层 `known-false-positives.js` 移除整条 `AGENT-SEC-36` 种子（内核已按调用形态区分，避免遮蔽真实注入）。
- **#11 `dead_link` 只认显式 Markdown 链接**：跳过 fenced code、行内 code 与 front-matter，不再把反引号里的模板/计划路径判死链；报告真实行号。
- **#12 成熟度/韧性按 Node 栈判定**：`MAT-TEST-01` 识别 `node --test` 与 `node:test`；`MAT-CI-03` 识别 `package.json` scripts；Node 项目的 Dockerfile / `.env.example` 标 `not_applicable`（不计分、不进 findings）；`AGENT-RESILIENCE-*` 对 Node 项目或无 LLM 调用信号的 Python 项目整组跳过。
- 新增测试：`test_scope_findings`（5）、`test_eval_receiver`（3）、`test_sec06_strings`（2）、`test_sec36_static_exe`（4）、`test_dead_link_markdown_only`（3）、`test_node_stack_audit`（3）。

## 6.6.17 更新（父目录工作区自动定位子项目产物）

- **会话工作区是父目录（多项目）时，四态自动找到子项目的 `.coderef` 产物**：在会话工作区本身没有 `audit_findings_*.json` 时，自动下探一层子目录，找带审计产物的子项目（多个候选取产物 mtime 最新），摘要末尾标注「自动定位子项目 <名称>」，不需要用户切换工作区或手配 `projectRoot`。
- 只在会话根（`sessionRoot` 解析为 `session`）踩空时启用发现；最多扫 200 个子目录、跳过 `node_modules` 与点开头目录；找不到仍给出 `projectRoot` 提示。
- 新增测试：`coderef-dsh/test/probe-session-root.mjs`（5 项，含父目录自动定位与最新候选选择）。

## 6.6.16 更新（四态按当前会话工作区读产物）

- **修复「会话工作区是父目录时四态永远无法判断」**：`report-probe` 支持按会话根解析（复用画布路由的 `createSessionRootResolver`），每轮 `agent/pre-step` 刷新四态时先读当前会话工作区的 `.coderef/audit_findings_*.json`，解析不到才退回配置 `projectRoot`；无 `sessionId` 的后台刷新仍用配置根。
- **空产物时给出可操作提示**：会话工作区没有 `.coderef` 时，人话报告摘要提示「当前会话工作区没有 .coderef；若体检的是子项目，请在 profile 里用 projectRoot 指定」。
- 新增测试：`coderef-dsh/test/probe-session-root.mjs`（4 项）。

## 6.6.15 更新（每轮注入带 Windows 路径书写规范）

- 每轮 `agent/pre-step` 注入新增 `[路径规则]`：Windows 本地文件链接写 `D:/...`（盘符开头），不要在盘符前加 `/`、不要写 `</D:/...>`，避免桌面版预览打不开。该规则随 intent 段走，不挤占极小预算下的引用规则与常驻结论。
- 新增测试：`coderef-dsh/test/path-rule-inject.mjs`（3 项）；宿主侧兼容问题已反馈官方 `deepseek-ai/deepseek-harness` Discussions #16870。

## 6.6.14 更新（文件地址归一化）

- 侧栏打开本地文件时统一归一化路径：模型常按 Markdown 习惯写出 `/D:/...`，桌面版只认 `D:/...` 盘符开头，前导斜杠会拼出打不开的 `dsh-resource://file/session/<id>/D:/...`（报「文件不存在，可能已被移动或删除」）。现在自动去掉盘符前的多余斜杠。
- 新增测试：`coderef-ui/test/file-address.mjs`（3 项）。

## 6.6.13 更新（恢复 rc.1 兼容声明 + 侧栏观察只记人话）

- **修复 6.6.12 并发发布造成的区间回退**：根 `package.json` 与两个插件包的 `engines.dsh` 恢复第四段 `>=0.4.0-rc.1 <0.4.0-rc.2`，与 lock 和 `host-range` / `host-version` 测试一致。
- **侧栏观察只记人话**：观察器只记录人说的约定 / 决定 / 坑 / 发现，不再把工具结果与助理长文截成 220 字塞进「梦注意到了什么」；新增 `coderef-ui/test/observer-role.mjs`（2 项）。

## 6.6.12 更新（真宿主实测适配 dsh 0.4.0-rc.1 + 侧栏观察只记人话）

- **新增实测支持 `dsh 0.4.0-rc.1`**：在官方 npm 发行版 `@deepseek-ai/dsh@0.4.0-rc.1` 真启动 web 宿主实测：安装通过、两个 fiber 激活无报错、66 条 `coderef_*` 工具全部注册、侧栏 `client.js` 下发 200、画布路由未认证 401 / 认证 200。未跑真实大模型多轮对话。
- **兼容区间精确放行单个候选版**：新增 `>=0.4.0-rc.1 <0.4.0-rc.2`，只放行已实测的 `0.4.0-rc.1`，未测的 `alpha.2` / `alpha.3` / `rc.2` 与 `0.4.0` 正式版仍拒绝。`host-range` / `host-version` 边界断言同步。
- **升 0.4 前请备份**：0.4 会把工作区存储升级为版本 3，升级后旧版 0.3 会拒绝读取；请先备份 `~/.dsh`。
- **修复「梦注意到了什么」显示截断的 JSON / 命令日志**：观察器原来把工具结果与助理长文也按关键词收进观察，并截到 220 字加省略号。现在只记录**人说的约定 / 决定 / 坑 / 发现**，工具原始输出回归各自的工具卡，不再污染侧栏。
- 新增测试：`coderef-ui/test/observer-role.mjs`（2 项）。

## 6.6.11 更新（底部状态栏快捷入口）

- **底部「项目审计官」入口**：在输入框下方状态栏（`conversation.composer.dock`，tok/s 与缓存命中那一行）新增一个「项目审计官」按钮，点击打开或收起右侧面板；右侧「开始」页入口保持不变，用户可从两处开启。
- 新增测试：`coderef-ui/test/bottom-entry.mjs`（6 项，覆盖展开/收起/打开分支与产物）。

## 6.6.10 更新（左侧配置页 / 右侧栏滚动修复）

- **左侧「CodeRef 配置」页**：左侧主导航新增齿轮入口与同 id 主面板，一页管理 `confirm`（auto/review/strict）、`auditAuto`（auto/manual）与右侧「项目审计官」四态显示开关；保存经 Host 的 `GET/POST /plugin/coderef/config` 写入 `<projectRoot>/.coderef/settings.json`（白名单校验、原子写盘），四态显示与自动审计即时生效，`confirm` 人闸挂载变更需重启宿主。
- **四态开关搬出右侧栏**：右侧「项目审计官」四态卡片不再画「开/关」按钮，统一由左侧配置页管理；右侧栏显示偏好保存后同步刷新，数据照常计算、不删结论。
- **右侧栏滚动修复**：助理容器补 `min-height:0;flex:1 1 auto;overflow-y:auto;overscroll-behavior:contain`，解决内容超出时看不到下方文本的问题。
- 新增测试：`config-store`（9）、`config-route`（6）、`coderef-ui/test/config-page.mjs`（6）；真 `dsh 0.4.0-alpha.1` 宿主端到端验证 GET/POST 与侧栏资源下发通过。

> 补充（原 `coderef-dsh/README.md` 记录）：配置的核心策略通过 `runtime` 原地更新即时生效。

## 6.6.9 更新（四段审计配方实跑 / 工具契约定稿）

- **四段配方跑成真的**：在一份 6.6.8 完整代码快照（429 文件 / 158423 行，只读）上实跑一轮「审计员 → 盲复核 → 协调器 → 人工确认」，产出七份分角色归档材料。单维度 `coderef_scan(tool="agent")` 56.5 秒完成、43 条发现；抽样 3 条带 `sha256` 与 `sink_token` 的证据包，盲复核只读证据包逐条确定性复跑，**3 条全 PASS**；协调器判定「只记录、不自动改代码」，**人工确认栏留空（AI 不代签）**。
- **实跑坑位回写 `docs/audit-agent.md`**：补齐异步长任务须同会话轮询、spill 信封须读回载荷、盲复核必须物理隔离证据包与分类建议、证据包带内容指纹、`PASS` 不等于修复指令；并拆开原表中 `class` 与事实字段的矛盾。
- **工具契约定稿**：`docs/agent-tool-contract.md` 去掉「草案」标题；新增 `coderef-dsh/test/agent-tool-contract.mjs`（5 项断言：定稿、14 条自检清单、代码落点、7 触发面 4/1/2 口径、发件箱三出口）并挂进 `docs-claims.json` 第 16 条行为证据。

## 6.6.8 更新（适用范围 / 评审隔离 / 人门凭证 / 撤回黏性）

对标 ClearAI 后落地的 P1 + P2 六项，全部为纯静态、零模型额度、不破 `L0-0005` 铁律：

- **P1 适用范围（新增 `src/report/scope-match.js`）**：误报登记可带 `scope`（路径 / 项目 / 规则范围），五态匹配 `applies / out_of_scope / out_of_range / undeclared / unscoped`；不在适用范围内的登记不能用来过滤当前发现，防止「旧模块成立的结论拿去判新模块」。
- **P1 评审角色工具面隔离（新增 `src/roles/reviewer-guard.js`）**：评审角色只读工具放行、写仅限自己的评审报告目录；声明式白名单 + 单调 guard 双保险，拒绝时写明理由。
- **P1 A/B 预注册模板（新增 `docs/experiment-preregistration-template.md`）**：先写判据、止损线、样本与统计口径，失败也保留、不事后追加挑选。
- **P2 人门凭证（新增 `src/skill/human-confirm-proof.js`，接入 `coderef_gov_confirm` 与 `coderef_retrofit_sign`）**：`confirmedBy` 必须是该会话确认门记录里 `answeredBy` 的人，堵住「AI 自己编个名字代签」的缝隙；未接入确认门记录时明确拒绝，不放行。
- **P2 负向知识不可复活（`src/report/fp-store.js` + `scripts/fp-entry.mjs`）**：`add` / `promote` 遇到同靶已 `disabled` 的条目直接拒绝新增，要求人显式处理，不许用「再登记一次」绕过停用。
- **P2 撤回黏性（`writeFpStore` 写盘守卫）**：已 `disabled` 条目不得被静默改回 `active`；撤回与转正只能由人工脚本完成，模型没有写入口。
- 新增测试：`scope-match`（17）、`reviewer-guard`（11）、`human-confirm-proof`（11）、`disabled-revival`（13）。

## 6.6.7 更新（证据指纹 / 口径指纹 / 声明收紧）

- **证据指纹（新增 `src/report/evidence-fingerprint.js`）**：给「引用了某文件」的结论绑一个可复算的 `sha256`（只读被引用的那个文件，不做全仓快照），三态复验（current / stale / unproven）：文件改动或消失即判 `stale` → 旧结论过期、需复检；越界路径拒收；读不到不冒充「未变」。`coderef_verify_findings` 的每条可定位论断输出补一行「引用指纹」。
- **口径指纹（新增 `src/report/criteria-fingerprint.js` + 内核 `scorecard.py` 落 `criteria_digest`）**：`.coderef/scorecard.json` 记下按哪套口径（权重/阈值/等级线/描述）算出的指纹；报告页读取时比对当前口径，口径变了就把旧分数标「按旧口径、需重算」，不当现行结论读。Node 与 Python 两侧同构，实测算出同一串 `sha256`。
- **声明收紧（测试 `test/declarations-strict-params.mjs`）**：所有带参数的声明写死 `additionalProperties: false`（`coderef_gov_confirm` 与 `coderef_retrofit_sign` 补齐），`action` 一律带 enum——让「塞未声明参数 / 自造动作」在协议层写不出来。
- 新增测试：`evidence-fingerprint`（18）、`criteria-fingerprint`（12）、`declarations-strict-params`（4）。

## 6.6.6 更新（修复根包缺少 main 入口导致桌面版按包名启用失败）

- **根 `package.json` 新增 `main` 与 `exports`**：`main` 指向 `./coderef-dsh/src/index.js`。原因：部分宿主/桌面版插件管理在「启用」时会以裸包名 `coderef-dsh` 去加载入口，而 Node 对未声明 `main` 的包默认找包根下的 `index.js`（不存在），导致报 `Cannot find package .../node_modules/coderef-dsh/index.js`。补上后按包名加载与根 bundle 补丁加载都能直达正确的 Host 入口；`exports` 同步导出 `./package.json` 与 `./locale/*.json` 供卡片元数据读取。
- 根 `cordis.patch.yml` 保持不变（Host 与侧栏挂载方式不变）。

## 6.6.5 更新（宿主下限提高到 0.2.3，对齐宿主路由准入）

- **最低支持宿主版本由 `0.2.2-rc.3` 调整为 `0.2.3`**：第一段区间改为 `>=0.2.3 <0.3.0-0`（完整区间 `>=0.2.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.4.0-alpha.2 || >=0.4.0-rc.1 <0.4.0-rc.2`；根 package.json、两个插件包、lock 与 README 同步）。原因：插件画布只读路由依赖宿主的 HTTP 路由准入机制，该机制自宿主 `0.2.3` 起提供；`0.2.2` 系不再支持。主列表维护者据此可在后续条目更新中移除路由披露注记。
- `host-range.mjs` 下界断言同步更新（23 项断言数不变）。

## 6.6.4 更新（真宿主实测适配 dsh 0.4.0-alpha.1）

- **新增实测支持 `dsh 0.4.0-alpha.1`**：在本机用官方 npm 发行的 `@deepseek-ai/dsh@0.4.0-alpha.1` 真启动 web 宿主验证（Windows + Node 24 + 完整内核 Python 环境）——安装进入 profile bundles、配置组合无跳过、66 条 `coderef_*` 工具全部注册、`coderef-dsh` 与 `coderef-ui` 均激活（`error: null`）、侧栏 `client.js` 与画布路由（未认证 401 / 认证 200）实测通过。未跑真实大模型多轮对话。
- **兼容区间精确放行单个 alpha**：第三段写为 `>=0.4.0-alpha.1 <0.4.0-alpha.2`——只放行已实测的 `0.4.0-alpha.1`，未实测的 `0.4.0-alpha.2`、`0.4.0-rc.*` 与 `0.4.0` 正式版仍拒绝。根 package.json、两个插件包、lock 与 README 同步。
- **测试同步**：`host-range`（23 项）与 `host-version`（25 项）边界断言更新；文档更正「CLI add 不校验 engines」的过时描述（0.4 的 `plugin add` 已会直接拒绝不兼容插件）。

## 6.6.3 更新（仓库根一键安装、侧栏更名「项目审计官」、设置卡片中文化）

- **仓库根一键安装（根组合包）**：根 `package.json` 声明 `dsh.bundle`，根 `cordis.patch.yml` 一次挂上 Host（`coderef-dsh`）与侧栏（`coderef-ui`）：`dsh plugin --profile web add "github:keaizuizui/Coderef-Dsh"`。包内自带 `coderef-ai/` 会被内核查找逻辑自动识别，`CODEREF_HOME` 可不设。
- **侧栏面板更名「项目审计官」**：右侧栏标签与标题由「项目助理」改为「项目审计官」，工具卡/工具结果里的画布指路文案同步改为「项目审计官 → 画布」（英文 `Project Auditor`）。
- **设置页卡片中文化**：根包新增 `locale/zh.json` / `locale/en.json` 与 `icon.svg`，「设置 → 插件」中显示中文名称「CodeRef 代码治理」、简介与图标。
- **市场收录准备**：README 加入 DSH Plugin（dsh-plugin.org）收录声明与安装后速查（找 / 改配置 / 更新 / 卸载）；market-submission 备妥主列表条目文件，已提交主列表 PR。

> 补充（原 `coderef-dsh/README.md` 记录）：根 `package.json` 的版本号与 `engines.dsh` 分别纳入 `version-consistency`（12 项）与 `host-range`（22 项）看守。

## 6.6.2 更新（安全边界、工具契约与 dsh 0.3.0-rc.5）

- **授权协议**：新增《NO CLAUDE 条款》（协议第三节）——禁止 Anthropic 及 Claude 系列产品训练、微调、评估本作品（参照 MITNC-1.0）；`README.md`、`coderef-ai/LICENSE`、`test/license.mjs` 同步。
- **人闸补齐**：`coderef_retrofit_sign` 的 `mode=sign` 纳入 gov-confirm 人闸（此前只校验名字非空，AI 可代签）；`createChangeGuard` 新增 `isHuman`——配了 `roles` 时 human 角色的调用放行 CHANGE-01～05（CHANGE-06 照拦）。
- **误伤收窄**：`L0-0001` 的 forbid_paths 去掉 `**/*jsonrpc*` 与 `**/tools_manifest*`（进程内 IPC 文件名不再被当 MCP 出口）；shell 守卫的解释器内联代码只在出现写入迹象时才当写动作；write-scope 的 `>` 按引号状态判定（`awk '$3 > 1'`、`grep "a > b"` 不再被当重定向）。
- **工具输出与文档**：blocked 信封缺 consumer 动作时用 `gateFixHint`（G-A…G-E）兜底一句修复动作；新增《Agent 工具设计契约》草案（`docs/agent-tool-contract.md`）、状态词表契约测试（`test/status-semantics.mjs`）；`docs/audit-agent.md` 补三条编排规则。
- **测试**：补 spill 信封判定（`test/spill.mjs`）与触发队列同 id 重入用例；`smoke.mjs`、`role-write-scope.mjs` 等新增用例。
- **dsh 0.3.0-rc.5**：`engines.dsh` 已覆盖（区间语义），未改源码；`host-range` / `host-version` 补 rc.5 与 0.4.0-alpha.1 边界，README 同步 npm 通道口径。

## 6.6.1 更新（issue #6：导入期环漏报）

旧口径的环检测只读 `CALLS` 边：26 个模块纯 import 成环时调用图为空，`arch_audit`
报 0 环、健康度 10.0「优秀」，整张导入图漏报，并继续传导到 `arch_gap`、对齐度和治理周期。
6.6.1 把导入关系纳入同一套诊断：

- **双图 SCC**：`arch_audit` 同时构造 `call_adj` 与 `import_adj`，分别求强连通分量；
  `cycle_details.kind` 标注 `call` / `import` / `import+call`，同一成员集合去重。
- **健康度**：导入环同样参与扣分，纯 import 环不再得到 10.0「优秀」；`summary`
  新增 `import_cycles` / `call_cycles`，`graph_stats` 新增 `imports_edges` 与
  `modules_in_import_graph`。
- **完整成员与最小真环**：环成员始终完整保留，`min_cycle` 仍是最短真环，
  大分量继续用 `hint_large_scc` 提示。
- **延迟导入**：函数内延迟导入仍不建 `IMPORTS` 边，只在模块节点标注并通过
  `deferred_import_refs` 输出；需要检测时显式传 `include_deferred=true`。
  `TYPE_CHECKING` 下的类型导入默认不计；`test/` 与白名单目录排除沿用原口径；
  `__init__` 纯再导出不虚增环。
- **宿主渲染**：`arch-audit.js` 按环输出 kind / size / 成员（超限提示看
  `cycle_details`），渲染最小真环与大分量提示，不再把成员拼成一条 `→` 假路径；
  存在导入期环时首行提示。`arch-digest.js` 改为 `CALLS ∪ IMPORTS` 求 SCC，
  并给 `IMPORTS` 侧补测试模块过滤。

---

## 6.6.0 更新（推送闭环硬化）

6.5.3 里那条实验性的「事件 → 消费者 → 触发 → 再出事件」链路，这一版变成可交付接口，
四项能力全部默认关闭（环境变量显式开启），详细契约见 [coderef-dsh/README.md](coderef-dsh/README.md) 的「事件出口与外部触发」一节。

- **事件出口**：`.coderef/dsh/events.jsonl` 字段固定；所有事件带 `correlation_id`，`audit.finished` 带 `run_id`，`trigger.*` 带 `trigger_id`；`governance.pending` 保留 `source: probe|trigger`。
- **签名**：webhook 用 HMAC-SHA256 over 原始 body，头 `X-CodeRef-Signature: sha256=…`；有地址无 `CODEREF_EVENT_WEBHOOK_SECRET` 时**拒绝投递**（`CODEREF_EVENT_WEBHOOK_INSECURE=1` 仅本地调试）。触发卡配 `CODEREF_TRIGGER_SECRET` 后必须带合法签名，非法记 `trigger.rejected`、不执行、不占去重表。
- **重试与死信**：失败进 `events/pending/`，5s/30s/2m/10m/30m 退避，最多 5 次，仍失败进 `events/dead/`；重启接管未投完记录，主流程不等待。
- **持久去重**：`triggers/state.json` 原子记录已处理 id 与状态，重启后同一 id 不再执行；`done/`、`failed/` 只归档。
- **串行队列与 HTTP 端点**：并发 1、排队上限 32，超限记 `trigger.rejected`；可选 `POST /trigger`（Bearer、只绑 127.0.0.1、缺 token 不启动），202/401/400，队列满 429。
- **测试**：新增 `test/events-push-loop.mjs` 与 `test/events-loop-integration.mjs`（两轮闭环）。
- **未解决**：消费者侧没有持久队列与 mTLS；死信需要人工处理；平台如何把事件变成外部 AI 的动作仍未内置。

> 补充（原 `coderef-dsh/README.md` 记录）：`events-push-loop.mjs` 16 项，`events-loop-integration.mjs` 两轮闭环 3 项。

---

## 6.5.3 更新（issue #5 实测反馈）

- **大结果 spill 解包覆盖治理链**：`coderef_gov_issues` 的 assert / render / digest 与常驻治理探针的 `classify()` 先解包 10KB 落盘信封 `{note,file_path,chars}`；信封读不回时 fail-closed，并把路径写进理由——不再把「答案在磁盘上」报成「内核没有以 ok:true 回答」。同类排查补到 `coderef_arch_verify` / `coderef_flow_verify` / `coderef_target_adopt` / `coderef_arch_gap`；真实返回体自带 `file_path` 时不会被误当信封。
- **`coderef_arch_gap` 双信封**：先解 spill，再处理内核前置闸门的 `status:'blocked'`（`gate` / `reason` / `envelope.blocked_by[].human` / `owner_actions.consumer`），渲染同步；blocked 话术抽到 `tools/declarations/blocked.js`，与 audit 共用一份。差距渲染不再输出 `?` 占位符。
- **画布清单认三种格式**：`board`（`const DATA` + `boardById`）、`flow`（`const DATA` + `const CANVAS`，计数泳道/节点/连线）、`arch`（`window.__ARCH_DATA__`，计数角色/模块/违例）；返回 `format` 字段，JSON 改用括号配对提取并做必填字段校验。侧栏按格式换计数标签，流程图/架构图不再显示「口径未知」。
- **confirm 注入与实际一致**：`governanceStatus()` 带上 `confirm` 与 `roleSystem`；`[治理]` 行的阶段门说明改为按矩阵输出（auto / review+roles / review 无 roles / strict+roles / strict 无 roles），显式写 `confirm=...`。
- **review 语义如实（低风险口径）**：`describePolicy('review')` 与本文配置章节补「未配 roles 时认不出人，实际等同 auto」；`[治理]` 行显示实际状态；`cards.js` 过时注释更新。**没有**把 guard 改成 fail-closed——真「等人」需要宿主审批接缝，留作后续课题。
- **梦的三态与预算**：`due()` 改为 `'due' | 'not_due' | 'unknown'`，unknown 走 60 秒起、指数增长、最多 5 次的短退避（读到正常应答即清零）；`runs` 只在梦真的做成后 +1（失败与 SKIP 不消耗预算）；生产器的 `failed()` 不再写 `lastDraftAt` / `lastEvalAt`，只有 ok/SKIP 才消耗预算；新增忙碌门：自动审计 / 常驻扫描 / 建图在跑时不发内核请求，并打一条 info 说明让位原因。
- **意图初始化入口**：新增 `scripts/intent-init.mjs`，只创建 `intent/.proposals/` 下的 L2 / open 草案（内容全是 TODO），已存在拒绝覆盖，绝不生成 confirmed；意图目录缺失或为空时，注入提示带上这条命令。
- **侧栏梦文案**：「每 6 小时」改为「默认每 2 小时（dreamAutoIntervalMs 可调）」——那是宿主叫醒梦的间隔，不是内核 dream job 自己的节奏。

**验证**：`CODEREF_HOME` 指向仓库内 `coderef-ai` 跑全量 `run-all`：**161 个文件 / 2812 项断言，PASS 160 / FAIL 0 / SKIP 1**（唯一 SKIP 是 `pipeline.mjs`，缺 `DSH_ROOT`）；`ui-suite.mjs` PASS 152 项；`pytest` **966 passed / 21 skipped / 0 failed**（84 subtests passed）。新增用例覆盖每条正反例：可读 spill / 路径不存在 / 载荷是 error（gov-issues 与治理探针各一组）、arch_gap 的 spill 与 blocked 两种信封、三种画布格式的正例与「普通 HTML / 缺字段」反例、confirm 五档矩阵、梦的三态与退避、失败不消耗预算、忙碌门、intent-init 的拒绝覆盖。

---

## 6.5.2 更新（文档收口）

- **只改文档，无代码变更**：收掉 README 里过期的工具条数（58 条内核 / 59 / 63 / 64 的旧口径），统一改为实际口径「60 条内核声明 + 6 条宿主侧 = 模型可见 66 条，治理阶段门开启 67 条」。涉及对照表的地方按实际工具集合重算：5.X 的 59 − 仍不原样暴露的 5 + 6.X 新增的 6 = 60，宿主侧表补上漏记的 `coderef_canvas_annotate`。判定层与插件代码零改动，测试数字与 6.5.1 一致。

---

## 6.5.1 更新（相对 6.5.0）

- **scan 大结果解包**：`assertScan` / `renderScan` 先 `unwrapSpill` 再判定；落盘读不回时 fail-closed 并明说「已落盘但读不回」，不再把落盘结果报成扫描失败，也不报成 0 条发现。
- **audit 的 `blocked` 透传真实原因与下一步**：`assertAuditResult` 先解包再判，识别内核前置闸门的 `status=blocked`，原因取 `envelope.blocked_by[].human` / `reason`，并附 `owner_actions.consumer` 的下一步；`shape()` 新增 blocked 分支，报告体兜底改成「本次无报告，不可评」，同时认 `report_path` / `summary.findings` / `spill_file_path` / `spill_chars`。闸门拒绝不再被渲染成「结果较大已落盘」。
- **审计明细定位统一口径**：`locateFindings` 内部解包，且不重复解包已解包的载荷；`shapeFindingsPage` 的 spill 分支不再要求模型去读原始落盘文件。
- **`__future__` / `TYPE_CHECKING` 死导入**：DEAD-IMPORT 跳过 `from __future__ import …` 与 `if TYPE_CHECKING:` 块内导入（外部实测 447 次误报的最大噪声源）。
- **依赖清单递归子目录**：requirements 分支接入 `_PACKAGE_IMPORT_MAP`，递归识别子目录 / 子项目的 `requirements*.txt` 与 `pyproject.toml`；`missing` / `unused` 按成员包目录子树判定，不再互相掩盖。
- **手写重试识别**：按 AST 形状识别手写重试循环（有界计数 + `try/except` 条件重入），已存在重试的代码不再报「缺少重试」。
- **DEAD-COMMENT 降噪**：工具指令、标记词、英文惯用语，以及没有代码结构证据的说明性注释不再上报。
- **语言分派纠错**：`IRON-SEC-06` 的 `eval` / `exec` / `marshal` 按 `CodeFile.language` 分派为 Python 专属——Go / Java / JS 的 `Exec(` 不再误报，正则排除 `def eval(` / `def exec(` 定义行；`AGENT-SEC-23` 移除 `json.loads(...ensure_ascii=…)` 误判。
- **同实体同位置规则合并**：`pipeline_runner` 新增 `_dedup_same_entity_rules`，同一函数名、同一 `file:line` 的长函数 / 圈复杂度 / 超 100 行合并为 1 条，`detail` 保留全部规则名、`count` 求和；不同位置、不同实体、非同类规则不合并。
- **函数内延迟导入不建依赖边**：`AstCodeImport` 增 `lazy` 标记（只标函数 / 方法体内的 `import`），图谱只对模块级 import 建 `IMPORTS` 边，模块节点 props 标 `deferred_imports`，架构分层不再被运行时依赖污染。
- **归档 / 证据目录默认不扫**：`CodeAnalyzer.IGNORE_DIRS` 补 `docs` / `legacy` / `archive` / `evidence` 等归档与证据目录，审计范围说明首屏声明扫描边界；`CODEREF_SCAN_IGNORE_DIRS`（逗号 / 分号分隔，设空串＝不忽略）可覆盖。
- **SCA 区分「未覆盖 / 无法比较」与「未发现漏洞」**：新增 `unverified_deps` 与三态版本比较，范围约束、未装 `packaging`、版本未知、离线未收录时改说「未覆盖 / 无法比较」，`pr_stages` 的汇总文案同步；复现 `0.0.9`（`>=`）不命中 / `0.0.18`（`==`）命中，根因是范围约束跳过了 OSV 精确查询。
- **`Finding` 补 `rule` 字段**：从 `title` 的 `[XXX]` 前缀回填，`findings.json` 序列化往返保留，下游 `_rule_id_of` 改为按字段读取，不再从标题字符串反解规则名。

**验证**：`CODEREF_HOME` 指向仓库内 `coderef-ai` 跑全量 `run-all`：**161 个文件 / 2812 项断言，PASS 160 / FAIL 0 / SKIP 1**（唯一 SKIP 是 `pipeline.mjs`，本环境无真实 harness checkout，缺 `DSH_ROOT`）；`ui-suite.mjs` PASS 152 项；`pytest` **966 passed / 21 skipped / 0 failed**（另有 84 subtests passed）；`version-consistency` 11 项仍守住内核真源、两个 package.json、CLIENT_INFO 与 README 声明一致。

## 6.5.0 更新（相对 6.4.4）

- **TS 箭头函数进图，调用边按词法作用域归属**：`export const foo = () => …`、对象属性箭头 `const api = { ping: () => … }`、`export default () => …` 都建独立函数节点；`useFoo()` 连到 `foo`，`api.ping()` 按宿主对象连到属性箭头；同名声明用起始行后缀区分，局部命名箭头带父作用域限定（`outer.inner`），闭包内引用可解析；跨模块 import 的导出箭头也能连边。匿名回调（`[1].map(x => x)`）不进图。
- **链式临时对象算路由注册点**：`express.Router().get(...)`、`new Router().post(...)`、`app.route('/x').get(...)`、`const svc = require('express')()` 都登记为路由注册；`Promise.all(...).get(...)` / `arr.filter(...).get(...)` 这类集合链明确判负。注册事实（`registrations`）与 `exported` 落到节点 props，供候选入口读取。
- **业务动作候选的入口面扩宽**：入口不只看 `main/run/start` 名称，还认路由、命令、装饰器、导出 API 等注册信号；测试/示例路径的入口先剔除并报数；每模块先限名额、不够再放宽，避免一个脚本占满画布；没有入口或图谱时 notes 写明原因。候选仍全部「待确认」。
- **爆发合并标题按实体归因**：`_burst_merge` 不再沿用组内第一条标题。同一实体折叠写「同类 N 条（代表：…；同一实体）」，不同实体写「代表：A、B 等，共 K 个不同实体」；分组键与条目总数/严重度分布不变。`count` 记真实数量，`locations` 只留代表项，其余以 detail 的「其余 N 处未逐条列出」呈现。
- **路径穿越补齐跨模块污点与净化点**：沿 import 图做 1–2 跳有界摘要（形参直达汇、返回值带污点、形参原样返回、返回值已归一化），跨模块 1 跳直达汇为 high、2 跳为 medium，未证仍 low 并注「跨模块未证」；同文件净化点识别 `basename` / `secure_filename` / `safe_join` / `sanitize_filename` / `Path(...).name` 等。`vendor/` 与依赖、构建、测试目录不进索引，与扫描口径一致。
- **口径修正：`os.fsdecode` 不再算净化点**：它只做字节→str，不剥离 `..`；单用 `fsdecode` 后接 `open` 仍按未净化保持 high（`coderef-ai/tests/test_path_taint.py` 有对应用例）。
- **target_arch 闭环与 `ask`**：`coderef_canvas_annotate` 把「出草案 → 问人 → 写回」串成 propose / ask / apply 三动作；ask 是确认 id 的唯一来源，apply 只收 `confirmation_id`，确认人与批准状态从确认门记录读，且 stage 绑定草案内容指纹，草案一变旧确认失效。
- **画布清单多工作区 + 文件监听**：Host 新增 `GET /plugin/coderef/canvases` 与 SSE `…/canvases/events`；按会话解析工作区，解析不到退回配置根并在响应里说明来源；监听器按项目根复用（第一个订阅者创建、最后一个退订关闭），切换工作区不泄漏 `fs.watch` 句柄；SSE 断线或宿主无 webServer 时退回 30 秒轮询。
- **回合头「画布」徽标**：有画布结果的回合头多一个「画布」徽标，点击直接打开右栏画布；失败时标红并把原因写进 title，不再只能从折叠的工具组里找。
- **常驻与梦境 7 天长跑**：新增 `longrun-7d.mjs`，用可注入时钟在秒级跑完 7×1440 分钟：工作时段反复写文件、午休/夜间静默、outbox 5 轮内同结论只投一次、规则生命周期与梦境「夜间生产 → 草稿落盘 → 次日消费」链路；只有梦境段串真内核 + 本地 OpenAI 兼容 stub，不联网。
- **CI 固定 Node 24**：Linux CI 用 `24.22.3` 单 job，并按 `engines` 的 `^24.22.3 || >=26.13.1` 复核实际运行时；Node 22 不在支持区间，不再跑「碰巧通过」的矩阵。
- **README 基线更新**：测试文件数、断言数、PASS/SKIP 与 pytest 数字按 6.5.0 实测刷新；`version-consistency` 仍守住内核真源、两个 package.json、CLIENT_INFO、README 五处一致。

**已知边界**：
- TS 路由注册只认已知路由构造/绑定；自定义工厂返回的注册器可能漏登。
- 只有匿名回调包裹的局部箭头不入图（如 `arr.map(x => …)`）。
- 跨模块污点只覆盖模块级函数，方法调用点不建摘要。
- JS/TS 路径污点是行级轻量分析，不做跨文件解析。
- 爆发合并后的 `locations` 只留代表项，完整数量看 `count` 与 detail。
- `docs` 默认进忽略集：把 Sphinx 扩展（`docs/conf.py`、`docs/_ext/*.py`）当产品代码的项目，这部分默认不扫；用 `CODEREF_SCAN_IGNORE_DIRS` 覆盖忽略集即可纳入。
- 范围约束的依赖会进「未覆盖」清单：`>=1.2`、`~=1.4` 这类无法精确比较的版本只报「未覆盖 / 无法比较」，不查 OSV，**不等于**该依赖没有已知漏洞。
- 同源去重依赖能取到函数名：同实体合并要求「同函数名 + 同 `file:line`」，取不到函数名时（模块级代码、匿名块）相邻的同类规则仍按多条计数。
- 治理确认的 `review` 在没配 `roles` 时判不出谁是「人」，**实际等同 auto**（这是低风险口径，不是 bug）；`strict` 在同条件下会拒绝所有推进。真「必须等人」的硬闸要接宿主审批，尚未做。
- 内核落盘信封（`{note,file_path,chars}`）读不回时一律 fail-closed：如实说「已落盘但读不回」并给出路径，不去猜文件内容，也不让模型把原始 spill 文件当结论。

---

## 6.4.4 更新（相对 6.4.3）

- **画布卡从自己向上逐层展开（dsh 0.3 真实折叠）**：真 GUI 复验发现 0.3 的完成回合会把 process 包成 `hidden="until-found"`，节点行再包一层；旧实现只对工具组 header 调 `header.click()`，既解不开这两层，`useDisclosure` 还会在回合结束时复位。现在 `revealCard` 从卡片往上逐层处理：先对每层 process 祖先派发宿主自己监听的 `beforematch`（浏览器「页内查找可命中隐藏内容」的 reveal 通路），再对仍未展开的 `button[aria-expanded]` / `details > summary` 派发完整 `pointerdown → mousedown → mouseup → click`（均 `bubbles/cancelable/composed`），每层之后重新检查可见性，最多 8 层后停止。**不硬抢宿主回合折叠**：回合结束后宿主仍折叠时不再反复重开，常驻入口是侧栏「项目助理 → 画布」，工具结果正文与卡片摘要都写明这条。
- **「内容未变化」不再丢「打开画布」**：第二次生成返回 `业务画布内容未变化，本次未重写（沿用已有产物）：…`，旧解析只认 `业务画布已生成：`，路径为空导致卡片只剩「看依据」而正文仍叫用户点下方按钮。现在 `canvasPathFromText` 同时解析两种正文；真没有路径（含内核占位符）时隐藏按钮，并删掉「点下方打开画布」那句，只保留侧栏入口。
- **openai 加 `<2` 上限**：`openai>=1.10.0` 无上限会装到 3.x，内核 `LLMIntegration` 初始化报 `Invalid timeout … got httpx.Timeout`（`dream-draft-e2e` 已实证）。`requirements.txt`、`requirements-test.txt` 与 `pyproject.toml` 统一为 `openai>=1.10.0,<2`（实测 1.109.1 可用），新增 `test/dependency-bounds.mjs` 静态断言三处声明一致且不跨大版本。

**验证**：真实 dsh 0.3.0-rc.3 + Chromium 157 复验。完成回合重载后，含画布卡的回合 `aria-expanded=true`、`hidden` 已解除，卡片 `getBoundingClientRect().height=160.5`，两个按钮都在；同一会话里没有画布的回合仍保持 `aria-expanded=false` / `hidden=until-found`（证明不是把所有回合无脑展开）。第二次「内容未变化」在真 GUI 上仍画出「打开画布」；侧栏「画布」列表在生成后从 1 份即时变成 2 份（未点刷新）。新生成回合被宿主折叠时，卡片 `hidden=until-found`，点可见的「已完成，用时 2 秒」可展开该回合，卡片恢复可见且两个按钮都在。jsdom 夹具同步复刻两层 `hidden=until-found` 与 beforematch，锁定「逐层后重新检查」「宿主拒绝时有限次退出」。UI 用例从 132 项增至 139 项；全量 `run-all` **158 文件 / 2677 断言（PASS 157 / FAIL 0 / SKIP 1）**，`pytest` **850 passed / 21 skipped / 0 failed（75 subtests passed）**。

---

## 6.4.3 更新（相对 6.4.2）

- **画布卡不再泄露 COPY key 原文**：真 GUI 上「看依据」按钮显示成 `card.inspect`——`canvas-tab.js` 的 COPY 表缺这个 key，回退分支又把 key 原样当文案。现在补 `card.inspect` / `canvas.open` / `canvas.openFailed` 中英文案（COPY + `locale/zh.json` + `locale/en.json`），并把兜底改成「COPY 没有的 key 返回空串、按钮随之隐藏」，任何情况下都不把 key 原文画给用户。
- **恢复「打开画布」入口**：`index.js` 只给 `coderef_canvas_board` 的 toolview 注入宿主 `openFile`，卡片出现「打开画布」按钮，点击走 `sidebarRight.openResource` 在右栏 iframe 打开；侧栏「项目助理 → 画布」列表保留为第二入口，两条路都可用。工具结果的「打开方式」文案同步改成两个入口。
- **切 tab 回来不再折叠**：dsh 的工具组用组件内 `useDisclosure`，切到「轨迹」再回「对话」会整棵重挂、回到折叠态，画布卡被压到滚动区下面。画布卡挂载时把最近的 `[data-step-process]` 工具组展开一次（用户随后手动折叠不会被反复抢开），重挂后同样生效。
- **侧栏画布列表即时刷新**：画布结果落地时卡片向 store 写一次 `canvas` 信号，`snapshot.at` 变化触发列表 effect 重读目录，不再只靠 30 秒轮询或用户手点「刷新」；首屏空态只代表「当时没有」，不是「生成后仍显示旧态」。
- **右栏 tab 文件名可辨**：dockkit 的 chip 最小宽度只有 80px，活动 tab 还要给关闭按钮让出 24px，534px 宽下 `boards.html` 被截成 `boards.h…`。插件样式表给 `[data-dockkit-strip] [data-dockkit-tab]` 设 `min-width:128px`，三个 tab 仍放得下；更窄时由 dockkit 自己的横向滚动接管。

**验证**：新增 `coderef-ui/test/gui-session.mjs` 可复现会话夹具（jsdom + 真 React 挂载，不调模型），锁定五个失败模式：卡片默认可见、两个按钮都在且文案是「看依据」/「打开画布」、点开落到右栏 iframe、卸载重挂后工具组重新展开且卡片还在、画布结果落地后列表无需手点刷新。UI 用例从 126 项增至 132 项；全量 `run-all` **157 文件 / 2664 断言（PASS 156 / FAIL 0 / SKIP 1）**，`pytest` **850 passed / 21 skipped / 0 failed（75 subtests passed）**。

---

## 6.4.2 更新（相对 6.4.1）

- **TS 同名方法（重载 / getter-setter）各自成节点**：建图层在同一类出现同名方法时把起始行纳入 id（`method:<模块>:<类>.<方法>#@L行`），此前共用 `method:<模块>:<类>.<方法>` 一个 id、被 `INSERT OR REPLACE` 覆盖；字符串键方法（zod v3 的 `"~validate"`）也取到名字，不再落成 `<anonymous>` 被跳过。zod 实测 288 份 method 声明 → 288 个节点（原 286，`JSONSchemaGenerator.counter` 的 getter/setter 只留一个）；匿名节点 0、悬空边 0、重复 id 0，flask 实体数不回退（333 份方法声明全保留，原 312 个节点）。`self` / `cls`、实例化对象与 `Class.method` 调用解析会回退到重载变体，CALLS 边不会因带行号后缀而悬空。
- **审计摘要把已知误报单列**：`coderef_audit` 的默认 summary 原先把 `[AGENT-SEC-36]` 这类已核实误报算进 blocker / high。现在按内置种子 + 项目 `fp-store` 识别已知误报，单独输出条数与原始级别，并从逐条 severity 计数、规则 Top 与内核 tier 的高危汇总中扣除；`detail=findings` 明细一条不删，仍按 `known_false_positive` 标注。
- **`missing_module` 三类非运行期缺失降级**：flask 剩余 8 条分类正确但仍判 high。现在 `TYPE_CHECKING` 下的 typeshed 桩、`docs/` 构建期依赖、测试函数内现场生成后再 import 的模块降为 low（明细里写明原因），其余真实缺失保持 high，不一刀切。

---

## 6.4.1 更新（相对 6.4.0）

- **TS 同名声明不再合并**：同一模块里同名的 `interface` / `type` / `class`（含 namespace 内外）原先共用 `class:<模块>:<名>` 一个 id，被 `INSERT OR REPLACE` 覆盖。现在建图按 `(名, kind, 起始行)` 生成唯一 id（同名声明的 id 带 `#interface@L行` / `#type_alias@L行`），唯一名仍保持原 id；同名类的同名方法也跟随 owner token 各自建节点。zod 517 文件实测：1778 份类型声明 → 1778 个 class 节点（原 1636），匿名节点 0、悬空边 0。
- **入口搜索确定性排序，先剔除测试/示例符号**：`search` 原先只有 `LIMIT`、没有 `ORDER BY`，`tests/` 下的同名 `main` 会占满名额。现在排序固定为精确名 > 前缀 > 点号后缀，再按函数/方法优先与文件/行号/名/id 兜底；测试、示例、bench 等路径在截断之前过滤（`contest` 这类只是名字含关键字的正常路径不误杀）。flask 实测：8 个入口 hint 的搜索结果中测试行 17 → 0，`cli.main` / `Flask.run` 稳定召回。
- **`packages/docs` 纳入文档覆盖**：完整性检查原先只看根 `docs/`，zod 这类把真实文档放在 `packages/docs` 的 monorepo 会被报「项目没有 docs/ 目录」（high）。现在同时识别根 `docs/` 与工作区文档目录，文档文件收 `.md` / `.mdx`，跳过依赖与构建缓存，代码目录按目录边界匹配（`docs2` 不误伤）；确实没有任何文档目录时仍如实报缺。zod 实测该条 high → 0。
- **`missing_module` 覆盖 pyproject 依赖组**：依赖解析不再只看 `requirements.txt`，同时读 `pyproject.toml` 的 PEP 621 主依赖、`optional-dependencies`、`dependency-groups`，以及 poetry / pdm / uv 段；分发名与 import 名（`python-dotenv` → `dotenv`）一并登记，没有 `requirements.txt` 时也不再提前返回，仅靠 pyproject 的项目也能判定。flask 实测：`missing_module` 16 → 8（剩余为 `TYPE_CHECKING` 的 typeshed、docs 传递依赖与测试动态生成模块），未声明的 import 仍照报。
- **eval 同行只报一条，已知误报不计高危**：跨检测器等价规则去重，`AGENT-SEC-37` 与 `IRON-SEC-06` 同文件同行只保留 `IRON-SEC-06`，去重放在邻行合并之前，不同问题/不同行不合并；报告的高/中/低危计数跳过已知误报（内置种子 + 项目 `fp-store`），已核实的误报不再计入高危，未知 blocker 仍照计。zod 实测 eval 相关 2 条 → 1 条。

> **口径提示：条目数 ≠ 缺失项数。** 审计报告里的「条目」是降噪聚合后的 finding 条数——邻行合并，加上「同 tool / category / 规则 / 严重度超过 8 条 → 合并为 1 条统计」；「缺失项」则是 `count` / `locations` 展开后的真实违规数。修掉 8 个缺失项后，组内条数从 >8 降到 ≤8，原本被折叠成 1 条的统计条目会重新拆成多条列出，于是会出现 flask 这种**「缺失项 -8、条目数反而 +2」**的组合。跨版本比较请用 `summary.findings_weighted`（按 `count` 加权）或分页明细里的 `count` / `locations`，不要把条目数当成真实问题数。

---

## 6.4.0 更新（相对 6.3.0）

- **TS/JS 图谱补齐符号与结构边**：tree-sitter 给 TS 类名的节点是 `type_identifier`，旧解析只认 `identifier`，类名退化成 `<anonymous>` 后被建图跳过；方法又因被塞进 `functions` 且 `is_method=True` 被整体跳过——TS 仓的类实体实测为 0（zod）。现在类 / 抽象类 / 接口 / 类型别名统一进图（`class` 节点带 `kind=class|interface|type_alias`），类内方法按 `method:<模块>:<类>.<方法>` 独立建节点；匿名类表达式不得以 `<anonymous>` 混入。同时补上 JS/TS 的三条结构边：模块→类/函数与类→方法的 `CONTAINS`、项目内基类/接口（含 `implements`）的 `INHERITS`、相对 import 与 re-export 的 `IMPORTS`。`node:fs` / 第三方包 / 解析不到的相对路径 / 外部基类一律不建边，边端点必须真实存在；Python 的 import 边仍以结构分析为准、不重复建，避免 Python 仓指标回退。
- **未定标不再报「未建模 / 0%」**：没设 `target_arch` 时，旧口径把「没有目标架构可对照」渲染成代码质量问题——zod 实测报「311 个代码模块未建模 / 对齐度 0%」。现在 `alignment.calibrated=false`、`module_assigned` / `role_coverage` 为 `null`（不可比），不做游离/未建模判定，`coverage_guidance` 改为提示先定标；`arch_canvas` 首屏改说「尚未设置目标架构，对齐度不可比」，不再渲染未建模区。已定标时照旧按真实归属计算、照常报未覆盖模块（不一刀切静默）；缺 `calibrated` 字段的旧数据/外部构造结果按已定标处理，旧报告不被清零。
- **常驻图谱刷新解包 spill 信封**：内核 `_ok` 对超过 10KB 的结果落盘，只回 `{note, file_path, chars}`。常驻摘要直接读 `res.kg`，一次成功的刷新会被报成「节点 0 / 边 0」（实测返回体 33KB）。现在先识别 `file_path` 信封并读回 JSON 载荷再出结论；读不回来时明确说「已落盘但读不回，计数未知」，不伪造 0/0。
- **SCA：工作区协议与 monorepo 锁**：`workspace:*` / `file:` / `link:` / `portal:` / `catalog:` / `patch:` 是工作区/本地目录协议，不是远端依赖，不再拿去查 OSV、也不参与「依赖未锁定」判定；锁文件名单补齐 `pnpm-lock.yaml` / `yarn.lock` / `bun.lockb` / `npm-shrinkwrap.json`。锁覆盖范围改为「自身目录 + 祖先目录」，上界取依赖清单的公共根：仓根 lock 能覆盖 `packages/<x>` 成员，兄弟子项目互不掩盖。zod 实测「依赖未锁定」66 条 → 0；**没有 lock 文件时 `^18.3.1` 仍照报**（降噪不得变成漏报）。
- **成熟度按语言切证据**：旧检测器固定用 Python 口径（只读 `requirements.txt`、只扫 `.py`、只认 pytest/mypy/ruff），扫 TS 仓把 vitest、`*.test.ts`、pino、`process.env`、`package.json` + pnpm lock 全判成缺失（zod 5 条 medium 误报）。现在按根清单判定主语言：JS 仓读 `dependencies` / `devDependencies` / `peerDependencies`、扫 JS/TS 扩展名，按 vitest/jest/mocha、`*.test.*` / `*.spec.*` / `__tests__`、c8/nyc、pino/winston/console、`process.env`/dotenv、pnpm/yarn/bun lock、tsconfig、prettier/biome/eslint、husky/lint-staged 出证据；Python 分支口径原样保留（没有 pytest 仍判缺失，不做假通过）。
- **同一处 eval 去重**：`IRON-SEC-03`（命令注入）曾把 eval/exec 也算命令执行 sink，`eval("print(" + user + ")")` 同一行同时命中 IRON-SEC-03 与 IRON-SEC-06。现在 IRON-SEC-03 只保留真正的命令执行 sink（`os.system` / `subprocess.call` / `subprocess.Popen`），eval/exec 统一由 IRON-SEC-06 报一次；`os.system("ls " + user)` 这类真实命令拼接仍报 IRON-SEC-03。
- **monorepo 成员包纳入定标**：自动定标展开 `target_modules` 时按通用目录名跳过 `docs`，把 workspace 里的真实成员包 `packages/docs` 整包漏掉（zod 的 docs 包有 45 个 TS 源文件）。现在父目录是 `packages` / `apps` / `libs` / `modules` / `services` / `workspaces` 且自身带 `package.json` / `pyproject.toml` 的目录按成员包处理并继续递归；无包清单的普通文档目录仍跳过，避免 target 膨胀。

> **口径变更：未定标时 `unassigned` 计数从「N」变成「0」。** 这是语义变化，不是漏报——旧值 311 的意思是「没有目标架构，全部模块无从归属」，新值 0 配合 `alignment.calibrated=false` 的意思是「不可比、不判定」。**任何依赖 `summary.unassigned_total` / `unassigned_unmodeled` 或 `alignment.module_assigned` / `role_coverage` 下结论的流程，都必须先看 `calibrated`**：
>
> - `arch_canvas` 首屏与画布节点着色：未定标时不再把全部模块涂成「未归属」灰，也不再出「对齐度 0%」（本版已改）；
> - `coderef_arch_gap` 工具卡：未定标时不再输出「游离/未建模模块 N 个」那一行，对齐度数字显示 `?` 而不是 0；
> - 人话报告 / 决策者首屏：未定标时改说「尚未设置目标架构，对齐度不可比」（本版已改）；
> - 评分卡 `alignment` 维度：`target_arch.json` 不存在时本就判 `unknown`；若文件存在但 `tech_roles` 为空，评分卡仍会把 `module_assigned=null` 当 0 计——这是本版已知残留，看到「架构对齐 0 分」且目标架构为空时先按不可比读；
> - 治理/自定义脚本：拿 `unassigned_total` 当 KPI 或阈值判断时，`calibrated=false` 下的 0 不能读成「模块已全部归属」，先定标再比较。
>
> 已定标时口径完全不变：`unassigned_total` 仍是真实未覆盖模块数。

---

## 6.3.0 更新（相对 6.2.0）

- **业务动作候选层**：画布新增「业务动作候选（待确认）」板。不调模型、不猜业务词，只用知识图谱里已有的真实符号：按入口名启发式（`main` / `run` / `start` …）找函数/方法，再沿精确 `node_id` 的 `CALLS` 边做有界 BFS。每条候选必须带 `文件#L行号` 锚点与 docstring 摘要，无行号节点只计数不产出；空结果必须在 `notes` / `candidates.reason` 写清是没图谱、没入口还是被截断。候选 `confirmed` / `declared` 恒为 `false`、不带四态状态，也不进 annotate 草案，因此不会被间接写进 `target_arch`。
- **检测器判据修正**：同一份代码上的发现从 **1,207 → 231**，高危误报 **45 → 0**，`dead_code` **1,019 → 81**。修正的是判据而不是调低阈值：规则表自指、命令/动态执行标识符边界、参数化 SQL、通用 `write_text` 误判 `.env` 落盘、路径拼接与相对 import、模板字面量凭据、测试夹具、`dead_code` 的测试函数/公开 API/被引用私有函数等；每条修正都配正例（不再误报）与反例（真实危险形态仍上报），防止降噪变成漏报。
- **画布入口收敛到侧栏**：侧栏「项目助理 → 画布」是唯一入口，直接列 `.coderef/canvas/` 里真实存在的文件。聊天里的工具卡会被折叠的「已调用工具…」盖住，DOM 在但用户看不到，因此明确不作为入口。清单走只读路由 `GET /plugin/coderef/canvases`；接口不存在（404）说「当前宿主没有画布列表接口」，读失败说「读不到」，都不冒充「还没有画布」。
- **确认绑定草案指纹**：标注确认门的 stage 改为 `canvas-annotate:<草案内容指纹>`。草案内容一变指纹就变，拿旧草案的确认去放行新草案会因 stage 不一致被拒，不会出现「确认过 A、写回 B」。
- **dsh 0.3 支持区间**：两个插件包的 `engines.dsh` 同步放宽为 `>=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0`，已验证 `0.3.0-rc.2` / `0.3.0-rc.3`（npm 当前 latest 为 rc.3，尚无 0.3.0 正式版）。上界仍是 `<0.4.0-0`，未实测的 0.4 线不放行。

---

## 6.2.0 更新（相对 6.1.0）

- **误报登记搬进项目**：唯一真源改为 `.coderef/dsh/false-positives.json`（运行时产物，不进 git），带 `kind(occurrence|rule|file)`、指纹、有效期与状态。人话报告 / 常驻巡检 / 模型侧审计 / 指标四个出口读同一份判定，不再各认一张表。
- **指纹与过期**：`occurrence` 条目用 `sha256(rule_id + relpath + 规范化片段)[:16]` 定位；源码改动导致指纹失配时**宁可不抑制**。到期条目自动降级为「只标注、不过滤」，报告头写「N 条已过期，等你复核」。
- **只能人登记**：新增 `scripts/fp-entry.mjs add/disable/list/verify/promote`；`reason` 必填 ≥12 字、`source` 三选一、默认 180 天有效期；活跃条目 >200 或过滤占比 >30% 拒绝新增；`kind=rule/file` 必须 `--confirm-broad`。模型只能往 `fp-proposals.jsonl` 提议，无过滤效力，人 `promote` 后才生效。
- **回归门**：新增 `test/fp-budget.mjs` 与 `test/fixtures/fp-corpus/`（已知误报 3 / 真问题 5 / 边界 2）：每条生效条目必须命中、单条最多 3 个位置、真问题与边界语料一律不得被抑制、单维度过滤占比 ≤35%（首轮只告警）。
- **堵住 dir-only 吞报告**：6.X 内核快照 `_match_whitelist` 修掉「file/rule/category 全空即命中」——只带 `dir` 的排除条目不再把整份报告吞掉；`coderef_whitelist` 对 dir-only 条目显式告警。旧 `wl_*.json` 只保留目录范围排除语义，不再作为误报登记。

---

## 6.1.0 更新（相对 6.0.1）

- **新画布与侧栏入口**：业务画布可一键生成，侧栏新增「画布」区块，直接列出 `.coderef/canvas/` 里已生成的文件；标注写回改成「出草案 → 人确认 → 写回」，AI 不能自签。
- **审计分页与字段拆分**：`coderef_audit` 默认只回聚合摘要与产物路径，明细按 severity/rule 分页读取；原始分级与检测器 tier 分开陈述，不再混成一套数字。
- **watcher 递归**：图谱监听覆盖子目录，项目文件变更后自动增量刷新；被限频跳过的改动会在冷却结束后补刷，不再丢失。
- **JSX 词法**：JS/TS 解析补齐 JSX 词法，图谱对前端组件不再恒为零条边。
- **误报标注**：已知误报规则在审计报告与分页明细里就地标注，不再当成必须修复项。
- **symlink 加固**：画布落盘前按 realpath 校验 `.coderef`、`.coderef/canvas` 与目标文件，软链指向项目外时拒绝写入且不留空目录；shell 闸把解释器内联代码（`python -c` / `node -e`）当写动作处理。

---

## 项目历史

CodeRef 从「一份看得懂的项目简报」出发，一步步长出静态审计、知识图谱、四大引擎与逻辑闭环。
每个大版本都在回答同一个问题：**让一个不懂编程的人，究竟能对自己的项目知道多少。**

| 版本 | 目标 |
|---|---|
| **1.0** | 写一份完整的项目简报，让人类搞清楚项目是怎么回事 |
| **2.0** | 通过各类审计工具，查清项目有哪些常见问题 |
| **3.0** | 通过知识图谱和 Wiki，建立更详细的简报 |
| **4.0** | 通过四个引擎和四个支柱，增强覆盖、形成逻辑闭环 |
| **5.0** | 治理被反复修改搞乱的混乱管线，让项目回归正确 |
| **6.0.1** | 换交付形态：从「等 AI 来取的工具集」变成「一直在场的常驻助理」 |
| **6.1.0** | 把「谁签字」和「用哪份产物」变成机制：画布标注的人闸、审计产物的时效校验、软链与解释器绕过加固 |
| **6.2.0** | 误报登记成为项目内唯一真源：指纹定位、到期降级、只能人登记、回归门预算；堵住 dir-only 吞报告 |
| **6.3.0** | 业务动作候选层落地（调用链候选取自真实图谱、全部待确认）；检测器判据修正大幅降噪；画布入口收敛到侧栏、确认绑定草案指纹 |
| **6.4.0** | 判定口径对齐真实仓：TS 符号与结构边进图、未定标不再报「未建模 / 0%」、常驻图谱解包 spill、SCA 认 workspace 协议与 monorepo 锁、成熟度按语言切证据、eval 去重 |
| **6.4.1** | 复测收口：TS 同名声明按 kind/行号独立成节点、入口搜索确定性排序并剔除测试/示例符号、`packages/docs` 纳入文档覆盖、`missing_module` 认 pyproject 依赖组、eval 同行只报一条且已知误报不计高危 |
| **6.4.2** | 判定事实收口：TS 方法重载按声明行独立成节点、审计摘要的已知误报单列并从高危汇总剔除、`missing_module` 的 typeshed / docs / 测试现场生成三类降级为 low |
| **6.4.3** | 画布 UI 收口：缺 COPY key 不再显示 key 原文、恢复「打开画布」入口、切 tab 回来工具组重新展开、画布结果落地后侧栏列表即时刷新、右栏文件名不再被截断 |
| **6.4.4** | dsh 0.3 真机收口：画布卡从卡片向上逐层展开（beforematch + 完整指针序列）、「内容未变化」也保留「打开画布」、openai 依赖加上限 `<2` 并加声明断言 |
| **6.5.0** | TS 箭头函数/链式注册点进图、候选入口扩宽、burst 标题按实体归因、跨模块路径污点与 `vendor` 排除（`os.fsdecode` 不再算净化点）、target_arch propose/ask/apply 闭环、画布清单多工作区 + watcher、回合头「画布」徽标、7 天长跑与 CI Node 24 |

> **名字**：本项目现名 **CodeRef**。仓库初版曾以 **PersuadeAI** 名义开发；
> 代码与历史提交中若出现 `PersuadeAI Team`，指本项目早期署名，不是另一个产品。
