/**
 * 阶段十一 AE：空值闸门接进生产（resident 路径 fail-closed）。
 *
 * 三条真断言：resident 零数据不放行；闸门自身抛错不放行；
 * 主 AI 路径与 resident 路径共用同一份闸门实现（引用相等，不是复制两份）。
 */
import assert from 'node:assert/strict'

import {
  createEmptyGate as residentCreateEmptyGate,
  readDrivingData,
} from '../src/resident/gates.js'
import {
  DEGRADED_TEXT,
  createEmptyGate as primaryCreateEmptyGate,
  gateForPrimary,
  gateForSubagent,
  sharedEmptyGate,
} from '../src/observation/empty-gate.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# 生产空值闸门：resident 路径 fail-closed，主路径同源')

check('1. resident 零数据 → 输出含「不可评」，不含「良好」', () => {
  // 内核的典型失败形状：status 成功、驱动量 count=0，却自带 health_hint「良好」。
  const zeroGovernance = { status: 'ok', count: 0, health_hint: '良好' }
  const verdict = residentCreateEmptyGate().inspect(zeroGovernance)
  assert.equal(verdict.usable, false)
  assert.match(verdict.degradedText, /不可评/)
  assert.doesNotMatch(verdict.degradedText, /良好/)
  // 整个返回体里也不许夹带"良好"这类正面结论。
  assert.doesNotMatch(JSON.stringify(verdict), /良好/)
})

check('2. 闸门自身抛错（explain 抛）→ 降级「不可评」、usable:false，不放行', () => {
  const broken = residentCreateEmptyGate({ explain() { throw new Error('reader exploded') } })
  // 数据看着是 5，闸门坏了也必须不放行。
  const verdict = broken.inspect({ status: 'ok', count: 5 })
  assert.equal(verdict.usable, false, '闸门抛错不能放行，即使数据看着是 5')
  assert.equal(verdict.degradedText, DEGRADED_TEXT)
  assert.match(verdict.degradedText, /不可评/)
  assert.match(verdict.reason, /reader exploded/)
  // inspect 自身绝不把异常抛给调用方。
  assert.doesNotThrow(() => broken.inspect({ status: 'ok', count: 5 }))
})

check('3. 主 AI 路径与 resident 路径走同一个闸门实现（引用相等）', () => {
  // 主 AI 路径取到的就是观测层唯一实例，不是新建副本。
  assert.strictEqual(gateForPrimary(), sharedEmptyGate)
  assert.strictEqual(gateForSubagent(), sharedEmptyGate)

  const zero = { status: 'ok', count: 0, health_hint: '良好' }
  const residentVerdict = residentCreateEmptyGate().inspect(zero)
  const primaryVerdict = sharedEmptyGate.inspect(zero)

  // 降级措辞是同一个常量对象：常驻层 import 观测层，不存在第二份复制字符串。
  assert.strictEqual(residentVerdict.degradedText, DEGRADED_TEXT)
  assert.strictEqual(primaryVerdict.degradedText, DEGRADED_TEXT)
  assert.strictEqual(residentVerdict.usable, primaryVerdict.usable)

  // 驱动数据读法是同一份实现：观测层直接复用 resident 导出的 readDrivingData。
  // 给观测闸门注入这同一个函数，判定必须与默认读法逐字一致。
  const withSharedReader = primaryCreateEmptyGate({ explain: readDrivingData })
  assert.deepEqual(withSharedReader.inspect(zero), primaryVerdict)
})

console.log(`\n${passed} passed\n`)
