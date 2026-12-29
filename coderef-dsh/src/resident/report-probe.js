/**
 * 四态常驻「②人话报告」态的数据源：只读已落盘的审计产物。
 *
 * 纪律：
 *   - refresh() 同步读 .coderef/audit_findings_*.json（取 mtime 最新一份），
 *     不调内核、不写任何文件、不改产物。
 *   - 没有产物说「尚无」，读不懂说「不可读」，绝不静默空、绝不写「无问题」。
 *   - 空值闸门：findings 非数组 / 审计文件数为 0 / 声称有高危但发现为空，
 *     一律 available:false 并给出 reason，不返回假健康。
 *   - 过期是事实：scan_ts 超过 24 小时在 summary 里如实标注，不当现状引用。
 *
 * createReportProbe({ projectRoot, fs, log }) → { refresh, summary, status, activeRoot, activeChild }
 * fs 可注入（需 readdirSync / statSync / readFileSync）；默认 node:fs。
 * 注意：构造函数不读盘，调用方须先 refresh() 再取 summary()/status()/activeRoot()。
 *
 * 单一项目根纪律（issue #24）：会话工作区是父目录 A、探针自动下探到子项目 B 后，
 * activeRoot() 就是 B。上层（报告页 writer、记分卡刷新器、架构取数）必须用
 * activeRoot() 而不是会话根 A，否则同一份报告会拼出「A 的架构 + B 的技术数据」。
 */
import * as nodeFs from 'node:fs'
import { join } from 'node:path'
import { classifyFindings, plainTitle } from '../report/tech-plain.js'
import { createFpMatcher } from '../report/fp-store.js'
import { isKnownFalsePositiveRule, ruleIdOfTitle } from '../report/known-false-positives.js'
import { describePlainReport } from '../report/plain-page.js'

/** 24 小时，单位毫秒。 */
const DAY_MS = 24 * 60 * 60 * 1000
/** 只认 audit_findings_<任意>.json，不碰其他产物。 */
const FILE_RE = /^audit_findings_.*\.json$/

/**
 * 已知误报是否命中（种子规则 + 项目 fp-store）。
 * 汇总计数必须与「要你管」同一口径：AGENT-SEC-36 这类已核实误报即使
 * tier=blocker 也不能再算进高危，否则侧栏会说「有 N 件高危等你拿主意」。
 * @param {any} finding
 * @param {any} matcher
 */
function isKnownFalsePositive(finding, matcher) {
  if (isKnownFalsePositiveRule(ruleIdOfTitle(finding?.title))) return true
  if (matcher === null || matcher === undefined || typeof matcher.match !== 'function') return false
  try {
    const hit = matcher.match(finding)
    return hit !== null && hit !== undefined
  } catch {
    return false
  }
}

/**
 * @param {object} [config]
 * @param {string | (() => string)} [config.projectRoot]
 * @param {(sessionId?: string) => { root?: string, source?: string }} [config.sessionRoot] 可选：按会话工作区解析根，优先级高于 projectRoot
 * @param {any} [config.fs]
 * @param {any} [config.log]
 * @returns {{ refresh: (sessionId?: string) => string, summary: () => string, status: () => object }}
 */
export function createReportProbe({ projectRoot, sessionRoot, fs, log } = {}) {
  const io = fs && typeof fs === 'object' ? fs : nodeFs
  /** @type {ReturnType<typeof degraded> | null} 内部缓存，含仅用于渲染的 timeText */
  let cache = null
  /** 最近一次 refresh 用的根来源（'session' | 'config'），用于空产物时给出可操作的提示。 */
  let activeRootSource = 'config'
  /** 自动定位到的子项目目录名（仅当会话工作区本身没有产物、从一层子目录里找到时非空）。 */
  let activeChildName = ''
  /** 最近一次 refresh 实际生效的项目根（下探成功时为子项目根，否则为解析出的会话/配置根）。 */
  let effectiveRoot = ''
  /**
   * 最近一次刷新读到的**全量** findings，供「从报告挖创新传播」用。
   *
   * 为什么不塞进 status()：status() 的键集合被测试用 deepEqual 锁死了，
   * 加字段会破坏那个契约。而挖掘需要的恰恰是被 status() 裁掉的绝大部分
   * （1578 条里只有 3 条进 top）——所以另开一个取数口，不动 status 形状。
   */
  let lastFindings = []
  /**
   * 本轮生效的误报登记匹配器。读不出来时为 null，并把原因留在 fpStoreError，
   * 侧栏摘要里明说「误报登记不可读」，不按「没有误报」处理。
   */
  let lastMatcher = null
  let fpStoreError = ''

  function root() {
    try {
      const value = typeof projectRoot === 'function' ? projectRoot() : projectRoot
      return typeof value === 'string' ? value : ''
    } catch {
      return ''
    }
  }

  /**
   * 解析本次 refresh 读哪个工作区：优先当前会话工作区（与画布路由同一口径），
   * 解析不到或没传 sessionId 时退回配置根。只返回 { root, source }，不抛异常。
   */
  function resolveRoot(sessionId) {
    if (typeof sessionRoot === 'function' && typeof sessionId === 'string' && sessionId.trim().length > 0) {
      try {
        const resolved = sessionRoot(sessionId)
        if (resolved && typeof resolved.root === 'string' && resolved.root.trim().length > 0) {
          return { root: resolved.root, source: resolved.source === 'session' ? 'session' : 'config' }
        }
      } catch {
        /* 会话根解析失败就退回配置根 */
      }
    }
    return { root: root(), source: 'config' }
  }

  /**
   * 会话工作区是父目录（多项目）时，在它的一层子目录里找带审计产物的子项目。
   * 只扫一层、最多 200 个目录；多个候选按产物 mtime 最新的那个（并列保留先出现的）。
   * 找不到返回 null，不猜、不递归。
   */
  function discoverChildRoot(baseRoot) {
    if (typeof baseRoot !== 'string' || baseRoot.trim().length === 0) return null
    let names
    try {
      names = io.readdirSync(baseRoot)
    } catch {
      return null
    }
    if (!Array.isArray(names)) return null
    let best = null
    let checked = 0
    for (const entry of names) {
      const name = typeof entry === 'string' ? entry : entry?.name
      if (typeof name !== 'string' || name.length === 0) continue
      if (name === 'node_modules' || name.startsWith('.')) continue
      if (++checked > 200) break
      const child = join(baseRoot, name)
      const dir = join(child, '.coderef')
      let files
      try {
        files = io.readdirSync(dir)
      } catch {
        continue
      }
      if (!Array.isArray(files)) continue
      let mtime = 0
      let sawAudit = false
      for (const file of files) {
        const fname = typeof file === 'string' ? file : file?.name
        if (typeof fname !== 'string' || !FILE_RE.test(fname)) continue
        sawAudit = true
        try {
          const found = io.statSync(join(dir, fname))
          mtime = Math.max(mtime, Number(found?.mtimeMs) || 0)
        } catch { /* 不可读候选不顶掉可读候选 */ }
      }
      if (!sawAudit) continue
      if (best === null || mtime > best.mtime) best = { root: child, name, mtime }
    }
    return best === null ? null : { root: best.root, name: best.name }
  }

  /** 统一的降级结果：不可用时所有数字都是 null，不臆造 0。 */
  function degraded(reason, path = '') {
    return {
      available: false,
      path,
      scanTs: '',
      totalFiles: null,
      high: null,
      medium: null,
      low: null,
      top: [],
      htmlPath: '',
      pageState: 'missing',
      fresh: null,
      reason,
      timeText: '',
    }
  }

  function read(rootPath) {
    const dir = join(typeof rootPath === 'string' ? rootPath : '', '.coderef')
    let entries
    try {
      entries = io.readdirSync(dir)
    } catch (error) {
      // 目录不存在是「尚无产物」；其他错误（权限等）不能冒充没有。
      if (error?.code === 'ENOENT') return degraded('未找到审计产物', dir)
      return degraded('产物目录不可读，无法判断', dir)
    }
    if (!Array.isArray(entries)) return degraded('未找到审计产物', dir)

    const candidates = []
    let sawNamed = false
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry?.name
      if (typeof name !== 'string' || !FILE_RE.test(name)) continue
      sawNamed = true
      const path = join(dir, name)
      try {
        const stat = io.statSync(path)
        const mtime = stat && typeof stat.mtimeMs === 'number' ? stat.mtimeMs : 0
        candidates.push({ path, mtime })
      } catch {
        // stat 失败的候选无法比较新旧：跳过，不让不可读文件顶掉好数据。
      }
    }
    if (candidates.length === 0) {
      return sawNamed
        ? degraded('产物不可读，无法判断', dir)
        : degraded('未找到审计产物', dir)
    }

    candidates.sort((a, b) => b.mtime - a.mtime)
    const path = candidates[0].path
    let text
    try {
      text = io.readFileSync(path, 'utf8')
    } catch {
      return degraded('产物不可读，无法判断', path)
    }
    if (typeof text !== 'string') {
      if (text && typeof text.toString === 'function') text = text.toString('utf8')
      else return degraded('产物不可读，无法判断', path)
    }

    let data
    try {
      data = JSON.parse(text)
    } catch {
      return degraded('产物不可读，无法判断', path)
    }
    if (!isObject(data)) return degraded('产物不可读，无法判断', path)

    // 闸门一：发现列表必须是数组。
    const findings = data.findings
    if (!Array.isArray(findings)) {
      return degraded('产物缺少有效的发现列表，无法判断', path)
    }
    // 全量留给挖掘用；降级路径不动它，免得拿上一次的旧数据冒充这一次。
    lastFindings = findings
    // 误报登记与审计产物相互独立：登记读不出来不影响「审计跑过没有」，
    // 但必须让读者知道这一轮没有应用误报过滤。
    try {
      // 误报登记必须读「这份 findings 所属的那个根」：下探到子项目 B 时用 B 的登记，
      // 不能拿父目录 A 的登记去过滤 B 的发现。页面存在性同理（见下方 describePlainReport）。
      lastMatcher = createFpMatcher({ root: typeof rootPath === 'string' ? rootPath : '', fs: io })
      fpStoreError = ''
    } catch (error) {
      lastMatcher = null
      fpStoreError = String(error?.message ?? error)
      log?.warn?.(`coderef-dsh: 误报登记不可用（报告未应用过滤）：${fpStoreError}`)
    }
    // 闸门二：审计文件数必须为正数（与内核空壳判定一致）。
    const filesNumber = Number(data.total_files)
    const totalFiles = Number.isFinite(filesNumber) && filesNumber > 0
      ? Math.trunc(filesNumber)
      : null
    if (totalFiles === null) {
      return degraded('产物中的审计文件数不可信，无法判断', path)
    }

    let high = 0
    let medium = 0
    let low = 0
    /** @type {Array<{title: string, severity: string, file: string}>} 高危前几条，供侧栏下钻 */
    const top = []
    for (const finding of findings) {
      // 已知误报不算高危：计数与「要你管」清单必须同源（AGENT-SEC-36 实测）。
      if (isKnownFalsePositive(finding, lastMatcher)) continue
      // 与内核一致：tier 优先，缺则用 severity；high/critical 归高危。
      const level = String(finding?.tier || finding?.severity || '').toLowerCase()
      if (level === 'high' || level === 'critical') {
        high += 1
      } else if (level === 'medium') medium += 1
      else if (level === 'low') low += 1
    }
    // 下钻清单必须与「技术汇报」同一口径：先降噪，再取真实高危。
    // 不降噪的话，展开看到的三条全是已核实误报，用户会照着去修。
    const { mustDecide } = classifyFindings(findings, lastMatcher)
    for (const finding of mustDecide) {
      if (top.length >= 3) break
      const level = String(finding?.severity ?? '').toLowerCase()
      if (level !== 'high' && level !== 'critical' && level !== 'blocker') continue
      top.push({
        title: plainTitle(finding).slice(0, 60),
        severity: level,
        file: String(finding?.file_path ?? finding?.file ?? '').slice(0, 80),
      })
    }

    // 闸门三：声称有高危却发现列表为空，说明产物自相矛盾。
    const reportedHigh = countOrZero(data.high ?? data.summary?.high ?? data.tally?.high)
    if (findings.length === 0 && (high > 0 || reportedHigh > 0)) {
      return degraded('产物声称有高危但发现列表为空，无法判断', path)
    }

    const scanTs = typeof data.scan_ts === 'string' ? data.scan_ts : ''
    const parsedTs = parseTimestamp(scanTs)
    const fresh = parsedTs === null ? null : Date.now() - parsedTs <= DAY_MS

    // 只在文件真的存在时才把路径给出去。
    // 原来是无条件 join——文件不在也照样给，侧栏就成了「指向空白页的链接」。
    // 用户点开是 404 或旧页，比没有链接更糟：他会以为结论就在里面。
    //
    // 顺便判过期：文件在 ≠ 文件新。页面 mtime 早于本轮审计产物的 mtime（容差 1 秒，
    // 见 describePlainReport 注释）说明这页不是用这批数据生成的，得标「可能已过期」，
    // 否则用户点开看到的是上一版结论，而侧栏数字是本轮的。
    const page = describePlainReport(typeof rootPath === 'string' ? rootPath : '', { dataMtimeMs: candidates[0]?.mtime, fs: io })
    const pageState = page.exists ? (page.stale ? 'stale' : 'fresh') : 'missing'
    return {
      available: true,
      path,
      scanTs,
      totalFiles,
      high,
      medium,
      low,
      top,
      htmlPath: page.exists ? page.path : '',
      pageState,
      fresh,
      reason: '',
      timeText: parsedTs === null ? '' : formatClock(parsedTs),
    }
  }

  function refresh(sessionId) {
    // 先清空：降级时绝不能让上一轮的全量数据留下来冒充这一轮。
    lastFindings = []
    lastMatcher = null
    fpStoreError = ''
    let resolved = resolveRoot(sessionId)
    activeRootSource = resolved.source
    activeChildName = ''
    effectiveRoot = resolved.root
    try {
      cache = read(resolved.root)
      // 会话工作区是父目录、自己没产物时，自动下探一层找子项目的 .coderef（不要求用户改工作区）。
      if (!cache.available && cache.reason === '未找到审计产物' && resolved.source === 'session') {
        const child = discoverChildRoot(resolved.root)
        if (child !== null) {
          const childCache = read(child.root)
          if (childCache.available) {
            cache = childCache
            resolved = { root: child.root, source: resolved.source }
            // 下探成功 = 这份报告的对象换成了 B：后续一切都按 B 这个根来。
            effectiveRoot = child.root
            activeChildName = child.name
          }
        }
      }
    } catch (error) {
      cache = degraded('产物读取失败，无法判断')
      log?.warn?.(`coderef-dsh: 人话报告数据源刷新失败：${String(error?.message ?? error)}`)
    }
    if (!cache.available) {
      log?.warn?.(`coderef-dsh: 人话报告数据源降级：${cache.reason}`)
    }
    return summary()
  }

  /**
   * 全量 findings（最近一次成功刷新的结果）。
   *
   * 给「从报告挖创新传播」用：那里需要全部建议文本做聚合，
   * 而 status() 只带降噪后的前几条。返回副本，防止调用方改到内部缓存。
   * @returns {any[]}
   */
  function allFindings() {
    return lastFindings.slice()
  }

  /**
   * 本轮生效的误报登记匹配器（没有/读失败时为 null）。
   * 侧栏与四态用它算同一套计数，避免「报告降噪了、侧栏没降噪」。
   * @returns {any | null}
   */
  function fpMatcher() {
    return lastMatcher
  }

  /** 误报登记读取失败的原因；空串表示正常。 */
  function fpError() {
    return fpStoreError
  }

  /**
   * 最近一次 refresh 实际生效的项目根（下探到子项目时为子项目根）。
   * 尚未刷新时退回配置根，不返回空串——“不知道根”不能变成“随便写哪”。
   * @returns {string}
   */
  function activeRoot() {
    return effectiveRoot.length > 0 ? effectiveRoot : root()
  }

  /**
   * 自动定位到的子项目目录名；没有下探时为空串。
   * @returns {string}
   */
  function activeChild() {
    return activeChildName
  }

  function summary() {
    const c = cache
    if (!c || !c.available) {
      const reason = c?.reason ?? '尚未刷新，无法判断'
      if (reason === '未找到审计产物') {
        return activeRootSource === 'session'
          ? '报告：尚无审计产物（当前会话工作区及下一层子目录都没有 .coderef 产物；若项目在更深层，请在 profile 里用 projectRoot 指定）'
          : '报告：尚无审计产物'
      }
      if (reason === '产物不可读，无法判断' || reason === '产物目录不可读，无法判断') {
        return '报告：产物不可读，无法判断'
      }
      if (reason === '产物读取失败，无法判断' || reason === '尚未刷新，无法判断') {
        return `报告：${reason}`
      }
      return `报告：${reason}`
    }

    const line = `报告：审计 ${c.totalFiles} 文件，高危 ${c.high} / 中危 ${c.medium}`
    // 报告页的两句话必须出现在摘要里：侧栏只在这条线上有位置，
    // 而「链接给不给」和「给了要不要提醒已过期」都得让用户读到，
    // 只存在 status() 里等于没说（注入里没有它的位置）。
    // 写法上放在「数据时间」括号外面，不去动「（数据 HH:MM）」这个既有格式。
    const pageNote = c.pageState === 'missing'
      ? '，报告页还没生成'
      : c.pageState === 'stale' ? '，报告页可能已过期' : ''
    const fpNote = fpStoreError.length > 0 ? '，误报登记不可读（未应用误报过滤）' : ''
    const childNote = activeChildName.length > 0 ? `（自动定位子项目 ${activeChildName}）` : ''
    if (c.timeText) {
      return `${line}（数据 ${c.timeText}${c.fresh === false ? '，可能过期' : ''}）${pageNote}${fpNote}${childNote}`
    }
    // 有 scan_ts 但解析不出时间：不能声称新鲜。
    if (c.scanTs) return `${line}（数据可能过期）${pageNote}${fpNote}${childNote}`
    return `${line}${pageNote}${fpNote}${childNote}`
  }

  function status() {
    const c = cache
    if (!c) {
      const empty = degraded('尚未刷新，无法判断')
      return pick(empty)
    }
    return pick(c)
  }

  return { refresh, summary, status, allFindings, fpMatcher, fpError, activeRoot, activeChild }
}

/** status() 的对外形状：只含约定字段，不泄漏内部 timeText。 */
function pick(c) {
  return {
    available: c.available,
    path: c.path,
    scanTs: c.scanTs,
    totalFiles: c.totalFiles,
    high: c.high,
    medium: c.medium,
    low: c.low,
    top: c.top ?? [],
    htmlPath: c.htmlPath ?? '',
    fresh: c.fresh,
    reason: c.reason,
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function countOrZero(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

/** 兼容 "2026-12-03 06:24:28" / ISO，也容忍无秒与 T 分隔。 */
function parseTimestamp(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  let ms = Date.parse(text)
  if (Number.isNaN(ms)) {
    const match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/)
    if (match) {
      ms = new Date(
        Number(match[1]), Number(match[2]) - 1, Number(match[3]),
        Number(match[4]), Number(match[5]), Number(match[6] ?? 0)
      ).getTime()
    }
  }
  return Number.isNaN(ms) ? null : ms
}

function formatClock(ms) {
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}
