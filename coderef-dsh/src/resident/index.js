/**
 * Resident consolidation: work that happens whether or not the model asks.
 *
 * This is the answer to the MCP shape's core defect. Under the old host, every
 * one of these ran only when the model decided to call it, which meant "the guard
 * protects you" was really "the guard protects you if the model remembers".
 *
 * Here the trigger is the end of a turn: the moment work stops, the plugin asks
 * the kernel what it would have said, and the answer is waiting at the start of
 * the next turn. The model never has to look for it.
 *
 * Two lines run side by side and never share a lock:
 *
 *   1. change_guard — the expensive, LLM-adjacent re-check of what this turn
 *      changed. Rate-limited to minutes.
 *   2. false_memory_check — the deterministic re-verification of old notes'
 *      evidence. It calls no model, so it costs money nowhere and can default
 *      on; it runs hourly, and only after the process has seen a write, because
 *      with no write there is nothing that could have gone stale.
 *
 * A slow line must never starve the other, so each keeps its own timer, its own
 * re-entrancy flag and its own rate limit.
 *
 * Everything is guarded: a slow kernel, a dead kernel, or a throwing kernel costs
 * one consolidation, never a turn.
 */

import { createEmptyGate } from './gates.js'
import { createOutbox } from './outbox.js'
import { triggerTable } from './triggers.js'

/** Below this gap between consolidations, the answer would not have changed. */
const DEFAULT_MIN_INTERVAL_MS = 180_000
/** Quiet period after a turn ends, so a burst of edits becomes one consolidation. */
const DEFAULT_DEBOUNCE_MS = 8_000
/** A kernel job that takes longer than this is abandoned, not awaited forever. */
const DEFAULT_JOB_DEADLINE_MS = 90_000
/** Notes decay slowly; re-verifying them more than hourly buys nothing. */
const DEFAULT_MEMORY_CHECK_INTERVAL_MS = 3_600_000
/** Deterministic re-verification is local I/O, but a huge repo can still be slow. */
const DEFAULT_MEMORY_CHECK_DEADLINE_MS = 120_000

/**
 * @param {object} options
 * @param {any} options.backend
 * @param {() => string} options.projectRoot
 * @param {any} [options.trace]
 * @param {any} [options.log]
 * @param {number} [options.minIntervalMs]
 * @param {number} [options.debounceMs]
 * @param {number} [options.jobDeadlineMs] deadline for change_guard task polling
 * @param {boolean} [options.memoryCheck] false disables the deterministic line
 * @param {number} [options.memoryCheckIntervalMs]
 * @param {number} [options.memoryCheckDeadlineMs]
 */
export function createResident({
  backend,
  projectRoot,
  trace,
  log,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  jobDeadlineMs = DEFAULT_JOB_DEADLINE_MS,
  memoryCheck = true,
  memoryCheckIntervalMs = DEFAULT_MEMORY_CHECK_INTERVAL_MS,
  memoryCheckDeadlineMs = DEFAULT_MEMORY_CHECK_DEADLINE_MS,
  outboxDedupeTurns = 5,
  outboxMaxPerTurn = 3,
}) {
  let closed = false
  /** Set once this process has seen a write; never cleared, unlike `dirty`. */
  let sawChange = false
  let dirty = false

  /** Sentinel returned by a cancelled awaitTask — not a kernel answer. */
  const CANCELLED = Symbol('resident-cancelled')

  /**
   * In-flight waits that `close()` must release. A plain `setTimeout` is ref'd,
   * so leaving one behind keeps the host alive for up to its full delay even
   * after the line was closed. Tracking them lets close() wake the loop now.
   * @type {Set<{ timer: any, resolve: () => void }>}
   */
  const sleeps = new Set()

  /** @param {number} ms @returns {Promise<void>} */
  function sleep(ms) {
    return new Promise(resolve => {
      const entry = { timer: null, resolve }
      entry.timer = setTimeout(() => {
        sleeps.delete(entry)
        resolve()
      }, ms)
      sleeps.add(entry)
    })
  }

  /** Release every pending wait; the surrounding loop then sees `closed`. */
  function releaseSleeps() {
    for (const entry of sleeps) {
      clearTimeout(entry.timer)
      entry.resolve()
    }
    sleeps.clear()
  }

  // ---- line 1: change_guard -------------------------------------------------
  let timer = null
  let running = false
  let lastRunAt = 0
  /** @type {{ at: number, findings: number, high: number, verdict: string } | null} */
  let lastResult = null
  /** 上一次深检落在哪个工作区根：多工作区下避免把 A 的结论注入到 B 的会话。 */
  let lastRoot = ''
  let lastError = ''

  // ---- line 2: false_memory_check -------------------------------------------
  // Deliberately independent of `running`/`timer`: a guard that hangs for its
  // full deadline must not delay the memory line, and vice versa.
  let checkTimer = null
  let checking = false
  let lastCheckAt = 0
  /** @type {{ at: number, verdict: string } | null} */
  let lastCheckResult = null
  let lastCheckError = ''

  // 空值闸门接线：false_memory_check 的驱动量是内核自报的 checked。
  // checked 缺失或为 0 时，"无失效"是没数据，不是结论，降级为不可评。
  // 这是对既有 memoryCheck 行的闸门加固，不新增第二条巡检（避免重复跑）。
  const memoryGate = createEmptyGate()

  // 发件箱：同一句结论在 N 轮内只投递一次。只有调用方给出 turn 时才启用——
  // 不给 turn 的调用（既有单测、状态查询）行为完全不变。
  const outbox = createOutbox({ dedupeTurns: outboxDedupeTurns, maxPerTurn: outboxMaxPerTurn })

  /**
   * Mark the project as changed by this turn. `sawChange` is what the memory
   * line keys on; it is a latch because a write earlier in the session can
   * invalidate a note long after the guard cleared its own dirty flag.
   */
  function markDirty() {
    dirty = true
    sawChange = true
  }

  /**
   * Wait for a kernel background job, bounded. The kernel starts most heavy work
   * as a task and expects polling; unhandled, that turns into a leak.
   * @param {string} taskId
   * @param {number} [deadlineMs]
   * @returns {Promise<any>}
   */
  async function awaitTask(taskId, deadlineMs = jobDeadlineMs) {
    const deadline = Date.now() + deadlineMs
    while (Date.now() < deadline) {
      await sleep(1500)
      // close() 之后不再发下一轮请求：cancel 就是本轮的唯一结论。
      if (closed) return CANCELLED
      const status = await backend.call('coderef_task_status', { task_id: taskId }, { timeoutMs: 20_000 })
      if (closed) return CANCELLED
      if (status?.status === 'completed' || status?.status === 'error') return status
      if (status?.status === 'unknown') return status
    }
    throw new Error(`kernel job ${taskId} exceeded ${deadlineMs}ms`)
  }

  /**
   * Ask the kernel the questions the model used to have to ask.
   * @param {string} trigger
   */
  async function consolidate(trigger) {
    if (closed || running) return
    if (!dirty) return
    if (Date.now() - lastRunAt < minIntervalMs) return
    running = true
    lastRunAt = Date.now()
    dirty = false
    try {
      if (!backend.available && !(await backend.start())) {
        lastError = `kernel unavailable: ${backend.error || 'not started'}`
        return
      }
      // 记下这次深检实际用的工作区根：结论只对该根有效（切会话不串项目）。
      const rootForRun = projectRoot()
      const started = await backend.call(
        'coderef_change_guard',
        { project_path: rootForRun },
        { timeoutMs: 30_000 },
      )
      const settled = started?.task_id === undefined ? started : await awaitTask(started.task_id)
      if (settled === CANCELLED) return
      lastResult = summarize(settled)
      lastRoot = rootForRun
      lastError = ''
      log?.debug?.(`coderef-dsh: consolidated (${trigger}) — ${lastResult.verdict}`)
      // The turn record was already read by the pre-step hook; a consolidation is
      // a second reader of the same facts, so it must not consume them.
      trace?.recordConsolidation?.(lastResult)
    } catch (error) {
      lastError = String(error?.message ?? error)
      log?.warn?.(`coderef-dsh: consolidation failed: ${lastError}`)
    } finally {
      running = false
    }
  }

  /**
   * Re-verify the evidence behind old notes. Deterministic on the kernel side:
   * no model, no tokens, so a failure here is never fatal and never blocks a turn.
   *
   * @param {string} trigger
   * @param {{ force?: boolean }} [options] force bypasses the interval and the
   *   "this process has seen a write" precondition, for an explicit request.
   */
  async function checkMemory(trigger, { force = false } = {}) {
    if (closed || !memoryCheck || checking) return
    if (!force && !sawChange) return
    if (!force && Date.now() - lastCheckAt < memoryCheckIntervalMs) return
    checking = true
    lastCheckAt = Date.now()
    try {
      if (!backend.available && !(await backend.start())) {
        // The guard line already reports a missing kernel. Repeating it in the
        // injected summary every turn would be pure noise, so record it for
        // status() and stop.
        lastCheckError = `kernel unavailable: ${backend.error || 'not started'}`
        return
      }
      const payload = await backend.call(
        'coderef_dream',
        { action: 'run', project_path: projectRoot(), job: 'false_memory_check', background: false },
        { timeoutMs: memoryCheckDeadlineMs },
      )
      const settled = payload?.task_id === undefined
        ? payload
        : await awaitTask(payload.task_id, memoryCheckDeadlineMs)
      if (settled === CANCELLED) return
      // running 是过程，不是结果；终态仍是 running 时这一轮不注入任何结论。
      const settledBody = settled?.content ?? settled
      if (settled?.status === 'running'
          || (settledBody !== null && typeof settledBody === 'object' && settledBody.status === 'running')) {
        lastCheckResult = null
        lastCheckError = '记忆核验任务未结束（running），未产出结果'
        return
      }
      lastCheckResult = summarizeCheck(settled)
      lastCheckError = lastCheckResult.error ?? ''
      log?.debug?.(`coderef-dsh: memory check (${trigger}) — ${lastCheckResult.verdict}`)
    } catch (error) {
      lastCheckError = String(error?.message ?? error)
      lastCheckResult = { at: Date.now(), verdict: `记忆复核失败：${lastCheckError}` }
      log?.warn?.(`coderef-dsh: memory check failed: ${lastCheckError}`)
    } finally {
      checking = false
    }
  }

  /**
   * 内核明确"跑过"的 change_guard 基线来源。`core/change_guard.py` 只在这三种
   * source 下真正做过对比；`no-baseline` 是它自己的"未执行"契约值。
   */
  const CHANGE_SOURCES = new Set(['diff', 'baseline_dir', 'git-auto'])

  /**
   * @param {any} settled
   * @returns {{ at: number, findings: number, high: number, verdict: string, executed: boolean, degraded: boolean }}
   */
  function summarize(settled) {
    const payload = settled?.content ?? settled
    const body = typeof payload === 'string' ? safeParse(payload) : payload
    const at = Date.now()
    const source = typeof body?.source === 'string' ? body.source : ''
    const status = String(body?.status ?? '').toLowerCase()
    const detail = oneLine(body?.summary)
    const rawFindings = body?.findings
    const findings = Array.isArray(rawFindings)
      ? rawFindings.length
      : toCount(rawFindings ?? body?.summary?.total)
    const high = toCount(body?.summary?.high ?? body?.high)

    if (status === 'error' || source === 'error') {
      return {
        at,
        findings,
        high,
        executed: false,
        degraded: true,
        verdict: `深检失败：${oneLine(body?.error) || detail || '未知'}`,
      }
    }

    // 内核报告"未执行"时，findings=[] 只说明没跑，不说明没问题。
    // `source=no-baseline` 是 change_guard 的正式契约（见 core/change_guard.py
    // `_build_summary`），必须原样转述，绝不能落进"通过"分支。
    if (source === 'no-baseline' || (findings === 0 && /未执行/.test(detail))) {
      // 内核 summary 自带"退化检测未执行："前缀时去掉，避免与本文前缀重复。
      const reason = detail.replace(/^退化检测未执行[:：]\s*/, '')
      return {
        at,
        findings,
        high,
        executed: false,
        degraded: true,
        verdict: `深检未执行：${reason || '内核未建立基线（source=no-baseline）'}`,
      }
    }

    if (findings > 0) {
      return {
        at,
        findings,
        high,
        executed: true,
        degraded: false,
        verdict: `深检发现 ${findings} 条退化（high ${high}）`,
      }
    }

    // findings=0 时再问一次"这次结论由什么驱动"：只认内核明确报告的执行来源。
    // 不再接受 status:'ok'/'completed' 作为逃生口——包装层的成功状态只说明
    // "调用返回了"，不说明"退化检测跑过"。没有 source 就是未确认。
    const executed = CHANGE_SOURCES.has(source)
    if (body?.degraded === true) {
      return {
        at,
        findings,
        high,
        executed: false,
        degraded: true,
        verdict: '深检未确认：内核标记 degraded=true 却未列出发现，本轮不下结论',
      }
    }
    if (!executed) {
      return {
        at,
        findings,
        high,
        executed: false,
        degraded: true,
        verdict: `深检未确认：内核未报告执行基线（source=${source || '缺失'}），本轮不下结论`,
      }
    }
    return {
      at,
      findings,
      high,
      executed: true,
      degraded: false,
      verdict: '深检通过：未发现变更退化',
    }
  }

  /**
   * 把内核多行文本压成一行：注入行不能被换行拆开，也不能被原文伪造段落。
   *
   * @param {unknown} value
   * @returns {string}
   */
  function oneLine(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  }

  /**
   * Turn the dream job's answer into one line. The kernel reports
   * `{status, checked, rejected, downgraded}`; the counters are also accepted
   * under a nested `notes` object (`{decayed, rejected, dropped, total}`) so the
   * line survives a schema change on either side.
   *
   * @param {any} settled
   * @returns {{ at: number, decayed: number, rejected: number, dropped: number, total: number, verdict: string, error?: string }}
   */
  function summarizeCheck(settled) {
    const payload = settled?.content ?? settled
    const body = (typeof payload === 'string' ? safeParse(payload) : payload) ?? {}
    const at = Date.now()
    const status = String(body.status ?? '').toLowerCase()

    if (status === 'error' || status === 'failed') {
      const reason = String(body.error ?? body.reason ?? '未知')
      return { at, decayed: 0, rejected: 0, dropped: 0, total: 0, verdict: `记忆复核失败：${reason}`, error: reason }
    }
    if (status === 'skip' || status === 'skipped') {
      const reason = String(body.reason ?? '未知')
      return { at, decayed: 0, rejected: 0, dropped: 0, total: 0, verdict: `记忆复核：跳过（${reason}）` }
    }

    // 空值闸门：内核把 status 放外层 envelope、把 checked 放 content 内层，
    // 把外层状态补回去再判，避免"包成功但内层驱动量为 0"被读成"记忆无问题"。
    const gateInput = typeof body.status === 'string' ? body : { ...body, status: settled?.status }
    const gate = memoryGate.inspect(gateInput)
    if (!gate.usable) {
      return {
        at,
        decayed: 0,
        rejected: 0,
        dropped: 0,
        total: 0,
        verdict: `记忆复核：${gate.degradedText || gate.reason}`,
        degraded: true,
      }
    }

    const notes = body.notes !== null && typeof body.notes === 'object' ? body.notes : body
    const decayed = toCount(notes.decayed ?? body.downgraded)
    const rejected = toCount(notes.rejected)
    const dropped = toCount(notes.dropped)
    const total = toCount(notes.total) || toCount(body.checked) || decayed + rejected + dropped

    if (decayed === 0 && rejected === 0 && dropped === 0) {
      return { at, decayed, rejected, dropped, total, verdict: '记忆复核：无失效' }
    }
    const parts = []
    if (decayed > 0) parts.push(`降级 ${decayed}`)
    if (rejected > 0) parts.push(`拒绝 ${rejected}`)
    if (dropped > 0) parts.push(`丢弃 ${dropped}`)
    return { at, decayed, rejected, dropped, total, verdict: `记忆复核：${parts.join(' / ')}（共 ${total} 条）` }
  }

  /**
   * @param {unknown} value
   * @returns {number}
   */
  function toCount(value) {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
  }

  /**
   * @param {string} text
   * @returns {any}
   */
  function safeParse(text) {
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }

  return {
    markDirty,
    consolidate,
    checkMemory: (trigger = 'explicit') => checkMemory(trigger, { force: true }),

    /**
     * Queue a consolidation after the current turn settles. Debounced so a burst
     * of edits produces one run, and rate-limited so a long session does not call
     * the kernel every turn. The memory line is queued here too, on its own timer
     * and its own interval.
     * @param {string} [trigger]
     */
    schedule(trigger = 'turn/end') {
      if (closed) return

      if (Date.now() - lastRunAt >= minIntervalMs) {
        if (timer !== null) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          void consolidate(trigger)
        }, debounceMs)
        timer.unref?.()
      }

      if (memoryCheck && sawChange && Date.now() - lastCheckAt >= memoryCheckIntervalMs) {
        if (checkTimer !== null) clearTimeout(checkTimer)
        checkTimer = setTimeout(() => {
          checkTimer = null
          void checkMemory(trigger)
        }, debounceMs)
        checkTimer.unref?.()
      }
    },

    /**
     * Lines for the next turn's injection, one per line that has something to
     * say. Empty lines are omitted rather than injected as blanks.
     * @returns {string}
     */
    summary(turn) {
      /** @type {Array<{ key: string, text: string }>} */
      const items = []
      // 只注入属于当前工作区的结论：A 工作区的常驻结果不能出现在 B 会话里。
      const currentRoot = projectRoot()
      if (lastResult !== null && (lastRoot === '' || lastRoot === currentRoot)) {
        const age = Math.round((Date.now() - lastResult.at) / 1000)
        items.push({
          key: `resident:${lastResult.verdict}`,
          text: `[常驻] ${lastResult.verdict}（${age}s 前，回合结束后自动执行）`,
        })
      }
      if (lastCheckResult !== null) {
        items.push({ key: `resident:${lastCheckResult.verdict}`, text: `[常驻] ${lastCheckResult.verdict}` })
      }
      // 没有 turn 就没有「第几轮」的概念，按老行为原样返回（不猜、不节流）。
      if (turn === undefined || turn === null) return items.map(item => item.text).join('\n')
      outbox.beginTurn(turn)
      const kept = []
      for (const item of items) {
        if (outbox.offer(item).delivered) kept.push(item.text)
      }
      return kept.join('\n')
    },

    /** @returns {{ runs: number, last: any, lastError: string, pending: boolean, running: boolean, checking: boolean, lastCheck: any, checkError: string, checkPending: boolean }} */
    status() {
      return {
        runs: lastRunAt === 0 ? 0 : 1,
        last: lastResult,
        /** 上一次深检对应的工作区根（空串表示旧行为/未记录）；调用方据此判断结论属不属于当前会话。 */
        lastRoot,
        lastError,
        pending: timer !== null,
        // running 是「一条 change_guard 正在跑」。外部的忙碌门（梦/生产器）
        // 靠它避开同时读全项目，不需要另建一套状态。
        running,
        checking,
        lastCheck: lastCheckResult,
        checkError: lastCheckError,
        checkPending: checkTimer !== null,
        // 常驻触发面体检表（谁在叫醒插件、哪一格在插件形态下做不到）。
        triggers: triggerTable(),
      }
    },

    close() {
      closed = true
      if (timer !== null) clearTimeout(timer)
      if (checkTimer !== null) clearTimeout(checkTimer)
      timer = null
      checkTimer = null
      // 在飞的一轮可能正卡在 1500 ms 轮询里；唤醒它，让它看到 closed 后返回。
      releaseSleeps()
    },
  }
}
