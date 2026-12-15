/**
 * 梦的共享锁：两条触发路径不许同时跑。
 *
 * 为什么值得单独一份用例：一次梦是一笔真实的 LLM 账单，而「两个东西同时以为该醒」
 * 恰好发生在最不显眼的时刻（进程刚起、定时器与对话撞在一起）。锁坏了没有报错，
 * 只有账单和重复笔记。所以这里把四种情形都钉住：谁先拿到、第二个让位、陈旧接管、
 * 以及锁文件建不出来时降级而不是永久停摆。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDreamLock } from '../src/resident/dream-lock.js'
import { createDreamProducer } from '../src/resident/dream-producer.js'
import { createDreamRunner } from '../src/resident/dream.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const root = mkdtempSync(join(tmpdir(), 'coderef-dream-lock-'))
const lockPath = join(root, '.coderef', 'dsh', 'dream.lock')

// 这把锁会拿「现在」和文件的 mtime 比，所以假时钟必须贴着真实时间起算，
// 否则每条用例都会因为「未来时间 - 真实 mtime」把别人的锁判成陈旧。
let clock = Date.now()
const now = () => clock

/** 内核假应答：due 恒真、run 恒成功，便于观察「到底有没有真的跑」。 */
function fakeKernel() {
  const calls = []
  return {
    calls,
    runs: () => calls.filter(call => call.args.action === 'run'),
    async call(name, args) {
      calls.push({ name, args })
      if (args.action === 'status') return { status: 'ok', due: true, drafts: { total: 0 } }
      return { status: 'ok', notes: { added: 1, verified: 1, rejected: 0 } }
    },
  }
}

console.log('\n# 锁本身')

await check('先拿到的人独占，第二个让位；释放后第二个才拿得到', () => {
  const first = createDreamLock({ path: lockPath, now })
  const second = createDreamLock({ path: lockPath, now })
  assert.equal(first.acquire(), true)
  assert.equal(first.acquired(), true)
  assert.equal(second.acquire(), false, '锁被占时第二个必须让位')
  assert.equal(second.acquired(), false)
  assert.equal(first.release(), true)
  assert.equal(second.acquire(), true, '释放后应能拿到')
  second.release()
})

await check('陈旧锁会被接管（否则进程崩一次梦就永久停摆）', () => {
  mkdirSync(join(root, '.coderef', 'dsh'), { recursive: true })
  writeFileSync(lockPath, 'dead-pid')
  const old = new Date(clock - 2 * 3600_000)
  utimesSync(lockPath, old, old)
  const lock = createDreamLock({ path: lockPath, now, staleMs: 30 * 60_000 })
  assert.equal(lock.acquire(), true)
  assert.equal(lock.acquired(), true)
  lock.release()
})

await check('锁文件建不出来时降级为进程内互斥，而不是判成「忙」', () => {
  const blocker = join(root, 'not-a-dir')
  writeFileSync(blocker, 'file')
  const lock = createDreamLock({ path: join(blocker, 'nested', 'dream.lock'), now })
  assert.equal(lock.acquire(), true, '只读项目上梦本来就写不了，但不该因此永远不跑')
  assert.equal(lock.degraded(), true)
  assert.equal(lock.release(), false, '没真的建过文件，就不该去删别人的')
})

console.log('\n# 两条触发路径互斥')

await check('锁被占时 runner 不发 run，也不把自己的 runs 记成 1', async () => {
  const holder = createDreamLock({ path: lockPath, now })
  holder.acquire()
  const backend = fakeKernel()
  const runner = createDreamRunner({
    backend,
    projectRoot: root,
    log: quiet,
    options: { minIntervalMs: 0, maxRuns: 3, recordRun: null, now },
  })
  assert.equal(await runner.maybeRun('background'), false)
  assert.equal(backend.runs().length, 0, '让位的一侧一次内核 run 都不该发')
  assert.equal(runner.status().runs, 0)
  holder.release()
})

await check('锁被占时生产者同样不发 run（连 status 都不发）', async () => {
  const holder = createDreamLock({ path: lockPath, now })
  holder.acquire()
  const backend = fakeKernel()
  const producer = createDreamProducer({
    backend,
    projectRoot: root,
    log: quiet,
    options: {
      drafts: true, evalReplay: false, draftIntervalMs: 0, statePath: null, recordRun: null, now,
    },
  })
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(backend.calls.length, 0, '没拿到锁就不该问内核')
  holder.release()
})

await check('同一把锁释放后，两边都能正常跑（先后各一次）', async () => {
  const backend = fakeKernel()
  const runner = createDreamRunner({
    backend, projectRoot: root, log: quiet, options: { minIntervalMs: 0, maxRuns: 3, recordRun: null, now },
  })
  assert.equal(await runner.maybeRun('background'), true)
  const producer = createDreamProducer({
    backend,
    projectRoot: root,
    log: quiet,
    options: { drafts: true, evalReplay: false, draftIntervalMs: 0, statePath: null, recordRun: null, now },
  })
  assert.equal(await producer.maybeProduce(), true)
  assert.equal(backend.runs().length, 2)
  // 两边都跑完，锁不该留在磁盘上（否则下一次启动会被挡 30 分钟）。
  assert.equal(existsSync(lockPath), false, '跑完必须释放锁')
})

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
