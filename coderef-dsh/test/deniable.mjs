/**
 * Deniability gate tests.
 *
 * The ratio matters: most cases here assert refusal of the refusal. A dream may
 * describe what it saw, how sure it is and which kind of thought it had — none
 * of that buys it the right to block a tool call. If a future change makes a
 * dream deniable, these tests fail before any guard is wired in.
 */
import assert from 'node:assert/strict'

import { assertDeniable, DENIABLE_ORIGINS } from '../src/guards/deniable.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** Denied candidates must still explain themselves. */
const assertUndeniable = (candidate, label) => {
  const verdict = assertDeniable(candidate)
  assert.equal(verdict.deniable, false, label)
  assert.equal(typeof verdict.reason, 'string', label)
  assert.ok(verdict.reason.trim().length > 0, `${label}: reason must be non-empty`)
  return verdict
}

console.log('\n# 梦不得拒绝（关键负向）')
check('dream + observation + certain 也不可拒绝', () => {
  assertUndeniable(
    { origin: 'dream', kind: 'observation', confidence: 'certain', evidence: ['audit:coderef_change_guard'] },
    'dream/observation/certain',
  )
})
check('dream + hypothesis 不可拒绝', () => {
  assertUndeniable({ origin: 'dream', kind: 'hypothesis', confidence: 'likely' }, 'dream/hypothesis')
})
check('dream + 缺 kind 不可拒绝', () => {
  assertUndeniable({ origin: 'dream', confidence: 'certain' }, 'dream/no-kind')
})
check('dream 的 reason 点明它只产假设', () => {
  const { reason } = assertDeniable({ origin: 'dream', kind: 'pitfall', confidence: 'certain' })
  assert.match(reason, /假设/)
})

console.log('\n# 意图必须有规则与证据')
check('intent + rule + 证据 可拒绝', () => {
  const verdict = assertDeniable({
    origin: 'intent',
    kind: 'rule',
    evidence: ['file:src/guards/change.js'],
  })
  assert.equal(verdict.deniable, true)
  assert.ok(verdict.reason.trim().length > 0)
})
check('intent + rule + 无证据 不可拒绝', () => {
  assertUndeniable({ origin: 'intent', kind: 'rule', evidence: [] }, 'intent/rule/empty-evidence')
})
check('intent + rule + 缺 evidence 字段 不可拒绝', () => {
  assertUndeniable({ origin: 'intent', kind: 'rule' }, 'intent/rule/no-evidence')
})
check('intent + evidence 只含空串 不可拒绝', () => {
  assertUndeniable({ origin: 'intent', kind: 'rule', evidence: ['  '] }, 'intent/rule/blank-evidence')
})
check('intent + association 不可拒绝', () => {
  assertUndeniable({ origin: 'intent', kind: 'association', evidence: ['git:HEAD'] }, 'intent/association')
})
check('intent + 缺 kind 不可拒绝', () => {
  assertUndeniable({ origin: 'intent', evidence: ['git:HEAD'] }, 'intent/no-kind')
})

console.log('\n# 内建判据是确定性来源')
check('builtin 可拒绝', () => {
  const verdict = assertDeniable({ origin: 'builtin', kind: 'rule', confidence: 'certain' })
  assert.equal(verdict.deniable, true)
  assert.ok(verdict.reason.trim().length > 0)
})

console.log('\n# 未知与坏输入')
check('unknown origin 不可拒绝', () => {
  assertUndeniable({ origin: 'unknown', kind: 'rule', evidence: ['file:x'] }, 'unknown-origin')
})
check('缺 origin 不可拒绝', () => {
  assertUndeniable({ kind: 'rule', evidence: ['file:x'] }, 'no-origin')
})
check('origin 大小写变体仍按未知处理', () => {
  assertUndeniable({ origin: 'Dream', kind: 'observation' }, 'origin-case')
})
check('null 入参不抛异常、返回不可拒绝', () => {
  assert.doesNotThrow(() => assertUndeniable(null, 'null-input'))
})
check('undefined 入参不抛异常、返回不可拒绝', () => {
  assert.doesNotThrow(() => assertUndeniable(undefined, 'undefined-input'))
})
check('字符串入参不抛异常、返回不可拒绝', () => {
  assert.doesNotThrow(() => assertUndeniable('dream', 'string-input'))
  assertUndeniable('builtin', 'string-input-builtin')
})

console.log('\n# 可审查常量')
check('DENIABLE_ORIGINS 只列出 intent 与 builtin', () => {
  assert.deepEqual([...DENIABLE_ORIGINS], ['intent', 'builtin'])
  assert.equal(DENIABLE_ORIGINS.includes('dream'), false)
})

console.log(`\n${passed} passed`)
