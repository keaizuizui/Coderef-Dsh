/**
 * Budget tests for context injection.
 *
 * The section list is not a string to be sliced: it is a set of claims of
 * different value. These tests pin down which claim gives way first, and that
 * the one line that must never disappear (the resident finding) never does.
 */
import assert from 'node:assert/strict'

import { assembleSections, createPreStepHandler } from '../src/context/index.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const HEADER = '[coderef-dsh · 项目意图]'
const L0_LINE = 'L0-0001 决策 最小权限 — 只读访问'
const L1_LINE = 'L1-0002 约束 代码风格 — 使用单引号'
const INTENT = [HEADER, L0_LINE, L1_LINE, '规则：写入命中 L0/L1 禁止面会被守卫直接拒绝。'].join('\n')
const RESIDENT = '常驻：深检 3 项'
const DREAM = '[梦] .coderef/dream/DREAM.md\n## 坑\n- [假设] 改完先跑 change_guard'

/** @param {string} text */
const hasBlankLine = text => text.includes('\n\n') || text.startsWith('\n') || text.endsWith('\n')

console.log('\n# order and budget')
const ordered = assembleSections({
  maxBytes: 4000,
  sections: [
    { name: 'resident', text: RESIDENT, priority: 1 },
    { name: 'intent', text: INTENT, priority: 2 },
    { name: 'dream', text: DREAM, priority: 3 },
    { name: 'memory', text: '[记忆] 环境事实\n- 工具：git', priority: 4 },
  ],
})
check('nothing is cut when everything fits, and order is resident / intent / dream / memory', () => {
  assert.deepEqual(ordered.dropped, [])
  assert.deepEqual(ordered.truncated, [])
  const text = ordered.text
  for (const part of [RESIDENT, HEADER, L0_LINE, '[梦]', '[记忆] 环境事实']) {
    assert.ok(text.includes(part), `${part} must survive`)
  }
  assert.ok(text.indexOf(RESIDENT) < text.indexOf(HEADER), 'resident first')
  assert.ok(text.indexOf(HEADER) < text.indexOf('[梦]'), 'intent before dream')
  assert.ok(text.indexOf('[梦]') < text.indexOf('[记忆]'), 'dream before memory')
})

const three = [RESIDENT, INTENT, DREAM].join('\n')
const overflow = assembleSections({
  maxBytes: three.length,
  sections: [
    { name: 'resident', text: RESIDENT, priority: 1 },
    { name: 'intent', text: INTENT, priority: 2 },
    { name: 'dream', text: DREAM, priority: 3 },
    { name: 'memory', text: '[记忆] 环境事实\n- 工具：git', priority: 4, regenerable: true },
  ],
})
check('over budget drops memory first and keeps resident', () => {
  assert.deepEqual(overflow.dropped, ['memory'])
  assert.deepEqual(overflow.truncated, [])
  assert.ok(overflow.text.includes(RESIDENT))
  assert.ok(!overflow.text.includes('[记忆]'))
  assert.match(overflow.text, /上下文已截断/)
})

const fakeSet = {
  dir: 'intent',
  missing: false,
  proposals: 0,
  byId: new Map(),
  active: [],
  records: [
    { id: 'L0-0001', tier: 'L0', status: 'active', title: '最小权限', statement: '只读访问，不改项目外文件' },
    { id: 'L1-0002', tier: 'L1', status: 'active', title: '风格', statement: '单引号，无分号' },
  ],
}

const tinyHandler = createPreStepHandler({
  intentSet: () => fakeSet,
  maxBytes: 60,
  oncePerTurn: true,
  readResident: async () => RESIDENT,
})
const tinyTurn = await tinyHandler(
  { agent: { session: { id: 'tiny' } }, turn: 1, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
check('under a tiny budget resident survives and intent keeps its header and L0', () => {
  const text = tinyTurn.messages[0].content[0].text
  assert.ok(text.includes(RESIDENT), 'resident is never cut')
  assert.ok(text.includes('[引用规则] 注入不是证据'), 'the citation rule is atomic too')
  assert.ok(text.includes(HEADER), 'the digest header is a hard rule too')
  assert.ok(text.includes('L0-0001'), 'L0 is never dropped')
  assert.ok(!text.includes('L1-0002'), 'lower tiers are what gives way')
})

const intentOnly = assembleSections({
  maxBytes: 40,
  sections: [{ name: 'intent', text: INTENT, priority: 2 }],
})
check('a lone oversized intent is truncated and marked', () => {
  assert.deepEqual(intentOnly.dropped, [])
  assert.deepEqual(intentOnly.truncated, ['intent'])
  assert.match(intentOnly.text, /…（已截断）/)
  assert.ok(intentOnly.text.startsWith(HEADER))
  assert.match(intentOnly.text, /上下文已截断/)
})

const longDream = assembleSections({
  maxBytes: 200,
  sections: [
    { name: 'resident', text: RESIDENT, priority: 1 },
    { name: 'intent', text: INTENT, priority: 2 },
    { name: 'dream', text: 'x'.repeat(500), priority: 3 },
  ],
})
check('a long dream is cut with an explicit marker, not silently', () => {
  assert.deepEqual(longDream.truncated, ['dream'])
  assert.ok(longDream.text.includes('x'.repeat(20)), 'the head of the dream is kept')
  assert.match(longDream.text, /…（已截断）/)
  assert.ok(longDream.text.includes(INTENT), 'intent is untouched while the dream still has room')
})

const blank = assembleSections({
  maxBytes: 100,
  sections: [
    { name: 'resident', text: RESIDENT, priority: 1 },
    { name: 'intent', text: '', priority: 2 },
    { name: 'dream', text: '   \n  ', priority: 3 },
    { name: 'memory', text: '', priority: 4 },
  ],
})
check('empty sections are skipped and leave no blank lines', () => {
  assert.equal(blank.text, RESIDENT)
  assert.ok(!hasBlankLine(blank.text))
  assert.deepEqual(blank.dropped, [])
  assert.deepEqual(blank.truncated, [])
})

const mixed = assembleSections({
  maxBytes: RESIDENT.length + 20 + 40,
  sections: [
    { name: 'resident', text: RESIDENT, priority: 1 },
    { name: 'intent', text: 'L0-0001 决策 最小权限', priority: 2 },
    { name: 'dream', text: 'y'.repeat(500), priority: 3 },
    { name: 'memory', text: '[记忆] 环境事实', priority: 4 },
  ],
})
check('dropped and truncated report exactly what happened', () => {
  assert.deepEqual(mixed.dropped, ['memory'])
  assert.deepEqual(mixed.truncated, ['dream'])
  assert.ok(mixed.text.includes(RESIDENT))
  assert.ok(!mixed.text.includes('[记忆]'))
  assert.match(mixed.text, /…（已截断）/)
})

console.log('\n# handler wiring')
const handler = createPreStepHandler({
  intentSet: () => fakeSet,
  maxBytes: 90,
  oncePerTurn: true,
  readResident: async () => '[常驻] 深检发现 1 条退化（3s 前，回合结束后自动执行）',
  readDream: async () => 'z'.repeat(600),
  readMemory: async () => '[记忆] 环境事实\n- 工具：git',
})
const injected = await handler(
  { agent: { session: { id: 'ctx-1' } }, turn: 1, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
check('the handler keeps the citation rule and the resident line even under a starving budget', () => {
  const text = injected.messages[0].content[0].text
  assert.ok(text.startsWith('[引用规则]'), 'the citation rule leads')
  assert.ok(text.includes('[常驻]'), 'resident survives')
  // Either the digest survives with its L0 intact, or it is dropped whole —
  // a half digest that lost its hard constraints is the one outcome to refuse.
  const digestPresent = text.includes('[coderef-dsh')
  assert.ok(!digestPresent || text.includes('L0-0001'), 'L0 rides along or the digest is gone')
  // cap + the atomic citation rule (39) + the one-line marker
  assert.ok(text.length <= 90 + 40 + 40, 'still within the cap plus the atomic rule and marker')
})

const memoryGone = assembleSections({
  maxBytes: RESIDENT.length + 10,
  sections: [
    { name: 'resident', text: RESIDENT, priority: 1, atomic: true },
    { name: 'intent', text: 'L0-0001 决策 最小权限', priority: 2 },
    { name: 'memory', text: 'm'.repeat(300), priority: 4 },
  ],
})
check('atomic sections are never dropped, even when they alone exceed the cap', () => {
  assert.ok(memoryGone.text.includes(RESIDENT))
  assert.ok(!memoryGone.text.includes('mmmm'))
  assert.deepEqual(memoryGone.dropped, ['memory'])
})

check('dream outranks the intent digest when the budget is tight', () => {
  // A dream note is dated; the intent digest is not. Under pressure the dated
  // one must survive, and the digest either keeps its L0 or disappears whole.
  const out = assembleSections({
    maxBytes: 60,
    sections: [
      { name: 'resident', text: '[常驻] 深检通过', priority: 1, atomic: true },
      { name: 'intent', text: '[coderef-dsh · 项目意图]\nL0-0001 ' + 'x'.repeat(200), priority: 3 },
      { name: 'dream', text: '[梦] 这条是时效性的', priority: 2 },
    ],
  })
  assert.ok(out.text.includes('[梦]'), 'the dated line survives')
  assert.ok(!out.text.includes('[coderef-dsh') || out.text.includes('L0-0001'), 'digest keeps L0 or goes')
})

console.log(`\n${passed} checks passed\n`)
