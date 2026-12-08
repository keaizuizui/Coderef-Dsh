/**
 * 流程调度汇报（人话版）纯渲染测试。
 *
 * 重点不是「能渲染」，而是「不撒谎」：
 * 未启动写还没开始、走完写已走完、0 步不算卡住、内部字段名绝不出现在正文里。
 */
import assert from 'node:assert/strict'

import { CHAIN_PLAIN, renderFlowReport } from '../src/report/flow-plain.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 取表格里某条流程所在的行，取不到就断言失败。 */
function rowOf(out, name) {
  const line = out.split('\n').find(item => item.startsWith('|') && item.includes(name))
  assert.ok(line, `表格里缺少「${name}」这一行`)
  return line
}

/** 取某一个小节正文。 */
function section(out, title) {
  const marker = `## ${title}`
  const start = out.indexOf(marker)
  assert.notEqual(start, -1, `缺少小节「${title}」`)
  const after = out.slice(start + marker.length)
  const next = after.indexOf('\n## ')
  return (next === -1 ? after : after.slice(0, next)).trim()
}

check('全空输入：5 条流程都在，且都写还没开始，不崩', () => {
  const out = renderFlowReport()
  const body = out.split('\n').filter(line => line.startsWith('|') && !line.includes('---') && !line.includes('| 流程 |'))
  assert.equal(body.length, 5)
  assert.ok(body.every(line => line.includes('还没开始')))
})

check('探查链走到 3/7：显示第 3 步 / 共 7 步且进行中', () => {
  const out = renderFlowReport({
    probe: { stage: 'probe-verify', stepsCompleted: 3, stepsTotal: 7, complete: false },
  })
  const row = rowOf(out, CHAIN_PLAIN.probe.name)
  assert.ok(row.includes('第 3 步 / 共 7 步'), row)
  assert.ok(row.includes('进行中'), row)
  assert.ok(row.includes('还要做：'), row)
})

check('complete=true：写已走完，不是百分比', () => {
  const out = renderFlowReport({
    probe: { stepsCompleted: 7, stepsTotal: 7, complete: true },
  })
  const row = rowOf(out, CHAIN_PLAIN.probe.name)
  assert.ok(row.includes('已走完'), row)
  assert.ok(row.includes('全部 7 步走完'), row)
  assert.ok(!out.includes('100%'))
})

check('0 步是还没开始，不算卡住', () => {
  const out = renderFlowReport({
    probe: { stepsCompleted: 0, stepsTotal: 7, complete: false },
  })
  const row = rowOf(out, CHAIN_PLAIN.probe.name)
  assert.ok(row.includes('还没开始'), row)
  const stuck = section(out, '卡在哪')
  assert.ok(!stuck.includes(CHAIN_PLAIN.probe.name), stuck)
  assert.ok(stuck.includes('没有卡住的流程'))
})

check('缺流程：该行仍存在并标还没开始', () => {
  const out = renderFlowReport({
    asset: { stepsCompleted: 2, stepsTotal: 6, complete: false },
  })
  const row = rowOf(out, CHAIN_PLAIN.retrofit.name)
  assert.ok(row.includes('还没开始'), row)
  assert.ok(row.includes('存量改造（反推需求）'))
})

check('输出不含 stepsCompleted / stepsTotal / sessionId / stageId 等字段名', () => {
  const out = renderFlowReport({
    probe: { stepsCompleted: 3, stepsTotal: 7, complete: false },
    asset: { stepsCompleted: 1, stepsTotal: 6, complete: false },
    resident: { runs: 1, last: { verdict: '深检通过：未发现变更退化' } },
  })
  assert.ok(!/stepsCompleted|stepsTotal|sessionId|stageId/.test(out), out)
})

check('包含卡在哪、下一步建议两个小节且建议非空', () => {
  const out = renderFlowReport({
    probe: { stepsCompleted: 3, stepsTotal: 7, complete: false },
  })
  assert.ok(out.includes('## 卡在哪'))
  const advice = section(out, '下一步建议')
  assert.ok(advice.length > 0, advice)
  assert.ok(advice.includes('建议'), advice)
})

check('数字来自输入：5/9 原样出现', () => {
  const out = renderFlowReport({
    probe: { stepsCompleted: 5, stepsTotal: 9, complete: false },
  })
  assert.ok(out.includes('第 5 步 / 共 9 步'), out)
})

check('治理链传字符串：能正常显示进度', () => {
  const out = renderFlowReport({ governance: '治理进度：② 定标（待确认） / ⑤' })
  const row = rowOf(out, CHAIN_PLAIN.governance.name)
  assert.ok(row.includes('定标'), row)
  assert.ok(row.includes('进行中'), row)
  assert.ok(!row.includes('治理进度：'), row)
})

check('常驻链有 last.verdict：显示人话结论', () => {
  const out = renderFlowReport({
    resident: {
      runs: 1,
      last: { at: Date.now(), findings: 0, high: 0, verdict: '深检通过：未发现变更退化' },
    },
  })
  const row = rowOf(out, CHAIN_PLAIN.resident.name)
  assert.ok(row.includes('深检通过：未发现变更退化'), row)
  assert.ok(row.includes('已自动检查 1 轮'), row)
  assert.ok(row.includes('在后台待命'), row)
})

check('常驻链空：写还没开始并说明何时用上', () => {
  const out = renderFlowReport({})
  const row = rowOf(out, CHAIN_PLAIN.resident.name)
  assert.ok(row.includes('还没开始'), row)
  assert.ok(row.includes('自动在后台检查'), row)
})

check('CHAIN_PLAIN 冻结且顺序/名称正确', () => {
  assert.ok(Object.isFrozen(CHAIN_PLAIN))
  assert.deepEqual(Object.keys(CHAIN_PLAIN), ['probe', 'retrofit', 'asset', 'governance', 'resident'])
  assert.equal(CHAIN_PLAIN.probe.name, '改动前的七步检查')
  assert.equal(CHAIN_PLAIN.probe.order, 1)
  assert.equal(CHAIN_PLAIN.resident.order, 5)
})

console.log(`\n  ${passed} checks passed`)
