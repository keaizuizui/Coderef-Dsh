/**
 * 创新传播。
 *
 * 侧栏四态的数据源是内核 inn 检测器（`coderef_scan(tool="inn")`）：
 * 它返回「模块 A 有、模块 B 该有但没有」的传播缺口清单（findings）。
 * 探针 `createInnovationProbe` 只在后台非阻塞、限频地调用这个真实检测器，
 * 没跑过 / 跑失败都如实标 unknown，绝不用审计 findings 的建议数量冒充。
 *
 * 文件后半段的 `mineInnovation()` 是旧实现（把审计 findings 的 suggestion
 * 按重复次数分组，再按阈值判「整体挺整齐 / 到处都是」）。它从未调用 inn
 * 检测器，已停用、不再作为四态数据源；保留导出只为不破坏旧调用方的兼容。
 */
import { assertResidentAllowed } from '../resident/allowlist.js'
import { createEmptyGate } from '../resident/gates.js'

/** 一条建议出现多少次才算「该全面推行」，而不是零星修补。 */
const DEFAULT_GLOBAL_THRESHOLD = 20

/** 最多报几项，避免把注入预算烧光。 */
const MAX_OPPORTUNITIES = 5

/** 建议文本归一化：不同 finding 的同一做法，去掉路径/数字噪声后应归到一起。 */
function normalize(suggestion) {
  return String(suggestion)
    .trim()
    // 去掉具体路径与引号里的具体名字：`'.agents\x' 目录` → `目录`
    .replace(/'[^']*'/g, '')
    .replace(/"[^"]*"/g, '')
    .replace(/`[^`]*`/g, '')
    // 去掉数字，避免「3 个文件」「1185 处」把同一条拆成多条
    .replace(/\d+/g, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 归一化后可能变成空串（建议全靠具体名字才有意义），那就退回原文。 */
function keyOf(finding) {
  const raw = typeof finding?.suggestion === 'string' ? finding.suggestion.trim() : ''
  if (raw.length === 0) return ''
  const norm = normalize(raw)
  return norm.length >= 4 ? norm : raw
}

/** 取一条建议的「人话动作」：优先用原文，太长就截断。 */
function actionOf(finding) {
  const raw = typeof finding?.suggestion === 'string' ? finding.suggestion.trim() : ''
  const chars = Array.from(raw)
  return chars.length <= 40 ? raw : chars.slice(0, 39).join('') + '…'
}

/**
 * @param {any} report report-probe 的 status()，或直接给 findings 数组
 * @param {{ globalThreshold?: number }} [options]
 * @returns {{
 *   state: 'ok' | 'attention' | 'unknown',
 *   summary: string,
 *   opportunities: Array<{ action: string, count: number, category: string }>,
 *   total: number,
 *   globalCount: number,
 * }}
 */
export function mineInnovation(report, options = {}) {
  const threshold = Number(options.globalThreshold ?? DEFAULT_GLOBAL_THRESHOLD) || DEFAULT_GLOBAL_THRESHOLD

  // 接受两种输入：probe 的 status（带 findings），或直接一个 findings 数组。
  let findings = []
  if (Array.isArray(report)) findings = report
  else if (Array.isArray(report?.findings)) findings = report.findings
  else if (Array.isArray(report?.top) || Array.isArray(report?.discuss)) {
    // probe 的 status 只带了降噪后的 top，那就用能拿到的部分
    findings = [...(report.top ?? []), ...(report.discuss ?? [])]
  }

  const usable = findings.filter(item => item !== null && typeof item === 'object')
  if (usable.length === 0) {
    return {
      state: 'unknown',
      summary: '还没出报告，不知道有没有要整体改的',
      opportunities: [],
      total: 0,
      globalCount: 0,
    }
  }

  // 归一化后聚合。同一做法出现次数 = 它要落地的规模。
  /** @type {Map<string, { action: string, count: number, category: string }>} */
  const buckets = new Map()
  for (const finding of usable) {
    const key = keyOf(finding)
    if (key.length === 0) continue
    const existing = buckets.get(key)
    if (existing !== undefined) {
      existing.count += 1
      continue
    }
    buckets.set(key, {
      action: actionOf(finding),
      count: 1,
      category: typeof finding.category === 'string' ? finding.category : '',
    })
  }

  const all = [...buckets.values()].sort((a, b) => b.count - a.count)
  // 有 findings 但一条建议都没提取出来（字段缺失/全是空串），
  // 等于没有材料——不能说成「零星修补」，那会被读成「分析过且没问题」。
  if (all.length === 0) {
    return {
      state: 'unknown',
      summary: '报告里没留下可用的改进建议，没法判断',
      opportunities: [],
      total: 0,
      globalCount: 0,
    }
  }
  const global = all.filter(item => item.count >= threshold)
  const opportunities = (global.length > 0 ? global : all).slice(0, MAX_OPPORTUNITIES)

  if (global.length > 0) {
    const head = global[0]
    return {
      state: 'attention',
      // 说人话三件事：有多普遍（到处都是）、该怎么办（一次解决，别逐个修）、最普遍的是哪件。
      // 不给具体「20 处」这种内部门槛——用户不知道为什么是 20，写了只会造成困惑。
      summary: global.length === 1
        ? `有 1 件事在项目里到处都是，建议一次解决而不是逐个改：${head.action}`
        : `有 ${global.length} 件事在项目里到处都是，建议一次解决而不是逐个改，最普遍的是${head.action}`,
      opportunities,
      total: all.length,
      globalCount: global.length,
    }
  }

  // 没有一项够得上「全面推行」：那就是零星修补，不算传播机会。
  // 「零星修补」「不足 20 处」都是内部话术，换成「挺整齐」「没有要整体改的」。
  return {
    state: 'ok',
    summary: all.length === 1
      ? '这项目整体挺整齐，只有 1 处能小改一下'
      : `这项目整体挺整齐，${all.length} 处小毛病，都不用整体改`,
    opportunities,
    total: all.length,
    globalCount: 0,
  }
}

// ═══════════════════════════════════════════════════════════════════
// 真实数据源：内核 inn 检测器（coderef_scan tool="inn"）
// ═══════════════════════════════════════════════════════════════════

/** 两次真实 inn 扫描之间的最小间隔：扫描要遍历项目 Python 文件做 AST，不能每轮都跑。 */
const DEFAULT_SCAN_INTERVAL_MS = 600_000
/** 单次内核调用超时；够大项目跑完，但不至于把后台任务挂死。 */
const DEFAULT_SCAN_TIMEOUT_MS = 300_000
/** 内核后台扫描的等待上限与轮询间隔。 */
const DEFAULT_TASK_DEADLINE_MS = 300_000
const DEFAULT_TASK_POLL_MS = 1_500
/** 内核 coderef_scan 的维度短名：创新传播。 */
const INN_DIMENSION = 'inn'
/** 空值闸门降级措辞（与 resident/gates 保持一致）。 */
const DEGRADED_TEXT = '数据不足，不可评'
/** 状态里最多带几条缺口明细（注入侧还会再截断到 3 条）。 */
const MAX_GAP_ITEMS = 20

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value */
function textOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** @param {unknown} value */
function positiveCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

/**
 * inn 扫描的空值闸门：文件数是这次结论的样本量；findings 必须与 summary 对得上。
 * 沿用 resident/gates 的同一套语义：status=error / 未明确成功 / 样本为 0 都不放行。
 */
function createInnGate() {
  return createEmptyGate({
    explain(result) {
      if (Array.isArray(result.errors) && result.errors.length > 0) {
        return {
          count: 0,
          reason: `内核报告扫描错误：${result.errors.map(item => String(item)).join('；')}`,
          degradedText: DEGRADED_TEXT,
        }
      }
      if (!Array.isArray(result.findings)) {
        return { count: 0, reason: '返回体缺少 findings 数组，无法确认创新传播扫描真的跑过', degradedText: DEGRADED_TEXT }
      }
      if (typeof result.dimension === 'string' && result.dimension.length > 0 && result.dimension !== INN_DIMENSION) {
        return { count: 0, reason: `返回的维度是「${result.dimension}」，不是创新传播（inn）`, degradedText: DEGRADED_TEXT }
      }
      const summary = isObject(result.summary) ? result.summary : {}
      const files = positiveCount(summary.total_files)
      if (files === 0) {
        return { count: 0, reason: '本次扫描覆盖 0 个文件，没有可判断的样本', degradedText: DEGRADED_TEXT }
      }
      const reported = Number(summary.findings)
      if (!Number.isInteger(reported) || reported !== result.findings.length) {
        return {
          count: 0,
          reason: `扫描结果对不上：summary.findings=${String(summary.findings)}，实际 ${result.findings.length} 条`,
          degradedText: DEGRADED_TEXT,
        }
      }
      return { count: files }
    },
  })
}

/**
 * 一条 inn finding → 侧栏可展示的缺口明细。
 * 内核 `_inn` 的标题形如「<目标模块> 缺少 <模式名> 模式」，file 是目标模块文件。
 * 只取模块名/模式名/标题这些真实字段，不下发整条路径。
 * @param {any} finding
 */
function gapItemOf(finding) {
  if (!isObject(finding)) return null
  const title = textOf(finding.title)
  let module = ''
  let pattern = ''
  const marker = ' 缺少 '
  const cut = title.indexOf(marker)
  if (cut > 0) {
    module = title.slice(0, cut).trim()
    pattern = title.slice(cut + marker.length).trim()
    if (pattern.endsWith(' 模式')) pattern = pattern.slice(0, -' 模式'.length).trim()
  }
  if (module.length === 0) {
    const file = textOf(finding.file)
    if (file.length > 0) {
      module = file.split(/[\\/]/).pop().replace(/\.[^.]+$/, '')
    }
  }
  const name = title || textOf(finding.detail) || (module && pattern ? `${module} 缺少 ${pattern} 模式` : '')
  if (name.length === 0) return null
  const item = { name }
  if (module.length > 0) item.module = module
  if (pattern.length > 0) item.pattern = pattern
  return item
}

/** 失败/不可用状态：绝不冒充「没有缺口」。 */
function failedInnovationVerdict(reason, at = 0) {
  const why = textOf(reason) || '未知原因'
  return {
    kind: 'failed',
    status: 'unknown',
    summary: `创新传播扫描失败，无法判断有没有缺口：${why}`,
    scope: `未运行/无法判断：${why}`,
    at,
    gaps: null,
    totalFiles: null,
    totalLines: null,
    items: [],
    reason: why,
  }
}

/**
 * 还没运行过 / 内核不可用时的诚实状态（不编数字、不假装健康）。
 * @param {string} [reason]
 */
export function unavailableInnovationStatus(reason = '') {
  const why = textOf(reason)
  const summary = why.length > 0
    ? `未运行：${why}`
    : '未运行：还没做过创新传播扫描，无法判断有没有缺口'
  return {
    kind: 'idle',
    status: 'unknown',
    summary,
    scope: summary,
    at: 0,
    lastRunAt: 0,
    gaps: null,
    totalFiles: null,
    totalLines: null,
    items: [],
    reason: why.length > 0 ? why : '尚未运行',
    stale: false,
    pending: false,
    lastError: '',
  }
}

/**
 * 把内核 `coderef_scan(tool="inn")` 的返回体判读成四态 + 明细。
 *
 * 真实返回形状（core/handlers_misc.py:_scan_tool → core/pr_stages.py:_inn）：
 *   {
 *     status: 'completed', tool: 'coderef_scan', dimension: 'inn',
 *     findings: [{ id, category: 'propagation_gap', severity, tier, file, title,
 *                  detail, suggestion, ... }],
 *     summary: { total_files, total_lines, findings, findings_weighted, high, medium, low, elapsed },
 *     errors: []
 *   }
 * 0 条 findings = 真实扫描过且未发现传播缺口（ok / 0 处）；任何字段对不上都按
 * 无法判断处理，不能把坏返回读成「0 缺口」。
 *
 * @param {any} raw
 * @param {{ at?: number }} [options]
 */
export function classifyInnScan(raw, { at = Date.now() } = {}) {
  const gate = createInnGate()
  const check = gate.inspect(raw)
  if (!check.usable) return failedInnovationVerdict(check.reason, 0)

  const findings = raw.findings
  const summary = isObject(raw.summary) ? raw.summary : {}
  const files = positiveCount(summary.total_files)
  const linesRaw = Number(summary.total_lines)
  const lines = Number.isFinite(linesRaw) && linesRaw >= 0 ? Math.trunc(linesRaw) : null
  const gaps = findings.length
  const items = findings.map(gapItemOf).filter(Boolean).slice(0, MAX_GAP_ITEMS)
  const scope = `扫描 ${files} 文件${lines === null ? '' : ` / ${lines} 行`} · 传播缺口 ${gaps} 处`

  if (gaps === 0) {
    return {
      kind: 'ok',
      status: 'ok',
      summary: `扫描了 ${files} 个文件，没发现传播缺口（0 处）`,
      scope,
      at,
      gaps: 0,
      totalFiles: files,
      totalLines: lines,
      items: [],
      reason: '',
    }
  }

  const first = items[0]
  const head = first ? `：${first.name}` : ''
  const more = gaps > 1 && first ? ' 等' : ''
  return {
    kind: 'attention',
    status: 'attention',
    summary: `发现 ${gaps} 处传播缺口${head}${more}`,
    scope,
    at,
    gaps,
    totalFiles: files,
    totalLines: lines,
    items,
    reason: '',
  }
}

/**
 * 创新传播常驻探针：后台限频调用内核 `coderef_scan(tool="inn")`，把真实缺口
 * 投影成侧栏四态与 `buildStateDetail` 共用的同一份状态。
 *
 * - 默认 10 分钟最多真实扫描一次；期间 refresh 直接复用上次结果，不碰内核；
 * - refresh 是异步的，调用方可非阻塞触发，不拖慢本轮注入；
 * - 调用失败/超时/返回畸形：状态为 unknown + 明确原因，不保留旧数字冒充新结论；
 * - 复用 resident 准入名单：coderef_scan 是条件工具，必须带空值闸门。
 *
 * @param {object} options
 * @param {any} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.log]
 * @param {number} [options.intervalMs]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.taskDeadlineMs]
 * @param {number} [options.taskPollMs]
 */
export function createInnovationProbe({
  backend,
  projectRoot,
  log,
  intervalMs = DEFAULT_SCAN_INTERVAL_MS,
  timeoutMs = DEFAULT_SCAN_TIMEOUT_MS,
  taskDeadlineMs = DEFAULT_TASK_DEADLINE_MS,
  taskPollMs = DEFAULT_TASK_POLL_MS,
} = {}) {
  if (backend === null || typeof backend !== 'object' || typeof backend.call !== 'function') {
    throw new TypeError('createInnovationProbe 需要一个带 call() 的 backend')
  }
  const gate = createInnGate()
  let closed = false
  let running = false
  let lastAttemptAt = 0
  let polls = 0
  let lastError = ''
  /** @type {ReturnType<typeof classifyInnScan> | ReturnType<typeof failedInnovationVerdict> | null} */
  let current = null

  function root() {
    const value = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof value === 'string' ? value : ''
  }

  /** 内核把 coderef_scan 转后台时，轮询到终态并解开 content。 */
  async function waitForTask(taskId) {
    const deadline = Date.now() + taskDeadlineMs
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, taskPollMs))
      if (closed) throw new Error('探针已关闭')
      const status = await backend.call('coderef_task_status', { task_id: taskId }, { timeoutMs: Math.min(timeoutMs, 20_000) })
      if (!isObject(status)) throw new Error('查任务状态返回的不是对象')
      if (status.status === 'error') throw new Error(`后台扫描失败：${String(status.error ?? '内核报错')}`)
      if (status.status === 'cancelled' || status.status === 'partial') {
        throw new Error(`后台扫描未完成（${String(status.status)}）`)
      }
      if (status.status === 'completed') {
        if (typeof status.content === 'string') {
          try { return JSON.parse(status.content) } catch { return status }
        }
        if (isObject(status.content)) return status.content
        return status
      }
      if (typeof status.status !== 'string' || status.status !== 'running') {
        throw new Error(`查任务状态失败：${String(status.error ?? status.status ?? '未知状态')}`)
      }
    }
    throw new Error(`创新传播扫描超过 ${taskDeadlineMs}ms 仍未结束`)
  }

  /** 当前状态（同步、不碰内核）；没跑过时如实说未运行/无法判断。 */
  function status() {
    if (current === null) {
      const base = unavailableInnovationStatus()
      return { ...base, pending: running, stale: false, lastError }
    }
    return {
      ...current,
      lastRunAt: current.at,
      pending: running,
      stale: false,
      lastError: current.kind === 'failed' ? current.reason : '',
    }
  }

  /**
   * @param {string} [trigger]
   * @param {{ force?: boolean }} [opts]
   * @returns {Promise<string>} 当前这句摘要
   */
  async function refresh(trigger = 'manual', { force = false } = {}) {
    if (closed || running) return status().summary
    if (!force && lastAttemptAt !== 0 && Date.now() - lastAttemptAt < intervalMs) return status().summary
    lastAttemptAt = Date.now()
    polls += 1
    running = true
    try {
      // Default-deny 准入：与安全巡检共用同一份白名单与空值闸门。
      assertResidentAllowed('coderef_scan', { gate })
      // background:true：让内核在自己的线程里做 AST 全量扫描，不堵住其它 RPC；
      // 探针随后用 coderef_task_status 轮询到终态（绝不把 running 当结论）。
      const raw = await backend.call(
        'coderef_scan',
        { project_path: root(), tool: INN_DIMENSION, background: true },
        { timeoutMs },
      )
      if (closed) return status().summary
      let settled = raw
      if (isObject(raw) && typeof raw.task_id === 'string' && raw.task_id.length > 0 && raw.status !== 'completed') {
        settled = await waitForTask(raw.task_id)
      }
      if (closed) return status().summary
      const verdict = classifyInnScan(settled, { at: Date.now() })
      current = verdict
      lastError = verdict.kind === 'failed' ? verdict.reason : ''
      log?.debug?.(`coderef-dsh: 创新传播扫描已刷新（${trigger}）— ${verdict.summary}`)
    } catch (error) {
      lastError = String(error?.message ?? error)
      current = failedInnovationVerdict(lastError, 0)
      log?.warn?.(`coderef-dsh: 创新传播扫描失败（${trigger}）：${lastError}`)
    } finally {
      running = false
    }
    return status().summary
  }

  return {
    refresh,
    status,
    summary: () => status().summary,
    close() { closed = true },
    info: () => ({ polls, lastAttemptAt, lastError, pending: running }),
  }
}
