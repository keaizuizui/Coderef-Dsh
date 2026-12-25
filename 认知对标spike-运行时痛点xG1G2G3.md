# 认知对标 Spike：CodeRef 运行时痛点 × veriDSH async safety（G1/G2/G3）

产出日期：2026-12-25 · 方式：只读 spike，未改任何代码 / engines / vendor · 证据来自本仓真实源码。

> 框架来源：arXiv:2612.20556（vHarness）把 harness 的异步安全拆成三类不变量——
> **G1 上下文配对**（工具调用与结果/取消标记严格因果配对、崩溃可恢复）、
> **G2 中介动作**（只有活跃回合持"已批准参数字节"的单次许可才发 OS 工具）、
> **G3 安静扩展**（插件依赖图无环、热替换分阶段发布、清理失败隔离）。
> 下面把 CodeRef-Dsh 6.6.1 的运行时痛点逐条映射，标注"我们现状 / 差距 / 是否值得改"。

---

## 1. 痛点 → Gx 映射总表

| # | 运行时痛点 | 对应 | 我们现状（证据） | 差距 | 是否值得改 |
|---|---|---|---|---|---|
| 1 | 事件唤醒死区（空闲 Agent 叫不醒，回合结束即死区） | **G1 边缘 / 平台层** | [triggers.js](coderef-dsh/src/resident/triggers.js) 体检表自陈：`tool-result`、`webhook` 两条触发面 `not-doable`；`scan-interval` 只按固定 5 分钟、`partial`。唤醒靠 `pre-step` 回合级注入 + `setTimeout(unref)` 链。 | 这是**平台缺"事件起回合"调度层**，不是 G1 配对 bug。我们的事件不丢（按 seq 可补读），丢的是实时性。 | **不值得在 6.x 内改**。属平台调度，插件层无解；真解法是平台原生事件起回合或外部 supervisor，veriDSH 同样不碰。维持"不丢、可补读"即可。 |
| 2 | 常驻扫描并发（忙碌门） | **G2** | [gates.js](coderef-dsh/src/resident/gates.js) `createEmptyGate`：注入前问"结论由多少数据驱动"，驱动量为 0 / 闸门自身抛错一律 fail-closed 不放行；`createWakeGate` 用 dirty/externalMaterial 双标记 + quietMs/maxActiveMs 防空跑与半成品整理。 | 我们的"门"是**读侧**（要不要注入这句话），不是 veriDSH 的**动作侧**（要不要发这个 OS 调用）。两者互补，不重叠。 | **值得小改（认知层）**：把 emptyGate 的"驱动数据量"判据在注释/文档里对齐全 G2"批准参数字节"措辞，让后续改动有统一语言；不改逻辑。 |
| 3 | spill 解包与 fail-closed | **G1 配对 + G2** | [spill.js](coderef-dsh/src/tools/declarations/spill.js)：`unpackSpill` 分 `inline/spill/unreadable` 三态；是信封但读不回（路径不存在/JSON 坏/载荷非对象）一律返回 null，由调用方 fail-closed，并把路径写进理由——明确"这是读失败，不是没有结果"。 | 已对齐 G1（绝不把"信封有路径"误当"结论已生成"）。**残余风险**：信封判据靠固定键集 `ENVELOPE_KEYS` 识别，若内核新增载荷键名未同步，会把真实返回体误判成信封去读错文件。 | **值得小改**：给 `isSpillEnvelope` 加一条单测——"内核返回体自带 file_path 业务字段时不得误判为信封"。成本低，直接防回归。 |
| 4 | webhook HMAC / Bearer / 触发签名 | **G2 中介动作** | [events/bus.js](coderef-dsh/src/events/bus.js)：配 webhook 未配 secret **拒绝投递**（只落盘 + warn 一次），HMAC-SHA256 over 原始请求体字节、头 `X-CodeRef-Signature`、定长比较；[trigger-http.js](coderef-dsh/src/resident/trigger-http.js)：只绑 127.0.0.1、必须配 token、`Authorization: Bearer` 定长比较、体上限 64KB；[trigger-watch.js](coderef-dsh/src/resident/trigger-watch.js)：配了 secret 就必须带合法 HMAC 签名，否则记 `trigger.rejected` 且**不入去重表**（防伪造 id 污染真 id）。 | 授权绑定方向与 veriDSH"单次许可绑批准字节"**一致**。差距在**传输层**：无 mTLS（已知边界），secret 只走环境变量。 | **值得中期改（非 6.6.x）**：mTLS 是消费者侧能力，我们做不了；但可在文档里把"签名绑定原始字节 + 定长比较 + 拒投默认"写成设计契约，作为对外背书。代码不动。 |
| 5 | `triggers/state.json` 去重 | **G1 配对** | [trigger-watch.js](coderef-dsh/src/resident/trigger-watch.js)：`state.ids` 原子写（temp+rename）、重启同 id 不重跑；`pendingIds` Set 防轮询重复入队；坏文件按空表但**保留原文件不覆盖**（不静默抹掉坏事实）；超 5000 条按时间淘汰最旧。 | 已对齐 G1。**残余**：原子写在崩溃窗口仍可能留下 `.pid.tmp` 孤儿文件（rename 前断电）。 | **不值得现在改**。孤儿 tmp 无害（下轮 rename 覆盖同名），属洁癖级。记入已知边界即可。 |
| 6 | 队列并发 1 / 上限 32 | **G2 中介动作** | [trigger-watch.js](coderef-dsh/src/resident/trigger-watch.js)：串行 `pump()`、一次一张、`queue.length >= maxQueue(32)` 即 `reject` 并返回 429（不静默丢弃）；`finally` 里清 `active` 再非递归 `void pump()` 续队。 | 已对齐 G2"一次一个活跃动作"。差距：**拒绝只记 `trigger.rejected` 事件，无自动重投**——满了就丢，靠消费者自己重试。 | **值得中期改**：队列满时是否把"被拒的卡"暂存到一个 `.rejected/` 目录供人工/下轮重试。但当前默认全关、量小，收益不高，列 6.7 候选而非 6.6.x。 |
| 7 | webhook 重试 / 死信 | **G1 配对（崩溃恢复）** | [events/bus.js](coderef-dsh/src/events/bus.js)：失败进 `events/pending/`，退避 5s/30s/2m/10m/30m、最多 5 次，仍败进 `events/dead/`；重启 `resumePending()` 接管在途记录；续号 `resumeSeq` 从 events.jsonl 尾部 64KB 找回最后 seq（宁可重号一次也不起不来）；所有定时器 `unref()` 不挡宿主退出。 | 已对齐 G1。**残余**：死信**人工处理**（已知边界），无消费者侧持久队列/mTLS。 | **不值得插件层改**。死信人工是有意为之（默认全关、量小），自动重投反而掩盖消费者故障。维持。 |
| 8 | `governance.pending` 双来源 + `correlation_id` | **G1 配对** | [governance.js](coderef-dsh/src/resident/governance.js)：把"从未跑过治理"与"跑过但没有待确认"分成 `not_started` vs `clear`；`governance.pending` 事件按 `pending:<open>` 签名去重（同 N 不重复发，防 120s 心跳刷满消费者）；每条事件带 `correlation_id`，`trigger.*` 另带 `trigger_id`、`audit.finished` 另带 `run_id`，一次触发的事实能串成链。 | 已对齐 G1。**残余**：`correlation_id` 由 id 派生，跨"同一物理触发来自不同入口（文件/HTTP）"时不合并——但当前设计本就一个 id 一个事实，无合并需求。 | **不值得改**。这是诚实区分（双来源）而非 bug。维持。 |

### 一句话小结

> 8 条痛点里，**没有一条是 veriDSH 定义的 G1/G2/G3 配对型 bug**——我们在 6.5.x~6.6.x 已经把"配对、授权绑定、fail-closed、崩溃可恢复"这四类 invariant 用代码而非形式化做出来了。veriDSH 的价值是**给了我们一面镜子确认方向对了**，以及一套**故障场景分类**用于补测试，而不是暴露我们已有的新 bug。

---

## 2. veriDSH 63 故障场景 × 我们 vitest 覆盖对照

> 63 场景分三类（论文 §7.4）：**G1**（prompt 配对 / 分支 fork / 崩溃回放）、**G2**（能力 / schema / 路径包含 / 文件编辑 / 嵌套配额）、**G3**（插件依赖 / LIFO 清理 / 租约 / HMR 失败）。
> 我们只按**类别 + 代表性场景**标注覆盖，不抄代码。覆盖判断来自本仓 `coderef-dsh/test/` 目录清单 + 已读源码。

| 类别 | 代表性场景 | 我们覆盖度 | 证据（测试 / 源码） |
|---|---|---|---|
| **G1 · prompt 配对** | 工具调用与结果/取消标记严格配对；迟到回调不追加到新回合之后 | **部分覆盖** | 我们的配对责任在**宿主回合层**（dsh 管），插件层只保证"不注入没有驱动量的结论"（emptyGate）与"spill 读不回不谎报"。没有针对"Ctrl-C 中途取消 + 迟到回调"的注入式测试。 |
| **G1 · 崩溃回放 / 落盘续号** | 进程重启后从 events.jsonl 尾部找回 seq；pending/ 在途记录接管 | **已覆盖** | [events-loop-integration.mjs](coderef-dsh/test/events-loop-integration.mjs)、[events-push-loop.mjs](coderef-dsh/test/events-push-loop.mjs)；bus.js 的 `resumeSeq`/`resumePending` 有实现 |
| **G1 · 分支 fork / 会话历史分叉** | 会话分支切换后旧回调不污染新 prompt | **缺口** | 我们不管理会话历史（dsh 管），插件无对应测试。 |
| **G2 · 能力 / 单次许可** | 只有活跃回合持批准参数才发 OS 工具；迟到回调不能复活已取消运行 | **部分覆盖** | [approval-credential.mjs](coderef-dsh/test/approval-credential.mjs)、[trigger-http.js](coderef-dsh/src/resident/trigger-http.js) 的 Bearer 定长比较、[trigger-watch.js](coderef-dsh/src/resident/trigger-watch.js) 的签名绑定。但"取消后迟到回调"场景无故障注入。 |
| **G2 · schema / 体上限 / 参数校验** | 请求体超 64KB 拒；JSON 非法拒；action 白名单 | **已覆盖** | trigger-http.js `MAX_BODY_BYTES`、`invalidReason`；[config-policy.mjs](coderef-dsh/test/config-policy.mjs)、[guard-behavior.mjs](coderef-dsh/test/guard-behavior.mjs) |
| **G2 · 路径包含 / PathJail** | 工作区外路径拒绝、符号链接重查 | **部分覆盖** | [guard-log-path.mjs](coderef-dsh/test/guard-log-path.mjs)、[guard-rules-data.mjs](coderef-dsh/test/guard-rules-data.mjs)。我们有路径 guard，但没有"跨后端 resolve 后再 containment"的深度用例。 |
| **G2 · 嵌套配额 / scripted worker** | 父取消级联吊销子能力；嵌套调用共享配额树 | **缺口** | 我们的多 Agent（auditor/盲复核/协调器）跑在回合之上，无"子任务配额随父取消"的注入测试。[task-queue-robust.mjs](coderef-dsh/test/task-queue-robust.mjs) 只测队列健壮性。 |
| **G3 · 插件依赖图无环** | 插件依赖图成环时拒绝加载 | **已覆盖** | 这正是 6.6.1 issue #6 修的（[test_arch_import_cycles.py](coderef-ai/tests/test_arch_import_cycles.py)）；我们在**离线报告**层做，veriDSH 在**运行时**强制。 |
| **G3 · LIFO 清理 / 热替换分阶段发布** | 热重载失败回滚；清理失败隔离资源 | **缺口** | 我们无 Cordis HMR 的直接测试（我们不是 Cordis 插件，是 dsh Host 插件）。[dream-producer-lock.mjs](coderef-dsh/test/dream-producer-lock.mjs) 测的是梦生产锁，不是 HMR。 |
| **G3 · 租约 / 资源隔离** | 失败 disposer 留下的资源隔离（quarantine） | **缺口** | 无对应概念；我们的 `outbox` 是纯内存、会话结束即失效，不涉及资源租约。 |

### 覆盖度汇总

- **已覆盖**：崩溃回放续号、schema/体上限/参数白名单、插件依赖图无环（离线层）。
- **部分覆盖**：prompt 配对（只在注入侧、不在取消侧）、单次许可（有鉴权、无"取消后迟到回调"注入）、路径包含。
- **缺口**：Ctrl-C 中途取消 + 迟到回调注入、分支 fork 历史分叉、嵌套配额级联吊销、HMR 失败回滚、租约隔离。

> **判断**：缺口集中在"**异步取消 / 迟到回调 / 嵌套 worker**"这三类——恰好是论文认定 harness 99% 时间暴露在 await 点的高发区。但这些大多是 **dsh 宿主回合层**的责任，不是我们插件层能注入测试的。我们插件层真正该补的，只有一条：**触发队列在"取消进行中"的行为**。

---

## 3. 两个明确建议

### 建议一：6.7 是否加故障注入测试层？—— **加，但范围收窄到"触发/事件"这一条线**

- **加，范围**：只针对我们**自己拥有**的异步面——`trigger-watch` 的串行队列、`events/bus` 的退避/死信、`governance` 的读侧 fail-closed。补三类注入用例：
  1. **"取消中途"注入**：在一张卡在 `pump()` 执行时，对同一 id 再 `submit()`，断言走 `pendingIds` 幂等、不重入（目前靠 `active` 标志，但无显式测试钉死）。
  2. **"spill 误判"注入**：内核返回体自带 `file_path` 业务字段时，断言 `isSpillEnvelope` 不误判（见上表 #3）。
  3. **"队列满"注入**：填满 32 张后第 33 张断言返回 429 且**不进 state.json**（目前实现对，但无测试钉死拒绝路径）。
- **不加**：prompt 配对、嵌套 worker 配额、HMR 回滚——这些是 dsh 宿主责任，插件层注入不到，硬测只会测出"我们以为能管但其实管不了"的假覆盖。
- **代价**：约 3 个新 `.mjs` 测试文件（每个 ~80 行），复用现有 `events-push-loop.mjs` 的注入 fetch/时钟手法；预计半天。**不改任何 src 逻辑**，纯加测试。
- **为什么是 6.7 不是 6.6.x**：6.6.1 已封板，封板口径是"真实项目实测发现问题再开 6.6.x"；这三条注入用例是"补防护"而非"修 bug"，适合随下一个规划版本一起收口。

### 建议二：dsh 0.3.x / veriDSH 是否作为远期宿主候选？—— **是，但设硬触发条件，不主动升级**

- **是（远期候选）**：它在"取消/迟到回调/热重载"上给了形式化保证，正是我们插件层注入不到、又高发的那类隐患。若我们未来要把 CodeRef 做成"可常驻、可被事件唤醒"的产品（而不只是"回合内注入"），宿主的 async safety 就从"nice to have"变成"必须"。
- **触发条件（满足任一才启动评估）**：
  1. 我们真实项目实测中，**确实复现**了"取消后迟到回调污染 prompt"或"热重载失败导致状态损坏"——即论文类 bug 在我们环境里真发生，而不是纸面推断。
  2. dsh 0.3.x 进入 **stable（非 rc）**，且 veriDSH 跟上该版本（目前它基线 0.3.0-rc.4，我们 engines 锁 `<0.3.0`，差一个大版本）。
  3. 平台层补上了"事件起回合"调度（否则换宿主也解决不了唤醒死区，升级收益减半）。
- **不主动升级的理由**：当前 `>=0.2.2-rc.3 <0.3.0` 是有意的稳定带；veriDSH 内核闭源（信任锚是他们给的 SHA-256，我们无法重跑 Verus 证明）；PR 仅到 #8 极年轻。在没有真实 bug 驱动前，跨大版本 + 换闭源宿主是高风险动作。
- **期间动作**：把 veriDSH 的 G1/G2/G3 分类和 63 场景清单留作**内部对标笔记**（即本文件），不进公开仓、不绑定到任何代码依赖。

---

## 附：证据来源（均为只读查阅）

- 本仓源码：[triggers.js](coderef-dsh/src/resident/triggers.js)、[gates.js](coderef-dsh/src/resident/gates.js)、[spill.js](coderef-dsh/src/tools/declarations/spill.js)、[events/bus.js](coderef-dsh/src/events/bus.js)、[trigger-http.js](coderef-dsh/src/resident/trigger-http.js)、[trigger-watch.js](coderef-dsh/src/resident/trigger-watch.js)、[governance.js](coderef-dsh/src/resident/governance.js)、[outbox.js](coderef-dsh/src/resident/outbox.js)
- 外部框架：arXiv:2612.20556（[abs](https://arxiv.org/abs/2612.20556) / [HTML](https://arxiv.org/html/2612.20556v1)）、[veriDSH README](https://github.com/vharness/veriDSH/blob/veriDSH/README.md)、[ARCHITECTURE.md](https://github.com/vharness/veriDSH/blob/veriDSH/docs/sedsh/ARCHITECTURE.md)
- 本文件为任务产物，**不进公开仓、不提交、不推送**。
