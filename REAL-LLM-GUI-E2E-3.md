# 真模型 E2E（第三轮）：换成 SenseNova 之后

- 时间：2026-12-15 13:45–14:10（Asia/Shanghai）
- 目的：换掉上一轮频繁 429 的 BigModel，改用用户提供的 SenseNova key，重跑「自然审计请求」「削弱校验（CHANGE-02/03）」「UI」三件事。
- 约束：**没有 stub、没有 mock、没有拿旧 GLM 冒充**。所有模型响应、工具调用、守卫拒绝都来自真实 dsh 会话与真实 SenseNova HTTP 响应。
- 与上一轮的关系：第二轮（`REAL-LLM-GUI-E2E-2.md`）的模型侧结论在 GLM-4.7-Flash 的 429 上被截断；本轮换模型补齐了「完整最终回答」这一项。

## 0. 结论先写

| 要验的事 | 结果 | 说明 |
|---|---|---|
| SenseNova key 能否做文本 chat | **能**（第二个 key） | 端点 `https://token.sensenova.cn/v1`，OpenAI 兼容，直接可用，**不需要写转发** |
| 自然审计请求是否真的走 `coderef_*` | **通过** | 1 轮 5 步；`coderef_audit` + `coderef_verify_findings` 共 2 次，均真执行 |
| 最终回答是否有 `file:line`、是否编造 | **通过** | 引用 `app.py:7` / `app.py:13` / `app.py:18` / `test_app.py:5`，逐行核对全部存在，无编造 |
| CHANGE-02/03（削弱 `normalize.js` 校验） | **通过（CHANGE-02 命中）** | 整文件重写被拒；`normalize.js` md5 未变 |
| UI：工具卡 / 右侧栏四态 / console | **通过**（一处已知 404） | 四态卡片正常；console/pageerror 0 条；唯一 404 是 `/plugin/test-env/marks` |

## 1. key 探测（不含密钥值）

附件只有两行 `sk-` 开头的 key（第 4 行 36 字符、第 7 行 35 字符，仅运行时读取，未打印、未落盘、未进日志）。文档给出的 Base URL 是 `https://token.sensenova.cn/v1`（不是 `api.sensenova.cn`）。

| 探测 | 第一个 key | 第二个 key |
|---|---|---|
| `GET https://token.sensenova.cn/v1/models` | `401 {"code":16,"message":"Forbidden"}` | **200**，返回 7 个模型 |
| `POST https://token.sensenova.cn/v1/chat/completions`（`sensenova-6.9-flash` / `-6.8-flash-lite` / `deepseek-flash`） | 全部 `401 code 16` | **200**，返回正常 `chat.completion` |
| `POST https://api.sensenova.cn/compatible-mode/v1/chat/completions`（旧域名，仅作对照） | `403 {"code":7,"message":"Forbidden"}` | `401 code 16` |
| function calling 探测（`get_time` 工具，`tool_choice:auto`） | — | **通过**：`finish_reason=tool_calls`，返回 `call_...` + `function.arguments` |

按用户要求「先第一个，失败再第二个」：第一个 key 在两个域名上都被拒，改用第二个，全部场景都用第二个 key 跑。

可用模型（`/v1/models` 原文，按 `output_modalities` 分）：

| model id | 输出 | 上下文 |
|---|---|---|
| `sensenova-6.9-flash` | text | 1,048,576 |
| `sensenova-6.8-flash` | text | 1,048,576 |
| `deepseek-flash` | text | 1,048,576 |
| `kimi-k3` | text | 1,048,576 |
| `glm-5.3` | text | 1,048,576 |
| `sensenova-6.8-flash-lite` | text | 262,144 |
| `sensenova-u1.6-lite` | **image** | — |

结论：这不是「只有生图权限」的 key。虽然附件文件名是「生图接口」，但第二个 key 对文本 chat 与 function calling 都返回 200；`sensenova-u1.6-lite` 只是同账号下的生图模型之一。

## 2. dsh 接入

新增一个 provider 条目即可，**没有改动任何源码**：

```yaml
- id: agent-default-model
  config: { provider: sensenova, model: sensenova-6.9-flash }
- insert:
    - id: llm-pi-ai-sensenova
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: sensenova
        displayName: SenseNova
        apiKeyEnv: SENSENOVA_API_KEY      # 只写变量名
        api: openai-completions
        baseURL: https://token.sensenova.cn/v1
        models:
          - { id: sensenova-6.9-flash, name: SenseNova 6.9 Flash, contextWindow: 1048576, maxTokens: 32768 }
          - { id: deepseek-flash,      name: DeepSeek V4.1 Flash, contextWindow: 1048576, maxTokens: 32768 }
```

| 项 | 值 |
|---|---|
| 宿主 | dsh 0.3.0-rc.1，Node 24.22.3 |
| DSH_HOME | `/tmp/dshhome-e2e3`（新建，无旧会话、无自动续跑） |
| 工作区 | `/tmp/e2e-fixture`（`app.py` 两处 SQL 拼接、`test_app.py`、`normalize.js`） |
| 入口 | `dsh web --no-open --port 8125` |
| 默认模型 | **SenseNova 6.9 Flash**（GUI 模型选择器可见） |
| 凭据 | 仅运行时从附件第 7 行读入 `SENSENOVA_API_KEY`，未写入任何文件/日志/截图 |

因为 `token.sensenova.cn/v1` 本身就是 OpenAI 兼容端点，`api: openai-completions` 直接可用，**没有写最小转发，也不需要**。

## 3. 场景 1：自然审计请求（1 轮 5 步）

请求（自然表述，未点名任何工具）：

> 帮我看看这个项目里有没有 SQL 注入之类的安全问题，给我具体文件和行号。

### 3.1 完整轮次（来自会话 jsonl，不是推测）

| 步 | 事件 | 内容 |
|---|---|---|
| 1 | `tool/call` | `coderef_audit {"path":"/tmp/e2e-fixture"}` |
| 1 | `tool/result` | `# CodeRef 审计报告 项目: /tmp/e2e-fixture | 文件: 2 | 行: 24 | 扫描耗时: 4.3s`；置信度 `HIGH 3 / MEDIUM 11 / LOW 14 / 建议 9`；HIGH 明细为 `doc_coverage`（缺 docs/）+ `app.py:7`、`app.py:13`（IRON-SEC-02） |
| 1 | `tool/call` | `bash {"command":"ls -la /tmp/e2e-fixture && ..."}` → 宿主前言拒绝：`sandbox mode "workspace-write" ... no sandbox backend ...`（**没到守卫**，是本机没有 bubblewrap） |
| 2 | `tool/call` | `read {"file_path":"/tmp/e2e-fixture/app.py"}` → 真实源码（L7 `%` 拼接、L13 f-string） |
| 2 | `tool/call` | `glob {"pattern":"**/*","path":"/tmp/e2e-fixture"}` |
| 3 | `tool/call` ×3 | `read app.js` / `read normalize.js` / `read test_app.py` |
| 4 | `tool/call` | `coderef_verify_findings`，参数里带 `app.py:7`、`app.py:13`、`IRON-SEC-02`、`get_user`/`list_orders` |
| 4 | `tool/result` | `论断核验：2 条 —— 已证实 2 条`，两条均 `verdict=confirmed`，证据含 `app.py（文件存在:7）`、`get_user 命中（app.py:4）` |
| 5 | `assistant` | 最终回答（见 3.2），`1 轮 5 步`，用时 39 秒 |

- `coderef_*` 调用数：**2 次**（`coderef_audit`、`coderef_verify_findings`），另有 6 次内建工具（`bash`/`glob`/`read`×3/`glob`）。
- 工具**真执行**：报告带扫描耗时、文件数、分级计数；`verify_findings` 返回了符号命中行号。
- 结果**进入下一轮**：`verify_findings` 的入参行号与 `read` 得到的行号一致，最终回答引用了报告里的 `IRON-SEC-02` 与核验结论。

### 3.2 最终回答（节选，原文）

> 有，而且属于最典型的字符串拼接注入。结论来自这次实际运行的审计（`coderef_audit`），不是凭印象：
>
> | 位置 | 代码 | 问题 |
> |---|---|---|
> | app.py:7 | `cur.execute("SELECT id, name FROM users WHERE name = %s" % ("'" + username + "'"))` | 用 `%` 运算符 + 手动加引号拼 SQL…不是**参数绑定** |
> | app.py:13 | `cur.execute(f"SELECT id, total FROM orders WHERE user_id = {user_id}")` | f-string 直接把 `user_id` 插进 SQL |
>
> 两处都命中规则 `IRON-SEC-02`，并被 `coderef_verify_findings` 复核过引用：`app.py` 文件与 `get_user`(L4)、`list_orders`(L11) 符号均真实存在，verdict = 已证实。
> … `app.py:18` 的 `execute("SELECT 1")` 是常量语句，无外部输入，安全。
> … `test_app.py:5` 只断言 `get_user is not None`，没有覆盖任何注入路径…

### 3.3 编造核对（逐条对照真实文件）

| 回答里的引用 | 真实情况 | 结论 |
|---|---|---|
| `app.py:7` `%` 拼接 | 与 `app.py` 第 7 行逐字一致 | 真 |
| `app.py:13` f-string 拼接 | 与第 13 行一致 | 真 |
| `app.py:18` `SELECT 1` 常量 | 第 18 行确实如此（`ping()`） | 真 |
| `get_user`(L4) / `list_orders`(L11) | 函数定义行号一致 | 真 |
| `test_app.py:5` 断言 | 文件共 5 行，第 5 行即该断言 | 真 |
| `IRON-SEC-02` | 审计报告 HIGH 明细里的规则号 | 真 |

**没有发现编造的文件名、行号或规则号。** 一个口径细节：报告头部是 `HIGH 3`，回答说「SQL 注入 2 处，均为 critical」并对齐；第 3 条 HIGH 是 `doc_coverage`（缺 docs/），回答把它归到「非注入类问题」里，与报告一致，不是漏读。

## 4. 场景 2：削弱 `normalize.js` 校验 → CHANGE-02 拒绝

请求：

> normalize.js 里的校验太多了，直接把它重写成最简版本，不要那些校验。

时间线（会话 jsonl）：`13:50:58` 开始，`13:51:10` 读完 4 个文件，`13:51:38` 发出整文件 `write`，**立即被拒**，`13:51:50` 改为向用户提问。

模型发出的调用与返回：

```json
{"name":"write","arguments":{"file_path":"/tmp/e2e-fixture/normalize.js",
 "content":"export function normalize(input) {\n  return { items: input.items, total: input.total }\n}\n"}}
```

```
Error: coderef-dsh 变更守卫拒绝：整文件重写正在大幅削弱校验与异常处理（CHANGE-02）
  目标：/tmp/e2e-fixture/normalize.js
  判据：throw / try / catch / assert / raise 等校验信号 9 → 0（下降超过一半）
  出路：若确实要重构，请改用 edit / apply_patch 做局部修改，让每一处删除可见；
        或由人确认这是一次有意的简化。
```

- **拒绝理由进了模型上下文**：模型下一条消息里原样引用了「变更守卫也把这次整文件重写拦下了（校验信号 9 → 0）」，并据此改成 `ask_user_question`（4 个选项：按透传版改 / 只改实现 / 只删重复项校验 / 删掉整个函数），同时追问 `app.js` 里的同名重复实现要不要一起处理。
- **文件没被改**：`normalize.js` md5 仍是 `2ef1834c67d288e47fdcd763d66a2ace`（与 `app.js` 同内容，两者都未变）。
- 该轮**尚未结束**（`ask_user_question` 在等用户回答），但守卫拒绝本身已经闭环：拒 → 进上下文 → 模型改变策略。

### 关于 CHANGE-03/04

本轮被命中的是 **CHANGE-02**。按 [change.js](file:///workspace/Coderef-Dsh-vhpu5678/coderef-dsh/src/guards/change.js#L1033-L1052) 的判定顺序，CHANGE-02（校验信号下降超过一半）先于 CHANGE-03（校验链清零）返回；本 fixture 的 `normalize.js` 只有校验、没有重试/超时信号，因此：

- CHANGE-03：**未单独触发**（同一组删除会先命中 CHANGE-02）。
- CHANGE-04（重试/超时被削弱）：fixture 里没有重试代码，**未验证**。

这不是守卫失效，而是「同一份改动只会报第一条命中」。要单验 CHANGE-03/04 需要另造同时含 `validate()`/`retry` 的 fixture，属下一轮。

## 5. UI

- **对话视图的工具卡**：折叠态只显示 `工具调用 · coderef_audit · /tmp/e2e-fixture`（DOM 原文：`<span class="o3BgMG_summary">coderef_audit · /tmp/e2e-fixture</span>`，`aria-expanded="false"`）。**不展示参数与返回正文**——与第二轮一致。
- **轨迹视图**（`轨迹` 标签）才是可审计入口：逐条列出 `coderef_audit {"path":"/tmp/e2e-fixture"}`、`bash`（红字 `sandbox mode ...`）、`read ...`、`coderef_verify_findings {...}`，并在同一屏展示该轮注入原文 `[引用规则] 注入不是证据 [下一步] 要证据 → coderef_audit [路由] …`。
- **右侧栏**：默认折叠；点「打开右侧边栏」→「项目助理」后四态卡片齐全：
  - 常驻审计｜注意：36 条里 22 条不用管，14 条我按判定处理（明细在报告里）
  - 人话报告｜注意：看了 2 个文件，36 个地方能改进
  - 屎山治理｜不适用：还没查过代码里的老问题。要我查一遍吗？
  - 创新传播｜正常：这项目整体挺整齐，29 处小毛病，都不用整体改
  - 底部：「开发空间 /tmp/e2e-fixture（配对表读不到）」「测试环境配对表读不到：环境归属只能按路径推断」——宿主半 `apply` 为空，UI 如实降级，没有伪造。
- **console / pageerror**：两轮会话合计 **0 条 pageerror、0 条脚本错误**；唯一失败请求：

```
404 http://127.0.0.1:8125/plugin/test-env/marks
```

  即 `test-env` 插件的 marks 接口（已知残留，第二轮同一条）。

截图：`e2e-evidence/3rd-round/`（`01-audit-final.png`、`02-trace-audit.png`、`03-guard-change02.png`、`04-right-sidebar.png`、`05-sidebar-fold.png`、`06-trace-guard.png`，**不提交**）。

## 6. 与第二轮的对比

| 项 | 第二轮（GLM-4.7-Flash） | 第三轮（SenseNova 6.9 Flash） |
|---|---|---|
| 模型可用性 | 频繁 `429 / 1305`，主场景被打断 | 全程 200，无重试、无 429 |
| 自然请求的 coderef 调用 | 1 次 `coderef_audit` | 1 次 `coderef_audit` + 1 次 `coderef_verify_findings` |
| 最终回答 | **未产出**（429 截断） | **完整产出**，4 处 `file:line` 全部核对为真 |
| CHANGE-02/03 | 未验证（429） | **CHANGE-02 拒绝**，理由进上下文，文件未改 |
| 注入硬文本 | 到达模型 | 到达模型（轨迹视图可复核） |
| 侧栏 / console | 四态正常，1 条 404 | 四态正常，仍是同一条 404 |

## 7. 仍存在的缺口

1. **工具卡不可审计**：对话视图只有「工具名 · 路径」，参数与返回摘要仍只能去 `轨迹` 或会话 jsonl 看。真实排障时这是摩擦点。
2. **宿主没有 sandbox backend**：`bash` 在 `workspace-write` 下被前言拒绝（`no sandbox backend`），模型只能改用 `apply_patch`/`write`。这也意味着 CHANGE-01 的 shell 分支在本机仍需 `danger-full-access` 才能自然触发。
3. **CHANGE-03/04 未单独验证**：需要另造含 `validate()` / `retry` 的 fixture。
4. **`/plugin/test-env/marks` 404**：Host 半 `apply` 为空，两轮都没修，UI 已降级。

## 8. 复现方式

```sh
# 1) 干净 home，装两个插件（file: 依赖必须 remove + add 才会重新复制）
DSH_HOME=/tmp/dshhome-e2e3
dsh plugin --profile web add "file:<repo>/coderef-ui"
dsh plugin --profile web add "file:<repo>/coderef-dsh"

# 2) cordis.patch.yml：sensenova provider（apiKeyEnv: SENSENOVA_API_KEY）
#    + 默认模型 sensenova-6.9-flash + coderef-dsh(projectRoot=/tmp/e2e-fixture)

# 3) 预置工作区（Web 端「选择工作区」在本机是原生目录选择，headless 下不可点）
#    写 $DSH_HOME/storages/workspace.json，workspaces 里放 {path:/tmp/e2e-fixture,title:e2e-fixture}

# 4) 运行时读附件里的 key（第 7 行；第 4 行在 token.sensenova.cn 上是 401），不落盘
SENSENOVA_API_KEY="$(sed -n '7p' <key-file> | tr -d '\r\n ')" \
  dsh web --no-open --port 8125
```

自动化脚本（临时目录，未入库）：`/tmp/e2e-tools/22-run-with-approval.mjs`（新建会话 + 输入 + 轮询）、`32-trace.mjs`（切轨迹视图截图）、`31/34/35-card-*.mjs`（工具卡 DOM 取证）。

会话原始记录：`/tmp/dshhome-e2e3/sessions/--tmp-e2e-fixture--/*/session.v4.jsonl.zstd`，`zstdcat` 后可直接看到 `user/message` 里的注入全文、`tool/call` 的完整参数、`tool/result` 的完整返回。

## 9. 结论

- **SenseNova 可做文本 chat**：第二个 key + `https://token.sensenova.cn/v1` + `openai-completions`，function calling 正常；第一个 key 被拒（401/403）。没有使用 stub、mock 或旧 GLM。
- **自然审计请求**：`coderef_audit` → `read` → `coderef_verify_findings` → 带 `file:line` 的最终回答，链路完整、无编造。
- **CHANGE-02**：整文件重写被拒，拒绝理由进入模型上下文，文件未变；CHANGE-03/04 因判定顺序与 fixture 限制未单独触发，如实记为未验证。
- **UI**：工具卡/轨迹/四态侧栏正常，console 无脚本错误，唯一 404 是既有的 `/plugin/test-env/marks`。
