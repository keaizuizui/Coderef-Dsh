/**
 * Graph keeper tests.
 *
 * Two layers of proof:
 *   1. A fake kernel proves the *trigger* is disciplined — it filters paths,
 *      coalesces bursts, rate-limits, contains failures, and stops on close.
 *   2. The real Python kernel (when installed) proves the *refresh* is real —
 *      the keeper drives `coderef_memory(mode=incr)` and gets a non-empty graph
 *      summary back. Runs on a throwaway temp project, never the repo itself.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createGraphKeeper } from '../src/graph/keeper.js'
import { resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A silent logger so the watcher's chatter does not drown the results. */
const quiet = { debug() {}, info() {}, warn() {}, error() {} }

/**
 * A kernel stand-in. Records every call and returns a canned sync envelope.
 * @param {(name: string, args: any) => any} [responder]
 */
function fakeKernel(responder) {
  const calls = []
  return {
    calls,
    available: true,
    error: '',
    start: async () => true,
    call: async (name, args, callOptions) => {
      calls.push({ name, args, callOptions })
      return responder ? responder(name, args) : {
        status: 'ok',
        mode: 'incr',
        synced_files: 1,
        changed_files: ['src/app.js'],
        kg_incremental: true,
        total_files: 1,
        kg: { nodes: 2, edges: 1, errors: [], built_mode: 'incremental' },
      }
    },
  }
}

console.log('\n# path filtering')
{
  const backend = fakeKernel()
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { debounceMs: 10, minIntervalMs: 0 } })
  keeper.markDirty('src/app.js')
  await wait(60)
  await check('a changed source file reaches the kernel', () => {
    assert.equal(backend.calls.length, 1)
    assert.equal(backend.calls[0].name, 'coderef_memory')
    assert.equal(backend.calls[0].args.mode, 'incr')
    assert.equal(backend.calls[0].args.background, false)
  })
  keeper.close()
}

{
  const backend = fakeKernel()
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { debounceMs: 10, minIntervalMs: 0 } })
  keeper.markDirty('node_modules/pkg/x.js')
  keeper.markDirty('dist/bundle.js')
  keeper.markDirty('lib/old.js')
  keeper.markDirty('.coderef/cache.js')
  keeper.markDirty('README.md') // not a source extension
  await wait(60)
  await check('ignored dirs and non-source files never mark dirty', () => {
    assert.equal(backend.calls.length, 0)
  })
  keeper.close()
}

console.log('\n# debounce')
{
  const backend = fakeKernel()
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { debounceMs: 40, minIntervalMs: 0 } })
  keeper.markDirty('a.js')
  keeper.markDirty('b.js')
  keeper.markDirty('c.js')
  await wait(160)
  await check('a burst of edits becomes one refresh', () => {
    assert.equal(backend.calls.length, 1)
  })
  keeper.close()
}

console.log('\n# rate limiting')
{
  const backend = fakeKernel()
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { debounceMs: 10, minIntervalMs: 600_000 } })
  keeper.markDirty('a.js')
  await wait(60)
  const second = await keeper.refresh('manual')
  await check('a second edit inside minIntervalMs does not refresh again, and says why', () => {
    assert.equal(backend.calls.length, 1)
    assert.equal(second.ok, false)
    assert.equal(second.status, 'rate_limited', '必须能和「失败/未脏」区分开')
    assert.ok(second.retryInMs > 0, '要给出多久后补刷')
  })
  keeper.close()
}

{
  // 被限频跳过时必须排一次补刷：冷却结束前什么都不做，到点必须刷新，
  // 否则窗口内的改动就永久丢了（review 复现过）。
  const backend = fakeKernel()
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { debounceMs: 10, minIntervalMs: 250 } })
  keeper.markDirty('a.js')
  await wait(60)
  assert.equal(backend.calls.length, 1, '第一次应立即刷新')
  keeper.markDirty('b.js')
  await wait(60)
  await check('冷却结束后补刷：窗口内的改动不会丢', async () => {
    assert.equal(backend.calls.length, 1, '冷却中不应立刻刷新')
    assert.equal(keeper.status().dirty, true, '改动仍标记为脏')
    await wait(400)
    assert.equal(backend.calls.length, 2, '冷却结束后必须补刷一次')
    assert.equal(keeper.status().dirty, false)
  })
  keeper.close()
}

console.log('\n# failure containment')
{
  const backend = fakeKernel(() => {
    throw new Error('kernel exploded')
  })
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { debounceMs: 10, minIntervalMs: 0 } })
  keeper.markDirty('a.js')
  await wait(70)
  await check('a throwing kernel is recorded, never thrown to the caller', () => {
    assert.match(keeper.status().lastError, /kernel exploded/)
    assert.equal(keeper.summary(), '')
    assert.equal(keeper.status().refreshes, 0)
  })
  keeper.close()
}

{
  const backend = {
    available: false,
    error: 'no python',
    start: async () => false,
    call: async () => {
      throw new Error('should not be called')
    },
  }
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { debounceMs: 10, minIntervalMs: 0 } })
  keeper.markDirty('a.js')
  await wait(70)
  await check('an unavailable kernel is recorded and costs nothing', () => {
    assert.match(keeper.status().lastError, /kernel unavailable: no python/)
    assert.equal(keeper.summary(), '')
  })
  keeper.close()
}

console.log('\n# shutdown')
{
  const backend = fakeKernel()
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { debounceMs: 80, minIntervalMs: 0 } })
  keeper.markDirty('a.js')
  keeper.close()
  await wait(160)
  await check('close() cancels a queued refresh', () => {
    assert.equal(backend.calls.length, 0)
  })
}

console.log('\n# watcher availability')
{
  const backend = fakeKernel()
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { watch: false, debounceMs: 10, minIntervalMs: 0 } })
  let threw = false
  try {
    keeper.start()
  } catch {
    threw = true
    process.exitCode = 1
  }
  await check('watch:false starts without a watcher or a crash', () => {
    assert.equal(threw, false)
    assert.equal(keeper.status().watching, false)
  })
  const ok = await keeper.refresh('manual')
  await check('an explicit refresh still works without a watcher', () => {
    assert.equal(ok.ok, true)
    assert.equal(ok.status, 'refreshed')
    assert.ok(keeper.summary().length > 0)
  })
  keeper.close()
}

{
  const backend = fakeKernel()
  const keeper = createGraphKeeper({
    backend,
    projectRoot: 'Z:/definitely/not/a/real/dir/xyz',
    log: quiet,
    options: { debounceMs: 10, minIntervalMs: 0 },
  })
  let threw = false
  try {
    keeper.start()
  } catch {
    threw = true
    process.exitCode = 1
  }
  await check('an unwatchable root degrades instead of throwing', () => {
    assert.equal(threw, false)
    assert.equal(keeper.status().watching, false)
  })
  keeper.close()
}

{
  const backend = fakeKernel()
  const root = mkdtempSync(join(tmpdir(), 'coderef-keeper-watch-'))
  const keeper = createGraphKeeper({ backend, projectRoot: root, log: quiet, options: { debounceMs: 50, minIntervalMs: 0 } })
  keeper.start()
  writeFileSync(join(root, 'created.js'), 'export const x = 1\n', 'utf8')
  await wait(700)
  await check('a real filesystem event on a source file reaches the kernel', () => {
    assert.ok(backend.calls.length >= 1, 'expected the watcher to fire')
  })
  keeper.close()
}

{
  const backend = fakeKernel()
  const root = mkdtempSync(join(tmpdir(), 'coderef-keeper-nested-'))
  mkdirSync(join(root, 'src', 'deep'), { recursive: true })
  const keeper = createGraphKeeper({ backend, projectRoot: root, log: quiet, options: { debounceMs: 50, minIntervalMs: 0 } })
  keeper.start()
  writeFileSync(join(root, 'src', 'deep', 'nested.js'), 'export const y = 2\n', 'utf8')
  await wait(700)
  await check('an edit in a subdirectory reaches the kernel (recursive watch)', () => {
    assert.ok(backend.calls.length >= 1, 'subdirectory edits must not be missed')
  })
  keeper.close()
}

console.log('\n# summary shape')
{
  const full = fakeKernel(() => ({
    status: 'ok',
    mode: 'incr',
    synced_files: 0,
    changed_files: [],
    kg_incremental: false,
    total_files: 3,
    kg: { nodes: 5, edges: 4, errors: [], built_mode: 'full' },
  }))
  const keeper = createGraphKeeper({ backend: full, projectRoot: '/p', log: quiet, options: { watch: false, debounceMs: 10, minIntervalMs: 0 } })
  await keeper.refresh('test')
  await check('a cold build says so: it is a full rebuild, not an increment', () => {
    assert.match(keeper.summary(), /\[图谱\]/)
    assert.match(keeper.summary(), /全量重建/)
    assert.equal(keeper.status().last.mode, 'full')
  })
  keeper.close()
}

{
  const incr = fakeKernel(() => ({
    status: 'ok',
    mode: 'incr',
    synced_files: 1,
    changed_files: ['src/app.js'],
    kg_incremental: true,
    kg: { nodes: 6, edges: 5, errors: [], built_mode: 'incremental' },
  }))
  const keeper = createGraphKeeper({ backend: incr, projectRoot: '/p', log: quiet, options: { watch: false, debounceMs: 10, minIntervalMs: 0 } })
  await keeper.refresh('test')
  await check('an incremental refresh is summarised as incremental', () => {
    assert.match(keeper.summary(), /增量刷新 1 个文件/)
    assert.equal(keeper.status().last.mode, 'incremental')
  })
  keeper.close()
}

console.log('\n# real kernel (skips when not installed)')
{
  const resolvedPython = resolveKernelPython({ repoRoot })
const python = resolvedPython.python
  const home = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')
  if (!python || !existsSync(join(home, 'core', 'mcp_server.py'))) {
    console.log(`  --  skipped: kernel not installed (${python ?? '请设置 CODEREF_PYTHON'})`)
  } else {
    const { createBackend } = await import('../src/backend/client.js')
    const backend = createBackend({
      command: python,
      args: ['-m', 'core.mcp_server'],
      cwd: home,
      env: { CODEREF_TOOL_PROFILE: 'full', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      timeoutMs: 300_000,
    })

    const root = mkdtempSync(join(tmpdir(), 'coderef-keeper-real-'))
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'util.js'), 'export function add(a, b) { return a + b }\n', 'utf8')
    writeFileSync(join(root, 'src', 'app.js'), "import { add } from './util.js'\nexport function main() { return add(1, 2) }\n", 'utf8')

    const keeper = createGraphKeeper({
      backend,
      projectRoot: () => root,
      log: quiet,
      options: { watch: false, debounceMs: 10, minIntervalMs: 0, deadlineMs: 240_000 },
    })
    const ok = await keeper.refresh('test')
    await check('the real kernel builds a graph on demand', () => {
      assert.equal(ok.ok, true, keeper.status().lastError)
      assert.ok(keeper.summary().length > 0, 'expected a non-empty summary line')
      assert.match(keeper.summary(), /\[图谱\]/)
    })
    keeper.close()

    // A modified file on the warm graph should come back as an increment.
    writeFileSync(join(root, 'src', 'util.js'), 'export function add(a, b) { return a + b }\nexport function sub(a, b) { return a - b }\n', 'utf8')
    const keeper2 = createGraphKeeper({
      backend,
      projectRoot: () => root,
      log: quiet,
      options: { watch: false, debounceMs: 10, minIntervalMs: 0, deadlineMs: 240_000 },
    })
    const ok2 = await keeper2.refresh('test')
    await check('a warm graph is refreshed incrementally by the real kernel', () => {
      assert.equal(ok2.ok, true, keeper2.status().lastError)
      assert.match(keeper2.summary(), /增量刷新/)
      assert.equal(keeper2.status().last.mode, 'incremental')
    })
    keeper2.close()
    backend.close()
  }
}

console.log('\n# spill envelope')
{
  // 内核把 >10KB 的结果落盘，只回 {note,file_path,chars}。旧实现直接读 res.kg，
  // 一次成功刷新因此被报成「节点 0 / 边 0」（真实项目 measured 33KB）。
  const root = mkdtempSync(join(tmpdir(), 'coderef-keeper-spill-'))
  const spillPath = join(root, 'sync_spill.json')
  writeFileSync(spillPath, JSON.stringify({
    status: 'ok',
    mode: 'incr',
    synced_files: 2,
    changed_files: ['src/a.js', 'src/b.js'],
    kg_incremental: true,
    kg: { nodes: 42, edges: 77, errors: [], built_mode: 'incremental' },
  }), 'utf8')
  const backend = fakeKernel(() => ({
    note: '结果较大，已落盘（避免 MCP 转义膨胀）。请用 Read 读取文件内容。',
    file_path: spillPath,
    chars: 33_000,
  }))
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { watch: false, debounceMs: 10, minIntervalMs: 0 } })
  const outcome = await keeper.refresh('test')
  await check('a spilled sync result is unwrapped: real node/edge counts, not 0/0', () => {
    assert.equal(outcome.ok, true)
    assert.match(keeper.summary(), /节点 42 \/ 边 77/)
    assert.equal(keeper.status().last.nodes, 42)
    assert.equal(keeper.status().last.edges, 77)
    assert.equal(keeper.status().last.mode, 'incremental')
  })
  keeper.close()
}

{
  // 反例：落盘文件读不回来时如实说「读不回」，不得伪造 0/0 结论
  const backend = fakeKernel(() => ({
    note: '结果较大，已落盘。',
    file_path: '/definitely/not/here/sync_spill.json',
    chars: 33_000,
  }))
  const keeper = createGraphKeeper({ backend, projectRoot: '/p', log: quiet, options: { watch: false, debounceMs: 10, minIntervalMs: 0 } })
  await keeper.refresh('test')
  await check('an unreadable spill is reported, never fabricated as 0/0', () => {
    assert.match(keeper.summary(), /读不回/)
    assert.doesNotMatch(keeper.summary(), /节点 0 \/ 边 0/)
  })
  keeper.close()
}

console.log(`\n${passed} checks passed\n`)
