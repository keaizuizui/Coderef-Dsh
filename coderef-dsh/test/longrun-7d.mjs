/**
 * 7×24 常驻长跑（时间注入，不真等）+ 规则生命周期 + 梦境草稿链。
 *
 * 已有用例都是「单次」或「形状级」：一次静默、一次 outbox、一条 classify。
 * 这一份把三件事按天推进，专门抓只有长跑才暴露的问题：
 *
 *   A. 常驻触发（7 天 × 1440 分钟）：工作时段反复写文件、午休/夜间静默、
 *      夜间低频改动。断言没有风暴（两次梦至少隔 minInterval）、没有漏触发
 *      （每段静默都等到一次梦）、无活动夜间零成本（连 status 都不问）。
 *   B. outbox 节流（7 天 × 每工作日 60 轮）：同一结论 5 轮内只投一次、
 *      每轮至多 3 条、新结论当轮必达；统计实际投递数，防止「每轮都播报」。
 *   C. 规则生命周期（时钟推进 30+ 天）：120 秒去重、第 10 次真实命中转正、
 *      误报 >10% 降级、观察满 30 天零触发退役，三条阈值都要在**正确时点**切换。
 *   D. 梦境链路（真内核 + 本地 OpenAI 兼容 stub，不联网不花钱）：
 *      夜间空闲触发 review_draft → 草稿落 `.coderef/dream/drafts/` →
 *      次日用 `coderef_dream(action=drafts)` 读回，核对正文、证据引用、去重。
 *
 * 时间全部可注入：A/B/C 用假时钟，7 天在秒级跑完；只有 D 需要真内核，
 * 但 LLM 是本地 stub。缺内核时 D 段顶格缩进的 `-- skipped:`，A/B/C 照跑，
 * 不把「没执行」伪装成 PASS。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createRuleLedger } from '../src/observation/rule-ledger.js'
import { createDreamRunner } from '../src/resident/dream.js'
import { createDreamProducer } from '../src/resident/dream-producer.js'
import { createOutbox } from '../src/resident/outbox.js'
import { resolveKernelPython } from './helpers/kernel-python.mjs'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
/** coderef-dsh/test -> coderef-dsh -> 仓库根（coderef-ai 与 coderef-dsh 同级）。 */
const WORKSPACE = resolve(TEST_DIR, '..', '..')
const quietLog = { debug() {}, info() {}, warn() {}, error() {} }

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const START = Date.UTC(2026, 5, 1, 0, 0, 0) // 周一 00:00（UTC）
const QUIET_MS = 30 * MIN
const MAX_ACTIVE_MS = 4 * HOUR
const MIN_INTERVAL_MS = 2 * HOUR
const POLL_MS = 10 * MIN
const TURNS_PER_DAY = 60

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const dayOf = at => Math.floor((at - START) / DAY) + 1
const clockOf = at => {
  const d = new Date(at)
  return `D${dayOf(at)} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

/**
 * 造 7 天活动表（确定性 LCG，换机器同一条时间线）。
 *
 * 工作时段 09:00–12:00 / 13:30–18:30 每 3–11 分钟改一次文件；
 * 每天 4 次对话；夜间只在第 2、5 天各留两次低频改动（模拟深夜偶尔保存）。
 */
function buildWeek() {
  let seed = 20260601
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  /** @type {Array<{ at: number, kind: 'turn'|'write', why: string }>} */
  const events = []
  for (let day = 0; day < 7; day += 1) {
    const base = START + day * DAY
    const dow = new Date(base).getUTCDay() // 0=周日
    const weekend = dow === 0 || dow === 6
    if (!weekend) {
      for (const [h, m] of [[9, 5], [11, 20], [14, 10], [17, 30]]) {
        events.push({ at: base + h * HOUR + m * MIN, kind: 'turn', why: '对话' })
      }
      for (const [fromH, toH] of [[9, 12], [13.5, 18.5]]) {
        let at = base + fromH * HOUR
        const end = base + toH * HOUR
        while (at < end) {
          events.push({ at: Math.round(at), kind: 'write', why: '工作时段写文件' })
          at += (3 + Math.floor(rand() * 9)) * MIN
        }
      }
    } else {
      events.push({ at: base + 15 * HOUR, kind: 'turn', why: '周末一次对话' })
    }
    // 夜间低频：第 2 天 02:00 / 02:40，第 5 天 02:10 / 03:20。
    if (day === 1) {
      events.push({ at: base + 2 * HOUR, kind: 'write', why: '深夜保存' })
      events.push({ at: base + 2 * HOUR + 40 * MIN, kind: 'write', why: '深夜保存' })
    }
    if (day === 4) {
      events.push({ at: base + 2 * HOUR + 10 * MIN, kind: 'write', why: '深夜保存' })
      events.push({ at: base + 3 * HOUR + 20 * MIN, kind: 'write', why: '深夜保存' })
    }
  }
  return events.sort((a, b) => a.at - b.at)
}

/** 连续活动合并成 burst：间隔 ≥ quietMs 视为两段。 */
function burstsOf(events, quietMs) {
  const out = []
  for (const event of events) {
    const last = out[out.length - 1]
    if (last === undefined || event.at - last.end >= quietMs) out.push({ start: event.at, end: event.at })
    else last.end = event.at
  }
  return out
}

const week = buildWeek()

// ═══════════════════════════════════════════════════════════════
// A. 7 天常驻触发：风暴 / 漏触发 / 夜间零成本
// ═══════════════════════════════════════════════════════════════
console.log('\n# A. 常驻触发：7 天 × 1440 分钟')

/** 假内核：due 恒真；记录每次调用发生在模拟时间的哪一刻。 */
function fakeNightKernel() {
  let now = () => START
  const calls = []
  return {
    calls,
    setNow(fn) { now = fn },
    async call(name, args) {
      const at = now()
      if (name !== 'coderef_dream') throw new Error(`unexpected tool ${name}`)
      if (args?.action === 'status') {
        calls.push({ at, action: 'status' })
        return { status: 'ok', due: true, seeds: { total: 0, pending: 0 } }
      }
      calls.push({ at, action: 'run', job: args?.job })
      return { status: 'ok', notes: { added: 1, verified: 1, rejected: 0 } }
    },
  }
}

const simProject = mkdtempSync(join(tmpdir(), 'coderef-longrun-resident-'))
const simulated = { at: START }
const kernel = fakeNightKernel()
kernel.setNow(() => simulated.at)
const runner = createDreamRunner({
  backend: kernel,
  projectRoot: simProject,
  log: quietLog,
  options: {
    // 常驻观察者：预算放到一周的量级，测的是触发判据与节流，不是默认会话上限。
    maxRuns: 500,
    minIntervalMs: MIN_INTERVAL_MS,
    quietMs: QUIET_MS,
    maxActiveMs: MAX_ACTIVE_MS,
    now: () => simulated.at,
    recordRun: null,
  },
})

/** @type {Array<{ at: number, cause: string }>} */
const runs = []
const simEnd = START + 7 * DAY
const eventQueue = [...week]
let eventIndex = 0

while (simulated.at < simEnd) {
  const at = simulated.at
  while (eventIndex < eventQueue.length && eventQueue[eventIndex].at <= at) {
    const event = eventQueue[eventIndex]
    if (event.kind === 'turn') runner.markActivity('turn')
    else runner.markExternal('write')
    eventIndex += 1
  }
  if (runner.hasFreshMaterial()) {
    const before = at
    const ran = await runner.maybeRun('background')
    if (ran) {
      // 归因：最近一次活动是什么、还是连续动手到了上限。
      let last = null
      for (let i = eventIndex - 1; i >= 0; i -= 1) {
        if (eventQueue[i].at <= before && before - eventQueue[i].at <= MAX_ACTIVE_MS + QUIET_MS) {
          last = eventQueue[i]
          break
        }
      }
      // 归因只用于报告：醒的时候这段活动还没停（连续上限），还是停手静默后。
      const burst = burstsOf(eventQueue.slice(0, eventIndex), QUIET_MS).pop()
      const active = burst !== undefined && before < burst.end + QUIET_MS
      const cause = active
        ? '连续活动达上限'
        : last?.kind === 'turn' ? '对话后静默' : '写文件后静默'
      runs.push({ at: before, cause })
    }
  }
  simulated.at += MIN
}

const bursts = burstsOf(week, QUIET_MS)
/** 漏触发：一段静默结束、且到下一段活动之间的空档足够走完 minInterval，却一次没醒。 */
const missed = []
for (let i = 0; i < bursts.length; i += 1) {
  const burst = bursts[i]
  const earliest = burst.end + QUIET_MS
  const nextStart = i + 1 < bursts.length ? bursts[i + 1].start : simEnd
  if (nextStart > simEnd) continue
  if (earliest > simEnd) break
  if (nextStart - earliest < MIN_INTERVAL_MS) continue // 空档不够一次节流，同步到下一段不算漏
  const served = runs.some(run => run.at >= earliest && run.at <= nextStart)
  if (!served) missed.push({ burst, earliest, nextStart })
}

const gaps = runs.slice(1).map((run, i) => run.at - runs[i].at)
const perDay = Array.from({ length: 7 }, (_, i) => runs.filter(run => dayOf(run.at) === i + 1).length)
const nightRuns = runs.filter(run => new Date(run.at).getUTCHours() < 7)
const inactiveNightRuns = nightRuns.filter(run => {
  const dayStart = START + (dayOf(run.at) - 1) * DAY
  return !week.some(event => event.at >= dayStart && event.at < dayStart + 7 * HOUR)
})
const statusCalls = kernel.calls.filter(call => call.action === 'status')

console.log('  ── 7 天触发时间线（前 12 次）──')
for (const [i, run] of runs.slice(0, 12).entries()) {
  console.log(`  #${String(i + 1).padStart(2)} ${clockOf(run.at)}  ${run.cause}`)
}
console.log(`  ── 共 ${runs.length} 次；每天 ${perDay.join(' / ')}；夜间 ${nightRuns.length} 次 ──`)

await check('风暴：任意两次梦至少隔 minInterval（2 小时）', () => {
  assert.ok(gaps.every(gap => gap >= MIN_INTERVAL_MS), `出现 ${gaps.filter(g => g < MIN_INTERVAL_MS).length} 次过密触发`)
})

await check('漏触发：每段够长的静默都等到了至少一次梦', () => {
  assert.equal(missed.length, 0, `漏了 ${missed.length} 段：${missed.slice(0, 3).map(m => clockOf(m.earliest)).join('、')}`)
})

await check('夜间低频不放大：无活动夜间零梦、有活动夜间至多 2 次', () => {
  assert.equal(inactiveNightRuns.length, 0, `无活动夜间醒了 ${inactiveNightRuns.length} 次`)
  for (let i = 0; i < 7; i += 1) {
    const count = nightRuns.filter(run => dayOf(run.at) === i + 1).length
    assert.ok(count <= 2, `第 ${i + 1} 天夜间醒了 ${count} 次`)
  }
})

await check('白天每天至少醒 1 次（不是「永远不醒」）', () => {
  const workdays = [1, 2, 3, 4, 5].filter(day => perDay[day - 1] > 0)
  assert.equal(workdays.length, 5, `有工作日的触发数为 0：${perDay.join('/')}`)
  assert.ok(perDay.every(count => count <= 12), `单日触发过多：${perDay.join('/')}`)
})

await check('只有在有材料时才问内核（无材料不产生 status 调用）', () => {
  // 每个 tick 只在 hasFreshMaterial() 为真时才会走到 maybeRun；这里核对
  // 「无活动夜间」没有任何 status。比逐拍记录更稳，也不依赖内部实现细节。
  const inactiveNightStatus = statusCalls.filter(call => {
    const hour = new Date(call.at).getUTCHours()
    if (hour >= 7) return false
    const dayStart = START + (dayOf(call.at) - 1) * DAY
    return !week.some(event => event.at >= dayStart && event.at < dayStart + 7 * HOUR)
  })
  assert.equal(inactiveNightStatus.length, 0)
})

// ═══════════════════════════════════════════════════════════════
// B. outbox：7 天投递节流
// ═══════════════════════════════════════════════════════════════
console.log('\n# B. outbox 节流：7 天 × 每工作日 60 轮')

const outbox = createOutbox({ dedupeTurns: 5, maxPerTurn: 3 })
const turnTimes = []
for (let day = 0; day < 7; day += 1) {
  const base = START + day * DAY
  if (new Date(base).getUTCDay() === 0 || new Date(base).getUTCDay() === 6) continue
  for (let i = 0; i < TURNS_PER_DAY; i += 1) turnTimes.push(base + 9 * HOUR + i * 10 * MIN)
}

/** 当轮可投递的结论：梦的最近一次结论 + 变更深检结论。 */
function itemsAt(at, turnIndex) {
  const items = []
  const lastRun = [...runs].reverse().find(run => run.at <= at)
  if (lastRun !== undefined) {
    items.push({ key: 'dream:ok', text: '[梦·自动] 补梦完成：新增 1 条（已验证 1，拒绝 0）' })
  }
  // 第 3 天 15:00 起深检发现退化并**保持**：结论文本变了，必须算新结论。
  const verdict = at >= START + 2 * DAY + 15 * HOUR
    ? '深检发现 2 条退化（high 1）'
    : '深检通过：未发现变更退化'
  items.push({ key: `guard:${verdict}`, text: `[常驻] ${verdict}` })
  void turnIndex
  return items
}

/** @type {Array<{ key: string, turn: number, at: number }>} */
const delivered = []
const firstSeen = new Map()
const missedFirst = []
let overLimit = 0
for (const [index, at] of turnTimes.entries()) {
  const turn = index + 1
  outbox.beginTurn(turn)
  const items = itemsAt(at, turn)
  // 每轮最多投 maxPerTurn，超出的按顺序放弃（与 resident.summary 一致）。
  let sent = 0
  for (const item of items) {
    if (!firstSeen.has(item.key)) firstSeen.set(item.key, turn)
    const result = outbox.offer(item)
    if (result.delivered) {
      sent += 1
      delivered.push({ key: item.key, turn, at })
    }
  }
  if (sent > 3) overLimit += 1
}
for (const [key, first] of firstSeen.entries()) {
  if (!delivered.some(item => item.key === key && item.turn === first)) missedFirst.push({ key, first })
}

const perKeyGaps = []
for (const key of firstSeen.keys()) {
  const turns = delivered.filter(item => item.key === key).map(item => item.turn)
  for (let i = 1; i < turns.length; i += 1) perKeyGaps.push(turns[i] - turns[i - 1])
}
const perDayDelivered = Array.from({ length: 7 }, (_, i) =>
  delivered.filter(item => dayOf(item.at) === i + 1).length)

console.log(`  ── 投递 ${delivered.length} 条 / ${turnTimes.length} 轮；每天 ${perDayDelivered.join(' / ')} ──`)

await check('同一结论 5 轮内不重复（含跨天）', () => {
  assert.ok(perKeyGaps.length > 0)
  assert.ok(perKeyGaps.every(gap => gap >= 5), `出现 ${perKeyGaps.filter(g => g < 5).length} 次窗口内重复`)
})

await check('每轮不超过 3 条', () => {
  assert.equal(overLimit, 0)
})

await check('新结论当轮必达（没有该说却没说的漏投）', () => {
  assert.deepEqual(missedFirst, [], `漏投：${JSON.stringify(missedFirst)}`)
})

await check('长期没有「每轮播报」：投递轮次占比 < 50%', () => {
  assert.ok(delivered.length < turnTimes.length * 0.5, `投递 ${delivered.length} / ${turnTimes.length}`)
})

// ═══════════════════════════════════════════════════════════════
// C. 规则生命周期：120 秒 / 10 次 / 10% / 30 天
// ═══════════════════════════════════════════════════════════════
console.log('\n# C. 规则生命周期：阈值在正确时点切换')

const ledgerRoot = mkdtempSync(join(tmpdir(), 'coderef-longrun-ledger-'))
const ledgerClock = { at: Date.UTC(2026, 0, 1, 0, 0, 0) }
/** @type {Array<Record<string, any>>} */
const denials = []
const ledger = createRuleLedger({
  dir: join(ledgerRoot, '.coderef', 'dsh'),
  now: () => ledgerClock.at,
  readDenials: () => denials,
  log: quietLog,
})
const rowOf = ruleId => ledger.snapshot().find(row => row.ruleId === ruleId)

// R-PROMOTE：先 3 次同窗口重复，再攒到 10 次真实命中。
ledgerClock.at = Date.UTC(2026, 0, 1, 0, 0, 0)
ledger.recordHumanVerdict({ ruleId: 'R-PROMOTE', verdict: 'true_positive', note: '人工核过' })
ledger.record({ ruleId: 'R-PROMOTE', action: 'warn', tool: 'bash' })
ledgerClock.at += 30_000
ledger.record({ ruleId: 'R-PROMOTE', action: 'warn', tool: 'bash' })
ledgerClock.at += 89_000
ledger.record({ ruleId: 'R-PROMOTE', action: 'warn', tool: 'bash' })

const dedupeRow = rowOf('R-PROMOTE')
const promoteHits = []
// 之后每 10 分钟一次，block / warn 交替，专测跨来源合并。
for (let i = 1; i <= 9; i += 1) {
  ledgerClock.at = Date.UTC(2026, 0, 1, 0, 0, 0) + i * 10 * MIN
  if (i % 2 === 0) {
    denials.push({
      ts: new Date(ledgerClock.at).toISOString(),
      kind: 'guard_denial',
      rule_id: 'R-PROMOTE',
      tool: 'bash',
    })
  } else {
    ledger.record({ ruleId: 'R-PROMOTE', action: 'warn', tool: 'bash' })
  }
  const row = rowOf('R-PROMOTE')
  promoteHits.push({ hits: row.hits, health: row.health })
}

// R-DEMOTE：10 次命中 + 9 真 / 1 误（恰好 10%）→ 不降级；再 1 条误报（2/11）→ 降级。
ledgerClock.at = Date.UTC(2026, 0, 1, 1, 0, 0)
for (let i = 0; i < 10; i += 1) {
  ledgerClock.at = Date.UTC(2026, 0, 1, 1, 0, 0) + i * 10 * MIN
  ledger.record({ ruleId: 'R-DEMOTE', action: 'warn', tool: 'write' })
}
for (let i = 0; i < 9; i += 1) {
  ledger.recordHumanVerdict({ ruleId: 'R-DEMOTE', verdict: 'true_positive', note: `核对 ${i}` })
}
ledger.recordHumanVerdict({ ruleId: 'R-DEMOTE', verdict: 'false_positive', note: '第 1 条误报' })
const atTenPercent = rowOf('R-DEMOTE')
ledger.recordHumanVerdict({ ruleId: 'R-DEMOTE', verdict: 'false_positive', note: '第 2 条误报' })
const aboveTenPercent = rowOf('R-DEMOTE')

// R-RETIRE：只有一条 skip（被观测到），此后 30 天零触发。
const retireBase = Date.UTC(2026, 0, 1, 0, 0, 0)
ledgerClock.at = retireBase
ledger.record({ ruleId: 'R-RETIRE', action: 'skip', tool: 'read', reason: '没有调用历史' })
const retireDay0 = rowOf('R-RETIRE')
ledgerClock.at = retireBase + 29 * DAY + 23 * HOUR + 59 * MIN
const retireDay29 = rowOf('R-RETIRE')
ledgerClock.at = retireBase + 30 * DAY
const retireDay30 = rowOf('R-RETIRE')
// 有命中史的规则不会因为「30 天」被退役。
ledgerClock.at = retireBase + 31 * DAY
const promotedAfterMonth = rowOf('R-PROMOTE')

const promoteClock = Date.UTC(2026, 0, 1, 0, 0, 0) + 9 * 10 * MIN
const promoteOffset = promoteClock - Date.UTC(2026, 0, 1, 0, 0, 0)
console.log(`  R-PROMOTE: 第 10 次真实命中（第 ${Math.floor(promoteOffset / DAY)} 天 ${String(new Date(promoteClock).getUTCHours()).padStart(2, '0')}:${String(new Date(promoteClock).getUTCMinutes()).padStart(2, '0')}）→ ${promotedAfterMonth.health}`)
console.log(`  R-DEMOTE : 误报率 ${Math.round(atTenPercent.falsePositiveRate * 100)}% → ${atTenPercent.health}；${Math.round(aboveTenPercent.falsePositiveRate * 100)}% → ${aboveTenPercent.health}`)
console.log(`  R-RETIRE : 第 0 天 ${retireDay0.health}；第 29 天 ${retireDay29.health}；第 30 天 ${retireDay30.health}`)

await check('120 秒窗口：3 次密集触发只算 1 次', () => {
  assert.equal(dedupeRow.hits, 1)
  assert.equal(dedupeRow.warns, 3, '原始次数仍如实保留')
})

await check('第 9 次仍不够、第 10 次真实命中才转正', () => {
  assert.equal(promoteHits[7].hits, 9, `第 9 条记录后应 9 次，实际 ${promoteHits[7].hits}`)
  assert.equal(promoteHits[7].health, 'hold', '9 次不能转正')
  assert.equal(promoteHits[8].hits, 10)
  const final = rowOf('R-PROMOTE')
  assert.equal(final.hits, 10, `10 次真实命中，实际 ${final.hits}`)
  assert.equal(final.health, 'promote')
})

await check('误报恰好 10% 不降级，超过 10% 才降级', () => {
  assert.equal(atTenPercent.falsePositiveRate, 0.1)
  assert.equal(atTenPercent.health, 'promote')
  assert.ok(aboveTenPercent.falsePositiveRate > 0.1)
  assert.equal(aboveTenPercent.health, 'demote')
})

await check('零触发观察满 30 天才退役（第 29 天不动）', () => {
  assert.equal(retireDay0.health, 'unobserved')
  assert.equal(retireDay0.ageDays, 0)
  assert.equal(retireDay29.health, 'unobserved')
  assert.equal(retireDay29.ageDays, 29)
  assert.equal(retireDay30.health, 'retire')
  assert.equal(retireDay30.ageDays, 30)
})

await check('有命中史的规则不会因「30 天」被误退役', () => {
  assert.notEqual(promotedAfterMonth.health, 'retire')
  assert.equal(promotedAfterMonth.hits, 10)
})

// ═══════════════════════════════════════════════════════════════
// D. 梦境链路：夜间生产 → 草稿落盘 → 次日消费（真内核 + 本地 stub）
// ═══════════════════════════════════════════════════════════════
console.log('\n# D. 梦境链路：夜间空闲 → 草稿 → 次日读回（真内核）')

const resolvedPython = resolveKernelPython({ repoRoot: WORKSPACE })
const python = resolvedPython.python
const kernelHome = process.env.CODEREF_HOME ?? join(WORKSPACE, 'coderef-ai')

/** 本地 OpenAI 兼容 stub：只监听 127.0.0.1，记录命中。 */
function startStub() {
  const state = { payload: { items: [] }, hits: 0, bodies: [] }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      state.hits += 1
      state.bodies.push(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'stub-chatcmpl-longrun',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'stub-model',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: JSON.stringify(state.payload) },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }))
    })
  })
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolvePromise(Object.assign(state, { server, baseUrl: `http://127.0.0.1:${port}/v1` }))
    })
  })
}

/** 带一个 git 提交的最小项目：草稿需要可起草上下文。 */
function makeProject() {
  const root = mkdtempSync(join(tmpdir(), 'coderef-longrun-dream-'))
  writeFileSync(join(root, 'a.js'), 'export function run() { return 1 }\n', 'utf8')
  const git = args => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  git(['init', '-q'])
  git(['-c', 'user.name=longrun', '-c', 'user.email=longrun@example.com', 'add', '.'])
  const commit = git(['-c', 'user.name=longrun', '-c', 'user.email=longrun@example.com', 'commit', '-q', '-m', 'init'])
  if (commit.status !== 0) {
    rmSync(root, { recursive: true, force: true })
    throw new Error(`git commit 失败：${commit.stderr || commit.stdout}`)
  }
  return root
}

const canRunKernel = python !== null
  && existsSync(join(kernelHome, 'core', 'mcp_server.py'))
  && spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0

if (!canRunKernel) {
  console.log(`  --  skipped: 真内核草稿链未执行（python=${python ?? '未找到'}，kernel=${kernelHome}）`)
  console.log('  --  skipped: A/B/C 已执行；D 段需 CODEREF_HOME 指向含 core/mcp_server.py 的判定层')
} else {
  /** 非占位符：内核 is_available() 会拒绝 test / sk-xxx 这类示例值。 */
  const STUB_KEY = 'stub-longrun-key-7d2c1a'
  const stub = await startStub()
  const project = makeProject()
  const backend = createBackend({
    command: python,
    args: ['-m', 'core.mcp_server'],
    cwd: kernelHome,
    env: {
      CODEREF_TOOL_PROFILE: 'lite',
      CODEREF_AUTO_SETUP: '0',
      CODEREF_API_KEY: STUB_KEY,
      CODEREF_BASE_URL: stub.baseUrl,
      CODEREF_MODEL: 'stub-model',
      CODEREF_PROVIDER: 'openai',
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
    },
    timeoutMs: 120_000,
  })
  try {
    const started = await backend.start()
    assert.equal(started, true, `内核启动失败：${backend.error ?? ''}`)
    const version = await backend.call('coderef_version', {})
    console.log(`  [KERNEL] ${version.version} base=${stub.baseUrl}`)

    // 夜间 02:00：这是一天的空闲时段（白天活动已停、次日工作尚未开始）。
    const day1 = Date.UTC(2026, 5, 2, 2, 0, 0)
    let producerNow = day1
    const day2 = day1 + DAY
    console.log(`  ${clockOf(day1)} 夜间空闲 → 触发 review_draft`)

    const seeded = await backend.call(
      'coderef_dream',
      { project_path: project, action: 'seed', text: '7×24 长跑：夜间空闲时生成的草稿', kind: 'pitfall' },
      { timeoutMs: 30_000 },
    )
    assert.equal(seeded.status, 'ok', `seed 失败：${seeded.error ?? ''}`)
    const seedId = seeded?.seed?.id
    assert.ok(typeof seedId === 'string' && seedId.length > 0)

    const uniqueText = '长跑草稿-夜间空闲-7d2c1a'
    // 故意给两条相同证据：内核应去重成一条（dict.fromkeys）。
    stub.payload = {
      items: [{ text: uniqueText, evidence: [`seed:${seedId}`, `seed:${seedId}`], confidence: 0.7 }],
      open_questions: ['这条建议要不要跟进？'],
      next_tools: [],
    }

    const producer = createDreamProducer({
      backend,
      projectRoot: () => project,
      log: quietLog,
      options: {
        drafts: true,
        evalReplay: false,
        draftIntervalMs: 6 * HOUR,
        maxPerSession: 1,
        maxPerDay: 2,
        statePath: null,
        recordRun: null,
        now: () => producerNow,
        deadlineMs: 120_000,
      },
    })
    const produced = await producer.maybeProduce('night-idle')
    assert.equal(produced, true, `夜间生产失败：${producer.summary()}`)
    assert.equal(producer.status().lastJob, 'review_draft')
    assert.equal(producer.status().lastStatus, 'ok', `内核返回：${producer.status().lastError}`)

    const draftsDir = join(project, '.coderef', 'dream', 'drafts')
    const draftFiles = () => (existsSync(draftsDir) ? readdirSync(draftsDir).filter(name => name.endsWith('.json')) : [])
    const firstFiles = draftFiles()

    await check('夜间空闲真的让内核调了 LLM 并落草稿（不是空壳）', () => {
      assert.ok(stub.hits >= 1, `stub 命中 ${stub.hits} 次`)
      assert.ok(stub.bodies.some(body => body.includes('review_draft')), '请求里应带 review_draft 提示')
      assert.equal(firstFiles.length, 1, `草稿目录应恰好 1 份，实际 ${firstFiles.length}`)
    })

    await check('同一夜不重复产出（预算 + 间隔挡住第二次）', async () => {
      // 同一时刻、1 小时后、6 小时后都不该再产出一份“同样的夜”。
      for (const delta of [0, HOUR, 6 * HOUR]) {
        producerNow = day1 + delta
        assert.equal(producer.due(), null, `+${delta / MIN} 分钟仍应被预算/间隔挡住`)
        assert.equal(await producer.maybeProduce('night-idle-retry'), false)
      }
      assert.equal(draftFiles().length, 1, '重试不得产生重复草稿')
    })

    // 次日消费：用模型侧同一个只读入口读回。
    console.log(`  ${clockOf(day2)} 次日消费 → coderef_dream(action=drafts)`)
    const listed = await backend.call(
      'coderef_dream',
      { project_path: project, action: 'drafts', limit: 10 },
      { timeoutMs: 30_000 },
    )
    assert.equal(listed.status, 'ok', `读草稿失败：${listed.error ?? ''}`)
    const summary = (listed.drafts || []).find(item => item.job === 'review_draft')
    assert.ok(summary, `没有读到 review_draft 草稿：${JSON.stringify(listed.drafts)}`)
    assert.equal(summary.requires_confirmation, true)
    assert.deepEqual(summary.next_tools, ['coderef_review', 'coderef_verify_findings'])

    const full = await backend.call(
      'coderef_dream',
      { project_path: project, action: 'drafts', draft_id: summary.draft_id },
      { timeoutMs: 30_000 },
    )
    assert.equal(full.status, 'ok', `读草稿全文失败：${full.error ?? ''}`)
    const items = full?.draft?.items || []
    const item = items[0]

    await check('次日读回的就是夜间 LLM 写的那句话（生产 → 消费同源）', () => {
      assert.equal(items.length, 1, `应读到 1 条，实际 ${items.length}`)
      assert.equal(item.text, uniqueText)
      assert.equal(item.status, 'hypothesis')
      assert.equal(item.claim_type, 'advice')
    })

    await check('证据引用指向真 seed，且重复证据被去重（1 条）', () => {
      assert.deepEqual(item.evidence, [`seed:${seedId}`], `实际 ${JSON.stringify(item.evidence)}`)
      assert.equal(item.checks.length, 1, '证据核验按去重后的 1 条计算')
      assert.equal(item.checks[0].ok, true)
      assert.equal(item.checks[0].ref, `seed:${seedId}`)
    })

    await check('草稿只落 drafts/，不冒充已确认结论', () => {
      assert.equal(item.status !== 'verified', true)
      assert.equal(summary.path.startsWith(join(project, '.coderef', 'dream', 'drafts')), true,
        `草稿落在了 ${summary.path}`)
      assert.equal(listed.drafts.filter(draft => draft.draft_id === summary.draft_id).length, 1,
        '列表里同一 draft_id 不应重复')
    })
  } finally {
    backend.close?.()
    stub.server.close()
    rmSync(project, { recursive: true, force: true })
  }
}

rmSync(ledgerRoot, { recursive: true, force: true })
rmSync(simProject, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
