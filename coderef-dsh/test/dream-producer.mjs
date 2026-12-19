/**
 * 梦的生产侧：预算、轮转、失败退避、草稿堆积暂停，以及「生产完能读回来」。
 *
 * 为什么这些断言必须存在：生产器花的是用户的钱，而它跑在后台，没人盯着。
 * 「今天已经跑过了」「连续失败要退避」「草稿堆到 50 份就先别再生成」这三条
 * 只要有一条失守，症状都是「账单突然变大」或「草稿列表越来越长」——事后才看得见。
 *
 * 全部用假内核 + 假时钟，不联网、不写项目。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertDreamResult, shapeDreamResult } from '../src/tools/declarations/dream.js'
import { DRAFT_JOBS, EVAL_JOB, createDreamProducer } from '../src/resident/dream-producer.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const root = mkdtempSync(join(tmpdir(), 'coderef-dream-producer-'))
const statePath = join(root, 'state.json')

let clock = Date.UTC(2026, 11, 15, 2, 0, 0)
const now = () => clock

/**
 * 假内核：status 回草稿总数，run 回预设应答并记下 job。
 * @param {{ drafts?: number | (() => number), run?: (args: any) => any }} options
 */
function fakeKernel({ drafts = 0, run = () => ({ status: 'ok' }) } = {}) {
  const calls = []
  return {
    calls,
    runs: () => calls.filter(call => call.args.action === 'run'),
    async call(name, args) {
      calls.push({ name, args })
      if (args.action === 'status') {
        const total = typeof drafts === 'function' ? drafts() : drafts
        return { status: 'ok', drafts: { total }, due: true }
      }
      return typeof run === 'function' ? run(args) : run
    },
  }
}

function producerFor(backend, options = {}) {
  return createDreamProducer({
    backend,
    projectRoot: () => root,
    log: quiet,
    // 默认不落盘：每条用例从「干净的一天 + 游标 0」开始，互不影响。
    options: { statePath: null, now, recordRun: null, ...options },
  })
}

console.log('\n# 空态与生产')

await check('首次启动即到点；跑完之后 6 小时窗口内不再问内核', async () => {
  const backend = fakeKernel()
  const producer = producerFor(backend, { drafts: true, evalReplay: false, draftIntervalMs: 6 * 3600_000 })
  assert.deepEqual(producer.due(), { job: DRAFT_JOBS[0], kind: 'draft' }, '没有上一份草稿时，第一份不必等')
  assert.equal(await producer.maybeProduce(), true)
  assert.equal(producer.due(), null, '刚跑完不该马上再来一份')
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(backend.runs().length, 1)
})

await check('到点后生产第一份草稿：job 按轮转表取，且强制 background:false', async () => {
  const backend = fakeKernel()
  const producer = producerFor(backend, { drafts: true, evalReplay: false, draftIntervalMs: 0 })
  assert.equal(await producer.maybeProduce(), true)
  const run = backend.runs()[0]
  assert.equal(run.name, 'coderef_dream')
  assert.equal(run.args.action, 'run')
  assert.equal(run.args.job, DRAFT_JOBS[0])
  assert.equal(run.args.background, false, '后台任务会活过 deadline，必须同步跑')
  assert.equal(producer.status().lastStatus, 'ok')
  assert.match(producer.summary(), /草稿已生成/)
})

await check('生产出来的草稿能被只读入口读到（生产 → 消费）', () => {
  // 内核把草稿写进 drafts/ 后，模型侧读到的就是这个形状。
  const payload = {
    status: 'ok',
    action: 'drafts',
    drafts: [{ draft_id: 'draft-1', job: DRAFT_JOBS[0], items: 3, requires_confirmation: true }],
  }
  assert.equal(assertDreamResult(payload).ok, true)
  const text = shapeDreamResult(payload)
  assert.match(text, /draft-1/)
  assert.match(text, new RegExp(DRAFT_JOBS[0]))
  assert.match(text, /待人工确认/)
})

await check('四 job 轮转：连续四份草稿按 review → refactor → asset → noise', async () => {
  const backend = fakeKernel()
  const producer = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: 0, maxPerSession: 4, maxPerDay: 4,
  })
  for (let i = 0; i < 4; i += 1) assert.equal(await producer.maybeProduce(), true)
  assert.deepEqual(backend.runs().map(call => call.args.job), [...DRAFT_JOBS])
})

console.log('\n# 预算：6 小时 / 每会话 1 次 / 当日 2 次')

await check('每会话默认只生产 1 次', async () => {
  const backend = fakeKernel()
  const producer = producerFor(backend, { drafts: true, evalReplay: false, draftIntervalMs: 0 })
  assert.equal(await producer.maybeProduce(), true)
  assert.equal(await producer.maybeProduce(), false, '同一会话不该再生成第二份')
  assert.equal(backend.runs().length, 1)
})

await check('6 小时间隔：5 小时后不跑，6 小时后才跑', async () => {
  const backend = fakeKernel()
  clock += 24 * 3600_000
  let producer = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: 6 * 3600_000, maxPerSession: 5, maxPerDay: 5,
  })
  assert.equal(await producer.maybeProduce(), true)
  clock += 5 * 3600_000
  assert.equal(producer.due(), null, '5 小时还不到点')
  clock += 3600_000
  assert.deepEqual(producer.due(), { job: DRAFT_JOBS[1], kind: 'draft' })
})

await check('当日 2 次是跨重启的硬上限（状态落盘，新生产者接着算）', async () => {
  const backend = fakeKernel()
  clock += 24 * 3600_000
  const first = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: 0, maxPerSession: 9, maxPerDay: 2, statePath,
  })
  assert.equal(await first.maybeProduce(), true)
  assert.equal(await first.maybeProduce(), true)
  assert.equal(await first.maybeProduce(), false, '当日已满 2 次')
  const second = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: 0, maxPerSession: 9, maxPerDay: 2, statePath,
  })
  assert.equal(second.status().draftsToday, 2, '重启后仍应知道今天已经跑过 2 次')
  assert.equal(await second.maybeProduce(), false)
  assert.equal(readFileSync(statePath, 'utf8').includes('"dayDrafts": 2'), true)
})

await check('eval_replay 不占草稿预算，且 24 小时最多 1 次', async () => {
  const backend = fakeKernel()
  clock += 24 * 3600_000
  const producer = producerFor(backend, { drafts: false, evalReplay: true, evalIntervalMs: 24 * 3600_000 })
  assert.equal(await producer.maybeProduce(), true)
  assert.equal(backend.runs()[0].args.job, EVAL_JOB)
  assert.equal(await producer.maybeProduce(), false)
  clock += 23 * 3600_000
  assert.equal(producer.due(), null)
  clock += 3600_000
  assert.equal((await producer.maybeProduce()), true)
  assert.match(producer.summary(), /评估回放/)
})

console.log('\n# 失败、跳过与退避')

await check('SKIP 不是失败：不累积失败、不触发退避', async () => {
  const backend = fakeKernel({ run: () => ({ status: 'SKIP', reason: '无有效 LLM 配置' }) })
  const producer = producerFor(backend, { drafts: true, evalReplay: false, draftIntervalMs: 0 })
  assert.equal(await producer.maybeProduce(), true, 'SKIP 也算跑过（不再每拍重试）')
  assert.equal(producer.status().lastStatus, 'SKIP')
  assert.equal(producer.status().failures, 0)
  assert.equal(producer.status().backoffUntil, 0)
  assert.match(producer.summary(), /跳过/)
})

await check('连续失败 2 次退避 2 个间隔，退避期满才重新尝试', async () => {
  const interval = 3600_000
  let attempts = 0
  const backend = fakeKernel({
    run: () => {
      attempts += 1
      return { status: 'error', error: 'kernel exploded' }
    },
  })
  const producer = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: interval, maxPerSession: 9, maxPerDay: 9,
  })
  clock += 10 * 3600_000
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(producer.status().failures, 1)
  clock += interval
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(producer.status().failures, 0, '两次失败后进入退避，计数归零')
  assert.equal(producer.status().backoffUntil, clock + 2 * interval)
  assert.equal(attempts, 2)
  assert.equal(producer.due(), null, '退避期内不再尝试')
  clock += 2 * interval
  assert.notEqual(producer.due(), null)
})

console.log('\n# 草稿堆积：暂停生成，但不删文件')

await check('草稿达到 50 份时暂停生成，且连一次 run 都不发', async () => {
  const backend = fakeKernel({ drafts: 50 })
  clock += 24 * 3600_000
  const producer = producerFor(backend, { drafts: true, evalReplay: false, draftIntervalMs: 0 })
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(backend.runs().length, 0, '堆积时不许再花一次 LLM')
  assert.equal(producer.status().paused, true)
  assert.equal(producer.status().lastStatus, 'paused')
  assert.match(producer.summary(), /暂停生成/)
  assert.match(producer.summary(), /不会删除/)
})

await check('读不到草稿数量时也不猜 0：本轮不生成并计入失败', async () => {
  const backend = {
    async call(name, args) {
      if (args.action === 'status') return { status: 'error', error: 'kernel busy' }
      throw new Error('不该走到 run')
    },
  }
  clock += 24 * 3600_000
  const producer = producerFor(backend, { drafts: true, evalReplay: false, draftIntervalMs: 0 })
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(producer.status().failures, 1)
})

await check('失败不消耗预算：lastDraftAt / draftsToday 不动，due() 仍给出草稿', async () => {
  const backend = fakeKernel({ run: () => ({ status: 'error', error: 'kernel exploded' }) })
  const producer = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: 6 * 3600_000, maxPerSession: 2, maxPerDay: 2,
  })
  clock += 24 * 3600_000
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(producer.status().failures, 1)
  assert.equal(producer.status().draftsToday, 0, '失败不算今天做过一份')
  assert.equal(producer.status().sessionDrafts, 0, '失败不占会话预算')
  assert.deepEqual(producer.due(), { job: DRAFT_JOBS[0], kind: 'draft' },
    '失败后下一个间隔仍应给出草稿，而不是被当成「刚跑过」')
})

await check('评估回放失败同样不消耗 24h 预算', async () => {
  const backend = fakeKernel({ run: () => ({ status: 'error', error: 'eval failed' }) })
  const producer = producerFor(backend, { drafts: false, evalReplay: true, evalIntervalMs: 24 * 3600_000 })
  clock += 24 * 3600_000
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(producer.status().lastStatus, 'error')
  assert.deepEqual(producer.due(), { job: 'eval_replay', kind: 'eval' },
    '失败不该把下一次评估推后 24h')
})

await check('忙碌门：宿主忙时整拍让位，连草稿数都不问', async () => {
  const backend = fakeKernel()
  const producer = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: 0, busy: () => '自动审计正在跑',
  })
  clock += 24 * 3600_000
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(backend.calls.length, 0, '忙碌时不该发任何内核请求')
  assert.equal(producer.status().lastStatus, '')
})

console.log('\n# 开关')

await check('两个开关都关时什么都不做（不构造、不调内核）', async () => {
  const backend = fakeKernel()
  const producer = producerFor(backend, { drafts: false, evalReplay: false })
  assert.equal(producer.due(), null)
  assert.equal(await producer.maybeProduce(), false)
  assert.equal(backend.calls.length, 0)
})

await check('startBackground 在关闭时不起定时器，打开时 unref 定时器', async () => {
  const backend = fakeKernel()
  const off = producerFor(backend, { drafts: false, evalReplay: false })
  assert.deepEqual(off.startBackground(), { started: false, timer: null })
  const on = producerFor(backend, { drafts: true, evalReplay: false })
  const handle = on.startBackground()
  assert.equal(handle.started, true)
  assert.equal(handle.timer.hasRef(), false, '后台定时器不能拖住宿主退出')
  on.stop()
  assert.equal(existsSync(statePath), true)
})

await check('后台到点真的会生产一次（不是只有手动调才跑）', async () => {
  const backend = fakeKernel()
  clock += 48 * 3600_000
  const producer = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: 0, pollMs: 20, warmupMs: 5, maxPerSession: 1,
  })
  producer.startBackground()
  const deadline = Date.now() + 2000
  while (backend.runs().length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  producer.stop()
  assert.equal(backend.runs().length, 1, '后台路径必须能自己叫醒生产')
})

await check('轮转游标跨重启保留（重启不会永远回到 review_draft）', async () => {
  const backend = fakeKernel()
  const rotationPath = join(root, 'rotation.json')
  clock += 24 * 3600_000
  const first = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: 0, maxPerSession: 3, maxPerDay: 3, statePath: rotationPath,
  })
  await first.maybeProduce()
  const second = producerFor(backend, {
    drafts: true, evalReplay: false, draftIntervalMs: 0, maxPerSession: 3, maxPerDay: 3, statePath: rotationPath,
  })
  assert.deepEqual(second.due(), { job: DRAFT_JOBS[1], kind: 'draft' })
})

await check('eval_replay 不占草稿的会话预算（同一次会话两件事都能做）', async () => {
  const backend = fakeKernel()
  clock += 24 * 3600_000
  const producer = producerFor(backend, {
    drafts: true, evalReplay: true, draftIntervalMs: 0, evalIntervalMs: 24 * 3600_000,
  })
  assert.equal(await producer.maybeProduce(), true)
  assert.equal(backend.runs()[0].args.job, EVAL_JOB)
  assert.equal(await producer.maybeProduce(), true, '评估跑过之后草稿仍可生产')
  assert.equal(backend.runs()[1].args.job, DRAFT_JOBS[0])
})

await check('退避状态落盘：重启后仍然遵守退避（不能靠重启清零）', async () => {
  clock += 24 * 3600_000
  const failing = fakeKernel({ run: () => ({ status: 'error', error: 'boom' }) })
  const producer = producerFor(failing, {
    drafts: true, evalReplay: false, draftIntervalMs: 60_000, maxPerSession: 9, maxPerDay: 9, statePath,
  })
  await producer.maybeProduce()
  clock += 60_000
  await producer.maybeProduce()
  const restarted = producerFor(failing, {
    drafts: true, evalReplay: false, draftIntervalMs: 60_000, maxPerSession: 9, maxPerDay: 9, statePath,
  })
  assert.ok(restarted.status().backoffUntil > clock, '重启读回的退避时间应仍然有效')
  assert.equal(restarted.due(), null)
})

await check('status() 契约字段齐全（侧栏/日志读的就是这几个）', () => {
  const producer = producerFor(fakeKernel(), { drafts: true, evalReplay: true })
  const status = producer.status()
  for (const key of ['drafts', 'evalReplay', 'paused', 'sessionDrafts', 'draftsToday', 'maxPerDay', 'maxPerSession', 'maxDrafts', 'cursor', 'lastJob', 'lastStatus', 'lastError', 'failures', 'backoffUntil', 'running']) {
    assert.ok(key in status, `status() 缺字段 ${key}`)
  }
})

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
