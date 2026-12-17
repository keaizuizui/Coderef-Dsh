/**
 * Graph keeper: the knowledge graph stays warm whether or not the model asks.
 *
 * The kernel already knows how to refresh the graph by itself — the interface
 * we use is `coderef_memory(action=sync, mode=incr)`, a *file-level incremental*
 * update keyed on an mtime+size snapshot. It re-parses only the changed files
 * and the modules that import them; the first ever sync (or a missing graph DB)
 * honestly degrades to a full rebuild, and the kernel reports which one it did
 * via `kg.built_mode`. We never invent a cheaper path than the kernel offers.
 *
 * This module is only the trigger: watch the tree, coalesce a burst of edits,
 * rate-limit so a long session does not hammer the kernel, and keep one honest
 * summary line for the next turn. Every failure stays inside `lastError`; the
 * graph being stale is never allowed to break a turn.
 */
import { readFileSync, watch } from 'node:fs'

/** Source files worth re-parsing. Anything else is not a graph input. */
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py'])

/** Directories whose contents never affect the graph. */
const DEFAULT_IGNORE = [
  'node_modules',
  '.git',
  'dist',
  'build',
  'lib',
  'coverage',
  '.coderef',
]

/** Quiet period so a burst of writes becomes one refresh. */
const DEFAULT_DEBOUNCE_MS = 5_000
/** Below this gap between two refreshes, the graph cannot have moved meaningfully. */
const DEFAULT_MIN_INTERVAL_MS = 120_000
/** A kernel refresh that outlives this is abandoned, not awaited forever. */
const DEFAULT_DEADLINE_MS = 300_000

/**
 * @typedef {object} GraphKeeperOptions
 * @property {boolean} [watch] attach a filesystem watcher on start
 * @property {number} [debounceMs]
 * @property {number} [minIntervalMs]
 * @property {number} [deadlineMs]
 * @property {string[]} [ignore] path segments to ignore
 */

/**
 * @param {object} config
 * @param {any} config.backend kernel bridge (see backend/client.js)
 * @param {string | (() => string)} config.projectRoot
 * @param {any} [config.log]
 * @param {GraphKeeperOptions} [config.options]
 */
export function createGraphKeeper({ backend, projectRoot, log, options = {} }) {
  const watchEnabled = options.watch !== false
  const debounceMs = Number(options.debounceMs ?? DEFAULT_DEBOUNCE_MS)
  const minIntervalMs = Number(options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS)
  const deadlineMs = Number(options.deadlineMs ?? DEFAULT_DEADLINE_MS)
  const ignored = new Set(
    (Array.isArray(options.ignore) ? options.ignore : DEFAULT_IGNORE).map(s => String(s)),
  )

  /** @type {import('node:fs').FSWatcher | null} */
  let watcher = null
  let timer = null
  /** 限频被跳过时排的补刷计时器：冷却结束必须补一次，否则窗口内的改动永久丢失。 */
  let retryTimer = null
  let closed = false
  let running = false
  let dirty = false
  let lastRunAt = 0
  let attempts = 0
  let refreshes = 0
  let lastError = ''
  /** Why the watcher is not running, if it is not. */
  let degraded = ''
  let queuedTrigger = 'watch'

  /** @type {{ at: number, text: string, mode: string, nodes: number, edges: number, changed: number, status: string } | null} */
  let lastResult = null

  /** @type {Promise<RefreshOutcome> | null} */
  let pending = null
  /** @type {((result: RefreshOutcome) => void) | null} */
  let pendingResolve = null

  /**
   * @typedef {object} RefreshOutcome
   * @property {boolean} ok 真的刷新成功才为 true
   * @property {'refreshed'|'rate_limited'|'not_dirty'|'skipped'|'failed'} status
   *   可区分「被限频跳过」与「失败/未脏」：rate_limited 不是失败，只是还没到点
   * @property {string} reason
   * @property {number} [retryInMs] rate_limited 时：多久后补刷
   */

  /**
   * @param {'refreshed'|'rate_limited'|'not_dirty'|'skipped'|'failed'} status
   * @param {string} reason
   * @param {boolean} [ok]
   * @param {number} [retryInMs]
   * @returns {RefreshOutcome}
   */
  function outcome(status, reason, ok = false, retryInMs = undefined) {
    return {
      ok,
      status,
      reason,
      ...(Number.isFinite(retryInMs) ? { retryInMs } : {}),
    }
  }

  /** Resolve projectRoot lazily so a live root can change between calls. */
  function rootDir() {
    return typeof projectRoot === 'function' ? projectRoot() : projectRoot
  }

  /**
   * Would this path feed the graph? Only source files outside ignored dirs do.
   * @param {string} file
   */
  function qualifies(file) {
    const norm = String(file).replace(/\\/g, '/')
    const base = norm.slice(norm.lastIndexOf('/') + 1)
    const dot = base.lastIndexOf('.')
    if (dot < 0) return false
    if (!SOURCE_EXTENSIONS.has(base.slice(dot).toLowerCase())) return false
    for (const segment of norm.split('/')) {
      if (ignored.has(segment)) return false
    }
    return true
  }

  /**
   * 内核把大结果落盘后只回 `{note, file_path, chars}` 信封（core/mcp_server.py
   * `_ok`，超过 10KB 即落盘）。信封里没有 kg/status，直接按它读会把一次成功的
   * 刷新报成「节点 0 / 边 0」。这里把载荷读回来再取真实计数；读不回来返回
   * undefined，由调用方如实说明，绝不伪造 0/0。
   * @param {any} payload
   * @returns {any | undefined}
   */
  function unwrapSpill(payload) {
    if (payload === null || typeof payload !== 'object') return undefined
    const path = payload.file_path
    if (typeof path !== 'string' || path.length === 0) return undefined
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      return undefined
    }
    return undefined
  }

  /**
   * Turn a kernel sync envelope into one honest line. Full vs incremental is
   * read from the kernel, never assumed: a cold start *is* a full rebuild and
   * the summary says so.
   * @param {any} res
   */
  function summarize(res) {
    const at = Date.now()
    if (res === null || typeof res !== 'object') {
      return { at, text: '已触发刷新（内核未返回结构化结果）', mode: 'unknown', nodes: 0, edges: 0, changed: 0, status: 'unknown' }
    }
    const spilled = typeof res.file_path === 'string' && res.file_path.length > 0
    const payload = spilled ? unwrapSpill(res) : res
    if (payload === undefined) {
      return {
        at,
        text: `刷新结果已落盘但读不回（${res.file_path}），节点 / 边计数未知`,
        mode: 'unknown',
        nodes: 0,
        edges: 0,
        changed: 0,
        status: 'unknown',
      }
    }
    const kg = payload.kg && typeof payload.kg === 'object' ? payload.kg : {}
    const nodes = Number(kg.nodes ?? 0)
    const edges = Number(kg.edges ?? 0)
    const changed = Array.isArray(payload.changed_files) ? payload.changed_files.length : Number(payload.synced_files ?? 0)
    const status = String(payload.status ?? 'unknown')
    const incremental = payload.kg_incremental === true || kg.built_mode === 'incremental'
    const mode = incremental ? 'incremental' : 'full'

    let text
    if (status === 'error') {
      text = `刷新失败：${payload.message ?? '未知错误'}`
    } else if (status === 'partial_failed') {
      const first = Array.isArray(payload.errors) && payload.errors.length > 0 ? payload.errors[0] : '未知错误'
      text = `部分失败：${first}`
    } else if (incremental && changed === 0) {
      text = `已是最新，无变更（节点 ${nodes} / 边 ${edges}）`
    } else if (incremental) {
      text = `增量刷新 ${changed} 个文件（节点 ${nodes} / 边 ${edges}）`
    } else {
      text = `全量重建（节点 ${nodes} / 边 ${edges}，共 ${Number(payload.total_files ?? 0)} 文件）`
    }
    return { at, text, mode, nodes, edges, changed, status }
  }

  /** Resolve the coalesced promise exactly once. */
  function settle(result) {
    const resolve = pendingResolve
    pending = null
    pendingResolve = null
    if (resolve !== null) {
      try {
        resolve(result)
      } catch {
        // A caller that threw is not our problem.
      }
    }
  }

  /** One refresh attempt, bounded and fully contained. */
  async function runOnce(trigger) {
    if (closed || running) {
      // 正在跑时又有改动：不能只 settle 掉，否则这次改动要等下一次事件才被看见。
      if (!closed && dirty) armRetry(debounceMs)
      settle(outcome('skipped', closed ? '已关闭，不再刷新' : '已有一次刷新在跑'))
      return
    }
    if (!dirty) {
      settle(outcome('not_dirty', '没有变更，未刷新'))
      return
    }
    // Rate-limited: keep `dirty` so a later change/refresh still lands — and above
    // all schedule the补刷. 之前这里只 settle(false) 就返回，冷却窗口内的改动
    // 再也等不到一次 armTimer，等于被永久吞掉。
    const waitMs = lastRunAt === 0 ? 0 : minIntervalMs - (Date.now() - lastRunAt)
    if (waitMs > 0) {
      armRetry(waitMs)
      settle(outcome('rate_limited', `距上次刷新不足 ${minIntervalMs}ms：冷却 ${waitMs}ms 后补刷`, false, waitMs))
      return
    }

    running = true
    lastRunAt = Date.now()
    attempts += 1
    dirty = false
    /** @type {RefreshOutcome} */
    let result = outcome('failed', '刷新未完成')
    try {
      if (!backend.available && !(await backend.start?.())) {
        lastError = `kernel unavailable: ${backend.error || 'not started'}`
        dirty = true
        result = outcome('failed', lastError)
        log?.warn?.(`coderef-dsh: 图谱刷新跳过：${lastError}`)
      } else {
        const res = await backend.call(
          'coderef_memory',
          { project_path: rootDir(), action: 'sync', mode: 'incr', background: false },
          { timeoutMs: deadlineMs },
        )
        lastResult = summarize(res)
        if (lastResult.status === 'error' || lastResult.status === 'partial_failed') {
          lastError = lastResult.text
          dirty = true
          result = outcome('failed', lastResult.text)
          log?.warn?.(`coderef-dsh: 图谱刷新未完成：${lastResult.text}`)
        } else {
          lastError = ''
          refreshes += 1
          result = outcome('refreshed', lastResult.text, true)
          log?.debug?.(`coderef-dsh: 图谱已刷新（${trigger}）— ${lastResult.text}`)
        }
      }
    } catch (error) {
      lastError = String(error?.message ?? error)
      dirty = true
      result = outcome('failed', lastError)
      log?.warn?.(`coderef-dsh: 图谱刷新失败：${lastError}`)
    } finally {
      running = false
      settle(result)
    }
  }

  /** Arm the debounce timer; a burst collapses into the single firing. */
  function armTimer() {
    timer = setTimeout(() => {
      timer = null
      void runOnce(queuedTrigger)
    }, debounceMs)
  }

  /** 冷却结束补刷一次；已排期就不重复排。 */
  function armRetry(waitMs) {
    if (closed || retryTimer !== null) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      void runOnce('retry')
    }, Math.max(1, waitMs))
    retryTimer.unref?.()
  }

  /**
   * Queue a debounced, rate-limited refresh. Concurrent callers share the same
   * promise so a burst of edits produces exactly one kernel call.
   * @param {string} trigger
   * @param {boolean} force treat this as an explicit request even if not dirty
   * @returns {Promise<RefreshOutcome>}
   */
  function schedule(trigger, force) {
    if (closed) return Promise.resolve(outcome('skipped', '已关闭，不再刷新'))
    if (force) dirty = true
    if (pending !== null) return pending
    queuedTrigger = trigger
    pending = new Promise(resolve => {
      pendingResolve = resolve
    })
    // 已在冷却补刷中：别再排一个 debounce，等那次补刷带着全部改动一起跑。
    if (retryTimer === null) armTimer()
    return pending
  }

  /** Begin watching the tree. Safe to call twice; never throws. */
  function start() {
    if (closed || watcher !== null) return
    if (!watchEnabled) {
      degraded = '监听已禁用（watch:false），仅在手动 refresh 时刷新'
      log?.info?.('coderef-dsh: 图谱监听已禁用，改为按需刷新')
      return
    }
    const root = rootDir()
    try {
      // Recursive: a subdirectory edit must reach the graph too. `qualifies`
      // still drops node_modules/dist/lib and non-source files, so the watcher
      // stays dumb and the filtering rules live in one place.
      watcher = watch(root, { persistent: false, recursive: true }, (eventType, filename) => {
        if (closed || !filename) return
        // `rename` fires for create/delete, `change` for modify; both matter.
        if (eventType !== 'change' && eventType !== 'rename') return
        // Filtering lives in markDirty, so the watcher stays dumb.
        markDirty(String(filename))
      })
      watcher.on?.('error', error => {
        degraded = `监听已停止：${String(error?.message ?? error)}`
        log?.warn?.(`coderef-dsh: 图谱监听出错，后续改为按需刷新：${degraded}`)
        try {
          watcher?.close()
        } catch {
          // already gone
        }
        watcher = null
      })
      degraded = ''
      log?.info?.(`coderef-dsh: 正在监听 ${root}（递归，含子目录）`)
    } catch (error) {
      watcher = null
      degraded = `监听不可用：${String(error?.message ?? error)}`
      log?.warn?.(`coderef-dsh: 无法监听 ${root}，降级为按需刷新：${degraded}`)
    }
  }

  /**
   * Record a changed path. Non-source files and ignored directories are
   * discarded here, so callers (watcher, mutation hook) can be indiscriminate.
   * @param {string} [file]
   */
  function markDirty(file) {
    if (closed) return
    if (file !== undefined && file !== null && String(file).length > 0) {
      if (!qualifies(String(file))) return
    }
    dirty = true
    void schedule('watch', false)
  }

  /**
   * Ask for a refresh now (still debounced and rate-limited). An explicit
   * request counts as dirty even if no watcher event was seen.
   * @param {string} [trigger]
   * @returns {Promise<RefreshOutcome>}
   */
  function refresh(trigger = 'manual') {
    return schedule(trigger, true)
  }

  /** One line for the next turn's injection, or '' when nothing ran yet. */
  function summary() {
    if (lastResult === null) return ''
    const age = Math.round((Date.now() - lastResult.at) / 1000)
    return `[图谱] ${lastResult.text}（${age}s 前，文件变更后自动刷新）`
  }

  /** @returns {{ refreshes: number, attempts: number, last: any, lastError: string, dirty: boolean, pending: boolean, watching: boolean, degraded: string }} */
  function status() {
    return {
      refreshes,
      attempts,
      last: lastResult,
      lastError,
      dirty,
      pending: timer !== null || retryTimer !== null || running,
      watching: watcher !== null,
      degraded,
    }
  }

  /** Stop watching and cancel anything queued. Safe to call more than once. */
  function close() {
    closed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    try {
      watcher?.close()
    } catch {
      // already gone
    }
    watcher = null
    settle(outcome('skipped', '已关闭，不再刷新'))
  }

  return { start, markDirty, refresh, summary, status, close }
}
