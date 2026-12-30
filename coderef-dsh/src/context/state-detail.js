/**
 * 四态明细：给侧栏卡片展开第二三层用的一行结构化数据。
 *
 * 一条铁律：**与四行文本同源**。四行说「4 条高危都是误报」，
 * 这里就不能冒出「5 条」；四行说「尚未分析」，这里就不能给 items。
 *
 * 所以本模块**只做投影，不做判断**：
 * 输入是四态渲染时用的同一批状态对象，输出是它能诚实支撑的那些层。
 * 缺数据就不写那个键——前端拿不到键就不画那一层，
 * 宁可少一层，不可造一层。
 */
import { BAND_LABEL, BAND_ORDER, bandLabel } from '../report/severity.js'

/** 一条明细里最多带几条，避免把注入预算烧光。 */
const MAX_ITEMS = 3

/** @param {unknown} v */
function text(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : ''
}

/** @param {unknown} v */
function finite(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** 时间戳 → 可读时间；拿不到就不写。 */
function when(ts) {
  const n = finite(ts)
  // 内核给的有的是毫秒时间戳，有的已经是格式化字符串
  if (n !== null && n > 0) {
    try {
      const d = new Date(n)
      if (!Number.isNaN(d.getTime())) {
        const pad = x => String(x).padStart(2, '0')
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
      }
    } catch {
      return ''
    }
  }
  return text(ts)
}

/**
 * 取 sidebar 用的统一计数（tech-plain 的 auditTally 结果）。
 *
 * 为什么不在本模块自己按 high/medium/low 算：那是内核原始分级，含已核实误报，
 * 侧栏四行和报告标题段说的是另一套（不用管 / 要关注）。两套并排出现时，
 * 用户展开卡片会看到和上面那一行对不上的数。这里只做投影：上游给统一计数就用，
 * 给的数加不拢（ignore + attention ≠ total）就整条不用——宁可退回分级，也不给错数。
 */
function tallyOf(report) {
  const raw = report !== null && typeof report === 'object' ? report.tally : null
  if (raw === null || typeof raw !== 'object') return null
  const total = finite(raw.total)
  const ignore = finite(raw.ignore)
  const attention = finite(raw.attention)
  if (total === null || ignore === null || attention === null) return null
  if (ignore + attention !== total) return null
  return { total, ignore, attention }
}

/**
 * 只把类别交给注入：高危 / 中危 / 低危。
 *
 * 标题（具体是什么问题）、文件名（在哪儿）、路径一律不进注入——注入只负责
 * 「有事、多严重」，要具体到哪一件、哪一行，回 `coderef_audit` 取当次结果。
 * 件数也不在这里给：这里的 top 是降噪后的前几条，与工具报告的原始分级对不齐。
 *
 * @param {unknown} items
 * @returns {string[]} 出现过的类别，按高危 → 中危 → 低危排序
 */
function levelsOf(items) {
  const seen = new Set()
  for (const item of Array.isArray(items) ? items : []) {
    // 档位映射只在 report/severity.js 维护一份：blocker 也算高危。
    const label = bandLabel(item?.severity)
    if (label) seen.add(label)
  }
  return BAND_ORDER.map(band => BAND_LABEL[band]).filter(level => seen.has(level))
}

/**
 * @param {object} input
 * @param {any} input.resident 本轮深检结论（可能为 null）
 * @param {any} input.report 人话报告 probe 的 status()
 * @param {any} input.governance 治理台账 status()
 * @param {any} input.innovation 创新 probe 的 status()
 * @param {Array<{id: string, title: string}>} [input.retrofitSignable] 专项改造待签步骤
 * @returns {string | null} 单行 JSON；一个字都拿不到时返回 null（就不注入这一行）
 */
export function buildStateDetail({ resident, report, governance, innovation, confirmMode, retrofitSignable } = {}) {
  /** @type {Record<string, object>} */
  const out = {}

  // ── 审计：深检结论优先，与四行同一优先级 ──
  if (resident !== null && typeof resident === 'object') {
    const at = when(resident.at)
    // 不写「高危 N 条」：深检计数与 coderef_audit 的原始分级不是同一把尺子。
    const scope = '本轮深检'
    /** @type {any} */
    const entry = {}
    if (at) entry.at = at
    if (scope) entry.scope = scope
    out.audit = entry
  } else if (report?.available === true) {
    // 没有本轮深检：明细要和四行一致，指向审计产物
    const entry = {}
    const at = when(report.scanTs)
    if (at) entry.at = at
    const files = finite(report.totalFiles)
    entry.scope = files === null ? '审计产物' : `审计 ${files} 文件`
    const levels = levelsOf(report.top)
    if (levels.length > 0) entry.levels = levels
    out.audit = entry
  }

  // ── 人话报告：第二层给数据时间与覆盖，第三层只给类别 ──
  if (report?.available === true) {
    const entry = {}
    const at = when(report.scanTs)
    if (at) entry.at = at
    const files = finite(report.totalFiles)
    const tally = tallyOf(report)
    if (tally !== null) {
      // 有统一计数：和四行那句、报告标题段说同一件事，三个数相加等于总数。
      entry.scope = `${files === null ? '审计产物' : `审计 ${files} 文件`} · `
        + `${tally.total} 条：${tally.ignore} 条不用管 / ${tally.attention} 条要关注`
    } else {
      // 拿不到统一计数：不再堆「高危 / 中危 / 低危」三档数字。
      // 原始分级含已核实误报，与 coderef_audit 的当次分级对不齐，写数字只会多一种「事实」。
      entry.scope = files === null
        ? '审计产物 · 按原始分级（含已核实误报，仅供参考）'
        : `审计 ${files} 文件 · 按原始分级（含已核实误报，仅供参考）`
    }
    const levels = levelsOf(report.top)
    if (levels.length > 0) entry.levels = levels
    out.report = entry
  }

  // ── 治理：只报台账实数，不替用户判断好坏 ──
  if (governance !== null && typeof governance === 'object') {
    const entry = {}
    const at = when(governance.lastAt)
    if (at) entry.at = at
    const open = finite(governance.open)
    const confirmed = finite(governance.confirmed)
    if (open !== null || confirmed !== null) {
      entry.scope = `待确认 ${open ?? 0} 条 · 已确认 ${confirmed ?? 0} 条`
    } else if (text(governance.summary)) {
      entry.scope = text(governance.summary)
    }
    // 给侧栏一个结构化的「还有几条要人拿主意」，别让它去解析上面那句中文。
    // 有了这个数，侧栏才能在真的有事时才出「去确认」按钮——
    // 否则按钮常驻，用户点进去发现没事，几次之后就不点了。
    if (open !== null) entry.pending = open
    // 有具体条目才给第三层；只有计数就不造条目
    if (Array.isArray(governance.issues) && governance.issues.length > 0) {
      entry.items = governance.issues
        .map(item => text(item?.title))
        .filter(Boolean)
        .slice(0, MAX_ITEMS)
    }
    // 签字所需的 id + 当前策略：前端据此决定要不要画确认按钮。
    // auto 下明确下发 'auto'，前端就不会画——auto 的语义是自己往下走，不向人要决定。
    // 没有可签条目时不下发这个字段，前端不会画一个签不了的按钮。
    if (Array.isArray(governance.signable) && governance.signable.length > 0) {
      entry.signable = governance.signable
        .filter(item => text(item?.id) !== '')
        .slice(0, MAX_ITEMS)
        .map(item => ({ id: text(item.id), title: text(item.title) }))
    }
    if (confirmMode === 'review' || confirmMode === 'strict' || confirmMode === 'auto') {
      entry.confirmMode = confirmMode
    }
    if (Object.keys(entry).length > 0) out.governance = entry
  }

  // ── 创新传播：数据源是内核 inn 检测器（coderef_scan tool="inn"）──
  // 只投影真实缺口：ok / attention 才带 scope、缺口数和明细；
  // 未运行 / 失败 / running 只如实转述状态，不给数字、不给 items。
  if (innovation !== null && typeof innovation === 'object') {
    const entry = {}
    const at = when(innovation.at ?? innovation.lastRunAt)
    if (at) entry.at = at
    const kind = text(innovation.kind)
    const concluded = kind === 'ok' || kind === 'attention'
    const gaps = finite(innovation.gaps)
    const total = finite(innovation.total)
    const scope = text(innovation.scope)
    if (concluded) {
      if (scope) entry.scope = scope
      else if (gaps !== null || total !== null) {
        entry.scope = `识别 ${total ?? '?'} 项设计 · 传播缺口 ${gaps ?? '?'} 处`
      } else if (text(innovation.summary)) {
        entry.scope = text(innovation.summary)
      }
      if (gaps !== null) entry.gaps = gaps
      // 明细：上游给结构化条目才下发；只带名称/模块，不下发完整路径。
      if (Array.isArray(innovation.items) && innovation.items.length > 0) {
        const items = innovation.items
          .map(item => {
            if (typeof item === 'string') {
              const name = text(item)
              return name ? { name } : null
            }
            if (item === null || typeof item !== 'object') return null
            const name = text(item.name) || text(item.title)
            const module = text(item.module)
            if (!name && !module) return null
            const outItem = {}
            if (name) outItem.name = name
            if (module) outItem.module = module
            return outItem
          })
          .filter(Boolean)
          .slice(0, MAX_ITEMS)
        if (items.length > 0) entry.items = items
      }
      // 可下钻入口：数据源是内核 inn 检测器（coderef_scan tool="inn"），
      // 下钻工具名必须与真实来源一致——coderef_innovation 是另一套引擎，拿不到这里的缺口清单。
      entry.tool = 'coderef_scan'
      entry.toolArgs = { tool: 'inn' }
    } else if (text(innovation.summary)) {
      // idle / running / failed 只如实转述状态，不给假数字
      entry.scope = text(innovation.summary)
    }
    if (Object.keys(entry).length > 0) out.innovation = entry
  }

  // ── 专项改造签字：id 是阶段 id（不是治理 issue id）──
  // 这一步只投影真实 pending；没有待签阶段就不下发，前端不画装饰按钮。
  if (Array.isArray(retrofitSignable) && retrofitSignable.length > 0) {
    const items = retrofitSignable
      .filter(item => text(item?.id) !== '')
      .slice(0, MAX_ITEMS)
      .map(item => ({ id: text(item.id), title: text(item.title) || text(item.id) }))
    if (items.length > 0) out.retrofitSignable = items
  }

  // 策略放在根上：治理行和专项改造行共用同一把尺子。
  // 只有已经有别的明细时才带它，避免为了一个开关单独注入一行「明细」。
  if (Object.keys(out).length > 0
    && (confirmMode === 'review' || confirmMode === 'strict' || confirmMode === 'auto')) {
    out.confirmMode = confirmMode
  }

  if (Object.keys(out).length === 0) return null
  try {
    return JSON.stringify(out)
  } catch {
    // 循环引用之类：宁可不给明细，也不给一行坏 JSON
    return null
  }
}
