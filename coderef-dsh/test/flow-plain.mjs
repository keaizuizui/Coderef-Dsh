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

/** 取「还没开始」的折叠行（未运行流程不应铺成表格）。 */
function pendingLine(out, count) {
  const line = out.split('\n').find(item => item.startsWith(`还没开始（${count} 条）`))
  assert.ok(line, `缺少「还没开始（${count} 条）」折叠行：\n${out}`)
  return line
}

check('全空输入：5 条流程都在，但收敛成一行，不铺成表格', () => {
  const out = renderFlowReport()
  assert.equal(out.split('\n').some(line => line.startsWith('|')), false, '未运行的流程不应产生表格')
  const line = pendingLine(out, 5)
  for (const key of Object.keys(CHAIN_PLAIN)) {
    assert.ok(line.includes(CHAIN_PLAIN[key].name), `折叠行缺少「${CHAIN_PLAIN[key].name}」`)
    assert.ok(line.includes('还没开始'))
  }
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

check('0 步是还没开始，不算卡住，也不占表格行', () => {
  const out = renderFlowReport({
    probe: { stepsCompleted: 0, stepsTotal: 7, complete: false },
  })
  assert.equal(out.split('\n').some(line => line.startsWith('|')), false, '0 步流程不应进表格')
  const line = pendingLine(out, 5)
  assert.ok(line.includes(CHAIN_PLAIN.probe.name), line)
  assert.ok(line.includes('还没开始'))
  const stuck = section(out, '卡在哪')
  assert.ok(!stuck.includes(CHAIN_PLAIN.probe.name), stuck)
  assert.ok(stuck.includes('没有卡住的流程'))
})

check('缺流程：未运行项仍出现在折叠行里并标还没开始；已跑的才进表格', () => {
  const out = renderFlowReport({
    asset: { stepsCompleted: 2, stepsTotal: 6, complete: false },
  })
  const assetRow = rowOf(out, CHAIN_PLAIN.asset.name)
  assert.ok(assetRow.includes('进行中'), assetRow)
  const line = pendingLine(out, 4)
  assert.ok(line.includes(CHAIN_PLAIN.retrofit.name), line)
  assert.ok(line.includes('还没开始'))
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

check('常驻链空：折叠行里写还没开始并说明何时用上', () => {
  const out = renderFlowReport({})
  assert.equal(out.split('\n').some(line => line.startsWith('|')), false)
  const line = pendingLine(out, 5)
  assert.ok(line.includes(CHAIN_PLAIN.resident.name), line)
  assert.ok(line.includes('还没开始'), line)
  assert.ok(line.includes('自动在后台检查'), line)
})

check('CHAIN_PLAIN 冻结且顺序/名称正确', () => {
  assert.ok(Object.isFrozen(CHAIN_PLAIN))
  assert.deepEqual(Object.keys(CHAIN_PLAIN), ['probe', 'retrofit', 'asset', 'governance', 'resident'])
  assert.equal(CHAIN_PLAIN.probe.name, '改动前的七步检查')
  assert.equal(CHAIN_PLAIN.probe.order, 1)
  assert.equal(CHAIN_PLAIN.resident.order, 5)
})

console.log(`\n  ${passed} checks passed`)
