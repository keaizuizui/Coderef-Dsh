/**
 * 「五个方面」分项数据源测试。
 *
 * 背景：内核 `coderef_interpret(action=health)` 只给总分和审计分级，
 * 报告页那五行曾恒为「证据不足」。本用例钉住两件事：
 *   1. 内核记分卡有真分项时，对应方面必须显示真实结论；
 *   2. 没有可靠分项时不许拿 tally / findings.category 编出五个方面。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPlainReportWriter } from '../src/report/plain-page.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
const quiet = { warn() {}, info() {}, debug() {} }
const INDEX = ['.coderef', 'report', 'plain', 'index.md']

const STATUS = { available: true, totalFiles: 12, scanTs: '2026-12-09 11:59:14' }
const HEALTH = {
  ok: true,
  audit_ran: true,
  score: 64,
  score_label: '有偏高风险',
  findings_count: 20,
  // 审计分级：绝不能摊成五个架构方面
  tally: { high: 4, medium: 15, low: 1 },
}
// 真实 findings 的形状：category 是规则分类（cicd/config/…），不是维度
const FINDINGS = [
  { tool: 'matu', category: 'cicd', severity: 'medium', kind: 'defect', title: '[MAT-CI-01] CI/CD 流水线 - fail' },
  { tool: 'matu', category: 'config', severity: 'info', kind: 'advice', title: '[MAT-CFG-02] 配置模板 - warn' },
]

const rowOf = (md, name) => md.split('\n').find((line) => line.startsWith(`| ${name} |`)) || ''
/** 只数「五个方面」这一节的表，别把技术汇报里的表也算进来。 */
const dimRows = md => md.split('## 五个方面分别怎么样')[1]?.split('\n## ')[0]
  .split('\n')
  .filter((line) => line.startsWith('| ')
    && !line.startsWith('| 方面') && !line.startsWith('|---')) ?? []

function writeCard(root, card) {
  mkdirSync(join(root, '.coderef'), { recursive: true })
  writeFileSync(join(root, '.coderef', 'scorecard.json'), JSON.stringify(card), 'utf8')
}

function render(root, { archData, status = STATUS, findings = FINDINGS } = {}) {
  const writer = createPlainReportWriter({
    projectRoot: () => root,
    probe: { status: () => status, allFindings: () => findings.map(f => ({ ...f })) },
    chains: () => ({}),
    archData,
    log: quiet,
  })
  const result = writer.regenerate()
  assert.equal(result.ok, true, result.reason ?? '')
  return readFileSync(join(root, ...INDEX), 'utf8')
}

// ── 1. 记分卡有真分项：对应方面显示真实结论，没证据的方面仍证据不足 ──
const fresh = mkdtempSync(join(tmpdir(), 'dims-fresh-'))
writeCard(fresh, {
  generated_at: '2026-12-09T12:00:30+08:00',
  dimensions: [
    { id: 'structure', score: 100, status: 'ok' },
    { id: 'alignment', score: null, status: 'unknown', reason: '未定义目标架构' },
    { id: 'findings', score: 52, status: 'ok' },
    { id: 'governance', score: 100, status: 'ok' },
    { id: 'docs', score: null, status: 'unknown', reason: '没有 Markdown 文档' },
  ],
})
const freshMd = render(fresh, { archData: () => ({ health: HEALTH }) })

check('有可信分项时，代码结构显示「好」和真实分数，不再是证据不足', () => {
  const row = rowOf(freshMd, '代码结构')
  assert.match(row, /\| 好 \|/)
  assert.match(row, /100 分/)
  assert.doesNotMatch(row, /证据不足/)
})

check('问题发现显示「差」和 52 分（分数来自记分卡，不是 tally）', () => {
  const row = rowOf(freshMd, '问题发现')
  assert.match(row, /\| 差 \|/)
  assert.match(row, /52 分/)
  assert.doesNotMatch(row, /证据不足/)
})

check('没有证据的方面仍是证据不足，并保留内核给的原因', () => {
  for (const name of ['架构对齐', '文档覆盖']) {
    const row = rowOf(freshMd, name)
    assert.match(row, /证据不足/, row)
    assert.match(row, /无法判断/, row)
  }
  assert.match(rowOf(freshMd, '架构对齐'), /未定义目标架构/)
})

check('五个方面仍然刚好五行，顺序不变', () => {
  assert.equal(dimRows(freshMd).length, 5)
  for (const name of ['代码结构', '架构对齐', '问题发现', '治理闭环', '文档覆盖']) {
    assert.ok(rowOf(freshMd, name), `缺少方面：${name}`)
  }
})
rmSync(fresh, { recursive: true, force: true })

// ── 2. 只有 findings + tally：五行必须保持证据不足 ──
const noSource = mkdtempSync(join(tmpdir(), 'dims-none-'))
const noneMd = render(noSource, { archData: () => ({ health: HEALTH }) })

check('findings 的 category 和 tally 都不被当成五个方面', () => {
  const rows = dimRows(noneMd)
  assert.equal(rows.length, 5)
  assert.ok(rows.every(row => row.includes('证据不足')), rows.join('\n'))
  assert.doesNotMatch(noneMd, /\|\s*高危\s*\|/)
  assert.doesNotMatch(noneMd, /\|\s*中危\s*\|/)
  assert.doesNotMatch(noneMd, /\|\s*低危\s*\|/)
})
rmSync(noSource, { recursive: true, force: true })

// ── 3. 调用方显式给的 dimensions 优先（保留扩展点，不与别的取数路径打架） ──
const explicit = mkdtempSync(join(tmpdir(), 'dims-explicit-'))
writeCard(explicit, {
  generated_at: '2026-12-09T12:00:30+08:00',
  dimensions: [{ id: 'structure', score: 10, status: 'ok' }],
})
const explicitMd = render(explicit, {
  archData: () => ({ health: HEALTH, dimensions: [{ id: 'structure', score: 90, status: 'ok' }] }),
})

check('显式 dimensions 优先于落盘记分卡', () => {
  const row = rowOf(explicitMd, '代码结构')
  assert.match(row, /90 分/)
  assert.doesNotMatch(row, /10 分/)
})
rmSync(explicit, { recursive: true, force: true })

// ── 4. 旧记分卡：旧分数不能冒充本轮结论 ──
const stale = mkdtempSync(join(tmpdir(), 'dims-stale-'))
writeCard(stale, {
  generated_at: '2026-12-04T10:04:51+08:00',
  dimensions: [
    { id: 'structure', score: 100, status: 'ok' },
    { id: 'findings', score: 52, status: 'ok' },
  ],
})
const staleMd = render(stale, { archData: () => ({ health: HEALTH }) })

check('记分卡比本轮检查旧时，旧分数降级为证据不足并说清原因', () => {
  const row = rowOf(staleMd, '代码结构')
  assert.match(row, /证据不足/, row)
  assert.match(row, /比本轮检查.*旧/, row)
  assert.doesNotMatch(row, /100 分/)
  assert.doesNotMatch(rowOf(staleMd, '问题发现'), /52 分/)
})
rmSync(stale, { recursive: true, force: true })

console.log(`\n  ${passed} checks passed`)
