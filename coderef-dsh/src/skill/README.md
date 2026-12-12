# src/skill —— 5.x skill 编排协议机制化

5.x 的 skill 是**说明书**，这层是**机制**。

差别只有一处，但很致命：说明书只能被"自觉遵守"，机制可以**拒绝**。5.x 真正的失败模式不是模型没读到
`coderef-governance-semi/SKILL.md`，而是读到了也当工具清单一次性跑完——"用户全程无感知、无法在架构方案上拍板"。
那不是提示词写得不够重，是**没有任何东西能说不**。

所以这层只做三件事，且只做这三件：

| 模块 | 对应 5.x 铁律 | 机制形态 |
|---|---|---|
| `confirmation.js` 软确认门 | 「每阶段产出交付物 → 停下汇报 → 等用户答复 → 未确认不得进下一阶段」 | `ctx.userQuestions.askTimed` 真问用户；`requireConfirmed` 给 `ctx.tools.guard()` 用，未确认即拒绝 |
| `stages.js` 阶段状态机 | 「①map → ②define-target → ③refactor-along → ④verify-advance → ⑤health-cycle」 | 顺序是数据，位置是状态；不可跳级、未确认不得前进是**性质**不是请求 |
| `dream-protocol.js` 梦协议 | 「开工前先看梦」「关键节点 seed 1–3 条，每条 ≤200 字」 | `openingNote` 只提醒去看梦；`onEvent` 识别四类关键节点并投梦料，每回合封顶 3 条 |

## 为什么不是把 SKILL.md 塞进系统提示

dsh 的 skill 是**按需解析 + 按需暴露**：模型要用了才加载全文。所以 5.x 那几份 SKILL.md 在 6.x 里
**已经**是可用的，这层不重复它们的内容，只补上散文做不到的两件事：

1. **能拒绝** —— `ctx.tools.guard()` 是单调判定，返回理由即拒绝，顺序无法翻案。
2. **记得住，但不滥权** —— 确认记录按 `issue/阶段 + 动作` 保存短期凭据；一次回答不会让整个会话永久变成 `human`。
   重启后只恢复未过期的凭据，清理挂 `ctx.effect`。

## 软确认门

```js
const gate = createConfirmationGate({ ctx })

// 阶段结束时：先交付物，再问人
const result = await gate.request({
  sessionId: 's1',
  stage: 'define-target',
  title: '定标',
  summary: '目标架构 v2 已落盘，差距清单按严重度分三组',
  deliverablePaths: ['.coderef/target_arch.json'],
})
// → { confirmed: true, state: 'confirmed', ... }

// 接进守卫：未确认就不许动下一阶段
ctx.tools.guard(exec => gate.requireConfirmed(exec, 'define-target'))
```

### 五个状态，只有一个放行

| state | 含义 | `requireConfirmed` |
|---|---|---|
| `confirmed` | 用户明确确认 | 放行 |
| `adjusted` | 用户要求调整（给了反馈） | **拒绝**——修订后要重新过门 |
| `skipped` | 用户跳过这道门 | **拒绝**——跳过 ≠ 确认 |
| `pending` | 提问超时，用户还没答 | **拒绝**——问题仍可回答，但此刻没有确认 |
| `unavailable` | 宿主没有提问通道，或提问本身失败 | **拒绝**，且理由里写明"这道门没生效" |

`skipped` 与 `confirmed` 分开，是这一层最要紧的一条：把"跳过"记成"确认"，等于教会模型跳过。

### 降级必须诚实

`ctx.userQuestions` 不存在时（宿主没装 user-questions 能力），**不能假装门生效**：

- `request()` 返回 `state: 'unavailable'`，`confirmed: false`，`reason` 里写明"已降级为 inject 模式"；
- 不抛错——一道问不了人的门不该把一次工具调用炸掉；
- `requireConfirmed()` 仍然拒绝，但理由写的是"确认门不可用"，不是"你没确认"。

这两者的区别是实打实的：前者是**环境缺能力**，该去修环境；后者是**流程没走**，该去问人。混成一句话，
排查的人就只能靠猜。

### 选项至少三个

`确认继续 / 调整 / 跳过` 恒定在场（5.x 硬规则 2），调用方可再加领域选项。判定不靠文案匹配——
`skip` 先于 `confirm` 判，因为「跳过确认门」这种标题同时含两个词，而"跳过"绝不能读成"确认"。

## 阶段状态机

```js
const stages = createStageMachine({
  stages: [
    { id: 'map-pipeline',    title: '捋管线',     requiresConfirmation: false },
    { id: 'define-target',   title: '定标',       requiresConfirmation: true  },
    { id: 'refactor-along',  title: '照管线治理', requiresConfirmation: true  },
    { id: 'verify-advance',  title: '验通推进',   requiresConfirmation: false },
    { id: 'health-cycle',    title: '周期体检',   requiresConfirmation: false },
  ],
  confirmation: gate,
})

stages.canEnter(sessionId, 'refactor-along')  // false：② 还没确认
stages.enter(sessionId, 'define-target')      // { entered: true, ... }
stages.summary(sessionId)                    // '治理进度：② 定标（待确认）/ ⑤'
```

### 不变量

1. **顺序固定**：`canEnter` 只放行下一个阶段，跳级一律拒绝（`①` 直奔 `③` 不行）。
2. **未确认不得前进**：当前阶段 `requiresConfirmation` 而未获确认时，下一阶段进不去。
3. **确认归属产出它的那个阶段**：5.x 是在阶段**产出交付物之后**问用户，所以答案管的是"能不能离开这个阶段"。
   反过来（进阶段前先确认）会死锁——交付物那时还不存在。
4. **状态按会话隔离**：一个会话的确认不替另一个会话放行。
5. **机器不自作主张**：`isConfirmed` 一律问确认门；问出问题（抛异常）时答案是不确认，不是确认。

## 梦协议

```js
const dream = createDreamProtocol({
  readDream: () => readDream(projectRoot),
  seed: note => backend.call('coderef_dream', { action: 'seed', project_path: projectRoot, text: note.text, kind: note.kind }),
})

await dream.openingNote(sessionId)   // '开工前先看梦：.coderef/dream/DREAM.md（梦是假设，不是审计结论…）'
await dream.onEvent({ type: 'guard-blocked', text: '守卫拦下了删除测试文件', turn: 't1' })
```

### 四类关键节点

`user-correction`（用户纠正）、`guard-blocked`（守卫拦截）、`findings-refuted`（论断被推翻）、
`decision`（影响后续的决策）。命中即投一条梦料。

### 三条约束

1. **`openingNote` 不复制梦的内容**——只提醒"去看梦"。梦由内核注入；转述一份梦就是造第二份梦。
2. **每回合最多 3 条**——梦料收得太多就不是梦，是记录。
3. **每条 ≤200 字**——超了截断并留省略号，不静默丢字。

## 哪些**不能**机制化

这一层的边界，也是它与 5.x 说明书真正的分工：

| 5.x 的说法 | 为什么不能机制化 | 只能做到哪一步 |
|---|---|---|
| 「捋清了」 | 没有客观标准。管线是否"捋清"是人对交付物的判断，不是可计算的谓词 | 强制**产出**交付物（简报 + 清单/路径），判断留给人 |
| 「哪个是真身」 | 内核经 `arch_audit.identity` 确定性产出结构化 verdict（活跃真身 / 生产入口候选 / 孤本）附引用证据；裸 `fan_in` 只是信号不是判据（唯一权威表述见内部设计文档《角色与权限矩阵》§6 #2，不随本仓公开） | 内核给结论、这层保结论出现前有人拍板；最终真身归属人定 |
| 「交付物够不够」 | "可核验"要有路径和数字，"不够"是形容词 | 门**要求**给出路径与摘要；是否够仍由人判断 |
| 「语义结论对不对」 | `verify_findings` 的 verdict 由确定性逻辑给出，但 `file_exists_only` 不等于语义正确 | 这层不碰语义结论，只在它被推翻时投梦料 |
| 「交付物优先」中"优先"的**语气** | 语气不是断言 | 门在提问文本里列出交付物；语气的力量仍在提示词与 skill 里 |

一句话：**能判定的做成门，判不了的做成提醒。** 判不了的硬做成门，会得到一个假门——它拒绝得
理直气壮，拒绝的却不是真正的问题。

## 与仓库其余部分的关系

- 本层**不 import** 任何 `@deepseek-ai/*`（仓库自检 `test/smoke.mjs` 会扫），只用 `node:` 内置。
- 宿主交互全部经 `ctx`（`ctx.userQuestions` / `ctx.agents` / `ctx.effect` / `ctx.tools.guard`）。
  `src/skill/host.js` 是唯一的宿主读取口：`ctx.userQuestions` 在未注入时会抛
  `cannot get property without inject`，所以读服务必须走 `readService`，不能让缺能力变成异常。
- 提醒文本走 `post-execute` 的 `additionalContexts`（范例 `packages/guard/repeat-tool-reminder`），
  阶段进度行走 `agent/pre-step` 注入——与仓库既有注入通道一致，不新造一条路。

## 测试

```sh
node test/skill.mjs    # 41 项
```

覆盖：确认门五态、跳过 ≠ 确认、超时 ≠ 确认、降级诚实性、拒绝理由非空、跳级拒绝、待确认拦截、
确认后放行、进度行标记、四类节点各投一次、每回合封顶 3 条、每条 ≤200 字。
