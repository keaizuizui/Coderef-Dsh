/**
 * 上下文包 + PROV 映射（6.7.5 / trustgraph 的 Context Cores + PROV-O 借鉴）：
 *
 * 钉住：
 *   - toProvArtifact：Entity → wasGeneratedBy(Activity{atTime, wasAssociatedWith(Agent)}) → wasDerivedFrom(源文件+指纹)；
 *     无 provenance 的条目只给基础 Entity；空/坏输入 → null；
 *   - buildContextBundle：schema、8 条产物、rulesOntology（含 observed: ['FALSY-01']）、digest 可验；
 *     同样输入两次构建 digest 相同（确定性）；篡改后 verify 失败；
 *   - CLI `scripts/context-bundle.mjs`：stdout JSON 可机读、--out 写文件（不默认写盘）、根缺失 exit 2。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { collectArtifacts } from '../src/artifacts/collect.js'
import { PROV_CONTEXT, toProvArtifact } from '../src/report/prov.js'
import {
  BUNDLE_SCHEMA,
  buildContextBundle,
  bundleDigest,
  verifyBundleDigest,
} from '../src/report/context-bundle.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'context-bundle.mjs')
const tempDirs = []
const makeTemp = prefix => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
process.on('exit', () => { for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 已删 */ } } })

function put(rootPath, rel, content, mtimeSec = null) {
  const file = join(rootPath, ...rel.split('/'))
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
  if (mtimeSec !== null) {
    utimesSync(file, mtimeSec, mtimeSec)
  }
  return file
}

const root = makeTemp('coderef-bundle-')
const reportHtml = '<!doctype html><html><body>report</body></html>'
put(root, '.coderef/report/plain/index.html', reportHtml, 1700000100)
put(root, '.coderef/audit_findings_20261230.json', '{"findings":[]}', 1700000200)
const collected = collectArtifacts({ projectRoot: root })

console.log('\n# 1. PROV 映射（toProvArtifact）')

await check('有 provenance → Entity + wasGeneratedBy(Activity/Agent) + wasDerivedFrom(文件+指纹) + stale', () => {
  const item = collected.artifacts.find(a => a.id === 'report-plain')
  const prov = toProvArtifact(item)
  assert.equal(prov['@type'], 'prov:Entity')
  assert.equal(prov['@id'], 'coderef:entity/artifact/report-plain')
  const act = prov['prov:wasGeneratedBy']
  assert.equal(act['@type'], 'prov:Activity')
  assert.match(act['@id'], /^coderef:activity\/report-plain\/\d+/)
  assert.ok(Number.isFinite(act['prov:atTime']))
  assert.equal(act['prov:wasAssociatedWith']['@type'], 'prov:Agent')
  assert.match(act['prov:wasAssociatedWith'].label, /plain-page/)
  assert.equal(act['prov:wasAssociatedWith']['@id'], 'coderef:agent/report-plain-page')
  const derived = prov['prov:wasDerivedFrom']
  assert.ok(derived.length >= 1)
  const html = derived.find(d => d.label === '.coderef/report/plain/index.html')
  assert.ok(html)
  assert.equal(html['@type'], 'prov:Entity')
  assert.match(html['coderef:fingerprint'], /^sha256:[0-9a-f]{8}$/)
  // 审计文件 mtime（1700000200）晚于报告页（1700000100）→ 按 6.6.39 口径 stale=true，并带 note
  assert.equal(prov['coderef:stale'], true)
  assert.match(prov['coderef:note'], /过期/)
  assert.equal(PROV_CONTEXT.prov, 'http://www.w3.org/ns/prov#')
})

await check('无 provenance → 只有基础 Entity；坏输入 → null', () => {
  const bare = toProvArtifact({ id: 'x', title: '无血统', status: 'missing' })
  assert.equal(bare['@type'], 'prov:Entity')
  assert.equal('prov:wasGeneratedBy' in bare, false)
  assert.equal(toProvArtifact(null), null)
  assert.equal(toProvArtifact({ title: 'no id' }), null)
  assert.equal(toProvArtifact('x'), null)
})

console.log('\n# 2. 上下文包（buildContextBundle / digest）')

await check('bundle 结构：schema、8 条产物含 prov、规则本体摘要含 observed FALSY-01、digest 可验', () => {
  const bundle = buildContextBundle({ project: collected.project, artifacts: collected.artifacts, counts: collected.counts })
  assert.equal(bundle.schema, BUNDLE_SCHEMA)
  assert.equal(bundle.artifacts.length, 8)
  for (const a of bundle.artifacts) assert.equal(a.prov['@type'], 'prov:Entity')
  assert.equal(bundle.rulesOntology.observed.includes('FALSY-01'), true)
  assert.ok(bundle.rulesOntology.total >= 17)
  assert.match(bundle.digest, /^sha256:[0-9a-f]{64}$/)
  assert.equal(verifyBundleDigest(bundle), true)
  assert.equal(bundle.digest, bundleDigest(bundle))
})

await check('确定性：同一输入两次构建 digest 相同；篡改任意字段 verify 失败', () => {
  const a = buildContextBundle({ project: collected.project, artifacts: collected.artifacts, counts: collected.counts })
  const b = buildContextBundle({ project: collected.project, artifacts: collected.artifacts, counts: collected.counts })
  assert.equal(a.digest, b.digest)
  assert.equal(JSON.stringify(a), JSON.stringify(b))
  const tampered = JSON.parse(JSON.stringify(a))
  tampered.artifacts[0].status = 'ready-tampered'
  assert.equal(verifyBundleDigest(tampered), false)
  assert.equal(verifyBundleDigest({}), false)
  assert.equal(verifyBundleDigest(null), false)
})

console.log('\n# 3. CLI（scripts/context-bundle.mjs）')

await check('默认 stdout JSON（不写盘）；--out 显式写文件且 digest 自校验通过；根缺失 exit 2', () => {
  const out = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  const parsed = JSON.parse(out.stdout)
  assert.equal(parsed.schema, BUNDLE_SCHEMA)
  assert.equal(verifyBundleDigest(parsed), true)

  const outDir = makeTemp('coderef-bundle-out-')
  const outFile = join(outDir, 'bundle.json')
  const written = spawnSync(process.execPath, [SCRIPT, root, '--out', outFile], { encoding: 'utf8' })
  assert.equal(written.status, 0, written.stderr)
  assert.match(written.stdout, /digest=sha256:/)
  const saved = JSON.parse(readFileSync(outFile, 'utf8'))
  assert.equal(verifyBundleDigest(saved), true)
  assert.equal(saved.digest, parsed.digest)

  const missing = spawnSync(process.execPath, [SCRIPT, join(root, 'nope')], { encoding: 'utf8' })
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /context-bundle:/)
})

console.log(`\n${passed} checks passed`)
