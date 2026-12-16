/**
 * Integration test: drive the plugin through a stand-in Cordis context.
 *
 * This checks the wiring the unit tests cannot see — that `apply` registers the
 * guards on `ctx.tools`, subscribes the pre-step hook, and that a reload of
 * intent assets takes effect without a restart.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** Every stand-in context we booted, so the test can dispose what `apply()` registered. */
const contexts = []
let cleaned = false

/**
 * Run the disposers `apply()` registered (watcher, resident, graph, **backend**)
 * in reverse order, exactly as a real Cordis fiber would on unload. Without
 * this the lazy kernel child keeps its stdio pipes ref'd and the process never
 * exits (D35) — the fake context used to drop every disposer on the floor.
 */
function cleanupAll() {
  if (cleaned) return
  cleaned = true
  for (const ctx of [...contexts].reverse()) {
    for (const dispose of [...ctx.disposers].reverse()) {
      try {
        dispose()
      } catch {
        // a disposer that throws must not hide the others
      }
    }
  }
}

/** Minimal Cordis stand-in: records what a real host would consume. */
function fakeContext(registerThrows = false) {
  const guards = []
  const registered = []
  const listeners = []
  const logs = []
  const disposers = []
  const ctx = {
    tools: {
      guard: fn => { guards.push(fn) },
      register: def => {
        if (registerThrows) throw new Error('schema.properties.report.required is not supported on type "string"')
        registered.push(def)
        return () => {}
      },
    },
    on: (event, handler) => { listeners.push({ event, handler }) },
    // A real effect stores its disposer; capturing it is what makes cleanup real.
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: {
      info: m => logs.push(`info ${m}`),
      warn: m => logs.push(`warn ${m}`),
      error: m => logs.push(`error ${m}`),
    },
    guards,
    registered,
    listeners,
    logs,
    disposers,
  }
  contexts.push(ctx)
  return ctx
}

try {
console.log('\n# apply')
const ctx = fakeContext()
// `kernelCwd` points at a nonexistent directory on every boot below: this is a
// wiring test with a fake ctx. Once the default kernelCwd resolves to a real
// kernel (P1-04), letting one start here turns a two-second guard/hook test into
// a real 120s+ kernel call. The backend object still exists, so tool
// registration is exercised; only spawning fails, and it fails fast.
const NO_KERNEL = join(root, 'test-no-kernel')
await apply(ctx, { projectRoot: root, intentDir: join(root, 'intent'), protectedPatterns: ['intent/**'], dream: false, kernelCwd: NO_KERNEL })

check('registers six guards (五道路径/角色闸 + 链尾参数判据；confirm=auto 不挂人闸)', () => assert.equal(ctx.guards.length, 6))
check('subscribes the pre-step hook, the tool observer, and the probe-chain feeder', () => {
  assert.equal(ctx.listeners.filter(l => l.event === 'agent/pre-step').length, 1)
  // 两个 tools/execute 监听：一个记写入痕迹（observer），
  // 一个把写事件喂给探查链（否则那条链永远停在第一步，等于装饰）。
  const feeders = ctx.listeners.filter(l => l.event === 'tools/execute')
  assert.equal(feeders.length, 2, '应有 observer + 探查链喂食者两个监听')
})
check('registers the audit tool', () => {
  const names = ctx.registered.map(t => t.name)
  assert.ok(names.includes('coderef_audit'), `coderef_audit missing from ${names.join(',')}`)
  assert.ok(names.includes('coderef_verify_findings'), `coderef_verify_findings missing from ${names.join(',')}`)
  assert.ok(names.includes('coderef_dispatch_metrics'), `coderef_dispatch_metrics missing from ${names.join(',')}`)
  assert.equal(new Set(names).size, names.length, 'tool names must be unique')
  assert.equal(typeof ctx.registered[0].execute, 'function')
})
check('logs the live intent count at startup', () => {
  assert.ok(ctx.logs.some(l => l.startsWith('info') && l.includes('4 active intent(s)')), ctx.logs.join('\n'))
})

console.log('\n# guard behaviour through the registered guards')
const [assetGuard, intentGuard, importGuard, changeGuard, shellGuard] = ctx.guards
check('intent guard denies a forbidden write', () => {
  const reason = intentGuard({ name: 'write', arguments: { file_path: join(root, 'mcp/server.js') } })
  assert.ok(reason)
  assert.match(reason, /L0-0001/)
})
check('asset guard denies an intent rewrite', () => {
  const reason = assetGuard({ name: 'edit', arguments: { file_path: join(root, 'intent/L0-0001.json') } })
  assert.ok(reason)
})
check('import guard stops a host dependency', () => {
  const reason = importGuard({ name: 'write', arguments: { file_path: join(root, 'src/x.js'), content: "import a from '@deepseek-ai/dsh-tools'\n" } })
  assert.ok(reason)
  assert.match(reason, /L0-0005/)
})
check('shell guard closes the redirect hole', () => {
  const reason = shellGuard({ name: 'bash', arguments: { command: "printf x > mcp/server.js" } })
  assert.ok(reason)
  assert.match(reason, /L0-0001/)
})
check('change guard refuses deleting a test file', () => {
  const reason = changeGuard({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Delete File: a.test.js\n*** End Patch' } })
  assert.ok(reason)
  assert.match(reason, /CHANGE-01/)
})
check('ordinary write passes every guard', () => {
  const exec = { name: 'write', arguments: { file_path: join(root, 'src/feature.js'), content: 'export const a = 1\n' } }
  for (const g of ctx.guards) assert.equal(g(exec), undefined)
})

console.log('\n# pre-step injection')
const handler = ctx.listeners.find(l => l.event === 'agent/pre-step').handler
const decision = await handler(
  { agent: { session: { id: 'session-1' } }, turn: 1, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
check('appends one attributed context message', () => {
  assert.equal(decision.messages.length, 1)
  const msg = decision.messages[0]
  assert.equal(msg.role, 'user')
  assert.equal(msg.source.kind, 'coderef-intent')
  assert.match(msg.content[0].text, /L0-0001/)
})
const again = await handler(
  { agent: { session: { id: 'session-1' } }, turn: 1, step: 2, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
const nextTurn = await handler(
  { agent: { session: { id: 'session-1' } }, turn: 2, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
check('does not re-inject the same turn twice', () => {
  assert.equal(again.messages.length, 0, '同一轮第二步不应重复注入')
  assert.equal(nextTurn.messages.length, 1, 'a new turn gets a fresh injection')
})

console.log('\n# observation feeds the next turn')
const observe = ctx.listeners.find(l => l.event === 'tools/execute').handler
await observe(
  { name: 'write', arguments: { file_path: join(root, 'src/changed.js') }, agent: { session: { id: 'session-1' } } },
  async () => ({ isError: false, content: [] }),
)
const afterChange = await handler(
  { agent: { session: { id: 'session-1' } }, turn: 3, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
check('the next turn reports what changed', () => {
  assert.equal(afterChange.messages.length, 1)
  assert.match(afterChange.messages[0].content[0].text, /上回合改动/)
  assert.match(afterChange.messages[0].content[0].text, /src\/changed\.js/)
})
const afterClear = await handler(
  { agent: { session: { id: 'session-1' } }, turn: 4, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
check('the change line is not repeated', () => {
  assert.doesNotMatch(afterClear.messages[0].content[0].text, /上回合改动/)
})

console.log('\n# escalation')
const repeated = { name: 'write', arguments: { file_path: join(root, 'mcp/x.js') }, agent: { session: { id: 'esc' } } }
intentGuard(repeated)
intentGuard(repeated)
const third = intentGuard(repeated)
check('third refusal escalates and tells the model to stop', () => {
  assert.match(third, /已被拒绝 2 次/)
  assert.match(third, /停止重试/)
})


console.log('\n# dream wiring')
const dreamCtx = fakeContext()
const dreamRoot = mkdtempSync(join(tmpdir(), 'coderef-int-dream-'))
mkdirSync(join(dreamRoot, '.coderef', 'dream'), { recursive: true })
writeFileSync(
  join(dreamRoot, '.coderef', 'dream', 'DREAM.md'),
  '# Dream\n## 坑\n- [假设] 改完先跑 change_guard\n',
  'utf8',
)
await apply(dreamCtx, { projectRoot: dreamRoot, intentDir: join(root, 'intent'), kernelCwd: NO_KERNEL })
const dreamHook = dreamCtx.listeners.find(l => l.event === 'agent/pre-step').handler
const dreamTurn = await dreamHook(
  { agent: { session: { id: 'd1' } }, turn: 1, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
check('quotes the kernel dream into the turn', () => {
  const text = dreamTurn.messages[0].content[0].text
  assert.match(text, /\[梦\] \.coderef\/dream\/DREAM\.md/)
  assert.match(text, /改完先跑 change_guard/)
  assert.match(text, /L0-0001/, 'the intent digest still rides along')
})

console.log('\n# governance stage gate')
const govCtx = fakeContext()
await apply(govCtx, { projectRoot: root, intentDir: join(root, 'intent'), governance: true, kernelCwd: NO_KERNEL })
check('registers the stage tool when governance is enabled', () => {
  assert.ok(govCtx.registered.some(t => t.name === 'coderef_stage'))
})
const stageTool = govCtx.registered.find(t => t.name === 'coderef_stage')
const stageArgs = { action: 'advance' }
const advanced = await stageTool.execute(stageArgs, { agent: { session: { id: 'gov-1' } } })
check('advancing without confirmation is refused with a reason', () => {
  assert.equal(typeof advanced.report, 'string')
  assert.ok(advanced.report.length > 0)
})
const status = await stageTool.execute({ action: 'status' }, { agent: { session: { id: 'gov-1' } } })
check('the stage tool reports progress', () => {
  assert.match(status.report, /治理进度|阶段|捋管线/)
})

console.log('\n# registration failure is visible')
const brokenCtx = fakeContext(true)
await apply(brokenCtx, { projectRoot: root, intentDir: join(root, 'intent'), kernelCwd: NO_KERNEL })
const brokenHook = brokenCtx.listeners.find(l => l.event === 'agent/pre-step').handler
const brokenTurn = await brokenHook(
  { agent: { session: { id: 'broken-1' } }, turn: 1, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
check('a tool that failed to register is announced to the model', () => {
  const text = brokenTurn.messages[0].content[0].text
  assert.match(text, /\[能力\]/, 'the degradation line must be present')
  assert.match(text, /未注册成功/)
})

console.log('\n# disabled')
const off = fakeContext()
await apply(off, { projectRoot: root, intentDir: join(root, 'intent'), enabled: false, kernelCwd: NO_KERNEL })
check('enabled:false registers nothing', () => {
  assert.equal(off.guards.length, 0)
  assert.equal(off.listeners.length, 0)
})

console.log(`\n${passed} checks passed\n`)
} finally {
  // Must run before the process can exit: the kernel children are what keep it alive.
  cleanupAll()
}
