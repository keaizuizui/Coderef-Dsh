/**
 * 配置模块的判据（V1-V7）。
 *
 * 为什么这个模块值得单独测：
 * 「要不要人看一眼」是一个**会改变行为**的开关，不是文案开关。
 * 它一旦静默失效，用户会以为「已经设成不用管了」，而系统仍在等人——
 * 那种状态下用户不会去看日志，只会觉得这东西坏了。
 *
 * 全部静态，不起内核：`node test/config-policy.mjs` 秒级完成。
 */
import assert from 'node:assert/strict'

import {
  CONFIRM_MODES,
  DEFAULTS,
  normalizeConfig,
  needsHumanConfirm,
  forbidsSelfSign,
  describePolicy,
} from '../src/config.js'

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
    // 这里必须当场把退出码改掉，不能只记消息等末尾汇总：
    // 万一后面还有代码抛异常提前退出，汇总跑不到，这一条就会以 PASS 上报。
    // （本项目 test/suite-selfaudit.mjs 的 A8 会抓这种写法——它抓到过本文件。）
    process.exitCode = 1
    failures.push(`${label}：${error?.message ?? error}`)
  }
}

console.log('\n# V1 默认值')

check('默认是不用看（auto）', () => {
  assert.equal(DEFAULTS.confirm, 'auto')
})

check('什么都不传 → auto', () => {
  assert.equal(normalizeConfig(undefined).confirm, 'auto')
  assert.equal(normalizeConfig({}).confirm, 'auto')
  assert.equal(normalizeConfig(null).confirm, 'auto')
})

check('默认下不需要人点头', () => {
  assert.equal(needsHumanConfirm(DEFAULTS.confirm), false)
})

console.log('\n# V2 三个合法值')

check('三个模式都被接受', () => {
  for (const mode of CONFIRM_MODES) {
    assert.equal(normalizeConfig({ confirm: mode }).confirm, mode)
  }
})

check('大小写与空格被归一', () => {
  assert.equal(normalizeConfig({ confirm: ' REVIEW ' }).confirm, 'review')
  assert.equal(normalizeConfig({ confirm: 'Auto' }).confirm, 'auto')
})

console.log('\n# V3 布尔别名（写 true/false 的人不该被当成配错）')

check('confirm: true → review', () => {
  const got = normalizeConfig({ confirm: true })
  assert.equal(got.confirm, 'review')
  assert.deepEqual(got.warnings, [])
})

check('confirm: false → auto', () => {
  const got = normalizeConfig({ confirm: false })
  assert.equal(got.confirm, 'auto')
  assert.deepEqual(got.warnings, [])
})

console.log('\n# V4 配错不抛异常，退回默认并说明')

check('乱写的值退回默认', () => {
  const got = normalizeConfig({ confirm: '随便看看' })
  assert.equal(got.confirm, 'auto')
  assert.equal(got.warnings.length, 1)
  assert.match(got.warnings[0], /confirm/)
})

check('配错时给出合法值清单', () => {
  const got = normalizeConfig({ confirm: 'yes' })
  assert.match(got.warnings[0], /auto/)
  assert.match(got.warnings[0], /review/)
  assert.match(got.warnings[0], /strict/)
})

check('非对象的整个配置被忽略', () => {
  assert.equal(normalizeConfig('auto').confirm, 'auto')
  assert.equal(normalizeConfig(42).confirm, 'auto')
})

console.log('\n# V5 策略 → 是否等人')

check('auto 不等人', () => {
  assert.equal(needsHumanConfirm('auto'), false)
})

check('review 等人', () => {
  assert.equal(needsHumanConfirm('review'), true)
})

check('strict 等人', () => {
  assert.equal(needsHumanConfirm('strict'), true)
})

console.log('\n# V6 strict 额外禁自签')

check('只有 strict 禁自签', () => {
  assert.equal(forbidsSelfSign('auto'), false)
  assert.equal(forbidsSelfSign('review'), false)
  assert.equal(forbidsSelfSign('strict'), true)
})

console.log('\n# V7 三种策略必须说人话，且互不相同')

check('三种策略都有可读说明', () => {
  const seen = new Set()
  for (const mode of CONFIRM_MODES) {
    const text = describePolicy(mode)
    assert.ok(typeof text === 'string' && text.length > 4, `${mode} 没有说明`)
    seen.add(text)
  }
  assert.equal(seen.size, CONFIRM_MODES.length, '三种策略的说明不能重复，否则用户分不出差别')
})

if (failures.length > 0) {
  console.log(`\n合计：通过 ${pass} 项，失败 ${failures.length} 项`)
  for (const line of failures) console.log(`  FAIL ${line}`)
  process.exitCode = 1
} else {
  console.log(`\n合计：通过 ${pass} 项，失败 0 项`)
  console.log(`\n${pass} checks passed`)
}
