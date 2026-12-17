/**
 * 常驻安全巡检：单维度 `coderef_scan` 的限频轮询 + 只报增量高危。
 *
 * 设计要点：
 *   - 默认 5 分钟一次；窗口内的 refresh 复用上一轮，不碰内核（force 除外）。
 *   - 同一 `file:line:rule` 只报第一次，Set 记住已经注入过的条目。
 *   - 已知误报（项目 `fp-store`，与报告/模型侧同一份判定；发布物种子作兜底）
 *     不计入「要紧」，也不进注入列表：同一条误报不能一边被报告判为误报、
 *     一边被巡检报成高危。登记读不出来时明说「本轮按未登记处理」，不静默当空。
 *   - 每一条注入都带驱动数据量（"本次检查 N 个文件 / M 条发现"）。
 *     0 条发现的真实结论也要写清楚样本量，不能只说"无问题"。
 *   - 走 gates.js 的空值闸门：`status` 不对、计数对不上、文件数为 0 都不放行。
 *   - 失败不抛给调用方；失败时 summary() 返回空串，宁可这一轮不注入。
 */
import { isKnownFalsePositiveRule, ruleIdOfTitle } from '../report/known-false-positives.js'
import { createFpMatcher } from '../report/fp-store.js'
import { assertResidentAllowed } from './allowlist.js'
import { createEmptyGate } from './gates.js'

/** 两次真实扫描之间的最小间隔。 */
const DEFAULT_MIN_INTERVAL_MS = 300_000
/** 单次内核调用的超时。 */
const DEFAULT_TIMEOUT_MS = 300_000
/** 后台任务等待上限。 */
const DEFAULT_TASK_DEADLINE_MS = 120_000
/** 后台任务轮询间隔。 */
const TASK_POLL_MS = 1_500
/** 高风险默认扫 Agent 安全维度。 */
const DEFAULT_TOOL = 'agent'
/** 一次最多列出多少条新增高危。 */
const DEFAULT_MAX_FINDINGS = 20
/** 空值闸门的降级措辞，与 gates.js 保持一致。 */
const DEGRADED_TEXT = '数据不足，不可评'

/**
 * @param {object} config
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any> }} config.backend
 * @param {string | (() => string)} config.projectRoot
 * @param {any} [config.log]
 * @param {object} [config.options]
 * @param {number} [config.options.minIntervalMs]
 * @param {number} [config.options.timeoutMs]
 * @param {number} [config.options.taskDeadlineMs]
 * @param {string} [config.options.tool]
 * @param {number} [config.options.maxFindings]
 * @returns {{ refresh: (trigger?: string, opts?: { force?: boolean }) => Promise<string>, summary: () => string, status: () => object, close: () => void }}
 */
export function createScanProbe({ backend, projectRoot, log, options = {} } = {}) {
  if (backend === null || typeof backend !== 'object' || typeof backend.call !== 'function') {
    throw new TypeError('createScanProbe 需要一个带 call() 的 backend')
  }

  const minIntervalMs = positive(options.minIntervalMs, DEFAULT_MIN_INTERVAL_MS)
  const timeoutMs = positive(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const taskDeadlineMs = positive(options.taskDeadlineMs, DEFAULT_TASK_DEADLINE_MS)
  const tool = typeof options.tool === 'string' && options.tool.length > 0 ? options.tool : DEFAULT_TOOL
  const maxFindings = positive(options.maxFindings, DEFAULT_MAX_FINDINGS)

  /** 空值闸门：扫描结论的样本量是文件数，且必须与 findings 数组对得上。 */
  const gate = createEmptyGate({
    explain(result) {
      if (!Array.isArray(result.findings)) {
        return { count: 0, reason: '返回体缺少 findings 数组', degradedText: DEGRADED_TEXT }
      }
      const summary = isObject(result.summary) ? result.summary : {}
      const files = toCount(summary.total_files)
      const reported = toCount(summary.findings)
      if (files === 0 || reported !== result.findings.length) {
        return {
          count: 0,
          reason: `扫描规模不可信：文件 ${files} / 报告发现 ${reported} / 实际 ${result.findings.length}`,
          degradedText: DEGRADED_TEXT,
        }
      }
      return { count: files }
    },
  })

  let closed = false
  let running = false
  let lastAt = 0
  let polls = 0
  let lastLine = ''
  let lastError = ''
  /** 本轮误报登记：读不出来时置 null，并把原因写进 fpStoreError。 */
  let fpMatcher = null
  let fpStoreError = ''
  /** @type {Set<string>} 已注入过的 file:line:rule */
  const seen = new Set()

  /** waitForTask 被 close() 取消时的返回值——不是内核结论。 */
  const CANCELLED = Symbol('scan-cancelled')
  /**
   * 在飞的轮询计时器：close() 时必须清掉，否则 ref 计时器会把宿主按住一轮。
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

  /** 唤醒所有等待，让在飞的一轮看到 closed 后立刻返回。 */
  function releaseSleeps() {
    for (const entry of sleeps) {
      clearTimeout(entry.timer)
      entry.resolve()
    }
    sleeps.clear()
  }

  function root() {
    const value = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof value === 'string' ? value : ''
  }

  /**
   * 扫描也可能后台化。等到 completed / error / unknown 才算终态，
   * running 绝不是结果。
   * @param {string} taskId
   */
  async function waitForTask(taskId) {
    const deadline = Date.now() + taskDeadlineMs
    while (Date.now() < deadline) {
      await sleep(TASK_POLL_MS)
      if (closed) return CANCELLED
      const status = await backend.call('coderef_task_status', { task_id: taskId }, { timeoutMs })
      if (closed) return CANCELLED
      if (status?.status === 'completed' || status?.status === 'error' || status?.status === 'unknown') {
        return status
      }
    }
    throw new Error(`扫描任务 ${taskId} 超过 ${taskDeadlineMs}ms 未结束`)
  }

  /**
   * 巡检一次。窗口内复用上一轮结果；force 强制执行。
   * 任何失败都吞掉，summary() 返回空串——不注入比注入错的强。
   *
   * @param {string} [trigger] 触发来源，仅用于日志
   * @param {{ force?: boolean }} [opts] force 绕过限频
   * @returns {Promise<string>} 本轮可注入的文本，空串表示不注入
   */
  async function refresh(trigger = 'manual', { force = false } = {}) {
    if (closed || running) return lastLine
    if (!force && lastAt !== 0 && Date.now() - lastAt < minIntervalMs) return lastLine

    lastAt = Date.now()
    polls += 1
    // Default-deny admission: an unlisted tool cannot become resident by
    // being called from here.
    assertResidentAllowed('coderef_scan', { gate: gate })
    running = true
    try {
      const raw = await backend.call(
        'coderef_scan',
        { project_path: root(), tool, background: false },
        { timeoutMs },
      )
      const settled = raw?.task_id === undefined ? raw : await waitForTask(raw.task_id)
      if (settled === CANCELLED) return lastLine
      const check = gate.inspect(settled)
      if (!check.usable) {
        lastLine = ''
        lastError = check.reason
        log?.warn?.(`coderef-dsh: 扫描巡检跳过注入（${trigger}）：${check.reason}`)
        return lastLine
      }

      const findings = settled.findings
      const files = toCount(settled.summary.total_files)
      const total = findings.length
      // 误报登记按项目读：读失败明说，并按「未登记」继续，不吞掉高危。
      try {
        fpMatcher = createFpMatcher({ root: root() })
        fpStoreError = ''
      } catch (error) {
        fpMatcher = null
        fpStoreError = String(error?.message ?? error)
        log?.warn?.(`coderef-dsh: 误报登记不可用（巡检按未登记处理）：${fpStoreError}`)
      }
      // 已知误报只计数、不要求人处理；「要紧」必须扣掉它们。
      const knownFalse = findings.filter(finding => isKnownFalsePositive(finding, fpMatcher))
      const high = findings.filter(finding => isHigh(finding) && !isKnownFalsePositive(finding, fpMatcher))
      const fresh = []
      for (const finding of high) {
        const key = findingKey(finding)
        if (seen.has(key)) continue
        seen.add(key)
        fresh.push(finding)
      }

      lastLine = render({
        files,
        total,
        high: high.length,
        ignored: knownFalse.length,
        fresh,
        maxFindings,
        fpStoreError,
        dimension: typeof settled.dimension === 'string' && settled.dimension.length > 0
          ? settled.dimension
          : tool,
      })
      lastError = ''
      log?.debug?.(`coderef-dsh: 扫描巡检已刷新（${trigger}）— ${lastLine.split('\n')[0]}`)
    } catch (error) {
      lastError = String(error?.message ?? error)
      // 宁可这一轮不说话，也不把失败或半截结果当成结论注入。
      lastLine = ''
      log?.warn?.(`coderef-dsh: 扫描巡检失败（${trigger}）：${lastError}`)
    } finally {
      running = false
    }
    return lastLine
  }

  return {
    refresh,
    /** 下一回合可注入的一整段文本，空串表示不注入。 */
    summary: () => lastLine,
    /** @returns {{ polls: number, lastAt: number, lastError: string, seen: number, pending: boolean, last: string }} */
    status: () => ({ polls, lastAt, lastError, seen: seen.size, pending: running, last: lastLine }),
    close() {
      closed = true
      // 在飞的一轮可能正卡在 1500 ms 轮询里：唤醒它，让它看到 closed 后返回。
      releaseSleeps()
    },
  }
}

/**
 * 注入文本。样本量始终在第一行，0 条发现也照写。
 * @param {{ files: number, total: number, high: number, ignored: number, fresh: any[], maxFindings: number, dimension: string, fpStoreError?: string }} facts
 */
function render({ files, total, high, ignored = 0, fresh, maxFindings, dimension, fpStoreError = '' }) {
  // 原来写「本次检查 118 个文件 / 3 条发现（agent 维度，高危 3 条）」——
  // 「agent 维度」和「3 条 / 3 条」这种重复计数，用户读完不知道要不要动手。
  // 改成：先说后果（会不会被人利用），再点名是哪几处。
  const dimPlain = DIMENSION_PLAIN[dimension] ?? ''
  const scope = dimPlain ? `（只看${dimPlain}）` : ''
  // 误报登记读不回来时，这条结论必须自己带着偏差说明，不能看起来像「没登记过误报」。
  const storeNote = fpStoreError.length > 0 ? '［误报登记不可读，本轮按未登记处理］' : ''
  const base = `[巡检] 看了 ${files} 个文件${scope}${storeNote}`
  if (total === 0) return `${base}：没发现问题`
  const actionable = Math.max(0, total - ignored)
  // 全是已知误报时要说清楚「查过了、没问题」，不能让人以为漏查了。
  if (actionable === 0) return `${base}：${total} 处发现都是已知误报，不用管`
  const fpNote = ignored > 0 ? `（已剔除 ${ignored} 处已知误报）` : ''
  const head = `${base}：${actionable} 处可能出问题${fpNote}`
  if (high === 0) return `${head}，没有要紧的`
  if (fresh.length === 0) return `${head}，其中 ${high} 处比较要紧，这轮没有新冒出来的`
  return [`${head}，其中 ${high} 处比较要紧（可能被人钻空子）`, ...freshLines(fresh, maxFindings)].join('\n')
}

/** 新发现的逐条说明：人话标题 + 在哪，不再带 [high] 这种等级前缀。 */
function freshLines(fresh, maxFindings) {
  const lines = []
  for (const finding of fresh.slice(0, maxFindings)) {
    lines.push(`- ${titleOf(finding)} · ${whereOf(finding)}`)
  }
  if (fresh.length > maxFindings) lines.push(`…另有 ${fresh.length - maxFindings} 处没列出来`)
  return lines
}

/** 维度名的白话说法。 */
const DIMENSION_PLAIN = Object.freeze({
  agent: '能被钻空子的地方',
  security: '安全问题',
  quality: '代码本身的毛病',
})

/** @param {any} finding */
function findingKey(finding) {
  const file = String(finding?.file ?? finding?.path ?? '?')
  const line = String(finding?.line ?? finding?.line_no ?? finding?.row ?? '?')
  const rule = ruleOf(finding)
  return `${file}:${line}:${rule}`
}

/** @param {any} finding */
function ruleOf(finding) {
  return String(finding?.rule ?? finding?.id ?? finding?.code ?? finding?.title ?? '?')
}

/**
 * 规则 ID：优先显式字段（`rule` / `code`），否则从标题的 `[RULE-ID]` 前缀取。
 * 只认全大写的规则号，避免把 `id` 里的 uuid 当成规则 ID。
 * @param {any} finding
 */
function ruleIdOf(finding) {
  const explicit = String(finding?.rule ?? finding?.code ?? '').trim().toUpperCase()
  if (/^[A-Z][A-Z0-9-]*$/.test(explicit)) return explicit
  return ruleIdOfTitle(titleOf(finding))
}

/** 该条是否已登记为误报——与报告/模型侧共用同一份判定（fp-store + 种子）。 */
function isKnownFalsePositive(finding, matcher = null) {
  if (isKnownFalsePositiveRule(ruleIdOf(finding))) return true
  if (matcher === null || typeof matcher.match !== 'function') return false
  try {
    return matcher.match(finding) !== null
  } catch {
    // matcher 内部读源码失败只会返回 null；真抛错时宁可不抑制。
    return false
  }
}

/** @param {any} finding */
function whereOf(finding) {
  const file = String(finding?.file ?? finding?.path ?? '?')
  const line = finding?.line ?? finding?.line_no ?? finding?.row
  return line === undefined || line === null || line === '' ? file : `${file}:${line}`
}

/** @param {any} finding */
function titleOf(finding) {
  return String(finding?.title ?? finding?.message ?? finding?.description ?? '未命名发现')
}

/** @param {any} finding */
function levelOf(finding) {
  return String(finding?.tier ?? finding?.severity ?? finding?.level ?? finding?.risk ?? '?')
}

/** @param {any} finding */
function isHigh(finding) {
  const level = levelOf(finding).toLowerCase()
  return level === 'high' || level === 'critical' || level === '高' || level === '严重'
}

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value */
function toCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

/** @param {unknown} value @param {number} fallback */
function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}
