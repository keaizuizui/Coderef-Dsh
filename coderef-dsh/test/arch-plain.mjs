/**
 * 架构汇报人话渲染测试。
 *
 * 重点不是「排版好看」，而是「不撒谎」：
 * 证据不足不能说成差、不能编 0 分、缺的方面要说没检查、不能漏出工具名。
 */
import assert from 'node:assert/strict'

import { DIMENSION_PLAIN, renderArchReport } from '../src/report/arch-plain.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 从报告中取出某一方面的表格行。 */
const rowOf = (out, name) => out.split('\n').find((line) => line.startsWith(`| ${name} |`)) || ''

const health = {
  score: 64,
  score_label: '项目存在中等偏高的风险，建议优先处理高危项。',
  findings_count: 20,
  tally: { high: 4, medium: 15, low: 1 },
  top_risks: ['项目没有 docs/ 目录', '[IRON-SEC-01] 硬编码凭据'],
  kg_stats: { node_count: 169, edge_count: 95 },
  data_age_days: 1.2,
  data_stale: false,
  audit_ran: true,
}

const dimensions = [
  { id: 'structure', score: 100, status: 'ok', name: '结构健康', weight: 0.25 },
  { id: 'alignment', score: null, status: 'unknown', reason: '未定义目标架构，请先运行 coderef_target_arch_set' },
  { id: 'findings', score: 52, status: 'ok', name: '审计发现', weight: 0.25 },
  { id: 'governance', score: 100, status: 'ok', name: '治理闭环', weight: 0.15 },
  { id: 'docs', score: null, status: 'unknown', reason: 'Wiki 目录存在但没有 Markdown 文档' },
]

const report = renderArchReport(health, dimensions, { project: 'coderef-dsh' })

check('Markdown 六个段落齐全', () => {
  for (const heading of [
    '# 架构汇报（给不懂代码的人看）',
    '## 一句话结论',
    '## 你的项目现在长什么样',
    '## 五个方面分别怎么样',
    '## 需要你拍板的',
    '## 如果只做一件事',
  ]) {
    assert.ok(report.includes(heading), `缺少段落：${heading}`)
  }
})

check('结论里的分数来自输入（64）', () => {
  assert.ok(report.includes('这次拿到 64 分'))
})

check('分数变化时跟着变，不写死', () => {
  const out = renderArchReport({ ...health, score: 88, score_label: '整体很稳。' }, dimensions)
  assert.ok(out.includes('这次拿到 88 分'))
  assert.ok(!out.includes('这次拿到 64 分'))
})

check('图谱数字正确：169 个模块 / 95 条依赖', () => {
  assert.ok(report.includes('169 个模块'))
  assert.ok(report.includes('95 条依赖关系'))
})

check('分项高分显示「好」', () => {
  const row = rowOf(report, '代码结构')
  assert.ok(row.includes('| 好 |'), row)
  assert.ok(row.includes('100 分'), row)
})

check('分项低分显示「差」', () => {
  const row = rowOf(report, '问题发现')
  assert.ok(row.includes('| 差 |'), row)
  assert.ok(row.includes('52 分'), row)
})

check('证据不足显示「证据不足」且写「无法判断」，不写「差」', () => {
  const row = rowOf(report, '架构对齐')
  assert.ok(row.includes('证据不足'), row)
  assert.ok(row.includes('无法判断'), row)
  assert.ok(!row.includes('| 差 |'), row)
  assert.ok(!row.includes('0 分'), row)
})

check('证据不足的原因翻成人话，不漏工具名', () => {
  const row = rowOf(report, '架构对齐')
  assert.ok(row.includes('未定义目标架构'), row)
  assert.ok(!row.includes('请先运行'), row)
})

check('全文不出现 coderef_ 工具名', () => {
  assert.ok(!/coderef_/i.test(report), '报告里漏出了工具名')
})

check('缺的维度写「这次没检查」，且状态是证据不足', () => {
  const out = renderArchReport({}, [dimensions[0]])
  const row = rowOf(out, '架构对齐')
  assert.ok(row.includes('这次没检查'), row)
  assert.ok(row.includes('证据不足'), row)
})

check('五个方面永远都在（缺的标未检查）', () => {
  const tableRows = report.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| 方面') && !line.startsWith('|---'))
  assert.equal(tableRows.length, 5, `表格应有 5 行，实际 ${tableRows.length}`)
  for (const name of ['代码结构', '架构对齐', '问题发现', '治理闭环', '文档覆盖']) {
    assert.ok(rowOf(report, name), `缺少方面：${name}`)
  }
})

check('空输入不崩溃，仍有完整文案', () => {
  const out = renderArchReport()
  assert.equal(typeof out, 'string')
  assert.ok(out.length > 0)
  assert.ok(out.includes('## 如果只做一件事'))
  const rows = out.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| 方面') && !line.startsWith('|---'))
  assert.equal(rows.length, 5)
  assert.ok(rows.every((line) => line.includes('证据不足')))
})

check('null / 非法输入不抛异常', () => {
  const out = renderArchReport(null, null, null)
  assert.equal(typeof out, 'string')
  assert.ok(out.includes('先不下结论') || out.includes('打不了分'))
})

check('含「如果只做一件事」，且优先指向高危问题', () => {
  assert.ok(report.includes('## 如果只做一件事'))
  assert.ok(report.includes('先处理这 4 个高危问题'), report.split('## 如果只做一件事')[1])
})

check('过期数据会被标注', () => {
  const out = renderArchReport({ ...health, data_stale: true }, dimensions)
  assert.ok(out.includes('可能已经过期'))
})

check('未审计（无分）不说成好', () => {
  const out = renderArchReport({ audit_ran: false, score: null }, [])
  assert.ok(out.includes('打不了分'))
  assert.ok(!out.includes('属于好'))
})

check('报告里没有「权重 / 口径」这类黑话', () => {
  assert.ok(!/权重|口径/.test(report), '出现技术黑话')
})

check('状态阈值：85 好 / 60 一般 / 59 差', () => {
  const out = renderArchReport(health, [
    { id: 'structure', score: 85, status: 'ok' },
    { id: 'governance', score: 60, status: 'ok' },
    { id: 'docs', score: 59, status: 'ok' },
  ])
  assert.ok(rowOf(out, '代码结构').includes('| 好 |'))
  assert.ok(rowOf(out, '治理闭环').includes('| 一般 |'))
  assert.ok(rowOf(out, '文档覆盖').includes('| 差 |'))
})

check('DIMENSION_PLAIN 冻结且五项名称正确', () => {
  assert.ok(Object.isFrozen(DIMENSION_PLAIN))
  assert.deepEqual([...Object.keys(DIMENSION_PLAIN)], ['structure', 'alignment', 'audit', 'governance', 'docs'])
  assert.equal(DIMENSION_PLAIN.structure.name, '代码结构')
  assert.equal(DIMENSION_PLAIN.audit.name, '问题发现')
  for (const item of Object.values(DIMENSION_PLAIN)) {
    assert.ok(Object.isFrozen(item))
    assert.ok(item.metaphor.length > 0)
    assert.ok(item.why.length > 0)
  }
})

console.log(`\n  ${passed} checks passed`)
