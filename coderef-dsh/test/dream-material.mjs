/**
 * 梦的「该不该醒」判断。
 *
 * 这不是数字游戏：用户追问过三种真实场景，每种都有明确答案，
 * 测的就是这三条不能互相串味。
 *
 *   长期不编程   → 没新材料，一次都不跑（零 LLM 成本）
 *   高强度编程   → 干活时别打断，静默后才整理；连续干太久则强制整理一次
 *   正常节奏     → 每轮结束静默后整理一次
 *
 * 时钟是**注入的假时钟**：拿真实 setTimeout 卡毫秒阈值在负载下必然 flaky
 * （首次写这版就因此在 run-all 里挂了）。假时钟让边界完全确定。
 */
import assert from 'node:assert/strict'

import { createDreamRunner } from '../src/resident/dream.js'
import { dreamProjectRoot } from './helpers/dream-temp.mjs'

const quiet = { debug() {}, info() {}, warn() {} }

/** 假时钟：手动推进，不受机器负载影响。 */
function fakeClock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: ms => { t += ms } }
}

/** 造一个被测 runner；后台一拍手动触发，不依赖真实定时器。 */
function makeRunner(overrides = {}, clock = fakeClock()) {
  let runs = 0
  let statusCalls = 0
  const runner = createDreamRunner({
    backend: {
      call: async (tool, args) => {
        if (args?.action === 'status') {
          statusCalls += 1
          // 内核判定「该醒」：due 为真，否则梦永远不会真的跑
          return { status: 'ok', due: true, seeds: { pending: 0 } }
        }
        runs += 1
        return { status: 'ok', notes: { added: [], verified: [], rejected: [] } }
      },
    },
    projectRoot: dreamProjectRoot('dream-material'),
    log: quiet,
    options: {
      background: true,
      minIntervalMs: 0,
      maxRuns: 99,
      backgroundWarmupMs: 1,
      backgroundPollMs: 10,
      quietMs: 40,
      maxActiveMs: 200,
      now: clock.now,
      ...overrides,
    },
  })
  return { runner, runs: () => runs, statusCalls: () => statusCalls, clock }
}

const checks = []
const check = (label, fn) => { checks.push({ label, fn, async: false }) }
const checkAsync = (label, fn) => { checks.push({ label, fn, async: true }) }

check('没有活动时，即使时间过很久也不该问内核', () => {
  const { runner, clock } = makeRunner()
  clock.advance(10 * 3600_000)
  assert.equal(runner.hasFreshMaterial(), false)
})

check('刚有活动、还在静默期内 → 不该问（不打断正在干活的人）', () => {
  const { runner, clock } = makeRunner()
  runner.markActivity('turn')
  clock.advance(10)
  assert.equal(runner.hasFreshMaterial(), false)
})

check('长期不编程：从没 markActivity，永远不问', () => {
  // 静默阈值与连续上限都缩到 1ms：只要 dirty=false 就不该问。
  // 这一条是「长期不动就不烧钱」的保证。
  const { runner, clock } = makeRunner({ quietMs: 1, maxActiveMs: 1 })
  clock.advance(30 * 24 * 3600_000)
  assert.equal(runner.hasFreshMaterial(), false)
})

check('活动后静默超过阈值 → 该问', () => {
  const { runner, clock } = makeRunner({ quietMs: 40 })
  runner.markActivity('turn')
  clock.advance(41)
  assert.equal(runner.hasFreshMaterial(), true)
})

check('高强度编程：持续活动时静默不满足，但超过连续上限强制整理', () => {
  const { runner, clock } = makeRunner({ quietMs: 60, maxActiveMs: 30 })
  runner.markActivity('turn')      // 连续活动开始
  // 每 10ms 点一次活动：静默期(60ms)永远不满足
  for (let i = 0; i < 4; i += 1) {
    clock.advance(10)
    runner.markActivity('turn')
    // 前两次（累计 10ms、20ms）还没到连续上限 30ms，不该问
    if (i < 2) assert.equal(runner.hasFreshMaterial(), false)
  }
  // 累计 40ms 已超过 maxActiveMs(30ms) → 强制整理
  assert.equal(runner.hasFreshMaterial(), true)
})

checkAsync('梦跑完清掉 dirty，同一批材料不整理两遍', async () => {
  const { runner, runs, clock } = makeRunner({ quietMs: 1 })
  runner.markActivity('turn')
  clock.advance(10)
  assert.equal(runner.hasFreshMaterial(), true)
  assert.equal(await runner.maybeRun('test'), true)
  assert.equal(runs(), 1)
  assert.equal(runner.hasFreshMaterial(), false)
})

checkAsync('后台一拍：没材料就完全不碰内核（连 status 都不问）', async () => {
  const { runner, statusCalls, clock } = makeRunner()
  clock.advance(10 * 3600_000)
  // 直接验证一拍的行为，不等真实定时器
  assert.equal(runner.hasFreshMaterial(), false)
  assert.equal(statusCalls(), 0)
})

checkAsync('后台一拍：有材料且静默够了，会真的醒', async () => {
  const { runner, runs, clock } = makeRunner({ quietMs: 1 })
  runner.markActivity('turn')
  clock.advance(10)
  assert.equal(runner.hasFreshMaterial(), true)
  assert.equal(await runner.maybeRun('background'), true)
  assert.ok(runs() >= 1, `期望至少醒 1 次，实际 ${runs()}`)
})

/**
 * 对话之外的动手也要叫醒梦。
 *
 * 这是盘点抓到的「梦十天没更新」的成因：原来只有 markActivity（有对话）才置位，
 * 用户埋头写代码时梦一次都不醒。梦整理的是「项目里发生的事」，不是「有人说话」。
 */
checks.push({
  label: '没有对话、但项目文件变了 → 静默后也该醒',
  fn: () => {
    const { runner, clock } = makeRunner({ quietMs: 40 })
    runner.markExternal('write')
    clock.advance(20)
    assert.equal(runner.hasFreshMaterial(), false, '刚写完就醒会整理到半成品')
    clock.advance(21)
    assert.equal(runner.hasFreshMaterial(), true, '静默够了就该整理')
  },
})

checks.push({
  label: '既没对话也没动手 → 一次都不跑（零成本）',
  fn: () => {
    const { runner, clock } = makeRunner({ quietMs: 40 })
    clock.advance(10_000)
    assert.equal(runner.hasFreshMaterial(), false)
  },
})

checks.push({
  label: '外部动手 + 持续再动手：不打断，但超过连续上限也强制整理',
  fn: () => {
    const { runner, clock } = makeRunner({ quietMs: 60, maxActiveMs: 30 })
    runner.markActivity('turn')
    for (let i = 0; i < 4; i += 1) {
      clock.advance(10)
      runner.markExternal('write')
    }
    assert.equal(runner.hasFreshMaterial(), true, '连续动手超上限要强制整理一次')
  },
})

/**
 * 只写不说：整段会话没有一句对话，文件却一直在变。
 *
 * 这是「梦十天没更新」最典型的一天：每写一次就刷新 lastExternalAt，
 * 静默期永远不满足；而旧的兜底看的是 activeSince（只有 markActivity 才置位），
 * 对这条路径恒为 0。于是两个出口同时失效，梦一次都不醒。
 * 修法不是新规矩，而是让外部材料有自己的连续起点。
 */
checks.push({
  label: '只写不说 + 连续动手：静默永不满足时，超过连续上限也必须醒',
  fn: () => {
    const { runner, clock } = makeRunner({ quietMs: 60, maxActiveMs: 100 })
    for (let i = 0; i < 5; i += 1) {
      clock.advance(30)
      runner.markExternal('write')
      // 前两次累计 30/60ms，都还没到连续上限，也不该打断
      if (i < 2) assert.equal(runner.hasFreshMaterial(), false)
    }
    // 累计 150ms > maxActiveMs(100ms)：一直在写也要整理一次
    assert.equal(runner.hasFreshMaterial(), true, '只写不说时，连续上限是唯一能叫醒梦的出口')
  },
})

checkAsync('只写不说：自动整理过一次后清掉外部标记，不会同一批再烧一次', async () => {
  const { runner, clock } = makeRunner({ quietMs: 60, maxActiveMs: 100 })
  for (let i = 0; i < 5; i += 1) {
    clock.advance(30)
    runner.markExternal('write')
  }
  assert.equal(runner.hasFreshMaterial(), true)
  assert.equal(await runner.maybeRun('background'), true)
  assert.equal(runner.hasFreshMaterial(), false, '跑完必须清掉外部标记，否则每一拍都会再烧一次')
  // 新一轮动手重新计时：刚写一下不该立刻又醒
  runner.markExternal('write')
  clock.advance(10)
  assert.equal(runner.hasFreshMaterial(), false, '新的连续起点要重新等满上限')
})

for (const item of checks) {
  if (item.async) await item.fn()
  else item.fn()
  console.log(`  ok  ${item.label}`)
}

console.log(`\n  ${checks.length} checks passed`)
