/**
 * 自动审计的调度判据（S1-S6）。
 *
 * 为什么单独测：这个调度器会**真的去读磁盘、跑 11 个检测器**。
 * 它的三条约束（有改动才跑 / 防抖 / 限频）任何一条失效，后果都是
 * 用户的机器被一个后台进程反复扫盘——那种问题在界面上完全看不出来，
 * 只会感觉「越用越卡」。所以必须用判据钉住，而不是靠「我记得写了」。
 *
 * 这里测的是纯判据（不真跑内核）：把 shouldAutoAudit 与配置归一验到位。
 * 真跑链路已在实机验证（见提交说明）。
 */
import assert from 'node:assert/strict'

import { normalizeConfig, shouldAutoAudit, describeAuditPolicy, DEFAULTS } from '../src/config.js'

let pass = 0
/** @type {string[]} */
const failures = []

/**
 * @param {string} label
 * @param {() => void} fn
 */
function check(label, fn) {
  try {
    fn()
    pass += 1
  } catch (error) {
    process.exitCode = 1
    failures.push(`${label}：${error?.message ?? error}`)
  }
}

console.log('\n# S1 manual 下绝不自动跑')

check('auditAuto=manual 时 shouldAutoAudit 为 false', () => {
  assert.equal(shouldAutoAudit(normalizeConfig({ auditAuto: 'manual' }).auditAuto), false)
})

check('写 false / off / never 都等于 manual', () => {
  for (const raw of [false, 'off', 'never', 'OFF', ' Never ']) {
    assert.equal(normalizeConfig({ auditAuto: raw }).auditAuto, 'manual', `${JSON.stringify(raw)} 应判为 manual`)
  }
})

console.log('\n# S2 auto 下才自动跑')

check('默认与 auto 都允许自动', () => {
  assert.equal(shouldAutoAudit(DEFAULTS.auditAuto), true)
  assert.equal(shouldAutoAudit(normalizeConfig({ auditAuto: 'auto' }).auditAuto), true)
})

check('写 true / on / always 都等于 auto', () => {
  for (const raw of [true, 'on', 'always', 'ON', ' Always ']) {
    assert.equal(normalizeConfig({ auditAuto: raw }).auditAuto, 'auto', `${JSON.stringify(raw)} 应判为 auto`)
  }
})

console.log('\n# S3 配错不能静默变回 auto（否则用户以为关了其实还开着）')

check('非法值退回默认，且给出 warning', () => {
  const got = normalizeConfig({ auditAuto: '偶尔跑跑' })
  assert.equal(got.auditAuto, 'auto', '退回默认')
  assert.equal(got.warnings.length, 1, '必须说明')
  assert.match(got.warnings[0], /auditAuto/, '要点名是哪个键')
  assert.match(got.warnings[0], /auto/, '要给出合法值')
  assert.match(got.warnings[0], /manual/, '要给出合法值')
})

console.log('\n# S4 两个开关互不干扰')

check('confirm 与 auditAuto 是独立的两个决定', () => {
  const a = normalizeConfig({ confirm: 'strict', auditAuto: 'manual' })
  assert.equal(a.confirm, 'strict')
  assert.equal(a.auditAuto, 'manual')
  const b = normalizeConfig({ confirm: 'auto', auditAuto: 'auto' })
  assert.equal(b.confirm, 'auto')
  assert.equal(b.auditAuto, 'auto')
})

console.log('\n# S5 说明必须让人读懂差别')

check('两种策略的说明不一样，且各自说清了资源代价', () => {
  const auto = describeAuditPolicy('auto')
  const manual = describeAuditPolicy('manual')
  assert.notEqual(auto, manual)
  // manual 要让人知道「不占后台」；auto 要让人知道「会自动扫」
  assert.match(manual, /自己触发|不占后台/)
  assert.match(auto, /自动/)
})

console.log('\n# S6 非对象输入不炸')

check('传入字符串/数字/数组都不抛', () => {
  for (const raw of ['auto', 42, [], null, true]) {
    assert.doesNotThrow(() => normalizeConfig(raw), `${JSON.stringify(raw)} 不该抛`)
  }
})

if (failures.length > 0) {
  console.log(`\n合计：通过 ${pass} 项，失败 ${failures.length} 项`)
  for (const line of failures) console.log(`  FAIL ${line}`)
} else {
  console.log(`\n合计：通过 ${pass} 项，失败 0 项`)
  console.log(`\n${pass} checks passed`)
}
