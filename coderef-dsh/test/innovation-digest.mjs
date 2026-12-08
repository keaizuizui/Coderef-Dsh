/**
 * 从人话报告挖创新传播。
 *
 * 这个模块的价值是「聚合」：1578 条零散建议 → 4 项该推行的做法。
 * 所以测试的重点是：
 *   - 同一做法要被归到一起（否则又变回一堆零散条目）
 *   - 不够普遍的不许说成「该全面推行」（那是虚报）
 *   - 没报告时不许编数字
 */
import assert from 'node:assert/strict'

import { mineInnovation } from '../src/report/innovation-digest.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 造一条 finding。 */
const f = (suggestion, category = 'quality') => ({ suggestion, category, severity: 'low' })

check('没有报告时如实说没材料，不编数字', () => {
  const r = mineInnovation([])
  assert.equal(r.state, 'unknown')
  assert.equal(r.total, 0)
  assert.match(r.summary, /还没出报告/)
})

check('字段缺失/畸形输入不抛', () => {
  assert.doesNotThrow(() => mineInnovation([null, undefined, 42, 'x', {}]))
  const r = mineInnovation([{}, { suggestion: 123 }])
  // suggestion 不是字符串的都不算材料
  assert.equal(r.state, 'unknown')
})

check('同一建议重复 N 次 → 聚合成一项，count=N', () => {
  const findings = Array.from({ length: 30 }, () => f('确认是否为公共 API，否则删除'))
  const r = mineInnovation(findings)
  assert.equal(r.opportunities.length, 1)
  assert.equal(r.opportunities[0].count, 30)
  assert.equal(r.globalCount, 1)
  assert.equal(r.state, 'attention')
})

check('同一做法只因路径/数字不同，也必须归到一起', () => {
  const findings = [
    f("为 'a' 目录创建文档，说明模块功能和用法"),
    f("为 'b' 目录创建文档，说明模块功能和用法"),
    f('为 \'c\' 目录创建文档，说明模块功能和用法'),
  ]
  const r = mineInnovation(findings)
  // 三条归一化后是同一句「为 目录创建文档，说明模块功能和用法」
  assert.equal(r.opportunities.length, 1)
  assert.equal(r.opportunities[0].count, 3)
})

check('少于阈值的建议不算「该全面推行」', () => {
  const findings = [f('改这个'), f('改那个'), f('再改一个')]
  const r = mineInnovation(findings, { globalThreshold: 20 })
  assert.equal(r.globalCount, 0)
  assert.equal(r.state, 'ok')
  assert.match(r.summary, /整体挺整齐/)
})

check('阈值可调：设成 2 就按 2 判', () => {
  const findings = [f('同一个建议'), f('同一个建议')]
  const r = mineInnovation(findings, { globalThreshold: 2 })
  assert.equal(r.globalCount, 1)
  assert.equal(r.state, 'attention')
})

check('summary 说「到处都是、一次解决」，而不是报数字', () => {
  const findings = Array.from({ length: 25 }, () => f('删除死代码'))
  const r = mineInnovation(findings)
  assert.match(r.summary, /到处都是/)
  assert.match(r.summary, /一次解决/)
  // 不写「25 处」这类数字：用户不知道门槛怎么来的，写了只是困惑。
  assert.doesNotMatch(r.summary, /\d+ 处/)
})

check('最多报 5 项（不烧光注入预算）', () => {
  // 用语义完全不同的建议（不能用编号区分——归一化会去掉数字，
  // 那是有意为之：把「3 个文件」「5 处」这类噪声合并掉）。
  const distinct = ['删除死代码', '补写文档', '加类型注解', '处理遗留待办', '删掉多余导入',
    '拆分长函数', '补单元测试', '配流水线', '接线上报', '清理配置']
  const findings = []
  for (const action of distinct) {
    for (let j = 0; j < 25; j += 1) findings.push(f(action))
  }
  const r = mineInnovation(findings)
  assert.equal(r.globalCount, 10)
  assert.equal(r.opportunities.length, 5)
})

check('长建议截断成一句话，不塞满整段', () => {
  const long = '这是一条特别长的建议。'.repeat(10)
  const findings = Array.from({ length: 25 }, () => f(long))
  const r = mineInnovation(findings)
  assert.ok(Array.from(r.opportunities[0].action).length <= 40)
})

check('接受 findings 数组或带 findings 的对象两种入参', () => {
  const findings = Array.from({ length: 25 }, () => f('删除死代码'))
  const fromArray = mineInnovation(findings)
  const fromObject = mineInnovation({ findings })
  assert.equal(fromArray.globalCount, fromObject.globalCount)
})

check('建议全空时不当成材料（避免 key 为空串）', () => {
  const r = mineInnovation([{ suggestion: '' }, { suggestion: '   ' }])
  assert.equal(r.state, 'unknown')
})

console.log(`\n  ${passed} checks passed`)
