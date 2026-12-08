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
 * @param {object} input
 * @param {any} input.resident 本轮深检结论（可能为 null）
 * @param {any} input.report 人话报告 probe 的 status()
 * @param {any} input.governance 治理台账 status()
 * @param {any} input.innovation 创新 probe 的 status()
 * @returns {string | null} 单行 JSON；一个字都拿不到时返回 null（就不注入这一行）
 */
export function buildStateDetail({ resident, report, governance, innovation } = {}) {
  /** @type {Record<string, object>} */
  const out = {}

  // ── 审计：深检结论优先，与四行同一优先级 ──
  if (resident !== null && typeof resident === 'object') {
    const at = when(resident.at)
    const scope = `本轮深检 · 高危 ${finite(resident.high) ?? '?'} 条`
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
    const items = Array.isArray(report.top)
      ? report.top.map(item => text(item?.title)).filter(Boolean).slice(0, MAX_ITEMS)
      : []
    if (items.length > 0) entry.items = items
    if (text(report.htmlPath)) entry.page = text(report.htmlPath)
    out.audit = entry
  }

  // ── 人话报告：第二层给数据时间与覆盖，第三层给条目与报告页 ──
  if (report?.available === true) {
    const entry = {}
    const at = when(report.scanTs)
    if (at) entry.at = at
    const files = finite(report.totalFiles)
    entry.scope = files === null
      ? '审计产物'
      : `审计 ${files} 文件 · 高危 ${finite(report.high) ?? '?'} / 中危 ${finite(report.medium) ?? '?'} / 低危 ${finite(report.low) ?? '?'}`
    const items = Array.isArray(report.top)
      ? report.top.map(item => text(item?.title)).filter(Boolean).slice(0, MAX_ITEMS)
      : []
    if (items.length > 0) entry.items = items
    if (text(report.htmlPath)) entry.page = text(report.htmlPath)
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
    if (Object.keys(entry).length > 0) out.governance = entry
  }

  // ── 创新：只在真有结论时给数字，idle/running 不给（免得看起来像结果） ──
  if (innovation !== null && typeof innovation === 'object') {
    const entry = {}
    const at = when(innovation.lastRunAt)
    if (at) entry.at = at
    const gaps = finite(innovation.gaps)
    const total = finite(innovation.total)
    if (innovation.kind === 'ok' && (gaps !== null || total !== null)) {
      entry.scope = `识别 ${total ?? '?'} 项设计 · 传播缺口 ${gaps ?? '?'} 处`
    } else if (text(innovation.summary)) {
      // idle / running / failed 只如实转述状态，不给假数字
      entry.scope = text(innovation.summary)
    }
    if (Object.keys(entry).length > 0) out.innovation = entry
  }

  if (Object.keys(out).length === 0) return null
  try {
    return JSON.stringify(out)
  } catch {
    // 循环引用之类：宁可不给明细，也不给一行坏 JSON
    return null
  }
}
