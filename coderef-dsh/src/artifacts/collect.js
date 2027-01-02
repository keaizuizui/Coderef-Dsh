/**
 * 成果清单收集器（Host 侧，只读）：把项目里真实落盘、但用户平时看不到的产物
 * 汇总成前端「成果」页签要用的 8 条记录。
 *
 * 纪律（与 `canvas/manifest.js`、`resident/report-probe.js` 同一口径）：
 *   1. 只认文件系统事实：文件存在才给 `path` / `updatedAt`；不存在就 `missing`，
 *      不编造数量、时间或路径；
 *   2. 文件存在但读不出/解析失败 → `partial`，在 summary/meta 里如实写原因，
 *      不编一个 0 顶上去；
 *   3. 只读：不写盘、不删东西、不执行外部命令、不联网；所有路径经
 *      `resolve(root, ...)` 后校验仍在项目根内（软链跑出根的一律拒绝读取）；
 *   4. 读取有上限：单文件最多读 256KB（MAX_READ_BYTES），目录枚举最多 50 个
 *      匹配文件（MAX_SCAN_FILES），列表最多列 15/5/10 条；
 *   5. 固定 8 条、固定顺序：report-plain, audit, wiki, canvas, knowledge,
 *      memory, intent, governance。
 *
 * 不变量：`counts` 由 `artifacts` 的 status 现算，永远自洽（total = 8）。
 */
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { listCanvases } from '../canvas/manifest.js'
import { fingerprintFile } from '../report/evidence-fingerprint.js'
import { shortSha } from '../report/claim-evidence.js'

/** 固定的产物顺序（前端按这个顺序渲染，不依赖后端对象键顺序）。 */
export const ARTIFACT_ORDER = Object.freeze([
  'report-plain', 'audit', 'wiki', 'canvas', 'knowledge', 'memory', 'intent', 'governance',
])

/** 单文件最多读取 256KB；超过只读前 256KB 并在 meta 里如实标注。 */
export const MAX_READ_BYTES = 256 * 1024
/** 一次目录扫描最多收 50 个匹配文件（避免超大目录拖垮请求）。 */
export const MAX_SCAN_FILES = 50
/** 目录条目计数上限（治理工作项等只数条目，不读内容）。 */
export const MAX_DIR_ENTRIES = 200

const MAX_WIKI_ITEMS = 15
const MAX_WIKI_DEPTH = 5
const MAX_CANVAS_ITEMS = 5
const MAX_INTENT_ITEMS = 10

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 目标路径（已 resolve）是否仍在 root 内（纯字面判断，不触碰磁盘）。 */
function insideRoot(root, target) {
  const rel = relative(resolve(root), resolve(target))
  if (rel === '') return true
  if (rel === '..') return false
  if (rel.startsWith(`..${sep}`)) return false
  if (isAbsolute(rel)) return false
  return true
}

/** 时间戳 → 可读字符串（UTC，避免测试机时区影响断言）。拿不到就说不知道。 */
export function formatTime(ms) {
  if (!Number.isFinite(ms)) return '（时间不可读）'
  try {
    return `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)} UTC`
  } catch {
    return '（时间不可读）'
  }
}

/** 把毫秒数/秒数/日期字符串解析成 ms；解析不了返回 null，不猜。 */
function parseTimeLike(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e12) return value
    if (value > 1e9) return value * 1000
    return null
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const ms = Date.parse(value.trim().replace(' ', 'T'))
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

/**
 * 读取文件前 `maxBytes` 字节（只读打开，不写盘）。
 * @param {string} path
 * @param {number} [maxBytes]
 * @returns {{ ok: true, text: string, truncated: boolean } | { ok: false, reason: string }}
 */
function readCapped(path, maxBytes = MAX_READ_BYTES) {
  let fd
  try {
    fd = openSync(path, 'r')
    const chunks = []
    let total = 0
    const buf = Buffer.alloc(Math.min(64 * 1024, maxBytes))
    while (total < maxBytes && buf.length > 0) {
      const want = Math.min(buf.length, maxBytes - total)
      const n = readSync(fd, buf, 0, want, null)
      if (n <= 0) break
      chunks.push(Buffer.from(buf.subarray(0, n)))
      total += n
    }
    let truncated = false
    if (total >= maxBytes) {
      // 多探一个字节判断是否还有剩余，决定是否标注"已截断"。
      const probe = Buffer.alloc(1)
      truncated = readSync(fd, probe, 0, 1, null) > 0
    }
    return { ok: true, text: Buffer.concat(chunks).toString('utf8'), truncated }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* 已关闭 */ }
    }
  }
}

/** 读取并解析 JSON（去掉可能存在的 BOM）。 */
function readJson(path) {
  const read = readCapped(path)
  if (!read.ok) return { ok: false, reason: read.reason }
  try {
    return { ok: true, value: JSON.parse(read.text.replace(/^\uFEFF/u, '')), truncated: read.truncated }
  } catch (error) {
    return {
      ok: false,
      reason: `不是合法 JSON：${String(error?.message ?? error)}`,
      ...(read.truncated ? { truncated: true } : {}),
    }
  }
}

/**
 * 探测 root 下某个固定位置的条目。
 * 返回 `exists:true` 仅当磁盘上确实存在且真实路径仍在项目根内。
 * 缺失（ENOENT/ENOTDIR）时 `error` 为空；读取异常/越界时带 `error`。
 */
function probeFile(ctx, segments) {
  const { root, realRoot } = ctx
  const path = resolve(root, ...segments)
  const rel = segments.join('/')
  if (!insideRoot(root, path)) {
    return { exists: false, isFile: false, isDir: false, path, rel, mtime: null, size: null, error: '路径越出项目根' }
  }
  let info
  try {
    info = statSync(path)
  } catch (error) {
    const code = error?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false, isFile: false, isDir: false, path, rel, mtime: null, size: null }
    }
    return { exists: false, isFile: false, isDir: false, path, rel, mtime: null, size: null, error: String(error?.message ?? error) }
  }
  let real
  try {
    real = realpathSync(path)
  } catch (error) {
    return { exists: false, isFile: false, isDir: false, path, rel, mtime: null, size: null, error: `无法解析真实路径：${String(error?.message ?? error)}` }
  }
  if (!insideRoot(realRoot, real)) {
    return { exists: false, isFile: false, isDir: false, path, rel, mtime: null, size: null, error: '真实路径跑出了项目根（疑似软链），已拒绝读取' }
  }
  const isFile = typeof info.isFile === 'function' ? info.isFile() === true : false
  const isDir = typeof info.isDirectory === 'function' ? info.isDirectory() === true : false
  return {
    exists: true,
    isFile,
    isDir,
    path,
    rel,
    mtime: Number.isFinite(info.mtimeMs) ? info.mtimeMs : null,
    size: Number.isFinite(info.size) ? info.size : null,
  }
}

/** 文件存在且可读（是普通文件，且探测无异常）。 */
const readable = probe => probe.exists === true && probe.isFile === true && !nonEmpty(probe.error)

/**
 * 探测结果的「有问题」说明：读失败/越界/存在但不是普通文件。真正不存在返回空串。
 * 状态派生据此区分「没有这个产物（missing）」与「有但读不了（partial）」。
 */
function probeProblem(probe) {
  if (!probe) return ''
  if (nonEmpty(probe.error)) return probe.error
  if (probe.exists === true && probe.isFile !== true) return '存在但不是普通文件'
  return ''
}

/**
 * 在 `root/<dirSegments>` 下按文件名正则找最新的普通文件。
 * 只列目录 + stat，不读文件内容；软链解析到项目根外的一律跳过。
 * 先对全部匹配项取 mtime，再按 mtime 降序截取前 limit 份——时间戳命名文件
 * 超过上限时也不会把最新的一份切掉。
 * @returns {{ found: any | null, all: any[], error?: string, truncated?: boolean }}
 */
function newestMatching(ctx, dirSegments, pattern, { limit = MAX_SCAN_FILES } = {}) {
  const { root, realRoot } = ctx
  const dir = resolve(root, ...dirSegments)
  const dirRel = dirSegments.join('/')
  if (!insideRoot(root, dir)) return { found: null, all: [], error: '目录越出项目根' }
  let names
  try {
    names = readdirSync(dir)
  } catch (error) {
    const code = error?.code
    if (code === 'ENOENT') return { found: null, all: [] }
    if (code === 'ENOTDIR') return { found: null, all: [], error: '路径存在但不是目录（同名文件占位）' }
    return { found: null, all: [], error: String(error?.message ?? error) }
  }
  const matched = []
  for (const name of names) {
    if (typeof name !== 'string' || !pattern.test(name)) continue
    matched.push(name)
  }
  matched.sort((a, b) => a.localeCompare(b))
  const all = []
  for (const name of matched) {
    const path = join(dir, name)
    let real
    try {
      real = realpathSync(path)
    } catch {
      continue
    }
    if (!insideRoot(realRoot, real)) continue
    let info
    try {
      info = statSync(real)
    } catch {
      continue
    }
    if (typeof info.isFile === 'function' && info.isFile() !== true) continue
    all.push({
      name,
      path: resolve(root, ...dirSegments, name),
      rel: `${dirRel}/${name}`,
      mtime: Number.isFinite(info.mtimeMs) ? info.mtimeMs : null,
      size: Number.isFinite(info.size) ? info.size : null,
    })
  }
  all.sort((a, b) => ((b.mtime ?? -1) - (a.mtime ?? -1)) || a.name.localeCompare(b.name))
  const truncated = all.length > limit
  const picked = all.slice(0, limit)
  return { found: picked[0] ?? null, all: picked, ...(truncated ? { truncated: true } : {}) }
}

/** 统一的产物对象形状：字段顺序与契约一致，省略未定义的可选字段。 */
function artifact(base) {
  const out = {
    id: base.id,
    title: base.title,
    summary: base.summary,
    status: base.status,
    source: base.source,
    coverage: base.coverage,
    updatedAt: Number.isFinite(base.updatedAt) ? base.updatedAt : null,
  }
  if (nonEmpty(base.path)) out.path = base.path
  if (nonEmpty(base.relativePath)) out.relativePath = base.relativePath
  if (Array.isArray(base.meta) && base.meta.length > 0) {
    out.meta = base.meta.filter(item => item && nonEmpty(item.label) && item.value !== undefined && item.value !== null)
      .map(item => ({ label: String(item.label), value: String(item.value) }))
  }
  if (Array.isArray(base.items)) {
    out.items = base.items.filter(item => item && nonEmpty(item.label)).map((item) => {
      const entry = { label: String(item.label), value: String(item.value ?? '') }
      if (nonEmpty(item.path)) entry.path = item.path
      if (item.status === 'ready' || item.status === 'partial' || item.status === 'missing') entry.status = item.status
      return entry
    })
  }
  out.actions = Array.isArray(base.actions) ? base.actions : []
  return out
}

/* ------------------------------------------------------------------ *
 * 1) report-plain 人话报告
 * ------------------------------------------------------------------ */
function collectReportPlain(ctx) {
  const html = probeFile(ctx, ['.coderef', 'report', 'plain', 'index.html'])
  const md = probeFile(ctx, ['.coderef', 'report', 'plain', 'index.md'])
  const htmlOk = readable(html)
  const mdOk = readable(md)
  // 评估台（五 Tab 技术深挖页，产品 F 轨 / UX U 轨结论在其中）：文件在才给「打开评估台」，
  // 不在就不给打开按钮，绝不指向不存在的页面。
  const evalHtml = probeFile(ctx, ['.coderef', 'report', 'html', 'index.html'])
  const evalOk = readable(evalHtml)
  const evalActions = evalOk ? [{ label: '打开评估台', type: 'open', path: evalHtml.path }] : []
  const askRefresh = {
    label: '刷新一次人话报告',
    type: 'ask',
    prompt: '请刷新一次人话报告（coderef_report），然后用人话告诉我项目现在的状况。',
  }
  const askGenerate = {
    label: '生成一次人话报告',
    type: 'ask',
    prompt: '请为这个项目生成一次人话报告（coderef_report），生成后告诉我结果。',
  }
  if (htmlOk) {
    const meta = [{ label: '更新时间', value: formatTime(html.mtime) }]
    if (Number.isFinite(html.size)) meta.push({ label: '大小', value: `${html.size} 字节` })
    if (mdOk) meta.push({ label: 'Markdown 版', value: `.coderef/report/plain/index.md（${formatTime(md.mtime)}）` })
    return artifact({
      id: 'report-plain',
      title: '人话报告',
      summary: '人话报告已生成，可以直接打开看项目现在的状况。',
      status: 'ready',
      source: 'deterministic',
      coverage: 'full',
      updatedAt: html.mtime,
      path: html.path,
      relativePath: html.rel,
      meta,
      actions: [
        { label: '打开完整报告', type: 'open', path: html.path },
        ...evalActions,
        askRefresh,
      ],
    })
  }
  if (mdOk) {
    return artifact({
      id: 'report-plain',
      title: '人话报告',
      summary: '只有 Markdown 版人话报告（index.md），HTML 页面还没生成；刷新一次即可补上。',
      status: 'partial',
      source: 'deterministic',
      coverage: 'partial',
      updatedAt: md.mtime,
      path: md.path,
      relativePath: md.rel,
      meta: [{ label: '更新时间', value: formatTime(md.mtime) }],
      actions: [...evalActions, askRefresh],
    })
  }
  const notes = []
  const htmlProblem = probeProblem(html)
  const mdProblem = probeProblem(md)
  if (htmlProblem.length > 0) notes.push(`index.html：${htmlProblem}`)
  if (mdProblem.length > 0) notes.push(`index.md：${mdProblem}`)
  const broken = notes.length > 0
  // 存在但读不了/不是普通文件 → partial，不能说成「还没有生成」。
  return artifact({
    id: 'report-plain',
    title: '人话报告',
    summary: broken
      ? `人话报告文件存在但读不了（${notes.join('；')}），无法确认内容。`
      : '还没有生成人话报告（.coderef/report/plain/index.html 不存在）；可以让 AI 生成一次。',
    status: broken ? 'partial' : 'missing',
    source: 'deterministic',
    coverage: broken ? 'partial' : 'none',
    updatedAt: null,
    ...(broken ? { meta: notes.map((note, index) => ({ label: `读取异常${index + 1}`, value: note })) } : {}),
    actions: [...evalActions, askGenerate],
  })
}

/* ------------------------------------------------------------------ *
 * 2) audit 审计发现
 * ------------------------------------------------------------------ */
const HIGH_LEVELS = new Set(['critical', 'blocker', 'high'])
const MEDIUM_LEVELS = new Set(['medium', 'moderate', 'warning', 'warn'])
const LOW_LEVELS = new Set(['low', 'minor'])
const INFO_LEVELS = new Set(['info', 'informational', 'note', 'suggestion', 'advice'])

/** 按真实 severity/tier/level 字段统计；认不出的级别单独记 unknown，不硬塞。 */
function tallyFindings(list) {
  const counts = { total: list.length, high: 0, medium: 0, low: 0, info: 0, unknown: 0 }
  for (const finding of list) {
    if (!isObject(finding)) {
      counts.unknown += 1
      continue
    }
    const raw = String(finding.severity ?? finding.tier ?? finding.level ?? '').trim().toLowerCase()
    if (HIGH_LEVELS.has(raw)) counts.high += 1
    else if (MEDIUM_LEVELS.has(raw)) counts.medium += 1
    else if (LOW_LEVELS.has(raw)) counts.low += 1
    else if (INFO_LEVELS.has(raw)) counts.info += 1
    else counts.unknown += 1
  }
  return counts
}

function collectAudit(ctx) {
  const newest = newestMatching(ctx, ['.coderef'], /^audit_findings_.*\.json$/)
  const scorecard = probeFile(ctx, ['.coderef', 'scorecard.json'])
  const scorecardOk = readable(scorecard)
  const reportHtml = probeFile(ctx, ['.coderef', 'report', 'html', 'index.html'])
  const reportOk = readable(reportHtml)
  const ask = {
    label: '现在重查一遍',
    type: 'ask',
    prompt: '请为这个项目跑一次完整审计（coderef_audit），然后用一句话总结结果。',
  }
  const reportActions = reportOk ? [{ label: '打开完整审计报告', type: 'open', path: reportHtml.path }] : []

  if (newest.found === null) {
    if (nonEmpty(newest.error)) {
      return artifact({
        id: 'audit',
        title: '审计发现',
        summary: `读不到 .coderef 目录（${newest.error}），无法确认有没有审计产物。`,
        status: 'partial',
        source: 'deterministic',
        coverage: 'partial',
        updatedAt: null,
        meta: [{ label: '读取失败', value: newest.error }],
        actions: [...reportActions, ask],
      })
    }
    return artifact({
      id: 'audit',
      title: '审计发现',
      summary: '还没有审计产物（.coderef/audit_findings_*.json 不存在）；可以让 AI 现在跑一次完整审计。',
      status: 'missing',
      source: 'deterministic',
      coverage: 'none',
      updatedAt: null,
      ...(scorecardOk
        ? { meta: [{ label: '记分卡', value: `.coderef/scorecard.json 存在（${formatTime(scorecard.mtime)}），但还没有审计发现文件` }] }
        : {}),
      actions: [...reportActions, ask],
    })
  }

  const file = newest.found
  const baseMeta = [
    { label: '文件', value: file.rel },
    { label: '更新时间', value: formatTime(file.mtime) },
  ]
  if (scorecardOk) baseMeta.push({ label: '记分卡', value: `.coderef/scorecard.json（${formatTime(scorecard.mtime)}）` })
  const actions = [...reportActions, ask]
  const read = readCapped(file.path)
  if (!read.ok) {
    return artifact({
      id: 'audit',
      title: '审计发现',
      summary: `审计文件 ${file.name} 存在但读不出来（${read.reason}），发现数量读不出。`,
      status: 'partial',
      source: 'deterministic',
      coverage: 'partial',
      updatedAt: file.mtime,
      path: file.path,
      relativePath: file.rel,
      meta: [...baseMeta, { label: '读取失败', value: read.reason }],
      actions,
    })
  }
  let parsed
  try {
    parsed = JSON.parse(read.text.replace(/^\uFEFF/u, ''))
  } catch (error) {
    if (read.truncated) {
      // 不是文件坏了：是超过了单次读取上限，只读了前 256KB，不能谎称「不是合法 JSON」。
      const note = `文件超过 ${MAX_READ_BYTES} 字节，仅读取前 ${MAX_READ_BYTES} 字节，截断处之后的内容没读到`
      return artifact({
        id: 'audit',
        title: '审计发现',
        summary: `审计文件 ${file.name} 过大（${note}），无法完整解析与统计发现数量。`,
        status: 'partial',
        source: 'deterministic',
        coverage: 'partial',
        updatedAt: file.mtime,
        path: file.path,
        relativePath: file.rel,
        meta: [...baseMeta, { label: '读取', value: note }],
        actions,
      })
    }
    const reason = `不是合法 JSON：${String(error?.message ?? error)}`
    return artifact({
      id: 'audit',
      title: '审计发现',
      summary: `审计文件 ${file.name} 存在但解析失败（${reason}），发现数量读不出。`,
      status: 'partial',
      source: 'deterministic',
      coverage: 'partial',
      updatedAt: file.mtime,
      path: file.path,
      relativePath: file.rel,
      meta: [...baseMeta, { label: '解析', value: `失败：${reason}` }, ...(read.truncated ? [{ label: '读取', value: `文件超过 ${MAX_READ_BYTES} 字节，仅读取前 ${MAX_READ_BYTES} 字节` }] : [])],
      actions,
    })
  }
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.findings) ? parsed.findings : null)
  if (list === null) {
    return artifact({
      id: 'audit',
      title: '审计发现',
      summary: `审计文件 ${file.name} 存在，但里面找不到 findings 列表，计数读不出。`,
      status: 'partial',
      source: 'deterministic',
      coverage: 'partial',
      updatedAt: file.mtime,
      path: file.path,
      relativePath: file.rel,
      meta: [...baseMeta, { label: '解析', value: '文件里既不是发现数组，也没有 findings 数组' }],
      actions,
    })
  }
  const counts = tallyFindings(list)
  const meta = [
    { label: '发现总数', value: String(counts.total) },
    { label: '高危', value: String(counts.high) },
    { label: '中危', value: String(counts.medium) },
    { label: '低危', value: String(counts.low) },
    { label: '提示', value: String(counts.info) },
  ]
  if (counts.unknown > 0) meta.push({ label: '未标注级别', value: String(counts.unknown) })
  meta.push({ label: '文件', value: file.rel }, { label: '更新时间', value: formatTime(file.mtime) })
  if (scorecardOk) meta.push({ label: '记分卡', value: `.coderef/scorecard.json（${formatTime(scorecard.mtime)}）` })
  if (read.truncated) meta.push({ label: '读取', value: `文件超过 ${MAX_READ_BYTES} 字节，仅读取前 ${MAX_READ_BYTES} 字节` })
  return artifact({
    id: 'audit',
    title: '审计发现',
    summary: read.truncated
      ? `审计文件 ${file.name} 超过 ${MAX_READ_BYTES} 字节，仅读取前 ${MAX_READ_BYTES} 字节；已读到的部分统计为 ${counts.total} 条发现（高危 ${counts.high}、中危 ${counts.medium}、低危 ${counts.low}、提示 ${counts.info}${counts.unknown > 0 ? `、未标注级别 ${counts.unknown}` : ''}），不是完整数字。`
      : `最近一次审计（${formatTime(file.mtime)}）共 ${counts.total} 条发现：高危 ${counts.high}、中危 ${counts.medium}、低危 ${counts.low}、提示 ${counts.info}${counts.unknown > 0 ? `、未标注级别 ${counts.unknown}` : ''}。`,
    status: read.truncated ? 'partial' : 'ready',
    source: 'deterministic',
    coverage: read.truncated ? 'partial' : 'full',
    updatedAt: file.mtime,
    path: file.path,
    relativePath: file.rel,
    meta,
    actions,
  })
}

/* ------------------------------------------------------------------ *
 * 3) wiki Wiki 文档（docs/wiki/）
 * ------------------------------------------------------------------ */
/** 遍历预算：单次枚举最多处理的目录项数量（含目录与文件），防大树拖垮请求。 */
const MAX_WALK_ENTRIES = 500

/** 递归枚举 markdown（有上限、跳过隐藏目录/文件、软链跑出根跳过）。 */
function walkMarkdown(ctx, startSegments, { maxFiles = MAX_SCAN_FILES, maxDepth = 5, maxEntries = MAX_WALK_ENTRIES } = {}) {
  const { root, realRoot } = ctx
  const base = resolve(root, ...startSegments)
  if (!insideRoot(root, base)) return { files: [], truncated: false, errors: 1, missing: true }
  let baseReal
  try {
    baseReal = realpathSync(base)
  } catch (error) {
    const code = error?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { files: [], truncated: false, errors: 0, missing: true }
    return { files: [], truncated: false, errors: 1, missing: false }
  }
  if (!insideRoot(realRoot, baseReal)) return { files: [], truncated: false, errors: 1, missing: true }
  const out = []
  let truncated = false
  let truncatedByDepth = false
  let truncatedByBudget = false
  let errors = 0
  // 真实路径去重：内部软链目录不重复展开（避免指数级重复遍历）。
  const seenDirs = new Set([baseReal])
  let budget = maxEntries
  let exhausted = false
  const stack = [{ dir: base, rel: '', depth: 0 }]
  while (stack.length > 0 && !exhausted) {
    const cur = stack.pop()
    let entries
    try {
      entries = readdirSync(cur.dir, { withFileTypes: true })
    } catch {
      errors += 1
      continue
    }
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name)))
    for (const entry of entries) {
      if (budget <= 0) {
        truncated = true
        truncatedByBudget = true
        exhausted = true
        break
      }
      budget -= 1
      if (String(entry.name).startsWith('.')) continue
      const childRel = cur.rel.length > 0 ? `${cur.rel}/${entry.name}` : String(entry.name)
      const full = join(cur.dir, entry.name)
      let isDir = entry.isDirectory() === true
      let isFile = entry.isFile() === true
      if (entry.isSymbolicLink() === true) {
        try {
          const real = realpathSync(full)
          if (!insideRoot(realRoot, real)) continue
          const st = statSync(real)
          isDir = st.isDirectory() === true
          isFile = st.isFile() === true
        } catch {
          continue
        }
      }
      if (isDir) {
        let realDir
        try {
          realDir = realpathSync(full)
        } catch {
          errors += 1
          continue
        }
        if (!insideRoot(realRoot, realDir) || seenDirs.has(realDir)) continue
        if (cur.depth >= maxDepth) {
          // 深度上限挡住了目录：不知道里面有没有文档，如实标截断而不是沉默跳过。
          truncated = true
          truncatedByDepth = true
          continue
        }
        seenDirs.add(realDir)
        stack.push({ dir: full, rel: childRel, depth: cur.depth + 1 })
        continue
      }
      if (!isFile || !/\.md$/i.test(String(entry.name))) continue
      if (out.length >= maxFiles) {
        truncated = true
        continue
      }
      let info
      try {
        info = statSync(full)
      } catch {
        errors += 1
        continue
      }
      out.push({
        name: String(entry.name),
        rel: childRel,
        abs: resolve(root, ...startSegments, ...childRel.split('/')),
        mtime: Number.isFinite(info.mtimeMs) ? info.mtimeMs : null,
        size: Number.isFinite(info.size) ? info.size : null,
      })
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel))
  return {
    files: out,
    truncated,
    truncatedByDepth,
    truncatedByBudget,
    errors,
    missing: false,
  }
}

function firstPresent(obj, keys) {
  if (!isObject(obj)) return undefined
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return { key, value: obj[key] }
  }
  return undefined
}

function collectWiki(ctx) {
  const walk = walkMarkdown(ctx, ['docs', 'wiki'], { maxDepth: MAX_WIKI_DEPTH })
  const indexMd = walk.files.find(item => item.rel.toLowerCase() === 'wiki_index.md') ?? null
  const updateFile = probeFile(ctx, ['docs', 'wiki', '.last-update.json'])
  const updateOk = readable(updateFile)

  let updateMeta = null
  let recordUpdatedAt = null
  let recordDocCount = null
  let updateBad = false
  if (!updateOk) {
    const problem = probeProblem(updateFile)
    if (problem.length > 0) {
      updateBad = true
      updateMeta = { label: '.last-update.json', value: `存在但读不出：${problem}` }
    }
  } else {
    const parsed = readJson(updateFile.path)
    if (parsed.ok) {
      const data = parsed.value
      const countHit = firstPresent(data, ['docCount', 'documentCount', 'document_count', 'count'])
      if (countHit !== undefined) {
        if (typeof countHit.value === 'number' && Number.isFinite(countHit.value)) recordDocCount = countHit.value
        else if (Array.isArray(countHit.value)) recordDocCount = countHit.value.length
      } else {
        const docsHit = firstPresent(data, ['documents', 'docs'])
        if (docsHit !== undefined && Array.isArray(docsHit.value)) recordDocCount = docsHit.value.length
      }
      const timeHit = firstPresent(data, ['updatedAt', 'updated_at', 'lastUpdate', 'last_update', 'time', 'generatedAt'])
      if (timeHit !== undefined) recordUpdatedAt = parseTimeLike(timeHit.value)
      const bits = []
      if (recordDocCount !== null) bits.push(`记录文档数 ${recordDocCount}`)
      const timeRaw = timeHit === undefined ? '' : (typeof timeHit.value === 'string' ? timeHit.value.trim() : String(timeHit.value))
      if (nonEmpty(timeRaw)) bits.push(`记录更新时间 ${timeRaw}`)
      updateMeta = { label: '.last-update.json', value: bits.length > 0 ? bits.join(' · ') : '已读取（没有可识别的 docCount/updatedAt 字段）' }
    } else {
      updateBad = true
      updateMeta = { label: '.last-update.json', value: `存在但读不出：${parsed.reason}` }
    }
  }

  const ask = {
    label: '生成或更新 Wiki',
    type: 'ask',
    prompt: '请为这个项目生成或更新 Wiki 文档（coderef_docs），完成后告诉我生成了哪些文档。',
  }

  if (indexMd === null && walk.files.length === 0) {
    if (walk.errors > 0) {
      return artifact({
        id: 'wiki',
        title: 'Wiki 文档',
        summary: 'docs/wiki 目录存在但读不了，无法确认有没有 Wiki 文档。',
        status: 'partial',
        source: 'model',
        coverage: 'partial',
        updatedAt: updateOk ? updateFile.mtime : null,
        meta: [{ label: '读取失败', value: 'docs/wiki 目录或子目录不可读' }, ...(updateMeta ? [updateMeta] : [])],
        items: [],
        actions: [ask],
      })
    }
    return artifact({
      id: 'wiki',
      title: 'Wiki 文档',
      summary: '还没有生成 Wiki 文档（docs/wiki/ 下没有 .md 文件，也没有 WIKI_INDEX.md）。',
      status: 'missing',
      source: 'model',
      coverage: 'none',
      updatedAt: null,
      items: [],
      actions: [ask],
    })
  }

  const items = walk.files.slice(0, MAX_WIKI_ITEMS).map((file) => {
    const parts = [file.size === null ? '' : formatSize(file.size), file.mtime === null ? '' : formatTime(file.mtime)].filter(nonEmpty)
    return {
      label: file.rel,
      value: parts.length > 0 ? parts.join(' · ') : 'Markdown 文档',
      path: file.abs,
      status: 'ready',
    }
  })
  const newest = walk.files.reduce((best, cur) => {
    if (best === null) return cur
    return (cur.mtime ?? -1) > (best.mtime ?? -1) ? cur : best
  }, null)
  const updatedAt = Math.max(
    ...walk.files.map(file => file.mtime ?? -1),
    indexMd?.mtime ?? -1,
    recordUpdatedAt ?? -1,
    -1,
  )
  const updated = Number.isFinite(updatedAt) && updatedAt >= 0 ? updatedAt : null
  const meta = [{ label: '文档数', value: String(walk.files.length) }]
  if (recordDocCount !== null && recordDocCount !== walk.files.length) {
    meta.push({ label: '记录文档数（与目录实际数量不同）', value: String(recordDocCount) })
  }
  if (updated !== null) meta.push({ label: '最后更新', value: formatTime(updated) })
  meta.push({ label: '索引文件', value: indexMd === null ? '没有 WIKI_INDEX.md' : `WIKI_INDEX.md（${formatTime(indexMd.mtime)}）` })
  if (walk.truncated) {
    const why = []
    if (walk.truncatedByDepth) why.push(`目录深度超过 ${MAX_WIKI_DEPTH} 层`)
    if (walk.truncatedByBudget) why.push(`目录项超过 ${MAX_WALK_ENTRIES} 个`)
    if (why.length === 0) why.push(`只扫描前 ${MAX_SCAN_FILES} 篇 .md`)
    meta.push({ label: '枚举上限', value: `${why.join('、')}，后续未纳入统计` })
  }
  if (walk.files.length > MAX_WIKI_ITEMS) meta.push({ label: '列表截断', value: `共 ${walk.files.length} 篇，仅列出前 ${MAX_WIKI_ITEMS} 篇` })
  if (walk.errors > 0) meta.push({ label: '读取异常', value: `${walk.errors} 个子目录/文件不可读，已跳过` })
  if (updateMeta) meta.push(updateMeta)

  const truncated = walk.truncated || walk.errors > 0 || updateBad
  const actions = []
  if (indexMd !== null) actions.push({ label: '打开 Wiki 索引', type: 'open', path: indexMd.abs })
  actions.push(ask)
  return artifact({
    id: 'wiki',
    title: 'Wiki 文档',
    summary: `docs/wiki/ 下已有 ${walk.files.length} 篇 Wiki 文档${indexMd !== null ? '，带 WIKI_INDEX.md 索引' : '（没有 WIKI_INDEX.md）'}${walk.truncated ? '（受枚举上限限制，后续文档未纳入统计）' : ''}${walk.errors > 0 ? `，有 ${walk.errors} 处不可读` : ''}${updateBad ? '，.last-update.json 读不出' : ''}。${truncated ? '有读取失败/截断，统计不完整，详见 meta。' : ''}`,
    status: truncated ? 'partial' : 'ready',
    source: 'model',
    coverage: truncated ? 'partial' : 'full',
    updatedAt: updated,
    ...(indexMd !== null
      ? { path: indexMd.abs, relativePath: ['docs', 'wiki', ...indexMd.rel.split('/')].join('/') }
      : (newest !== null ? { path: newest.abs, relativePath: ['docs', 'wiki', ...newest.rel.split('/')].join('/') } : {})),
    meta,
    items,
    actions,
  })
}

/** 字节数 → 人读大小（只做显示）。 */
function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/* ------------------------------------------------------------------ *
 * 4) canvas 画布（与画布列表同一目录、同一扫描实现）
 * ------------------------------------------------------------------ */
const CANVAS_FORMAT_LABEL = { board: '业务画布', flow: '流程图', arch: '架构视图' }

function collectCanvas(ctx) {
  const { root } = ctx
  const ask = {
    label: '画一张业务画布',
    type: 'ask',
    prompt: '请为这个项目画一张业务画布（调用 coderef_canvas_board），生成到 .coderef/canvas/ 并告诉我结果。',
  }
  const tabAction = { label: '查看画布列表', type: 'tab', target: 'canvas' }
  let result
  try {
    result = listCanvases({ projectRoot: root })
  } catch (error) {
    return artifact({
      id: 'canvas',
      title: '画布',
      summary: `画布目录读取异常：${String(error?.message ?? error)}`,
      status: 'partial',
      source: 'deterministic',
      coverage: 'partial',
      updatedAt: null,
      meta: [{ label: '读取失败', value: String(error?.message ?? error) }],
      items: [],
      actions: [tabAction, ask],
    })
  }
  if (result?.ok !== true) {
    return artifact({
      id: 'canvas',
      title: '画布',
      summary: `画布目录读取失败：${String(result?.reason ?? '未知原因')}`,
      status: 'partial',
      source: 'deterministic',
      coverage: 'partial',
      updatedAt: null,
      meta: [{ label: '读取失败', value: String(result?.reason ?? '未知原因') }],
      items: [],
      actions: [tabAction, ask],
    })
  }
  const files = Array.isArray(result.files) ? result.files.slice() : []
  if (files.length === 0) {
    return artifact({
      id: 'canvas',
      title: '画布',
      summary: '还没有生成过画布（.coderef/canvas/ 下没有 .html 文件）；可以让 AI 画一张业务画布。',
      status: 'missing',
      source: 'deterministic',
      coverage: 'none',
      updatedAt: null,
      items: [],
      actions: [tabAction, ask],
    })
  }
  files.sort((a, b) => ((b.mtime ?? -1) - (a.mtime ?? -1)) || String(a.file).localeCompare(String(b.file)))
  const latest = files[0]
  const latestAbs = resolve(latest.path ?? join(root, '.coderef', 'canvas', latest.file))
  const inside = insideRoot(root, latestAbs)
  const meta = [
    { label: '画布份数', value: String(files.length) },
    { label: '最新', value: `${latest.file}（${formatTime(latest.mtime)}）` },
  ]
  if (files.length > MAX_CANVAS_ITEMS) meta.push({ label: '列表截断', value: `共 ${files.length} 份，仅列出最新 ${MAX_CANVAS_ITEMS} 份` })
  const items = files.slice(0, MAX_CANVAS_ITEMS).map((item) => {
    const abs = resolve(item.path ?? join(root, '.coderef', 'canvas', item.file))
    const formatLabel = CANVAS_FORMAT_LABEL[item.format] ?? '画布'
    const title = nonEmpty(item.title) ? item.title : formatLabel
    return {
      label: String(item.file),
      value: `${title} · ${formatTime(item.mtime)}`,
      ...(insideRoot(root, abs) ? { path: abs } : {}),
      status: item.parseOk === false ? 'partial' : 'ready',
    }
  })
  const actions = [tabAction]
  if (inside) actions.push({ label: '打开最新画布', type: 'open', path: latestAbs })
  return artifact({
    id: 'canvas',
    title: '画布',
    summary: `已有 ${files.length} 份画布，最新一份是 ${latest.file}（${formatTime(latest.mtime)}）${latest.parseOk === false ? '；最新这份的嵌入数据读不出，只能原样打开' : ''}。`,
    status: 'ready',
    source: 'deterministic',
    coverage: 'full',
    updatedAt: latest.mtime ?? null,
    ...(inside ? { path: latestAbs, relativePath: `.coderef/canvas/${latest.file}` } : {}),
    meta,
    items,
    actions,
  })
}

/* ------------------------------------------------------------------ *
 * 5) knowledge 知识图谱与架构
 * ------------------------------------------------------------------ */
function identityMeta(parsed) {
  const out = []
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.identity) ? parsed.identity : null)
  if (list !== null) {
    out.push({ label: '架构身份条目', value: String(list.length) })
    const verdicts = new Map()
    for (const item of list) {
      if (!isObject(item) || !nonEmpty(item.verdict)) continue
      const key = String(item.verdict).trim()
      verdicts.set(key, (verdicts.get(key) ?? 0) + 1)
    }
    if (verdicts.size > 0) {
      out.push({ label: '身份结论', value: [...verdicts.entries()].map(([key, count]) => `${key} ${count}`).join('、') })
    }
  }
  if (isObject(parsed)) {
    for (const key of ['modules', 'roles', 'unknown']) {
      const value = parsed[key]
      if (Array.isArray(value)) out.push({ label: key, value: String(value.length) })
      else if (typeof value === 'number' && Number.isFinite(value)) out.push({ label: key, value: String(value) })
      else if (nonEmpty(value)) out.push({ label: key, value: String(value).trim() })
    }
  }
  return out
}

function collectKnowledge(ctx) {
  const identity = probeFile(ctx, ['.coderef', 'arch', 'identity.json'])
  const identityOk = readable(identity)
  const kg = newestMatching(ctx, ['.coderef', 'index'], /^coderef_kg_.*\.db$/)
  const archHtml = newestMatching(ctx, ['.coderef'], /^arch_.*\.html$/)
  const archPages = archHtml.all.filter(item => !item.name.startsWith('arch_canvas_'))
  const archPageLatest = archPages.length > 0 ? archPages[0] : null
  const archCanvasLatest = archHtml.all.find(item => item.name.startsWith('arch_canvas_')) ?? null
  const overview = probeFile(ctx, ['.coderef', 'project_overview.html'])
  const overviewOk = readable(overview)

  const ask = {
    label: '重新构建架构与身份',
    type: 'ask',
    prompt: '请为这个项目构建知识图谱与架构身份（运行 coderef_audit 与 coderef_arch_identity），然后用一句话说明结果。',
  }

  const htmlCandidates = [
    archPageLatest ? { label: '架构页面', path: archPageLatest.path, rel: archPageLatest.rel, mtime: archPageLatest.mtime } : null,
    archCanvasLatest ? { label: '架构画布', path: archCanvasLatest.path, rel: archCanvasLatest.rel, mtime: archCanvasLatest.mtime } : null,
    overviewOk ? { label: '项目总览', path: overview.path, rel: overview.rel, mtime: overview.mtime } : null,
  ].filter(Boolean)
  htmlCandidates.sort((a, b) => ((b.mtime ?? -1) - (a.mtime ?? -1)) || a.rel.localeCompare(b.rel))
  const newestHtml = htmlCandidates[0] ?? null

  const found = []
  if (identityOk) found.push('架构身份')
  if (kg.found !== null) found.push('知识图谱库')
  if (archPageLatest !== null) found.push('架构页面')
  if (archCanvasLatest !== null) found.push('架构画布')
  if (overviewOk) found.push('项目总览')

  // 问题清单：存在但读不了/解析失败/越界/不是普通文件（真正不存在的缺席不算问题）。
  const issues = []
  if (!identityOk) {
    const problem = probeProblem(identity)
    if (problem.length > 0) issues.push(`identity.json：${problem}`)
  }
  if (nonEmpty(kg.error)) issues.push(`.coderef/index：${kg.error}`)
  if (nonEmpty(archHtml.error)) issues.push(`.coderef/arch_*.html：${archHtml.error}`)
  if (!overviewOk) {
    const problem = probeProblem(overview)
    if (problem.length > 0) issues.push(`project_overview.html：${problem}`)
  }

  if (found.length === 0) {
    const broken = issues.length > 0
    return artifact({
      id: 'knowledge',
      title: '知识图谱与架构',
      summary: broken
        ? `知识图谱与架构产物存在但读不了（${issues.join('；')}）。`
        : '还没有生成知识图谱与架构产物（.coderef/arch/identity.json、.coderef/index/coderef_kg_*.db、.coderef/arch_*.html、project_overview.html 都不存在）。',
      status: broken ? 'partial' : 'missing',
      source: 'deterministic',
      coverage: broken ? 'partial' : 'none',
      updatedAt: null,
      ...(broken ? { meta: issues.map((note, index) => ({ label: `读取异常${index + 1}`, value: note })) } : {}),
      items: [],
      actions: [ask],
    })
  }

  const meta = []
  const items = []
  const times = []
  if (identityOk) {
    times.push(identity.mtime)
    let identityDetail = `已生成（${formatTime(identity.mtime)}）`
    const parsed = readJson(identity.path)
    const identityParsedOk = parsed.ok
    if (parsed.ok) {
      const extra = identityMeta(parsed.value)
      if (extra.length > 0) meta.push(...extra)
    } else {
      identityDetail += `；解析失败：${parsed.reason}`
      meta.push({ label: '架构身份解析', value: `文件存在但解析失败：${parsed.reason}` })
      issues.push(`identity.json：解析失败（${parsed.reason}）`)
    }
    meta.unshift({ label: '架构身份', value: identityDetail })
    items.push({
      label: '架构身份',
      value: `.coderef/arch/identity.json · ${formatTime(identity.mtime)}${identityParsedOk ? '' : ' · 解析失败'}`,
      path: identity.path,
      status: identityParsedOk ? 'ready' : 'partial',
    })
  } else {
    meta.push({ label: '架构身份', value: nonEmpty(identity.error) ? `读取异常：${identity.error}` : (identity.exists ? '存在但不是普通文件' : '未生成') })
  }
  if (kg.found !== null) {
    times.push(kg.found.mtime)
    meta.push({ label: '知识图谱库', value: `${kg.found.name}（${formatTime(kg.found.mtime)}）` })
    items.push({ label: '知识图谱库', value: kg.found.rel, path: kg.found.path, status: 'ready' })
  } else {
    meta.push({ label: '知识图谱库', value: kg.error ? `读取异常：${kg.error}` : '未生成' })
  }
  if (archPageLatest !== null) {
    times.push(archPageLatest.mtime)
    meta.push({ label: '架构页面', value: `${archPageLatest.name}（${formatTime(archPageLatest.mtime)}）` })
    items.push({ label: '架构页面', value: archPageLatest.rel, path: archPageLatest.path, status: 'ready' })
  }
  if (archCanvasLatest !== null) {
    times.push(archCanvasLatest.mtime)
    meta.push({ label: '架构画布', value: `${archCanvasLatest.name}（${formatTime(archCanvasLatest.mtime)}）` })
    items.push({ label: '架构画布', value: archCanvasLatest.rel, path: archCanvasLatest.path, status: 'ready' })
  }
  if (overviewOk) {
    times.push(overview.mtime)
    meta.push({ label: '项目总览', value: `project_overview.html（${formatTime(overview.mtime)}）` })
    items.push({ label: '项目总览', value: overview.rel, path: overview.path, status: 'ready' })
  }
  if (!overviewOk && nonEmpty(probeProblem(overview))) {
    meta.push({ label: '项目总览', value: `读取异常：${probeProblem(overview)}` })
  }
  const updatedAt = times.filter(Number.isFinite).reduce((max, value) => (value > max ? value : max), -Infinity)
  const actions = []
  if (newestHtml !== null) actions.push({ label: '打开架构视图', type: 'open', path: newestHtml.path })
  actions.push(ask)
  const primary = newestHtml ?? (identityOk ? { path: identity.path, rel: identity.rel } : (kg.found ?? null))
  const degraded = issues.length > 0 || items.some(item => item.status === 'partial')
  return artifact({
    id: 'knowledge',
    title: '知识图谱与架构',
    summary: `已生成：${found.join('、')}。${degraded ? `部分产物读不了或解析失败（${issues.join('；') || '见列表'}），详见 meta。` : ''}`,
    status: degraded ? 'partial' : 'ready',
    source: 'deterministic',
    coverage: degraded ? 'partial' : 'full',
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
    ...(primary !== null ? { path: primary.path, relativePath: primary.rel } : {}),
    meta,
    items,
    actions,
  })
}

/* ------------------------------------------------------------------ *
 * 6) memory 操作记忆与梦
 * ------------------------------------------------------------------ */
function collectMemory(ctx) {
  const episodes = probeFile(ctx, ['.coderef', 'dsh', 'memory-episodes.jsonl'])
  const episodesOk = readable(episodes)
  const dream = probeFile(ctx, ['.coderef', 'dream', 'DREAM.md'])
  const dreamOk = readable(dream)
  const memoryMd = probeFile(ctx, ['.coderef', 'dream', 'MEMORY.md'])
  const memoryMdOk = readable(memoryMd)

  const ask = {
    label: '取回操作记忆',
    type: 'ask',
    prompt: '请取回这个项目的操作记忆（coderef_operation_memory action="recover"），然后用人话说你注意到什么。',
  }

  const meta = []
  const items = []
  const times = []
  const issues = []
  let episodesReadable = true
  let episodesPartial = false
  let episodeSummary = ''
  if (episodesOk) {
    times.push(episodes.mtime)
    const read = readCapped(episodes.path)
    if (!read.ok) {
      episodesReadable = false
      episodesPartial = true
      meta.push({ label: '操作记忆', value: `文件存在但读不出：${read.reason}` })
      episodeSummary = `操作记忆文件存在但读不出（${read.reason}）`
    } else {
      const lines = read.text.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0)
      if (lines.length === 0) {
        meta.push({ label: '操作记忆条数', value: '0（文件为空）' })
        episodeSummary = '操作记忆文件为空（0 条）'
      } else {
        let valid = 0
        let invalid = 0
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line)
            if (isObject(parsed)) valid += 1
            else invalid += 1
          } catch {
            invalid += 1
          }
        }
        if (valid === 0) {
          episodesReadable = false
          episodesPartial = true
          meta.push({ label: '操作记忆', value: `文件存在，但 ${lines.length} 行都解析不出 JSON 记录` })
          episodeSummary = `操作记忆文件存在，但 ${lines.length} 行都解析不出 JSON 记录`
        } else {
          const note = read.truncated ? `仅统计前 ${MAX_READ_BYTES} 字节` : ''
          meta.push({ label: '操作记忆条数', value: `${valid}${note ? `（${note}）` : ''}` })
          // 混入坏行或读到上限被截断：条目数不完整，如实标 partial，不冒充满分。
          if (invalid > 0) {
            episodesPartial = true
            meta.push({ label: '读不出的行', value: `${invalid} 行${read.truncated ? '（可能被截断）' : ''}` })
          }
          if (read.truncated) episodesPartial = true
          episodeSummary = `操作记忆 ${valid} 条${invalid > 0 ? `（另有 ${invalid} 行读不出）` : ''}${read.truncated ? `（仅统计前 ${MAX_READ_BYTES} 字节，可能不完整）` : ''}`
        }
      }
    }
    items.push({
      label: '操作记忆（memory-episodes.jsonl）',
      value: `${formatSize(episodes.size) || '文件'} · ${formatTime(episodes.mtime)}`.replace(/^ · /u, ''),
      path: episodes.path,
      status: episodesReadable && !episodesPartial ? 'ready' : 'partial',
    })
  } else {
    const problem = probeProblem(episodes)
    if (problem.length > 0) {
      episodesReadable = false
      episodesPartial = true
      issues.push(`memory-episodes.jsonl：${problem}`)
      meta.push({ label: '操作记忆', value: `读取异常：${problem}` })
    }
  }
  if (dreamOk) {
    times.push(dream.mtime)
    meta.push({ label: '梦笔记 DREAM.md', value: formatTime(dream.mtime) })
    items.push({ label: '梦笔记 DREAM.md', value: `${formatSize(dream.size) || '文件'} · ${formatTime(dream.mtime)}`.replace(/^ · /u, ''), path: dream.path, status: 'ready' })
  } else {
    const problem = probeProblem(dream)
    if (problem.length > 0) {
      issues.push(`DREAM.md：${problem}`)
      meta.push({ label: '梦笔记 DREAM.md', value: `读取异常：${problem}` })
    }
  }
  if (memoryMdOk) {
    times.push(memoryMd.mtime)
    meta.push({ label: '记忆笔记 MEMORY.md', value: formatTime(memoryMd.mtime) })
    items.push({ label: '记忆笔记 MEMORY.md', value: `${formatSize(memoryMd.size) || '文件'} · ${formatTime(memoryMd.mtime)}`.replace(/^ · /u, ''), path: memoryMd.path, status: 'ready' })
  } else {
    const problem = probeProblem(memoryMd)
    if (problem.length > 0) {
      issues.push(`MEMORY.md：${problem}`)
      meta.push({ label: '记忆笔记 MEMORY.md', value: `读取异常：${problem}` })
    }
  }

  const any = episodesOk || dreamOk || memoryMdOk
  if (!any) {
    const broken = issues.length > 0
    return artifact({
      id: 'memory',
      title: '操作记忆与梦',
      summary: broken
        ? `操作记忆与梦产物存在但读不了（${issues.join('；')}）。`
        : '还没有操作记忆与梦笔记（.coderef/dsh/memory-episodes.jsonl、.coderef/dream/DREAM.md、MEMORY.md 都不存在）。',
      status: broken ? 'partial' : 'missing',
      source: 'deterministic',
      coverage: broken ? 'partial' : 'none',
      updatedAt: null,
      ...(broken ? { meta: issues.map((note, index) => ({ label: `读取异常${index + 1}`, value: note })) } : {}),
      items: [],
      actions: [ask],
    })
  }

  const updatedAt = times.filter(Number.isFinite).reduce((max, value) => (value > max ? value : max), -Infinity)
  const parts = []
  if (episodesOk) parts.push(episodeSummary || '操作记忆文件存在')
  if (episodesOk === false && episodesPartial) parts.push('操作记忆文件存在但读不出')
  if (dreamOk) parts.push('梦笔记 DREAM.md 已生成')
  if (memoryMdOk) parts.push('记忆笔记 MEMORY.md 已生成')
  const actions = []
  if (dreamOk) actions.push({ label: '打开梦笔记 DREAM.md', type: 'open', path: dream.path })
  else if (memoryMdOk) actions.push({ label: '打开记忆笔记 MEMORY.md', type: 'open', path: memoryMd.path })
  actions.push(ask)
  const broken = !episodesReadable || episodesPartial || issues.length > 0
  const primary = dreamOk ? { path: dream.path, rel: dream.rel } : (memoryMdOk ? { path: memoryMd.path, rel: memoryMd.rel } : { path: episodes.path, rel: episodes.rel })
  return artifact({
    id: 'memory',
    title: '操作记忆与梦',
    summary: `${parts.join('；')}。${broken ? '有记忆记录读不出或不完整，详见 meta。' : ''}`,
    status: broken ? 'partial' : 'ready',
    source: 'deterministic',
    coverage: broken ? 'partial' : 'full',
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
    path: primary.path,
    relativePath: primary.rel,
    meta,
    items,
    actions,
  })
}

/* ------------------------------------------------------------------ *
 * 7) intent 意图规则（人类确认的规则，intent/*.json）
 * ------------------------------------------------------------------ */
function collectIntent(ctx, intentDirOverride) {
  const explicit = nonEmpty(intentDirOverride)
  const dir = explicit ? resolve(intentDirOverride.trim()) : resolve(ctx.root, 'intent')
  const dirLabel = explicit ? dir : 'intent'
  const ask = {
    label: '查看意图规则卡片',
    type: 'ask',
    prompt: '请展示当前意图规则（coderef_intent_card）。',
  }
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    const code = error?.code
    if (code === 'ENOENT') {
      return artifact({
        id: 'intent',
        title: '意图规则',
        summary: `意图目录下还没有意图规则文件（${dirLabel}/*.json 不存在）。`,
        status: 'missing',
        source: 'human',
        coverage: 'none',
        updatedAt: null,
        meta: [{ label: '意图目录', value: dirLabel }],
        items: [],
        actions: [ask],
      })
    }
    if (code === 'ENOTDIR') {
      // 路径存在但不是目录：不能当成「还没有规则」。
      return artifact({
        id: 'intent',
        title: '意图规则',
        summary: `意图路径（${dirLabel}）存在但不是目录，无法读取意图规则。`,
        status: 'partial',
        source: 'human',
        coverage: 'partial',
        updatedAt: null,
        meta: [{ label: '意图目录', value: dirLabel }, { label: '读取失败', value: '存在但不是目录' }],
        items: [],
        actions: [ask],
      })
    }
    return artifact({
      id: 'intent',
      title: '意图规则',
      summary: `意图目录读不了（${String(error?.message ?? error)}）。`,
      status: 'partial',
      source: 'human',
      coverage: 'partial',
      updatedAt: null,
      meta: [{ label: '意图目录', value: dirLabel }, { label: '读取失败', value: String(error?.message ?? error) }],
      items: [],
      actions: [ask],
    })
  }

  let dirReal = dir
  try {
    dirReal = realpathSync(dir)
  } catch (error) {
    return artifact({
      id: 'intent',
      title: '意图规则',
      summary: `意图目录的真实路径解析不了（${String(error?.message ?? error)}）。`,
      status: 'partial',
      source: 'human',
      coverage: 'partial',
      updatedAt: null,
      meta: [{ label: '意图目录', value: dirLabel }, { label: '读取失败', value: String(error?.message ?? error) }],
      items: [],
      actions: [ask],
    })
  }
  // 默认 intent/ 必须真实落在项目根内：intent -> 外部目录（软链/junction）一律拒绝读取，
  // 避免外部 JSON 的标题/路径混进成果清单。显式 intentDir 是调用方主动指定，保留放行。
  if (!explicit && !insideRoot(ctx.realRoot, dirReal)) {
    return artifact({
      id: 'intent',
      title: '意图规则',
      summary: '意图目录 intent 的真实路径跑出了项目根（疑似软链/junction），已拒绝读取。',
      status: 'partial',
      source: 'human',
      coverage: 'partial',
      updatedAt: null,
      meta: [
        { label: '意图目录', value: dirLabel },
        { label: '读取失败', value: '真实路径跑出了项目根（疑似软链），已拒绝读取' },
      ],
      items: [],
      actions: [ask],
    })
  }
  const names = []
  let outsideSkipped = 0
  for (const entry of entries) {
    const name = String(entry.name)
    if (name.startsWith('.') || !/\.json$/i.test(name)) continue
    if (entry.isFile() !== true && entry.isSymbolicLink() !== true && entry.isDirectory() !== true) continue
    const abs = join(dir, name)
    let real
    try {
      real = realpathSync(abs)
    } catch {
      continue // 坏软链/刚被删：跳过
    }
    // 文件（含 junction）的真实路径必须仍在意图目录内，且默认目录必须仍在项目根内。
    if (!insideRoot(dirReal, real) || (!explicit && !insideRoot(ctx.realRoot, real))) {
      outsideSkipped += 1
      continue
    }
    let info
    try {
      info = statSync(real)
    } catch {
      continue
    }
    if (info.isFile() !== true) continue
    names.push(name)
  }
  names.sort((a, b) => a.localeCompare(b))
  if (names.length === 0) {
    if (outsideSkipped > 0) {
      return artifact({
        id: 'intent',
        title: '意图规则',
        summary: `意图目录（${dirLabel}）里有 ${outsideSkipped} 个 *.json 条目的真实路径跑出了项目根，已拒绝读取。`,
        status: 'partial',
        source: 'human',
        coverage: 'partial',
        updatedAt: null,
        meta: [
          { label: '意图目录', value: dirLabel },
          { label: '读取失败', value: `${outsideSkipped} 个条目真实路径跑出项目根（疑似软链），已拒绝读取` },
        ],
        items: [],
        actions: [ask],
      })
    }
    return artifact({
      id: 'intent',
      title: '意图规则',
      summary: `意图目录下还没有意图规则文件（${dirLabel}/*.json 不存在）。`,
      status: 'missing',
      source: 'human',
      coverage: 'none',
      updatedAt: null,
      meta: [{ label: '意图目录', value: dirLabel }],
      items: [],
      actions: [ask],
    })
  }

  const picked = names.slice(0, MAX_INTENT_ITEMS)
  const truncated = names.length > MAX_INTENT_ITEMS
  const times = []
  let parseFailed = 0
  const items = []
  for (const name of picked) {
    const abs = resolve(dir, name)
    let mtime = null
    try {
      const info = statSync(abs)
      if (Number.isFinite(info.mtimeMs)) {
        mtime = info.mtimeMs
        times.push(mtime)
      }
    } catch { /* 条目刚被删：照常按读不出处理 */ }
    const parsed = readJson(abs)
    if (!parsed.ok || !isObject(parsed.value)) {
      parseFailed += 1
      items.push({
        label: name,
        value: parsed.ok ? 'JSON 不是对象，仅列出文件名' : `JSON 解析失败，仅列出文件名（${parsed.reason}）`,
        path: abs,
        status: 'partial',
      })
      continue
    }
    const data = parsed.value
    const labelValue = [data.title, data.name, data.id].find(value => nonEmpty(value))
    const label = nonEmpty(labelValue) ? String(labelValue).trim() : name
    const bits = []
    if (nonEmpty(data.id) && String(data.id).trim() !== label) bits.push(String(data.id).trim())
    if (nonEmpty(data.tier)) bits.push(String(data.tier).trim())
    if (nonEmpty(data.status)) bits.push(String(data.status).trim())
    items.push({
      label,
      value: bits.length > 0 ? bits.join(' · ') : '规则文件',
      path: abs,
      status: 'ready',
    })
  }
  const updatedAt = times.filter(Number.isFinite).reduce((max, value) => (value > max ? value : max), -Infinity)
  const meta = [{ label: '规则数', value: String(names.length) }, { label: '意图目录', value: dirLabel }]
  if (Number.isFinite(updatedAt)) meta.push({ label: '更新时间', value: formatTime(updatedAt) })
  if (truncated) meta.push({ label: '列表截断', value: `共 ${names.length} 条，仅列出前 ${MAX_INTENT_ITEMS} 条` })
  if (parseFailed > 0) meta.push({ label: '读不出的规则', value: `${parseFailed} 条（JSON 解析失败，仅列出文件名）` })
  if (outsideSkipped > 0) meta.push({ label: '越界跳过', value: `${outsideSkipped} 个条目真实路径跑出项目根，已拒绝读取` })
  const parsedBad = parseFailed > 0
  const degraded = parsedBad || outsideSkipped > 0
  return artifact({
    id: 'intent',
    title: '意图规则',
    summary: `${dirLabel} 下共有 ${names.length} 条意图规则${parsedBad ? `（其中 ${parseFailed} 条 JSON 读不出，统计不完整）` : ''}${outsideSkipped > 0 ? `；另有 ${outsideSkipped} 个条目越界被拒绝` : ''}。`,
    status: degraded ? 'partial' : 'ready',
    source: 'human',
    coverage: parsedBad || truncated || outsideSkipped > 0 ? 'partial' : 'full',
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
    ...(explicit ? {} : { relativePath: 'intent' }),
    meta,
    items,
    actions: [ask],
  })
}

/* ------------------------------------------------------------------ *
 * 8) governance 治理台账
 * ------------------------------------------------------------------ */
function countDirEntries(ctx, segments) {
  const { root, realRoot } = ctx
  const dir = resolve(root, ...segments)
  const rel = segments.join('/')
  if (!insideRoot(root, dir)) return { exists: false, error: '路径越出项目根' }
  let real
  try {
    real = realpathSync(dir)
  } catch (error) {
    const code = error?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false }
    return { exists: false, error: String(error?.message ?? error) }
  }
  if (!insideRoot(realRoot, real)) return { exists: false, error: '真实路径跑出了项目根（疑似软链），已拒绝读取' }
  let info
  try { info = statSync(real) } catch (error) { return { exists: false, error: String(error?.message ?? error) } }
  if (typeof info.isDirectory === 'function' && info.isDirectory() !== true) {
    return { exists: true, isDir: false, path: dir, rel, mtime: info.mtimeMs ?? null, count: null, error: '存在但不是目录' }
  }
  let names
  try {
    names = readdirSync(dir)
  } catch (error) {
    return { exists: true, isDir: true, path: dir, rel, mtime: info.mtimeMs ?? null, count: null, error: String(error?.message ?? error) }
  }
  const total = names.length
  return {
    exists: true,
    isDir: true,
    path: dir,
    rel,
    mtime: info.mtimeMs ?? null,
    count: total,
    capped: total > MAX_DIR_ENTRIES,
  }
}

function collectGovernance(ctx) {
  const db = probeFile(ctx, ['.coderef', 'governance.db'])
  const dbOk = readable(db)
  const board = probeFile(ctx, ['.coderef', 'gov_board.html'])
  const boardOk = readable(board)
  const journal = probeFile(ctx, ['.coderef', 'retrofit', 'journal.json'])
  const journalOk = readable(journal)
  const workItems = countDirEntries(ctx, ['.coderef', 'gov', 'work-items'])

  const ask = {
    label: '看看治理待办',
    type: 'ask',
    prompt: '请用 coderef_gov_issues 列出这个项目的治理待办，并用一句话总结。',
  }

  const found = []
  if (dbOk) found.push('治理台账')
  if (boardOk) found.push('治理看板')
  if (journalOk) found.push('改造链条')
  if (workItems.exists && workItems.isDir === true) found.push('工作项目录')

  // 问题清单：存在但读不了/不是普通文件/解析失败/越界（缺席不算问题）。
  const issues = []
  const dbProblem = probeProblem(db)
  const boardProblem = probeProblem(board)
  const journalProblem = probeProblem(journal)
  if (dbProblem.length > 0) issues.push(`governance.db：${dbProblem}`)
  if (boardProblem.length > 0) issues.push(`gov_board.html：${boardProblem}`)
  if (journalProblem.length > 0) issues.push(`retrofit/journal.json：${journalProblem}`)
  if (nonEmpty(workItems.error)) issues.push(`gov/work-items：${workItems.error}`)

  if (found.length === 0) {
    const broken = issues.length > 0
    return artifact({
      id: 'governance',
      title: '治理台账',
      summary: broken
        ? `治理台账产物存在但读不了（${issues.join('；')}）。`
        : '还没有治理台账（.coderef/governance.db、gov_board.html、retrofit/journal.json、gov/work-items 都不存在）。',
      status: broken ? 'partial' : 'missing',
      source: 'deterministic',
      coverage: broken ? 'partial' : 'none',
      updatedAt: null,
      ...(broken ? { meta: issues.map((note, index) => ({ label: `读取异常${index + 1}`, value: note })) } : {}),
      actions: [ask],
    })
  }

  const meta = []
  const items = []
  const times = []
  if (dbOk) {
    times.push(db.mtime)
    meta.push({ label: '治理台账', value: `governance.db（${formatTime(db.mtime)}）` })
    items.push({ label: '治理台账', value: `.coderef/governance.db · ${formatTime(db.mtime)}`, path: db.path, status: 'ready' })
  } else if (dbProblem.length > 0) {
    meta.push({ label: '治理台账', value: `读取异常：${dbProblem}` })
  }
  if (boardOk) {
    times.push(board.mtime)
    meta.push({ label: '治理看板', value: `gov_board.html（${formatTime(board.mtime)}）` })
    items.push({ label: '治理看板', value: `.coderef/gov_board.html · ${formatTime(board.mtime)}`, path: board.path, status: 'ready' })
  } else if (boardProblem.length > 0) {
    meta.push({ label: '治理看板', value: `读取异常：${boardProblem}` })
  }
  if (journalOk) {
    times.push(journal.mtime)
    let detail = `已存在（${formatTime(journal.mtime)}）`
    const parsed = readJson(journal.path)
    if (!parsed.ok) {
      detail += `；解析失败：${parsed.reason}`
      issues.push(`retrofit/journal.json：解析失败（${parsed.reason}）`)
    } else {
      const data = parsed.value
      if (isObject(data)) {
        const steps = firstPresent(data, ['steps', 'items', 'stages'])
        if (steps !== undefined && Array.isArray(steps.value)) detail += `；记录 ${steps.value.length} 项`
      }
    }
    meta.push({ label: '改造链条', value: `retrofit/journal.json：${detail}` })
    items.push({ label: '改造链条', value: `.coderef/retrofit/journal.json · ${formatTime(journal.mtime)}`, path: journal.path, status: parsed.ok ? 'ready' : 'partial' })
  } else if (journalProblem.length > 0) {
    meta.push({ label: '改造链条', value: `读取异常：${journalProblem}` })
  }
  if (workItems.exists && workItems.isDir === true) {
    // 目录 mtime 只反映"最近增删目录项"，不作为产物更新时间（updatedAt 只认文件 mtime）。
    if (workItems.count !== null && workItems.count !== undefined) {
      meta.push({
        label: '工作项数',
        value: workItems.capped ? `${MAX_DIR_ENTRIES}+（共 ${workItems.count} 项，已截断显示）` : String(workItems.count),
      })
    } else {
      meta.push({ label: '工作项目录', value: `存在但读不了：${String(workItems.error ?? '未知原因')}` })
    }
  }

  const updatedAt = times.filter(Number.isFinite).reduce((max, value) => (value > max ? value : max), -Infinity)
  const actions = []
  if (boardOk) actions.push({ label: '打开治理看板', type: 'open', path: board.path })
  actions.push(ask)
  const primary = boardOk ? { path: board.path, rel: board.rel } : (dbOk ? { path: db.path, rel: db.rel } : (journalOk ? { path: journal.path, rel: journal.rel } : null))
  const parts = []
  if (dbOk) parts.push('治理台账')
  if (boardOk) parts.push('治理看板')
  if (journalOk) parts.push('改造链条')
  if (workItems.exists && workItems.isDir === true) {
    parts.push(workItems.count !== null && workItems.count !== undefined ? `工作项 ${workItems.capped ? `${MAX_DIR_ENTRIES}+` : workItems.count} 条` : '工作项目录（条目数读不出）')
  }
  const degraded = issues.length > 0 || items.some(item => item.status === 'partial')
  return artifact({
    id: 'governance',
    title: '治理台账',
    summary: `已有：${parts.join('、')}。${degraded ? `部分产物读不了或解析失败（${issues.join('；') || '见列表'}），详见 meta。` : ''}`,
    status: degraded ? 'partial' : 'ready',
    source: 'deterministic',
    coverage: degraded ? 'partial' : 'full',
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : null,
    ...(primary !== null ? { path: primary.path, relativePath: primary.rel } : {}),
    meta,
    items,
    actions,
  })
}

/* ------------------------------------------------------------------ *
 * 成果血统（provenance，6.6.39 / 对标 RAGFlow 知识编译的「血缘 + 版本 + 新鲜度」）
 *
 * 纪律：
 *   - 只写真实事实：生成方是固定标签（哪类产物由谁产出）；生成时间取产物文件
 *     mtime，拿不到才退回 item.updatedAt，再没有就 null；
 *   - `files` 最多 3 个，只登记真实存在且在项目根内的产物文件，指纹一律用
 *     evidence-fingerprint 的 sha256（短 8 位），读不到就不写 fingerprint，不编；
 *   - `stale` 只在有确定依据时才给 true/false；没有记录来源指纹就如实写
 *     `'unknown'` 并给 note（与「结论—证据成对」同一口径：不知道就说不知道）；
 *   - 缺失（missing）的成果不附 provenance（没有产物就没有血统）。
 * ------------------------------------------------------------------ */

/** 每类成果的生成方标签（固定可读）。 */
const PROVENANCE_GENERATOR = {
  'report-plain': 'report/plain-page（人话报告页生成器）',
  audit: '内核审计 · audit_findings_*.json',
  wiki: '内核 docs 任务（wiki_generator）',
  canvas: '画布管线（.coderef/canvas）',
  knowledge: '内核图谱/架构产物（arch identity / overview）',
  memory: '梦与操作记忆（memory-episodes / DREAM / MEMORY）',
  intent: '人写意图规则（intent/）',
  governance: '治理台账与看板（governance）',
}

const PROVENANCE_MAX_FILES = 3
/** 超过这个大小的产物文件不哈希（只记 bytes；避免每次 artifacts 请求都整读 SQLite/大 JSONL）。 */
const PROVENANCE_MAX_HASH_BYTES = 2 * 1024 * 1024

/**
 * 意图目录里用于血统的规则文件（最多 3 个；只认 `*.json`，根内约束；不认默认 `intent/` 之外的覆盖）。
 * @param {{ root: string }} ctx
 * @param {string} intentDir 生效的意图目录（空 = 默认 <root>/intent）
 * @returns {{ rel: string }[]}
 */
function intentProvenanceFiles(ctx, intentDir) {
  const explicit = typeof intentDir === 'string' && intentDir.trim().length > 0
  const dir = explicit ? resolve(intentDir.trim()) : resolve(ctx.root, 'intent')
  const relDirRaw = relative(ctx.root, dir)
  // 根外 / 就是项目根本身 → 不枚举（避免把一堆无关 json 当意图文件）。
  if (relDirRaw.startsWith('..') || isAbsolute(relDirRaw)) return []
  const relDir = relDirRaw.split(sep).join('/')
  if (relDir.length === 0) return []
  try {
    // 与 collectIntent 的选文件规则对齐（6.7.3）：忽略点开头的文件、大小写不敏感 .json。
    const names = readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry && typeof entry.name === 'string' && !entry.name.startsWith('.') && /\.json$/i.test(entry.name)
        && typeof entry.isFile === 'function' && entry.isFile() === true)
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, PROVENANCE_MAX_FILES)
    // 走 probeFile 拿到 size/mtime（provenanceFile 依赖 size 决定是否哈希与记录 bytes）。
    return names.map(name => probeFile(ctx, [...relDir.split('/'), name]))
  } catch {
    return []
  }
}

/**
 * 把一个探测结果/文件项归一成 provenance.files 里的一项；不存在/越界/目录 → null。
 * 接受 probeFile 结果（rel/mtime/size/exists/isFile）或 walkMarkdown 项（abs/mtime/size）。
 *
 * 6.7.1 收紧：先看大小再决定要不要哈希（>2MB 的 `.db` / 大 JSONL 只记 `bytes` 不读全文）；
 * `memo`（Map<rel, fingerprint|null>）在同一次收集内按路径记忆化，避免重复哈希同一文件。
 *
 * @param {any} ctx
 * @param {any} entry
 * @param {Map<string, string|null>} [memo]
 */
function provenanceFile(ctx, entry, memo) {
  if (!entry || typeof entry !== 'object') return null
  if (entry.exists === false || entry.isFile === false) return null
  let rel = typeof entry.rel === 'string' && entry.rel.length > 0 ? entry.rel : ''
  if (rel.length === 0 && typeof entry.abs === 'string' && entry.abs.length > 0) {
    rel = relative(ctx.root, entry.abs).split(sep).join('/')
  }
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) return null
  let fingerprint = null
  let bytes = Number.isFinite(entry.size) ? entry.size : null
  if (memo instanceof Map && memo.has(rel)) {
    fingerprint = memo.get(rel)
  } else {
    const sizeForCap = bytes
    // 不知道大小、或超过上限：不整读文件（大小上限是为了不在热路径上哈希 SQLite/大 JSONL）。
    if (sizeForCap !== null && sizeForCap <= PROVENANCE_MAX_HASH_BYTES) {
      try {
        const fp = fingerprintFile(ctx.root, rel)
        if (fp.status === 'hashed') {
          fingerprint = shortSha(fp.sha256)
          if (bytes === null && Number.isFinite(fp.bytes)) bytes = fp.bytes
        }
      } catch { /* 读不到指纹就不写 fingerprint，不猜 */ }
    }
    if (memo instanceof Map) memo.set(rel, fingerprint)
  }
  return {
    path: rel,
    ...(fingerprint !== null ? { fingerprint } : {}),
    ...(bytes !== null ? { bytes } : {}),
    ...(Number.isFinite(entry.mtime) ? { mtime: entry.mtime } : {}),
  }
}

/**
 * 每类成果的「构成文件」候选（只做轻量探测，不读内容）。
 * @param {any} ctx
 * @param {string} id
 * @param {{ auditNewest?: any, intentFiles?: {rel:string}[] }} [memo]
 */
function provenanceFilesOf(ctx, id, memo) {
  try {
    switch (id) {
      case 'report-plain':
        return [probeFile(ctx, ['.coderef', 'report', 'plain', 'index.html']), probeFile(ctx, ['.coderef', 'report', 'plain', 'index.md'])]
      case 'audit':
        return [memo?.auditNewest ?? null, probeFile(ctx, ['.coderef', 'scorecard.json'])]
      case 'wiki': {
        const walk = walkMarkdown(ctx, ['docs', 'wiki'], { maxDepth: 2, maxFiles: 2 })
        const update = probeFile(ctx, ['docs', 'wiki', '.last-update.json'])
        return [...walk.files.slice(0, 2).map(f => ({ abs: f.abs, mtime: f.mtime, size: f.size })), update]
      }
      case 'canvas': {
        const result = listCanvases({ projectRoot: ctx.root })
        const files = Array.isArray(result?.files) ? result.files.slice(0, PROVENANCE_MAX_FILES) : []
        return files.map(f => ({
          rel: `.coderef/canvas/${f.file}`,
          mtime: f.mtime,
          size: f.size,
        }))
      }
      case 'knowledge':
        return [
          probeFile(ctx, ['.coderef', 'arch', 'identity.json']),
          probeFile(ctx, ['.coderef', 'project_overview.html']),
          newestMatching(ctx, ['.coderef'], /^arch_.*\.html$/).found,
        ]
      case 'memory':
        return [
          probeFile(ctx, ['.coderef', 'dream', 'DREAM.md']),
          probeFile(ctx, ['.coderef', 'dream', 'MEMORY.md']),
          probeFile(ctx, ['.coderef', 'dsh', 'memory-episodes.jsonl']),
        ]
      case 'intent':
        return Array.isArray(memo?.intentFiles) ? memo.intentFiles : []
      case 'governance':
        return [
          probeFile(ctx, ['.coderef', 'governance.db']),
          probeFile(ctx, ['.coderef', 'gov_board.html']),
          probeFile(ctx, ['.coderef', 'retrofit', 'journal.json']),
        ]
      default:
        return []
    }
  } catch {
    return []
  }
}

/**
 * 过期判定：只在有确定依据时才给 true/false，否则 'unknown'。
 * 当前唯一确定信号：人话报告页比「最新的审计结果」还旧 → 报告页已过期（true）。
 * @param {any} ctx
 * @param {string} id
 * @param {{ auditNewest?: any }} [memo] 复用同一次收集里已查到的 audit_findings（不重复扫目录）
 */
function provenanceStale(ctx, id, memo) {
  if (id === 'report-plain') {
    try {
      const html = probeFile(ctx, ['.coderef', 'report', 'plain', 'index.html'])
      const auditFound = memo?.auditNewest ?? null
      if (html.exists === true && Number.isFinite(html.mtime) && auditFound && Number.isFinite(auditFound.mtime)
        && auditFound.mtime > html.mtime) {
        return { stale: true, note: '有比人话报告更新的审计结果（audit_findings 晚于报告页），报告页可能已过期' }
      }
    } catch { /* 判不了就按 unknown */ }
  }
  return {
    stale: 'unknown',
    note: '产物未记录来源指纹，无法自动判断是否过期；可用文件指纹复核产物是否被改动',
  }
}

/**
 * 给一组成果附上 provenance（不改原对象；缺失项不附）。
 * @param {any} ctx
 * @param {any[]} artifacts
 * @param {string} [intentDir] 生效的意图目录（空 = 默认 <root>/intent）
 */
function attachProvenance(ctx, artifacts, intentDir = '') {
  // 同一次收集内共享：audit_findings 最新文件只查一次；指纹按路径记忆化；意图文件按生效目录枚举。
  const memo = { auditNewest: null, intentFiles: intentProvenanceFiles(ctx, intentDir) }
  try { memo.auditNewest = newestMatching(ctx, ['.coderef'], /^audit_findings_.*\.json$/).found ?? null } catch { memo.auditNewest = null }
  const fpMemo = new Map()
  return artifacts.map(item => {
    if (!item || typeof item !== 'object' || item.status === 'missing') return item
    const id = typeof item.id === 'string' ? item.id : ''
    const seen = new Set()
    const files = []
    for (const raw of provenanceFilesOf(ctx, id, memo)) {
      const f = provenanceFile(ctx, raw, fpMemo)
      if (f === null || seen.has(f.path)) continue
      seen.add(f.path)
      files.push(f)
      if (files.length >= PROVENANCE_MAX_FILES) break
    }
    const times = files.map(f => f.mtime).filter(value => Number.isFinite(value))
    const generatedAt = times.length > 0
      ? Math.max(...times)
      : (Number.isFinite(item.updatedAt) ? item.updatedAt : null)
    const { stale, note } = provenanceStale(ctx, id, memo)
    return {
      ...item,
      provenance: {
        generator: PROVENANCE_GENERATOR[id] ?? '（未知生成方）',
        generatedAt,
        files,
        stale,
        note,
      },
    }
  })
}

/**
 * 收集一个项目根下的 8 条成果记录。
 *
 * @param {object} options
 * @param {string} options.projectRoot 项目根（绝对路径或可 resolve 的路径）
 * @param {string} [options.intentDir] 可选的意图目录覆盖（宿主显式配置了 intentDir 时才传；否则用 `<root>/intent`）
 * @returns {{ ok: true, project: string, counts: {ready:number,partial:number,draft:number,missing:number,total:number}, artifacts: any[] } | { ok: false, error: string, artifacts: [] }}
 */
export function collectArtifacts({ projectRoot, intentDir = '' } = {}) {
  const rawRoot = typeof projectRoot === 'string' ? projectRoot.trim() : ''
  if (rawRoot.length === 0) {
    return { ok: false, error: '项目根缺失，读不到成果清单', artifacts: [] }
  }
  const root = resolve(rawRoot)
  let info
  try {
    info = statSync(root)
  } catch (error) {
    return { ok: false, error: `项目根不可访问：${root}（${String(error?.message ?? error)}）`, artifacts: [] }
  }
  if (typeof info.isDirectory === 'function' && info.isDirectory() !== true) {
    return { ok: false, error: `项目根不是目录：${root}`, artifacts: [] }
  }
  let realRoot
  try {
    realRoot = realpathSync(root)
  } catch (error) {
    return { ok: false, error: `项目根无法解析真实路径：${root}（${String(error?.message ?? error)}）`, artifacts: [] }
  }
  const ctx = { root, realRoot }
  // 单个收集器遇到 EACCES 等意外异常时降级为 partial，不把整条路由拖成 500
  //（项目根本身不可用仍按原 500 契约返回 ok:false）。
  const specs = [
    ['report-plain', '人话报告', 'deterministic', () => collectReportPlain(ctx)],
    ['audit', '审计发现', 'deterministic', () => collectAudit(ctx)],
    ['wiki', 'Wiki 文档', 'model', () => collectWiki(ctx)],
    ['canvas', '画布', 'deterministic', () => collectCanvas(ctx)],
    ['knowledge', '知识图谱与架构', 'deterministic', () => collectKnowledge(ctx)],
    ['memory', '操作记忆与梦', 'deterministic', () => collectMemory(ctx)],
    ['intent', '意图规则', 'human', () => collectIntent(ctx, intentDir)],
    ['governance', '治理台账', 'deterministic', () => collectGovernance(ctx)],
  ]
  const collected = specs.map(([id, title, source, run]) => {
    try {
      return run()
    } catch (error) {
      const message = String(error?.message ?? error)
      return artifact({
        id,
        title,
        summary: `读取这个成果时出错（${message}），无法确认有没有产物。`,
        status: 'partial',
        source,
        coverage: 'partial',
        updatedAt: null,
        meta: [{ label: '读取异常', value: message }],
        actions: [],
      })
    }
  })
  // 成果血统（6.6.39）：给有产物的条目附 provenance（生成方 / 产物文件指纹 / 是否过期）。
  const artifacts = attachProvenance(ctx, collected, intentDir)
  const counts = { ready: 0, partial: 0, draft: 0, missing: 0, total: artifacts.length }
  for (const item of artifacts) {
    if (item.status === 'ready') counts.ready += 1
    else if (item.status === 'partial') counts.partial += 1
    else if (item.status === 'draft') counts.draft += 1
    else counts.missing += 1
  }
  return { ok: true, project: root, counts, artifacts }
}
