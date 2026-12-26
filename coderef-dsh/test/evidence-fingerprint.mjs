/**
 * 证据指纹（P0）：给「引用某个文件」的结论绑一个可复算的内容哈希。
 *
 * 背景：旧结论只记文件+行号。文件一改，位置上的内容早已不是结论所依据
 * 的东西。这里把「引用」升级为「引用 + sha256」，并给三态复验：
 *   current   指纹一致 → 引用对象未变；
 *   stale     变了/没了 → 旧结论过期，需复检；
 *   unproven  当初没记指纹（旧版记录）→ 谁也没法说变没变。
 *
 * 纪律：只读被引用的文件（不做全仓快照）；越界路径拒收；读不到绝不冒充「未变」。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FINGERPRINT_PREFIX,
  attachEvidenceFingerprint,
  attachEvidenceFingerprints,
  checkReference,
  confineToRoot,
  describeFingerprint,
  fingerprintContent,
  fingerprintFile,
} from '../src/report/evidence-fingerprint.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-evidence-fp-'))
const cleanup = () => rmSync(root, { recursive: true, force: true })
process.on('exit', cleanup)

mkdirSync(join(root, 'src'), { recursive: true })
writeFileSync(join(root, 'src', 'a.js'), 'export const answer = 42\n')

console.log('\n# 内容指纹：确定性纯函数')

check('同样的内容必得同样的指纹，且带 sha256: 前缀', () => {
  const a = fingerprintContent('hello')
  const b = fingerprintContent(Buffer.from('hello', 'utf8'))
  assert.equal(a, b)
  assert.ok(a.startsWith(FINGERPRINT_PREFIX))
  assert.match(a, /^sha256:[0-9a-f]{64}$/)
})

check('内容变一个字节，指纹就变', () => {
  assert.notEqual(fingerprintContent('hello'), fingerprintContent('hellO'))
})

console.log('\n# 边界：越界路径拒收（挡住 .. 穿越）')

check('相对路径在项目内 → inside=true', () => {
  assert.equal(confineToRoot(root, 'src/a.js').inside, true)
})

check('.. 穿越到项目外 → inside=false', () => {
  assert.equal(confineToRoot(root, '../outside.js').inside, false)
})

check('绝对路径指向项目外 → inside=false', () => {
  const outside = join(tmpdir(), 'definitely-outside.js')
  assert.equal(confineToRoot(root, outside).inside, false)
})

console.log('\n# fingerprintFile：读不到绝不冒充「未变」')

check('文件存在 → status=hashed，sha256 与内容一致', () => {
  const fp = fingerprintFile(root, 'src/a.js')
  assert.equal(fp.status, 'hashed')
  assert.equal(fp.sha256, fingerprintContent('export const answer = 42\n'))
})

check('文件不存在 → status=missing 且无 sha256', () => {
  const fp = fingerprintFile(root, 'src/nope.js')
  assert.equal(fp.status, 'missing')
  assert.equal(fp.sha256, null)
  assert.match(fp.reason, /不存在/)
})

check('越界路径 → status=outside-root，拒绝当证据', () => {
  const fp = fingerprintFile(root, '../secret.txt')
  assert.equal(fp.status, 'outside-root')
  assert.equal(fp.sha256, null)
})

check('指向目录 → status=missing（不是文件）', () => {
  const fp = fingerprintFile(root, 'src')
  assert.equal(fp.status, 'missing')
})

console.log('\n# checkReference：三态复验')

const fpA = fingerprintFile(root, 'src/a.js')
const refCurrent = { file: 'src/a.js', sha256: fpA.sha256, line: 1 }

check('指纹一致 → current', () => {
  const r = checkReference(root, refCurrent)
  assert.equal(r.state, 'current')
  assert.equal(r.now, fpA.sha256)
})

check('文件被改 → stale（旧结论要重新核过）', () => {
  writeFileSync(join(root, 'src', 'a.js'), 'export const answer = 43\n')
  const r = checkReference(root, refCurrent)
  assert.equal(r.state, 'stale')
  assert.match(r.reason, /已改|不一致/)
})

check('文件被删 → stale（引用对象已找不到）', () => {
  unlinkSync(join(root, 'src', 'a.js'))
  const r = checkReference(root, refCurrent)
  assert.equal(r.state, 'stale')
})

check('旧版记录没有指纹 → unproven（不装作比过）', () => {
  writeFileSync(join(root, 'src', 'a.js'), 'export const answer = 42\n')
  const r = checkReference(root, { file: 'src/a.js', line: 1 })
  assert.equal(r.state, 'unproven')
  assert.match(r.reason, /没有指纹/)
})

console.log('\n# attachEvidenceFingerprint：不编造、不改原对象')

check('带 file 的发现 → 附 evidenceFingerprint（含 sha256）', () => {
  const finding = { title: 't', file: 'src/a.js', line: 1 }
  const withFp = attachEvidenceFingerprint(root, finding)
  assert.equal(withFp.evidenceFingerprint.file, 'src/a.js')
  assert.equal(withFp.evidenceFingerprint.sha256, fpA.sha256)
  assert.equal(withFp.evidenceFingerprint.line, 1)
  assert.equal('evidenceFingerprint' in finding, false, '不得改动原对象')
})

check('没有 file 的发现 → 原样返回，不编指纹', () => {
  const finding = { title: 't' }
  const withFp = attachEvidenceFingerprint(root, finding)
  assert.equal(withFp, finding)
})

check('批量附着返回一对一结果', () => {
  const out = attachEvidenceFingerprints(root, [
    { file: 'src/a.js' }, { title: 'no file' }, { file: 'src/missing.js' },
  ])
  assert.equal(out.length, 3)
  assert.equal(out[0].evidenceFingerprint.status, 'hashed')
  assert.equal(out[1].evidenceFingerprint, undefined)
  assert.equal(out[2].evidenceFingerprint.status, 'missing')
})

console.log('\n# describeFingerprint：给模型看的一行')

check('有指纹 → 一行短指纹', () => {
  const text = describeFingerprint(attachEvidenceFingerprint(root, { file: 'src/a.js', line: 3 }).evidenceFingerprint)
  assert.match(text, /引用指纹 src\/a\.js:3 = sha256:/)
})

check('不可用 → 说原因，不冒充', () => {
  const text = describeFingerprint(fingerprintFile(root, 'src/missing.js'))
  assert.match(text, /不可用/)
  assert.match(text, /不存在/)
})

console.log(`\n${passed} checks passed`)
