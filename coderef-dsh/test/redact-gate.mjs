/**
 * 脱敏闸门（6.7.8，补 spidermap 悬空项 #1「对外产物 fail-closed 脱敏」）：
 *
 * 钉住：
 *   - findSensitive：私钥块 / sk- 令牌 / github ghp_ 令牌 / AWS AKIA / Bearer token /
 *     绝对 Windows 用户路径（正反斜杠）都能命中且类型去重；正常文本（含相对路径、普通 JSON）零误报；
 *   - redactText：命中片段打码成 [REDACTED:<type>]，原文不再残留；非字符串原样返回；
 *   - 闸门接线（scripts/context-bundle.mjs）：产物 JSON 命中敏感形态（用 wiki 文件名把 fake `sk-…`
 *     带进 provenance 路径）→ stdout 不输出、stderr 列出命中类型、exit 2；`--out` 同样拒绝且不写文件；
 *     正常项目照常输出/写出（fail-closed 不误伤正常 bundle）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { findSensitive, redactText } from '../src/report/redact.js'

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
  if (mtimeSec !== null) utimesSync(file, mtimeSec, mtimeSec)
  return file
}

// 假路径按段拼接（不在源码里写死盘符路径字面量，portability 自检要求）。
const winPath = (name, tail) => ['C:', 'Users', name, tail].join('\\')
const winPathFwd = (name, tail) => ['C:', 'Users', name, tail].join('/')
const jsonEscaped = text => text.replace(/\\/g, '\\\\')

console.log('\n# 1. findSensitive / redactText（纯函数）')

await check('各类敏感形态逐一命中（类型去重、固定顺序）', () => {
  assert.deepEqual(findSensitive('-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----'), ['private_key'])
  assert.deepEqual(findSensitive('-----BEGIN PRIVATE KEY-----'), ['private_key'])
  assert.deepEqual(findSensitive('token = sk-proj-abcd1234efgh'), ['sk_token'])
  assert.deepEqual(findSensitive('gh auth: ghp_abcdefghijklmnopqrstuvwxyz0123456789'), ['github_token'])
  assert.deepEqual(findSensitive('aws key AKIAIOSFODNN7EXAMPLE here'), ['aws_access_key'])
  assert.deepEqual(findSensitive('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'), ['bearer_token'])
  assert.deepEqual(findSensitive(`at ${winPath('alice', 'proj\\a.js')}`), ['windows_user_path'])
  assert.deepEqual(findSensitive(`at ${winPathFwd('alice', 'proj/a.js')}`), ['windows_user_path'])
  assert.deepEqual(findSensitive(jsonEscaped(winPath('bob', 'x'))), ['windows_user_path'])
  // 混合：按表顺序去重
  assert.deepEqual(
    findSensitive(`sk-abcdef1234 ghp_aaaaaaaaaaaaaaaaaaaa ${winPath('carol', 'x')}`),
    ['github_token', 'sk_token', 'windows_user_path'],
  )
})

await check('正常文本零误报（相对路径 / 普通 JSON / 项目名）；非字符串/空串 → []', () => {
  const normal = JSON.stringify({
    schema: 'coderef.context-bundle/1',
    project: 'coderef-bundle-abc123',
    artifacts: [{ path: '.coderef/report/plain/index.html', title: '人话报告', bytes: 42 }],
    note: 'task-123 / risk-free / disk-usage / Ask-Alice',
  })
  assert.deepEqual(findSensitive(normal), [])
  assert.deepEqual(findSensitive(''), [])
  assert.deepEqual(findSensitive(null), [])
  assert.deepEqual(findSensitive(123), [])
})

await check('redactText：打码后原文不残留、占位符带类型；非字符串原样返回', () => {
  const raw = `key=sk-abcd1234efgh path=${winPath('alice', 'x')} pem=-----BEGIN EC PRIVATE KEY-----`
  const masked = redactText(raw)
  assert.equal(typeof masked, 'string')
  assert.equal(masked.includes('sk-abcd1234efgh'), false)
  assert.equal(masked.includes('alice'), false)
  assert.equal(masked.includes('BEGIN EC PRIVATE KEY'), false)
  assert.ok(masked.includes('[REDACTED:sk_token]'))
  assert.ok(masked.includes('[REDACTED:windows_user_path]'))
  assert.ok(masked.includes('[REDACTED:private_key]'))
  assert.equal(redactText(42), 42)
  assert.equal(redactText(null), null)
})

console.log('\n# 2. 闸门接线（scripts/context-bundle.mjs fail-closed）')

await check('正常项目：stdout JSON 照常输出、--out 照常写出（不误伤）', () => {
  const root = makeTemp('coderef-redact-ok-')
  put(root, '.coderef/report/plain/index.html', '<!doctype html><html><body>report</body></html>', 1700000100)
  put(root, '.coderef/audit_findings_20261230.json', '{"findings":[]}', 1700000200)
  const out = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  const parsed = JSON.parse(out.stdout)
  assert.equal(parsed.schema, 'coderef.context-bundle/1')
  assert.equal(findSensitive(out.stdout).length, 0)
  const outFile = join(makeTemp('coderef-redact-out-'), 'bundle.json')
  const written = spawnSync(process.execPath, [SCRIPT, root, '--out', outFile], { encoding: 'utf8' })
  assert.equal(written.status, 0, written.stderr)
  assert.equal(existsSync(outFile), true)
})

await check('敏感产物：stdout 被拒（无输出）+ exit 2 + stderr 列出命中类型', () => {
  const root = makeTemp('coderef-redact-sens-')
  put(root, '.coderef/report/plain/index.html', '<!doctype html>', 1700000100)
  put(root, '.coderef/audit_findings_20261230.json', '{"findings":[]}', 1700000200)
  // 用 wiki 文件名把 fake `sk-…` 令牌带进 provenance 的 files[].path（真实进 bundle 的字段）
  put(root, 'docs/wiki/sk-fake1234567890abcdef.md', '# wiki', 1700000300)
  const out = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  assert.equal(out.status, 2, `应 fail-closed，实际 stdout=${out.stdout.slice(0, 120)} stderr=${out.stderr}`)
  assert.equal(out.stdout.length, 0, '命中后不得输出任何 JSON')
  assert.match(out.stderr, /context-bundle: 拒绝输出/)
  assert.match(out.stderr, /sk_token/)
  assert.equal(out.stderr.includes('sk-fake1234567890abcdef'), false, 'stderr 不回显敏感原文')
  assert.equal(/\n\s+at /.test(out.stderr), false, '不得裸堆栈')
})

await check('敏感产物 + --out：同样拒绝、exit 2、目标文件不被创建', () => {
  const root = makeTemp('coderef-redact-sens2-')
  put(root, '.coderef/report/plain/index.html', '<!doctype html>', 1700000100)
  put(root, 'docs/wiki/ghp_abcdefghijklmnopqrstuvwxyz0123456789.md', '# wiki', 1700000200)
  const outDir = makeTemp('coderef-redact-out2-')
  const outFile = join(outDir, 'should-not-exist.json')
  const res = spawnSync(process.execPath, [SCRIPT, root, '--out', outFile], { encoding: 'utf8' })
  assert.equal(res.status, 2, res.stderr)
  assert.match(res.stderr, /github_token/)
  assert.equal(existsSync(outFile), false, '--out 也被拦，不写出任何文件')
})

console.log(`\n${passed} checks passed`)
