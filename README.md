# CodeRef 6.X — 把代码治理做成常驻助理

**Version 6.6.25** ｜ 判定层 CodeRef 6.6.25 | Node 24（Host/Client 插件） + Python 3.10（判定层） | CodeRef 6.X 授权协议

> 给编程 AI 一双确定性的眼睛，给非编程人员一张看得懂的工程体检单。
>
> ——同一句话，5.X 靠 MCP 工具交付，6.X 靠「它一直在场」交付。

---

## 版本说明：为什么从 MCP 换到常驻插件

> **当前版本 6.6.25。**
>
> **5.X 已于 2026-11-16 封板**，最终版 **5.21.22**；5.X 的公开仓在
> [keaizuizui/CodeRef-AI](https://github.com/keaizuizui/CodeRef-AI)。

### 为什么必须换：5.X 三条结构性限制

5.X 对真实大型遗留工程（屎山）做了完整实测，暴露出三个限制。**这三条都不是代码缺陷，是交付形态本身的限制**——修代码修不掉：

| # | 限制 | 具体表现 |
|---|---|---|
| 1 | **工具是拉取式的** | 编程 AI 不主动调用，就看不到任何结论。工具无法把风险**推**给 AI。5.X 的 SKILL.md 再详细，也只是「建议它去调」 |
| 2 | **梦与记忆、图谱无法常驻** | 它们只能「被取用」，不能「在旁边看着」。上下文断了就全断，设想承不住 |
| 3 | **人话程度不够** | 能给出确定性结论，但这些结论要人去翻译才看得懂 |

### 6.X 的答案：不修工具，换形态

把 5.X 的判定能力装进 DeepSeek Harness（dsh）的插件层，让它成为**回合结束自己跑步、不说话也在观察**的常驻助理。

| 5.X 的做法 | 6.X 的做法 | 6.X 落在哪 |
|---|---|---|
| 模型想起 → 调工具 → 看结论 | 回合结束自动跑 → 结论写进**下一轮注入** | `src/resident/index.js` + `agent/pre-step` |
| 梦是一个工具（要人 `run`） | 梦是常驻观察者，写文件就叫醒它 | `src/resident/dream.js` + `src/skill/dream-protocol.js` |
| 结论是给人看的 HTML 文档 | 结论是**注入四段 + 侧栏四态卡片 + 人话报告** | `src/context/` + `src/report/` |
| 意图靠模型的记性 | 意图写成**可编译规则**，能编译的进 guard | `src/intent/compile.js` + `src/guards/` |
| 工具面 59 个，模型自己挑 | 模型可见 **66 条**（60 条内核声明 + 6 条宿主侧工具），治理阶段门开启时 67 条 | `src/tools/registry.js` |

> 5.X 已验证的审计口径、图谱模型与治理语义作为 6.X 的设计输入**原样保留**；
> MCP 接口层不再作为交付形态。

---

## 它是什么

本仓是 **CodeRef 6.X 的全部自制部分**。三层结构，缺一层就跑不起来：

```
┌───────────────────────────────────────────────────────────────┐
│  coderef-ui       Client 侧插件（@local/dsh-coderef-ui）       │
│                   侧栏「项目审计官」：四态卡片 / 流程 / 环境标记│
├───────────────────────────────────────────────────────────────┤
│  coderef-dsh      Host 侧插件（coderef-dsh）                   │
│   工具面   60 条内核声明（src/tools/declarations/）             │
│   守卫     8 处（src/guards/：change / deny / deniable /        │
│                  gov-confirm / imports / patch / shell / index）│
│   常驻     两条线（scan-probe 保底 / report-probe 人话报告）    │
│   注入     四段（常驻/拦截/提问/观测，每轮 pre-step）           │
│   报告     四类（src/report/：arch / tech / flow / innovation） │
│   意图     编译为 guard 或注入摘要（src/intent/，5 个文件）      │
├───────────────────────────────────────────────────────────────┤
│  coderef-ai       判定层（Python，内嵌 stdio，被插件拉起）      │
│                   审计 11 检测器 / 知识图谱 / 架构诊断 /        │
│                   流程验证 / 论断核验 —— 纯静态、可复现         │
└───────────────────────────────────────────────────────────────┘
```

**核心主张**：多数 AI 审查工具把结论建立在「大模型读代码」上，而模型会幻觉。
CodeRef 反过来——**审计、图谱、架构诊断、流程验证、变更守护、论断核验等核心能力全部是纯静态分析**，
结果确定、可复现：同一个项目每次跑出同样结论。

模型只负责「把确定性结论翻成人话」，不负责「判断代码好不好」。

---

## 三条主线：66 个模型可见工具不是散件，是一条链

60 条内核声明（加 6 条宿主侧工具）虽多，但它们在**三条互不重叠的主线**上，每条线有自己的触发条件与出口。
编排不靠模型自觉，靠 `src/resident/gates.js` 的门强制转场。

```
L1  probe        · 小阶段 · 回合驱动的轻量探查与防护
L2  governance   · 大阶段 · 周期驱动的存量规整
L3  asset        · 资产层 · 把治理成果沉淀为可复用设计
```

| 主线 | 谁触发 | 做什么 | 落点 |
|---|---|---|---|
| **L1 探查** | **回合结束自动**（不等模型想起） | `scan` 保底扫描、`change_guard` 拦截改坏、`verify_findings` 核验论断、误报进白名单收敛 | `src/resident/scan-probe.js` |
| **L2 治理** | 人立项 + 周期驱动 | 辨清真身/孪生/孤本 → `map → target → refactor → verify → health` 五阶段 → 9 类确定性差距生成任务卡 | `src/resident/governance.js` |
| **L3 资产** | L2 发现可复用设计时 | 沉淀有门槛（≥2 处采用 + 证据防污染）、命名先归一、复刻不自动改源码 | `src/skill/asset.js` |

**门强制转场**（`src/resident/gates.js`，空值门 + 条件门两类）：

| 门 | 什么时候转 | 转到哪 |
|---|---|---|
| L2 改码前 | 要动生产代码 | → **L1 做变更探查/防护**（先拦一遍再改） |
| L2 收尾 / 体检 | 发现可复用设计 | → **L3 评估沉淀** |
| L1 发现存量结构问题 | 单点修不完 | → **L2 立项** |
| L3 复刻落地 | 要验证落对了 | → **L1 验证** |

> 关键差别：5.X 靠 SKILL.md 写「什么时候该切链」，模型可能不读；
> 6.X 把转场写成 `gates.js` 里的判定，**命中就转，不命中不转**，不需要模型同意。

**特例：屎山项目有软入口**。可先走 L2 的「先架构诊断」只摸底（架构梳理 + 治理价值决策门，**不动生产码**），
价值成立再升级正式主链，价值不足就停在摸底——不硬上全链。

---

## 为什么可信：关键主张都有可复跑的实测

CodeRef 不靠宣称。「确定性」三个字要么能被验，要么就是广告词，所以每条主张都挂一个能自己跑一遍的出处。

| 主张 | 实测 | 怎么自己验 |
|---|---|---|
| **工具面已收敛** | **60 条内核声明 + 默认注册的 6 条宿主侧 = 模型可见 66 条**（5.X 的 59 − 仍不原样暴露的 5 + 新增 6；治理阶段门开启时 67 条） | `node -e "import('./coderef-dsh/src/tools/registry.js').then(m=>console.log(m.KERNEL_TOOL_SPECS.length))"` |
| **测试不是摆设** | **163 个测试文件**、**2844 项断言**（6.6.1 全量实测，以当次 `run-all` 输出为准）；缺基线时打 `SKIP` 并写明缺什么，不伪装 PASS | `node coderef-dsh/test/run-all.mjs` |
| **诚实门真的会红** | 两类判 **FAIL 而非警告**：① 空跑（0 条发现却报「健康」）② 假绿（断言形同虚设） | `test/suite-selfaudit.mjs` |
| **判定层不靠模型** | 内核审计/图谱/架构/流程/论断核验全为纯静态；LLM 只在合成类任务（wiki、报告、review）出现 | `cd coderef-ai && python -m pytest -q`（LLM 全打桩，不联网） |
| **守卫确实拦得住** | 8 处 guard 挂 `tools/execute`，拒绝时抛**规则名 + 标的 + 判据 + 出路**四段 | `test/guard-behavior.mjs` / `guard-log-path.mjs` / `intent-guard.mjs` / `gov-confirm-guard.mjs` |
| **版本不会漂** | 版本号 **6 处**（内核真源 / 两个插件包 package.json / 根 package.json / CLIENT_INFO / README 声明）由 `version-consistency.mjs` 强制一致，12 项断言 | `node coderef-dsh/test/version-consistency.mjs` |
| **缺基线会显式 SKIP** | 缺 `coderef-ai.tar.gz` 时 lineage 打 `SKIP` 并说明缺什么，**不伪装 PASS** | `node coderef-dsh/test/lineage.mjs` |

> 每条都给了命令，**你可以自己跑一遍看结果**，不需要信我们的话。

---

## 给调用方 AI 的注入形态

5.X 的结论是「等 AI 来取」的文档。6.X 反过来：**结论主动写进下一轮上下文**，AI 不需要问就有了。

注入四段（`src/context/`，每轮 `agent/pre-step` 生成）：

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

> **命名区分（两组「四」不是同一组）**：
> - 上面这组是**注入文本的四个分段**：常驻 / 拦截 / 提问 / 观测，本文称「注入四段」；
> - 侧栏那组是 `src/context/four-states.js` 的**四态**：`audit` / `report` / `governance` / `innovation`
>   （常驻审计 / 人话报告 / 屎山治理 / 创新传播），本文称「侧栏四态」。
>
> 两组都叫「四态」会让人以为是同一份数据，实际来源与用途都不同，所以本文统一分开称呼。

**为什么要这么写**：人读不读无所谓，关键是**编程 AI 每轮都会看到**。
5.X 那种「结论在另一个 HTML 文件里」，AI 看不见就等于不存在。

> 一句话：**没有轨迹，意图只是文档；没有意图，轨迹只是流水；差集才是治理。**

---

## 它长什么样：一次真实交互

抽象描述都不如一段真实产物。下面是守卫拒绝的实际形态（原文出自代码，不是示意）：

AI 要删一个测试文件，变更守卫的真实拦截（`src/guards/change.js:77`）：

```
coderef-dsh 变更守卫拒绝：删除测试文件（CHANGE-01）
  目标：test/deniable.mjs
  判据：删除测试是 AI 改坏代码后最常见的一步，且几乎不可能是本意。
  出路：如确需删除，请人执行，或先在会话中确认。
```

四段结构是固定的：**拒绝了什么 / 标的 / 凭什么判 / 你要怎么办**。
最后一段是它和普通警告的分界线——含糊的警告会被模型忽略，给出路并卡住的拒绝不会。

---

## 意图如何变成机制：一条真实规则的全貌

这是本项目最核心的能力，所以拿一条真规则完整展示——**从一句人话，到一条可执行禁令**。

### 规则原文（`coderef-dsh/intent/L0-0001.json`）

```json
{
  "id": "L0-0001",
  "tier": "L0",
  "status": "confirmed",
  "title": "coderef-dsh 不提供 MCP 出口",
  "statement": "本仓库不得出现对外的 MCP transport、JSON-RPC 服务端，
                或为对外暴露工具而维护的 schema 清单。插件经 stdin/stdout 与
                Python 内核通信属于进程内 IPC，不在禁止范围内……",
  "because": "MCP 提供不了 guard、pre-step 注入、jobs 三类接缝，留出口等于
              维护两套心智；把内部 IPC 误判为出口，又会逼人绕开内核通信。",
  "provenance": {
    "kind": "human",
    "quote": "肯定不留mcp出口了，我们就是因为mcp解决不了，才转型了dsh插件"
  },
  "compiles_to": {
    "kind": "forbid_paths",
    "patterns": ["**/mcp/**", "**/*mcp_server*", "**/*mcp_out*"]
  }
}
```

### 四个字段，各解决一个问题

| 字段 | 解决什么 | 缺了会怎样 |
|---|---|---|
| `statement` | 规则说了什么 | 规则只能靠人记 |
| `because` | **为什么**这么定 | 三个月后没人知道这条能不能改 |
| `provenance` | **谁说的、原话是什么** | 「AI 自己编的规则」和「人定的规则」分不开 |
| `compiles_to` | **怎么变成机器能判的东西** | 规则永远只是文档，拦不住任何事 |

前三个字段**人类可读**，第四个字段**机器可执行**。这就是「意图即源码」：

> **一条规则如果编译不成断言，它就只是愿望。**

### 编译结果是什么

`compiles_to.kind = forbid_paths` 生效方式（`src/guards/index.js:43`）：

```
每次 tools/execute
  → 取出这次要碰的路径（touchedPaths）
  → 与规则里的 forbid_paths 逐个匹配
  → 命中就 deny，附带规则 id 与命中的模式
```

所以任何要写 `mcp_server.py`、`**/mcp/**` 路径下的文件、`*mcp_out*` 的动作，**在落盘前就被拒**。
不是提示、不是警告、不是「建议你不要」，是**拒绝执行**。（进程内 IPC 的 `jsonrpc*` / `tools_manifest*` 文件名不在禁止面——见 L0-0001 的 `statement` 与 2026-12-25 的 patterns 收窄说明。）

### 两种编译形态（对应两类规则）

| kind | 管什么 | 谁执行 | 用途 |
|---|---|---|---|
| `forbid_paths` | 东西**写到哪** | `guards/index.js` / `shell.js` | 「这个目录不许产出」 |
| `forbid_imports` | 文件**能依赖什么** | `guards/imports.js` | 「内核不许依赖宿主 API」 |

> `imports.js` 的注释把这件事说得很直白：
> 「`forbid_paths` says where a write may land. `forbid_imports` says what the resulting file
> may depend on — which is how an architecture decision stops being a sentence in a README.」

这就是「意图即源码」的落地：**架构决策不再是一句话，是一道会拒人的闸。**

其余守卫各管一摊：`change.js` 拦改坏代码的前兆（删测试/整文件重写）、`shell.js` 拦危险命令、
`gov-confirm.js` 要求状态变更有人签、`patch.js` 管补丁应用。

### 为什么这条规则值得拿出来

因为**它是 6.X 存在的理由，而且是人亲口说的**：

> MCP 无法提供 guard、pre-step 注入、jobs 这三类接缝；
> 保留出口等于同时维护两套心智，且干预层在 MCP 宿主上全部失效。

这不是事后编的解释，是当初决定转型时的原话，被存进规则文件里。

**现在的规则集**：`coderef-dsh/intent/` 下 5 条（L0 2 条、L1 2 条、L2 1 条），全部是这个结构。

---

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库并展示插件信息。

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

---

## 快速开始

需要 **Node 24** 与 **Python 3.10+**。本仓是 dsh 的**树外插件**，不修改宿主 `packages/`。

### Requirements（运行要求）

- **宿主 DeepSeek Harness（dsh）**：`>=0.2.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.4.0-alpha.2 || >=0.4.0-rc.1 <0.4.0-rc.2 || >=0.4.0-rc.2 <0.4.0-rc.3`（与 `package.json` 的 `engines.dsh` 一致；逐版实测 `0.3.0-rc.2` / `0.3.0-rc.3` / `0.4.0-alpha.1` / `0.4.0-rc.1` / `0.4.0-rc.2`）。
- **Node**：`24`（Host 与 Client 插件运行时）。
- **Python**：`3.10+`（判定层内核运行环境）。

### 1. 准备 dsh 宿主

本仓不含宿主。另需一份 dsh（`apps/cli/src/bin.ts` 可运行，或 npm 发行版）。

**实测版本：`0.3.0-rc.2` / `0.3.0-rc.3` / `0.4.0-alpha.1` / `0.4.0-rc.1` / `0.4.0-rc.2`**，`engines.dsh = ">=0.2.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.4.0-alpha.2 || >=0.4.0-rc.1 <0.4.0-rc.2 || >=0.4.0-rc.2 <0.4.0-rc.3"`（`coderef-dsh`、`coderef-ui`、仓库根 `package.json` 与 lock 一致）。npm 上当前 `latest` 与 `next` 均为 `0.4.0-rc.2`、`alpha` 为 `0.4.1-alpha.1`（截至 2026-12-30，尚无 0.4.0 正式版）；`0.3.0-rc.4` / `rc.5` 按区间语义放行、未逐版真宿主复跑；`0.4.0-rc.2` 于 2026-12-30 在官方 npm 发行版真启动 web 宿主实测（安装激活、两个 fiber 无报错、66 条工具注册、侧栏 bundle 下发 200、画布路由 401/200 通过；未跑真实模型多轮对话）。第五段 `>=0.4.0-rc.2 <0.4.0-rc.3` 只放行这一个已实测的候选版，未测的 `0.4.0-alpha.2` / `alpha.3` / `0.4.0` 正式版与 `0.4.1-alpha.1` 仍拒绝。**注意 0.4 线会把工作区存储升级为版本 3（`workspace.json` 与 `schedule.json`），升级后旧版 0.3 会拒绝读取该工作区，升 0.4 前请先备份 `~/.dsh`（尤其 `storages/` 目录）**。第一段上界写成 `<0.3.0-0` 而不是 `<0.3.0`：预发布版在 semver 里小于同名正式版，旧写法会把 `0.3.0-rc.*` 静默放行。**两个插件包必须一起改**——只改 Host 会出现「工具在、侧栏没了」。区间判定由 `coderef-dsh/test/host-range.mjs` 守着（与宿主同口径的 `includePrerelease: true` + `||` 并集）。

### 2. 装插件进 profile

**方式 A：从 GitHub 一键安装（仓库根组合包，推荐）**

仓库根声明了 `dsh.bundle`，根 `cordis.patch.yml` 会把 Host（`coderef-dsh`）与侧栏（`coderef-ui`）两行一起挂上：

```bash
dsh plugin --profile web add "github:keaizuizui/Coderef-Dsh"
```

- 这条命令底层走 `git clone`，本机 git 必须能连上 `github.com`。
- 内核源码随包内的 `coderef-ai/` 一起安装、会被自动找到（`CODEREF_HOME` 可不设），但仍需装好内核依赖的 Python（见第 3 步）。
- 全新 profile 仍需含 `@deepseek-ai/dsh-web-app` 这一层，`dsh web` 才会监听（见下方提示）。
- **实测记录（2026-12-25）**：在本机隔离 profile 中用 dsh `0.3.0-rc.4` 自带的 `dsh-plugin-manager`（`runPluginCommand`）安装根包、`dsh-app-boot`（`loadProfileDirectory` / `composeEntries`）组合配置验证：根包自动进入 `dsh.profile.bundles`；组合结果含 `coderef-dsh` 与 `coderef-ui` 两行；两个入口模块均能真实 import 并导出 `apply`；侧栏产物定位到包内 `coderef-ui/lib/client.js`。未在真 `web` 监听上跑过 GitHub 地址安装（本机 git 到 github.com:443 超时），`github:` 实装未在完整宿主验证。

**方式 B：本地源码安装（开发调试）**

```bash
# 路径换成你的开发空间
dsh plugin --profile web add "file:/你的路径/coderef-dsh"
dsh plugin --profile web add "file:/你的路径/coderef-ui"
```

`file:` 方式只装了子目录包、不经根 bundle：Host 插件需在 profile 的 `cordis.patch.yml` 里手工 insert `coderef-dsh`（写法见 `coderef-dsh/README.md`「安装」）。

**可选：指定被治理项目与意图目录**
不带 `config` 时，`projectRoot` 取启动目录、`intentDir` 取 `<projectRoot>/intent`（内置的 5 条意图规则在插件包的 `coderef-dsh/intent/`，默认不在该路径下）。要加载内置规则或指定被治理项目，在 profile 的 `cordis.patch.yml` 里按 id 覆盖 `coderef-dsh` 的 `config`：

```yaml
- id: coderef-dsh
  config:
    projectRoot: <被治理项目根>
    intentDir: <规则目录，例如插件包内的 coderef-dsh/intent>
```


> **坑**：`file:` 安装是**复制**，不是链接。改完源码必须 `remove` 再 `add`，
> 否则跑的是旧副本。（`sync-profile.mjs` 就是为省这一步写的）
>
> **全新环境建议直接跑** `scripts/setup-dev-env.sh`：建内核 venv、装 dsh `0.3.0-rc.1`、
> 装两个插件并**补上 `@deepseek-ai/dsh-web-app` bundle**、起 web 并验证真的监听。
> 只装两个插件时，全新 profile 缺 web-app 这一层，`dsh web` 会**不报错也不监听**（静默挂起）；
> 脚本会在 60 秒内检测到并给出明确报错，不会让你对着空端口等。

### 3. 指定判定层

插件按「配置 → `CODEREF_HOME` → 包内 `vendor/coderef-ai` → 包内 `coderef-ai` → 仓库同级 `coderef-ai`」找内核。用方式 A（根组合包）安装时，包内 `coderef-ai/` 已随包带上，会被自动找到，`CODEREF_HOME` 可不设；用环境变量显式指定仍然优先：

```bash
export CODEREF_HOME=/你的路径/coderef-ai          # 判定层源码
export CODEREF_PYTHON=/你的路径/python.exe        # 装了内核依赖的解释器
```

**可选**：`CODEREF_AUTO_SETUP=0` 关掉内核自动往被测项目写 `AGENTS.md` 的行为。

### 4. 第一轮：看它自己跑出什么

装完不用调工具。开一次对话，回合结束后侧栏就会出现四态卡片（审计/报告/治理/创新）；
再问一句「现在项目怎么样」，它会用**已经跑完的**结论回答，而不是临时去查。

```bash
# 想单独验证插件（不需要宿主）
cd coderef-dsh && node test/run-all.mjs        # 160 个文件，输出 文件|结果|耗时|通过数
cd coderef-ui  && for f in test/*.mjs; do node "$f"; done   # 含 bundle-fresh：提交的产物不能漂移
cd coderef-ai  && python -m pytest -q          # 判定层（LLM 打桩）

# 想让全量里连宿主管线测试也真跑（否则 pipeline.mjs 按设计 SKIP）
scripts/setup-dsh-030.sh                      # 只装 host 管线要的 cordis + testkit，打印 DSH_ROOT
export DSH_ROOT=$HOME/.dsh-root-030
```

### 安装后速查：去哪找、怎么改配置、更新与卸载

- **去哪找到它**：
  - **侧栏**：打开侧栏找 **「项目审计官」** 面板（面板标题是中文「项目审计官」，不叫 coderef）。
  - **底部状态栏**：输入框下方那行（tok/s、缓存命中旁边）也有一个 **「项目审计官」** 按钮，点一下打开/收起右侧面板，与侧栏「开始」页入口并存。
  - **设置 → 插件**：组合包列表里找中文卡片 **「CodeRef 代码治理」**（包名 `coderef-dsh`，带蓝底盾牌图标）。卡片详情里能看到它挂载的两个插件行（Host 侧 `coderef-dsh` 与侧栏 `coderef-ui`；详情列表里这两行显示为包内文件路径，属正常现象）。
- **怎么改配置**：左侧主导航点 **「CodeRef 配置」**（齿轮图标），一页管理 `confirm`、`auditAuto` 与右侧「项目审计官」四态显示开关；点「保存配置」写入当前项目的 `.coderef/settings.json`，四态显示与自动审计立即生效，`confirm` 人闸的挂载变更需重启宿主后生效。

  更高级的挂载参数（`projectRoot`、`intentDir` 等）仍可在 profile 的 `cordis.patch.yml` 里按 id 覆盖 `coderef-dsh` 的 `config`，改完重启 dsh：

  ```yaml
  # 在 profile 的 cordis.patch.yml 里加（与原有内容合并，别整文件覆盖掉别的插件）：
  - id: coderef-dsh
    config:
      confirm: auto          # auto（默认）/ review（人确认）/ strict（人签字，AI 不得自签）；也可写 true/false
      auditAuto: auto        # auto（默认，代码变了自动扫）/ manual（只手动扫）；也可写 true/false、on/off
      # projectRoot: /你的项目根目录        # 可选，默认取启动目录
      # intentDir: /你的项目根目录/intent    # 可选，默认取 <projectRoot>/intent
  ```

- **怎么更新**：
  - **按方式 A 裸 GitHub 地址装的**（依赖记录里没固定 commit 号）：两条命令装最新版。

    ```bash
    dsh plugin --profile web remove coderef-dsh
    dsh plugin --profile web add "github:keaizuizui/Coderef-Dsh"
    ```

  - **官方 Git 更新接口（带失败自动回滚）的条件**（本机用 `dsh-plugin-manager` 实测）：仅当依赖记录里的地址固定了完整 40 位 commit（`#<sha>`，例如市场安装器安装时会自动固定）时，官方更新接口才接管 git 更新；且目标版本的 `package.json` `version` 必须比当前大（如 6.6.3 → 6.6.4），否则会被拒绝或触发回滚。用命令行 `github:owner/repo` 不带 commit 直接安装的不走该接口，按上面两条命令更新最稳。
- **怎么卸载**：
  - 界面：**设置 → 插件** 找到「CodeRef 代码治理」点卸载。
  - 命令：`dsh plugin --profile web remove coderef-dsh`。
  - 卸载会同时清掉依赖记录、`dsh.profile.bundles` 里的挂载项和 `node_modules` 下的包目录（已实测）。若你曾在 profile 的 `cordis.patch.yml` 里手写过 `- id: coderef-dsh` 的覆盖段，想彻底干净可顺手删掉那一段（不删也不会再加载插件，只会有一条找不到目标的提示）。

### 5. 技能包：装一次，之后只体检

插件的说明书（`skills/coderef/SKILL.md`）不会自动出现在 dsh 眼里：dsh 只扫它
自己的根（项目 `.dsh/skills` 排第一，用户 `<dshHome>/skills` 排第四）。所以装完
插件还要把技能包装进**被观察的项目**：

```bash
cd coderef-dsh
node scripts/install-skills.mjs                 # 装/更新到当前项目（向上找最近的 .git）
node scripts/install-skills.mjs --check         # 只体检，零写入（CI 用；退出码即状态）
node scripts/install-skills.mjs --update        # 只覆盖未改动文件；本地改过的跳过
node scripts/install-skills.mjs --force         # 覆盖本地改动，先备份成 *.bak.<sha8>
node scripts/install-skills.mjs --target user --dest ~/.dsh/skills   # 用户级
```

六个状态与退出码，一条命令就能问清楚：

| 状态 | 退出码 | 意思 | 怎么处理 |
|---|---|---|---|
| `clean` | 0 | 装的就是这一版 | 什么都不用做 |
| `missing` | 2 | 还没装 | 再跑一次安装 |
| `outdated` | 3 | 是我们装的、没改过，但插件往前走了 | `--update` |
| `drift` | 4 | 本地改过（或来历不明） | 确认后 `--force`（会先备份），或把改动提回仓库 |
| `unmanaged` | 5 | 包目录里有既不在清单、也不在安装记录里的文件 | 归你管，工具永远不碰 |
| `extra` | 5 | 上一版留下、这一版不再发布的旧文件 | `--update` 清掉 |

> `--target user` 必须显式给 `--dest`：dsh 0.3 文档给了 `<dshHome>/skills` 的
> 位置，但**没有给 `dshHome` 的默认值**。猜一个默认路径等于把技能装到没人读的
> 地方，所以这里报 64 让你指定。
>
> 装好之后不用手管：插件每轮只在「落后 / 被改过」时往上下文里加一行 `[技能] …`
> （10 分钟节流，没装则完全静默）。

### 后续：按需深入

| 想知道 | 做什么 | 谁适合作 |
|---|---|---|
| 项目健康度 | 让它跑一次 `audit`，或在侧栏看报告页 | 任何人 |
| 架构有没有腐化 | `arch_audit` / `arch_gap`（9 类确定性差距） | 任何人 |
| 这条调用链有没有按预期走 | `flow_verify`：给出「入口 A 应经过 B→C→D」 | 任何人 |
| AI 的断言是真的吗 | `verify_findings`：引用是否真实存在、是否在关键管线内 | 会被 AI 说服的人 |
| 存量工程要系统规整 | L2 治理链：立项 → 五阶段 | 要长期维护的人 |

### 团队用法：多 Agent 审计配方

如果审计不是一个人看侧栏，而是交给一组 Agent（审计员执行、独立复核员盲审、协调器判定、
人工确认），按 [docs/audit-agent.md](docs/audit-agent.md) 装配。它有角色分工、分诊 Flow
规格、五个可直接复制的 prompt、push 前检查清单和公开边界，全程只读，不改代码。

工具返回、回合注入与事件的写法约定（三条模型公理、状态词表、输出有界并指向下一层、两套时钟、硬门 / 软门）见 [docs/agent-tool-contract.md](docs/agent-tool-contract.md)（草案）。

---

## 配置：两个开关，都由你决定

```yaml
# ~/.dsh/profiles/<profile>/cordis.patch.yml 里 coderef-dsh 那一段
coderef-dsh:
  confirm: auto       # 要不要人点头
  auditAuto: auto     # 后台要不要自己扫（auto / manual）
```
### 一、`confirm`：治理结论要不要你点头

| 值 | 含义 | 谁适合 |
|---|---|---|
| **`auto`**（默认） | **不用你点头，AI 自己往下走。** 结论和依据照样记进台账，你随时能翻 | 大多数人。你请它来是让它办事的，不是让它来问你问题的 |
| `review` | 治理结论要你点头才推进（会等你）——**但没配 roles 时判不出谁是「人」，实际等同 auto** | 要把结论当交付物、需要签字痕迹 |
| `strict` | 同上，且**不许 AI 代你签**。没配角色映射时会明确拒绝并告诉你怎么配 | 台账要对外、责任要落到具体人 |

也接受 `true`（= review）/ `false`（= auto）——写布尔值的人不该被判成配错。

**`review` 那半句为什么必须写出来**：宿主判「谁是机器、谁是人」只认 `roles` 映射。
一条映射都没有时，`review` 的确认闸认不出人，只能放行（否则连人也会被拒，治理工具
彻底没法用）。所以「配了 review」不等于「一定有人把关」——`[治理]` 注入行会写明
`confirm=review，未配角色`，并直说「实际等同 auto」。`strict` 相反：没配 roles 时
它按 fail-closed 拒绝所有推进，并给出配置修法。真要做「必须等人」的硬闸，要靠宿主
的审批接缝，那是后续课题。

### 二、`auditAuto`：后台要不要自己扫

| 值 | 含义 | 资源代价 |
|---|---|---|
| **`auto`**（默认） | 检测到代码变化就自动扫一遍**增量**。不动就不跑 | 只扫改动附近（实测 6 秒级）；不消耗 LLM 额度 |
| `manual` | 只在你自己触发 `coderef_audit` 时扫 | 零后台开销，但数据会一直停在旧时间 |

也接受 `true`/`false`、`on`/`off`、`always`/`never`。

**为什么把选择权交出来**：自动扫描虽然不吃 LLM，但要真的读文件、跑 11 个检测器。
有些人不希望一个后台的东西替他把磁盘读一遍——这个决定该由他做，不该替他默认打开。

**为什么默认是 auto**：因为不自动的话，侧栏会一直写着「数据已过期」而没有东西去更新它。
一个常驻助理连自己的数据都不维护，那是它最说不通的地方。

自动扫描有三条约束（缺一条都会失控）：

1. **必须有真实改动**才跑 —— 不靠定时器空转，没人动代码就一次都不跑
2. **防抖 15 秒** —— 连续存 10 个文件只算一批，扫一次而不是十次
3. **限频 5 分钟** —— 两次自动扫描至少隔这么久，来回改文件也不会把 CPU 占满

真实链路（实机验证过）：改一个文件 → 15 秒后调 `coderef_audit`（后台）→ 落盘 → 侧栏四态与报告页读到新数据。

---

### 三、梦：默认全关，开了才花钱

```yaml
coderef-dsh:
  dreamAutoRun: true            # 总开关：没有它，下面几项一律不生效
  dreamAutoRuns: 1              # 每进程最多补几轮梦
  dreamAutoIntervalMs: 7200000  # 两轮之间至少隔 2 小时
  dreamAutoDraft: false         # 草稿链（默认关，见下）
  dreamAutoReplay: true         # 评估回放（确定性指标，跟着总开关走）
```

**为什么草稿默认关**：草稿（`review_draft` / `refactor_draft` / `asset_candidate`
/ `noise_proposal`）要花一次 LLM，产出的文件还必须由人确认才能落地。默认打开等于
替用户决定「先花一笔钱，再给他攒一堆待办」。打开后有四条硬预算：

| 预算 | 值 | 为什么是它 |
|---|---|---|
| 间隔 | 6 小时一份 | 半天一份已经超过大多数人的消化速度 |
| 每会话 | 1 份 | 一次对话只值得生产一次 |
| 当日 | 2 份 | **跨重启**也算（状态落盘），重启不能重置账单 |
| 堆积上限 | 50 份 | 超过就暂停生成，**一份都不删**——那是用户的待办 |

失败与跳过分开算：连续失败 2 次退避 2 个间隔（即 12 小时）；`SKIP`（没有 LLM Key）
不是失败，不触发退避。**失败与 SKIP 都不消耗预算**：一次内核抖动或没配 Key，不会把
今天那两份草稿/那次评估算掉，配好之后照样会醒。评估回放（`eval_replay`）是确定性指标，
24 小时最多一次。

内核状态读不出来（启动中、返回坏 JSON）时不当成「没事可做」：runner 按 60 秒起、
指数增长、最多 5 次短退避重问，读到一次正常应答就清零。`runs` 只在梦真的做成后 +1，
所以失败不会用掉本会话的预算。

宿主正在自动审计、常驻扫描或建图时不发内核请求（梦与生产器共用同一道忙碌门，
只打一条 info 说明这一拍为什么让位）。梦的 runner 与生产器共用一把文件锁
（`.coderef/dsh/dream.lock`），不会同时跑两份。

---

### 为什么默认是「不用你看」

因为**默认要求人确认，实际结果是没人确认**。

一个系统如果每次都问「这条要不要处理」，用户的真实反应是：头两次看，后来划过去，最后关掉那一栏。
于是「待确认」越攒越多，AI 也不敢动，事情停在中间——**这比默认放行更糟**，因为它连记录都没人看。

默认放行 + 留下记录，用户想知道的时候能翻得到，才是这套东西该有的样子。

### 三种值都会在启动日志里说明自己生效了

```
coderef-dsh: confirm=auto（不用你点头，AI 自己往下走（记录照留））
```

改完配置不知道有没有效，看这一行就行，不用靠猜行为。

---

### 四、判定层的模型接入（可选，只有合成类任务才用）

审计、图谱、架构诊断都是纯本地静态分析，**不接模型也能跑**；只有 Wiki / 报告 / review
这类合成任务需要 LLM。接入走环境变量，密钥不进仓库：

| 变量 | 含义 | 默认 |
|---|---|---|
| `CODEREF_API_KEY` | 模型 key（合成类任务必填） | 空 → 合成任务诚实 `SKIP` |
| `CODEREF_BASE_URL` | API 根地址 | `https://api.deepseek.com` |
| `CODEREF_MODEL` | 模型名或别名 | `deepseek-flash` |
| `CODEREF_PROVIDER` | `deepseek` / `openai` / `ollama` / `custom` | `deepseek` |

**Ark Coding Plan 的接入口径**（与普通 Ark 推理端点不同，填错会连不上或报 `ModelNotOpen`）：

```bash
export CODEREF_API_KEY=<你的 key>
export CODEREF_BASE_URL=https://<你的 Ark 接入点>/api/coding/v3
export CODEREF_MODEL=deepseek-v4.1-flash
```

- 路径必须是 `/api/coding/v3`，不要用普通的 `/api/v3`；
- 模型名用别名 `deepseek-v4.1-flash`；
- **不要用带日期后缀的模型 ID**（如 `deepseek-v4.1-flash-2026xxxx`），Coding Plan 会返回
  `ModelNotOpen`；两者不是同一个开通项。

---

## 审计管线：11 个检测器

判定层的审计不是「一把梭」，是 11 个独立检测器，各自可单独跑（`coderef_scan`）或一键全跑（`coderef_audit`）。

| 检测器 | 检测内容 |
|---|---|
| 治理审计 (gov) | 架构违规、安全漏洞、反模式、质量铁律，CWE/OWASP 映射 |
| Agent 安全审计 (agent) | 提示注入、上下文操纵、工具滥用、数据泄露、自主行为 |
| 依赖扫描 (sca) | `requirements.txt` / `pyproject.toml` / `package.json` 的 CVE 漏洞与依赖锁定（pnpm / yarn / bun 锁文件、workspace 协议跳过） |
| 技术债务 (td) | 圈复杂度、认知复杂度、过长函数、魔法数字、注释代码 |
| 完整性检查 (integ) | TODO/FIXME 残留、孤立测试文件、文档覆盖率 |
| 盲区检测 (blind) | 文档盲区、缺失依赖、动态路径注入、空文件 |
| 创新传播 (inn) | 模块间设计模式不一致、「A 有 B 该有但没有」的缺口 |
| 垃圾文件 (junk) | 重复文件、应被 gitignore 的文件、孤立文件 |
| 资源遗漏 (resgap) | 缺失本地模块、动态导入风险、未使用依赖 |
| 代码精简 (simp) | 死代码、可标准库替代、过度工程 |
| 项目成熟度 (matu) | 项目健康度综合评分（按主语言切换证据：Python 口径 / JS-TS 口径） |

**三级自动降噪**（5.X 实测有效，6.X 沿用）：

1. AI 白名单精准抑制**已知误报**
2. 规则匹配过滤 MD5 哈希、配置 URL 等常见噪声
3. 邻行去重 + 爆发式合并（>8 条同类别 → 1 条统计）

> 5.X 实测：一次审计从 **873 条噪声收敛到 79 条（约 91% 降幅）**。
> 6.X 沿用同一套降噪规则。

**交叉验证反幻觉**：多工具独立分析同一项目互相验证，输出 HIGH / MEDIUM / LOW 置信度分级。
单一工具可能误判，多工具互验后置信度才可靠。

---

## 知识图谱

跑过 `audit` / `architecture` / `docs` / `memory` 后自动构建 SQLite 图谱，持久化到 `<project>/cache/kg/`，
一次构建跨会话复用。6.X 的关键改动是**增量刷新**（`src/graph/keeper.js`）：

```
fs.watch 监听文件变化
  → 内核 coderef_memory(action=sync, mode=incr)   只重建 mtime+size 变了的文件
  → 图谱增量更新（不是全量重建）
```

这也解决 5.X 一个实际问题：大仓全量建图要 291 秒，改成增量后是秒级。

| 想知道什么 | query_type | 参数 |
|---|---|---|
| 项目有多大 | `stats` | 无 |
| 搜索含 "auth" 的代码 | `search` | `keyword="auth"` |
| 查认证相关函数 | `entity` | `name="auth", type="function"` |
| 谁调用了 `process_order` | `callers` | `func_name="process_order"` |
| `main` 调了哪些 | `callees` | `func_name="main"` |
| 改 `utils.py` 影响谁 | `impact` | `file_path="utils.py"` |
| `server.py` 有哪些定义 | `file_entities` | `file_path="server.py"` |
| 展开调用链 | `call_graph` | `func_name="handle_request", depth=3` |

**实体类型**：`module` / `function` / `class` / `method` / `config` / `constant`
（`class` 节点带 `kind`：`class` / `interface` / `type_alias`；TS 类内方法是独立节点 `method:<模块>:<类>.<方法>`）
**关系类型**：`CONTAINS` / `IMPORTS` / `INHERITS` / `CALLS` / `REFERENCES`

**关系层口径**（精度优先、宁漏不假）：

- **私有函数 100% 收录**：模块级 `_foo` 不丢弃（只跳过类方法重复副本与 dunder）。
- **CALLS 按 import 作用域解析**：只有「本模块内定义」或「确实被本文件 import（含 `as` 别名）」才建边；
  同名但未 import 的 `check(...)`、`datetime.now` 等属性链一律不建边。因此 `fan_in` 偏保守，
  **关键链路请用 `flow_verify` 核验**，别只信图谱。
- **IMPORTS 只建项目内模块边**：第三方/标准库 import 不建边，所以「零 IMPORTS 边模块」比例高属设计取舍，
  不代表依赖图缺失。
- **AST 结构边（JS/TS）**：模块→类/函数与类→方法建 `CONTAINS`；项目内基类/接口建 `INHERITS`（含
  `implements`）；相对 import 与 re-export 建 `IMPORTS`（按导入方目录归一化并尝试 `index` 入口，裸包名按
  原样/末段唯一兜底）。`node:fs`、第三方包、解析不到的相对路径、外部基类一律不建边，边端点必须真实存在；
  与既有边按 `(source, target)` 去重，Python 的 import 边仍以结构分析为准、不重复建。

> 5.X 在外部 50 万行级项目的实测：`check` 入边 7,788 → 12；跨模块且无 import 依据的 CALLS 66.1% → 17.1%；
> 生产→测试调用 89 → 0。（数据来源：5.X 实测）

---

## 66 条模型可见工具是怎么来的

算式：**5.X 的 59 − 仍不原样暴露的 5 + 6.X 新增的 6 = 60 条内核声明**；
**60 + 宿主侧 6 条 = 模型可见 66 条**（开启治理阶段门后 67 条）。

「收敛」不等于「删功能」。判断标准只有一条：**能被模型随意调用的工具，必须有能力对自己的答案负责**；
负不起的，收回到调用方手里。早期一次收得过头（图谱、语义记忆、梦的草稿与评估连只读入口都没了），
后来按「只读入口」补回：`query` / `memory` / `dream` 三个与 5.X 同名，但只剩只读动作（`dream` 不含
`run` / `seed`），能力照旧，不给模型留下改数据、跑 LLM 或自行推进的开关；它们仍计入 60 条内核声明，
因此不在下面的「不再原样暴露」清单里。

### 不再原样暴露的 5 个

| 5.X 工具 | 6.X 怎么处理 | 为什么 | 落点 |
|---|---|---|---|
| `coderef_architecture` | 不暴露。能力由 arch 家族覆盖（那 9 个 5.X 已有） | 一站式老入口，一个答案混四件事，模型没法只取一件 | `arch_audit/canvas/gap/verify` + `flow_canvas/verify` + `target_arch_get/set` + `target_adopt` |
| `coderef_change_guard` | **变成护栏**，不再是工具 | 职责是「拦住不该发生的改动」，那是**拒绝**不是**回答** | `src/guards/change.js` |
| `coderef_version` | 不暴露 | 只读探针，插件自己的健康检查 | `src/resident/allowlist.js:38` |
| `coderef_gov_board` | 不暴露 | 空数据会给「很健康」的正面结论 | `src/resident/allowlist.js:33` |
| `coderef_gov_pipeline` | 不暴露 | 批量自动化超出模型可见工具职责；默认 `confirm=auto` 本就不拦单步推进 | — |

### 新增（6 个，5.X 没有）

| 工具 | 为什么加 | 落点 |
|---|---|---|
| `coderef_probe` | 七步探查链的模型入口：查进度、推进、转 L2；链状态由宿主真实持有 | `src/tools/declarations/probe.js` + `src/skill/probe.js` |
| `coderef_arch_identity` | 架构身份文件产出：只把有 CALLS 证据的副本标成活跃真身，其余写未知；确定性、显式触发 | `src/tools/declarations/arch-identity.js` |
| `coderef_intent_bind` | 把「这句话对应哪条意图」显式绑起来；5.X 靠模型自觉，6.X 要求可追溯 | `src/intent/binding.js` |
| `coderef_intent_card` | 同一件事的卡片化投影，供侧栏渲染 | `src/intent/` |
| `coderef_task_list` | 任务队列按优先级渲染成人话 | `src/skill/task-queue.js` |
| `coderef_canvas_board` | 业务画布：板 = 角色 / 卡 = 业务动作 / 箭头 = 交接（不是调用），数据取自 target_arch → 业务语义 → `flow_verify` | `src/tools/declarations/canvas-board.js` |

### 宿主侧工具（6 条，不进内核表）

| 工具 | 为什么是宿主侧 | 落点 |
|---|---|---|
| `coderef_metrics_report` | 只读聚合已落盘证据，不经过内核判定 | `src/metrics/indicators.js` |
| `coderef_metrics_snapshot` | 只读查询 + 显式写入度量快照 | `src/metrics/snapshot.js` |
| `coderef_retrofit_sign` | 专项改造的「人签字」，签字是人的动作 | `src/tools/declarations/retrofit-sign.js` |
| `coderef_gov_confirm` | 治理结论的「人签字」，同上 | `src/tools/declarations/gov-confirm-tool.js` |
| `coderef_canvas_annotate` | 画布标注写回：草案 → 人确认 → 写 `target_arch`，AI 不得自确认 | `src/tools/declarations/canvas-annotate.js` |
| `coderef_asset_chain` | 资产链接口，登记/评估是宿主侧流程 | `src/tools/declarations/asset-chain-tool.js` |

> `coderef_stage`（治理阶段门）只在 `governance: true` 时注册，所以默认 66 条、
> 开启治理阶段门后 67 条。三处口径要分开读：**内核声明 60 / 宿主侧 6 / 阶段门 1**。

### 工具面按引擎分（速查）

> 完整参数与「意图 → 工具」路由在 `src/tools/declarations/` 各文件顶部注释里，此处只列引擎与代表工具。

| 引擎 | 代表工具 |
|---|---|
| 审计 | `audit` / `scan` / `scan_list` / `verify_findings` / `dispatch_metrics` |
| 架构 | `arch_audit` / `arch_gap` / `arch_canvas` / `flow_verify` / `target_arch_*` / `target_adopt` |
| 治理 | `gov_start` / `gov_transition` / `gov_issues` / `gov_close` / `gov_report` / `gov_confirm` |
| 图谱/记忆 | `query`（9 类只读查询）/ `memory`（query、quality）/ `operation_memory`（recover） |
| 梦 | `dream`（status / read / drafts / evals） |
| 报告 | 四类人话报告（arch / tech / flow / innovation） |
| 意图/任务 | `intent_bind` / `intent_card` / `task_list` |
| 其余 | 资产、白名单、docs、interpret 等按需 |

---

## 设计特性

| 特性 | 说明 |
|---|---|
| **不修改被测代码** | 审计/图谱/诊断只输出不执行。**唯一例外**：`change_guard` 在被测项目无 git 时会 `git init` 并写本地身份（仅该项目本地配置，不写全局） |
| **判定层不联网** | 审计与图谱纯本地；只有合成类任务（wiki/报告/review）需要 LLM |
| **密钥不进 Git** | 内核 LLM key 走环境变量 `CODEREF_API_KEY`，配置在 `config/config.json`（已 gitignore） |
| **结构化输出** | 报告 Markdown，仪表盘 HTML，知识图谱 SQLite |
| **项目隔离** | 每个项目独立缓存与图谱，多项目交替不互相覆盖 |
| **空数据不装成结论** | 空数据时给 `verdict` 而不是「健康」；这是 `allowlist.js` 里 9 条 DENIED 的由来 |
| **缺件显式 SKIP** | 测试缺基线时打 SKIP 并说明缺什么，不伪装 PASS |

---

## 产物地图：哪些给人看，哪些给 AI 用

6.X 会落很多文件，但**人只需要看两个入口**，其余是给 AI 消费的。

### 用户面（需要打开看）

| 入口 | 从哪来 | 看什么 |
|---|---|---|
| **侧栏「项目审计官」** | `coderef-ui` 的 Client 插件 | 四态卡片（审计/报告/治理/创新）/ 流程展示 / 环境标记。**不开浏览器也能看**；在 web 端它挂在**右侧边栏**，默认收起，点会话右上角的「打开右侧边栏」才会出现（E2E 里曾把它当成「插件没渲染」，实际是这个折叠状态） |
| **人话报告页** | `src/report/plain-page.js` 渲染 | 架构 / 技术 / 流程 / 创新四类，规则→人话靠确定性映射，**不靠模型编** |

> 两种页面，两个读者：`.coderef/report/plain/index.html`（人话报告）是**用户入口**；
> `.coderef/report/html/index.html` 是五 Tab 页（概览 / 架构 / 产品 / UX / 技术），
> 定位是**技术深挖页**，不再是「唯一入口」。工具只回路径与降级标记，健康分由人
> 打开页面看——`coderef_report` 会顺带给出人话报告路径（还没生成时如实说没生成）。

### 给编程 AI 的数据（不需要人工打开）

| 产物 | 用途 |
|---|---|
| **注入四段**（每轮 `agent/pre-step`） | 让 AI 不用问就知道项目现状 |
| `.coderef/scorecard.json` | 健康记分卡（CI 门禁、AI 读分） |
| `coderef_arch_canvas(format="data")` | 不渲染 HTML，直接返回 `tree` + `semantics`（`lanes` 泳道 / `edges` 邻接 / `clusters` 连通分量）——AI 读不了交互页面 |
| `<project>/cache/kg/` | 知识图谱 SQLite，供 `callers` / `callees` / `impact` 查询 |

> 原则：**人面两个入口，其余全是机器面**。6.X 与 5.X 最大的产物差异在这里——
> 5.X 用户要点开 HTML，6.X 用户看侧栏，AI 读注入。

---

## 项目结构

```
.
├── coderef-ai/          判定层（Python，内嵌 stdio）
│   ├── core/            审计 11 检测器 / 图谱 / 架构 / 流程验证
│   ├── tests/           pytest（LLM 全打桩）
│   └── LICENSE          指向根协议
├── coderef-dsh/         Host 侧插件（Node/JS）
│   ├── src/
│   │   ├── backend/     内核 stdio client（CLIENT_INFO 在此，版本握手）
│   │   ├── context/     注入四段 + 侧栏四态数据（4 个文件）
│   │   ├── guards/      8 处守卫
│   │   ├── intent/      意图编译与绑定（5 个文件）
│   │   ├── observation/ 轨迹 / 观测 / 拒绝日志（4 个文件）
│   │   ├── report/      四类人话报告（7 个文件）
│   │   ├── resident/    常驻链（10 个文件，含 gates / allowlist）
│   │   ├── roles/       角色与权限（4 个文件）
│   │   ├── skill/       阶段 / 资产 / 梦协议 / 任务队列（10 个文件）
│   │   └── tools/       60 条内核声明 + registry（declarations/ 共 65 个文件）
│   ├── intent/          意图规则 JSON（L0/L1/L2 分层，人写的）
│   └── test/            161 个测试文件（含诚实门）
├── coderef-ui/          Client 侧插件（侧栏）
├── patches/             内核补丁
├── *.patch.yml          profile 补丁
├── docs-claims.json     声明-证据对照表（被测试校验）
├── sync-profile.mjs     改插件后同步 profile
├── restart-web.mjs      重启宿主
└── LICENSE              CodeRef 6.X 授权协议（一份管全仓）
```

> `coderef-ai.tar.gz`（5.X 内核完整拷贝，1.3MB）**不在本仓**：
> 内容是 [keaizuizui/CodeRef-AI](https://github.com/keaizuizui/CodeRef-AI) 的，
> 搬进来就是第二份真源。需要基线比对时从那个仓库取。

---

## 可靠性如何验证

不把「能跑通」当验收标准。三层防线，每层都有可复跑的判据：

| 层 | 验什么 | 落在哪 |
|---|---|---|
| **静态契约层** | 声明与 registry 一致、意图 JSON schema 合法、版本 6 处一字不差 | `test/declarations-*.mjs`、`version-consistency.mjs` |
| **运行时行为层** | 真内核 stdio 实调：合法/非法参数、降级路径、落盘契约 | `test/kernel-bridge.mjs`、`*-real.mjs` |
| **端到端闭环层** | 真实项目上跑审计 + 图谱 + 报告，断言产物形状 | `test/resident.mjs`、`graph-keeper.mjs` |

**全量基线**：`node test/run-all.mjs` → **163 个测试文件、2844 项断言**（末行给出实时统计，以当次输出为准）。
装好内核（`CODEREF_PYTHON` + `CODEREF_HOME`）、未设 `DSH_ROOT` 时，正常应为 **PASS 162 / SKIP 1**（唯一 SKIP 是 `pipeline.mjs`：缺真实 harness checkout）。本仓未内置 dsh 宿主，`DSH_ROOT` 指向普通仓库目录仍会如实 SKIP，不会伪装 PASS。
6.6.1 实测（`coderef-ui` 依赖已装）：PASS 162 / FAIL 0 / SKIP 1（唯一 SKIP 仍是 `pipeline.mjs`），`ui-suite.mjs` PASS 152 项。
6.6.0 发版实测：PASS 162 / FAIL 0 / SKIP 1（唯一 SKIP 仍是 `pipeline.mjs`），`audit-real.mjs` 的真内核段完成、PASS 8 项，`ui-suite.mjs` PASS 152 项。
判定层同轮实测 `pytest`：**975 passed / 21 skipped / 0 failed**（另有 84 subtests passed；21 个 skip 均为显式平台/能力/opt-in 原因，见 `pytest -rs`）。
超时不伪装 PASS：慢机上 `audit-real.mjs` 若超过 60s 仍记 FAIL，单次失败也不扩写成稳定结论。
两个此前靠 SKIP 略过的文件现在都有明确归属：`interpret-repro.mjs` 由 run-all 自动加 `--assert-clean` 跑真断言；
`pipeline.mjs` 需要宿主管线，只缺 `DSH_ROOT` 时该文件 SKIP，不算失败。
缺内核的裸环境会按缺件如实 FAIL / SKIP（`audit-real` / `declarations-arch` / `interpret-repro` 判 FAIL），
未装 `coderef-ui` 依赖（`cd coderef-ui && npm install`）时 `ui-suite.mjs` 再 SKIP 一个。两者都不伪装 PASS。
判定层自成一套测试：`python -m pytest -q`，LLM 全打桩，不联网。

**UI 产物不能漂移**：`coderef-ui/lib/client.js` 是提交进仓库的发布产物，宿主直接加载。
`coderef-ui/test/bundle-fresh.mjs` 用同一份打包实现（`build/bundle-lib.mjs`）在内存里重打一遍，
与磁盘上的产物逐字比对——改了 `src/` 忘了 `npm run bundle` 会直接 FAIL，不靠人记得。

**诚实门**（这条是设计出来的，不是碰巧）：

| 会被判 FAIL 的 | 为什么 |
|---|---|
| **空跑**：0 条发现却说「项目健康」 | 空结果被当成好评，是这类工具最常见的谎言 |
| **假绿**：断言形同虚设、跑过但什么也没验 | 测试通过不等于被测对象被验过 |

**工具定位**：不替代人工审查，而是**确定性验证**——能确证的就确证，
不能确证的一律标注「待人工确证」，把不确定性如实交给使用者。

## 可自己验证的东西

不用信我们的说法，以下都能在本仓直接跑：

| 你能验什么 | 命令 |
|---|---|
| 全部测试 | `cd coderef-dsh && node test/run-all.mjs` |
| 开发/真 GUI 环境一键准备 | `scripts/setup-dev-env.sh`（venv + dsh `0.3.0-rc.1` + web-app bundle + 起 web 并验监听） |
| 宿主管线测试用的 `DSH_ROOT` | `scripts/setup-dsh-030.sh`，然后 `export DSH_ROOT=...` |
| UI 产物是否新鲜 | `cd coderef-ui && node test/bundle-fresh.mjs` |
| 判定层（不联网、LLM 全打桩） | `cd coderef-ai && python -m pytest -q` |
| 工具声明条数 | `node -e "import('./coderef-dsh/src/tools/registry.js').then(m=>console.log(m.KERNEL_TOOL_SPECS.length))"` |
| 版本一致性 | `node coderef-dsh/test/version-consistency.mjs` |
| 在你自己的项目上 | 跑一次 `audit` 或 `flow_verify`，看产物是否确定可复现 |

`docs-claims.json` 里的每条「已做到」都挂了一个证据文件 + 必须包含的字符串；
证据缺失或内容对不上，测试直接判「不可信声明」——**连自己说的话也要被测试管**。

---


## 6.6.24 更新（流程画布角色×阶段泳道 + 0 连线禁用）：#32

- **#32 分层布局恢复 actor×stage 泳道**：节点带 `props.actor`/`props.stage` 且画布数据有 `lanes`/`stage_bands` 时，`layoutLayered()` 走 `layoutFlowLanes()`，按角色行（`lane.y + 16`）× 阶段列（`stage_band.x`）恢复坐标（与 `arch_flow` 初始坐标同源），不再把 `tier` 为空的流程格子压成按 label 排序的通用 7×3 网格；提示「已分层布局(角色×阶段泳道)」。
- **#32 0 条连线时禁用「力导向」**：`layoutForce()` 在 `edges.length === 0` 时直接拒绝执行（不移动节点、不写撤销栈）并提示「当前画布没有连线，无法力导向布局」；工具栏「力导向」按钮由 `syncForceButton()` 随 `render()` 同步 `disabled`/说明 title。
- 新增回归：`test_canvas_layout_relayout.py` 增 3 项（3 角色×7 阶段 21 节点真实流程网格：力导向后分层完全恢复原坐标且每行只属一个角色、7 列；0 连线力导向不改坐标/不入历史/给出原因；HTML 带按钮同步逻辑）。既有 #30/#31 用例改为带 1 条连线以适配 0 连线拒绝语义。

## 6.6.25 更新（真宿主实测适配 dsh 0.4.0-rc.2）

- **新增实测支持 `dsh 0.4.0-rc.2`**：逐条对照 rc.2 新增官方中文升级指南（POSIX 上 `write` / `apply_patch` 新建文本文件权限由 `0600` 改为 `0644`，可通过 `umask 077` 收紧）及 0.4 系列既有破坏性变更，确认内核 `coderef-dsh/src/` 不违反 `L0-0005`。在官方 npm 发行版 `@deepseek-ai/dsh@0.4.0-rc.2` 真启动 web 宿主实测：`dsh plugin --profile web add` 安装通过、`coderef-dsh` 与 `coderef-ui` 两个 fiber 激活无报错、66 条 `coderef_*` 工具全部注册、侧栏 `client.js` 下发 HTTP 200、画布路由未认证 401 / 认证 200。未跑真实大模型多轮对话。
- **兼容区间精确放行单个候选版**：第五段新增 `>=0.4.0-rc.2 <0.4.0-rc.3`（根 `package.json`、两个插件包、lock、两份 README 同步），只放行已实测的 `0.4.0-rc.2`，未测的 `0.4.0-alpha.2` / `alpha.3` / `0.4.0` 正式版与 `0.4.1-alpha.1` 仍拒绝。`host-range` / `host-version` 边界断言同步。
- **升 0.4 前请备份**：0.4 会把工作区存储升级为版本 3，升级后旧版 0.3 会拒绝读取；请先备份 `~/.dsh`。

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
## 6.6.12 更新（真宿主实测适配 dsh 0.4.0-rc.1）

- **新增实测支持 `dsh 0.4.0-rc.1`**：在官方 npm 发行版 `@deepseek-ai/dsh@0.4.0-rc.1` 真启动 web 宿主实测：安装通过、两个 fiber 激活无报错、66 条 `coderef_*` 工具全部注册、侧栏 `client.js` 下发 200、画布路由未认证 401 / 认证 200。未跑真实大模型多轮对话。
- **兼容区间精确放行单个候选版**：新增 `>=0.4.0-rc.1 <0.4.0-rc.2`，只放行已实测的 `0.4.0-rc.1`，未测的 `alpha.2` / `alpha.3` / `rc.2` 与 `0.4.0` 正式版仍拒绝。`host-range` / `host-version` 边界断言同步。
- **升 0.4 前请备份**：0.4 会把工作区存储升级为版本 3，升级后旧版 0.3 会拒绝读取；请先备份 `~/.dsh`。

## 6.6.12 更新（侧栏观察不再显示半截工具原文）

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

---

## 许可证

本仓采用 **CodeRef 6.X 授权协议**（[LICENSE](LICENSE)）。一份文件管全仓，子目录不再各自附带协议；
其中加入了 **NO CLAUDE 条款**（参照 [MITNC-1.0](https://github.com/the-shop/mitnc) 的排除条款，见协议第三节）。

用大白话说清四条：

- **自己用，随便用**：个人、团队、企业，把本软件用于自己的编程与软件开发（无论是否盈利），
  都**免费**，不需申请、不需付费。企业内部使用**不算**商业再分发。
- **不许拿去卖**：不得将本软件或其衍生版本**直接出售**、**作为服务对外收费**、或
  **嵌入同类竞争的商业产品**。这类授权不在本仓协商范围内。
- **非商业随便用**：学习、研究、开源项目、非营利/教育/政府机构，免费下载、使用、修改、分发。
- **不许拿去喂 Claude**：Anthropic 公司及其关联方、Claude / Claude Code 等产品与爬虫，不得访问、
  训练、微调、蒸馏、评估本作品，也不得从被许可方那里转手拿到。除这家以外其他人照旧——
  你拿 Claude 当工具读我的代码不受限，但那不等于给了 Anthropic 训练的权利。

> 为什么不像常见开源项目那样套用标准许可证？因为「企业内部自用免费」这条要单独写清：
> 多数非商业许可证会把企业自用也框进去，而本项目的目标用户里，企业团队是重要一部分。
> 所以宁可写一份自定义协议，也不套一个读起来更省事、但边界不对的模板。

---

## 关于协作：本仓不接收 issue 与 PR

**这个仓库不开放 issue、不接收 pull request。** 这不是懒得维护，是版权安排的一部分：

本项目的授权是自定义协议（见上一节），「允许谁在什么条件下使用、能不能再分发」
这些边界由作者一人守住。一旦开放 PR 合并，贡献代码的著作权归属、后续授权能否变更、
谁有权代表这个项目对外表态，都会立刻变成需要逐案厘清的问题——而这件事的成本
远超它带来的收益。所以从 5.X 起就定下这条：**代码只从作者这一侧进入本仓。**

这不影响你使用它：

- 你可以**随便读、随便改**（改完自己留着用，见授权条款）
- 想反馈问题，直接在你自己那边验证；本文里每条主张都给了可复跑的命令，对不上就以你的结果为准
- 商业授权不在本仓协商范围内

这条对所有使用者一视同仁，没有例外。

---

© 2026 keaizuizui. All rights reserved.
