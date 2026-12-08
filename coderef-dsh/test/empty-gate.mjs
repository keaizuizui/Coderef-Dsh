/**
 * 共享空值闸门（F §5 ③）——3 条真断言。
 *
 * 零数据不许说"良好"，闸门自己坏了也不放行，主 AI 与子 agent 必须走
 * 同一个实例、同一个函数（引用相等），而不是各写各的两份。
 */
import assert from 'node:assert/strict'

import {
  createEmptyGate,
  gateForPrimary,
  governanceReport,
  sharedEmptyGate,
} from '../src/observation/empty-gate.js'
import { subagentEmptyGate, subagentGovernanceReport } from '../src/roles/subagent.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# 共享空值闸门：零数据不放大、异常不放行、主路径与子 agent 同源')

check('1. 零治理数据 → 报告含「不可评」，不含「良好」', () => {
  // 内核的典型失败形状：status 成功、驱动量 count=0，却自带 health_hint「良好」。
  const zeroGovernance = { status: 'ok', count: 0, health_hint: '良好' }
  const report = governanceReport(zeroGovernance)
  assert.equal(report.usable, false)
  assert.match(report.verdict, /不可评/)
  assert.doesNotMatch(report.verdict, /良好/)

  const verdict = sharedEmptyGate.inspect(zeroGovernance)
  assert.equal(verdict.usable, false)
  assert.match(verdict.degradedText, /不可评/)
})

check('2. 闸门自身抛错 → 降级「不可评」，不放行', () => {
  const broken = createEmptyGate({ explain() { throw new Error('reader exploded') } })
  const verdict = broken.inspect({ status: 'ok', count: 5 })
  assert.equal(verdict.usable, false, '闸门抛错不能放行，即使数据看着是 5')
  assert.match(verdict.degradedText, /不可评/)
  assert.match(verdict.reason, /reader exploded/)
  // inspect 本身也绝不把异常抛给调用方。
  assert.doesNotThrow(() => broken.inspect({ status: 'ok', count: 5 }))
})

check('3. 子 agent 与主 AI 走同一闸门（引用相等）', () => {
  assert.equal(subagentEmptyGate, gateForPrimary())
  assert.equal(subagentEmptyGate, sharedEmptyGate)
  assert.equal(subagentGovernanceReport, governanceReport)
  // 同一个实例对同一份零治理数据给出同一句"不可评"。
  assert.equal(subagentGovernanceReport({ status: 'ok', count: 0, health_hint: '良好' }).verdict,
    governanceReport({ status: 'ok', count: 0, health_hint: '良好' }).verdict)
})

console.log(`\n${passed} passed\n`)
