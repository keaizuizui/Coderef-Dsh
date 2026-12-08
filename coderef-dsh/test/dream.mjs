/**
 * Dream tests (read side).
 *
 * The plugin does not make dreams — the kernel does. So what is tested here is
 * the contract the two sides share: where the file is, that it is quoted rather
 * than paraphrased, and that an absent dream stays absent instead of turning
 * into improvised text.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPreStepHandler } from '../src/context/index.js'
import { DREAM_MD, readDream } from '../src/dream/read.js'
import { loadIntents } from '../src/intent/load.js'

const here = join(import.meta.dirname, '..')
let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const SAMPLE = [
  '# Dream',
  '<!-- 梦是假设：引用前先核验 evidence，不得当作审计结论 -->',
  '',
  '## 坑',
  '- [假设] 改完 change_guard 再提交（证据：audit:coderef_change_guard）',
].join('\n')

console.log('\n# read side')
const emptyRoot = mkdtempSync(join(tmpdir(), 'coderef-dream-none-'))
const missing = await readDream(emptyRoot)
check('an absent dream reads as empty, not as an excuse to invent one', () => assert.equal(missing, ''))

const root = mkdtempSync(join(tmpdir(), 'coderef-dream-md-'))
mkdirSync(join(root, '.coderef', 'dream'), { recursive: true })
writeFileSync(join(root, DREAM_MD), `${SAMPLE}\n`, 'utf8')
const read = await readDream(root)
check('reads the path the kernel writes', () => {
  assert.match(read, /^# Dream/)
  assert.match(read, /## 坑/)
})
check('trims the trailing newline', () => assert.equal(read.endsWith('\n'), false))
check('keeps the integrity header intact', () => assert.match(read, /梦是假设/))

const blankRoot = mkdtempSync(join(tmpdir(), 'coderef-dream-blank-'))
mkdirSync(join(blankRoot, '.coderef', 'dream'), { recursive: true })
writeFileSync(join(blankRoot, DREAM_MD), '   \n\n', 'utf8')
const blank = await readDream(blankRoot)
check('a whitespace-only dream is treated as absent', () => assert.equal(blank, ''))

console.log('\n# injection')
const intents = await loadIntents(join(here, 'intent'))

function harness(readFn) {
  const handler = createPreStepHandler({
    intentSet: () => intents,
    maxBytes: 4000,
    oncePerTurn: true,
    trace: undefined,
    readDream: readFn,
  })
  return payload => handler(payload, async () => ({ kind: 'continue', messages: [] }))
}

const withDream = harness(() => readDream(root))
const dreamTurn = await withDream({ agent: { session: { id: 's1' } }, turn: 1, step: 1, signal: { aborted: false } })
check('quotes the dream instead of paraphrasing it', () => {
  const text = dreamTurn.messages[0].content[0].text
  assert.match(text, /\[梦\] \.coderef\/dream\/DREAM\.md/)
  assert.match(text, /假设，非审计结论/)
  assert.ok(text.includes(SAMPLE), 'the file content must appear verbatim')
})
check('still carries the intent digest alongside', () => {
  const text = dreamTurn.messages[0].content[0].text
  assert.match(text, /L0-0001/)
  assert.ok(text.indexOf('L0-0001') < text.indexOf('[梦]'), 'intent first, dream after')
})

const noDream = harness(async () => '')
const plainTurn = await noDream({ agent: { session: { id: 's2' } }, turn: 1, step: 1, signal: { aborted: false } })
check('says nothing when there is no dream', () => {
  assert.doesNotMatch(plainTurn.messages[0].content[0].text, /\[梦\]/)
})

const broken = harness(async () => { throw new Error('disk gone') })
const brokenTurn = await broken({ agent: { session: { id: 's3' } }, turn: 1, step: 1, signal: { aborted: false } })
check('a failing dream read does not break the turn', () => {
  assert.equal(brokenTurn.messages.length, 1)
  assert.match(brokenTurn.messages[0].content[0].text, /L0-0001/)
})

const withMemory = ((readFn, memFn) => {
  const handler = createPreStepHandler({
    intentSet: () => intents,
    maxBytes: 4000,
    oncePerTurn: true,
    trace: undefined,
    readDream: readFn,
    readMemory: memFn,
  })
  return payload => handler(payload, async () => ({ kind: 'continue', messages: [] }))
})(async () => '', async () => '[记忆] 环境事实\n- 工具：git')
const memTurn = await withMemory({ agent: { session: { id: 's5' } }, turn: 1, step: 1, signal: { aborted: false } })
check('injects the kernel environment digest', () => {
  assert.match(memTurn.messages[0].content[0].text, /\[记忆\] 环境事实/)
})

const memBroken = ((readFn, memFn) => {
  const handler = createPreStepHandler({
    intentSet: () => intents,
    maxBytes: 4000,
    oncePerTurn: true,
    trace: undefined,
    readDream: readFn,
    readMemory: memFn,
  })
  return payload => handler(payload, async () => ({ kind: 'continue', messages: [] }))
})(async () => '', async () => { throw new Error('no kernel') })
const memBrokenTurn = await memBroken({ agent: { session: { id: 's6' } }, turn: 1, step: 1, signal: { aborted: false } })
check('a failing memory read keeps the intent digest', () => {
  assert.match(memBrokenTurn.messages[0].content[0].text, /L0-0001/)
})

const huge = harness(async () => 'x'.repeat(10_000))
const hugeTurn = await huge({ agent: { session: { id: 's4' } }, turn: 1, step: 1, signal: { aborted: false } })
check('respects the injection budget', () => {
  assert.ok(hugeTurn.messages[0].content[0].text.length <= 4040)
  assert.match(hugeTurn.messages[0].content[0].text, /上下文已截断/)
})

console.log(`\n${passed} checks passed\n`)
