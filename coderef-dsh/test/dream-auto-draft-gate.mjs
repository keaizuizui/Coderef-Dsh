/**
 * `dreamAutoRun` / `dreamAutoDraft` 的门控：三档只有一档该生产草稿。
 *
 * 为什么单独测：草稿要花一次 LLM、且产物必须人确认。门控写成
 * 「`dreamAutoDraft: true` 就生产」会让只开了草稿开关的人意外开始花钱；
 * 写成「开了总开关就生产草稿」会把默认配置变成有成本的行为。两种都不可接受。
 *
 * 门控本身在 `producerGates` 一处（`src/index.js` 直接用它决定要不要构造生产器），
 * 所以这里既验判定，也验判定落到生产器上的实际行为（会不会发 run、发的是哪个 job）。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DRAFT_JOBS, EVAL_JOB, createDreamProducer, producerGates } from '../src/resident/dream-producer.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
let clock = Date.UTC(2026, 11, 15, 6, 0, 0)
const now = () => clock

/**
 * 真临时项目根：生产器会在根下建 `.coderef/dsh/dream.lock`。
 * 拿 `/proj` 当根时锁建不出来（走降级分支），测到的就不是真实路径。
 */
const root = await mkdtemp(join(tmpdir(), 'coderef-dream-gate-'))

/** 假内核：status 回草稿总数，run 恒成功并记下 job。 */
function fakeKernel({ drafts = 0 } = {}) {
  const calls = []
  return {
    calls,
    runs: () => calls.filter(call => call.args.action === 'run'),
    async call(name, args) {
      calls.push({ name, args })
      if (args.action === 'status') return { status: 'ok', drafts: { total: drafts }, due: true }
      return { status: 'ok', notes: { added: 0, verified: 0, rejected: 0 } }
    },
  }
}

/** 按门控结果构造生产器；门控为 null 时返回 null（宿主就是这个分支）。 */
function producerFrom(gates, backend) {
  if (gates === null) return null
  return createDreamProducer({
    backend,
    projectRoot: () => root,
    log: quiet,
    options: { statePath: null, recordRun: null, now, ...gates, draftIntervalMs: 0 },
  })
}

console.log('\n# 三档门控')

await check('dreamAutoRun=false：门控为 null，生产器根本不构造（草稿开关救不回来）', () => {
  assert.equal(producerGates({ dreamAutoRun: false, dreamAutoDraft: true }), null)
  assert.equal(producerGates({ dreamAutoDraft: true }), null)
  assert.equal(producerFrom(null, fakeKernel()), null)
})

await check('dreamAutoRun=true + dreamAutoDraft=false：只跑评估回放，不生产草稿', async () => {
  const gates = producerGates({ dreamAutoRun: true, dreamAutoDraft: false })
  assert.deepEqual(gates, { drafts: false, evalReplay: true })
  const backend = fakeKernel()
  const producer = producerFrom(gates, backend)
  assert.equal(await producer.maybeProduce(), true)
  assert.equal(backend.runs()[0].args.job, EVAL_JOB, '第一件该做的是确定性评估回放')
  assert.equal(await producer.maybeProduce(), false, '草稿关着就不该再跑第二件')
  assert.equal(backend.runs().length, 1)
  assert.equal(DRAFT_JOBS.includes(backend.runs()[0].args.job), false)
})

await check('两个都 true：先评估回放，再按轮转生产草稿', async () => {
  const gates = producerGates({ dreamAutoRun: true, dreamAutoDraft: true })
  assert.deepEqual(gates, { drafts: true, evalReplay: true })
  const backend = fakeKernel()
  const producer = producerFrom(gates, backend)
  assert.equal(await producer.maybeProduce(), true)
  clock += 1000
  assert.equal(await producer.maybeProduce(), true)
  assert.deepEqual(backend.runs().map(call => call.args.job), [EVAL_JOB, DRAFT_JOBS[0]])
})

await check('评估回放单独关掉时只剩草稿（门控不互相替代）', async () => {
  const gates = producerGates({ dreamAutoRun: true, dreamAutoDraft: true, dreamAutoReplay: false })
  assert.deepEqual(gates, { drafts: true, evalReplay: false })
  const backend = fakeKernel()
  const producer = producerFrom(gates, backend)
  assert.equal(await producer.maybeProduce(), true)
  assert.equal(backend.runs()[0].args.job, DRAFT_JOBS[0])
})

await check('两个都关（总开关开、草稿关、回放关）：一次内核调用都不发', async () => {
  const gates = producerGates({ dreamAutoRun: true, dreamAutoDraft: false, dreamAutoReplay: false })
  const backend = fakeKernel()
  const producer = producerFrom(gates, backend)
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(backend.calls.length, 0)
})

await rm(root, { recursive: true, force: true })

console.log(`\n${passed} checks passed`)
