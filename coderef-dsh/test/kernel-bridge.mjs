/**
 * Kernel bridge test: the real Python kernel, over the real pipe.
 *
 * This is the evidence that the plugin is a shell around a working engine rather
 * than a reimplementation of one. It spawns the kernel, runs a real audit on a
 * tiny fixture, and checks the answer came back through the production tool
 * definition. No model, no network.
 *
 * Skips when the kernel interpreter or checkout is absent.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

import { createBackend } from '../src/backend/client.js'
import { createResident } from '../src/resident/index.js'
import { createAuditToolDefinition } from '../src/tools/audit.js'
import { kernelPythonHint, resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const resolvedPython = resolveKernelPython({ repoRoot })
const python = resolvedPython.python
const home = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')

if (!python || !existsSync(join(home, 'core', 'mcp_server.py'))) {
  console.log(`\nskipped: kernel not installed (${python ?? home})\n`)
  if (!python) console.log(kernelPythonHint(resolvedPython))
  process.exit(0)
}

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** A throwaway project with one obvious defect. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'coderef-kernel-fixture-'))
  writeFileSync(join(root, 'app.js'), [
    'export function run(x) {',
    '  if (!x) throw new Error("missing")',
    '  return x',
    '}',
    '// TODO: replace this',
  ].join('\n'), 'utf8')
  return root
}

console.log('\n# kernel round-trip')
const backend = createBackend({
  command: python,
  args: ['-m', 'core.mcp_server'],
  cwd: home,
  env: { CODEREF_TOOL_PROFILE: 'lite', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  timeoutMs: 60_000,
})

const started = await backend.start()
check('handshakes with the kernel process', () => {
  assert.equal(started, true, backend.error)
  assert.equal(backend.available, true)
})

const version = await backend.call('coderef_version', {})
check('reports the kernel version it is shelling around', () => {
  assert.equal(version.status, 'completed')
  // 只验格式，不绑死大版本：5.x→6.x 升版时这条断言不该变红。
  // 真正要确认的是「内核真的启动了」——那由上一行的 status 和日志保证。
  assert.match(version.version, /^\d+\.\d+\.\d+/)
})

const root = fixture()
const tool = createAuditToolDefinition({ backend, projectRoot: () => root, timeoutMs: 180_000 })
const audit = await tool.execute({ path: root }, {})
check('runs a real audit through the production tool definition', () => {
  assert.equal(typeof audit.report, 'string')
  assert.ok(audit.report.length > 20, 'expected a real report')
  assert.match(audit.report, /审计|报告/)
})
check('the report is rendered as one text block', () => {
  const blocks = tool.output.render({ path: root }, audit)
  assert.equal(blocks[0].type, 'text')
})

const missing = createBackend({
  command: 'definitely-not-a-python-binary',
  args: ['-m', 'core.mcp_server'],
  cwd: home,
  timeoutMs: 5000,
})
const unavailable = await missing.start()
check('a broken interpreter degrades instead of throwing', () => {
  assert.equal(unavailable, false)
  assert.ok(missing.error.length > 0)
})
await assert.rejects(() => missing.call('coderef_version', {}), /kernel unavailable/)
missing.close()

console.log('\n# resident consolidation against the real kernel')
const resident = createResident({
  backend,
  projectRoot: () => root,
  minIntervalMs: 0,
  jobDeadlineMs: 120_000,
})
resident.markDirty()
await resident.consolidate('test')
check('consolidates without being asked', () => {
  assert.ok(resident.summary().length > 0, 'expected a verdict line')
  assert.match(resident.summary(), /\[常驻\]/)
})
resident.close()

backend.close()
check('close() is safe and idempotent', () => {
  backend.close()
  assert.equal(backend.available, false)
})

console.log(`\n${passed} checks passed\n`)
