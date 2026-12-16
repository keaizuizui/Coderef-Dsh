/**
 * 梦的后台唤醒单测：验证「没有对话也会醒」这条路真的被接上，且不会失控。
 *
 * 全部用假 backend，间隔压到几十毫秒，绝不让测试真睡两小时、也绝不真调 LLM。
 * 重点不是「定时器能跑」，而是四条底线：
 *   - 默认不启动（半夜自己花用户钱是事故，不是特性）；
 *   - 到点才问 `due()`，且不重复跑、不并发跑；
 *   - 定时器 unref，梦不能成为 dsh 退不出去的理由；
 *   - 失败只记日志（内核/LLM 挂了都算没做成一次梦）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDreamRunner } from '../src/resident/dream.js'
import { dreamProjectRoot } from './helpers/dream-temp.mjs'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const quiet = { debug() {}, info() {}, warn() {} }
const DUE_TRUE = { status: 'ok', due: true, seeds: { total: 1, pending: 0 } }
const DUE_FALSE = { status: 'ok', due: false, seeds: { total: 0, pending: 0 } }
const RUN_OK = { status: 'ok', notes: { added: 1, verified: 1, rejected: 0, decayed: 0, dropped: 0, total: 1 } }

/** 后台 tick 不是我们 await 的，任何逃逸出来的拒绝都必须被抓到这里。 */
const unhandled = []
process.on('unhandledRejection', error => { unhandled.push(error) })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 轮询而不是猜一个 sleep，慢机器也不会偶发红。 */
async function waitFor(predicate, timeoutMs = 3000, stepMs = 5) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (predicate()) return true
    await sleep(stepMs)
  }
  return predicate()
}

/**
 * 假内核：记录每次调用，`status` / `run` 可给值、给 Error、或给函数（用来把 run 卡住）。
 * @param {{ status?: any, run?: any }} replies
 */
function fakeKernel({ status = DUE_FALSE, run = RUN_OK } = {}) {
  const calls = []
  async function call(name, args, opts) {
    calls.push({ name, args, opts })
    if (name !== 'coderef_dream') throw new Error(`unexpected tool: ${name}`)
    const handler = args.action === 'status' ? status
      : args.action === 'run' ? run
        : new Error(`unexpected action: ${args.action}`)
    if (handler instanceof Error) throw handler
    return typeof handler === 'function' ? handler() : handler
  }
  return {
    calls,
    call,
    statusCalls() {
      return calls.filter(c => c.args.action === 'status').length
    },
    runs() {
      return calls.filter(c => c.args.action === 'run').length
    },
  }
}

function runnerFor(backend, options = {}) {
  // 本文件测的是「定时器会不会敲内核」，不是「静默期判断」——后者在 dream-material.mjs。
  // 静默期设为 0：markActivity 之后下一拍就该问，不必再等 40ms（也会让用例快很多）。
  return createDreamRunner({ backend, projectRoot: dreamProjectRoot('dream-background'), log: quiet, options: { quietMs: 0, ...options } })
}

console.log('\n# 默认关闭')

await check('background 未显式开启时 startBackground 不启动定时器', async () => {
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, { backgroundIntervalMs: 15, backgroundWarmupMs: 5, minIntervalMs: 0 })
  const handle = runner.startBackground()
  assert.equal(handle.started, false)
  assert.equal(handle.timer, null, 'no timer may be armed without an explicit opt-in')
  await sleep(80)
  assert.equal(backend.calls.length, 0, 'a closed background path must not touch the kernel')
  runner.dispose()
})

await check('enabled:false 时即便 background:true 也不启动', async () => {
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, {
    enabled: false,
    background: true,
    backgroundIntervalMs: 15,
    backgroundWarmupMs: 5,
    minIntervalMs: 0,
  })
  const handle = runner.startBackground()
  assert.equal(handle.started, false)
  await sleep(80)
  assert.equal(backend.calls.length, 0)
  runner.dispose()
})

console.log('\n# 后台唤醒')

await check('background:true 会启动定时器，且到点后真的查询 due', async () => {
  const backend = fakeKernel({ status: DUE_FALSE })
  const runner = runnerFor(backend, { background: true, backgroundIntervalMs: 15, backgroundWarmupMs: 5, minIntervalMs: 0 })
  const handle = runner.startBackground()
  assert.equal(handle.started, true)
  assert.ok(handle.timer, 'a started background path must hand back its timer')
  assert.equal(handle.timer.hasRef(), false, 'the timer must be unref\'d')
  // 后台只在「有新材料」时才问内核（见 dream-material.mjs）：
  // 没有活动就没有整理的由头，这里显式记一次。
  runner.markActivity('turn')
  assert.equal(await waitFor(() => backend.statusCalls() > 0), true, 'background must ask the kernel on its own clock')
  runner.dispose()
  assert.equal(backend.runs(), 0, 'not due means no LLM call')
})

await check('后台到点且内核说 due 时会完整跑一次梦', async () => {
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, {
    background: true,
    backgroundIntervalMs: 15,
    backgroundWarmupMs: 5,
    minIntervalMs: 0,
    maxRuns: 3,
  })
  runner.startBackground()
  runner.markActivity('turn')
  assert.equal(await waitFor(() => backend.runs() === 1), true, 'a due project must be dreamed on')
  runner.dispose()
  assert.equal(runner.status().runs, 1)
  assert.match(runner.summary(), /补梦完成/, 'the run must be summarised for the next turn')
  const run = backend.calls.find(c => c.args.action === 'run')
  assert.equal(run.args.background, false, 'the background trigger still runs the dream synchronously')
})

await check('自动醒留下可核对的记录：trigger=background，summary 标明自动', async () => {
  const records = []
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, {
    background: true,
    backgroundIntervalMs: 15,
    backgroundWarmupMs: 5,
    minIntervalMs: 0,
    maxRuns: 3,
    recordRun: record => records.push(record),
  })
  runner.startBackground()
  runner.markExternal('write')
  assert.equal(await waitFor(() => backend.runs() === 1), true)
  runner.dispose()
  assert.equal(records.length, 1, '一次醒只留一条记录')
  assert.equal(records[0].trigger, 'background', '内核记录分不出自动/人叫，这条必须写明 background')
  assert.equal(records[0].status, 'ok')
  assert.match(runner.summary(), /^\[梦·自动\]/, '注入里要一眼看出这是自己醒的')
})

await check('默认记录落在项目内 .coderef/dsh/dream-runs.jsonl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coderef-dream-record-'))
  try {
    const backend = fakeKernel({ status: DUE_TRUE })
    const runner = createDreamRunner({
      backend,
      projectRoot: dir,
      log: quiet,
      options: { minIntervalMs: 0, maxRuns: 1 },
    })
    assert.equal(await runner.maybeRun('background'), true)
    const line = JSON.parse(readFileSync(join(dir, '.coderef', 'dsh', 'dream-runs.jsonl'), 'utf8').trim())
    assert.equal(line.trigger, 'background')
    assert.equal(line.status, 'ok')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await check('人叫醒的梦不会被记成自动', async () => {
  const records = []
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, { minIntervalMs: 0, recordRun: record => records.push(record) })
  assert.equal(await runner.maybeRun('manual'), true)
  assert.equal(records[0].trigger, 'manual')
  assert.match(runner.summary(), /^\[梦\] /)
})

await check('后台按间隔反复检查，但受 minIntervalMs 约束不重复跑', async () => {
  const backend = fakeKernel({ status: DUE_TRUE })
  const runner = runnerFor(backend, {
    background: true,
    backgroundIntervalMs: 10,
    backgroundWarmupMs: 5,
    minIntervalMs: 600_000,
    maxRuns: 3,
  })
  runner.startBackground()
  runner.markActivity('turn')
  assert.equal(await waitFor(() => backend.runs() === 1), true)
  const statusAfterFirst = backend.statusCalls()
  await sleep(80)
  runner.dispose()
  assert.equal(backend.runs(), 1, 'the run gap must hold on the background path too')
  assert.equal(backend.statusCalls(), statusAfterFirst, 'ticks inside the gap must not hammer the kernel')
})

console.log('\n# 重入保护')

await check('一次梦还在跑时，后续 tick 不会并发第二次', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const backend = fakeKernel({
    status: DUE_TRUE,
    run: async () => {
      await gate
      return RUN_OK
    },
  })
  const runner = runnerFor(backend, {
    background: true,
    backgroundIntervalMs: 10,
    backgroundWarmupMs: 5,
    minIntervalMs: 0,
    maxRuns: 5,
  })
  runner.startBackground()
  runner.markActivity('turn')
  assert.equal(await waitFor(() => backend.runs() === 1), true)
  await sleep(80)
  assert.equal(backend.runs(), 1, 'a blocked dream must not be joined by a second one')
  assert.equal(runner.status().running, true)
  release()
  assert.equal(await waitFor(() => runner.status().running === false), true)
  runner.dispose()
  await sleep(40)
  assert.equal(backend.runs(), 1, 'nothing new may start after dispose')
})

await check('重复 startBackground 不会叠加定时器', async () => {
  const backend = fakeKernel({ status: DUE_FALSE })
  const runner = runnerFor(backend, { background: true, backgroundIntervalMs: 15, backgroundWarmupMs: 5, minIntervalMs: 0 })
  const first = runner.startBackground()
  const second = runner.startBackground()
  assert.equal(first.started, true)
  assert.equal(second.started, false, 'the second call arms nothing')
  assert.equal(second.timer, first.timer, 'the same timer is kept, not a second chain')
  runner.dispose()
})

console.log('\n# 停用')

await check('dispose() 之后定时器不再触发', async () => {
  const backend = fakeKernel({ status: DUE_FALSE })
  const runner = runnerFor(backend, { background: true, backgroundIntervalMs: 10, backgroundWarmupMs: 5, minIntervalMs: 0 })
  runner.startBackground()
  runner.markActivity('turn')
  assert.equal(await waitFor(() => backend.statusCalls() > 0), true)
  runner.dispose()
  const frozen = backend.calls.length
  await sleep(80)
  assert.equal(backend.calls.length, frozen, 'a disposed runner must be silent')
})

await check('stop() 停掉后可以再次 startBackground 重新启动', async () => {
  const backend = fakeKernel({ status: DUE_FALSE })
  const runner = runnerFor(backend, { background: true, backgroundIntervalMs: 10, backgroundWarmupMs: 5, minIntervalMs: 0 })
  assert.equal(typeof runner.stop, 'function')
  runner.startBackground()
  runner.markActivity('turn')
  assert.equal(await waitFor(() => backend.statusCalls() > 0), true)
  runner.stop()
  const frozen = backend.calls.length
  await sleep(60)
  assert.equal(backend.calls.length, frozen)
  const again = runner.startBackground()
  assert.equal(again.started, true, 'a stopped observer can be armed again')
  assert.equal(await waitFor(() => backend.calls.length > frozen), true)
  runner.dispose()
})

console.log('\n# 失败不抛')

await check('内核不可用时后台只记日志，且定时器已 unref', async () => {
  const backend = fakeKernel({ status: new Error('kernel unavailable: not started') })
  const runner = runnerFor(backend, { background: true, backgroundIntervalMs: 10, backgroundWarmupMs: 5, minIntervalMs: 0 })
  const handle = runner.startBackground()
  assert.equal(handle.timer.hasRef(), false, 'an unref\'d timer is the whole reason dsh can still exit')
  runner.markActivity('turn')
  assert.equal(await waitFor(() => backend.statusCalls() > 0), true)
  await sleep(30)
  runner.dispose()
  assert.equal(backend.runs(), 0, 'an unavailable kernel is simply "not due"')
  assert.equal(runner.status().lastError, '')
})

await check('run 抛错时后台记录 lastError 且不让异常逃逸', async () => {
  const backend = fakeKernel({ status: DUE_TRUE, run: new Error('boom-llm') })
  const runner = runnerFor(backend, {
    background: true,
    backgroundIntervalMs: 15,
    backgroundWarmupMs: 5,
    minIntervalMs: 0,
    maxRuns: 3,
  })
  runner.startBackground()
  runner.markActivity('turn')
  assert.equal(await waitFor(() => /boom-llm/.test(runner.status().lastError)), true)
  runner.dispose()
  assert.match(runner.summary(), /补梦失败/)
})

await check('整场后台路径没有产生未处理的 promise 拒绝', async () => {
  await sleep(60)
  assert.deepEqual(unhandled, [], 'a background dream must fail inside the log, never as a rejection')
})

console.log(`\n  ${passed} checks passed`)
