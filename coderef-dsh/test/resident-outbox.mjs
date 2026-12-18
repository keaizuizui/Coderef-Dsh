/**
 * 常驻触发表 + 发件箱/投递节流（Anthropic always-on 五原语里唯一可落的两格）。
 *
 * 钉住：
 *   1. 触发表每格要么有实现、要么写明做不到（不许留空白模糊）；
 *   2. 「醒不醒」只有一份判据：梦与巡检共用的 createWakeGate 行为与原梦判据一致；
 *   3. 发件箱：同一结论 N 轮内只发一次、每轮有上限、三种出口互斥；
 *   4. 接进 resident：给 turn 时去重，不给 turn 时行为不变（既有调用不受影响）。
 */
import assert from 'node:assert/strict'

import { createResident } from '../src/resident/index.js'
import { OUTCOMES, createOutbox } from '../src/resident/outbox.js'
import { WAKE_TRIGGERS, createWakeGate, summarizeTriggers, triggerTable } from '../src/resident/triggers.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# 触发表：每格有明确归属')

await check('每个触发面都有 id / kind / 归属 / 状态 / 说明', () => {
  assert.ok(WAKE_TRIGGERS.length >= 5)
  for (const trigger of WAKE_TRIGGERS) {
    for (const key of ['id', 'kind', 'source', 'handler', 'status', 'note']) {
      assert.equal(typeof trigger[key], 'string', `${trigger.id} 缺 ${key}`)
      assert.ok(trigger[key].length > 0, `${trigger.id} 的 ${key} 为空`)
    }
    assert.ok(['implemented', 'partial', 'not-doable'].includes(trigger.status), `${trigger.id} 状态不合法`)
  }
})

await check('做不到的那几格写清了原因（不是「以后再说」）', () => {
  const impossible = WAKE_TRIGGERS.filter(trigger => trigger.status === 'not-doable')
  assert.ok(impossible.length >= 1)
  for (const trigger of impossible) {
    assert.ok(trigger.note.length > 20, `${trigger.id} 的 note 太短，看不出为什么做不到`)
  }
  const toolResult = WAKE_TRIGGERS.find(trigger => trigger.id === 'tool-result')
  assert.match(toolResult.note, /工具结果事件|tools\/result/)
})

await check('摘要与只读表格可被 status 消费', () => {
  const table = triggerTable()
  assert.equal(table.length, WAKE_TRIGGERS.length)
  assert.ok(table.every(row => !('note' in row)), '摘要不复制长文案')
  assert.match(summarizeTriggers(), /个触发面：已实现 \d+、部分 \d+、做不到 \d+/)
})

console.log('\n# 醒不醒：唯一判据')

/** 假时钟：边界必须确定。 */
function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: ms => { t += ms } }
}

await check('没有对话也没有动手 → 不醒（零成本）', () => {
  const c = clock()
  const gate = createWakeGate({ now: c.now, quietMs: 60_000, maxActiveMs: 3_600_000 })
  c.advance(10 * 3_600_000)
  assert.equal(gate.shouldWake(), false)
})

await check('有对话：刚说完不醒，静默够了才醒', () => {
  const c = clock()
  const gate = createWakeGate({ now: c.now, quietMs: 60_000, maxActiveMs: 3_600_000 })
  gate.markActivity()
  assert.equal(gate.shouldWake(), false)
  c.advance(61_000)
  assert.equal(gate.shouldWake(), true)
})

await check('一直说话：静默永不满足，但连续上限到点强制醒一次', () => {
  const c = clock()
  const gate = createWakeGate({ now: c.now, quietMs: 60_000, maxActiveMs: 600_000 })
  gate.markActivity()
  for (let i = 0; i < 10; i += 1) {
    c.advance(50_000)
    gate.markActivity()
    assert.equal(gate.shouldWake(), false, '干活时不能打断')
  }
  c.advance(110_000)
  gate.markActivity()
  assert.equal(gate.shouldWake(), true, '超过连续上限必须醒')
})

await check('有对话后又持续写文件：静默从最后一次写算，不能中途醒', () => {
  const c = clock()
  const gate = createWakeGate({ now: c.now, quietMs: 60_000, maxActiveMs: 3_600_000 })
  gate.markActivity()
  c.advance(30_000)
  gate.markExternal() // 说完话继续改代码
  c.advance(31_000)   // 距对话 61s，但距最后一次写只有 31s
  assert.equal(gate.shouldWake(), false, '按最后一句对话算会在这里打断人')
  c.advance(30_000)   // 距最后一次写 61s
  assert.equal(gate.shouldWake(), true, '写停手满静默期才该醒')
})

await check('只写不说：静默够了就醒；超上限也醒（这是梦修过的 bug）', () => {
  const c = clock()
  const gate = createWakeGate({ now: c.now, quietMs: 60_000, maxActiveMs: 300_000 })
  gate.markExternal()
  assert.equal(gate.shouldWake(), false)
  c.advance(61_000)
  assert.equal(gate.shouldWake(), true)

  const c2 = clock()
  const gate2 = createWakeGate({ now: c2.now, quietMs: 60_000, maxActiveMs: 300_000 })
  gate2.markExternal()
  for (let i = 0; i < 3; i += 1) {
    c2.advance(90_000)
    gate2.markExternal()
    assert.equal(gate2.shouldWake(), false)
  }
  c2.advance(90_000)
  gate2.markExternal()
  assert.equal(gate2.shouldWake(), true, '连续动手超上限是「只写不说」的唯一出口')
})

await check('整理过之后清标记，不会同一批再醒一次', () => {
  const c = clock()
  const gate = createWakeGate({ now: c.now, quietMs: 1_000, maxActiveMs: 60_000 })
  gate.markExternal()
  c.advance(2_000)
  assert.equal(gate.shouldWake(), true)
  gate.reset()
  assert.equal(gate.shouldWake(), false, '同一批不能重复整理')
  assert.equal(gate.state().dirty, false)
})

console.log('\n# 发件箱：三种出口与节流')

await check('出口只有 notify / silent / defer（授权优先）', () => {
  const outbox = createOutbox()
  assert.deepEqual([...OUTCOMES].sort(), ['defer', 'notify', 'silent'])
  assert.equal(outbox.decision({}), 'silent')
  assert.equal(outbox.decision({ hasMessage: true }), 'notify')
  assert.equal(outbox.decision({ hasMessage: true, needsAuthorization: true }), 'defer')
})

await check('同一结论 N 轮内只发一次；状态变了算新结论', () => {
  const outbox = createOutbox({ dedupeTurns: 3, maxPerTurn: 5 })
  outbox.beginTurn(1)
  assert.equal(outbox.offer({ key: 'k1', text: '深检通过' }).delivered, true)
  outbox.beginTurn(2)
  const again = outbox.offer({ key: 'k1', text: '深检通过' })
  assert.equal(again.delivered, false)
  assert.match(again.reason, /3 轮内只发一次/)
  outbox.beginTurn(2)
  outbox.beginTurn(3)
  outbox.beginTurn(4)
  assert.equal(outbox.offer({ key: 'k1', text: '深检通过' }).delivered, true, '过了窗口可以再发')
})

await check('每轮有上限：超出的不排队（过时提醒再发就是噪音）', () => {
  const outbox = createOutbox({ maxPerTurn: 1 })
  outbox.beginTurn(1)
  assert.equal(outbox.offer({ key: 'a', text: 'A' }).delivered, true)
  const second = outbox.offer({ key: 'b', text: 'B' })
  assert.equal(second.delivered, false)
  assert.match(second.reason, /本轮已投递 1 条/)
})

await check('空 key / 空内容直接拒绝，并说明原因', () => {
  const outbox = createOutbox()
  outbox.beginTurn(1)
  assert.match(outbox.offer({ key: '', text: 'x' }).reason, /key/)
  assert.match(outbox.offer({ key: 'k', text: '   ' }).reason, /空内容/)
})

await check('receipts 能回答「这条说过了」', () => {
  const outbox = createOutbox()
  outbox.beginTurn(7)
  outbox.offer({ key: 'k', text: 'ok' })
  const receipts = outbox.receipts()
  assert.equal(receipts.length, 1)
  assert.equal(receipts[0].key, 'k')
  assert.equal(receipts[0].turn, '7')
})

console.log('\n# 接进 resident：给 turn 才节流')

/** 造一个只走到 summarize 的 resident：直接喂内核结果。 */
function residentWith({ verdict = '深检通过：未发现变更退化', source = 'diff' } = {}) {
  const backend = {
    available: true,
    async start() { return true },
    async call(tool, args) {
      if (tool === 'coderef_change_guard') {
        return { status: 'ok', source, findings: [], summary: { total: 0, high: 0 } }
      }
      return { status: 'ok' }
    },
  }
  return createResident({
    backend,
    projectRoot: () => '/proj',
    log: { debug() {}, info() {}, warn() {} },
    minIntervalMs: 0,
    debounceMs: 0,
    memoryCheck: false,
  })
}

await check('同一结论在第 2 轮被静默，第 6 轮才再发', async () => {
  const resident = residentWith()
  resident.markDirty()
  await resident.consolidate('test')
  assert.match(resident.summary(1), /深检通过/)
  assert.equal(resident.summary(2), '', '同一结论不重复注入')
  assert.equal(resident.summary(3), '')
  assert.equal(resident.summary(4), '')
  assert.equal(resident.summary(5), '')
  // 第 6 轮离第一次投递已经过了 5 轮（dedupeTurns 默认 5），允许再发。
  assert.match(resident.summary(6), /深检通过/)
  resident.close()
})

await check('不给 turn 时行为不变（既有调用与测试不受影响）', async () => {
  const resident = residentWith()
  resident.markDirty()
  await resident.consolidate('test')
  assert.match(resident.summary(), /深检通过/)
  assert.match(resident.summary(), /深检通过/, '老行为是每次调用都返回')
  resident.close()
})

await check('status 里能看到触发面体检表', () => {
  const resident = residentWith()
  const table = resident.status().triggers
  assert.ok(Array.isArray(table) && table.length > 0)
  assert.ok(table.some(row => row.id === 'pre-step'))
  resident.close()
})

console.log(`\n${passed} checks passed`)
