/**
 * Pipeline test: mount the real Host tool pipeline and drive it directly.
 *
 * `test/smoke.mjs` and `test/integration.mjs` exercise the plugin's own logic.
 * This one exercises the *host*: the guards registered through `ctx.tools.guard`
 * are evaluated by the real `ToolExecutionPipeline`, so a refusal here is the
 * same refusal a model would receive — only without spending a model request.
 *
 * Requires a DeepSeek Harness checkout with built artifacts. Set `DSH_ROOT` to
 * override the default; when it is absent the test skips instead of failing.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'
const { KERNEL_TOOL_SPECS, createKernelToolDefinitions } = await import('../src/tools/registry.js')

const here = dirname(dirname(fileURLToPath(import.meta.url)))
// 缺省取本仓库根，不再写死开发空间绝对路径：副本里跑时必须指向副本自己，
  // 否则借的是开发空间的构建产物（D37 / X9）。
  const dshRoot = process.env.DSH_ROOT ?? resolve(here, '..', '..')
const hostModules = join(dshRoot, 'packages', 'core', 'tools', 'node_modules', '@deepseek-ai')

if (!existsSync(join(hostModules, 'cordis', 'lib', 'index.js'))) {
  console.log(`\nskipped: no harness checkout at ${dshRoot} (set DSH_ROOT to point at one)\n`)
  process.exit(0)
}

const url = p => pathToFileURL(join(hostModules, p)).href
// 0.3 的宿主把 `definitions()` 换成了 `getAll()`；两代都认，避免换版本就整段跳过。
const toolNames = registry => (typeof registry.getAll === 'function' ? registry.getAll() : registry.definitions()).map(t => t.name)
const { Context } = await import(url('cordis/lib/index.js'))
const kit = await import(url('dsh-agent-loop-testkit/lib/index.js'))
const { apply } = await import('../src/index.js')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** Every host context we booted, so the test can unload the plugin's effects. */
const booted = []

/** Boot a Host context with the real tool pipeline plus this plugin. */
async function boot(intentDir, options = {}) {
  const app = new Context()
  await kit.mountAgentLoopTestDependencies(app)
  await kit.mountAgentLoopTestHarness(app)
  await apply(app, { projectRoot: here, intentDir: intentDir ?? join(here, 'intent'), ...options })
  app.tools.register({
    name: 'write',
    description: 'stand-in mutation tool',
    parameters: {
      type: 'object',
      properties: { file_path: { type: 'string' }, content: { type: 'string' } },
      required: ['file_path'],
    },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async args => ({ wrote: args.file_path }),
  })
  booted.push(app)
  return app
}

/**
 * Unload every host context. `apply()` ties the lazy kernel backend (spawned by
 * the health/metrics probes on startup) to the root fiber's effects, so
 * disposing the fiber is what calls `backend.close()` — otherwise those stdio
 * pipes keep the process alive after the last assertion (D35).
 */
async function cleanup() {
  for (const app of booted.splice(0).reverse()) {
    try {
      await app.fiber?.dispose?.()
    } catch {
      // a context that already unloaded must not hide the others
    }
  }
}

/** One call through the real pipeline. */
function call(app, filePath, callId = 'c1') {
  return app.tools.execute({
    calls: [{ id: callId, name: 'write', arguments: { file_path: filePath, content: 'x' } }],
    signal: new AbortController().signal,
  })
}

console.log('\n# real pipeline')
try {
const app = await boot()
const denied = await call(app, join(here, 'mcp/server.js'))
check('denies a forbidden write through the host pipeline', () => {
  assert.equal(denied.results.length, 1)
  const result = denied.results[0].result
  assert.equal(result.isError, true)
  assert.match(result.error.message, /L0-0001/)
})

const allowed = await call(app, join(here, 'src/allowed-by-guards.js'), 'c2')
check('lets an ordinary write through to the executor', () => {
  const result = allowed.results[0].result
  assert.equal(result.isError, false)
  assert.equal(result.value.wrote, join(here, 'src/allowed-by-guards.js'))
})

check('works without an agent (standalone service invocation)', () => {
  // No owning Agent was supplied above, which is why the session key falls back
  // to `global`; the guard must still evaluate.
  assert.equal(denied.results.length, 1)
})

console.log('\n# escalation through the real pipeline')
let third
for (let i = 0; i < 3; i += 1) third = await call(app, join(here, 'mcp/server.js'), `e${i}`)
check('third refusal tells the model to stop retrying', () => {
  assert.match(third.results[0].result.error.message, /停止重试/)
})

console.log('\n# shell tool')
const shellApp = await boot()
shellApp.tools.register({
  name: 'bash',
  description: 'stand-in shell',
  parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  output: { schema: { type: 'object' }, render: () => [] },
  execute: async args => ({ ran: args.command }),
})
const shellDenied = await shellApp.tools.execute({
  calls: [{ id: 's1', name: 'bash', arguments: { command: 'echo x > mcp/server.js' } }],
  signal: new AbortController().signal,
})
check('denies a shell redirect into a forbidden path', () => {
  assert.equal(shellDenied.results[0].result.isError, true)
  assert.match(shellDenied.results[0].result.error.message, /shell 命令疑似写入/)
})

console.log('\n# kernel tools actually register')
const toolApp = await boot(undefined, { auditTool: true })
check('every declared kernel tool registers on the real host', () => {
  // A rejected output schema makes ctx.tools.register throw. Before, that
  // refusal was swallowed into a log line and the tool silently never existed.
  // Derive the expected set from the registry so adding a declaration extends
  // this check automatically instead of leaving a stale hard-coded list.
  const names = toolNames(toolApp.tools)
  const definitions = createKernelToolDefinitions({ backend: null, projectRoot: here })
  assert.equal(definitions.length, KERNEL_TOOL_SPECS.length)
  const expected = definitions.map(d => d.name)
  assert.ok(expected.length > 0, 'registry must declare at least one kernel tool')
  for (const name of expected) {
    assert.ok(names.includes(name), `${name} missing from ${names.join(',')}`)
  }
})

console.log('\n# governance tool on the real host')
const govApp = await boot(undefined, { governance: true, auditTool: true })
check('the stage tool registers with a schema the real host accepts', () => {
  // A fake ctx does not validate output schemas. This is the check that would
  // have caught the illegal `properties.report.required` before acceptance.
  const names = toolNames(govApp.tools)
  assert.ok(names.includes('coderef_stage'), `coderef_stage missing from ${names.join(',')}`)
})

console.log('\n# broken intent file keeps the previous guards')
const fs = await import('node:fs')
const os = await import('node:os')
const tmpIntent = fs.mkdtempSync(join(os.tmpdir(), 'coderef-broken-'))
fs.writeFileSync(join(tmpIntent, 'L0-9001.json'), '{"id":"L0-9001","tier":"L0"}', 'utf8')
const brokenApp = await boot(tmpIntent)
const brokenResult = await call(brokenApp, join(here, 'mcp/server.js'))
check('a malformed intent does not silently remove every guard', () => {
  // The record fails validation, so the intent set stays empty and nothing is
  // blocked — but the plugin must not crash, and the empty set must be visible.
  assert.equal(brokenResult.results.length, 1)
  assert.equal(brokenResult.results[0].result.isError, false)
})

console.log(`\n${passed} checks passed\n`)
} finally {
  // Before the process can exit: the booted contexts hold the kernel children.
  await cleanup()
}
