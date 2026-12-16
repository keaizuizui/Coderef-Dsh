/**
 * Resident consolidation tests.
 *
 * The point of this layer is that it runs *without being asked*, so the tests
 * are about timing and restraint: it must fire after a dirty turn, must not fire
 * twice in a row, must not fire when nothing changed, and must never let the
 * kernel's slowness or failure reach the turn.
 *
 * The second line (deterministic false_memory_check) has its own set of rules:
 * a write must have been seen, an hour must have passed, and a broken check must
 * not disturb the change_guard line running next to it.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createResident } from '../src/resident/index.js'
import { resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/** A kernel stand-in that answers change_guard directly, no task polling. */
function fakeKernel(response) {
  const calls = []
  return {
    calls,
    available: true,
    error: '',
    start: async () => true,
    call: async (name, args) => {
      calls.push({ name, args })
      if (name === 'coderef_change_guard') return response
      if (name === 'coderef_task_status') return { status: 'completed', content: '{}' }
      return {}
    },
  }
}

/** A kernel stand-in that can answer both lines independently. */
function dualKernel({ guard = { status: 'completed', findings: 0, source: 'diff' }, dream = {}, guardDelayMs = 0, dreamThrows = false } = {}) {
  const calls = []
  return {
    calls,
    available: true,
    error: '',
    start: async () => true,
    call: async (name) => {
      calls.push({ name })
      if (name === 'coderef_change_guard') {
        if (guardDelayMs > 0) await wait(guardDelayMs)
        return guard
      }
      if (name === 'coderef_dream') {
        if (dreamThrows) throw new Error('dream blew up')
        return dream
      }
      if (name === 'coderef_task_status') return { status: 'completed', content: '{}' }
      return {}
    },
  }
}

const dreamCalls = backend => backend.calls.filter(c => c.name === 'coderef_dream')
const guardCalls = backend => backend.calls.filter(c => c.name === 'coderef_change_guard')

console.log('\n# triggers')
{
  const backend = fakeKernel({ status: 'completed', findings: 0, source: 'diff' })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 20, minIntervalMs: 0, memoryCheck: false })
  resident.schedule('test')
  check('a clean project never wakes the kernel', () => assert.equal(backend.calls.length, 0))
  await wait(60)
  assert.equal(backend.calls.length, 0)
  resident.close()
}

{
  const backend = fakeKernel({ status: 'completed', findings: 0, source: 'diff' })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 20, minIntervalMs: 0, memoryCheck: false })
  resident.markDirty()
  resident.schedule('test')
  await wait(80)
  check('a dirty turn reaches change_guard', () => {
    assert.equal(backend.calls[0].name, 'coderef_change_guard')
    assert.equal(backend.calls[0].args.project_path, '/p')
  })
  check('a clean result is reported as passing', () => {
    assert.match(resident.summary(), /深检通过/)
    assert.match(resident.summary(), /回合结束后自动执行/)
  })
  resident.close()
}

{
  const backend = fakeKernel({ status: 'completed', findings: 3, summary: { high: 1 } })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 20, minIntervalMs: 0, memoryCheck: false })
  resident.markDirty()
  resident.schedule('test')
  await wait(80)
  check('findings are counted and surfaced', () => {
    assert.match(resident.summary(), /3 条退化/)
    assert.match(resident.summary(), /high 1/)
  })
  resident.close()
}

console.log('\n# restraint')
{
  const backend = fakeKernel({ status: 'completed', findings: 0, source: 'diff' })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 10_000, memoryCheck: false })
  resident.markDirty()
  resident.schedule('first')
  await wait(50)
  const first = backend.calls.length
  resident.markDirty()
  resident.schedule('second')
  await wait(50)
  check('rate-limiting keeps a long session from hammering the kernel', () => {
    assert.equal(first, 1)
    assert.equal(backend.calls.length, 1, 'the second schedule must be dropped')
  })
  resident.close()
}

{
  const backend = fakeKernel({ status: 'completed', findings: 0, source: 'diff' })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0, memoryCheck: false })
  resident.markDirty()
  resident.schedule('a')
  resident.schedule('b')
  resident.schedule('c')
  await wait(60)
  check('a burst of edits becomes one consolidation', () => assert.equal(backend.calls.length, 1))
  resident.close()
}

console.log('\n# failure containment')
{
  const backend = fakeKernel({ status: 'error', error: 'kernel said no' })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0, memoryCheck: false })
  resident.markDirty()
  resident.schedule('test')
  await wait(60)
  check('a failing kernel is reported, not thrown', () => {
    assert.match(resident.summary(), /深检失败/)
    assert.equal(resident.status().lastError, '')
  })
  resident.close()
}

{
  const backend = {
    available: false,
    error: 'no python',
    start: async () => false,
    call: async () => { throw new Error('should not be called') },
  }
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0 })
  resident.markDirty()
  resident.schedule('test')
  await wait(60)
  check('an unavailable kernel is recorded and costs nothing', () => {
    assert.equal(resident.summary(), '')
    assert.match(resident.status().lastError, /kernel unavailable: no python/)
    assert.match(resident.status().checkError, /kernel unavailable: no python/)
  })
  resident.close()
}

{
  const backend = fakeKernel({ status: 'completed', findings: 0, source: 'diff' })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0 })
  resident.markDirty()
  resident.schedule('test')
  resident.close()
  await wait(60)
  check('close() cancels a queued consolidation', () => assert.equal(backend.calls.length, 0))
}

console.log('\n# task polling')
{
  let polls = 0
  const backend = {
    available: true,
    error: '',
    start: async () => true,
    call: async name => {
      if (name === 'coderef_change_guard') return { status: 'running', task_id: 't1' }
      if (name === 'coderef_task_status') {
        polls += 1
        return polls < 2
          ? { status: 'running' }
          : { status: 'completed', content: JSON.stringify({ status: 'completed', findings: 2, summary: { high: 0 } }) }
      }
      return {}
    },
  }
  const resident = createResident({ backend, projectRoot: () => '/p', minIntervalMs: 0, jobDeadlineMs: 10_000, memoryCheck: false })
  resident.markDirty()
  await resident.consolidate('direct')
  check('a background kernel job is awaited instead of leaked', () => {
    assert.ok(polls >= 2)
  })
}

console.log('\n# memory check (deterministic)')
{
  const backend = dualKernel({ dream: { status: 'ok', notes: { decayed: 0, rejected: 0, dropped: 0, total: 3 } } })
  const resident = createResident({
    backend,
    projectRoot: () => '/p',
    debounceMs: 10,
    minIntervalMs: 0,
    memoryCheckIntervalMs: 60_000,
  })
  resident.markDirty()
  resident.schedule('first')
  await wait(50)
  resident.markDirty()
  resident.schedule('second')
  await wait(50)
  check('re-verification is rate-limited on its own clock', () => {
    assert.equal(dreamCalls(backend).length, 1, 'the second schedule must be dropped')
    assert.equal(guardCalls(backend).length, 2, 'change_guard has a separate limit')
  })
  resident.close()
}

{
  const backend = dualKernel({ dream: { status: 'ok', notes: { decayed: 0, rejected: 0, dropped: 0, total: 0 } } })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0, memoryCheckIntervalMs: 0 })
  resident.schedule('clean')
  await wait(60)
  check('no write this process means nothing can have gone stale', () => {
    assert.equal(dreamCalls(backend).length, 0)
    assert.equal(resident.status().lastCheck, null)
  })
  resident.close()
}

{
  const backend = dualKernel({ dream: { status: 'ok', notes: { decayed: 2, rejected: 1, dropped: 0, total: 12 } } })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0, memoryCheckIntervalMs: 0 })
  resident.markDirty()
  resident.schedule('decay')
  await wait(60)
  check('invalidated notes are counted in one line', () => {
    assert.match(resident.summary(), /记忆复核：降级 2 \/ 拒绝 1（共 12 条）/)
    assert.equal(resident.status().lastCheck.decayed, 2)
  })
  resident.close()
}

{
  const backend = dualKernel({ dream: { status: 'ok', notes: { decayed: 0, rejected: 0, dropped: 0, total: 7 } } })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0, memoryCheckIntervalMs: 0 })
  resident.markDirty()
  resident.schedule('clean')
  await wait(60)
  check('a check that invalidated nothing says so', () => {
    assert.match(resident.summary(), /记忆复核：无失效/)
  })
  resident.close()
}

{
  const backend = dualKernel({ dreamThrows: true })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0, memoryCheckIntervalMs: 0 })
  resident.markDirty()
  resident.schedule('boom')
  await wait(60)
  check('a throwing check is recorded, never rethrown', () => {
    assert.match(resident.status().checkError, /dream blew up/)
    assert.match(resident.summary(), /记忆复核失败：dream blew up/)
    assert.equal(resident.status().lastError, '', 'the guard line is untouched')
    assert.match(resident.summary(), /深检通过/)
  })
  resident.close()
}

{
  const backend = dualKernel({ guardDelayMs: 200 })
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0, memoryCheckIntervalMs: 0 })
  resident.markDirty()
  resident.schedule('both')
  await wait(80)
  check('a slow change_guard does not hold up the memory line', () => {
    assert.notEqual(resident.status().lastCheck, null, 'memory check should already be done')
    assert.equal(resident.status().last, null, 'change_guard should still be running')
    assert.equal(resident.status().checking, false)
  })
  await wait(250)
  check('both lines finish independently', () => {
    assert.notEqual(resident.status().last, null)
    assert.match(resident.summary(), /深检通过/)
    assert.match(resident.summary(), /记忆复核/)
  })
  resident.close()
}

{
  const backend = dualKernel()
  const resident = createResident({ backend, projectRoot: () => '/p', debounceMs: 10, minIntervalMs: 0, memoryCheckIntervalMs: 0 })
  resident.markDirty()
  resident.schedule('test')
  resident.close()
  await wait(60)
  check('close() cancels both lines', () => {
    assert.equal(backend.calls.length, 0)
    assert.equal(resident.status().pending, false)
    assert.equal(resident.status().checkPending, false)
  })
}

{
  const backend = dualKernel()
  const resident = createResident({
    backend,
    projectRoot: () => '/p',
    debounceMs: 10,
    minIntervalMs: 0,
    memoryCheck: false,
    memoryCheckIntervalMs: 0,
  })
  resident.markDirty()
  resident.schedule('off')
  await wait(60)
  check('memoryCheck: false never calls coderef_dream', () => {
    assert.equal(dreamCalls(backend).length, 0)
    assert.equal(guardCalls(backend).length, 1)
  })
  resident.close()
}

console.log('\n# memory check against the real kernel')
{
  const resolvedPython = resolveKernelPython({ repoRoot })
  const python = resolvedPython.python
  const home = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')
  if (!python || !existsSync(join(home, 'core', 'mcp_server.py'))) {
    console.log(`  skip kernel not installed (${python})`)
  } else {
    const root = mkdtempSync(join(tmpdir(), 'coderef-resident-memory-'))
    writeFileSync(join(root, 'app.js'), 'export const answer = 42\n', 'utf8')
    // A note whose evidence still exists: the deterministic job must keep it.
    mkdirSync(join(root, '.coderef', 'dream'), { recursive: true })
    writeFileSync(join(root, '.coderef', 'dream', 'notes.json'), JSON.stringify({
      notes: [{
        id: 'note-1',
        job: 'pitfall',
        claim_type: 'fact',
        status: 'verified',
        text: 'app.js 导出 answer',
        evidence: ['file:app.js'],
      }],
    }), 'utf8')

    const backend = createBackend({
      command: python,
      args: ['-m', 'core.mcp_server'],
      cwd: home,
      env: { CODEREF_TOOL_PROFILE: 'lite', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      timeoutMs: 60_000,
    })

    if (!(await backend.start())) {
      console.log(`  skip kernel did not start: ${backend.error}`)
    } else {
      const resident = createResident({
        backend,
        projectRoot: () => root,
        debounceMs: 10,
        minIntervalMs: 0,
        memoryCheckIntervalMs: 0,
        memoryCheckDeadlineMs: 120_000,
      })
      resident.markDirty()
      await resident.checkMemory('test')
      check('a deterministic re-verification produces a line', () => {
        const line = resident.summary()
        assert.ok(line.length > 0, `expected a line, got ${JSON.stringify(line)}`)
        assert.match(line, /\[常驻\] 记忆复核/)
      })
      console.log(`      ${resident.summary().split('\n').join('\n      ')}`)
      resident.close()
    }
    backend.close()
  }
}

console.log(`\n${passed} checks passed\n`)
