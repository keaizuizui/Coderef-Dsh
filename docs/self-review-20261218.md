# CodeRef 6.5.0 自审反馈：部署、判定与精确率问题（2026-12-18 实测）

**对象**：`https://github.com/keaizuizui/Coderef-Dsh`（README 声明 Version 6.5.0）
**环境**：Linux 容器 / Python 3.13.5 / 系统 Node 22.23.4 / 无任何 LLM API Key
**实测时间**：2026-12-18

> **脱敏说明**：本文由使用方按实测记录整理后公开。四个被审仓库名以「仓库A–D」代替（A 海报生产 / B 知识库问答 / C 买手工作台 / D 内容发布），绝对路径替换为 `<repo>`；启动 token、密钥、账号、Cookie、登录态均未写入本文。相对模块路径保留原样，作为检测器行为的可复现证据。

---

## A. 部署结果（成功部分）

| 项 | 值 |
|---|---|
| 判定层 | `coderef-ai` 6.5.0（`/tmp/Coderef-Dsh/coderef-ai`，venv `/tmp/cr-venv`） |
| 宿主 | `dsh` 0.3.0-rc.1（npm，666 个包） |
| 插件 | `coderef-dsh` 6.5.0 + `@local/dsh-coderef-ui` 6.5.0（profile `coderef`） |
| 服务 | `dsh --profile coderef --no-open --port 3089` |
| **实际可访问地址** | `http://127.0.0.1:3089/?token=<一次性 token>`（token 每次启动轮换，以启动日志为准） |
| 验证证据 | 首页 200（`<title>DeepSeek Harness`）；带 token 303 → 换 cookie 后 200；插件路由 `GET /plugin/coderef/canvases` → `200 {"ok":true,"project":"仓库C","source":"config"}`；桌面浏览器截图确认页面渲染 |

> 地址只能在本机回环访问：`--host` 只接受**具体网卡 IP**，不接受 `0.0.0.0`；改绑网卡 IP 后，本沙箱对外发起的 `curl` 会被网络策略拦成 `403 Egress traffic denied by policy`（非应用问题）。因此用 `127.0.0.1` + 云桌面浏览器打开。

**部署步骤（可复现）**

```bash
# 1) Node 24（系统 22.23.4 不满足 dsh engines）
curl -sL https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz | tar -xJ -C /tmp/node24 --strip-components=1

# 2) 判定层
cd coderef-ai && python3 -m venv /tmp/cr-venv && /tmp/cr-venv/bin/pip install -r requirements.txt

# 3) 宿主
mkdir -p /tmp/cr-runtime/dsh && cd /tmp/cr-runtime/dsh && npm init -y && npm i @deepseek-ai/dsh@0.3.0-rc.1

# 4) 插件（必须补 dsh-web-app 这一层，否则 dsh web 静默不监听）
dsh plugin --profile coderef add file:.../coderef-dsh file:.../coderef-ui file:.../node_modules/@deepseek-ai/dsh-web-app

# 5) 关键：coderef-dsh 没有 dsh.bundle，必须手写 profile 的 cordis.patch.yml
#    ~/.dsh/profiles/coderef/cordis.patch.yml
- insert:
    - id: coderef-dsh
      name: 'coderef-dsh'
      config:
        projectRoot: <repo>
        intentDir: <repo>/intent

# 6) 启动
CODEREF_HOME=.../coderef-ai CODEREF_PYTHON=/tmp/cr-venv/bin/python \
  dsh --profile coderef --no-open --port 3089
```

---

## B. 安装 / 运行中出现的报错与坑

| # | 阶段 | 现象（原文） | 性质与处置 |
|---|---|---|---|
| B1 | 前置 | 系统 `node v22.23.4` 不满足 dsh 0.3.0-rc.1 的 `^24.22.3 \|\| >=26.13.1` | 属文档已声明要求；但 `dsh plugin add` **不校验 engines**，装上了不等于被支持，必须自己先升 Node |
| B2 | 安装 | `npm warn install-scripts 4 packages have install scripts not yet covered by allowScripts: @deepseek-ai/dsh-subprocess-local (postinstall), koffi, node-pty, protobufjs` | 安装脚本被跳过。本次 `dsh web` 与插件仍能启动，但 **PTY / 子进程 helper / koffi 相关能力未经验证**，属潜在运行期地雷 |
| B3 | 装插件 | `dsh: warning: coderef-dsh declares no dsh.bundle — installed as a plain dependency, not a profile layer` | 仅警告不报错；不手写 `cordis.patch.yml` 的 `insert`，插件就是**装了但不加载**（表现为"看不见任何 CodeRef 能力"，无报错） |
| B4 | 启动 | `error: --host 0.0.0.0 is an unspecified (wildcard) address, which is not supported` | 设计如此（理由是"绑定全网卡等于把 RCE 暴露到网络"）；只能绑具体 IP 或默认回环 |
| B5 | 访问 | 绑网卡 IP 后本机 `curl` 得到 `403 Egress traffic denied by policy` | 沙箱网络策略，不是应用缺陷；换 `127.0.0.1` 正常 |
| B6 | 访问 | 用上一次启动的 token 访问：`401 dsh web authentication required; reopen the URL printed by dsh web.` | token 每次启动轮换，旧链接静默失效（无"token 已过期"提示） |
| B7 | 审查 | 首次对 仓库C 跑 `coderef_audit`：**4 ms 返回、0 条发现**，`status=blocked` | 内核前置闸门 G-E（项目 `AGENTS.md` 已安装 CODEREF 记忆契约，但本会话未 `recover`）。先调 `coderef_operation_memory(action=recover)` 后正常（748 条，419 s）。**可拦截但提示链路坏掉，见 C2** |
| B8 | 配置 | 不设 `CODEREF_AUTO_SETUP=0` 时内核会往被审项目写 `AGENTS.md`；设了也仍会写 `.coderef/` 与 `cache/` | 对被审仓库是**写操作**：本次在 仓库A / 仓库B / 仓库D 三个仓库根生成了 `.coderef/` 与 `cache/`（已清理，仓库恢复干净） |

---

## C. 漏报 / 误报 / 判定错误（按影响排序）

### C1. `coderef_scan` 对大结果不解包 spill → 16 次「假失败」（**严重，会直接让 AI 误判扫描没跑成**）

- 现象：11 维度里 `gov / agent / td / simp`（仓库D 为 `gov / agent / td / integ`）在 4 个仓库全部返回
  `扫描未完成（status=null），没有可交付的扫描结论`。
- 实情：内核把这些维度的大结果 spill 成 `{note,file_path,chars}` 信封，**扫描其实是成功的**；驱动脚本解包后同一批维度分别有 37/33/42/133（仓库A）、32/71/46/574（仓库B）、47/38/26/596（仓库C 的 gov/agent/td/simp）条结论。
- 代码级原因：`src/tools/declarations/scan.js` 的 `assertScan()` 直接对信封断言，没有 `unwrapSpill`；而 `src/tools/declarations/audit.js` 的 `shape()` 有 `unwrapAuditSpill()`。同一个仓库里两条声明对 spill 的处理不一致。

### C2. `blocked` 结果被渲染成「结果较大已落盘」——与事实相反（**严重，误导性最强**）

- 触发：B7 那次 `status=blocked`（内核没有产出任何报告）。
- 插件输出原文：
  ```
  结果较大（? 字符），内核已落盘：
  （内核未返回路径）
  请用 read 工具读取该文件；不要凭记忆复述审计结论。
  ```
- 事实：没有报告、没有落盘、字符数未知。断言层的理由也被替换成通用句
  `内核返回既无 report 也无 file_path，也不是明确的 error，无法判断审计是否真的执行过`，内核给出的真实原因（未先恢复操作记忆）**全部丢失**。
- 代码位置：`audit.js:184 shape()` → `shapeReportBody()` 的兜底分支；`assertAuditResult()` 不识别 `status:'blocked'`。

### C3. spill 与「明细定位」的口径不一致（中）

同一个原始返回，`shape()` 会先解包再 `locateFindings()`（能定位到 `audit_findings_*.json`）；而调用方若直接把自己的 raw 传给 `locateFindings()`，会得到
`source: none … 回退候选 audit_findings_*.json 无法核验归属（内核没有返回本次扫描时间 evidence.scan_ts），不拿它当本次产物`。
即：**同一次审计，路径能不能找到取决于调用方是否先解包**。对宿主内渲染影响有限，对程序化调用（含 MCP/自动化）是硬伤。

### C4. `from __future__ import annotations` 被系统性误判 447 次（**噪声最大来源**）

- 仓库A 78 条、仓库B 67 条、仓库C 302 条，规则 `[DEAD-IMPORT] 未使用的导入: __future__.annotations`，建议「删除此导入」。
- 复核：`brand/category_tree.py:5`、`brand/asset_manager.py:6` 等均为正常的编译指令；按建议删除会改变注解求值语义，属**危险建议**。

### C5. 「import 名 → 发行包名」映射缺失（高）

- `cv2`（opencv-python）、`fitz`（PyMuPDF）、`PIL`（Pillow）被判「模块找不到、依赖里也没有」——三者都在 仓库A `requirements.txt` 里。
- 反例价值：同一批里 `pythoncom`（pywin32）**确实**未声明（真实缺陷），但被埋在 30 条聚合的假阳性里，等于把真问题淹掉。

### C6. 只读仓库根 `requirements.txt`，不读嵌套依赖清单（高）

- 仓库D 的 `dotenv / uvicorn / openpyxl` 被判「依赖里找不到」，实际都在 `仓库D/requirements.txt:5/7/21`。
- 该仓库依赖文件在子目录，工具只按仓库根解析。

### C7. 规则按「库名」而非「行为」匹配（高）

- `AGENT-RESILIENCE-01 缺少重试退避` 在 仓库D 判失败，但 `services/llm.py:104-130` 有手写 5 次递增等待重试、`services/publish.py:22-40` 有 3 次阶段重试。
- `AGENT-RESILIENCE-03 缺少模型回退` 则是真问题（单模型），但两条规则同源同法，一真一假。

### C8. 语言/语义识别错误（中→高，因严重度给错）

- `augmented/slice/slice_manager.go:30` 的 Go 接口方法 `Exec(...)` 被判 `[IRON-SEC-06] 危险函数调用(exec)`（critical）。
- `chonggou/测试/前端行为/cdp_client.py:388` 的 `def eval(self, js)` 被判 `eval 执行`（critical）＋ `危险命令执行`（blocker）。
- `agent_center.py:155` 的 `json.loads` 被判「不安全反序列化」。

### C9. 重复计数（中）

同一 `文件:行` 被多个检测器各报一次：仓库A 48 条、仓库B 120 条、仓库C 78 条、仓库D 54 条重复（仓库D 145 条里只有 91 个不同位置）。典型：`webui_routes.py:145` 同时命中「过长函数 / 圈复杂度 / 超过 100 行阈值」三条 critical。

### C10. 噪声占比过高（高，直接决定这份报告能不能直接交付）

| 仓库 | 总量 | DEAD-IMPORT / DEAD-COMMENT | 占比 |
|---|---|---|---|
| 仓库A | 276 | 116 | 42% |
| 仓库B | 764 | 513 | 67% |
| 仓库C | 748 | 566 | 76% |
| 仓库D | 145 | 4 | 3% |

若不剔除，任何"按条数排名"的结论都会指向无关紧要的死导入。

### C11. 静态调用图把「函数内延迟导入」也算边，报出非导入期循环（中）

仓库C 的 `v3/app/media.py` ↔ `media_uploads.py` 被判循环依赖；实际 `media.py` 侧全部是函数内 `from .media_uploads import ...`，导入期不构成循环（真实问题只是"双向耦合"）。

### C12. 扫描归档/历史目录，放大计数（中）

仓库C 的 `docs/验收证据/**`（历史代码快照）被当生产代码扫描：216 条分层违例、394 条 XSS 大部分来自该目录；`v3/app` 真实违例远少于此。工具没有默认排除「证据/归档/第三方快照」的机制。

### C13. 真实 CVE 漏报（中，但有实际影响）

- 仓库D `python-multipart 0.0.9` 被判「扫描 11 个依赖，未发现已知漏洞」；而该版本同样受 **CVE-2026-53539** 影响（分号分隔 body 的二次复杂度 DoS，0.0.30 修复，已独立核实）。
- 同一 CVE 在 仓库B（0.0.18）能命中，说明是**版本比较/匹配**问题（`0.0.9` 与 `0.0.30` 的字符串/数值比较），不是漏洞库缺失。

### C14. 数据字段不统一（低，影响自动化）

大量 findings 没有 `rule` 字段，规则 ID 只存在于 `title` 前缀（`[AGENT-SEC-06] …`），下游按规则分组必须解析字符串。

---

## D. 能力限制（本次未能验证或不可用的部分）

| # | 受限项 | 状态 | 原因 |
|---|---|---|---|
| D1 | 侧栏「项目助理」四态卡片、常驻注入、梦、治理链 L2/L3 | **NOT-RUN** | 没有任何模型 provider / LLM Key；`dsh web` 页面能开，但会话发不出去。`coderef_review`（LLM 合成）、`dream_auto_draft` 同理 |
| D2 | `coderef_review` / wiki / 人话报告合成 | **BLOCKED-AUTH** | 需 `CODEREF_API_KEY`；README 明确合成任务必填，缺失时诚实 SKIP |
| D3 | `coderef_arch_audit` 首次调用 | 设计正确、体验不佳 | 仓库C 首次调用返回「图谱零条边（calls_edges=0）…不能把它当成架构结论」并拒绝出结论——这是**正确的 fail-closed**；但提示没有告诉用户"先跑一次全量 audit 建图"，排查成本高（本次是靠重跑一轮 audit+扫描后才拿到 22,891 条边） |
| D4 | 性能 | 接近超时上限 | 仓库C 全量 419 s（引擎 6,674 行 / 665 文件），插件默认 `coderef_audit` 上限 600 s；`agent` 维度单次要 65 s。期间无任何进度输出 |
| D5 | 对仓库的写副作用 | 已发生 | 每次审计都会在被审项目根写 `.coderef/`（含报告、findings、governance.db、session_state.json）和 `cache/`；`CODEREF_AUTO_SETUP=0` 只关掉 `AGENTS.md` 注入，关不掉这些 |
| D6 | 精确率 | 低 | 见 C4–C12：本次 4 个仓库共 1,933 条 findings，人工抽检的高危项里**过半**在复核后不成立（PRAGMA SQL、`def eval`、Go `Exec`、已存在的校验、已存在的重试） |

---

## E. 给工具方的修复清单（按影响排序，均可直接落到代码）

1. `declarations/scan.js::assertScan` 增加 `unwrapSpill`（与 `audit.js` 对齐），否则单维度审计在真实大仓库上**必然**假失败。
2. `audit.js::assertAuditResult` 识别 `status:'blocked'`，并把内核 `blocked_by[].human` 原样传给调用方；`shape()` 不得把 blocked 渲染成「结果较大已落盘」。
3. `locateFindings` 接收此前先解包 spill（或在函数内解包），消除「同一返回两种归属结果」。
4. DEAD-IMPORT 规则排除 `__future__`、`typing.TYPE_CHECKING` 内的导入；`from __future__ import …` 不应给出「删除此导入」。
5. 增加 import 名 → 发行包名映射表（cv2→opencv-python、fitz→PyMuPDF、PIL→Pillow、pythoncom→pywin32……），并支持子目录 `requirements*.txt` / `pyproject.toml`。
6. 重试/回退类规则改为「行为检测」（重试循环、attempt 计数、backoff 常量），而不是 grep `tenacity/@retry`。
7. 危险函数规则按语言分派：`.go` 的 `Exec`、`.ts/.js` 的方法名 `eval` 不应命中断言为 Python `eval/exec`；`json.loads` 不属反序列化风险。
8. 同一 `file:line` 的多规则命中合并成一条（保留 rule 列表），避免 3 倍计数。
9. 增加默认忽略目录：`docs/验收证据/**`、`docs/legacy/**`、`third_party/**`、`node_modules/**`；或提供 `--exclude` 并在报告里声明扫描边界。
10. SCA 版本比较改成语义化版本（`0.0.9` vs `0.0.30`），并把「未发现漏洞」与「未覆盖该依赖」分开表述。
11. findings 统一带上 `rule` 字段；`elapsed` 之外补「阶段进度」，长审计不要静默 7 分钟。
12. 审计写盘改成「默认写系统缓存目录，显式 `--out` 才写项目内」，或在报告里明确列出本次写入了哪些文件。

---

## F. 本地复现材料（未随本文提交，仅使用方留存）

| 文件 | 内容 |
|---|---|
| `evidence/<仓库>.json` | 每个仓库的完整驱动结果：audit summary / 每条 finding / 11 维度 scan（含 raw 与解包后两套判定）/ arch_audit / 插件 assert-render 文本 |
| `evidence/reports/<仓库>/audit_findings_*.json` | 内核落盘的原始 findings（逐条 severity、rule、file:line、detail、suggestion） |
| `evidence/reports/<仓库>/coderef_audit_*.md` | 内核生成的人读报告 |
| `evidence/仓库D.json` | 第一版驱动的原始输出（scan 判定未解包，可对照 C1） |
