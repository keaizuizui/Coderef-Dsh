/**
 * 意图守卫单测：全部本地 mock，不调真内核。
 *
 * 这里最关键的比值：大多数断言都在拦「证据不足却说成已满足」。
 * 一个会把 unknown 说成 confirmed 的守卫，比没有守卫更糟——它教人别再核验。
 * 失败路径也照常断言：盘查不出来时必须出声降级，不能静默空。
 */
import assert from 'node:assert/strict'

import { createIntentGuard, GUARD_TRIGGERS } from '../src/resident/intent-guard.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 本地 mock：意图集合 + 梦文本（readDream 默认返回 Promise）。 */
function guard({ intents = [], dream = '', dreamAsync = true, log } = {}) {
  return createIntentGuard({
    intentSet: () => intents,
    readDream: dreamAsync ? async () => dream : () => dream,
    log,
  })
}

console.log('\n# 意图守卫：盘查')

await check('零意图 → 说清「没规矩可查」并给出动作，不空', async () => {
  const line = await guard({ intents: [] }).summary()
  assert.ok(line.length > 0)
  assert.match(line, /你还没说这项目要守哪些规矩/, '要说清为什么查不了')
  assert.match(line, /要现在定几条吗/, '要给出人能做的动作')
  assert.doesNotMatch(line, /无从盘查|尚未|尚无/, '不写状态转述')
  assert.ok(!/已确认|已完成/.test(line), '零意图不能出现越界完成词')
})

await check('意图有证据 → confirmed', async () => {
  const result = await guard({
    intents: ['登录修复'],
    dream: '登录修复已完成并通过回归测试',
  }).assess()
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].status, 'confirmed')
  assert.ok(result.findings[0].evidence.length > 0)
  assert.equal(result.ok, true)
})

await check('意图无证据 → unknown，不误标 confirmed', async () => {
  const result = await guard({
    intents: ['登录修复'],
    dream: '数据库迁移已完成',
  }).assess()
  assert.equal(result.findings[0].status, 'unknown')
  assert.equal(result.findings[0].evidence, null)
  assert.ok(!/已确认|已完成/.test(result.findings[0].human), '证据不足时不得出现越界词')
  assert.equal(result.ok, false)
})

await check('hypothesis 证据 → unknown（不是 confirmed）', async () => {
  const result = await guard({
    intents: ['登录修复'],
    dream: '假设：登录修复可能已完成，仍待核验',
  }).assess()
  assert.equal(result.findings[0].status, 'unknown')
  assert.ok(result.findings[0].evidence.length > 0, '保留待核验线索')
  assert.ok(!/已确认|已完成/.test(result.findings[0].human))
})

await check('矛盾证据 → contradicted', async () => {
  const result = await guard({
    intents: ['登录修复'],
    dream: '登录修复仍未完成，验证失败',
  }).assess()
  assert.equal(result.findings[0].status, 'contradicted')
  assert.match(result.findings[0].human, /跟现在实际的做法对不上/)
})

await check('readDream 返回 Promise → 正确 await', async () => {
  const result = await guard({
    intents: ['支付对账'],
    dream: '支付对账已完成',
    dreamAsync: true,
  }).assess()
  assert.equal(result.findings[0].status, 'confirmed')
})

await check('assess 抛错 → summary 降级不抛', async () => {
  const guardWithError = createIntentGuard({
    intentSet: () => ['登录修复'],
    readDream: () => { throw new Error('内核断开') },
  })
  const line = await guardWithError.summary()
  assert.match(line, /这轮读不到项目的规矩和现状/, '要说清是读不到，不是查过了')
  assert.match(line, /不确定/, '不确定就要写「不确定」')
  assert.match(line, /不是「没问题」/, '不得把查不到说成没问题')
  assert.ok(line.length > 0)
})

await check('文案是中文人话，不含技术字段名', async () => {
  const line = await guard({
    intents: ['登录修复', '支付对账', '灰度回退'],
    dream: '登录修复已完成；支付对账仍未完成',
  }).summary()
  assert.ok(/^\[规矩\] /.test(line), '标签用 [规矩]，不再用「意图守卫」这种内部代号')
  assert.ok(!/意图守卫|守卫/.test(line), '读者听不懂「守卫」')
  assert.ok(!/status|evidence|findings|hypothesis|claim_type|unknown|contradicted|\bok\b/.test(line))
  assert.ok(!line.includes('\n'), 'summary 必须是一行')
})

await check('intentSet 返回带 items 的对象也兼容', async () => {
  const guardWithItems = createIntentGuard({
    intentSet: () => ({ items: ['登录修复'] }),
    readDream: async () => '登录修复已完成',
  })
  const result = await guardWithItems.assess()
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].status, 'confirmed')
})

await check('findings 字段形状固定，status 只在三态内', async () => {
  const result = await guard({
    intents: ['登录修复', '支付对账'],
    dream: '登录修复已完成；支付对账仍未完成',
  }).assess()
  for (const finding of result.findings) {
    assert.deepEqual(Object.keys(finding).sort(), ['evidence', 'human', 'intent', 'status'])
    assert.ok(['confirmed', 'unknown', 'contradicted'].includes(finding.status))
  }
})

await check('GUARD_TRIGGERS 四类时刻且冻结', async () => {
  assert.equal(GUARD_TRIGGERS.length, 4)
  assert.ok(Object.isFrozen(GUARD_TRIGGERS))
  assert.deepEqual(GUARD_TRIGGERS.map(item => item.id), [
    'session-open', 'after-change', 'before-handoff', 'on-drift',
  ])
  for (const trigger of GUARD_TRIGGERS) assert.ok(Object.isFrozen(trigger))
})

console.log(`\n${passed} checks passed\n`)
