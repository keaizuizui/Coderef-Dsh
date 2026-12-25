# 外部资料评估：veriDSH 仓库 + arXiv 2612.20556（vHarness 论文）

评估日期：2026-12-25 · 方式：全程只读，未改动任何仓库。

---

## 结论先行（TL;DR）

1. **两者就是一体**：arXiv 2612.20556 是上海交大 IPADS + 华为 Fields Lab 的 vHarness 论文，veriDSH 是它在 DeepSeek Harness（dsh）上的两个案例集成之一（另一个是 veriPi）。论文是方法与背书，仓库是可运行的产品化分支。
2. **对 CodeRef 最有价值的不是"用它跑判定"，而是两件事**：(a) **把 6.6.1 的"事件唤醒死区、回调延迟、常驻扫描并发"问题放进它定义的 async safety 框架里重新审视**——它证明这类 await 点状态竞态是 harness 级高发 bug 类，且结构上可防；(b) **把它的 63 个故障复现场景和"历史 bug 类清单"用作 dsh 插件回归基准的种子**。这两点都是**中**价值、零代码改动可落地。
3. **直接替换宿主为 veriDSH 不现实**：它基于 dsh v0.3.0-rc.4，而我们 6.6.1 的 engines.dsh 限定 `>=0.2.2-rc.3 <0.3.0`，且内核是**闭源 Wasm 二进制**（只交付 240KB wasm + 校验和，Verus 证明 1995 条由他们跑完）。升级宿主版本不在本迭代范围。
4. **风险面干净**：仓库 MIT、论文 CC BY 4.0；无密钥入库风险；不触碰 5.X 封板仓；不引入 MCP 出口。唯一要注意的是 vharness 内核源码私有，"正式验证"的信任锚是他们给的 SHA-256。
5. **建议做一次只读 spike**，但定位是**认知/对标 spike**而非集成 spike：最小实验是"把 CodeRef 已知的三个运行时痛点映射到它的 G1/G2/G3 保证表"，半天内出一页对照表，判断我们 6.X 的常驻扫描、事件队列、spill 解包是否有同类隐患。预期产出是风险清单 + 是否值得跟进版本升级的决策，不动代码。

---

## A. 它们各自是什么（事实）

### A1. 仓库 vharness/veriDSH

| 项 | 事实 | 来源 |
|---|---|---|
| 定位 | "世界上第一个带形式化验证微内核的 agent harness"，dsh 的 fork | README [原文](https://github.com/vharness/veriDSH) |
| 本质 | 上游 dsh（386K SLOC 的 TS 生态）原样保留，决策逻辑下沉到一个 **Rust/Verus 写、编译成 Wasm、in-process 加载**的 per-session 内核 | §6.2、[ARCHITECTURE.md](https://github.com/vharness/veriDSH/blob/veriDSH/docs/sedsh/ARCHITECTURE.md) |
| 上游基线 | dsh **v0.3.0-rc.4**（`package.json` version 字段），最近一次同步 `Merge DeepSeek Harness master through 9e7a0955` | [package.json](https://github.com/vharness/veriDSH/blob/veriDSH/package.json)、提交历史 |
| 运行方式 | Node 24.22.3 / pnpm 11；`vdsh web` 起 Web UI，`vdsh headless` 单任务，`vdsh --vh-verify` 校验内核摘要；可与上游 `dsh` 并存安装 | README Quick start |
| 成熟度 | 很新但在快速迭代：首个公开提交约 2026-12-18，到 12-24 已发 macOS Apple silicon Desktop、GitHub Release 带 Wasm 内核 + 清单 + 版本化校验和；PR 编号只到 #8 | 提交历史 |
| License | **MIT**（Copyright 2026 DeepSeek）；含 THIRD_PARTY_NOTICES | [LICENSE](https://github.com/vharness/veriDSH/blob/veriDSH/LICENSE) |
| 内核开放度 | **闭源交付**：仓库只放编译产物（wasm 240,571 bytes，SHA-256 `4103c792…4ff41e`）和 host shim；"The kernel and adapter sources are private. This checkout can verify the pinned artifacts but cannot rerun the proofs." | ARCHITECTURE.md |
| 三大保证 | G1 上下文（工具调用与结果/取消标记严格配对、崩溃可恢复）；G2 动作（单次许可绑定批准参数字节、迟到回调不能复活已取消运行）；G3 扩展（插件依赖图无环、热替换分阶段发布、清理失败隔离） | README、ARCHITECTURE.md |
| 兼容性数字 | 不改一条断言跑过上游 17,719 个测试；63 个故障复现场景全部拦截；历史 846 个有状态 bug 结构上防住 52.0%；每轮延迟 +~1ms（<0.5%） | 论文 §7.4 |

**推断（标注）**：它本质是"dsh 的安全加固发行版"，不是新产品线——你可以继续用同一套插件生态，只是回合/取消/权限/热重载的控制状态被关进了一个不可绕过的 Wasm 内核。

### A2. 论文 arXiv:2612.20556

| 项 | 事实 | 来源 |
|---|---|---|
| 标题 | *vHarness: Formally Verifying AI Agent Harnesses via a Microkernel Architecture* | [abs 页](https://arxiv.org/abs/2612.20556) |
| 作者/单位 | Hengbin Zhang, Dong Du（通讯）, Erhu Feng, Ming Fu, Yubin Xia, Haibo Chen — 上海交大 IPADS、教育部领域操作系统工程中心、华为 Fields Lab | abs 页 |
| 提交 | 2026-12-13，16 页 12 图，v1，CC BY 4.0 | abs 页 |
| 核心概念 | **async safety**（异步安全）：跨取消/回调/重载/崩溃，harness 必须保证 (1) 工具调用-结果因果配对、(2) 只有活跃回合持批准参数才发 OS 工具、(3) 插件生命周期安静退场 | 摘要、§1、§2.2 |
| 方法 | 微内核拆分：未验证服务（UI/插件/I/O）+ 已验证 per-session 内核；Verus 三层证明（中断安全因果精化 → 调用序列归纳 → 与异步 host 组合验证）；14,320 行已验证可执行 SLOC、零承认公理 | §3–§5 |
| 关键洞察 | harness 回合 **99%+ 时间挂在 await 点**，共享控制状态持续暴露；Pi/DSH 共 1,093 个核心修复中 88.8% 属这三类、且反复在同一热点文件复发——补丁式修不住 | §1 Finding 1/2 |
| 结论 | 对 Pi 和 dsh 分别构建 veriPi/veriDSH，跨两个集成全绿；可推广到 Claude Code、Codex（架构相似） | §9、§8 Future Work |
| 局限（自陈） | 未覆盖：legacy 日志格式迁移、外部 OS 子进程怪癖（这占了未防住的 48% 历史 bug）；native 插件、shell、host 凭据仍被当作信任域；未来才做能力受限 JS 运行时、CoW 快照 | §7.4、§8 |

**是否就是 veriDSH 的论文**：是。veriDSH 是论文 §6.2 的案例 2，README 的 Citation 段直接链到这篇 abs 页。

---

## B. 对 CodeRef 的具体帮助（按方向评分）

评分口径：高=直接可落地且影响交付质量；中=有认知/对标价值、零成本或低成本可做；低=参考意义有限；无=明确不适用。

### B1. 审计质量 / 结果验证 —— 低（参考）
- 它不审计代码，它验证 harness 自身的控制流。**不提供任何判定规则、不补我们 66 条工具的口径**。
- 唯一间接价值：论文 §2.2 的"三类有状态 bug 分类法"（上下文损坏 / 越权动作 / 生命周期竞态）可以作为我们**给 CodeRef 自己的 TS 宿主写静态规则时的靶点词典**——但 coderef-ai/ 判定层是 Python 静态分析，宿主竞态不在其扫描面。推断：暂无可落地项。

### B2. 多 Agent 分诊与盲复核（audit-agent.md 体系） —— 低
- 我们的多 Agent 流程是**业务编排层**（审计员→盲复核→协调器→人工确认），跑在回合之上。veriDSH 解决的是**单回合内的状态正确性**，不碰多 Agent 角色分工。
- 唯一交叉点：论文提到的"scripted worker / nested program"层级配额树（子 AgentTask 共享父配额、父取消级联吊销子能力）——**对我们"前台值守串联两轮闭环"是个机制参考**，但它是闭源内核里的实现，我们只能借鉴思路、拿不到代码。

### B3. dsh 插件测试 / 回归 —— **中（最值得做的落地项）**
- 论文披露 **63 个可执行故障复现场景**（G1 prompt 配对/分支/fork/崩溃回放；G2 能力/schema/路径包含/文件编辑/嵌套配额；G3 插件依赖/LIFO 清理/租约/HMR 失败）。这些场景的**分类与触发条件**已公开在论文 §7.4 和 Figure 3。
- 我们 6.6.1 的测试矩阵（run-all 163 文件、pytest 975、ui-suite 152）**目前没有系统的"取消中途 / 迟到回调 / 热重载失败"故障注入层**。可以照它的分类法，给 coderef-dsh/src/ 的 resident 常驻扫描、events 队列、spill 解包、confirm 五档**补一组故障注入用例**。
- 可落地用法：不依赖 veriDSH 代码，只把它的 63 场景分类当 checklist，映射到我们已有的 vitest 配置（仓库里已有 `vitest.web-stress.config.ts` 等 8 套配置，说明我们有注入基础）。预期产出：一份"我们缺哪些故障类"的差距表。

### B4. 事件与唤醒 —— **中（认知价值最高）**
- 我们 6.6.1 的已知硬伤：**空闲 Agent 叫不醒、回合结束即死区、事件不丢但实时性丢失**。
- veriDSH 从形式化层面解释了**为什么"取消/steering/迟到回调"这类异步事件是 harness 的头号 bug 温床**（99% 回合时间暴露在 await 点）。它不解决"平台不靠事件起回合"的调度层问题——那是平台侧缺的，论文也没碰。
- 但它给了我们一个**重新框定问题的语言**：我们的 events.jsonl + webhook + trigger 是"托管动作"，veriDSH 的 G2（单次许可、绑定批准参数）提示——**我们的 `POST /trigger` Bearer、签名卡、退避死信设计，方向上和它的"授权绑定"模型一致**，可作为我们对外解释设计合理性的学术背书。
- 可落地用法：零代码，写进我们内部设计文档时引用 async safety 三条性质作为设计目标。

### B5. 架构 / 环检测 —— **中（意外收获）**
- 论文 §6.2 明确：veriDSH 的 ExtensionDomain **在插件依赖图上强制无环、确定性激活、逆序清理**。这正是我们 6.6.1 刚用 `load_import_graph` + CALLS∪IMPORTS 环检测修过的 issue #6 的**同源问题在运行时的镜像**。
- 它的"内核拒绝依赖环"是**运行时强制**；我们的 arch-digest 是**离线报告**。两者不冲突，但它证明"插件依赖图无环"是一个值得形式化的性质——反过来给我们的 import_cycles 健康度扣分（已知不随规模缩放的边界）提供了"业界也认为这是核心不变量"的佐证。
- 可落地用法：在我们 `docs/audit-agent.md` 或后续设计中，把"依赖图无环"从"报告指标"升级为"治理门应阻断的不变量"时，可引这篇论文作为依据。

### B6. 直接替换宿主为 veriDSH —— 不建议（短期）
- 版本断层：它基线 dsh 0.3.0-rc.4，我们 engines.dsh 锁 `<0.3.0`。升级到 rc.4 是一次大版本跨越，不在 6.6.x 补丁范围。
- 内核闭源：信任锚是他们给的 SHA-256，我们无法自证；且其 host shim 是针对上游 dsh 源码结构写的，我们的 coderef-dsh/src 是在 dsh 之上的插件，**理论上不需要改插件就能跑**（它宣称接口 100% 兼容插件生态），但真要验证就得把宿主整个换掉做 A/B。

---

## C. 风险 / 冲突

| 风险项 | 评估 | 说明 |
|---|---|---|
| License | **无冲突** | 仓库 MIT；论文 CC BY 4.0。可引用、可在内部文档转述。注意：MIT 要求保留版权声明，若未来直接 vendoring 其 shim 需带上 THIRD_PARTY_NOTICES。 |
| 依赖 | **可控** | 它自己是 pnpm workspace 大仓；我们不依赖它的代码，只引用结论，因此无依赖引入。 |
| dsh 版本 | **明确冲突（短期）** | 我们 `>=0.2.2-rc.3 <0.3.0` vs 它 `0.3.0-rc.4`。这是"能不能直接跑"的硬边界，不是 license 问题。 |
| 6.X 禁止 MCP 出口 | **无冲突** | 它是 harness 本身，不是 MCP 服务；我们不会因它新增任何 MCP 出口。 |
| 5.X 封板 | **无冲突** | 全程只读 CodeRef-AI，本评估不触碰。 |
| 内部资料外露 | **无冲突** | 我们只引用公开论文与公开仓库；不把评测报告、设计文档、截图放进公开仓。若要在内部文档引用其数字，标注 arXiv 链接即可。 |
| 信任锚 | **需知悉** | "形式化验证"的证明由对方在他们的 Verus 版本（0.2026.08.23）上跑完，我们只能用 `--vh-verify` 校验摘要一致，无法独立重跑证明。对我们做认知参考无所谓；若未来真要把它当生产宿主，这是一个供应链信任决策点。 |
| 成熟度 | **需知悉** | 仓库 PR 仅到 #8、首个提交 2026-12-18，是极年轻项目。其"17,719 测试全绿"是他们在自己 fork 上跑上游测试的数字，不是我们环境下的复测。 |

---

## D. 建议

### 是否值得做一次只读 spike？**值得，但定位是认知/对标 spike，不是集成 spike。**

**不建议**做"把 coderef-dsh 跑在 veriDSH 上"的集成 spike——版本断层（0.2.x vs 0.3.0-rc.4）、内核闭源、PR 仅 #8，投入产出比低，且违反"小颗粒度、可回退"原则。

**建议**做一次"async safety 对标 spike"，最小实验如下：

- **输入**：论文 Figure 3 的三类失败 + §7.4 的 63 场景分类 + 我们 6.6.1 已知运行时痛点清单（事件唤醒死区、常驻扫描并发、spill 解包、confirm 五档、退避死信）。
- **动作**（只读 + 我们自己的测试目录结构）：
  1. 把我们已知痛点逐条映射到 G1/G2/G3 三类，标出"我们已有保护 / 我们靠约定 / 我们没保护"。
  2. 对照它的 63 场景分类，列出我们 vitest 配置里**缺失的故障注入类**（预期重点：中途取消、迟到回调、HMR 失败、嵌套 worker 配额）。
- **预期产出**（一页纸，放任务里、不进公开仓）：
  - 一张映射表；
  - 一个"是否在 6.7 规划故障注入测试层"的建议；
  - 一个"是否跟进 dsh 0.3.x / veriDSH 作为远期宿主候选"的决策备忘。
- **不做的事**：不改 coderef-dsh/src、不升级 engines.dsh、不 vendoring 任何外部代码、不在公开仓引用内部资料。

**为什么不更进一步**：我们 6.6.1 的封板口径是"真实项目实测发现问题再开 6.6.x"。veriDSH 目前没有暴露我们真实存在的新 bug，它只是给了我们一面镜子——先照清楚，再决定要不要为它做版本跨越。

---

## 来源链接

- 仓库：https://github.com/vharness/veriDSH
- 仓库 README：https://github.com/vharness/veriDSH/blob/veriDSH/README.md
- 架构说明：https://github.com/vharness/veriDSH/blob/veriDSH/docs/sedsh/ARCHITECTURE.md
- 安全差异：https://github.com/vharness/veriDSH/blob/veriDSH/docs/SECURITY_DIFFERENCES.md
- License：https://github.com/vharness/veriDSH/blob/veriDSH/LICENSE
- 论文 abs：https://arxiv.org/abs/2612.20556
- 论文 HTML：https://arxiv.org/html/2612.20556v1
- 上游 dsh：https://github.com/deepseek-ai/deepseek-harness
