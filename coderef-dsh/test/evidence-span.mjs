/**
 * 论断核验的证据定位契约（借 LangExtract 的 `char_interval` + `None` 过滤惯例）。
 *
 * 四条判据：
 *   1. 每条论断都产出 `{file,start_line,end_line,status}`，status 只有 exact/approx/none；
 *   2. 定位失败不是「静默通过」，而是可计数的 none；
 *   3. confirmed 但定位失败 → 降级为无法核验，不能借用「引用已确认」；
 *   4. 聚合定位率：分母为 0 报不可算，不写 0%。
 */
import assert from 'node:assert/strict'

import {
  SPAN_STATUS,
  effectiveOutcome,
  evidenceSpan,
  groundingRate,
  shapeVerifyFindings,
  materialGuardLine,
} from '../src/tools/declarations/verify-findings.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** One kernel-shaped result entry. */
const resultOf = ({ verdict = 'confirmed', file = 'src/a.js', line = null, fileFound = true, symbols = [], title = '一条论断' } = {}) => ({
  title,
  rule: '',
  severity: 'major',
  file,
  line: null,
  verdict,
  reason: '论断引用的代码符号在项目中真实存在',
  evidence: {
    graph_exists: true,
    file,
    file_found: fileFound,
    line,
    symbols,
    entry: null,
    in_pipeline: null,
  },
})

console.log('\n# evidenceSpan：三态定位')

check('文件 + 行号 → exact', () => {
  const span = evidenceSpan(resultOf({ line: 42 }))
  assert.deepEqual(span, { file: 'src/a.js', start_line: 42, end_line: 42, status: 'exact' })
})

check('只有文件 → approx（核不到行就不冒充行级证据）', () => {
  const span = evidenceSpan(resultOf())
  assert.equal(span.status, 'approx')
  assert.equal(span.start_line, null)
  assert.equal(span.file, 'src/a.js')
})

check('符号探针的 node 定位可当证据 → exact', () => {
  const span = evidenceSpan(resultOf({
    symbols: [{ symbol: 'run', found: true, callers: 2, callees: 0, node: 'run (/p/src/a.js:7)' }],
  }))
  assert.equal(span.status, 'exact')
  assert.equal(span.file, 'src/a.js')
  assert.equal(span.start_line, 7)
})

check('文件不存在 / 没文件 / 没 evidence → none', () => {
  assert.equal(evidenceSpan(resultOf({ fileFound: false })).status, 'none')
  assert.equal(evidenceSpan(resultOf({ file: '' })).status, 'none')
  assert.equal(evidenceSpan({ verdict: 'confirmed' }).status, 'none')
  assert.equal(evidenceSpan(null).status, 'none')
})

check('status 只在声明的三态里', () => {
  const seen = new Set(SPAN_STATUS)
  for (const sample of [
    resultOf({ line: 1 }), resultOf(), resultOf({ fileFound: false }),
  ]) seen.add(evidenceSpan(sample).status)
  assert.deepEqual([...seen].sort(), ['approx', 'exact', 'none'])
})

console.log('\n# effectiveOutcome：定位失败不能算证明')

check('confirmed + none → unknown', () => {
  const finding = resultOf({ fileFound: false })
  assert.equal(effectiveOutcome(finding, evidenceSpan(finding)), 'unknown')
})

check('confirmed + exact 仍是 confirmed', () => {
  const finding = resultOf({ line: 3 })
  assert.equal(effectiveOutcome(finding, evidenceSpan(finding)), 'confirmed')
})

check('refuted 不因缺定位而改变（它不是证明）', () => {
  const finding = resultOf({ verdict: 'refuted', fileFound: false })
  assert.equal(effectiveOutcome(finding, evidenceSpan(finding)), 'refuted')
})

console.log('\n# groundingRate：零分母不可算')

check('分母为 0 时 rate=null 且说明原因', () => {
  const summary = groundingRate([])
  assert.equal(summary.total, 0)
  assert.equal(summary.rate, null)
  assert.match(summary.reason, /不可算/)
})

check('混合三态时按 exact 计率', () => {
  const summary = groundingRate([
    { status: 'exact' }, { status: 'exact' }, { status: 'approx' }, { status: 'none' },
  ])
  assert.deepEqual(
    { exact: summary.exact, approx: summary.approx, none: summary.none, total: summary.total },
    { exact: 2, approx: 1, none: 1, total: 4 },
  )
  assert.equal(summary.rate, 0.5)
})

console.log('\n# shapeVerifyFindings：报告文案')

const answer = {
  ok: true,
  count: 3,
  tally: { confirmed: 2, refuted: 0, partially_confirmed: 0, file_exists_only: 1, unverifiable: 0 },
  results: [
    resultOf({ line: 12, title: '可定位的引用已确认' }),
    resultOf({ fileFound: false, title: '内核确认但定位失败', severity: 'critical' }),
    { ...resultOf({ verdict: 'file_exists_only', title: '仅文件存在' }) },
  ],
}

const report = shapeVerifyFindings(answer, { projectRoot: '/project' })

check('可定位的 confirmed 仍渲染为「引用已确认」', () => {
  const line = report.split('\n').find(text => text.includes('可定位的引用已确认'))
  assert.match(line, /引用已确认/)
  assert.match(line, /verdict=confirmed/)
})

check('定位失败的 confirmed 被降级，且该行不出现「引用已确认」', () => {
  const line = report.split('\n').find(text => text.includes('内核确认但定位失败'))
  assert.ok(line !== undefined)
  assert.doesNotMatch(line, /引用已确认/)
  assert.match(line, /无法核验/)
  assert.match(line, /verdict=confirmed/, 'verdict 原样保留，模型能看到内核的判断')
})

check('每条论断都带一行定位说明', () => {
  assert.match(report, /定位：已定位 src\/a\.js:12/)
  assert.match(report, /定位：未定位/)
  assert.match(report, /定位：仅定位到文件/)
})

check('汇总行只数有效结论：两处 confirmed 里只有一处算「引用已确认 1 条」', () => {
  assert.match(report, /引用已确认 1 条/)
  assert.match(report, /无法核验 2 条/)
})

check('报告带聚合定位率，且写清三类计数', () => {
  assert.match(report, /证据定位率 33%/)
  assert.match(report, /精确 1 \/ 仅文件 1 \/ 未定位 1/)
})

check('口径拆开：reference_confirmed 与 logic_confirmed 分列，逻辑一律 unknown', () => {
  assert.match(report, /reference_confirmed=yes/)
  assert.match(report, /logic_confirmed=unknown/)
  assert.match(report, /只核引用，不核语义/)
})

console.log('\n# shapeVerifyFindings：material_guard（核验期间材料被改 → 结论需复算）')

check('materialGuardLine：仅 ok===false 出提示行', () => {
  assert.equal(materialGuardLine(undefined), null)
  assert.equal(materialGuardLine(null), null)
  assert.equal(materialGuardLine({ ok: true, checked: 1, changed: [], missing: [] }), null)
  assert.equal(
    materialGuardLine({ ok: false, checked: 1, changed: ['src/a.js'], missing: [] }),
    '⚠ 材料在核验期间发生变化（changed: src/a.js）→ 结论需复算',
  )
  assert.match(
    materialGuardLine({ ok: false, checked: 2, changed: [], missing: ['src/b.js'] }),
    /missing: src\/b\.js/,
  )
})

check('无 material_guard 或 ok=true → 报告逐字不变', () => {
  assert.equal(shapeVerifyFindings(answer, { projectRoot: '/project' }), report)
  assert.equal(
    shapeVerifyFindings({ ...answer, material_guard: { ok: true, checked: 3, changed: [], missing: [] } }, { projectRoot: '/project' }),
    report,
  )
  assert.doesNotMatch(report, /材料在核验期间发生变化/)
})

check('ok=false → 报告追加一行提示，既有 verdict 行不变', () => {
  const guarded = shapeVerifyFindings({
    ...answer,
    material_guard: { ok: false, checked: 3, changed: ['src/a.js'], missing: [] },
    material_note: '核验期间材料发生变化，结论需复算',
  }, { projectRoot: '/project' })
  assert.match(guarded, /⚠ 材料在核验期间发生变化（changed: src\/a\.js）→ 结论需复算/)
  assert.match(guarded, /引用已确认 1 条/)
  assert.match(guarded, /verdict=confirmed/)
  assert.ok(guarded.length > report.length)
})

console.log(`\n${passed} checks passed`)
