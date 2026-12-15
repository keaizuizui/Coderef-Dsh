/**
 * 「数字对不上」回归测试。
 *
 * 两份真实界面核对出来的病，都是同一类：同一份审计数据被数成了几套口径。
 *  1. 侧栏「常驻审计」那句和报告标题段各说各的，分项还加不出总数；
 *  2. 同一份报告里，架构汇报「需要你拍板 5 条」、技术汇报「0 条」，
 *     而那 5 条其实是「这次没检查」——系统没做事，被伪装成了决策。
 *
 * 所以这里不只断言文案，而是断言**算术**：分项之和必须等于总数，
 * 两份汇报的拍板条数必须来自同一判据。
 */
import assert from 'node:assert/strict'

import {
  auditOneLine,
  auditTally,
  renderTechReport,
} from '../src/report/tech-plain.js'
import { renderArchReport } from '../src/report/arch-plain.js'
import { assemblePlainReports } from '../src/report/assemble.js'
import { buildStateDetail } from '../src/context/state-detail.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 界面上的真实形状：4 条已核实误报 + 11 条建议项 + 5 条真问题 = 20 条。 */
const falsePositive = () => ({
  tool: 'agent', category: 'tool_misuse', severity: 'high', kind: 'defect',
  title: '[AGENT-SEC-36] 命令注入（Node）',
})
const suggestion = (i) => ({
  tool: 'matu', category: 'quality', severity: 'medium', kind: 'suggestion',
  title: `建议补充说明 ${i}`,
})
const realIssue = (i) => ({
  tool: 'x', category: 'security', severity: 'medium', kind: 'defect',
  title: `某处可疑操作 ${i}`,
})

const FIXTURE = [
  falsePositive(), falsePositive(), falsePositive(), falsePositive(),
  ...Array.from({ length: 11 }, (_, i) => suggestion(i)),
  ...Array.from({ length: 5 }, (_, i) => realIssue(i)),
]

/** 从文本里取第一个匹配到的数字。 */
const num = (text, re) => {
  const hit = text.match(re)
  assert.ok(hit, `文案里找不到 ${re}：${text}`)
  return Number(hit[1])
}

console.log('\n# 问题 1：侧栏与报告必须同一口径')

check('统一计数自带算术恒等式：不用管 + 要关注 = 总数', () => {
  const tally = auditTally(FIXTURE)
  assert.deepEqual(tally, {
    total: 20, ignore: 15, attention: 5, mustDecide: 0, discuss: 5, falsePositive: 4, suggestion: 11,
  })
  // 这就是当初对不上的根：4 + 15 = 19 ≠ 20。现在必须严丝合缝。
  assert.equal(tally.ignore + tally.attention, tally.total)
  assert.equal(tally.falsePositive + tally.suggestion, tally.ignore)
})

check('侧栏那句话的每个数都能加起来等于总数', () => {
  const tally = auditTally(FIXTURE)
  const line = auditOneLine(tally)
  const total = num(line, /^(\d+) 条里/)
  const ignore = num(line, /(\d+) 条不用你管/)
  const attention = num(line, /(\d+) 条要你拿主意/)
  assert.equal(total, 20)
  assert.equal(ignore + attention, total)
  assert.equal(num(line, /其中误报 (\d+) 条/), 4)
})

check('侧栏与报告标题段的同一分项是同一个数（不再各说各的）', () => {
  const tally = auditTally(FIXTURE)
  const line = auditOneLine(tally)
  const tech = renderTechReport(FIXTURE, { totalFiles: 113 })
  assert.equal(
    num(line, /(\d+) 条不用你管/),
    num(tech, /其中 (\d+) 条不用你管/),
    '两处的「不用你管」必须同一个数',
  )
  assert.equal(
    num(line, /(\d+) 条要你拿主意/),
    num(tech, /真正需要你关注的是 (\d+) 条/),
    '两处的「要关注」必须同一个数',
  )
  assert.equal(num(tech, /发现 (\d+) 条/), 20)
})

check('报告标题段把「不用你管」拆成误报 + 建议，加法可见', () => {
  const tech = renderTechReport(FIXTURE, { totalFiles: 113 })
  const fp = num(tech, /误报 (\d+) \+/)
  const sg = num(tech, /\+ 建议 (\d+)）/)
  assert.equal(fp, 4)
  assert.equal(sg, 11)
  assert.equal(fp + sg, num(tech, /其中 (\d+) 条不用你管/))
})

check('全是误报时：侧栏说不用你动手，报告说 0 条要关注', () => {
  const allFp = [falsePositive(), falsePositive(), falsePositive(), falsePositive()]
  const tally = auditTally(allFp)
  assert.equal(tally.attention, 0)
  assert.match(auditOneLine(tally), /没有要你动手的/)
  assert.ok(renderTechReport(allFp).includes('真正需要你关注的是 0 条'))
})

check('零发现：不说「0 条里 0 条不用管」，直接说没发现', () => {
  const tally = auditTally([])
  assert.equal(tally.total, 0)
  assert.equal(auditOneLine(tally), '这次没发现问题')
})

check('合不拢的计数一律拒收（宁可不说话，也不报错数）', () => {
  // 4 + 15 = 19 ≠ 20：正是出问题的那个组合，不许再被渲染出来。
  assert.equal(auditOneLine({ total: 20, ignore: 15, attention: 4, falsePositive: 4 }), '')
  assert.equal(auditOneLine({ total: 20, ignore: 15, attention: 5 }), '') // 缺误报数
  assert.equal(auditOneLine(null), '')
  assert.equal(auditOneLine({ total: '20', ignore: 15, attention: 5 }), '')
})

console.log('\n# 问题 2：没检查 ≠ 要你拍板')

check('架构汇报不再把「没检查」写成「你要决定」', () => {
  const out = renderArchReport({}, [], { noise: { verifiedHigh: 0, filtered: 0 } })
  assert.ok(!out.includes('是否补做这项检查'), '「是否补做这项检查」不该再出现')
  assert.ok(!out.includes('你要决定'))
  assert.ok(out.includes('## 需要你拍板的（0 条）'))
  assert.ok(out.includes('## 这次没检查的方面（5 个）'))
  assert.ok(out.includes('所以对它没有任何结论'))
})

check('没检查的方面按事实说明，不冒充分数', () => {
  const dims = [
    { id: 'alignment', score: null, status: 'unknown', reason: '未定义目标架构，请先运行 coderef_target_arch_set' },
    { id: 'docs', score: null, status: 'unknown', reason: 'Wiki 目录存在但没有 Markdown 文档' },
  ]
  const out = renderArchReport({ score: 88, audit_ran: true }, dims, { noise: { verifiedHigh: 0, filtered: 0 } })
  assert.ok(out.includes('「架构对齐」这次没检查出结论（未定义目标架构）'))
  assert.ok(out.includes('「文档覆盖」这次没检查出结论'))
  // 缺证据不是「差」，也不是「拍板」。
  assert.ok(out.includes('## 需要你拍板的（0 条）'))
  assert.ok(!out.includes('你要决定'))
})

check('分数偏低单独说建议，不混进拍板条数', () => {
  const dims = [{ id: 'findings', score: 52, status: 'ok' }]
  const out = renderArchReport(
    { score: 60, audit_ran: true },
    dims,
    { noise: { verifiedHigh: 1, filtered: 2 } },
  )
  // 拍板条数只认逐条核实后的真问题（1 条），低分维度不叠加进去。
  assert.ok(out.includes('## 需要你拍板的（1 条）'))
  assert.ok(out.includes('## 分数偏低、值得先动手的方面'))
  assert.ok(out.includes('「问题发现」只有 52 分'))
})

check('两份汇报的「需要你拍板」条数一致（同一判据，端到端）', () => {
  const findings = [falsePositive(), falsePositive(), realIssue(1), {
    tool: 'x', category: 'security', severity: 'high', kind: 'defect', title: '真高危',
  }]
  const assembled = assemblePlainReports({
    health: { score: 61, audit_ran: true, findings_count: findings.length, tally: { high: 2, medium: 2, low: 0 } },
    findings,
    dimensions: [
      { id: 'structure', score: 100, status: 'ok' },
      { id: 'alignment', score: null, status: 'unknown', reason: '未定义目标架构' },
      { id: 'docs', score: null, status: 'unknown', reason: 'Wiki 目录存在但没有 Markdown 文档' },
    ],
    meta: { project: 'x', scannedFiles: 113 },
  })
  const counts = [...assembled.markdown.matchAll(/## 需要你拍板的（(\d+) 条）/g)].map((m) => Number(m[1]))
  assert.equal(counts.length, 2, '两份汇报都应给出拍板条数')
  assert.deepEqual(counts, [1, 1], `两份汇报条数不一致：${counts}`)
  // 与统一计数同源：那 1 条就是 mustDecide。
  assert.equal(auditTally(findings).mustDecide, 1)
})

check('没有任何真问题时，两份汇报都说 0 条', () => {
  const findings = [falsePositive(), suggestion(1)]
  const assembled = assemblePlainReports({
    health: { score: 90, audit_ran: true, findings_count: 2 },
    findings,
    dimensions: [{ id: 'structure', score: 100, status: 'ok' }],
    meta: { scannedFiles: 10 },
  })
  const counts = [...assembled.markdown.matchAll(/## 需要你拍板的（(\d+) 条）/g)].map((m) => Number(m[1]))
  assert.deepEqual(counts, [0, 0])
})

console.log('\n# 侧栏明细与四行同源')

check('有统一计数时，明细说话和那一行一样（分项相加等于总数）', () => {
  const detail = JSON.parse(buildStateDetail({
    report: {
      available: true, totalFiles: 113, high: 4, medium: 15, low: 1, top: [],
      tally: auditTally(FIXTURE),
    },
  }))
  assert.match(detail.report.scope, /审计 113 文件/)
  assert.match(detail.report.scope, /20 条：15 条不用管 \/ 5 条要关注/)
})

check('计数加不拢时退回原始分级，只标来源，不写对不齐的件数', () => {
  const detail = JSON.parse(buildStateDetail({
    report: {
      available: true, totalFiles: 113, high: 4, medium: 15, low: 1, top: [],
      // 4 + 15 ≠ 20：真实出过的那种脏数据
      tally: { total: 20, ignore: 15, attention: 4 },
    },
  }))
  assert.match(detail.report.scope, /按原始分级/)
  // 原始分级与 coderef_audit 的当次分级对不齐：不再把三档数字写进注入。
  assert.doesNotMatch(detail.report.scope, /高危 4|中危 15|低危 1/)
})

console.log(`\n  ${passed} checks passed`)
