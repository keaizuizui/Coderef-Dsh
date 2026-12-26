/**
 * 口径语义指纹（P0）：`.coderef/scorecard.json` 是按「当时的权重/阈值/等级线」
 * 算的；口径一改，旧分数就不再代表现行口径。这里把「口径」做成可比的指纹：
 *
 *   1. Node 侧的 `criteriaDigest()` 与 Python 内核 `_criteria_digest()` 必须
 *      算出同一串（两边同构，否则比对永远不等）；
 *   2. 改任意一项语义字段（权重/阈值/等级线/描述）指纹就变；只改无关字段
 *      （如 version 字符串）指纹不变；
 *   3. 报告页读到「卡片口径指纹 ≠ 当前口径指纹」时，旧分数降级为「按旧口径、
 *      需重算」，不把旧口径的读数当现行结论；
 *   4. 卡片没有口径指纹（旧版内核产物）→ 不比对、不装作比过。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { canonicalJson, criteriaDigest, normalizeCriteria } from '../src/report/criteria-fingerprint.js'
import { createPlainReportWriter } from '../src/report/plain-page.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
const quiet = { warn() {}, info() {}, debug() {} }

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const WEIGHTS = join(REPO_ROOT, 'coderef-ai', 'core', 'scorecard_weights.json')

const sample = {
  dimensions: [
    { id: 'structure', name: '结构健康', weight: 0.25, desc: '循环依赖', source_tool: 'coderef_arch_audit' },
    { id: 'findings', name: '审计发现', weight: 0.25, desc: '按严重度扣分', source_tool: 'coderef_audit' },
  ],
  thresholds: { min_score: 60, fail_on_below: false },
  grades: { A: 85, B: 70, C: 55 },
}

console.log('\n# 口径指纹：语义字段变了就变')

check('同样的口径必得同样的指纹（确定性）', () => {
  assert.equal(criteriaDigest(sample), criteriaDigest(structuredClone(sample)))
})

check('改权重 → 指纹变', () => {
  const changed = structuredClone(sample)
  changed.dimensions[0].weight = 0.3
  assert.notEqual(criteriaDigest(sample), criteriaDigest(changed))
})

check('改阈值 → 指纹变', () => {
  const changed = structuredClone(sample)
  changed.thresholds.min_score = 70
  assert.notEqual(criteriaDigest(sample), criteriaDigest(changed))
})

check('改等级线 → 指纹变', () => {
  const changed = structuredClone(sample)
  changed.grades.C = 60
  assert.notEqual(criteriaDigest(sample), criteriaDigest(changed))
})

check('改维度描述（口径文案）→ 指纹变', () => {
  const changed = structuredClone(sample)
  changed.dimensions[0].desc = '循环依赖、上帝模块'
  assert.notEqual(criteriaDigest(sample), criteriaDigest(changed))
})

check('改无关字段（version 字符串）→ 指纹不变', () => {
  const changed = { ...structuredClone(sample), version: '9.9.9' }
  assert.equal(criteriaDigest(sample), criteriaDigest(changed))
})

check('输入不合法（无 dimensions / 权重非法）→ 返回空串，不编指纹', () => {
  assert.equal(criteriaDigest(null), '')
  assert.equal(criteriaDigest({}), '')
  assert.equal(criteriaDigest({ dimensions: [{ id: 'x', weight: -1 }] }), '')
})

check('canonicalJson：键序无关、无空格', () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}')
  assert.equal(canonicalJson({ a: [2, 1] }), '{"a":[2,1]}')
})

console.log('\n# 与 Python 内核同构（跨语言必须算出同一串）')

check('Node criteriaDigest(scorecard_weights.json) == Python _criteria_digest(default_config())', () => {
  const py = execFileSync(
    process.env.CODEREF_PYTHON || 'python',
    ['-c', [
      'import sys; sys.path.insert(0, ".")',
      'from core.scorecard import default_config, _criteria_digest',
      'print(_criteria_digest(default_config()))',
    ].join('; ')],
    { cwd: join(REPO_ROOT, 'coderef-ai'), encoding: 'utf8' },
  ).trim()
  const raw = JSON.parse(execFileSync(process.execPath, ['-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(WEIGHTS)}, 'utf8'))`], { encoding: 'utf8' }))
  const node = criteriaDigest(raw)
  assert.equal(node, py, `Node=${node} / Python=${py}：两边口径指纹不同构，读取侧比对永远不等`)
})

console.log('\n# 报告页：口径变了 → 旧分数降级（不把旧口径当现行结论）')

const DIM = (extra = {}) => ({
  id: 'structure', name: '结构健康', weight: 0.25, desc: '', source_tool: 'coderef_arch_audit',
  score: 88, status: 'ok', ...extra,
})
const cardOf = (digest) => ({
  generated_at: '2026-12-07T10:00:00+08:00',
  dimensions: [DIM()],
  ...(digest === undefined ? {} : { criteria_digest: digest }),
})

/** 造一个报告页写入器（含可选的口径指纹）。 */
function makeWriter(root, options = {}) {
  return createPlainReportWriter({
    projectRoot: () => root,
    probe: { status: () => ({ available: true, totalFiles: 5, scanTs: '2026-12-07 09:00:00', high: 0, medium: 0, low: 0 }), allFindings: () => [] },
    chains: () => ({}),
    archData: () => ({ health: null, askHuman: true }),
    log: quiet,
    ...options,
  })
}

/** 在项目根里写一张 scorecard 卡片。 */
function putCard(root, card) {
  mkdirSync(join(root, '.coderef'), { recursive: true })
  writeFileSync(join(root, '.coderef', 'scorecard.json'), JSON.stringify(card))
}

const NOW = 'sha256:' + 'a'.repeat(64)

check('卡片口径指纹 == 当前口径 → 分数照常使用', () => {
  const root = mkdtempSync(join(tmpdir(), 'criteria-same-'))
  process.on('exit', () => rmSync(root, { recursive: true, force: true }))
  putCard(root, cardOf(NOW))
  const out = makeWriter(root, { criteriaDigestNow: () => NOW }).regenerate()
  assert.equal(out.ok, true, out.reason ?? '')
  const html = readFileSync(join(root, '.coderef', 'report', 'plain', 'index.html'), 'utf8')
  assert.match(html, /88/, '口径一致时应显示分数 88')
  assert.doesNotMatch(html, /按旧口径/)
})

check('卡片口径指纹 != 当前口径 → 旧分数降级为「按旧口径、需重算」', () => {
  const root = mkdtempSync(join(tmpdir(), 'criteria-changed-'))
  process.on('exit', () => rmSync(root, { recursive: true, force: true }))
  putCard(root, cardOf(NOW))
  const out = makeWriter(root, { criteriaDigestNow: () => 'sha256:' + 'b'.repeat(64) }).regenerate()
  assert.equal(out.ok, true, out.reason ?? '')
  const html = readFileSync(join(root, '.coderef', 'report', 'plain', 'index.html'), 'utf8')
  assert.match(html, /按旧口径/, '口径变化必须把旧分数标出来')
  assert.doesNotMatch(html, /（权重 0\.25）>88</, '口径变化时不应再把旧分数当现行结论显示')
})

check('卡片无口径指纹（旧内核）→ 不比对、不装作比过（分数照常但不标「按旧口径」）', () => {
  const root = mkdtempSync(join(tmpdir(), 'criteria-legacy-'))
  process.on('exit', () => rmSync(root, { recursive: true, force: true }))
  putCard(root, cardOf(undefined))
  const out = makeWriter(root, { criteriaDigestNow: () => NOW }).regenerate()
  assert.equal(out.ok, true, out.reason ?? '')
  const html = readFileSync(join(root, '.coderef', 'report', 'plain', 'index.html'), 'utf8')
  assert.doesNotMatch(html, /按旧口径/)
})

console.log(`\n${passed} checks passed`)
