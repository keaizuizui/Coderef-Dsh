/**
 * 结论—证据成对（claim–evidence，6.6.36）：
 * 一条结论必须能落到「文件:行 + 短指纹 + 新鲜度」；没有定位的只作线索、不当结论。
 *
 * 钉住的契约：
 *   - shortSha 只认合法 sha256，截前 8 位；畸形输入 → null（不瞎截）；
 *   - evidenceOf：定位文件 → fresh（有记录指纹则比对：一致 fresh / 不一致 stale）；
 *     文件不存在 → missing；项目根外 → unproven；无文件/无根 → null；
 *   - attachClaimEvidence 只加字段不改原数组；无根时不加字段（渲染保持旧输出）；
 *   - 报告（tech-plain）：带 claimEvidence → 定位行附「证据 sha256:… · fresh」；
 *     无定位（null）→ 多一行「证据：未定位…」；无该字段 → 与旧输出逐字一致；
 *   - 注入（架构身份）：传 projectRoot 时证据引用附短指纹 + 新鲜度；不传时逐字不变；
 *     真实 pre-step 接线把 projectRoot 传进渲染器。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FRESHNESS,
  attachClaimEvidence,
  claimOf,
  clipClaimLines,
  evidenceOf,
  evidenceTag,
  locatorOf,
  renderClaimLine,
  shortSha,
  unlocatedNote,
} from '../src/report/claim-evidence.js'
import { renderTechReport } from '../src/report/tech-plain.js'
import { createPlainReportWriter } from '../src/report/plain-page.js'
import { createPreStepHandler, renderArchitectureIdentity } from '../src/context/index.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-claim-evidence-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, 'src'), { recursive: true })
const FILE = 'src/app.js'
writeFileSync(join(root, FILE), 'export function run() {\n  return 1\n}\n')
const sha = (await import('node:crypto')).createHash('sha256').update('export function run() {\n  return 1\n}\n').digest('hex')

console.log('\n# 1. 短指纹与定位解析')

await check('shortSha：带前缀/裸 hex 都截前 8 位小写；非法输入 → null', () => {
  assert.equal(shortSha(`sha256:${sha}`), `sha256:${sha.slice(0, 8)}`)
  assert.equal(shortSha(sha.toUpperCase()), `sha256:${sha.slice(0, 8)}`)
  assert.equal(shortSha('sha256:abc'), null)
  assert.equal(shortSha(''), null)
  assert.equal(shortSha(null), null)
  assert.deepEqual([...FRESHNESS], ['fresh', 'stale', 'missing', 'unproven'])
})

await check('locatorOf：兼容 file_path/file/path 与 line/line_number', () => {
  assert.deepEqual(locatorOf({ file_path: 'a.js', line: 3 }), { file: 'a.js', line: 3 })
  assert.deepEqual(locatorOf({ file: 'b.js', line_number: 9 }), { file: 'b.js', line: 9 })
  assert.deepEqual(locatorOf({ path: 'c.js' }), { file: 'c.js', line: 0 })
  assert.deepEqual(locatorOf({}), { file: '', line: 0 })
  assert.deepEqual(locatorOf(null), { file: '', line: 0 })
})

console.log('\n# 2. 证据指针（evidenceOf / claimOf）')

await check('定位文件存在 → fresh + 8 位短指纹（现算 sha256）', () => {
  const ev = evidenceOf(root, { file: FILE, line: 2 })
  assert.ok(ev !== null)
  assert.equal(ev.file, FILE)
  assert.equal(ev.line, 2)
  assert.equal(ev.sha256, `sha256:${sha}`)
  assert.equal(ev.fp, `sha256:${sha.slice(0, 8)}`)
  assert.equal(ev.freshness, 'fresh')
  assert.ok(!('reason' in ev), 'fresh 不应带 reason')
})

await check('记录指纹一致 → fresh；不一致 → stale 且带原因', () => {
  const same = evidenceOf(root, { file: FILE, line: 2 }, { recordedSha: sha })
  assert.equal(same?.freshness, 'fresh')
  const other = evidenceOf(root, { file: FILE, line: 2 }, { recordedSha: 'f'.repeat(64) })
  assert.equal(other?.freshness, 'stale')
  assert.match(other?.reason ?? '', /需复检|不一致/)
  // 也认 finding 自带的 evidenceFingerprint.sha256
  const embedded = evidenceOf(root, { file: FILE, line: 2, evidenceFingerprint: { sha256: `sha256:${'0'.repeat(64)}` } })
  assert.equal(embedded?.freshness, 'stale', '旧结论自带记录指纹时能判出 stale')
})

await check('文件不存在 → missing（fp/sha256 为 null）；无文件 → null；无根 → null', () => {
  const miss = evidenceOf(root, { file: 'src/gone.js', line: 1 })
  assert.equal(miss?.freshness, 'missing')
  assert.equal(miss?.fp, null)
  assert.equal(miss?.sha256, null)
  assert.match(miss?.reason ?? '', /不存在|missing|ENOENT/i)
  assert.equal(evidenceOf(root, { line: 3 }), null, '没有文件 = 未定位')
  assert.equal(evidenceOf('', { file: FILE, line: 1 }), null, '没有项目根无法核验')
  assert.equal(evidenceOf(root, null), null)
})

await check('项目根之外（../ 逃逸）→ unproven，不拿外部文件当证据', () => {
  const ev = evidenceOf(root, { file: '../outside.txt', line: 1 })
  assert.equal(ev?.freshness, 'unproven')
  assert.equal(ev?.fp, null)
})

await check('claimOf 给出 located 布尔；renderClaimLine 只输出有证据的结论行', () => {
  assert.equal(claimOf(root, { file: FILE, line: 2 }).located, true)
  assert.equal(claimOf(root, { line: 2 }).located, false)
  const ev = evidenceOf(root, { file: FILE, line: 2 })
  const line = renderClaimLine({ text: '命令注入', evidence: ev })
  assert.match(line, /^- 命令注入（证据：src\/app\.js:2 · sha256:[0-9a-f]{8} · fresh）$/)
  assert.equal(renderClaimLine({ text: '命令注入', evidence: null }), '', '无证据不输出结论行')
  assert.equal(evidenceTag(null), '')
})

await check('unlocatedNote：没文件 / 文件在但读不到，两种说法都写明「只作线索」', () => {
  assert.match(unlocatedNote({ line: 2 }), /未定位.*只作线索/)
  assert.match(unlocatedNote({ file: 'src/gone.js', line: 2 }), /未定位.*只作线索/)
})

await check('clipClaimLines：超预算截断并报告丢弃条数（保靠前的）', () => {
  const lines = ['- 结论一（证据：a.js:1）', '- 结论二（证据：b.js:2）', '- 结论三（证据：c.js:3）']
  const all = clipClaimLines(lines, 1000)
  assert.equal(all.lines.length, 3)
  assert.equal(all.dropped, 0)
  const cut = clipClaimLines(lines, 25)
  assert.deepEqual(cut.lines, [lines[0]])
  assert.equal(cut.dropped, 2)
  assert.deepEqual(clipClaimLines(lines, 0), { lines: [], dropped: 3 })
})

console.log('\n# 3. 报告：评价指针与无定位口径')

await check('attachClaimEvidence：只加字段不改原对象；无根时原样返回不添字段', () => {
  const input = [{ rule_id: 'R1', file_path: FILE, line: 2 }, { rule_id: 'R2' }]
  const out = attachClaimEvidence(root, input)
  assert.equal(out !== input, true)
  assert.equal(out[0].claimEvidence?.freshness, 'fresh')
  assert.equal(out[1].claimEvidence, null, '无文件 = null（未定位）')
  assert.equal('claimEvidence' in input[0], false, '不改原对象')
  assert.equal(attachClaimEvidence('', input), input, '无根：原样返回（渲染保持旧输出）')
})

await check('renderTechReport：有证据 → 定位行附「证据 sha256:… · fresh」', () => {
  const findings = attachClaimEvidence(root, [
    { rule_id: 'AGENT-SEC-01', severity: 'high', title: '命令注入', file_path: FILE, line: 2, snippet: 'run()' },
  ])
  const md = renderTechReport(findings, { scannedFiles: 3 })
  assert.match(md, /证据 sha256:[0-9a-f]{8} · fresh/)
  assert.match(md, /### 问题 1：/)
})

await check('renderTechReport：无定位 → 多一行「证据：未定位」，不当确定结论', () => {
  const findings = attachClaimEvidence(root, [
    { rule_id: 'MAT-CFG-01', severity: 'high', title: '缺少配置', snippet: '' },
  ])
  const md = renderTechReport(findings, { scannedFiles: 3 })
  assert.match(md, /- \*\*证据\*\*：未定位/)
})

await check('renderTechReport：没有 claimEvidence 字段（旧调用/纯文本测试）→ 输出不含证据行/证据指纹', () => {
  const md = renderTechReport(
    [{ rule_id: 'AGENT-SEC-01', severity: 'high', title: '命令注入', file_path: FILE, line: 2, snippet: 'run()' }],
    { scannedFiles: 3 },
  )
  assert.doesNotMatch(md, /证据 sha256/)
  assert.doesNotMatch(md, /证据\*\*：未定位/)
})

console.log('\n# 4. 注入：架构身份证据补指纹（真实 pre-step 接线）')

const IDENTITY = [{
  class_name: 'FooBot',
  verdicts: ['活跃真身'],
  refs: [{ file: FILE, line: 2, sym: 'FooBot' }],
}]

await check('renderArchitectureIdentity：不传 projectRoot → 输出与旧版逐字一致', () => {
  const text = renderArchitectureIdentity(IDENTITY)
  assert.match(text, /证据：src\/app\.js:2 FooBot/)
  assert.doesNotMatch(text, /sha256:/)
})

await check('renderArchitectureIdentity：传 projectRoot → 证据引用附短指纹 + fresh；无文件 → missing', () => {
  const text = renderArchitectureIdentity(IDENTITY, { projectRoot: root })
  assert.match(text, new RegExp(`证据：src/app\\.js:2 FooBot［sha256:${sha.slice(0, 8)} · fresh］`))
  const gone = renderArchitectureIdentity(
    [{ class_name: 'Gone', verdicts: ['孤本'], refs: [{ file: 'src/gone.js', line: 1, sym: 'Gone' }] }],
    { projectRoot: root },
  )
  assert.match(gone, /证据：src\/gone\.js:1 Gone［无指纹 · missing］/)
})

await check('真实 pre-step：projectRoot 传进架构身份渲染，注入文本带证据指纹', async () => {
  const EMPTY_SET = { dir: 'intent', missing: true, records: [], active: [], byId: new Map(), proposals: 0 }
  const handler = createPreStepHandler({
    intentSet: () => EMPTY_SET,
    maxBytes: 8000,
    oncePerTurn: true,
    projectRoot: () => root,
    readArchitecture: async () => IDENTITY,
  })
  const result = await handler(
    { agent: { session: { id: 'claim-evidence-s' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  const text = result.messages[0].content[0].text
  assert.match(text, /\[架构身份\]/)
  assert.match(text, new RegExp(`sha256:${sha.slice(0, 8)} · fresh`))
})

console.log('\n# 5. 真实报告页生成（plain-page 接线）')

await check('createPlainReportWriter 生成的人话报告里带指纹；无定位的 findings 标「未定位」', async () => {
  const { readFileSync } = await import('node:fs')
  const pageFindings = [
    { severity: 'high', kind: 'security', title: '命令注入', file_path: FILE, line: 2, snippet: 'run()' },
    { severity: 'high', kind: 'config', title: '缺少配置文件', snippet: '' },
  ]
  const writer = createPlainReportWriter({
    projectRoot: () => root,
    probe: {
      status: () => ({ available: true, totalFiles: 2, scanTs: '2026-12-31 10:00:00', high: 2, medium: 0, low: 0 }),
      allFindings: () => pageFindings.map(f => ({ ...f })),
    },
    chains: () => ({}),
    log: { info() {}, warn() {}, debug() {} },
  })
  const res = writer.regenerate()
  assert.equal(res.ok, true, res.reason ?? '')
  const md = readFileSync(join(root, '.coderef', 'report', 'plain', 'index.md'), 'utf8')
  assert.match(md, new RegExp(`证据 sha256:${sha.slice(0, 8)} · fresh`))
  assert.match(md, /- \*\*证据\*\*：未定位/)
})

console.log(`\n${passed} checks passed`)
