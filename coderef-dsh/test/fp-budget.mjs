/**
 * 误报过滤回归门（fp-budget）。
 *
 * 为什么需要它：误报登记最危险的失败不是「没登记」，而是「登记太宽」——
 * 一条 `rule` / `file` 条目能把同规则的真问题一起吞掉，报告立刻变干净，
 * 没人知道少报了什么。这里用一小份人工语料（已知误报 3 / 真问题 5 / 边界 2）
 * 把每条生效条目按住：
 *
 *   B1 每条 active 条目必须至少命中 1 次（登记的条目得真的有用）；
 *   B2 同一 entry 命中不得超过 3 个不同位置（超过就是宽口径，不是在登记某处）；
 *   B3 真问题与边界语料**一律不得**被抑制（边界=同规则不同片段，指纹必须失配）；
 *   B4 新条目必须同时带正例（known-fp）与反例（real/boundary）语料；
 *   B5 按维度过滤比例 ≤35% 预算（首轮只告警，不拦）；
 *   B6 项目自己的 `.coderef/dsh/false-positives.json` 若存在，结构必须可读，
 *      且其条目同样要过 B4（没有语料的新条目不允许悄悄上线）。
 *
 * 运行：node test/fp-budget.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  activeEntries,
  fpMatchForFinding,
  isReasonSubstantial,
  loadFpStore,
  validateEntries,
} from '../src/report/fp-store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = dirname(HERE)
const REPO = resolve(PKG, '..')
const FIXTURES = join(HERE, 'fixtures', 'fp-corpus')

/** 预算：单维度过滤占比上限；首轮只告警。 */
const DIMENSION_BUDGET = 0.35
/** 单条登记最多命中几个不同位置。 */
const MAX_LOCATIONS_PER_ENTRY = 3
/** 活跃条目上限（与 scripts/fp-entry.mjs 一致）。 */
const MAX_ACTIVE = 200

let passed = 0
const failures = []
/** 告警不改变退出码：首轮先让人看见比例，不拦交付。 */
const warnings = []

/** @param {string} label @param {() => void} fn */
function check(label, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push(label)
    process.exitCode = 1
    console.log(`  NOT OK  ${label}\n    ${String(error?.message ?? error).replace(/\n/g, '\n    ')}`)
  }
}

/** @param {string} file @returns {any} */
function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

const corpus = readJson(join(FIXTURES, 'corpus.json'))
const fixtureStore = readJson(join(FIXTURES, 'store.json'))

const cases = Array.isArray(corpus?.cases) ? corpus.cases : []
/** 语料 → 与内核 findings 同形的对象（rule/file/line/snippet）。 */
const findings = cases.map(item => ({
  id: item.id,
  expectation: item.expectation,
  dimension: item.dimension ?? 'unknown',
  rule: item.rule_id,
  file: item.file,
  line: item.line_hint,
  ...(typeof item.snippet === 'string' && item.snippet.length > 0 ? { snippet: item.snippet } : {}),
  title: `[${item.rule_id}] corpus ${item.id}`,
  severity: 'high',
  kind: 'defect',
}))

const entries = validateEntries(Array.isArray(fixtureStore?.entries) ? fixtureStore.entries : [], 'fixture store')
const active = activeEntries(entries)

console.log(`# 误报回归门（语料 ${cases.length} 例，夹具条目 ${active.length} 条生效）\n`)

console.log('# 语料规模')
check('语料恰为 已知误报 3 / 真问题 5 / 边界 2', () => {
  const count = kind => cases.filter(item => item.expectation === kind).length
  assert.equal(count('known-fp'), 3, `已知误报语料不是 3 例：${count('known-fp')}`)
  assert.equal(count('real'), 5, `真问题语料不是 5 例：${count('real')}`)
  assert.equal(count('boundary'), 2, `边界语料不是 2 例：${count('boundary')}`)
  assert.equal(cases.length, 10)
})

check('每条语料都能在 fixtures 里找到对应文件', () => {
  for (const item of cases) {
    assert.ok(existsSync(join(FIXTURES, item.file)), `语料文件不存在：${item.file}`)
  }
})

console.log('\n# B1/B2：每条 active 条目必须命中，且不得过宽')
/** entry.id → 命中位置集合 */
const hitsByEntry = new Map(active.map(entry => [entry.id, new Set()]))
const suppressed = new Set()

for (const finding of findings) {
  const hit = fpMatchForFinding(finding, active, { root: FIXTURES })
  if (hit === null) continue
  suppressed.add(finding.id)
  hitsByEntry.get(hit.entry.id)?.add(`${finding.file}:${finding.line}`)
}

check('每条 active 条目至少命中 1 次', () => {
  const idle = [...hitsByEntry.entries()].filter(([, hits]) => hits.size === 0).map(([id]) => id)
  assert.deepEqual(idle, [], `这些条目一条都没命中：${idle.join('、')}`)
})

check(`同一 entry 命中不超过 ${MAX_LOCATIONS_PER_ENTRY} 个不同位置`, () => {
  const tooBroad = [...hitsByEntry.entries()]
    .filter(([, hits]) => hits.size > MAX_LOCATIONS_PER_ENTRY)
    .map(([id, hits]) => `${id}(${hits.size})`)
  assert.deepEqual(tooBroad, [], `这些条目太宽：${tooBroad.join('、')}`)
})

console.log('\n# B3：真问题与边界语料不得被抑制')
check('真问题（5 例）一条都没有被抑制', () => {
  const leaked = findings
    .filter(finding => finding.expectation === 'real' && suppressed.has(finding.id))
    .map(finding => finding.id)
  assert.deepEqual(leaked, [], `真问题被当成误报吞掉了：${leaked.join('、')}`)
})

check('边界语料（2 例）一条都没有被抑制（指纹失配必须放行）', () => {
  const leaked = findings
    .filter(finding => finding.expectation === 'boundary' && suppressed.has(finding.id))
    .map(finding => finding.id)
  assert.deepEqual(leaked, [], `边界语料被抑制：${leaked.join('、')}（源码变了还按旧指纹吞）`)
})

check('已知误报（3 例）全部被登记命中', () => {
  const missed = findings
    .filter(finding => finding.expectation === 'known-fp' && !suppressed.has(finding.id))
    .map(finding => finding.id)
  assert.deepEqual(missed, [], `已登记却仍报出来：${missed.join('、')}`)
})

console.log('\n# B4：新条目必须同时带正例与反例语料')
/** @param {any[]} list @param {string} label */
function checkCorpusCoverage(list, label) {
  const byRule = ruleId => cases.filter(item => item.rule_id === ruleId)
  const problems = []
  for (const entry of list) {
    const ruleId = String(entry?.rule_id ?? '')
    const related = byRule(ruleId)
    const positive = related.filter(item => item.expectation === 'known-fp')
    const negative = related.filter(item => item.expectation === 'real' || item.expectation === 'boundary')
    if (positive.length === 0) problems.push(`${entry.id}（${ruleId}）缺正例语料`)
    if (negative.length === 0) problems.push(`${entry.id}（${ruleId}）缺反例语料`)
    if (!isReasonSubstantial(entry.reason)) problems.push(`${entry.id} 的 reason 不足 12 字`)
    if (entry.kind === 'rule' || entry.kind === 'file') {
      // 宽口径条目要显式承认影响范围：这里只做提醒，真正的确认在登记脚本。
      warnings.push(`${entry.id} 是 ${entry.kind} 粒度：影响整个${entry.kind === 'rule' ? `规则 ${ruleId}` : `文件 ${entry.file}`}`)
    }
  }
  assert.deepEqual(problems, [], `${label}：${problems.join('；')}`)
}

check('夹具条目全都有正例 + 反例语料', () => {
  checkCorpusCoverage(active, '夹具 store')
})

console.log('\n# B5：按维度过滤比例预算（≤35%，首轮只告警）')
const dimensions = [...new Set(findings.map(finding => finding.dimension))]
for (const dimension of dimensions) {
  const inDimension = findings.filter(finding => finding.dimension === dimension)
  const filtered = inDimension.filter(finding => suppressed.has(finding.id)).length
  const ratio = inDimension.length === 0 ? 0 : filtered / inDimension.length
  console.log(`  ${dimension}: 过滤 ${filtered}/${inDimension.length}（${Math.round(ratio * 100)}%）`)
  if (ratio > DIMENSION_BUDGET) {
    warnings.push(`${dimension} 维度过滤占比 ${Math.round(ratio * 100)}% 超过预算 ${DIMENSION_BUDGET * 100}%（首轮只告警）`)
  }
}
check('按维度过滤比例可计算且不超过 100%', () => {
  for (const dimension of dimensions) {
    const inDimension = findings.filter(finding => finding.dimension === dimension)
    const filtered = inDimension.filter(finding => suppressed.has(finding.id)).length
    assert.ok(filtered <= inDimension.length, `${dimension} 维度过滤数大于发现数`)
  }
})

const globalRatio = findings.length === 0 ? 0 : suppressed.size / findings.length
console.log(`\n  合计：过滤 ${suppressed.size}/${findings.length}（${Math.round(globalRatio * 100)}%）`)

console.log('\n# B6：项目运行时登记表')
const projectStore = join(REPO, '.coderef', 'dsh', 'false-positives.json')
check('项目 fp-store 若存在，结构必须可读且条目带语料', () => {
  if (!existsSync(projectStore)) {
    console.log('    （项目还没有 false-positives.json，跳过：这不代表「没有误报」）')
    return
  }
  const store = loadFpStore({ root: REPO })
  const storeActive = activeEntries(store.entries)
  assert.ok(storeActive.length <= MAX_ACTIVE, `生效条目 ${storeActive.length} 条超过上限 ${MAX_ACTIVE}`)
  checkCorpusCoverage(storeActive, '项目 store')
})

if (warnings.length > 0) {
  console.log('\n# 告警（不改变退出码，首轮先看见）')
  for (const warning of warnings) console.log(`  注意：${warning}`)
}

console.log(`\n${passed} checks passed`)
if (failures.length > 0) {
  console.log(`失败 ${failures.length} 项：${failures.join(' / ')}`)
  process.exitCode = 1
}
