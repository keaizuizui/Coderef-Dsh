/**
 * 成果血统（provenance，6.6.39）：给 8 类成果补「生成方 / 产物文件指纹 / 是否过期」。
 *
 * 钉住的契约：
 *   - 缺失（missing）的成果不附 provenance；有产物的才附；
 *   - provenance = { generator, generatedAt, files[{path,fingerprint?,bytes?,mtime?}], stale, note }；
 *   - files 最多 3 个，路径相对项目根、真实存在；fingerprint 是 sha256 的短 8 位（与证据指针同一算法）；
 *   - stale 只在有确定依据时给 true（人话报告页比最新审计结果旧 → true），
 *     其余一律 'unknown' 并带说明（不猜「未过期」）；
 *   - 生成方标签按类型固定可读；空项目全 missing 不编血统。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ARTIFACT_ORDER, collectArtifacts } from '../src/artifacts/collect.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const tempDirs = []
const makeTemp = prefix => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
process.on('exit', () => { for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 已删 */ } } })

function put(root, rel, content, mtimeSec = null) {
  const file = join(root, ...rel.split('/'))
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
  if (mtimeSec !== null) utimesSync(file, mtimeSec, mtimeSec)
  return file
}
const sha8 = text => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8)

console.log('\n# 1. 空项目：不编血统')

await check('空项目 → 8 条全 missing，且没有任何一条带 provenance 字段', () => {
  const root = makeTemp('coderef-prov-empty-')
  const result = collectArtifacts({ projectRoot: root })
  assert.equal(result.ok, true)
  assert.deepEqual(result.artifacts.map(a => a.id), [...ARTIFACT_ORDER])
  assert.equal(result.artifacts.every(a => a.status === 'missing'), true)
  assert.equal(result.artifacts.some(a => Object.prototype.hasOwnProperty.call(a, 'provenance')), false)
})

console.log('\n# 2. 有产物：provenance 形状、指纹、上限')

const root = makeTemp('coderef-prov-')
const reportHtml = '<!doctype html><html><body>report</body></html>'
const reportMd = '# report\n'
const auditJson = '{"findings":[]}'
const wikiIndex = '# wiki\n'
const updateJson = '{"updatedAt":1}'

put(root, '.coderef/report/plain/index.html', reportHtml, 1700000100)
put(root, '.coderef/report/plain/index.md', reportMd, 1700000101)
put(root, '.coderef/audit_findings_20261230.json', auditJson, 1700000200) // 比报告新
put(root, 'docs/wiki/OVERVIEW.md', wikiIndex, 1700000050)
put(root, 'docs/wiki/.last-update.json', updateJson, 1700000060)
put(root, '.coderef/arch/identity.json', '{"identity":[]}', 1700000070)
put(root, '.coderef/dream/DREAM.md', '# dream\n', 1700000080)
const intentJson = '{"id":"L0-0001","tier":"L0","status":"confirmed","title":"t"}'
put(root, 'intent/RULE-1.json', intentJson, 1700000090)
// 点开头的文件：collectIntent 不读，血统也不能把它们当规则文件（6.7.3）。
put(root, 'intent/.aaa.json', '{"id":"HIDDEN-A"}', 1700000091)
put(root, 'intent/.bbb.json', '{"id":"HIDDEN-B"}', 1700000092)
put(root, 'intent/.ccc.json', '{"id":"HIDDEN-C"}', 1700000093)

const collected = collectArtifacts({ projectRoot: root })
const byId = Object.fromEntries(collected.artifacts.map(a => [a.id, a]))

await check('报告（report-plain）：有 provenance、含报告页文件短指纹（sha256 8 位）、生成方写明', () => {
  const p = byId['report-plain'].provenance
  assert.ok(p !== null && typeof p === 'object')
  assert.match(p.generator, /plain-page/)
  assert.ok(Number.isFinite(p.generatedAt), 'generatedAt 应为数字')
  const html = p.files.find(f => f.path === '.coderef/report/plain/index.html')
  assert.ok(html, '应登记报告页 HTML')
  assert.equal(html.fingerprint, `sha256:${sha8(reportHtml)}`, '指纹 = sha256 前 8 位（与证据指针同算法）')
  assert.ok(p.files.length <= 3, 'files 最多 3 个')
})

await check('报告比审计旧 → stale=true 并说明原因（过期信号可判）', () => {
  const p = byId['report-plain'].provenance
  assert.equal(p.stale, true)
  assert.match(p.note, /审计结果/)
})

await check('审计：provenance 指向最新 audit_findings_*.json，指纹与文件内容一致', () => {
  const p = byId.audit.provenance
  assert.match(p.generator, /audit/)
  const f = p.files.find(x => x.path.startsWith('.coderef/audit_findings_'))
  assert.ok(f, '应登记 audit_findings 文件')
  assert.equal(f.fingerprint, `sha256:${sha8(auditJson)}`)
})

await check('wiki / knowledge / memory：各有 provenance，files 路径真实、≤3、指纹为 8 位十六进制', () => {
  for (const id of ['wiki', 'knowledge', 'memory']) {
    const p = byId[id].provenance
    assert.ok(p !== null && p !== undefined, `${id} 应有 provenance`)
    assert.ok(p.files.length > 0 && p.files.length <= 3, `${id}.files 数量 1..3`)
    for (const f of p.files) {
      assert.ok(!f.path.includes('..'), `${id} 路径不得逃逸: ${f.path}`)
      assert.match(f.fingerprint, /^sha256:[0-9a-f]{8}$/)
    }
    assert.ok(['true', 'false', 'unknown'].includes(String(p.stale)), `${id}.stale 合法`)
    assert.ok(typeof p.note === 'string' && p.note.length > 0)
  }
  assert.ok(byId.wiki.provenance.files.some(f => f.path === 'docs/wiki/OVERVIEW.md'))
  assert.ok(byId.memory.provenance.files.some(f => f.path === '.coderef/dream/DREAM.md'))
})

await check('未记录来源指纹的成果：stale 一律 unknown（不猜「未过期」），note 写明原因', () => {
  for (const id of ['audit', 'wiki', 'knowledge', 'memory']) {
    assert.equal(byId[id].provenance.stale, 'unknown', `${id}.stale 应为 unknown`)
    assert.match(byId[id].provenance.note, /未记录来源指纹/)
  }
})

await check('意图规则（intent）：provenance 指向生效意图目录里的规则文件（含指纹）', () => {
  const item = byId.intent
  assert.notEqual(item.status, 'missing', '夹具写了 intent/RULE-1.json，不应是 missing')
  const p = item.provenance
  assert.ok(p !== undefined, '非 missing 就应有 provenance')
  assert.equal(p.files.length, 1)
  assert.equal(p.files[0].path, 'intent/RULE-1.json')
  assert.equal(p.files[0].fingerprint, `sha256:${sha8(intentJson)}`)
  assert.equal(p.stale, 'unknown')
})

console.log('\n# 3. 过期判定边界')

await check('把报告页改成比审计更新 → stale 从 true 变为 unknown（没有依据就不说没过期）', () => {
  const root2 = makeTemp('coderef-prov-stale-')
  put(root2, '.coderef/audit_findings_20261230.json', auditJson, 1700000100)
  put(root2, '.coderef/report/plain/index.html', reportHtml, 1700000300) // 比审计新
  const item = collectArtifacts({ projectRoot: root2 }).artifacts.find(a => a.id === 'report-plain')
  assert.equal(item.provenance.stale, 'unknown')
  assert.match(item.provenance.note, /未记录来源指纹/)
})

await check('报告在、审计不在 → stale=unknown（没得比不乱判）', () => {
  const root3 = makeTemp('coderef-prov-noaudit-')
  put(root3, '.coderef/report/plain/index.html', reportHtml, 1700000100)
  const item = collectArtifacts({ projectRoot: root3 }).artifacts.find(a => a.id === 'report-plain')
  assert.equal(item.provenance.stale, 'unknown')
})

await check('intentDir 覆盖：provenance 指向生效目录（custom-intent）；目录在根外则 files 为空', () => {
  const rootCustom = makeTemp('coderef-prov-intentdir-')
  const rule2 = '{"id":"L1-0002","tier":"L1","status":"confirmed","title":"custom"}'
  put(rootCustom, 'custom-intent/RULE-2.json', rule2, 1700000110)
  const item = collectArtifacts({ projectRoot: rootCustom, intentDir: join(rootCustom, 'custom-intent') })
    .artifacts.find(a => a.id === 'intent')
  assert.notEqual(item.status, 'missing')
  assert.equal(item.provenance.files.length, 1)
  assert.equal(item.provenance.files[0].path, 'custom-intent/RULE-2.json', '不能再看默认 intent/ 目录')
  assert.equal(item.provenance.files[0].fingerprint, `sha256:${sha8(rule2)}`)

  const rootOut = makeTemp('coderef-prov-intent-out-')
  const outside = makeTemp('coderef-prov-intent-outside-')
  put(outside, 'RULE-9.json', '{"id":"L0-0009"}', 1700000120)
  const outItem = collectArtifacts({ projectRoot: rootOut, intentDir: outside })
    .artifacts.find(a => a.id === 'intent')
  assert.equal(outItem.provenance.files.length, 0, '意图目录在项目根外：不把根外文件登记进 provenance')
})

await check('大文件不哈希：>2MB 的产物文件只记 bytes、不读全文算指纹', () => {
  const rootBig = makeTemp('coderef-prov-big-')
  const bigText = `# dream\n${'x'.repeat(2 * 1024 * 1024 + 32)}\n`
  put(rootBig, '.coderef/dream/DREAM.md', bigText, 1700000130)
  const item = collectArtifacts({ projectRoot: rootBig }).artifacts.find(a => a.id === 'memory')
  assert.notEqual(item.status, 'missing')
  const entry = item.provenance.files.find(f => f.path === '.coderef/dream/DREAM.md')
  assert.ok(entry, 'DREAM.md 应出现在 memory 血统里')
  assert.equal('fingerprint' in entry, false, '超过 2MB 不哈希（不整读大文件）')
  assert.equal(entry.bytes, Buffer.byteLength(bigText, 'utf8'))
})

console.log('\n# 4. 不变量')

await check('每条 provenance 形状合法：generator 非空、files ≤3、stale ∈ {true,false,"unknown"}、note 为字符串', () => {
  for (const item of collected.artifacts) {
    if (item.status === 'missing') continue
    const p = item.provenance
    assert.ok(p !== undefined, `${item.id} 缺 provenance`)
    assert.ok(p.generator.length > 0)
    assert.ok(p.files.length <= 3)
    assert.ok(p.stale === true || p.stale === false || p.stale === 'unknown')
    assert.equal(typeof p.note, 'string')
    assert.ok(p.generatedAt === null || Number.isFinite(p.generatedAt))
  }
})

await check('counts 与 artifacts 自洽（provenance 不改 status）', () => {
  const total = collected.artifacts.length
  const sum = collected.counts.ready + collected.counts.partial + collected.counts.draft + collected.counts.missing
  assert.equal(total, 8)
  assert.equal(sum, total)
  assert.equal(collected.counts.total, 8)
})

console.log(`\n${passed} checks passed`)
