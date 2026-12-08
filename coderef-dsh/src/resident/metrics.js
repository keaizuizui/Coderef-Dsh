/**
 * Self-proof: the resident measures whether its own protections are running.
 *
 * The plugin is configured to guard, inject and refresh. A configuration is a
 * claim, not a fact — the only fact is what the audit log contains. This
 * module asks the kernel for that aggregation and turns it into one line the
 * resident can inject, so the next turn reads:
 *
 *   [自证] 这段时间我替你检查了 84 次动手（调工具前都过一遍），其中 10 次没放行；给你带的项目记忆每轮都有实际内容。拦得算多算少，你说了算。
 *
 * The line it must never produce is the dangerous one. With no audit log on
 * disk the kernel answers `total_calls: 0`, `gate: {checked: 0, hits: 0}`,
 * `hit_rate: 0` — and a reader who treats "0 hits" as "nothing to worry
 * about" has learned the opposite of the truth: nothing was ever measured.
 * So the absence of records is its own outcome with its own wording:
 *
 *   [自证] 账本里一条记录都还没有，所以我说不出自己在不在把关——这是「还没开始记」，不是「一切正常」。要我跑一轮让它记上吗？
 *
 * "Not computable" and "zero" are different facts, and this module is the
 * place where that difference is kept.
 *
 * 口径：读者是「听不懂技术的人」。所以不写「闸门命中率 15%（检查 165 次 /
 * 命中 25 次）」这种数字堆砌，也不给「多少算正常」的门槛——比例合不合意由人定。
 * 每句都要回答「跟我有什么关系 / 我现在能做什么」。
 *
 * Everything here is contained: a dead kernel, a throwing kernel or a
 * malformed answer costs one measurement, never a turn.
 */

/**
 * The window the kernel aggregates over.
 */
const DEFAULT_DAYS = 7
/** A kernel call that outlives this is abandoned, not awaited forever. */
const DEFAULT_DEADLINE_MS = 30_000
/** Below this gap between two real polls, the numbers cannot have moved. */
const DEFAULT_MIN_INTERVAL_MS = 300_000

/**
 * What one measurement actually found.
 *
 * @typedef {object} MetricsFacts
 * @property {number} at epoch ms of the measurement
 * @property {boolean} hasData whether any audit record was found at all
 * @property {number} totalCalls records on disk
 * @property {number} checked gate checks performed
 * @property {number} hits gate checks that hit
 * @property {number} injected sessions that received a memory digest
 * @property {number} available of those, the ones with usable memory
 * @property {number} blocked violations blocked
 * @property {number | null} gateRate hits / checked, null when nothing was checked
 * @property {number | null} memoryRate available / injected, null when nothing was injected
 * @property {string} error
 */

/**
 * @typedef {object} MetricsProbeOptions
 * @property {number} [days] aggregation window handed to the kernel
 * @property {number} [timeoutMs] per-call kernel timeout
 * @property {number} [minIntervalMs] minimum gap between two real polls;
 *   `refresh()` inside that window reuses the last measurement
 */

/**
 * @param {object} config
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any>, available?: boolean, start?: () => Promise<boolean>, error?: string }} config.backend
 * @param {string | (() => string)} config.projectRoot
 * @param {any} [config.log]
 * @param {MetricsProbeOptions} [config.options]
 * @returns {{ refresh: (trigger?: string, options?: { force?: boolean }) => Promise<any>, summary: () => string, status: () => object, close: () => void }}
 */
export function createMetricsProbe({ backend, projectRoot, log, options = {} } = {}) {
  if (backend === null || typeof backend !== 'object' || typeof backend.call !== 'function') {
    throw new TypeError('createMetricsProbe 需要一个带 call() 的 backend')
  }

  const days = Number.isFinite(options.days) && options.days > 0 ? Math.trunc(Number(options.days)) : DEFAULT_DAYS
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Number(options.timeoutMs)
    : DEFAULT_DEADLINE_MS
  const minIntervalMs = Number.isFinite(options.minIntervalMs) && options.minIntervalMs >= 0
    ? Number(options.minIntervalMs)
    : DEFAULT_MIN_INTERVAL_MS

  let closed = false
  let lastAt = 0
  let polls = 0
  let lastError = ''
  /** @type {MetricsFacts | null} */
  let facts = null

  function root() {
    const value = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof value === 'string' ? value : ''
  }

  /**
   * Ask the kernel for the aggregation and read out the one fact that
   * matters: is there anything to measure at all?
   *
   * The kernel's `gate.hit_rate` is `hits / checked` when there was a check
   * and `0` when there was none — so the rate is recomputed here from the raw
   * counters and the zero-denominator case is kept as its own outcome rather
   * than a 0%.
   *
   * @returns {Promise<MetricsFacts>}
   */
  async function measure() {
    const at = Date.now()
    const raw = await backend.call(
      'coderef_dispatch_metrics',
      { project_path: root(), days },
      { timeoutMs },
    )

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('内核返回的不是结构化观测结果')
    }
    if (raw.status === 'error' || (typeof raw.error === 'string' && raw.error.length > 0)) {
      throw new Error(String(raw.error ?? '内核报错'))
    }

    const totalCalls = toCount(raw.total_calls)
    const gate = raw.gate !== null && typeof raw.gate === 'object' ? raw.gate : {}
    const memory = raw.memory !== null && typeof raw.memory === 'object' ? raw.memory : {}
    const blocked = raw.blocked !== null && typeof raw.blocked === 'object' ? raw.blocked : {}

    const checked = toCount(gate.checked)
    const hits = toCount(gate.hits)
    const injected = toCount(memory.injected)
    const available = toCount(memory.available)

    return {
      at,
      hasData: totalCalls > 0,
      totalCalls,
      checked,
      hits,
      injected,
      available,
      blocked: toCount(blocked.count),
      gateRate: checked > 0 ? hits / checked : null,
      memoryRate: injected > 0 ? available / injected : null,
      error: '',
    }
  }

  /**
   * Poll the kernel once. Never throws: a failed measurement is recorded as
   * an error, and the error — not the previous numbers — is what the next
   * injection reports. A stale rate presented as a current one is its own
   * kind of lie.
   *
   * Polls are rate-limited: inside `minIntervalMs` the last measurement is
   * reused, because the audit log cannot have moved meaningfully in between.
   * `force` asks for a real measurement regardless.
   *
   * @param {string} [trigger] where the request came from, for logs
   * @param {{ force?: boolean }} [opts] force bypasses the interval
   * @returns {Promise<MetricsFacts | null>}
   */
  async function refresh(trigger = 'manual', { force = false } = {}) {
    if (closed) return facts
    if (!force && facts !== null && Date.now() - lastAt < minIntervalMs) {
      return facts
    }
    lastAt = Date.now()
    polls += 1
    try {
      facts = await measure()
      lastError = ''
      log?.debug?.(`coderef-dsh: 自证指标已刷新（${trigger}）— ${summary()}`)
    } catch (error) {
      lastError = String(error?.message ?? error)
      log?.warn?.(`coderef-dsh: 自证指标采集失败：${lastError}`)
    }
    return facts
  }

  /**
   * One line for the next turn's injection.
   *
   * With records: the hit rates, computed from the counters.
   * Without records: an explicit "not computable", never a zero.
   * After a failed collection: the failure, never a rate.
   * Before the first poll: nothing at all — an unasked question has no answer.
   *
   * @returns {string}
   */
  function summary() {
    if (lastError !== '') {
      return `[自证] 这轮读不到我自己的账本（${lastError}），所以我暂时不确定自己在不在把关。这是「不确定」，不是「没问题」。`
    }
    if (facts === null) return ''

    if (!facts.hasData) {
      return '[自证] 账本里一条记录都还没有，所以我说不出自己在不在把关——这是「还没开始记」，不是「一切正常」。要我跑一轮让它记上吗？'
    }

    if (facts.gateRate === null) {
      return `[自证] 这段时间没有一次把关记录，所以算不出我拦下了多少——不是零，是没测到。给你带的项目记忆${memoryNote(facts)}。`
    }

    return `[自证] 这段时间我替你检查了 ${facts.checked} 次动手（调工具前都过一遍），其中 ${facts.hits} 次没放行；给你带的项目记忆${memoryNote(facts)}。拦得算多算少，你说了算。`
  }

  return {
    refresh,
    summary,

    /** @returns {{ polls: number, lastAt: number, lastError: string, facts: any }} */
    status() {
      return { polls, lastAt, lastError, facts }
    },

    close() {
      closed = true
    },
  }
}

/**
 * A count that is safe to print: never NaN, never negative.
 * @param {unknown} value
 * @returns {number}
 */
function toCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

/**
 * 记忆那一半的人话：不是百分比，是「带过去的记忆有没有内容」。
 *
 * 比例（available / injected）对读者没有意义——他要知道的是自己上一轮
 * 拿到的建议里有没有真东西。所以只说三种情况：没带过、每轮都有、几轮是空的。
 * @param {MetricsFacts} facts
 * @returns {string}
 */
function memoryNote(facts) {
  if (facts.memoryRate === null) return '这段时间一次都没带上'
  if (facts.memoryRate >= 1) return '每轮都有实际内容'
  return `有 ${facts.injected - facts.available} 轮没找到可用内容`
}
