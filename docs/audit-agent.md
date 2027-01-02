# 面向多 Agent 团队的代码审计方案

> 适用版本：CodeRef 6.6.33（tag `v6.6.33`）｜宿主：DeepSeek Harness（dsh）｜Node 24 + Python 3.10+
>
> 这是一份可以直接照做的公开配方：装好 dsh 与 CodeRef 6.6.33 的两个插件，把审计拆成
> **审计员执行、独立复核员盲审、协调器判定、人工确认**四段，全程只读。文中的版本、
> 工具名与配置项都以本仓 6.6.33 的实际代码为准（§9 补充面向团队插件/Host 的机器接口与边界）。

## 0. 一句话说清

我们提供一个面向多 Agent 团队的代码审计方案：**审计员跑确定性检查并交出证据，
独立复核员只看证据和复现命令做盲审，协调器判断要不要改代码并问人，最后由人确认**。

这条链路**只读**：跑 `coderef_*` 工具、取证据、写结论，不修改被审计项目的代码。
确实需要改代码时，由人决定另开修复任务；修复不在本流程里自动发生。

CodeRef 6.6.33 在 dsh 里注册 **66 条模型可见工具**（60 条内核声明 + 6 条宿主侧工具），
开启治理阶段门后 67 条。审计、图谱、架构诊断、流程验证、论断核验都是纯静态、可复现的；
模型只负责把确定性结论翻成人话，不负责判断代码好不好。

---

## 1. 安装

### 1.1 前置条件

| 项 | 要求 |
|---|---|
| Node | **24**（dsh 0.3 要求 `^24.22.3 \|\| >=26.13.1`，Node 22 不在支持区间） |
| Python | **3.10+**（判定层 `coderef-ai`） |
| dsh | 一份可运行的 DeepSeek Harness。`coderef-dsh` 与 `coderef-ui` 的 `engines.dsh` 都是 `>=0.2.3 <0.3.0-0 \|\| >=0.3.0-rc.1 <0.4.0-0 \|\| >=0.4.0-alpha.1 <0.4.0-alpha.2 \|\| >=0.4.0-rc.1 <0.4.0-rc.2 \|\| >=0.4.0-rc.2 <0.4.0-rc.3`；仓库实测过 `0.3.0-rc.2` / `0.3.0-rc.3` / `0.4.0-alpha.1` / `0.4.0-rc.1` / `0.4.0-rc.2` |
| CodeRef | 本仓 6.6.33（`coderef-dsh` + `coderef-ui` + `coderef-ai`） |

本仓是 dsh 的**树外插件**，不包含宿主，也不修改宿主 `packages/`。

### 1.2 把两个插件装进 profile

```bash
# 路径换成你的实际 checkout 目录
dsh plugin --profile web add "file:/你的路径/Coderef-Dsh/coderef-dsh"
dsh plugin --profile web add "file:/你的路径/Coderef-Dsh/coderef-ui"
```

> `file:` 安装是**复制**，不是链接。改完插件源码后要 `remove` 再 `add`，否则跑的是旧副本。
>
> 全新 profile 只装这两个插件时，可能缺 `@deepseek-ai/dsh-web-app` 这一层，
> `dsh web` 会不报错也不监听。仓库根目录的 `scripts/setup-dev-env.sh` 会补上这一层，
> 并在 60 秒内验证端口是否真的监听；第一次搭环境建议直接用它。

### 1.3 指定判定层

插件通过环境变量找内核，不写死路径：

```bash
export CODEREF_HOME=/你的路径/Coderef-Dsh/coderef-ai   # 含 core/mcp_server.py 的判定层目录
export CODEREF_PYTHON=/你的路径/venv/bin/python        # 装了内核依赖的解释器
export CODEREF_AUTO_SETUP=0                            # 可选：关掉内核自动往被测项目写 AGENTS.md
```

`CODEREF_HOME` 指向判定层源码，**不要**指向被审计项目。发布包里自带内嵌快照
`vendor/coderef-ai`；从源码目录 `file:` 安装时，插件会依次查找包内快照、包内
`coderef-ai`、仓库同级 `coderef-ai`，都找不到才要求你显式设置 `CODEREF_HOME`。

### 1.4 profile 配置

在 dsh 的 profile 配置里找到 `coderef-dsh` 这一段：

```yaml
# ~/.dsh/profiles/<profile>/cordis.patch.yml
coderef-dsh:
  confirm: auto       # 治理结论要不要人点头：auto / review / strict
  auditAuto: auto     # 后台要不要自己扫：auto（检测到变化扫增量）/ manual
```

第一次用可以先保持默认：

- `auditAuto: auto` 只在检测到代码变化时扫**增量**，不动就不跑，不消耗 LLM 额度；
- `confirm: review` 想当「必须等人签字」用时，要另外配 `roles` 映射；
  没配 `roles` 时它认不出谁是「人」，实际等同 `auto`（这是已知边界，见第 6 节）。

### 1.5 启动与第一次自检

最省事的路径是仓库根目录的一键脚本：

```bash
PROFILE=web scripts/setup-dev-env.sh
```

它会建 Python venv、装 dsh、装两个插件、补 web-app bundle、启动 web 并验证监听，
最后打印带一次性 token 的访问地址（脚本的 profile 默认是 `clean`，用 `PROFILE=web`
可以对齐上面手动安装的 `web` profile）。也可以按你平时的 dsh 启动方式加载 `web` profile。

装完不用先学工具。开一次对话，回合结束后侧栏会出现审计/报告/治理/创新四态卡片；
再问一句「现在项目怎么样」，它应该用已经跑完的结论回答，而不是临时去查。

想单独验证插件和判定层：

```bash
cd coderef-dsh && node test/run-all.mjs
cd coderef-ai  && python -m pytest -q
```

技能包不是必装项；需要让 dsh 在项目里发现 CodeRef 的说明书时，再跑：

```bash
cd coderef-dsh && node scripts/install-skills.mjs --check
```

---

## 2. 角色与职责

| 角色 | 拿到什么 | 交出什么 | 明确不做 |
|---|---|---|---|
| **审计员** | 项目根、审计范围、上一轮基线 | 证据包（文件/行号/规则/复现命令）与三分类 | 不改代码，不自己宣布「通过」 |
| **盲复核员** | 只有证据包和复现命令 | `PASS` / `FAIL` / `BLOCKED` | 不看审计员结论，不猜，不提修复方案 |
| **协调器** | 证据包、复核结论、人工意见 | 是否改代码的建议、可公开回帖的草稿 | 不自动派单，不替人拍板 |
| **人工确认** | 上面三份材料 | 最终决定：接受 / 打回 / 只公开一部分 | 不把签字责任交给 Agent |

### 2.1 审计员

审计员只调用 `coderef_*` 工具和只读命令。每条结论必须带三样东西：

1. **文件与行号**（例如 `src/api/users.py:42`）；
2. **规则标识**（例如 `AGENT-SEC-SECRET`、`IRON-SEC-02`，以工具实际返回为准）；
3. **复现命令**（例如 `coderef_scan(tool="sca")`，或一条只读的 `grep`/`node` 命令）。

每条发现只能归入三类之一：

| 分类 | 判定标准 | 写法 |
|---|---|---|
| **已修** | 上一轮基线里有、本轮已消失，或能指到修复提交/代码行 | 写清基线来源与消失证据 |
| **已知边界** | 命中第 6 节列出的公开边界，且能说明为什么不是新问题 | 引用边界条目，不夸大 |
| **新问题** | 既不是已修，也不是已知边界 | 按 `blocker` / `critical` / `high` / `medium` / `low` / `info` 排序 |

两条纪律：

- **0 条发现不等于健康**。只有在工具明确返回 `status=completed`、且扫描确实跑过时，
  「0 条」才是结论；空数据、建图失败、结果落盘读不回，都必须如实写成「未覆盖/无法判断」。
- **单维度扫描不等于全量审计**。`coderef_scan` 只回答一个维度，不能拿它替代 `coderef_audit`。

**给盲复核员的证据包只含客观事实字段**，方便逐条复跑；`class`（已修 / 已知边界 / 新问题）、`severity` 的理由与修复建议另存「审计员记录」，**不进证据包**：

| 字段 | 内容 |
|---|---|
| `scope` | 审计的目录/模块范围 |
| `baseline` | 上一轮基线（提交、时间或报告路径） |
| `tool` | 实际调用的工具名与关键参数 |
| `file` / `line` | 证据位置 |
| `rule` | 规则标识 |
| `sha256` | 被引用文件的当前内容指纹（`evidence-fingerprint.js` 口径），文件一变即判过期 |
| `sink_token` | 原始输出声明的汇记号（如 `read_text` / `unlinkSync`），供确定性复验 |
| `repro` | 一条可独立复跑的只读命令（复算指纹并打印证据行） |
| `raw` | 工具原始输出的关键片段，不贴整份报告 |

大结果会被协议层以 spill 信封 `{note,file_path,chars}` 落盘：**必须先读回载荷再判断**，不能把信封里的 `status=undefined` 误报成「0 条」或「扫描失败」。

### 2.2 盲复核员

盲复核员拿到的版本**只含事实**：文件、行号、规则、复现命令、原始输出片段。
审计员的分类、严重度理由和修复建议都不给复核员，避免先入为主。

复核员只回三个结论：

| 结论 | 含义 | 下一步 |
|---|---|---|
| `PASS` | 证据可复现，事实成立，证据链完整 | 进入协调器判定 |
| `FAIL` | 命令跑不通、行号对不上、证据缺失或与事实不符 | 打回分诊，由审计员补证或重跑 |
| `BLOCKED` | 环境缺件（如没有知识图谱、没有依赖），无法判断 | 交人工确认，决定补环境还是终止 |

复核员不修代码、不提修复方案、不和审计员讨论结论；`FAIL` 直接打回，不辩论。

「盲」靠**物理隔离**保证：证据包与审计员记录分成两份文件落盘，复核程序只读前者。把分类和证据写在同一份文件里、只靠一句「请不要看结论」不算盲。

### 2.3 协调器

协调器把证据包、复核结论和人工意见放在一起，回答三个问题：

1. 这批发现里，哪些需要改代码，哪些只需记录？
2. 需要改的话，是否已经得到人的明确同意？
3. 哪些内容可以公开回帖？

协调器**不自动派单**。要改代码，必须先向人提问并拿到明确答复，再另开修复任务；
修复任务不在这条只读审计链路里执行。协调器也不替人签字，不把 `FAIL` 压成 `PASS`。

### 2.4 人工确认

人看三样东西：证据包、复核结论、协调器建议。最终决定只有三种：

- **接受**：按建议记录或另开修复任务；
- **打回**：补证、重跑或缩小范围；
- **只公开一部分**：指定哪些结论可以对外回帖。

公开披露的边界由人负责。签字是人的动作，Agent 不代签。

---

## 3. 分诊 Flow 规格

### 3.1 状态机

```text
[手动触发]
    │
    ▼
  分诊 ◄──────── FAIL ────────┐
    │                          │
    ▼                          │
 盲复核 ──────────────────────┘
    │ PASS / BLOCKED
    ▼
  判定
    │
    ▼
 人工确认
    │
    ▼
  回帖
```

### 3.2 各状态

| 状态 | 执行者 | 输入 | 退出条件 | 失败/退回 |
|---|---|---|---|---|
| **分诊** | 审计员 | 项目根、审计范围、基线 | 证据包齐备，每条发现已分类 | 证据缺失 → 自己补证后重跑 |
| **盲复核** | 盲复核员 | 只有证据包事实 + 复现命令 | 给出 `PASS` / `FAIL` / `BLOCKED` | `FAIL` → 打回分诊；`BLOCKED` → 交人工确认 |
| **判定** | 协调器 | 证据包 + 复核结论（+ 已有的人工意见） | 是否改代码的建议 + 可公开回帖草稿 | 证据不足 → 退回分诊 |
| **人工确认** | 人 | 上面三份材料 | 接受 / 打回 / 只公开一部分 | 打回 → 回到分诊或判定 |
| **回帖** | 协调器或人 | 人工确认后的公开内容 | 只发布公开可披露内容 | 涉及内部信息 → 删除后再发 |

### 3.3 触发方式

本流程默认**手动触发**：人发一条消息让 Agent 按本配方跑一轮分诊，或由人启动一次审计。
触发入口（文件卡 / `POST /trigger`）只能发起单次 `audit` / `governance` / `dream` / `recover`
动作，**不会自动把四个角色串起来**；编排仍由人或外部协调器负责。事件与触发接口默认全关，
需要在环境变量里显式开启，详见 `coderef-dsh/README.md` 的「事件出口与外部触发」一节。

**全量 `coderef_audit` 是异步长任务**：调用先返回 `status=running` 与 `task_id`，须在**同一个内核会话**里用
`coderef_task_status` 轮询（任务表在内核进程内存里，换个进程会报「不存在: <task_id>」）。
实测对 429 文件 / 158423 行的快照轮询 5 分钟仅到 5/14 阶段；超时未完要如实记 `running`，
不得写成「0 条」或「已完成」。要快速拿到可复跑证据时，可改用单维度 `coderef_scan` 并明写「不等于全量审计」。

如果你挂的是平台提供的 GitHub 触发器，注意：**它只认 PR 事件，Issue 事件不支持**。
Issue 场景请手动发起本流程，不要指望 Issue 事件自动触发。

### 3.4 回帖纪律

回帖只写**公开可披露**的内容：

- 可以写：问题现象、受影响文件/行号、规则标识、复现命令、修复建议的公开部分；
- 不要写：内部评测报告、截图、密钥/token、内部 Agent ID/任务 ID、未公开的内部规则原文、
  以及任何会暴露内部环境或人员的信息。

拿不准时，先给人工确认，不要直接发。

### 3.5 编排的取舍（三条最小规则）

来自 agy-staff `lead` 编排的实践（DESIGN.md §10），只取规则，不改上面的角色与流程：

- **小任务不编排**：只改一个文件、一句话就能说清验收标准的事，直接做；不要为了走流程而走流程。
- **一个改动连同验证，一次交接**：不要把同一处改动拆成「实现 → 测试 → 评审」三次交接；一次交出去、一次收回来。
- **交出去时就写清什么算完成**：要求可验收的产物——研究给来源与未确认项，实现给改动与验证，评审给位置与证据。收回来才有「能不能接受」的判断依据。

---

## 4. 五个用法

以下 prompt 都可以直接复制。工具名已按 `coderef-dsh/src/tools/declarations/` 的实际声明核对。

### 4.1 首次全量审计

用 `coderef_audit` 的 `strategy="full"` 强制全量重扫，适合新项目或基线损坏时。

> 对当前项目做一次全量静态审计：调用 `coderef_audit(strategy="full")`，按严重级别汇总，并给出报告路径和读取明细的分页方法。

### 4.2 增量复查

用 `coderef_audit` 的 `strategy="incr"` 只算变更影响闭包，适合每次改动后复查。

> 对上次基线以来的改动做增量复查：调用 `coderef_audit(strategy="incr")`，只报新增或仍未修的问题，并注明本轮基线。

### 4.3 画布

业务画布用 `coderef_canvas_board`；架构画布用 `coderef_arch_canvas`（需要给 AI 读数据时加
`format="data"`）。没有 `target_arch` 时，业务画布会退化为启发式草案并在页面上明写。

> 用 `coderef_canvas_board` 画当前项目的业务画布：按角色分板，卡是业务动作，箭头是交接；没有 `target_arch` 就明确标注为启发式草案。

### 4.4 论断核验

用 `coderef_verify_findings` 核验一条断言里的引用是否真实存在。它只核引用，不核语义；
`partially_confirmed`、`file_exists_only`、`unverifiable` 都不是「已证实」。

> 用 `coderef_verify_findings` 核验这条论断：『用户输入被直接拼进 SQL 查询』，逐条给出引用是否存在；无法核验就写无法核验，不要推断。

### 4.5 架构诊断

先用 `coderef_arch_audit` 看四类症状（循环依赖、上帝模块、分层违例、异常规模）和健康度，
再用 `coderef_arch_gap` 对比目标架构。`coderef_arch_gap` 需要项目已经设置 `target_arch`。

> 先跑 `coderef_arch_audit` 给出四类症状、环类型和调用/导入边数，再用 `coderef_arch_gap` 对比 `target_arch` 给出差距清单。

---

## 5. push 前检查清单

每次 push 到 `main` 前，按改动范围跑一组**只读**检查。默认从第一行开始：

| 改动范围 | 必跑 | 说明 |
|---|---|---|
| **默认** | `coderef_audit` + `coderef_scan(tool="sca")` | 全量/增量审计 + 依赖 CVE（SCA） |
| 改到**架构/分层** | 加 `coderef_arch_audit` + `coderef_arch_gap` | 看环、上帝模块、分层违例与目标架构差距 |
| 改到**流程/Skill** | 加 `coderef_flow_verify` + `coderef_arch_verify` | 验证调用链步骤与重构后的架构对齐度 |
| 改到**治理/意图** | 加 `coderef_gov_issues` | 查治理台账在途项；需已立项 |

规则：

1. 出现**新增** `blocker` 或 `critical`，停下来说明，不带着新增严重问题 push。
2. 工具返回 `blocked`、`SKIP`、「无法核验」时，不要当成通过；把缺失条件和下一步写清楚。
3. 审计结论留在任务或内部记录里，不提交进公开仓；需要公开的只保留可披露部分。
4. 架构类检查依赖知识图谱；图谱没有调用边/导入边时，`coderef_arch_audit` 会拒绝给健康度，
   这是设计行为，不是「架构满分」。

---

## 6. 边界

### 6.1 平台边界

- **没有唤醒通道**：当前（6.6.33）的事件出口（`events.jsonl` + 签名 webhook）和触发入口是推送闭环，
  但**事件不能叫醒空闲 Agent**。后台命令 30 秒/300 秒会按时退出（exit 0），却不会起新回合；
  实际只有两种继续方式：前台值守（在一个回合内连续跑）或人再发一条消息。
  真自动起回合要接平台原生事件调度或外部 supervisor，当前未内置。
- **6.X 插件层不提供 MCP 出口**：不要再找由插件暴露的 MCP server 或监听端口。工具由 dsh 插件注册，
  模型可见 66 条，治理阶段门开启 67 条；5.X 的 MCP 配置不适用于 6.X。
  （**内核层**仍自带 stdio MCP —— `python -m core.mcp_server` —— 供程序化/团队接入，见 §9/§10；两者不矛盾：
  插件本身不走 MCP 交付，内核的 stdio MCP 是内部/机器接口。）
- **常驻扫描单项目根**：插件按 profile 的 `projectRoot`（默认启动时的 `cwd`）观察一个项目，
  一个 profile 同时只盯一个根。多项目请分 profile / 多开宿主。画布清单支持多工作区，
  但常驻扫描不会因此同时盯多个根。
- **`/tmp` 不是产品运行时**：不要把插件、判定层或项目根放在 `/tmp`。容器/沙箱重启即丢，
  `file:` 安装又是复制。用持久工作目录；运行时产物落 `<projectRoot>/.coderef/`（已在
  `.gitignore`）。

### 6.2 公开的已知边界

以下是 6.6.33 公开 README 里可披露的边界，写审计结论时按这些口径判断：

- **TS 自定义路由工厂可能漏登**：只认已知路由构造/绑定，自定义工厂返回的注册器可能不进图。
- **匿名回调里的局部箭头不入图**：如 `arr.map(x => …)`；命名箭头和对象属性箭头会入图。
- **跨模块污点范围有限**：只覆盖模块级函数，方法调用点不建摘要；JS/TS 路径污点是行级轻量分析，
  不做跨文件解析。
- **合并后的 `locations` 只留代表项**：完整数量看 `count` 与 `detail` 里的「其余 N 处未逐条列出」。
- **`docs` 默认进忽略集**：把 Sphinx 扩展（`docs/conf.py`、`docs/_ext/*.py`）当产品代码的项目，
  这部分默认不扫；可用 `CODEREF_SCAN_IGNORE_DIRS` 覆盖忽略集后纳入。
- **范围约束的依赖进「未覆盖」清单**：`>=1.2`、`~=1.4` 这类无法精确比较的版本只报
  「未覆盖 / 无法比较」，不查 OSV；这不等于该依赖没有已知漏洞。
- **画布业务语义仍需人写**：没有 `target_arch` 时是启发式草案，页面会明写「不是业务方确认」；
  业务动作候选也全部标「待确认」，不写入 `target_arch`。
- **`review` 未配 `roles` 时等同 `auto`**：宿主认不出谁是「人」，只能放行；`strict` 在同条件下
  会拒绝所有推进。真「必须等人」的硬闸要接宿主审批，尚未做。
- **spill 信封读不回时 fail-closed**：大结果落盘为 `{note,file_path,chars}`，读不回时工具会如实说
  「已落盘但读不回」并给路径，不猜内容；看到这句话要查权限/路径，不能当 0 条。
- **事件投递没有 mTLS**：webhook 用 HMAC-SHA256 签名，但传输层没有 mTLS；跨公网投递要自己加
  TLS 终止/反向代理。配了 webhook 地址却没配 secret 时会拒绝投递。

另外两条使用口径：

- **0 条发现不是健康**：空数据、建图失败、扫描没跑成，都不能读成「没问题」。
- **架构健康度依赖边**：调用边和导入边都为 0 时，内核仍可能给出「优秀」，那是建图失败的样子；
  `coderef_arch_audit` 会在零边时拒绝输出结论。

---

## 7. 不放什么

这份配方和基于它的回帖，都不放：

- 内部评测报告、内部设计文档；
- 截图（尤其是带路径、账号、token、内部页面的截图）；
- 密钥、token、Cookie、登录态；
- 团队内部规则原文；
- 内部 Agent ID、任务 ID、会话 ID；
- 任何未公开的环境地址或人员信息。

需要留档的内容放内部归档，不进公开仓；对外只写公开可披露的部分。

## 8. 实跑记录（6.6.8 四段配方验证）

在一份 CodeRef 6.6.8 完整代码快照（429 文件 / 158423 行，只读）上完整跑过一轮，产物分七份留档：
`01-auditor-notes.md`（审计员分类与理由）、`01-evidence-pack.json`（仅事实，供盲复核）、
`02-blind-review.json` / `.md`（盲复核）、`03-coordinator.md`（协调器三问与公开草稿）、
`04-human-confirmation.md`（人工确认栏，留空）、`05-run-findings.md`（坑位清单）。

- 全量 `coderef_audit` 5 分钟仅到 5/14 阶段；改用单维度 `coderef_scan(tool="agent")`，56.5 秒完成，43 条发现（high 9）。
- 抽样 3 条不同文件的 `AGENT-SEC-PT` 发现，证据包带 `sha256` 与 `sink_token`；盲复核仅读证据包并逐条执行 `repro`，**3 条全 PASS**（指纹一致、行号存在、汇记号命中）。
- 协调器判定「本轮只记录、不自动改代码」，人工确认栏留空——事实成立不等于必须修复，也不等于有人同意修改。
- 跑通暴露的 5 处坑位已回写进 2.1、2.2、3.3 节与 `05-run-findings.md`：异步长任务跨进程丢任务表、spill 信封需读回载荷、盲复核需物理隔离、证据包需带内容指纹、PASS 不等于修复指令。

---

## 9. 团队级机器接口与接入边界（6.6.33 核对）

面向团队插件 / Host 的只读接入契约。模型侧配方见 §1–§6；本节给机器调用方核对“有什么、没有什么、字段怎么映射”。

### 9.1 可用机器入口

- **工具 schema 真源**：`coderef-ai/core/tools_manifest.py`（静态 JSON Schema，可用内核 MCP `tools/list` 读取）。**没有**独立的“审计 CLI 输出 JSON”入口，也没有所有工具共用的 `schemaVersion` 字段。
- **内核 MCP stdio（非模型渲染的原始口径）**：`python -m core.mcp_server`（console script `coderef-mcp`），JSON-RPC `tools/call` 返回 `result.content[0].text`（多数工具是 JSON 字符串）。Host/团队插件可直接程序化调用；**不建议解析插件工具层给模型看的渲染文本**（插件层会做断言/摘要/人话重排）。
- **插件只读 HTTP（6.6.29+）**：`GET /plugin/coderef/artifacts?session=<id>` 汇总 8 类真实产物（人话报告 / 审计发现 / Wiki / 画布 / 知识图谱与架构 / 操作记忆与梦 / 意图规则 / 治理台账），每项 `{id,title,summary,status,source,coverage,updatedAt,path?,relativePath?,meta?,items?,actions?}`。`missing` 才是未生成；存在但读不了 / 坏 JSON / 截断 / 越界跳过 = `partial`，不编数字。画布清单 `GET /plugin/coderef/canvases` + SSE `.../events`；配置 `GET/POST /plugin/coderef/config`（需宿主鉴权，只接受 GET/HEAD 的路由对写方法返回 405）。
- **落盘产物（可直接读）**：`.coderef/audit_findings_*.json`（取最新；数组或 `{findings:[...]}`）、`scorecard.json`、`report/plain/index.{html,md}`、`report/html/index.html`、`canvas/*.html`、`arch/identity.json`、`index/coderef_kg_*.db`、`governance.db`、`gov_board.html`、`dsh/memory-episodes.jsonl`、`dream/DREAM.md`、`docs/wiki/**`、`intent/*.json`。
- **spill 信封**：内核 `_ok()` 在结果 JSON 超过阈值时写入 `coderef-ai/cache/mcp_out/result_<md5>.json`，返回 `{note,file_path,chars}`（**不含 sha256**，需自行对读回文件哈希）。必须先读回 `file_path` 的载荷再判定，不能把信封当空结果/失败；部分工具返回可能带 `degraded` 数组。
- **官方推荐**：新跑扫描用内核 MCP `tools/call`（或宿主插件 backend）；读既有结果用 artifacts 路由或直接读 `.coderef` 产物。MCP 没有 CLI 退出码，错误用 JSON `status/error` 表达。

### 9.2 0 findings 与完整性判定

只有工具 `status=completed` 且 artifacts 项 `status=ready` / coverage `full` 时，空 findings 才能当“0 条”。以下都不能当“没问题”：`missing` / `not_run` / `partial` / `failed` / `blocked` / `cancelled` / `timeout`、spill 未读回、坏 JSON、截断、越界跳过。原始 audit JSON 本身**没有**统一的 `completeness` 字段，团队需结合 artifacts 的 status/meta 或自行判定。

### 9.3 建议字段映射（`coderef.evidence/1` 不是 CodeRef 官方 schema）

| 团队期望字段 | 6.6.33 现状 / 映射 |
|---|---|
| schemaVersion / argsHash / producer | 无统一字段；由团队层自行计算写入 |
| codeRefVersion | 内核 `coderef_version` 工具返回 `version`（零副作用；传 `project_path` 可附带产物新鲜度 `artifacts_report` 与 `consumer_contract`）；插件 `package.json.version` |
| tool / args | 调用方已知（即本次 MCP 调用） |
| projectPath | 请求参数 `project_path` / artifacts 的 `project` |
| commit / treeOid / baseCommit | **原始结果不记录**；CodeRef 扫描当前工作区内容，团队层需自行绑定 git commit/tree 与基线 |
| scope | `.coderef/scope.json` / 调用参数；artifacts meta 有统计范围文本 |
| status | 内核信封 `status`（completed/partial_failed/error 等）/ artifacts `status`（ready/partial/draft/missing） |
| facts/findings | `.coderef/audit_findings_*.json` 的 findings（rule_id/title/severity/file_path/line_number/detail/suggestion 等）；`detail/suggestion` 属理由/修复建议，证据包阶段应剥离到 AuditorRecord |
| rawArtifacts（path/sha256/bytes） | CodeRef 不给统一清单；团队层对选定的原始产物计算 sha256/bytes |
| generatedAt | 文件 mtime 或工具返回中的时间字段（各工具不完全统一） |

### 9.4 EvidencePackage 与 AuditorRecord

- §2.1 已定义事实包字段（scope/baseline/tool/file/line/rule/sha256/sink_token/repro/raw）；**目前没有现成 JSON Schema、生成命令或导出函数**。`coderef-dsh/src/report/evidence-fingerprint.js` 提供只读内容指纹口径（`sha256:<hex>`，确定性纯函数；缺失/越界/读失败如实返回，不冒充未变）。
- 建议由**团队层组装**两个结构：CodeRef 提供 raw artifacts、findings 与 `sha256` 口径；分类（已修/已知边界/新问题）、严重度理由、修复建议只能进 AuditorRecord，与 EvidencePackage 物理分文件、分权限、独立哈希。`repro` 是审计员选定的只读命令；CodeRef 目前不生成固定 repro 模板。spill 或截断必须在读回载荷后写入 completeness（`partial`），不能当完整证据。

### 9.5 多仓、并发、commit 绑定与副作用

- **单项目**：单次调用只接受一个 `project_path`；没有 workspace / 跨仓依赖图。`.coderef/` 与 `docs/wiki/`（如生成）在各项目根下按根隔离；插件 UI/artifacts 路由按当前会话工作区根解析，解析不到退回配置根。
- **多 worktree / 并发**：每个 worktree 是独立根、独立 `.coderef/`；但内核缓存与 spill 在安装级 `coderef-ai/cache` 共享。已有锁：fp-store 跨进程文件锁（6.6.32）、dream 锁、局部缓存锁；**重型审计/图谱/文档没有按仓全局锁**，建议同根重任务串行，或每 worktree 隔离运行；`coderef_docs` 默认 30 分钟预算并支持后台任务取消，其余重型工具由调用方设超时。
- **副作用**：会往项目根写 `.coderef/`（findings/报告/画布/图谱/治理/记忆/设置等）与可选 `docs/wiki/`，并在内核 `cache/` 写缓存/spill。**没有完整只读模式**（“只读”指不改业务源码 + 只读路由/工具）；团队可在隔离 worktree/副本运行，或把 `.coderef/`、`docs/wiki/` 当运行产物。
- **commit / diff / 增量**：没有 commit/tree/base 绑定，没有 first-class “只审 diff/变更范围”参数；增量只是内部缓存与新鲜度快报，不是稳定的 commit 级增量契约。团队采用“逐仓取证 + 用户声明 RepoDependency 触发依赖仓复跑/契约检查”与 CodeRef 当前边界一致，不冲突；未来 workspace 级契约另行约定。

### 9.6 审计官数据与深链

- 四态卡片 / 观察 / 报告**没有公开只读 JSON 或事件接口**；稳定数据来源是 §9.1 的 artifacts 路由与落盘产物（report/plain、audit_findings、scorecard、wiki、canvas 等）。不要抓 HTML/DOM。
- 深链：插件内部 `openFile(path)` 走宿主 `sidebarRight.openResource(dsh-resource://file/session/<sessionId>/<encoded>)`，不是跨插件稳定 URL 契约；团队若需“打开某报告”，建议用 artifacts 返回的绝对 `path` 调宿主文件预览接缝，或由 Host 提供统一打开入口。

### 9.7 版本、能力探测与稳定性

- **零副作用探测**：内核 `coderef_version`（传 `project_path` 可附带 `artifacts_report` 新鲜度快报与 `consumer_contract`）；插件 `package.json.version`；artifacts 路由存在性可判 ≥6.6.29。
- **最低版本建议**：artifacts 路由 6.6.29+；fp-store 跨进程锁 / 白名单授权硬门 / 评审守卫 6.6.32+；6.6.24 缺 artifacts 路由、#32–#35 修复、#36 授权通道及之后加固，不建议作为团队接入基线。
- **稳定 vs 易变**：尽量稳定——工具名与输入 schema（以 `tools_manifest.py` 为准）、`evidence-fingerprint` 前缀与语义、`.coderef/` 主要产物路径、artifacts 路由结构、`coderef_version` 字段；可能变化——HTML 版式、`detail/suggestion` 文案、缓存/spill 路径与阈值、内部 JS 模块导出（`evidence-fingerprint.js` 不是公开 npm export）。
- 相对原 6.6.1 文档的主要变化：engines 区间更新；仍为 66 条模型可见工具（治理阶段门开启 67）；新增 artifacts 只读路由与成果页、受控 AI 误报登记（用户消息原话硬门 + 审计 + fp-store 文件锁）、reviewer-guard 接入角色守卫开关；本文件已按 6.6.33 更新。

---

## 10. 6.7.0 口径：上下文供给层契约（结论—证据、血统、门槛、策略、回放）

（6.7.0 核对；对外契约全文见 `docs/context-supply.md`。）

- **定位**：CodeRef 是面向 AI 的「确定性代码上下文供给层」——三层分工：模型理解与表达、harness（DSH）编排、CodeRef 供给编译过且可核验的事实。
- **ClaimBundle**：结论 = 论断 + 证据指针（`file[:line]` + `sha256` 前 8 位短指纹 + `freshness` ∈ `fresh` / `stale` / `missing` / `unproven`）；`fresh` = 记录指纹一致，或**没有历史记录指纹时以本次现算快照标 `fresh`**（只表示此刻可读可算）；`unproven` 仅限根外/读不到/算不出指纹（6.7.1 与 `context-supply.md` 统一）；没有可定位出处的 `located=false`，只当线索。人话报告「定位」行与注入里的架构身份证据引用按此渲染（6.6.36）。
- **成果血统**：artifacts 路由的 8 类产物非 missing 条目带 `provenance`：`generator`、`generatedAt`、`files[≤3]{path,fingerprint,bytes,mtime}`、`stale: true|false|'unknown'`、`note`；过期只在有依据时判 true（报告页旧于最新 audit findings），否则 `unknown`（6.6.39）。
- **门槛与降级**：相关性门 `injectMode`（`auto` / `always` / `off`）；证据门槛四态 `none` / `insufficient` / `partial` / `sufficient`，只有前两态注入 `[证据不足] 原因 → 下一步：coderef_audit`；数据源连败 3 次熔断 60s、冷却后单探针、失败保旧行为（6.6.37）；工具策略 `toolPolicy`：`full`（默认，66 条不变）/ `core`（核心 14 条）/ `auto`（开治理或配角色 → full，否则 core）（6.6.38）。
- **可回放**：`.coderef/dsh/events/events-YYYYMMDD.jsonl`（6.7.1 起独立目录，不写 `audit_log/`）只追加 `inject_relevance` / `evidence_gate` 事件（seq/ts/payload）；`inject_relevance` 默认不落用户消息原文（`latestChars`/`latestSha1`/`related`；6.7.5 起附 `policy`/`determination`）；`scripts/replay-events.mjs [项目根] [--json]` 用当前代码重算并 diff（退出码 0 无漂移 / 1 有漂移 / 2 无日志）：`evidence_gate` 为完整重算；`inject_relevance` 默认无原文只做结构自洽校验（不重算分类）、事件带原文（旧格式）时才重算分类（6.6.41 / 6.7.1）。
- **成本口径**：`scripts/context-econ.mjs <项目根>` 量「注入 / 工具返回 / 直接读原文」三路上下文成本（`docs/experiments/context-economics-6.6.40.md`；答对率一臂需真实模型、未测）。
- **6.7.5 增补（trustgraph 借鉴，只增不改）**：pre-step 事件 payload 只增 `policy` + `determination`（三态 `allowed` / `filtered` / `violation`：相关性门 false → filtered、证据门槛 none/insufficient → filtered、其余 allowed；replay 仍只比既有字段）；规则本体 `src/rules/ontology.js`（v1.0，17 条登记：active 16 + observed 1 `FALSY-01`；`scripts/rules-ontology.mjs [--json]` 与真源交叉校验，漂移即报错）；`scripts/context-bundle.mjs [项目根] [--out <file>]` 输出 `coderef.context-bundle/1`（8 类产物 + PROV 映射 `prov:Entity` → `prov:wasGeneratedBy`（`prov:Activity` / `prov:Agent`）→ `prov:wasDerivedFrom` + 规则本体摘要 + 可校验 `digest`）；`scripts/falsy-scan.mjs` 改读本体 `FALSY-01`（未登记 / `deprecated` → 自动停用）。A/B 实测见 `docs/experiments/trustgraph-ab-6.7.5.md`（注入文本 0 字节差、事件条均 +53 B、replay 0 漂移、四块全保留；不进入注入 / UI / 判定路径）。
- **6.7.6 修正（review + 创新传播 + 回植 R1–R3）**：`coderef.context-bundle/1` 的 `digest` 与 `JSON.stringify` 语义对齐、`project` 只留 basename、支持 `--out=<file>`；`rules/ontology.js` 双向校验 + `CHANGE_RULE_IDS` 真源，空真源拒绝 ok（exit 2）；`coderef_scan(inn)` 新增 `summary.analyzed_modules/clusters`、findings 标 `kind="advice"`（建议项），`functional_review.innovation_propagation` 接确定性 inn 检测器（`signals`）；侧栏「报告」新增「项目评估台」入口（F/U 轨可达）；`arch_canvas` / `flow_canvas` 声明与内核对齐（`title` 透传、`arch_canvas.format=data` 只读结构化）。
- **6.7.7 回植（宿主侧）**：7 条重工具声明（audit / scan / report / interpret / arch-gap / arch-verify / query）按需追加内核 `context.gate_warnings`（最多 3 行）与 `envelope` / 新鲜度硬戳（`usable_for_decisions=false` → `cannot_conclude`；`freshness.code_newer` → `stale_reason` + `refresh_action`；`limitations` → KL 号指向 `consumer_contract`）——无字段时输出逐字不变；`preconditionMode` / `CODEREF_PRECONDITION_MODE=block` 为显式开关（缺省 warn）；`[提醒]` 行仅在 `forgotten` 非空时出现；`operation_memory` 开放只读 `query` / `find` / `status` / `export`；`scope-entry.mjs` / `core-rules.mjs` 人工脚本；`canvas-annotate action=template`；`frontend` 无 `categories`；`gov_pipeline` 仍不暴露（有意）。
- **6.7.8 收尾**：事件日志新增 `guard_decision`（仅在守卫拒绝/抛错时写：`ruleId` / `decision`(deny|error) / `tool` / `argsSha1`（规范化 JSON 的 sha1），**不落参数原文/路径/理由全文**；允许的决定不记）；`replay-events` 对 `guard_decision` 只做结构自洽校验（合法 checked / 畸形 skipped / 永不 mismatched）；新 `report/material-fingerprint.js`（`snapshotMaterial` / `verifyMaterial`，未接实时流程）；新 `report/redact.js` 并接到 `scripts/context-bundle.mjs` 输出前（命中私钥 / 令牌 / 用户绝对路径 → stderr 报类型 + exit 2，不写文件）；孤儿模块结论：`report/arch-digest.js` 建议删除或移出 `src/`，`guards/deniable.js` 保留（`wired=false` 刻意未接线）。
- **6.7.9 增补**：`coderef_verify_findings` 返回顶层 `material_guard {ok, checked, changed[], missing[]}`（核验前快照 / 后复算；`ok=false` 时 `material_note` 与 `render_report` / `render_html` 一行提示；不改 verdict / tally）；`coderef_audit` 恢复 `with_dashboard`（返回 `dashboard_path`）；`scripts/gov-pipeline.mjs` 人侧 CLI（默认 `auto_verified=false`；模型仍不暴露 `gov_pipeline`）；`deniable.js` 刻意未接线（`wired=false`）。
- **机器接入基线建议**：≥6.6.33（§9 机器接口）之上，建议 ≥6.7.0 以获得上述契约与字段；artifacts 路由结构向后兼容（新增字段不改旧字段语义）。
- **6.6.34–6.6.41 相对 §9（6.6.33 核对）的主要变化**：默认 `injectMode: 'auto'`；`workDirection` 工作方向门（`writing` → 0 工具、0 注入、0 守卫）；claim–evidence 证据指针；证据门槛 + 熔断；`toolPolicy`；artifacts `provenance`；`context-econ` 与 `replay-events` 脚本；只追加事件日志与回放。
