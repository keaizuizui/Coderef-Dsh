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

/**
 * 进程内跨工作区闸门：同一时刻至多一个 inn 全量扫描在跑。
 *
 * 每个工作区各有一条探针，但内核的 inn 扫描要遍历全项目做 AST；多条探针同时
 * 触发只会互相抢 CPU。后来的刷新直接跳过本轮（不排队、不堆积），下一轮
 * pre-step 再试；每个探针自己的限频窗口照旧生效。
 */
let innScanInFlight = false

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 解开后台任务信封：兼容三种形状——
 *   1. 直接结果（顶层就有 findings / dimension）；
 *   2. 任务信封 `{status:'completed', content}`，content 可能是对象或 JSON 字符串；
 *   3. 任务信封 `{status:'completed', result}` / 多层嵌套（string 里再包 JSON）。
 * 解不开就原样返回，交给 classifyInnScan 按畸形返回如实判失败。
 *
 * @param {any} value
 * @returns {any}
 */
function unwrapTaskPayload(value) {
  let current = value
  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof current === 'string') {
      const text = current.trim()
      if (text.length === 0) return current
      try {
        current = JSON.parse(text)
      } catch {
        return current
      }
      continue
    }
    if (!isObject(current)) return current
    // 已经是扫描结果本身：不再往下剥。
    if (Array.isArray(current.findings) || typeof current.dimension === 'string') return current
    let next
    if (current.content !== undefined) next = current.content
    else if (current.result !== undefined) next = current.result
    else return current
    if (next === undefined || next === null) return current
    current = next
  }
  return current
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

/** 非负整数才接受；缺失/空串/非法值一律返回 null（交给调用方区分「没给」与「给了 0」）。 */
function nonNegativeInt(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 ? n : null
}

/**
 * 聚合口径下的缺口数：内核 `_burst_merge` 会把同 tool+category 的重复条目合并成
 * 一条（`count` 记真实数），`summary.findings_weighted` 是同口径的加权总数。
 * 优先取二者中较大的那个（`findings.length` 只是聚合后的条目数，不是缺口数）。
 */
function weightedGapCount(summary, findings) {
  const fromFindings = findings.reduce((sum, finding) => {
    const count = isObject(finding) ? positiveCount(finding.count) : 0
    return sum + (count > 0 ? count : 1)
  }, 0)
  const reported = nonNegativeInt(summary.findings_weighted)
  return Math.max(fromFindings, reported ?? 0)
}

/**
 * inn 扫描的空值闸门：文件数是这次结论的样本量；findings 必须与 summary 对得上；
 * 驱动量（真正被检测器分析的模块数 / 有效聚类数）为零时只能是「未评估」，
 * 不能说成「没问题」——`total_files` 只是审计扫描的文件数，不是 inn 的驱动量。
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
      // 驱动量闸门：没上报驱动量 = 无法确认检测器真的评估了模块（default-deny）；
      // 模块不足 2 个或 0 个有效聚类 = 没有可对比的同类模块，属于「未评估」而不是「0 处」。
      const analyzed = nonNegativeInt(summary.analyzed_modules)
      const clusters = nonNegativeInt(summary.clusters)
      const weighted = nonNegativeInt(summary.findings_weighted)
      if (weighted !== null && weighted < result.findings.length) {
        return {
          count: 0,
          reason: `扫描结果对不上：summary.findings_weighted=${weighted} 小于 findings 条数 ${result.findings.length}`,
          degradedText: DEGRADED_TEXT,
        }
      }
      if (analyzed === null || clusters === null) {
        return {
          count: 0,
          reason: '返回体缺少驱动量（analyzed_modules / clusters），无法确认检测器真的评估了模块',
          degradedText: DEGRADED_TEXT,
        }
      }
      if (analyzed < 2) {
        return {
          count: 0,
          reason: `检测器只分析了 ${analyzed} 个 Python 模块，没有可对比的同类模块，本次未评估（不等于 0 处缺口）`,
          degradedText: DEGRADED_TEXT,
        }
      }
      if (clusters < 1) {
        return {
          count: 0,
          reason: `检测器分析了 ${analyzed} 个模块，但没有形成有效聚类（0 个聚类可比），本次未评估（不等于 0 处缺口）`,
          degradedText: DEGRADED_TEXT,
        }
      }
      return { count: files }
    },
  })
}

/** 内核 `_burst_merge` 聚合后的标题前缀：`同类 N 条（代表：…）`。 */
const BURST_TITLE_RE = /^同类\s*(\d+)\s*条（代表：/

/** 去掉模式名后缀与聚合截断省略号。 */
function cleanPattern(text) {
  let pattern = String(text || '').trim()
  if (pattern.endsWith(' 模式')) pattern = pattern.slice(0, -' 模式'.length).trim()
  if (pattern.endsWith('…')) pattern = pattern.slice(0, -1).trim()
  return pattern
}

/**
 * 一条 inn finding → 侧栏可展示的缺口明细。
 * 内核 `_inn` 单条标题形如「<目标模块> 缺少 <模式名> 模式」，file 是目标模块文件。
 * 超过 `BURST_THRESHOLD` 时内核 `_burst_merge` 会聚合成一条：
 *   title=`同类 N 条（代表：<代表项>、<代表项> 等，共 N 个不同实体）`，count=N，
 *   detail 仍以原始首条「模块 X 缺少「Y」。…」开头。
 * 聚合标题不能按「 缺少 」整条切（模块名会变成半截标题）；先从 detail 取代表项，
 * 取不到再从「代表：」里取第一个代表项。只下发模块名/模式名/标题，不下发整条路径。
 * @param {any} finding
 */
function gapItemOf(finding) {
  if (!isObject(finding)) return null
  const title = textOf(finding.title)
  const detail = textOf(finding.detail)
  const burst = title.match(BURST_TITLE_RE)
  if (burst !== null) {
    const count = positiveCount(finding.count) || positiveCount(burst[1])
    let module = ''
    let pattern = ''
    const fromDetail = detail.match(/^模块\s+(.+?)\s+缺少「([^」]+)」/)
    if (fromDetail !== null) {
      module = fromDetail[1].trim()
      pattern = fromDetail[2].trim()
    } else {
      let rep = title.slice(burst[0].length)
      const tail = rep.indexOf(' 等，共 ')
      if (tail >= 0) rep = rep.slice(0, tail)
      else if (rep.endsWith('）')) rep = rep.slice(0, -1)
      rep = rep.split('、')[0].trim()
      const cut = rep.indexOf(' 缺少 ')
      if (cut > 0) {
        module = rep.slice(0, cut).trim()
        pattern = cleanPattern(rep.slice(cut + ' 缺少 '.length))
      }
    }
    const base = module && pattern
      ? `${module} 缺少 ${pattern} 模式`
      : (module || pattern || title)
    const item = { name: count > 0 ? `${base}（同类 ${count} 条）` : base }
    if (module.length > 0) item.module = module
    if (pattern.length > 0) item.pattern = pattern
    if (count > 0) item.count = count
    return item
  }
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
    summary: `创新传播无法判断有没有缺口：${why}`,
    scope: `未运行/无法判断：${why}`,
    at,
    gaps: null,
    totalFiles: null,
    totalLines: null,
    analyzedModules: null,
    clusters: null,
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
    analyzedModules: null,
    clusters: null,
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
 *                  detail, suggestion, kind, count, locations, ... }],
 *     summary: { total_files, total_lines, findings, findings_weighted,
 *                analyzed_modules, clusters, high, medium, low, elapsed },
 *     errors: []
 *   }
 * 缺口 > BURST_THRESHOLD 时 findings 被 `_burst_merge` 聚合（length 变小、count 记
 * 真实数、标题改成「同类 N 条（代表：…）」），所以缺口数取 findings_weighted
 * （或逐条 count 之和），不能拿 findings.length 当缺口数。
 * 驱动量 analyzed_modules（签名模块数）/ clusters（有效聚类数）为 0 或不足时，
 * 说明没评估过，不能读成「0 缺口」；任何字段对不上都按无法判断处理。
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
  const analyzedModules = nonNegativeInt(summary.analyzed_modules)
  const clusters = nonNegativeInt(summary.clusters)
  const gaps = weightedGapCount(summary, findings)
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
      analyzedModules,
      clusters,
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
    analyzedModules,
    clusters,
    items,
    reason: '',
  }
}

/**
 * 创新传播常驻探针：后台限频调用内核 `coderef_scan(tool="inn")`，把真实缺口
 * 投影成侧栏四态与 `buildStateDetail` 共用的同一份状态。
 *
 * - 默认 10 分钟最多真实扫描一次；期间 refresh 直接复用上次结果，不碰内核；
 * - 结论与限频都按 projectRoot 绑定：getter 从 A 切到 B 后不返回 A 的结论，
 *   换根后首次 refresh 会重新扫；stale 按最近一次真实结论的时间与 intervalMs 计算；
 * - 进程内同一时刻至多一个 inn 全量扫描（跨工作区闸门）：已有扫描在跑时本轮
 *   直接跳过、不排队不堆积，下一轮 pre-step 再试；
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
  /** 每个根最近一次尝试的时间戳：限频按根算，换到别的根必须重新解析。 */
  const attempts = new Map()
  let lastAttemptAt = 0
  let polls = 0
  let lastError = ''
  /**
   * 结论按根存：`root -> { verdict, error }`。getter 从 A 切到 B 后，B 只能看到
   * B 自己的结论（没扫过就是未运行）；A 的结论留在键 A 下，不会冒充 B 的结果。
   * @type {Map<string, { verdict: ReturnType<typeof classifyInnScan> | ReturnType<typeof failedInnovationVerdict>, error: string }>}
   */
  const results = new Map()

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
        // 任务信封（content / result 里再包一层）与直接结果两种形状都解开再判读。
        return unwrapTaskPayload(status)
      }
      if (typeof status.status !== 'string' || status.status !== 'running') {
        throw new Error(`查任务状态失败：${String(status.error ?? status.status ?? '未知状态')}`)
      }
    }
    throw new Error(`创新传播扫描超过 ${taskDeadlineMs}ms 仍未结束`)
  }

  /** 当前状态（同步、不碰内核）；没跑过 / 当前根还没结论时如实说未运行/无法判断。 */
  function status() {
    const hit = results.get(root())
    if (hit === undefined) {
      const base = unavailableInnovationStatus()
      return { ...base, pending: running, stale: false, lastError: '' }
    }
    const verdict = hit.verdict
    const at = Number.isFinite(verdict.at) && verdict.at > 0 ? verdict.at : 0
    return {
      ...verdict,
      lastRunAt: at,
      pending: running,
      // stale：最近一次真实结论已经超过限频窗口（数据可能过期），按时间算而不是恒 false。
      stale: at > 0 && Date.now() - at > intervalMs,
      lastError: hit.error || (verdict.kind === 'failed' ? verdict.reason : ''),
    }
  }

  /**
   * @param {string} [trigger]
   * @param {{ force?: boolean }} [opts]
   * @returns {Promise<string>} 当前这句摘要
   */
  async function refresh(trigger = 'manual', { force = false } = {}) {
    if (closed || running) return status().summary
    const targetRoot = root()
    const now = Date.now()
    // 限频按根算：窗口内同一根的结论直接复用；换到别的根必须重新扫，不能拿旧项目的结论。
    const lastAt = attempts.get(targetRoot) ?? 0
    if (!force && lastAt !== 0 && now - lastAt < intervalMs) {
      return status().summary
    }
    // 跨工作区并发闸门：已有别的 inn 扫描在跑时本轮直接跳过（不排队不堆积），下一轮再试。
    // 跳过时既不记尝试时间（不占本根限频窗口），也不改 running/缓存。
    if (innScanInFlight) {
      log?.debug?.('coderef-dsh: 已有创新传播扫描在跑，本轮跳过（不排队）')
      return status().summary
    }
    innScanInFlight = true
    attempts.set(targetRoot, now)
    lastAttemptAt = now
    polls += 1
    running = true
    try {
      // Default-deny 准入：与安全巡检共用同一份白名单与空值闸门。
      assertResidentAllowed('coderef_scan', { gate })
      // background:true：让内核在自己的线程里做 AST 全量扫描，不堵住其它 RPC；
      // 探针随后用 coderef_task_status 轮询到终态（绝不把 running 当结论）。
      const raw = await backend.call(
        'coderef_scan',
        { project_path: targetRoot, tool: INN_DIMENSION, background: true },
        { timeoutMs },
      )
      if (closed) return status().summary
      let settled = raw
      if (isObject(raw) && typeof raw.task_id === 'string' && raw.task_id.length > 0 && raw.status !== 'completed') {
        settled = await waitForTask(raw.task_id)
      }
      if (closed) return status().summary
      // 直接结果与任务信封（content / result）统一解包后再判读。
      settled = unwrapTaskPayload(settled)
      const verdict = classifyInnScan(settled, { at: Date.now() })
      const error = verdict.kind === 'failed' ? verdict.reason : ''
      results.set(targetRoot, { verdict, error })
      lastError = error
      log?.debug?.(`coderef-dsh: 创新传播扫描已刷新（${trigger}）— ${verdict.summary}`)
    } catch (error) {
      lastError = String(error?.message ?? error)
      results.set(targetRoot, { verdict: failedInnovationVerdict(lastError, 0), error: lastError })
      log?.warn?.(`coderef-dsh: 创新传播扫描失败（${trigger}）：${lastError}`)
    } finally {
      running = false
      innScanInFlight = false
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
