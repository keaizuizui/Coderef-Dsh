/**
 * 上下文包 + PROV 映射（6.7.5 / trustgraph 的 Context Cores + PROV-O 借鉴）：
 *
 * 钉住：
 *   - toProvArtifact：Entity → wasGeneratedBy(Activity{atTime, wasAssociatedWith(Agent)}) → wasDerivedFrom(源文件+指纹)；
 *     无 provenance 的条目只给基础 Entity；空/坏输入 → null；files 里的 null/非对象/缺 path 项被过滤（不编 undefined 实体）；
 *     provenance 是数组不算血统；
 *   - buildContextBundle：schema、8 条产物、rulesOntology（含 observed: ['FALSY-01']）、digest 可验；
 *     同样输入两次构建 digest 相同（确定性）；篡改后 verify 失败；
 *     project 只保留不含路径的目录名（basename，不含本机用户名/绝对路径）；
 *     缺字段输入落盘回读仍 verify 通过（canonicalJson 与 JSON.stringify 语义一致）；
 *     null/非对象 artifacts 被过滤、generatedBy:null 回落默认、循环引用不抛（digest='' / verify=false）；
 *   - CLI `scripts/context-bundle.mjs`：stdout JSON 可机读、--out 写文件（不默认写盘）、--out=<file> 等号写法、
 *     根缺失 exit 2、写失败（目标是目录/父目录不存在）一句原因 + exit 2 不裸堆栈。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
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

await check('坏 provenance 不入库：files 含 null/非对象/缺 path 被过滤（不编 undefined 实体）；数组 provenance 不算血统', () => {
  const prov = toProvArtifact({
    id: 'y',
    title: '脏血统',
    provenance: {
      generator: 'g',
      files: [null, 'x', 42, {}, { path: '' }, { path: 'src/a.js', fingerprint: 'sha256:abcd', bytes: 3 }],
    },
  })
  const derived = prov['prov:wasDerivedFrom']
  assert.equal(Array.isArray(derived), true)
  assert.equal(derived.length, 1, '只保留带非空 path 的对象')
  assert.equal(derived[0]['@id'], 'coderef:entity/file/src/a.js')
  assert.equal(JSON.stringify(prov).includes('undefined'), false, '不编 coderef:entity/file/undefined')

  const allBad = toProvArtifact({ id: 'z', provenance: { files: [null] } })
  assert.deepEqual(allBad['prov:wasDerivedFrom'], [])

  const arrayProv = toProvArtifact({ id: 'w', title: '数组血统', provenance: [] })
  assert.equal('prov:wasGeneratedBy' in arrayProv, false, 'provenance 是数组不当有效血统')
  assert.equal('prov:wasDerivedFrom' in arrayProv, false)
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

await check('project 可携带：只留目录名（basename），不含绝对路径/用户名；原路径不进 bundle 与 digest', () => {
  const bundle = buildContextBundle({ project: collected.project, artifacts: collected.artifacts, counts: collected.counts })
  assert.equal(bundle.project, basename(collected.project))
  assert.equal(JSON.stringify(bundle).includes(collected.project), false, '绝对路径不进 bundle')
  // 假路径按段拼接（不在源码里写死盘符路径字面量，portability 自检要求）。
  const abs = ['C:', 'Users', 'some-user', 'work', 'my-repo'].join(sep)
  const fromAbs = buildContextBundle({ project: abs, artifacts: [] })
  assert.equal(fromAbs.project, 'my-repo')
  assert.equal(JSON.stringify(fromAbs).includes('some-user'), false, '用户名不进 bundle')
  assert.equal(JSON.stringify(fromAbs).includes('Users'), false)
  // 同一目录名在不同根下 → 同一 digest（跨机器可比）
  const otherRoot = `/home/another-user/projects/my-repo`
  assert.equal(buildContextBundle({ project: otherRoot, artifacts: [] }).digest, fromAbs.digest)
  // 无 project → null；带尾部斜杠也能取到目录名
  assert.equal(buildContextBundle({}).project, null)
  assert.equal(buildContextBundle({ project: ['C:', 'work', 'proj'].join(sep) + sep }).project, 'proj')
})

await check('缺字段输入：canonicalJson 与 JSON.stringify 一致（undefined 键被丢、数组内→null），落盘回读仍 verify 通过', () => {
  const bundle = buildContextBundle({
    project: ['C:', 'Users', 'alice', 'proj'].join(sep),
    artifacts: [{ id: 'x', title: 't' }, null, 'str', 42],
    counts: { a: 1, b: undefined, list: [1, undefined, 2], nested: { keep: true, drop: undefined } },
    generatedBy: null,
  })
  assert.equal(bundle.artifacts.length, 1, 'null/非对象 artifacts 被过滤')
  assert.equal(bundle.generatedBy, 'coderef-dsh', 'generatedBy:null 回落默认，不变字符串 "null"')
  assert.equal(verifyBundleDigest(bundle), true, '内存对象 digest 自洽')
  const saved = JSON.parse(JSON.stringify(bundle))
  assert.equal(verifyBundleDigest(saved), true, '落盘再读回仍 verify 通过（M1）')
  assert.equal(saved.digest, bundle.digest)
  assert.equal(saved.digest, bundleDigest(saved))
  assert.equal(JSON.stringify(saved).includes('undefined'), false)
  assert.equal(saved.counts.b === undefined, true, '对象里的 undefined 键被丢掉')
  assert.deepEqual(saved.counts.list, [1, null, 2], '数组里的 undefined 写 null')
  assert.deepEqual(saved.counts.nested, { keep: true })
})

await check('入参容错：buildContextBundle(null) 不抛；循环引用/不可序列化 → digest 返回 ""、verify 返回 false（不抛）', () => {
  assert.doesNotThrow(() => buildContextBundle(null))
  const empty = buildContextBundle(null)
  assert.equal(empty.schema, BUNDLE_SCHEMA)
  assert.deepEqual(empty.artifacts, [])
  assert.equal(verifyBundleDigest(empty), true)

  const cyclic = { project: 'p' }
  cyclic.self = cyclic
  assert.equal(bundleDigest(cyclic), '')
  assert.equal(verifyBundleDigest({ digest: 'sha256:abc', self: cyclic }), false)
  assert.equal(bundleDigest({ big: 1n }), '', 'BigInt 不可序列化 → 空串不抛')
  assert.equal(verifyBundleDigest({ digest: 'sha256:abc', big: 1n }), false)
  assert.equal(bundleDigest(undefined), '')
  assert.equal(bundleDigest('x'), '')
  assert.doesNotThrow(() => verifyBundleDigest(cyclic))
  assert.equal(verifyBundleDigest(cyclic), false)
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
  assert.equal(parsed.project, basename(root), 'CLI 产物也不带绝对路径')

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

await check('CLI --out=<file> 等号写法同样写文件；--out 指向目录/父目录不存在 → 一句原因 + exit 2（不裸堆栈）', () => {
  const outDir = makeTemp('coderef-bundle-eq-')
  const eqFile = join(outDir, 'eq.json')
  const eq = spawnSync(process.execPath, [SCRIPT, root, `--out=${eqFile}`], { encoding: 'utf8' })
  assert.equal(eq.status, 0, eq.stderr)
  assert.match(eq.stdout, /已写出/)
  const savedEq = JSON.parse(readFileSync(eqFile, 'utf8'))
  assert.equal(verifyBundleDigest(savedEq), true)
  assert.equal(savedEq.schema, BUNDLE_SCHEMA)

  const toDir = spawnSync(process.execPath, [SCRIPT, root, '--out', outDir], { encoding: 'utf8' })
  assert.equal(toDir.status, 2, toDir.stdout + toDir.stderr)
  assert.match(toDir.stderr, /^context-bundle: 无法写出 .+：/m)
  assert.equal(/\n\s+at /.test(toDir.stderr), false, '不得裸堆栈')

  const noParent = join(outDir, 'nope-dir', 'b.json')
  const missingParent = spawnSync(process.execPath, [SCRIPT, root, `--out=${noParent}`], { encoding: 'utf8' })
  assert.equal(missingParent.status, 2, missingParent.stdout + missingParent.stderr)
  assert.match(missingParent.stderr, /^context-bundle: 无法写出 .+：/m)
  assert.equal(/\n\s+at /.test(missingParent.stderr), false, '不得裸堆栈')

  const noValue = spawnSync(process.execPath, [SCRIPT, root, '--out='], { encoding: 'utf8' })
  assert.equal(noValue.status, 2)
  assert.match(noValue.stderr, /--out 需要一个文件路径/)
})

console.log(`\n${passed} checks passed`)
