/**
 * 材料指纹 / 快照（6.7.8，补 ClearAI 悬空项：「核验/评审期间材料被改」→ 快照作废）：
 *
 * 钉住：
 *   - snapshotMaterial：按排序后的 path:sha256 行算 digest（含 sha256 + bytes）；输入顺序/重复/非字符串无影响；
 *     读不到 → status missing/unreadable，不编 hash；根外/绝对路径/盘符路径被排除（不读根外文件）；
 *   - verifyMaterial：文件被改 → mismatches（expected/actual 都是 sha256）、ok=false；
 *     文件被删 → missing、ok=false；未变 → ok=true；畸形快照不抛、ok=false；
 *   - 确定性：同一材料两次快照同一 digest；与文件 mtime 无关。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

import {
  MATERIAL_SNAPSHOT_SCHEMA,
  snapshotMaterial,
  verifyMaterial,
} from '../src/report/material-fingerprint.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const tempDirs = []
const makeTemp = prefix => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
process.on('exit', () => { for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 已删 */ } } })

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')

console.log('\n# 1. snapshotMaterial（只读、确定性、根边界）')

const root = makeTemp('coderef-material-')
writeFileSync(join(root, 'b.md'), 'bravo', 'utf8')
writeFileSync(join(root, 'a.md'), 'alpha', 'utf8')
mkdirSync(join(root, 'sub'), { recursive: true })
writeFileSync(join(root, 'sub', 'c.txt'), 'charlie', 'utf8')

await check('排序去重、sha256 + bytes 正确、digest = 排序 path:sha256 行的 sha256', () => {
  const snap = snapshotMaterial(root, ['sub/c.txt', 'b.md', 'a.md', 'a.md', 42, null, '', '   '])
  assert.equal(snap.schema, MATERIAL_SNAPSHOT_SCHEMA)
  assert.deepEqual(snap.files.map(f => f.path), ['a.md', 'b.md', 'sub/c.txt'], '按字典序排序、去重、非字符串/空串过滤')
  assert.deepEqual(snap.files.map(f => f.status), ['ok', 'ok', 'ok'])
  assert.equal(snap.files[0].sha256, sha256('alpha'))
  assert.equal(snap.files[0].bytes, 5)
  assert.equal(snap.files[1].sha256, sha256('bravo'))
  assert.equal(snap.files[2].sha256, sha256('charlie'))
  const lines = snap.files.map(f => `${f.path}:sha256:${f.sha256}`).join('\n')
  assert.equal(snap.digest, `sha256:${sha256(lines)}`)
  assert.match(snap.digest, /^sha256:[0-9a-f]{64}$/)
})

await check('确定性：输入顺序不同 → 同一 digest；非数组/空输入 → 空 files + 稳定 digest', () => {
  const a = snapshotMaterial(root, ['b.md', 'a.md'])
  const b = snapshotMaterial(root, ['a.md', 'b.md'])
  assert.equal(a.digest, b.digest)
  assert.deepEqual(a.files, b.files)
  const empty = snapshotMaterial(root, [])
  assert.deepEqual(empty.files, [])
  assert.equal(empty.digest, `sha256:${sha256('')}`)
  assert.deepEqual(snapshotMaterial(root, null).files, [])
  assert.deepEqual(snapshotMaterial(root, 'a.md').files, [], '非数组 → 空快照，不抛')
})

await check('根外路径不读：../、绝对路径、盘符/UNC 路径被排除；缺失文件如实标 missing 不编 hash', () => {
  const outside = makeTemp('coderef-material-outside-')
  writeFileSync(join(outside, 'secret.txt'), 'outside-secret', 'utf8')
  const relEscape = `..${sep}${outside.split(sep).pop()}${sep}secret.txt` // 相对 root 的越界路径
  const absInside = join(root, 'a.md')
  const driveLike = ['C:', 'Users', 'someone', 'a.md'].join(sep)
  const snap = snapshotMaterial(root, [relEscape, absInside, driveLike, '/etc/passwd', '\\\\server\\share\\x', 'nope.md', 'sub'])
  assert.deepEqual(snap.files.map(f => f.path), ['nope.md', 'sub'], '根外/绝对/盘符/UNC 全部排除，不读根外文件')
  assert.equal(JSON.stringify(snap).includes('outside-secret'), false)
  const byPath = Object.fromEntries(snap.files.map(f => [f.path, f]))
  assert.equal(byPath['nope.md'].status, 'missing')
  assert.equal('sha256' in byPath['nope.md'], false, 'missing 不编 hash')
  assert.notEqual(byPath.sub.status, 'ok', '目录/不可读 → 不冒充 ok')
  assert.ok(['unreadable', 'missing'].includes(byPath.sub.status))
  assert.equal('sha256' in byPath.sub, false)
})

console.log('\n# 2. verifyMaterial（复算、作废）')

await check('未改动 → ok=true；文件被改 → mismatch（expected/actual 均为 sha256）+ ok=false', () => {
  const snap = snapshotMaterial(root, ['a.md', 'b.md', 'sub/c.txt'])
  const clean = verifyMaterial(root, snap)
  assert.deepEqual(clean, { ok: true, mismatches: [], missing: [] })

  writeFileSync(join(root, 'b.md'), 'BRAVO-changed', 'utf8')
  const dirty = verifyMaterial(root, snap)
  assert.equal(dirty.ok, false)
  assert.equal(dirty.missing.length, 0)
  assert.equal(dirty.mismatches.length, 1)
  assert.deepEqual(dirty.mismatches[0], {
    path: 'b.md',
    expected: sha256('bravo'),
    actual: sha256('BRAVO-changed'),
  })
  // 同一份旧快照仍记录旧 digest（快照本身不可变）；新快照得到新 digest
  const next = snapshotMaterial(root, ['a.md', 'b.md', 'sub/c.txt'])
  assert.notEqual(next.digest, snap.digest)
})

await check('文件被删 → missing 列出该路径、ok=false；新快照如实标 missing 且 digest 随之变化', () => {
  const snap = snapshotMaterial(root, ['a.md', 'sub/c.txt'])
  unlinkSync(join(root, 'sub', 'c.txt'))
  const res = verifyMaterial(root, snap)
  assert.equal(res.ok, false)
  assert.deepEqual(res.missing, ['sub/c.txt'])
  assert.deepEqual(res.mismatches, [])
  const after = snapshotMaterial(root, ['a.md', 'sub/c.txt'])
  assert.equal(after.files.find(f => f.path === 'sub/c.txt').status, 'missing')
  assert.notEqual(after.digest, snap.digest)
  // 快照时已 missing、现在仍 missing → 一致；后来补上文件 → 视作材料变化
  assert.equal(verifyMaterial(root, after).ok, true)
  writeFileSync(join(root, 'sub', 'c.txt'), 'restored', 'utf8')
  const later = verifyMaterial(root, after)
  assert.equal(later.ok, false)
  assert.equal(later.mismatches[0].path, 'sub/c.txt')
  assert.equal(later.mismatches[0].expected, 'missing')
  assert.match(later.mismatches[0].actual, /^sha256:[0-9a-f]{64}$/)
})

await check('畸形入参容错：snapshot 非对象/ files 非数组 → ok=false 不抛；快照内越界路径 → invalid-path', () => {
  for (const bad of [null, undefined, 42, 'snap', {}, { files: 'x' }]) {
    const r = verifyMaterial(root, bad)
    assert.equal(r.ok, false)
    assert.deepEqual(r.mismatches, [])
    assert.deepEqual(r.missing, [])
  }
  const tampered = {
    schema: MATERIAL_SNAPSHOT_SCHEMA,
    files: [{ path: '../outside.txt', status: 'ok', sha256: 'a'.repeat(64), bytes: 1 }, { path: 42 }, null],
  }
  const r = verifyMaterial(root, tampered)
  assert.equal(r.ok, false)
  assert.equal(r.mismatches.length, 1)
  assert.equal(r.mismatches[0].actual, 'invalid-path')
})

console.log(`\n${passed} checks passed`)
