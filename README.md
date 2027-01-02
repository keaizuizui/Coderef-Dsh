<div align="center">

<img src="assets/banner.svg" alt="CodeRef 6.7.12 — 给编程 AI 一双确定性的眼睛，给非编程人员一张看得懂的工程体检单" width="100%">

# CodeRef

**给编程 AI 一双确定性的眼睛，给非编程人员一张看得懂的工程体检单。**

DeepSeek Harness（dsh）的常驻代码治理插件：回合结束它自己跑，结论在下一轮注入里等着。

6.7.0 起收口为一份对外契约：**确定性上下文供给层**——结论与证据成对（可定位 + 指纹 + 新鲜度）、成果带血统、证据不足会明说、判定可回放（见 [docs/context-supply.md](docs/context-supply.md)）。

<a href="CHANGELOG.md"><img alt="version" src="https://img.shields.io/badge/version-6.7.12-1d4ed8"></a>
<a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-LicenseRef--CodeRef--DSH-64748b"></a>
<img alt="dsh engines" src="https://img.shields.io/badge/dsh_engines-0.2.3_~_0.4.0--rc.2-7c3aed">
<img alt="node" src="https://img.shields.io/badge/Node-24-339933">
<img alt="python" src="https://img.shields.io/badge/Python-3.10%2B-3776ab">
<img alt="kernel tests" src="https://img.shields.io/badge/kernel_tests-1097_passed-16a34a">

**简体中文** · [亮点](#亮点) · [功能详解](#功能详解) · [快速上手](#快速上手) · [配置](#配置) · [可靠性](#可靠性) · [常见问题](#常见问题) · [更新记录](CHANGELOG.md) · [宿主侧技术文档](coderef-dsh/README.md)

</div>

---

## 亮点

| | 能力 | 一句话 | 你能看到什么 |
|---|---|---|---|
| 🛰 | **常驻四态注入** | 不用问，下一轮 AI 已经知道项目现状 | 与代码/审计/治理相关的回合自动把「常驻 / 拦截 / 提问 / 观测」四段写进上下文（纯讨论/闲聊不打扰），而不等你开口问 |
| 🧾 | **上下文供给层**（6.7.0） | 给 AI 的是可核验的事实，不是总结 | 结论带证据指纹与新鲜度（6.6.36）；成果带血统（6.6.39）；证据不足会明说（6.6.37）；判定可回放（6.6.41） |
| 📋 | **人话报告** | 不是一堆规则编号，是一张看得懂的体检单 | 侧栏「项目审计官」四态卡片 + 架构 / 技术 / 流程 / 创新四类人话报告 |
| 🛡 | **意图守卫** | 人定的规矩变成会拦人的闸，不只写在文档里 | 删测试、改坏校验链、写禁止路径、加禁止依赖，在落盘前被拒，并告诉你出路 |
| 🔁 | **治理闭环** | 存量乱工程按阶段规整，不靠一口气重构 | L1 探查 / L2 治理（map → target → refactor → verify → health）/ L3 资产沉淀，门强制转场 |
| 🧭 | **业务画布** | 用业务语言看懂系统怎么跑 | 板 = 角色、卡 = 业务动作、箭头 = 交接；数据取自真实图谱，候选全部标「待确认」 |
| 📚 | **文档 · 记忆 · 梦** | 项目换人接手也不断片 | Wiki / 文档任务、操作记忆恢复、梦（默认关，开了才花钱） |

一句话说清它和「让大模型读代码」的区别：**审计、图谱、架构诊断、流程验证、变更守护、论断核验全部是纯静态分析**，同一个项目每次跑出同样结论；模型只负责把确定性结论翻成人话，不负责判断代码好不好。

---

## 界面长什么样

仓库里保留的是**真实界面截图**（由 `coderef-ui` 当前组件渲染，图中为示例数据）：

![右侧常驻栏「项目审计官」总览：四态卡 + 体检单指标 + 来源卡](assets/screenshot-1.png)

- **顶部页签**：「总览 / 报告 / 成果 / 观察 / 画布」——总览看四态与指标，报告看四态明细与流程进度，成果看 8 类真实产物清单（已生成 / 部分可用 / 草稿 / 未生成，带口径、覆盖与边界说明），观察看对话观察与环境事实，画布看已生成画布列表。
- **成果血统**（6.6.39）：成果卡片上列出生成方、产物文件的短指纹（sha256 前 8 位）与是否过期——能判才判（例如报告页比最新审计旧 → 「可能已过期」），判不了就写「未知」，不猜「未过期」。
- **四态卡片**：常驻审计 / 人话报告 / 屎山治理 / 创新传播；每张卡片带状态词，点击展开来源与明细。创新传播来自真实 `inn` 检测器（0 缺口显示「扫描了 N 个文件，没发现传播缺口（0 处）」）。
- **体检单与来源**：规范遵守率 / 跑偏率 / 返工率 / 验一次通过率做成指标 tile（不可算会明确标注）；「这些数字从哪来」列出四态注入、注入时间、统计范围与最近更新。
- **提问栏**：输入框下方是 **「项目审计官」** 入口按钮，点一下打开 / 收起右侧面板。

![CodeRef 配置页](assets/screenshot-2.png)

- **`CodeRef 配置` 页**：确认策略、自动审计、右侧四态显示开关，保存后写入当前项目的 `.coderef/settings.json`。

---

## 它是什么

本仓是 **CodeRef 6.X 的全部自制部分**，dsh 的树外插件（不修改宿主 `packages/`），三层结构缺一层就跑不起来：

![CodeRef 6.X 三层架构示意图](assets/architecture.svg)

| 层 | 形态 | 负责什么 |
|---|---|---|
| `coderef-ui` | Client 侧插件 | 侧栏「项目审计官」（五页签：总览 / 报告 / 成果 / 观察 / 画布；四态卡片、产物清单、流程画布、环境标记）、左侧「CodeRef 配置」页、底部状态栏入口 |
| `coderef-dsh` | Host 侧插件（Node 24） | 工具面、守卫、每轮注入、三条主线（探查 / 治理 / 资产）、意图编译、人话报告、梦与操作记忆 |
| `coderef-ai` | 判定层（Python 3.10+，内嵌 stdio） | 11 个检测器的审计、知识图谱、架构诊断、流程验证、论断核验——纯静态、可复现 |

**三条不能让步的原则**

- **确定性优先**：核心能力不靠大模型判断；LLM 只在 Wiki / 报告 / review 等合成类任务出现，不配也能跑审计与图谱。
- **旁路观察**：审计、图谱、诊断只输出不执行；唯一例外是被测项目没有 git 时，变更守卫会 `git init` 一个本地仓库（只写该项目本地配置）。
- **密钥不进仓库**：判定层 LLM key 走环境变量（`CODEREF_API_KEY` 等），配置文件已 gitignore。

> 5.X 已验证的审计口径、图谱模型与治理语义作为 6.X 的设计输入原样保留；MCP 接口层不再作为交付形态（原因见[为什么从 MCP 换到常驻插件](#为什么从-mcp-换到常驻插件)）。

---

## 功能详解

### 1. 常驻四态注入：不用问，下一轮它已经在上下文里

5.X 的结论是「等 AI 来取」的文档；6.X 反过来：**结论主动写进下一轮上下文**。默认 `injectMode: 'auto'`：每轮 `agent/pre-step` 先判断本轮用户消息是否与项目/代码/审计/治理/白名单等相关，相关回合生成注入四段；纯讨论/闲聊回合不注入（守卫仍在工具调用时独立生效；`always` 恢复每轮注入，`off` 关闭）；宿主（如 dsh-skill-center）把工作方向切到 `writing` 等非编程方向时，CodeRef 整体停用（不注册工具、不注入、不拦写文件），切回 `coding` / `all` 自动恢复；另有**证据门槛**（6.6.37）：审计没跑过或数据过期时，相关回合会多一行 `[证据不足] 原因 → 下一步：coderef_audit`，不拿旧数据冒充现状：

```
┌─ 常驻态 ─────────────────────────────────────────
│ 本轮项目状态：图谱 N 节点 / M 边；上次审计 X 分钟前
│ 当前治理档位：L2 阶段 ③ refactor（人已立项）
├─ 拦截态 ─────────────────────────────────────────
│ 本会话已拒绝 2 次：CHANGE-01（删测试）×1、L0-0001×1
├─ 提问态 ─────────────────────────────────────────
│ 待你裁定的分歧：模块 A 归属（人 vs 审计者结论不一致）
├─ 观测态 ─────────────────────────────────────────
│ 本 turn 改动：3 文件 / +84 −12 行；落在 src/report/
└──────────────────────────────────────────────────
```

> **命名区分**：上面是**注入文本的四个分段**（常驻 / 拦截 / 提问 / 观测），本文称「注入四段」；侧栏那组是 `src/context/four-states.js` 的**四态**（常驻审计 / 人话报告 / 屎山治理 / 创新传播），本文称「侧栏四态」。两者来源与用途都不同，不要混读。

注入有优先级与预算：`resident > dream > intent > memory`；`[引用规则] 注入不是证据` 永不裁剪；注入里的结论只到「类别 + 件数」，要具体文件 / 行号 / 判定，回工具取当次结果。技术细节见 [coderef-dsh/README.md](coderef-dsh/README.md) 的「常驻循环」。

### 2. 人话报告：一张看得懂的工程体检单

判定层的审计不是「一把梭」，是 **11 个独立检测器**，可单独跑（`coderef_scan`）或一键全跑（`coderef_audit`）：

| 检测器 | 查什么 |
|---|---|
| 治理审计（gov） | 架构违规、安全漏洞、反模式、质量铁律，CWE/OWASP 映射 |
| Agent 安全审计（agent） | 提示注入、上下文操纵、工具滥用、数据泄露、自主行为 |
| 依赖扫描（sca） | `requirements.txt` / `pyproject.toml` / `package.json` 的 CVE 与依赖锁定（认 pnpm / yarn / bun 锁文件，跳过 workspace 协议） |
| 技术债务（td） | 圈复杂度、认知复杂度、过长函数、魔法数字、注释代码 |
| 完整性检查（integ） | TODO/FIXME 残留、孤立测试文件、文档覆盖率 |
| 盲区检测（blind） | 文档盲区、缺失依赖、动态路径注入、空文件 |
| 创新传播（inn） | 模块间设计模式不一致、「A 有 B 该有却没有」的缺口 |
| 垃圾文件（junk） | 重复文件、应被 gitignore 的文件、孤立文件 |
| 资源遗漏（resgap） | 缺失本地模块、动态导入风险、未使用依赖 |
| 代码精简（simp） | 死代码、可标准库替代、过度工程 |
| 项目成熟度（matu） | 健康度综合评分，按主语言切换 Python / JS-TS 证据口径 |

- **三级自动降噪**：白名单精准抑制已知误报 → 规则过滤常见噪声（哈希、配置 URL）→ 邻行去重 + 爆发式合并。5.X 在真实项目实测：一次审计从 873 条噪声收敛到 79 条（约 91% 降幅），6.X 沿用同一套规则。
- **已知误报单独列**：默认摘要首行是「共 N 条发现（可行动 X + 已知误报 Y）」，明细一条不删；误报登记可由人用脚本登记，也可由 AI 在用户明确授权后经 `coderef_whitelist(action=add)` 登记（`user_authorization` 必须是用户本会话最近消息中的原话片段，宿主核对；同时写授权原文/操作者/会话审计，无授权或编造拒绝）；按期失效，回归门守住预算。
- **人话报告四类**：架构 / 技术 / 流程 / 创新，规则→人话靠确定性映射，不靠模型编；侧栏四态卡片是摘要入口，完整报告在 `.coderef/report/plain/index.html`。每条问题的「定位」附**证据指纹**（sha256 前 8 位）与新鲜度（fresh / stale / missing / unproven）；没有可定位文件的明确写「未定位，只作线索」，不当作已核实的结论（6.6.36）。

### 3. 意图守卫：把「说过的规矩」变成会拒绝的闸

`coderef-dsh/intent/` 下现有人写的规则 5 条（L0 2 条、L1 2 条、L2 1 条）。一条规则长这样（`L0-0001.json`，节选）：

```json
{
  "id": "L0-0001", "tier": "L0", "status": "confirmed",
  "title": "coderef-dsh 不提供 MCP 出口",
  "statement": "本仓库不得出现对外的 MCP transport、JSON-RPC 服务端……进程内 IPC 不在禁止范围内",
  "because": "MCP 提供不了 guard、pre-step 注入、jobs 三类接缝，留出口等于维护两套心智",
  "provenance": { "kind": "human", "quote": "肯定不留mcp出口了，我们就是因为mcp解决不了，才转型了dsh插件" },
  "compiles_to": { "kind": "forbid_paths", "patterns": ["**/mcp/**", "**/*mcp_server*", "**/*mcp_out*"] }
}
```

前三个字段人类可读，`compiles_to` 机器可执行：**一条规则如果编译不成断言，它就只是愿望**。`forbid_paths` 管「东西写到哪」，`forbid_imports` 管「文件能依赖什么」；命中的动作在落盘前被拒，并带规则 id 与命中的模式。

AI 要删一个测试文件时，变更守卫的真实拦截（文案出自代码，不是示意）：

```
coderef-dsh 变更守卫拒绝：删除测试文件（CHANGE-01）
  目标：test/deniable.mjs
  判据：删除测试是 AI 改坏代码后最常见的一步，且几乎不可能是本意。
  出路：如确需删除，请人执行，或先在会话中确认。
```

- **四段结构固定**：拒绝了什么 / 标的 / 凭什么判 / 你要怎么办。含糊的警告会被模型忽略，给出路并卡住的拒绝不会。
- **守卫面**：变更守卫（CHANGE-01~06：删测试、整文件重写砍掉校验链、删导出仍被引用等）、意图守卫（禁止路径 / 禁止依赖）、shell 守卫、人闸（`confirm`）。
- **AI 不能改人的规则**：`intent/*.json` 只允许人改，AI 只能写 `intent/.proposals/` 草案；草案不进守卫，等人确认后移入才生效。模型提出，人决定。

### 4. 治理闭环：L1 / L2 / L3，门强制转场

66 条模型可见工具（60 条内核声明 + 6 条宿主侧）不是散件，在三条互不重叠的主线上，转场由 `src/resident/gates.js` 的门强制：

| 主线 | 谁触发 | 做什么 |
|---|---|---|
| **L1 探查** | 回合结束自动 | 保底扫描、变更守卫拦截、核验论断、误报进白名单收敛 |
| **L2 治理** | 人立项 + 周期驱动 | 辨清真身 / 孪生 / 孤本 → `map → target → refactor → verify → health` 五阶段 → 确定性差距生成任务卡 |
| **L3 资产** | L2 发现可复用设计时 | 沉淀有门槛（≥2 处采用 + 证据防污染）；复刻不自动改源码 |

门强制转场：L2 改码前先回 L1 做变更防护；L2 收尾发现可复用设计转 L3；L1 发现单点修不完的存量结构问题转 L2 立项；L3 复刻落地转 L1 验证。**屎山项目有软入口**：可先走「先架构诊断」只摸底，不动生产码，价值成立再升级正式主链。

- 治理阶段门 `governance: true` **默认关闭**——它会改变协作节奏，用户没要求就不开；开启后模型可见工具由 66 条变 67 条（多一个 `coderef_stage`）。
- 标注写回走「出草案 → 问人 → 写回」：确认绑定草案内容指纹，草案一变旧确认失效；人的签字必须是确认门记录里的 `answeredBy`，**AI 不能代签**。

### 5. 业务画布与流程验证

- **业务画布**：板 = 角色，卡 = 业务动作，箭头 = 交接（不是调用）。数据取自 `target_arch → 业务语义 → flow_verify`，不调模型、不猜业务词；图谱里找不到证据的候选写清原因，全部标「待确认」。
- **流程画布**：分层布局按「角色 × 阶段」泳道恢复；0 条连线时禁用「力导向」，不覆盖可读布局。
- **流程验证**：`flow_verify` 给出「入口 A 应经过 B → C → D」，按真实调用链核验，不靠人眼读图。

### 6. 文档、操作记忆与梦

- **Wiki / 文档任务**：`coderef_docs` 默认 30 分钟预算并以后台任务运行；识别 Python / JS / TS / HTML 等多语言项目；截断的文档判失败、不写成功标记；`WIKI_INDEX` 用相对链接。
- **操作记忆**：`coderef_operation_memory` 的 `recover` 恢复上下文，侧栏识别「[操作记忆] 环境事实」并完整展示。
- **梦**：常驻观察者，默认**全关**（`dreamAutoRun: true` 才开），开了才可能有 LLM 花费；草稿四类 job（review / refactor / asset / noise）另有四条硬预算（6 小时间隔 / 每会话 1 份 / 当日 2 份跨重启也算 / 堆积 50 份暂停且一份都不删）；失败与 SKIP 不消耗预算。

---

## 快速上手

> **本项目不发布 npm 包**。安装走 GitHub 仓库根组合包，或插件市场的固定提交；根 `package.json` 声明了 `dsh.bundle`，一条命令同时挂上 Host（`coderef-dsh`）与侧栏（`coderef-ui`）。判定层 `coderef-ai/` 随包携带，`CODEREF_HOME` 可不设。

### Requirements（运行要求）

- **dsh 宿主**：`engines.dsh = ">=0.2.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.4.0-alpha.2 || >=0.4.0-rc.1 <0.4.0-rc.2 || >=0.4.0-rc.2 <0.4.0-rc.3"`。已实测 `0.3.0-rc.2` / `0.3.0-rc.3` / `0.4.0-alpha.1` / `0.4.0-rc.1` / `0.4.0-rc.2`（安装激活、工具注册、侧栏资源下发、画布路由；未跑真实模型多轮对话）。
- **Node 24**（Host 与 Client 插件运行时）；**Python 3.10+**（判定层运行环境）。
- ⚠️ **升 0.4 前备份**：0.4 会把工作区存储升级为版本 3，升级后旧版 0.3 会拒绝读取该工作区，请先备份 `~/.dsh`。
- 本仓不含宿主，也不修改宿主 `packages/`；dsh 需另备（`dsh web` 需要 profile 里有 `@deepseek-ai/dsh-web-app`）。

### 1. 安装（推荐：仓库根组合包）

```bash
dsh plugin --profile web add "github:keaizuizui/Coderef-Dsh"
```

- 这条命令底层走 `git clone`，本机 git 需能连上 `github.com`。
- 全新 profile 只装插件还不够：缺 `@deepseek-ai/dsh-web-app` 这一层时 `dsh web` **不报错也不监听**（静默挂起）。建议直接跑 `scripts/setup-dev-env.sh`，它会建内核 venv、装插件、补 web-app bundle、起 web 并验证真的监听；60 秒内起不来会给出明确报错。
- **本地源码安装（开发调试）**：`dsh plugin --profile web add "file:/你的路径/coderef-dsh"`（侧栏包同理）。`file:` 是**复制**不是链接，改完源码必须 `remove` 再 `add`，否则跑的是旧副本；Host 插件还需按 [coderef-dsh/README.md](coderef-dsh/README.md)「安装」一节手工 insert。

### 2. 指定判定层（通常不用管）

插件按「配置 → `CODEREF_HOME` → 包内 `vendor/coderef-ai` → 包内 `coderef-ai` → 仓库同级 `coderef-ai`」找内核；仓库根组合包安装时包内 `coderef-ai/` 会被自动找到。需要显式指定时：

```bash
export CODEREF_HOME=/你的路径/coderef-ai        # 判定层源码
export CODEREF_PYTHON=/你的路径/python.exe      # 装了内核依赖的解释器
export CODEREF_AUTO_SETUP=0                     # 可选：关掉内核往被测项目写 AGENTS.md 的行为
```

### 3. 安装技能包（可选，但建议）

插件说明书 `skills/coderef/SKILL.md` 不会自动出现在 dsh 眼里，需装进**被观察项目**：

```bash
cd coderef-dsh
node scripts/install-skills.mjs              # 装/更新到当前项目（向上找最近的 .git）
node scripts/install-skills.mjs --check      # 只体检，零写入（CI 用；退出码即状态）
node scripts/install-skills.mjs --update     # 只覆盖未改动文件；本地改过的跳过
node scripts/install-skills.mjs --force      # 覆盖本地改动，先备份成 *.bak.<sha8>
```

| 状态 | 退出码 | 意思 / 处理 |
|---|---|---|
| `clean` | 0 | 装的就是这一版，什么都不用做 |
| `missing` | 2 | 还没装，再跑一次安装 |
| `outdated` | 3 | 插件往前走了且本地没改过，`--update` |
| `drift` | 4 | 本地改过或来历不明，确认后 `--force`（先备份）或把改动提回仓库 |
| `unmanaged` / `extra` | 5 | 不归工具管的文件 / 上一版遗留旧文件（`--update` 清掉） |

`--target user` 必须同时给 `--dest`（dsh 0.3 文档没有给 `dshHome` 默认值，猜一个等于装到没人读的地方，所以拒绝并返回 64）。装好后不用手管：仅在「落后 / 被改过」时每轮注入一行 `[技能] …`（10 分钟节流）。

### 4. 第一轮：看它自己跑出什么

装完不用调工具。打开一次对话并完成一个回合，回合结束后自动扫描，侧栏就会出现四态卡片；再问一句「现在项目怎么样」，它会用**已经跑完的**结论回答，而不是临时去查。

| 操作 | 结果 |
|---|---|
| 装好插件，完成一个对话回合 | 后台自动增量扫描（默认 `auditAuto: auto`）；侧栏「项目审计官」出现四态卡片；下一轮注入带上项目状态 |
| 问 AI「现在项目怎么样」 | 用已落盘的确定性结论回答；明确的文件 / 行号 / 判定回工具取当次结果 |
| AI 要删除测试文件，或整文件重写砍掉校验链 | 变更守卫在落盘前拒绝，返回「拒绝了什么 / 标的 / 判据 / 出路」四段，并记入 `.coderef/audit_log/dsh-guard.jsonl` |
| AI 要写 `mcp_server.py` 或 `**/mcp/**` 下的文件 | 命中 `L0-0001` 的 `forbid_paths`，落盘前被拒 |
| 改代码并保存 | 15 秒防抖 + 5 分钟限频后增量自动扫描落盘，侧栏与报告页读到新数据（不消耗 LLM 额度） |
| 打开左侧「CodeRef 配置」改策略并保存 | 写入当前项目 `.coderef/settings.json`；四态显示与自动审计立即生效，`confirm` 人闸变更需重启宿主 |
| 点底部状态栏「项目审计官」或侧栏「开始」页入口 | 打开 / 收起右侧「项目审计官」面板（web 端右侧边栏默认收起） |

**安装后速查**

- **去哪找**：侧栏面板标题是中文 **「项目审计官」**（不叫 coderef）；输入框下方状态栏也有「项目审计官」按钮；**设置 → 插件** 里的中文卡片 **「CodeRef 代码治理」**（包名 `coderef-dsh`，蓝底盾牌图标）。
- **怎么改配置**：常用项在左侧 **「CodeRef 配置」** 页；`projectRoot` / `intentDir` 等挂载参数在 profile 的 `cordis.patch.yml` 里按 id 覆盖 `coderef-dsh` 的 `config`（写法见 [coderef-dsh/README.md](coderef-dsh/README.md)「安装」）。
- **怎么更新**：裸 GitHub 地址安装的，用 `remove coderef-dsh` 再 `add "github:keaizuizui/Coderef-Dsh"` 最稳。官方更新接口只在依赖记录固定了完整 40 位 commit（`#<sha>`，市场安装器会固定）且目标版本号更大时接管，并带失败回滚。
- **怎么卸载**：**设置 → 插件** 找到「CodeRef 代码治理」点卸载，或 `dsh plugin --profile web remove coderef-dsh`；卸载会清掉依赖记录、`dsh.profile.bundles` 挂载项与 `node_modules` 下的包目录。

---

## 配置

常用配置集中在左侧 **「CodeRef 配置」** 页，落盘到当前项目的 `.coderef/settings.json`；挂载参数可在 profile 的 `cordis.patch.yml` 里覆盖：

```yaml
- id: coderef-dsh
  config:
    confirm: auto          # auto（默认）/ review（要人点头）/ strict（要人签字，AI 不得自签）
    auditAuto: auto        # auto（默认，代码变了自动扫）/ manual（只手动扫）
    # projectRoot: /你的项目根目录        # 可选，默认取启动目录
    # intentDir: /你的项目根目录/intent    # 可选，默认取 <projectRoot>/intent
```

| 开关 | 取值 | 说明 |
|---|---|---|
| `confirm` | `auto`（默认） | 不用你点头，AI 自己往下走；结论与依据照样记进台账，随时能翻 |
| | `review` | 治理结论要人点头才推进；**但没配 `roles` 时认不出谁是「人」，实际等同 auto**（`[治理]` 注入行会写明） |
| | `strict` | 同上，且不许 AI 代签；没配 `roles` 时 fail-closed 拒绝所有推进并给出配置修法 |
| `auditAuto` | `auto`（默认） | 检测到真实改动就扫增量：真实改动才跑、防抖 15 秒、限频 5 分钟；不消耗 LLM 额度 |
| | `manual` | 只在手动触发 `coderef_audit` 时扫；零后台开销，但数据会停在旧时间 |
| `dreamAutoRun` | 默认关 | 梦的总开关；开了才可能调用 LLM。草稿（`dreamAutoDraft`）默认关，开了受四条预算约束 |
| `injectMode` | `auto`（默认） | 注入模式：`auto` 仅与项目/代码/审计/治理等相关的回合注入；`always` 每轮都注入；`off` 关闭注入 |
| `workDirection` | `coding`（默认/不设） | 静态兜底方向：`coding` / `writing` / `all`。宿主（如 `dsh-skill-center`）提供 `workDirection` 服务时以服务为准；`writing` 下 CodeRef 整体停用（不注册工具、不注入、不拦写文件），切回 `coding` / `all` 自动恢复 |
| `toolPolicy` | `full`（默认） | 工具按需暴露：`full` 全部 66 条不变；`core` 只暴露核心 14 条；`auto` 开了治理闭环或配了角色 → `full`，否则 `core`。非法值回退 `full` 并告警 |

- 也接受 `true`/`false`、`on`/`off`；启动日志会写明实际生效值，例如 `coderef-dsh: confirm=auto（不用你点头，AI 自己往下走（记录照留））`。
- **为什么默认是「不用你看」**：默认要求人确认，实际结果是没人确认——头两次看，后来划过去，最后关掉。默认放行 + 留下记录，比默认攒一堆待确认更可靠。
- **判定层模型接入（可选，只有合成类任务才用）**：`CODEREF_API_KEY` / `CODEREF_BASE_URL` / `CODEREF_MODEL` / `CODEREF_PROVIDER`；无 key 时合成任务诚实 `SKIP`。Ark Coding Plan 需用 `/api/coding/v3` 路径与模型别名 `deepseek-v4.1-flash`，不要用带日期后缀的模型 ID（口径详见 [coderef-dsh/README.md](coderef-dsh/README.md)）。
- 完整配置字段（`kernelCommand`、`changeGuard`、`shellGuard`、`maxDigestBytes`、`injectMode`、`workDirection`、`toolPolicy`、事件出口与外部触发等）见 [coderef-dsh/README.md](coderef-dsh/README.md) 的「配置」「事件出口与外部触发」。

---

## 适合 / 不适合

- **适合**：想让编程 AI 长期改真实项目、又怕它删测试 / 改坏校验 / 越改越乱的人；需要给非编程同学或管理者一张看得懂的工程体检单的团队；要给存量工程做系统性规整；要求结论可复现、可追溯、能被自己复跑验证的人。
- **不适合**：只想要一次性问答或玩具项目；希望 AI 全自动重构、不需要人拍板的场景（本插件只给确定性证据，动手与否由人决定）；需要多人实时在线协作或云端 SaaS（本机运行）；期待大模型代替静态分析给出「智能结论」的人。

---

## 与同类对比

| 能力 | CodeRef 6.X | 纯 LLM 审查 / 读代码 | 传统静态扫描 | MCP 工具集（5.X 形态） |
|---|---|---|---|---|
| 结论可复现 | ✅ 确定性静态分析，同项目同结论 | ⚠️ 依赖模型，可能漂移 | ✅ 确定性 | ✅ 确定性 |
| 改坏代码前就拦下 | ✅ 守卫挂执行链路，落盘前拒绝 | ⚠️ 多为事后提醒 | — 通常不挂执行链路 | ❌ 模型不调就看不到 |
| 结论进 AI 上下文 | ✅ 每轮自动注入 | ⚠️ 需模型自己想起来读 | ❌ 需人看报告 | ❌ 拉取式 |
| 给人看的报告 | ✅ 侧栏四态 + 四类人话报告 | ⚠️ 自然语言，格式不稳 | ⚠️ 规则编号为主 | ⚠️ HTML 文档 |
| 是否修改被测代码 | ✅ 不修改（唯一例外：无 git 时本地 `git init`） | ⚠️ 可能顺手改 | ✅ 不修改 | ✅ 不修改 |
| 主要局限 | 只覆盖静态可判定问题；不替代人工审查 | 幻觉与不可复现 | 误报需持续调优 | 无守卫 / 注入 / 常驻接缝 |

诚实说明：CodeRef 不宣称「什么都能查」。能确证的就确证，不能确证的一律标注「待人工确证」，把不确定性如实交给使用者。

---

## 可靠性

- **工具面**：模型可见 **66 条**工具 = 60 条内核声明（`KERNEL_TOOL_SPECS` 实测）+ 6 条宿主侧工具；开启治理阶段门后 67 条。可选 `toolPolicy`：`full`（默认，全部工具不变）/ `core`（只暴露核心 14 条）/ `auto`（开了治理闭环或配了角色 → full，否则 core）；`writing` 方向仍为 0 条（6.6.38）。
- **测试基线（6.7.12）**：内核 `pytest` **1124 项通过 / 32 项跳过**（1 项 Windows 本机路径分隔符既有失败）；宿主侧 **214 个测试文件、3464 项断言通过**（3 项 Windows 本机既有失败与基线一致）；UI 侧 **24 个测试文件**；发布前全链路自检（doctor）通过。数字随版本变化，以当次输出为准。
- **诚实门**：两类情况判 **FAIL 而非警告**——① 空跑（0 条发现却说「项目健康」）② 假绿（断言形同虚设）。缺基线时打 `SKIP` 并写明缺什么，不伪装 `PASS`。
- **失败可追溯**：
  - 守卫拒绝全部落 `.coderef/audit_log/dsh-guard.jsonl`（规则号、标的、判据、出路）；
  - 论断带**证据指纹**（被引用文件的 `sha256`；论断核验用三态 current / stale / unproven），文件一改旧结论自动标过期；人话报告与架构身份证据引用按「结论—证据成对」渲染：定位附 8 位短指纹 + 新鲜度（`fresh` / `stale` / `missing` / `unproven`），无定位的标「未定位，只作线索」（6.6.36）；成果清单每项附 `provenance`（生成方 / 产物文件短指纹 / 是否过期，判不了写 `unknown`，6.6.39）；
  - **证据门槛与熔断（6.6.37）**：审计没跑过 / 数据过期 / 发现全无定位时注入一行 `[证据不足]`（缺什么 + 下一步 `coderef_audit`，不编结论、不沉默），其余状态不打扰；门槛数据源连续失败 3 次熔断跳过 60 秒（冷却到期放 1 个探针），失败保旧行为、不丢证据；
  - **「怎么验」提示（6.7.2）**：人话报告中命中映射的条目在「定位 / 证据」后多一行「怎么验（建议验证，未执行）」——按规则族给最小验证动作；**当前审计报告实际覆盖 `AGENT-SEC` 的边界 / 注入两族**（`PARAM-*` / `CHANGE-*` 映射属守卫码、为守卫拒绝预留，审计 findings 不含它们），未归类不出行；配对 A/B 汇总见 `scripts/context-econ.mjs --pairs`；
  - **「显式 0 被当缺省」观察扫描（6.7.4，opt-in 实验）**：`node scripts/falsy-scan.mjs <项目根> [--json]` 只读扫 JS/TS 的「计数 / 阈值类标识符 `||` 数字」候选（不含 `??`、字符串默认值、注释 / 字符串里的文本），只输出「观察候选」——**不是 findings、不进报告 / 指标、不改文件**；人工复核后再谈是否转正式规则；6.7.5 起扫描前读规则本体（`FALSY-01` 未登记 / `deprecated` → 自动停用）；
  - **规则本体 + 门三态 + PROV + 上下文包（6.7.5，trustgraph 借鉴，opt-in）**：`node scripts/rules-ontology.mjs [--json]` 校验 17 条规则登记（含观察态 `FALSY-01`，防真源漂移）；pre-step 事件增三态字段（`allowed` / `filtered` / `violation`，只记不改行为）；`node scripts/context-bundle.mjs <项目根> [--out <file>]` 导出带 PROV 血统与可校验 `digest` 的 `coderef.context-bundle/1` 上下文包（只读、默认不落盘）；A/B 实测见 `docs/experiments/trustgraph-ab-6.7.5.md`（注入文本 0 字节差，四块全保留）；
  - **检查真实 + 创新传播修正 + 回植 R1–R3（6.7.6）**：修 6.7.5 独立 review 的 4 个 major（`canonicalJson` 对齐 `JSON.stringify`、`rules-ontology` 空真源不再假绿、本体双向校验、`CHANGE_RULE_IDS` 真源）；创新传播 `inn`：缺口数按加权口径、驱动量不足报「未评估」、传播缺口标 `advice`、`functional_review` 接确定性检测器；侧栏「报告」新增「项目评估台」入口（F/U 轨可达）；画布声明与内核对齐（`format=data` 只读结构化、`title` 真透传）；
  - **回植：闸门 / 信封说话 + remind 接线 + 人工脚本入口（6.7.7）**：宿主 7 条重工具声明按需追加内核 `gate_warnings` 与 `envelope` / 新鲜度硬戳（KL 表指向 `consumer_contract`；无字段输出不变），`preconditionMode` / `CODEREF_PRECONDITION_MODE=block` 显式开关；常驻 `remind` 探针只在 `forgotten` 非空时注入一行 `[提醒]`；`operation_memory` 开放只读 `query` / `find` / `status` / `export`；新脚本 `scripts/scope-entry.mjs`、`scripts/core-rules.mjs`（人侧入口）；`canvas-annotate action=template` 产目标架构初稿；`frontend` 删空转 `categories`；
  - **悬空项收尾（6.7.8）**：守卫拒绝写 `guard_decision` 事件（只记 `ruleId` / `decision` / `tool` / `argsSha1`，不落参数原文 / 路径；允许的决定不记；回放只做结构校验）；新增 `report/material-fingerprint.js`（`snapshotMaterial` / `verifyMaterial`，尚未接入实时流程）；新增 `report/redact.js` 并把脱敏闸门接到 `scripts/context-bundle.mjs`（命中私钥 / 令牌 / 用户绝对路径即 fail-closed exit 2）；孤儿模块结论：`arch-digest.js` 建议删除、`deniable.js` 保留（刻意未接线）；
  - **遗留收口（6.7.9）**：`coderef_verify_findings` 接入材料指纹守护（`material_guard {ok, checked, changed, missing}`；核验期间材料变了 → 标注「结论需复算」，不改 verdict）；`coderef_audit` 恢复可选 `with_dashboard`（返回 `dashboard_path` 提示）；新 `scripts/gov-pipeline.mjs` 人侧 CLI（默认 `auto_verified=false`，模型仍不暴露 `gov_pipeline`）；删除孤儿 `report/arch-digest.js` 与测试；`deniable.js` 保留并登记刻意未接线；`CODEREF_AUTO_SETUP=0` / G-E 口径与 `gov_report open_server` 维持不做的理由写入 `docs/context-supply.md`；
  - **侧栏模型设置（6.7.10）**：左侧「CodeRef 配置 → LLM 模型」可看 DSH 当前默认与 CodeRef 生效模型（含来源 / 警告），可「跟随 DSH 默认」或选 DSH 已配置的模型（`opencode-go` 的 OpenAI 兼容通道，凭据取自 DSH credentials，仅进内存 env）；偏好 `~/.coderef/dsh-llm.json`，保存后重启 DSH 生效；解析失败自动回退原 env、不坏启动；
  - **改用 DSH 辅助模型（6.7.11）**：CodeRef 的模型由 DSH 的**辅助模型**决定——在 DSH「设置 → 模型 → 默认辅助模型」里选，或在 CodeRef 插件设置页签的「任务模型」里单独选（任务 `coderef`，默认跟随默认辅助模型）；**不再保存本地模型偏好**（`~/.coderef/dsh-llm.json` 已废弃，6.7.10 的该做法被本版取代）；侧栏设置页只读展示当前模型 / 来源 / warning；解析失败回退原环境变量，不坏启动；
  - **支持表扩全（6.7.12）**：CodeRef 的模型支持表按 DSH 可选 provider 扩全——`deepseek-official`（DeepSeek API，官方 OpenAI 兼容端点 `/v1`，凭据 `CODEREF_API_KEY` / `DEEPSEEK_API_KEY`）、`opencode-go`、`sensenova`（SenseNova），以及 `+ 自动识图` 变体（`<provider>-vision` 自动归一到基础 provider）；`deepseek-account`（DeepSeek 账号，账号 token 非 API key）不支持并提示改选；凭据先 `credentials.resolve` 再环境变量；
  - **可回放的事件日志（6.6.41 / 6.7.1 收紧）**：pre-step 的「相关性门 / 证据门槛」判定只追加到 `.coderef/dsh/events/events-YYYYMMDD.jsonl`（按天、按数值序号滚动；不再写入 `audit_log/`，避免被 metrics 当审计记录）；默认**不落用户消息原文**（只记长度 + sha1 + 判定）；`node scripts/replay-events.mjs <项目根>`：`evidence_gate` 用当前代码重算并 diff；`inject_relevance` 有原文（旧事件）才重算分类，默认无原文（不落原文）只做结构自洽校验——不一致即行为漂移（退出码 1），一致退出 0；
  - 评分卡带**口径指纹**（`criteria_digest`），口径变了旧分数标「按旧口径、需重算」；
  - 人的签字必须来自确认门记录的 `answeredBy`，未接入确认门明确拒绝；
  - `docs-claims.json` 里每条「已做到」都挂了证据文件 + 必须包含的字符串，对不上测试直接判「不可信声明」；
  - 版本号 6 处一致由 `version-consistency.mjs` 强制；UI 发布产物 `coderef-ui/lib/client.js` 由 `bundle-fresh` 逐字比对，改了 `src/` 忘打包直接 FAIL。
- **已知限制**：
  - `review` 未配 `roles` 时实际等同 `auto`（低风险口径，不是 bug）；`strict` 同条件拒绝所有推进。真「必须等人」的硬闸要靠宿主审批接缝，尚未实现。
  - 图谱 CALLS 只按 import 作用域解析，`fan_in` 偏保守；关键链路请用 `flow_verify` 核验，不要只信图谱。
  - 事件 webhook 的消费侧无持久队列、无 mTLS；死信（`events/dead/`）需人工处理。
  - `0.3.0` / `0.4.0` 正式版尚未发布，只按 `engines` 区间放行；未在真实大模型多轮对话上做完整回归（宿主接缝用替身 adapter 实测）。
  - 审计是确定性验证，不替代人工审查。

**自己跑一遍（不用信我们的话）**

| 你能验什么 | 命令 |
|---|---|
| 宿主侧全量测试 | `cd coderef-dsh && node test/run-all.mjs` |
| 判定层测试（LLM 全打桩、不联网） | `cd coderef-ai && python -m pytest -q` |
| UI 产物是否新鲜 | `cd coderef-ui && node test/bundle-fresh.mjs` |
| 工具声明条数 | `node -e "import('./coderef-dsh/src/tools/registry.js').then(m=>console.log(m.KERNEL_TOOL_SPECS.length))"` |
| 版本一致性 | `node coderef-dsh/test/version-consistency.mjs` |

更多测试与实测记录（含 dsh 0.3 / 0.4 真宿主接缝、真 GUI 复验）见 [coderef-dsh/README.md](coderef-dsh/README.md)。

---

## 为什么从 MCP 换到常驻插件

> **当前版本 6.7.12。** 5.X 已于 2026-11-16 封板，最终版 5.21.22；5.X 的公开仓在 [keaizuizui/CodeRef-AI](https://github.com/keaizuizui/CodeRef-AI)。

5.X 对真实大型遗留工程做了完整实测，暴露出三条**交付形态本身**的限制——修代码修不掉：

| # | 限制 | 具体表现 |
|---|---|---|
| 1 | **工具是拉取式的** | 编程 AI 不主动调用就看不到任何结论；SKILL.md 再详细也只是「建议它去调」 |
| 2 | **梦与记忆、图谱无法常驻** | 只能被取用，不能在旁边看着；上下文断就全断 |
| 3 | **人话程度不够** | 能给出确定性结论，但要人去翻译才看得懂 |

6.X 的答案不是修工具，是换形态：把判定能力装进 dsh 的插件层，让它成为**回合结束自己跑、不说话也在观察**的常驻助理。

| 5.X 的做法 | 6.X 的做法 |
|---|---|
| 模型想起 → 调工具 → 看结论 | 回合结束自动跑 → 结论写进**下一轮注入** |
| 梦是一个要人 `run` 的工具 | 梦是常驻观察者；模型侧只读，叫不醒梦也不能应用草稿 |
| 结论是等人打开的 HTML 文档 | 结论是注入四段 + 侧栏四态卡片 + 人话报告 |
| 意图靠模型的记性 | 意图写成可编译规则，能编译的进 guard |
| 工具面 59 个，模型自己挑 | 模型可见 66 条（60 内核声明 + 6 宿主侧），阶段门开启 67 条 |

插件在宿主接缝处只做 5.X 做不到的四件事：**能拒绝**（`tools.guard` 单调判定）、**能主动送**（`agent/pre-step` 每轮注入）、**能看见**（`tools/execute` 观测真实调用）、**能自己跑**（回合结束后自动触发内核深检）。

> 一句话：**没有轨迹，意图只是文档；没有意图，轨迹只是流水；差集才是治理。**

1.0 → 6.5.0 的版本演进见 [CHANGELOG.md](CHANGELOG.md) 末尾「项目历史」。

---

## 常见问题

**侧栏为什么看不到「项目审计官」？**
web 端的右侧边栏默认收起，点会话右上角的「打开右侧边栏」，或点输入框下方状态栏的「项目审计官」按钮。打包安装记得在 **设置 → 插件** 里确认「CodeRef 代码治理」已启用。

**装完 `dsh web` 为什么不监听、也不报错？**
全新 profile 只装插件时缺少 `@deepseek-ai/dsh-web-app` 这一层。跑 `scripts/setup-dev-env.sh`，或按提示补上 web-app bundle。

**它会偷偷花 LLM 的钱吗？**
不会。审计、图谱、架构诊断、流程验证、论断核验都是纯本地静态分析，不消耗模型额度；梦默认全关，草稿默认关，只有你显式开启 `dreamAutoRun` / `dreamAutoDraft` 才会调用 LLM，并受硬预算约束。

**我配了 `confirm: review`，为什么没人确认就直接推进了？**
宿主判「谁是机器、谁是人」只认 `roles` 映射；一条映射都没有时认不出人，实际等同 `auto`。`[治理]` 注入行会写明 `confirm=review，未配角色`。要真闸请配 `roles`，或改用 `strict`（未配 roles 时拒绝所有推进并给配置修法）。

**报告里的「已知误报」是什么意思？**
内置种子 + 项目自己的误报登记（`.coderef/dsh/false-positives.json`）。登记由人用 `scripts/fp-entry.mjs` 做，或用户明确授权后由 AI 调 `coderef_whitelist(action=add, rule_id, file, line, reason, user_authorization)` 登记——`user_authorization` 必须是本会话最近用户消息里的原话片段（宿主记录核对，编造/无记录会被拒），并落盘授权原文、操作者与会话；按指纹定位，源码一改指纹失配就**不抑制**；到期自动降级为「只标注、不过滤」。默认摘要把已知误报单列，明细一条不删。

**AI 要删测试文件，被拒了怎么办？**
这是变更守卫 `CHANGE-01` 在设计上拦的：删除测试是 AI 改坏代码后最常见的一步。如确需删除，请人执行，或先在会话中确认——拒绝文案里会写明出路。

**升级 0.4 前为什么一定要备份？**
0.4 会把工作区存储升级为版本 3，升级后旧版 0.3 会拒绝读取该工作区。备份 `~/.dsh` 后再升。

**为什么仓库只收 issue、不收 PR？**
见下方[关于协作](#关于协作本仓只接受-issue不接受外部-pr)。有问题欢迎开 issue（附版本、最小复现、日志即可）；外部 PR 会被自动关闭并引导改开 issue。想自己验证，本文每条主张都尽量给了可复跑的命令，对不上以你的结果为准。

---

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库并展示插件信息。

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

---

## 许可证

本仓采用 **CodeRef 6.X 授权协议**（[LICENSE](LICENSE)，SPDX：`LicenseRef-CodeRef-DSH`）。一份文件管全仓，子目录不再各自附带协议；其中包含 **NO CLAUDE 条款**（参照 [MITNC-1.0](https://github.com/the-shop/mitnc) 的排除条款，见协议第三节）。

用大白话说清四条：

- **自己用，随便用**：个人、团队、企业，把本软件用于自己的编程与软件开发（无论是否盈利）都免费；企业内部使用不算商业再分发。
- **不许拿去卖**：不得将本软件或其衍生版本直接出售、作为服务对外收费，或嵌入同类竞争的商业产品；这类授权不在本仓协商范围内。
- **非商业随便用**：学习、研究、开源项目、非营利 / 教育 / 政府机构，免费下载、使用、修改、分发。
- **不许拿去喂 Claude**：Anthropic 公司及其关联方、Claude / Claude Code 等产品与爬虫，不得访问、训练、微调、蒸馏、评估本作品，也不得从被许可方那里转手拿到。除这家以外其他人照旧。

> 为什么不用标准开源模板？因为「企业内部自用免费」要单独写清：多数非商业许可证会把企业自用也框进去，而本项目的目标用户里企业团队是重要一部分。宁可写一份自定义协议，也不套一个边界不对的模板。

---

## 关于协作：本仓只接受 issue，不接受外部 PR

**这个仓库接受 issue，但不接收外部 pull request。** 这是版权安排的一部分：本项目授权是自定义协议，「允许谁在什么条件下使用、能不能再分发」的边界由作者一人守住；一旦开放 PR 合并，著作权归属、后续授权变更、谁有权代表项目对外表态都会变成逐案厘清的问题。所以从 5.X 起就定下：**代码只从作者这一侧进入本仓。**

- **有问题、建议或复现材料**：欢迎开 issue（附版本号、最小复现步骤与日志即可）。
- **外部 PR 自动关闭**：`.github/workflows/pr-policy.yml` 会对仓库所有者 / 成员 / 协作者之外的人提交的 PR（opened / reopened）自动留言「本仓库只接受 issue」并关闭，引导改开 issue；不会检出或执行 PR 里的代码。
- 这不影响你使用它——你可以随便读、随便改（改完自己留着用）；想反馈问题欢迎开 issue；商业授权不在本仓协商范围内。

---

## 更多文档

| 想知道 | 去哪看 |
|---|---|
| 宿主侧架构、守卫细则、注入优先级、事件与触发契约、内核补丁、实测记录 | [coderef-dsh/README.md](coderef-dsh/README.md) |
| 逐版更新、实测数字与项目历史（1.0 → 6.6.x） | [CHANGELOG.md](CHANGELOG.md) |
| 多 Agent 分段审计配方（审计员 → 盲复核 → 协调器 → 人工确认，全程只读） | [docs/audit-agent.md](docs/audit-agent.md) |
| 上下文经济学实测（6.6.40）：注入 / 工具返回 / 直接读原文三路成本 | [docs/experiments/context-economics-6.6.40.md](docs/experiments/context-economics-6.6.40.md) |
| 确定性上下文供给层契约（6.7.0）：ClaimBundle、成果血统、门槛 / 策略 / 回放 | [docs/context-supply.md](docs/context-supply.md) |
| Agent 工具设计契约（三条模型公理、状态词表、硬门 / 软门） | [docs/agent-tool-contract.md](docs/agent-tool-contract.md) |
| A/B 对照实验预注册模板 | [docs/experiment-preregistration-template.md](docs/experiment-preregistration-template.md) |
| 公开自审反馈（6.5.0 实测记录，脱敏） | [docs/self-review-20261218.md](docs/self-review-20261218.md) |
| 声明—证据对照表（被测试校验） | [docs-claims.json](docs-claims.json) |
| 技能包（给被观察项目用的说明书） | [coderef-dsh/skills/coderef/SKILL.md](coderef-dsh/skills/coderef/SKILL.md) |

---

© 2026 keaizuizui. All rights reserved.
