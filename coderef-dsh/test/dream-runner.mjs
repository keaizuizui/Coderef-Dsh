/**
 * Dream runner tests.
 *
 * Two layers, on purpose:
 *   - a fake kernel, so every gate (enabled / due / interval / runs / re-entry /
 *     errors) is tested deterministically and costs nothing;
 *   - one real kernel run, guarded by existence checks, because the fake proves
 *     the runner's logic but not that the real `coderef_dream` shape still
 *     matches it. That segment calls the LLM at most once.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createDreamRunner } from '../src/resident/dream.js'
import { dreamProjectRoot } from './helpers/dream-temp.mjs'
import { kernelPythonHint, resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

let passed = 0
async function check(label, fn) {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const quiet = { debug() {}, info() {}, warn() {} }
const DUE_TRUE = { status: 'ok', due: true, seeds: { total: 1, pending: 0 } }
const DUE_FALSE = { status: 'ok', due: false, seeds: { total: 0, pending: 0 } }
const RUN_OK = {
  status: 'ok',
  notes: { added: 1, verified: 1, rejected: 1, decayed: 0, dropped: 0, total: 1 },
}

/**
 * A kernel stand-in that records calls and lets each action be a value, an
 * Error, or a function (so a test can hold `run` open).
 * @param {{ status?: any, run?: any }} replies
 */
function fakeKernel({ status = DUE_FALSE, run = RUN_OK } = {}) {
  const calls = []
  function reply(handler) {
    if (handler instanceof Error) throw handler
    return typeof handler === 'function' ? handler() : handler
  }
  return {
    calls,
    async call(name, args, opts) {
      calls.push({ name, args, opts })
      if (name !== 'coderef_dream') throw new Error(`unexpected tool: ${name}`)
      if (args.action === 'status') return reply(status)
      if (args.action === 'run') return reply(run)
      throw new Error(`unexpected action: ${args.action}`)
    },
    runsSoFar() {
      return calls.filter(c => c.args.action === 'run').length
    },
  }
}

function runnerFor(backend, options = {}) {
  return createDreamRunner({ backend, projectRoot: dreamProjectRoot('dream-runner'), log: quiet, options })
}

console.log('\n# due() 三态')

await check('a kernel that says due:true is due', async () => {
  const backend = fakeKernel({ status: DUE_TRUE })
  assert.equal(await runnerFor(backend).due(), 'due')
})

await check('a kernel that says due:false with no seeds is not due', async () => {
  const backend = fakeKernel({ status: DUE_FALSE })
  assert.equal(await runnerFor(backend).due(), 'not_due')
})

await check('a pending seed makes it due even when the kernel says otherwise', async () => {
  const backend = fakeKernel({ status: { status: 'ok', due: false, seeds: { total: 2, pending: 2 } } })
  assert.equal(await runnerFor(backend).due(), 'due')
})

await check('an unavailable kernel reads as unknown, not as "not due"', async () => {
  const backend = fakeKernel({ status: new Error('kernel unavailable: not started') })
  assert.equal(await runnerFor(backend).due(), 'unknown')
})

await check('非结构化状态也是 unknown（读不到 ≠ 没事可做）', async () => {
  const backend = fakeKernel({ status: 'not json' })
  assert.equal(await runnerFor(backend).due(), 'unknown')
})

await check('unknown 后按 60s 起指数退避，期间不再问内核', async () => {
  let at = 1_000_000
  const backend = fakeKernel({ status: new Error('kernel starting') })
  const runner = createDreamRunner({
    backend,
    projectRoot: dreamProjectRoot('dream-unknown-backoff'),
    log: quiet,
    options: { now: () => at },
  })
  assert.equal(await runner.due(), 'unknown')
  const callsAfterFirst = backend.calls.length
  at += 59_000
  assert.equal(await runner.due(), 'not_due', '退避期内直接回 not_due')
  assert.equal(backend.calls.length, callsAfterFirst, '退避期内不得再问内核')
  at += 1_000
  assert.equal(await runner.due(), 'unknown', '60s 后重试一次')
  assert.equal(backend.calls.length, callsAfterFirst + 1)
})

await check('unknown 最多累计 5 次，退避封顶 960s 后不再翻倍', async () => {
  let at = 1_000_000
  const backend = fakeKernel({ status: new Error('still starting') })
  const runner = createDreamRunner({
    backend,
    projectRoot: dreamProjectRoot('dream-unknown-cap'),
    log: quiet,
    options: { now: () => at },
  })
  // 第 1..5 次：退避 60s → 120s → 240s → 480s → 960s。
  for (const delay of [60_000, 120_000, 240_000, 480_000, 960_000]) {
    const before = backend.calls.length
    assert.equal(await runner.due(), 'unknown')
    assert.equal(backend.calls.length, before + 1, '每次退避结束后允许问一次')
    at += delay - 1
    assert.equal(await runner.due(), 'not_due', '退避期内不追问')
    at += 1
  }
  // 第 6 次起按 960s 稳定重试：不继续翻倍。
  const before = backend.calls.length
  assert.equal(await runner.due(), 'unknown', '第 6 次仍允许询问')
  assert.equal(backend.calls.length, before + 1)
  at += 960_000 - 1
  assert.equal(await runner.due(), 'not_due', '封顶后仍是 960s，不是 1920s')
  at += 1
  assert.equal(await runner.due(), 'unknown')
  assert.equal(backend.calls.length, before + 2)
})

await check('读到一次正常应答就把 unknown 计数清零', async () => {
  let at = 1_000_000
  let fail = true
  const backend = {
    calls: [],
    async call(name, args) {
      this.calls.push({ name, args })
      if (args.action !== 'status') throw new Error('unexpected')
      if (fail) throw new Error('kernel starting')
      return DUE_FALSE
    },
  }
  const runner = createDreamRunner({
    backend,
    projectRoot: dreamProjectRoot('dream-unknown-reset'),
    log: quiet,
    options: { now: () => at },
  })
  assert.equal(await runner.due(), 'unknown')
  at += 60_000
  fail = false
  assert.equal(await runner.due(), 'not_due')
  // 清零后若再失败，退避又从 60s 起。
  fail = true
  assert.equal(await runner.due(), 'unknown')
  at += 59_000
  assert.equal(await runner.due(), 'not_due')
  at += 1_000
  assert.equal(await runner.due(), 'unknown')
})

console.log('\n# maybeRun gates')

await check('enabled:false never touches the kernel', async () => {
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, { enabled: false })
  assert.equal(await runner.maybeRun('test'), false)
  assert.equal(backend.calls.length, 0)
})

await check('due:false skips the run', async () => {
  const backend = fakeKernel({ status: DUE_FALSE })
  assert.equal(await runnerFor(backend).maybeRun('test'), false)
  assert.equal(backend.runsSoFar(), 0)
})

await check('a second call inside minIntervalMs does not run again', async () => {
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, { minIntervalMs: 60_000, maxRuns: 5 })
  assert.equal(await runner.maybeRun('first'), true)
  assert.equal(await runner.maybeRun('second'), false)
  assert.equal(backend.runsSoFar(), 1)
})

await check('maxRuns caps real runs, and run is synchronous with the deadline', async () => {
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, { minIntervalMs: 0, maxRuns: 1, deadlineMs: 12_345, job: 'recap' })
  assert.equal(await runner.maybeRun('first'), true)
  assert.equal(await runner.maybeRun('second'), false)
  assert.equal(backend.runsSoFar(), 1)
  const run = backend.calls.find(c => c.args.action === 'run')
  assert.equal(run.args.background, false, 'must force synchronous run')
  assert.equal(run.args.job, 'recap')
  assert.equal(run.opts.timeoutMs, 12_345)
  assert.equal(runner.status().runs, 1)
})

await check('runs 只在成功后才加：失败不消耗本会话预算', async () => {
  const backend = fakeKernel({ status: DUE_TRUE, run: { status: 'error', error: 'LLM 超时' } })
  const runner = runnerFor(backend, { minIntervalMs: 0, maxRuns: 1 })
  assert.equal(await runner.maybeRun('first'), false)
  assert.equal(runner.status().runs, 0, '失败的梦不算跑过')
  // 预算没被用掉：间隔为 0，下一次仍允许再试，而不是一次抖动就用光。
  assert.equal(await runner.maybeRun('retry'), false)
  assert.equal(backend.runsSoFar(), 2)
})

await check('SKIP 不消耗预算：配好 Key 之后仍会醒', async () => {
  const backend = fakeKernel({ status: DUE_TRUE, run: { status: 'SKIP', reason: 'no llm key' } })
  const runner = runnerFor(backend, { minIntervalMs: 0, maxRuns: 1 })
  assert.equal(await runner.maybeRun('skip'), true)
  assert.equal(runner.status().runs, 0, 'SKIP 不是一次做成的梦')
})

await check('忙碌门：宿主在跑自动审计/常驻扫描/建图时不发任何内核请求', async () => {
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, { minIntervalMs: 0, maxRuns: 1, busy: () => '自动审计正在跑' })
  assert.equal(await runner.maybeRun('busy'), false)
  assert.equal(backend.calls.length, 0, '忙碌时连 status 都不该问')
  assert.equal(runner.status().runs, 0)
})

await check('忙碌门放行后照常跑（不是永久关闭）', async () => {
  let busy = true
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, { minIntervalMs: 0, maxRuns: 1, busy: () => (busy ? '知识图谱构建中' : '') })
  assert.equal(await runner.maybeRun('busy'), false)
  busy = false
  assert.equal(await runner.maybeRun('free'), true)
})

await check('concurrent calls enter only once', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const backend = fakeKernel({
    status: DUE_TRUE,
    run: async () => {
      await gate
      return RUN_OK
    },
  })
  const runner = runnerFor(backend, { minIntervalMs: 0, maxRuns: 5 })
  const first = runner.maybeRun('a')
  const second = runner.maybeRun('b')
  assert.equal(await second, false, 'the second caller is turned away while the first is in flight')
  release()
  assert.equal(await first, true)
  assert.equal(backend.runsSoFar(), 1)
  assert.equal(runner.status().running, false)
})

console.log('\n# outcomes')

await check('SKIP is recorded as "no LLM config", not as a failure', async () => {
  const backend = fakeKernel({
    status: DUE_TRUE,
    run: { status: 'SKIP', reason: '未配置有效的主 LLM API Key' },
  })
  const runner = runnerFor(backend)
  assert.equal(await runner.maybeRun('test'), true)
  assert.match(runner.summary(), /无有效 LLM 配置，跳过/)
  assert.equal(runner.status().lastStatus, 'SKIP')
  assert.equal(runner.status().lastError, '')
})

await check('a throwing run does not escape, and lastError records why', async () => {
  const backend = fakeKernel({ status: DUE_TRUE, run: new Error('boom') })
  const runner = runnerFor(backend)
  let result
  await assert.doesNotReject(async () => { result = await runner.maybeRun('test') })
  assert.equal(result, false)
  assert.match(runner.status().lastError, /boom/)
  assert.match(runner.summary(), /补梦失败/)
})

await check('summary() is empty before anything happens', async () => {
  const runner = runnerFor(fakeKernel())
  assert.equal(runner.summary(), '')
  assert.deepEqual(runner.status(), { runs: 0, lastAt: 0, lastStatus: '', lastError: '', running: false })
})

console.log('\n# real kernel (at most one LLM call)')

// 环境默认值可被 CODEREF_PYTHON / CODEREF_HOME 覆盖，WSL 下需显式设置
const resolvedPython = resolveKernelPython({ repoRoot })
const PYTHON = resolvedPython.python
const KERNEL = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')

if (!PYTHON || !existsSync(join(KERNEL, 'core', 'mcp_server.py'))) {
  console.log('skipped: interpreter or kernel checkout not present；真内核断言未执行，不报 PASS')
  if (!PYTHON) console.log(kernelPythonHint(resolvedPython))
  process.exit(0)
}

const backend = createBackend({
  command: PYTHON,
  args: ['-m', 'core.mcp_server'],
  cwd: KERNEL,
  env: { CODEREF_TOOL_PROFILE: 'lite', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  timeoutMs: 60_000,
})

const root = mkdtempSync(join(tmpdir(), 'coderef-dream-runner-'))
try {
  mkdirSync(join(root, 'notes'), { recursive: true })
  writeFileSync(join(root, 'notes', 'evidence.txt'), 'run change_guard before commit\n', 'utf8')

  const seeded = await backend.call('coderef_dream', {
    action: 'seed',
    project_path: root,
    kind: 'pitfall',
    text: '改动后必须先跑 change_guard 再提交；证据见 file:notes/evidence.txt',
    source: 'dream-runner-test',
  })
  assert.equal(seeded.status, 'ok', 'the kernel must accept the seed')

  const runner = createDreamRunner({
    backend,
    projectRoot: root,
    log: quiet,
    options: { minIntervalMs: 0, maxRuns: 1, job: 'pitfall', deadlineMs: 240_000 },
  })

  await check('the real kernel reports a seeded project as due', async () => {
    assert.equal(await runner.due(), 'due')
  })

  await check('one real run produces a non-empty summary', async () => {
    assert.equal(await runner.maybeRun('test'), true)
    assert.ok(runner.summary().length > 0, 'summary must describe what happened')
    // 没有 LLM Key 时内核答 SKIP：那不是「做成了一次梦」，runs 应保持 0；
    // 真跑成（status=ok）才计入预算。
    assert.equal(runner.status().runs, runner.status().lastStatus === 'ok' ? 1 : 0)
  })
} finally {
  backend.close()
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed\n`)
