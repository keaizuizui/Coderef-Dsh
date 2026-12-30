/**
 * 误报登记的共享写入层：人工脚本 `scripts/fp-entry.mjs` 与宿主受控通道
 * `coderef_whitelist(action=add)` 共用同一套校验、指纹、防复活与预算闸门，
 * 避免「工具登记」和「脚本登记」两套口径慢慢漂移。
 *
 * 两条入口：
 *   - `registerFpEntry(...)`          通用登记（人 / CLI；可登记 occurrence/rule/file）
 *   - `registerAgentAuthorizedFp(...)` AI 受控通道：**必须带 `user_authorization`**
 *     且它必须是本会话最近真实用户消息里的原话片段（宿主 user-notice 记录核对），
 *     只接受 occurrence（具体位置），`source='agent-authorized'`，并把
 *     操作者（operator/created_by='agent'）、授权来源（authorization_source）、
 *     授权原文（authorization_note）与会话（session_id）一并写进条目审计。
 *     缺授权 / 授权过短 / 缺 reason / 定位不合法 / 宽口径 / 超预算 / 复活已停用条目
 *     一律结构化拒绝且不写盘（不会留下半截条目）。
 *
 * 所有函数都不抛：返回 `{ ok:true, ... }` 或 `{ ok:false, reason }`，由调用方决定
 * 用什么文案呈现（CLI 走非零退出，工具走结构化错误）。
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import {
  DAY_MS,
  FP_DEFAULT_TTL_DAYS,
  FP_KINDS,
  FP_SOURCES,
  activeEntries,
  disabledRevivedBy,
  filteredRatio,
  fingerprintOf,
  isReasonSubstantial,
  loadFpStore,
  locateSnippet,
  normalizeSnippet,
  withFpLock,
  writeFpStore,
} from './fp-store.js'
import { checkUserAuthorization } from '../context/user-notice.js'

/** 活跃条目上限：超过就不是「登记误报」，是「让工具闭嘴」（与 fp-entry 同口径）。 */
export const FP_MAX_ACTIVE = 200
/** 过滤占比预算：首轮按 30% 拒绝新增（与 fp-entry 同口径）。 */
export const FP_MAX_FILTER_RATIO = 0.3
/** 规则 ID 形态：大写字母开头，3..49 位大写字母/数字/连字符（与 fp-entry 同口径）。 */
export const FP_RULE_ID_RE = /^[A-Z][A-Z0-9-]{2,48}$/
/** AI 受控通道的 source 标识。 */
export const FP_AGENT_SOURCE = 'agent-authorized'
/** AI 受控通道的授权来源标识。 */
export const FP_AGENT_AUTHORIZATION_SOURCE = 'user-notice'
/** user_authorization 最短字数（太短的一句话挡不住空泛授权）。 */
export const FP_MIN_AUTHORIZATION_CHARS = 6
/** 有效期上限（天）：AI 通道默认与最大都是 180 天。 */
export const FP_MAX_EXPIRES_DAYS = 180

/** @param {number} ms @returns {string} */
function nowIso(ms) {
  return new Date(ms).toISOString()
}

/** @param {unknown} value @returns {string} */
function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 相对路径归一：反斜杠转 /，去开头的 ./。
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeRelFile(raw) {
  return String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * 生成不重复的条目 id：`fp-YYYYMMDD-<8hex>`。
 * @param {any[]} entries
 * @param {number} [now]
 * @returns {string | null}
 */
export function newEntryId(entries, now = Date.now()) {
  const taken = new Set((Array.isArray(entries) ? entries : []).map(entry => String(entry?.id ?? '')))
  const stamp = new Date(now).toISOString().slice(0, 10).replace(/-/g, '')
  for (let i = 0; i < 20; i += 1) {
    const suffix = Math.random().toString(16).slice(2, 10).padEnd(8, '0')
    const id = `fp-${stamp}-${suffix}`
    if (!taken.has(id)) return id
  }
  return null
}

/**
 * 读最近一份可用的审计明细，并说明「为什么读不到」：
 *   - `{ findings: any[], problem: null }`                  读到了（兼容 `{findings:[...]}` 与顶层数组）
 *   - `{ findings: null, problem: 'no-files' }`             目录不存在 / 没有 audit_findings_*.json / 全部指向不可读路径
 *   - `{ findings: null, problem: 'unreadable' }`           文件都在，但都是坏 JSON、读失败或悬空链接
 *   - `{ findings: null, problem: 'unsupported-shape' }`    JSON 能解析，但既不是 findings 数组也不是顶层数组
 *
 * 坏/悬空文件逐个跳过，绝不向外抛：`latestAuditFindings*` 的契约是「读不到就返回 null」，
 * 调用方（预算闸门 / CLI verify）据此降级，而不是让整个登记/校验栈崩掉。
 * 多份明细按 mtime 从新到旧尝试，取第一份能用的。
 *
 * @param {string} root
 * @returns {{ findings: any[] | null, problem: null | 'no-files' | 'unreadable' | 'unsupported-shape' }}
 */
export function latestAuditFindingsInfo(root) {
  const dir = join(String(root ?? ''), '.coderef')
  let names
  try {
    names = readdirSync(dir).filter(name => /^audit_findings_.*\.json$/.test(name))
  } catch {
    return { findings: null, problem: 'no-files' }
  }
  if (names.length === 0) return { findings: null, problem: 'no-files' }
  const candidates = []
  for (const name of names) {
    const path = join(dir, name)
    try {
      const stat = statSync(path)
      if (stat.isFile() === true) candidates.push({ path, mtime: stat.mtimeMs })
    } catch {
      // 悬空软链 / 权限不足 / 并发删除：跳过这一份，不让整个读取崩溃。
    }
  }
  if (candidates.length === 0) return { findings: null, problem: 'unreadable' }
  candidates.sort((a, b) => b.mtime - a.mtime)
  let sawUnsupported = false
  let sawUnreadable = false
  for (const file of candidates) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(file.path, 'utf8'))
    } catch {
      sawUnreadable = true
      continue
    }
    const list = Array.isArray(parsed) ? parsed : parsed?.findings
    if (Array.isArray(list)) return { findings: list, problem: null }
    sawUnsupported = true
  }
  if (sawUnsupported && !sawUnreadable) return { findings: null, problem: 'unsupported-shape' }
  return { findings: null, problem: 'unreadable' }
}

/**
 * 读最近一份审计明细的 findings；没有/读不出/形状不支持都返回 null（不拿 0 冒充）。
 * 需要区分原因时用 `latestAuditFindingsInfo`。
 * @param {string} root
 * @returns {any[] | null}
 */
export function latestAuditFindings(root) {
  return latestAuditFindingsInfo(root).findings
}

/**
 * 新增前的预算闸门。没有审计明细时占比无法计算，明说跳过，不拿 0 冒充。
 * @param {object} options
 * @param {string} options.root
 * @param {any[]} options.entries 现有条目
 * @param {any} options.candidate 拟新增条目
 * @param {any[] | null} [options.findings] 审计 findings（不传则读最近一份）
 * @param {number} [options.maxActive]
 * @param {number} [options.maxFilterRatio]
 * @param {number} [options.now]
 * @returns {{ ok: true, note: string } | { ok: false, reason: string }}
 */
export function budgetGuard({
  root, entries, candidate, findings,
  maxActive = FP_MAX_ACTIVE, maxFilterRatio = FP_MAX_FILTER_RATIO, now = Date.now(),
} = {}) {
  const list = Array.isArray(entries) ? entries : []
  const nextActive = activeEntries([...list, candidate], now).length
  if (nextActive > maxActive) {
    return { ok: false, reason: `活跃条目将达 ${nextActive} 条，超过上限 ${maxActive}：先复核并停用一批旧条目` }
  }
  let auditFindings
  let skipNote = '没有可读的 .coderef/audit_findings_*.json，过滤占比无法计算（本次跳过该闸门）'
  if (findings === undefined) {
    const info = latestAuditFindingsInfo(root)
    auditFindings = info.findings
    if (info.problem === 'unsupported-shape') {
      skipNote = '最近一份审计明细 .coderef/audit_findings_*.json 的 JSON 形状不支持'
        + '（既不是 { findings: [...] } 也不是顶层数组），过滤占比无法计算（本次跳过该闸门）'
    } else if (info.problem === 'unreadable') {
      skipNote = '找到了 .coderef/audit_findings_*.json，但都读不出或不是合法 JSON（坏文件/悬空链接/权限），'
        + '过滤占比无法计算（本次跳过该闸门）'
    }
  } else {
    auditFindings = findings
  }
  if (auditFindings === null || auditFindings === undefined) {
    return { ok: true, note: skipNote }
  }
  const ratio = filteredRatio(auditFindings, [...list, candidate], { root, now })
  if (ratio !== null && ratio.ratio > maxFilterRatio) {
    return {
      ok: false,
      reason: `过滤占比 ${Math.round(ratio.ratio * 100)}%（${ratio.matched}/${ratio.total}）超过 ${maxFilterRatio * 100}%：`
        + '再加就要把真问题一起吞掉了，先复核已有登记',
    }
  }
  return {
    ok: true,
    note: ratio === null ? '审计明细为空，过滤占比未计算' : `过滤占比 ${Math.round(ratio.ratio * 100)}%（${ratio.matched}/${ratio.total}）`,
  }
}

/** 大小写折叠只在大小写不敏感的文件系统上做（Windows）。 */
const foldPath = process.platform === 'win32'
  ? (/** @type {string} */ p) => p.toLowerCase()
  : (/** @type {string} */ p) => p

/**
 * 真实路径是否严格位于真实项目根之内（不含根本身）。
 * 先对两边折叠大小写再 relative：Windows 盘符/目录大小写不同不算逃逸。
 * @param {string} realRoot
 * @param {string} realTarget
 * @returns {boolean}
 */
function isRealInsideRoot(realRoot, realTarget) {
  const rel = relative(foldPath(realRoot), foldPath(realTarget))
  if (rel.length === 0) return false
  if (rel === '..') return false
  if (rel.startsWith(`..${sep}`)) return false
  return !isAbsolute(rel)
}

/**
 * 解析 occurrence 条目的定位：校验 file（相对路径、不越界、真实路径仍留在项目根内、
 * 是普通文件且可读）→ 取 snippet（优先）或 line 对应行 → 在文件里定位 → 生成指纹。
 *
 * 字面路径校验挡不住符号链接 / 目录 junction：`link/secret.js` 字面上在根内，
 * 真实路径却可能在根外。所以必须在 stat/read 之前 `realpathSync` 目标并与
 * `realpathSync(root)` 比较；之后只对解析出的真实路径 stat/read。
 *
 * @param {{ root: string, ruleId: string, file: unknown, line?: unknown, snippet?: unknown }} options
 * @returns {{ ok: true, file: string, lineHint: number, snippet: string, fingerprint: string } | { ok: false, reason: string }}
 */
export function resolveOccurrenceTarget({ root, ruleId, file, line, snippet } = {}) {
  const base = asText(root)
  const rel = normalizeRelFile(file)
  if (rel.length === 0) {
    return { ok: false, reason: 'occurrence 条目需要 file（相对项目根的路径：先按文件定位，再在文件里搜片段）' }
  }
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('/')) {
    return { ok: false, reason: `file 必须是相对项目根的路径，不接受绝对路径：${rel}` }
  }
  if (rel.split('/').includes('..')) {
    return { ok: false, reason: `file 不允许包含 ..（必须留在项目根内）：${rel}` }
  }
  const baseAbs = resolve(base)
  const abs = resolve(baseAbs, rel)
  const back = relative(baseAbs, abs)
  if (back.length === 0 || back === '..' || back.startsWith(`..${sep}`) || isAbsolute(back)) {
    return { ok: false, reason: `file 越出项目根：${rel}` }
  }
  let realBase
  try {
    realBase = realpathSync(baseAbs)
  } catch (error) {
    return { ok: false, reason: `项目根无法解析真实路径（${base}）：${String(error?.message ?? error)}` }
  }
  let realAbs
  try {
    realAbs = realpathSync(abs)
  } catch (error) {
    const code = /** @type {any} */ (error)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, reason: `file 不存在：${rel}` }
    return { ok: false, reason: `file 无法解析真实路径（${rel}）：${String(error?.message ?? error)}` }
  }
  if (!isRealInsideRoot(realBase, realAbs)) {
    return { ok: false, reason: `file 真实路径越出项目根（疑似符号链接/junction 指向根外）：${rel}` }
  }
  let stat
  try {
    stat = statSync(realAbs)
  } catch {
    return { ok: false, reason: `file 不存在：${rel}` }
  }
  if (stat.isFile() !== true) {
    return { ok: false, reason: `file 不是普通文件：${rel}` }
  }
  let content
  try {
    content = readFileSync(realAbs, 'utf8')
  } catch (error) {
    return { ok: false, reason: `file 读取失败（${rel}）：${String(error?.message ?? error)}` }
  }

  const rawLine = line === undefined || line === null || line === '' ? 0 : Number(line)
  if (line !== undefined && line !== null && line !== '') {
    if (!Number.isFinite(rawLine) || !Number.isInteger(rawLine) || rawLine < 0) {
      return { ok: false, reason: `line 必须是非负整数（第几行），收到 ${JSON.stringify(line)}` }
    }
  }
  if (snippet !== undefined && snippet !== null && typeof snippet !== 'string') {
    return { ok: false, reason: 'snippet 必须是字符串（该行代码片段）' }
  }
  let raw = typeof snippet === 'string' ? snippet : ''
  if (raw.trim().length === 0) {
    if (rawLine <= 0) {
      return { ok: false, reason: 'occurrence 条目需要 snippet 或 line：给出要登记的代码片段或行号' }
    }
    raw = content.split('\n')[rawLine - 1] ?? ''
  }
  const normalized = normalizeSnippet(raw)
  if (normalized.length === 0) {
    return { ok: false, reason: '定位到的片段为空（只有注释/空白），无法生成指纹' }
  }
  const located = locateSnippet(content, normalized, rawLine)
  if (located === null) {
    return { ok: false, reason: `片段在 ${rel} 里找不到，指纹无法定位；宁可不登记，也不要登记一个永远命不中的条目` }
  }
  const fingerprint = fingerprintOf({ ruleId, relPath: rel, snippet: normalized })
  return { ok: true, file: rel, lineHint: located.line, snippet: normalized, fingerprint }
}

/**
 * 把一条已经组装好的候选条目提交落盘：**在跨进程锁内**重新读取最新表 →
 * 防复活（disabled 黏性）→ 预算闸门 → 生成 id → 原子写入。不合法一律返回
 * `{ ok:false, reason }`，不写半截。
 *
 * 为什么锁内重新 load 而不是用调用方传入的 entries：调用方在锁外读到的表
 * 可能已经过期（另一个进程刚追加过条目），拿旧表合并写回会把别人的新增覆盖掉
 * （last-writer-wins）。传进来的 `entries` 仅为兼容旧签名保留，不再作为真源。
 * 锁由 `withFpLock` 提供（同一进程内可重入，外层 CLI 命令包装不会死锁）。
 *
 * @param {object} options
 * @param {string} options.root
 * @param {any[]} [options.entries] 兼容旧签名保留；锁内以磁盘最新表为准
 * @param {any} options.candidate 拟新增条目（id 为空时自动生成）
 * @param {any[] | null} [options.findings]
 * @param {number} [options.now]
 * @param {number} [options.maxActive]
 * @param {number} [options.maxFilterRatio]
 * @returns {{ ok: true, entry: any, total: number, note?: string } | { ok: false, reason: string }}
 */
export function commitFpEntry({
  root, candidate, findings, now = Date.now(),
  maxActive = FP_MAX_ACTIVE, maxFilterRatio = FP_MAX_FILTER_RATIO,
} = {}) {
  const base = asText(root)
  if (base.length === 0) return { ok: false, reason: '没有项目根，无法登记误报' }
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { ok: false, reason: '待登记的条目不是对象' }
  }
  const run = () => {
    let list
    try {
      list = loadFpStore({ root: base }).entries
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
    const revived = disabledRevivedBy(list, candidate)
    if (revived !== null) {
      return {
        ok: false,
        reason: `这处靶子上有一条已停用的条目 ${revived.id}`
          + `（停用于 ${String(revived.disabled_at ?? '未知时间')}，原因：${String(revived.disabled_reason ?? '未写')}）。`
          + '一点新登记就会把那个停用决定无声推翻——先复核那条为什么被停用，'
          + '确认判据已变后再加一条带有新理由的记录，或改用别的规则。',
      }
    }
    const guard = budgetGuard({ root: base, entries: list, candidate, findings, maxActive, maxFilterRatio, now })
    if (!guard.ok) return { ok: false, reason: guard.reason }
    const id = asText(candidate.id).length > 0 ? asText(candidate.id) : newEntryId(list, now)
    if (id === null) return { ok: false, reason: '生成条目 id 失败（连续撞号），请重试' }
    const entry = { ...candidate, id }
    try {
      writeFpStore({ root: base, entries: [...list, entry] })
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
    return { ok: true, entry, total: list.length + 1, ...(guard.note ? { note: guard.note } : {}) }
  }
  try {
    return withFpLock(base, run)
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/**
 * 通用登记（CLI / 内部复用）。校验口径与 `scripts/fp-entry.mjs add` 一致：
 *   - rule_id 形态、reason ≥12 字、source/kind 枚举；
 *   - kind=rule/file 必须有 `confirmBroad`（宽口径会压掉整个规则/文件）；
 *   - occurrence 必须能在文件里定位出指纹；
 *   - 预算闸门 + 防复活已停用条目；`expires` 默认 +180 天。
 *
 * @param {object} options
 * @param {string} options.root
 * @param {string} options.ruleId
 * @param {'occurrence'|'rule'|'file'} [options.kind]
 * @param {string} [options.file]
 * @param {number|string} [options.line]
 * @param {string} [options.snippet]
 * @param {string} options.reason
 * @param {string} [options.source]
 * @param {string} [options.evidence]
 * @param {number} [options.expiresAtMs] 绝对到期时间（毫秒），优先于 expiresDays
 * @param {number} [options.expiresDays]
 * @param {boolean} [options.confirmBroad]
 * @param {string} [options.createdBy]
 * @param {Record<string, any>} [options.extra] 额外审计字段（如 authorization_note）
 * @param {number} [options.now]
 * @param {any[] | null} [options.findings]
 * @returns {{ ok: true, entry: any, total: number, note?: string } | { ok: false, reason: string }}
 */
export function registerFpEntry({
  root, ruleId, kind = 'occurrence', file = '', line = 0, snippet = '', reason,
  source = 'human', evidence = '', expiresAtMs, expiresDays, confirmBroad = false,
  createdBy = 'human', extra = null, now = Date.now(), findings,
} = {}) {
  const base = asText(root)
  if (base.length === 0) return { ok: false, reason: '没有项目根，无法登记误报' }
  if (!existsSync(base)) return { ok: false, reason: `项目根不存在：${base}` }

  const id = typeof ruleId === 'string' ? ruleId.trim().toUpperCase() : ''
  if (!FP_RULE_ID_RE.test(id)) {
    return { ok: false, reason: `rule_id 不合法：${JSON.stringify(ruleId ?? '')}（应形如 AGENT-SEC-36：大写字母开头，3..49 位大写字母/数字/连字符）` }
  }
  const why = asText(reason)
  if (!isReasonSubstantial(why)) {
    return { ok: false, reason: 'reason 必填且至少 12 个字（写清为什么这处判据不成立）' }
  }
  if (!FP_SOURCES.includes(source)) {
    return { ok: false, reason: `source 只能是 ${FP_SOURCES.join(' / ')}，收到 ${JSON.stringify(source)}` }
  }
  if (!FP_KINDS.includes(kind)) {
    return { ok: false, reason: `kind 只能是 ${FP_KINDS.join(' / ')}，收到 ${JSON.stringify(kind)}` }
  }
  if ((kind === 'rule' || kind === 'file') && !confirmBroad) {
    return {
      ok: false,
      reason: `kind=${kind} 是宽口径登记，会压掉整个${kind === 'rule' ? '规则' : '文件'}；确认影响范围后加 --confirm-broad`,
    }
  }

  let expiresMs
  if (expiresAtMs !== undefined && expiresAtMs !== null) {
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) {
      return { ok: false, reason: `expires 必须晚于现在（收到 ${String(expiresAtMs)}）` }
    }
    expiresMs = expiresAtMs
  } else if (expiresDays !== undefined && expiresDays !== null) {
    if (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > FP_MAX_EXPIRES_DAYS) {
      return { ok: false, reason: `expires_days 必须是 1..${FP_MAX_EXPIRES_DAYS} 之间的整数` }
    }
    expiresMs = now + expiresDays * DAY_MS
  } else {
    expiresMs = now + FP_DEFAULT_TTL_DAYS * DAY_MS
  }

  let fileFields
  if (kind === 'occurrence') {
    const target = resolveOccurrenceTarget({ root: base, ruleId: id, file, line, snippet })
    if (!target.ok) return { ok: false, reason: target.reason }
    fileFields = {
      fingerprint: target.fingerprint,
      file: target.file,
      line_hint: target.lineHint,
      snippet: target.snippet,
    }
  } else {
    const rel = normalizeRelFile(file)
    if (kind === 'file' && rel.length === 0) {
      return { ok: false, reason: 'kind=file 需要 file（相对项目根的路径）' }
    }
    if (rel.length > 0 && (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.split('/').includes('..'))) {
      return { ok: false, reason: `file 必须是项目根内的相对路径：${rel}` }
    }
    const lineHint = Number.isFinite(Number(line)) && Number(line) > 0 ? Math.trunc(Number(line)) : 0
    fileFields = { fingerprint: '', file: rel, line_hint: lineHint, snippet: '' }
  }

  const audit = extra !== null && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}
  const entry = {
    ...audit,
    id: '',
    kind,
    rule_id: id,
    fingerprint: fileFields.fingerprint,
    file: fileFields.file,
    line_hint: fileFields.line_hint,
    snippet: fileFields.snippet,
    reason: why,
    source,
    evidence: asText(evidence),
    created_by: asText(createdBy) || 'human',
    created_at: nowIso(now),
    expires_at: nowIso(expiresMs),
    status: 'active',
  }
  // commitFpEntry 在跨进程锁内重新读取最新表再追加，避免锁外预读的旧表覆盖并发新增。
  return commitFpEntry({ root: base, candidate: entry, findings, now })
}

/**
 * AI 受控登记通道（coderef_whitelist(action=add) 的本地实现）。
 *
 * 与人工通道的差异只有三处，其余校验/预算/防复活完全同口径：
 *   1. 必须带 `user_authorization`（本会话最近用户消息里明确授权登记的原话片段，≥6 字，
 *      宿主用 context/user-notice.js 记录的真实用户消息核对）；
 *   2. 只登记 occurrence（具体位置）；kind=rule/file 宽口径一律拒绝并提示人工路径；
 *   3. source='agent-authorized'，并在条目上记录 operator/authorization_source/
 *      authorization_note/session_id，created_by='agent'。
 *
 * 任何拒绝都不写盘；成功返回 `{ ok:true, result:{ ok:true, added:1, entry, total, note? } }`。
 *
 * 授权硬门（与 whitelist.handle 同一口径，所有入口一致）：`user_authorization`
 * 必须 ≥6 字，并且是宿主记录的本会话最近真实用户消息（context/user-notice.js，
 * 由 pre-step 每轮写入）里的原话片段；本会话没有用户消息记录、没有可信会话 id、
 * 或文本不是用户原话（模型自编/改写）一律拒绝。这里再核一次是为了不让直接调用
 * 本函数绕过工具层的硬门。
 *
 * 已知边界（不夸大）：这是对宿主可见用户消息的文本核对，不是密码学签名，也不是
 * 宿主人工确认；能挡住「模型凭空编授权文本」，但挡不住用户自己消息里被其他内容
 * 诱导出的字面片段被引用——最终仍由落盘的 authorization_note/session_id 供人复核。
 *
 * @param {{ root?: string, input?: any, sessionId?: string, now?: number, findings?: any[] | null }} options
 * @returns {{ ok: true, result: any } | { ok: false, reason: string }}
 */
export function registerAgentAuthorizedFp({ root, input, sessionId = '', now = Date.now(), findings } = {}) {
  const args = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}

  const kindRaw = args.kind
  if (kindRaw !== undefined && kindRaw !== null && kindRaw !== '' && kindRaw !== 'occurrence') {
    return {
      ok: false,
      reason: `kind=${JSON.stringify(kindRaw)} 是宽口径登记，AI 通道只接受 occurrence（登记具体位置）；`
        + '整条规则/整个文件请由人工运行 scripts/fp-entry.mjs add --kind rule|file --confirm-broad，'
        + '或先提议再人工 promote。',
    }
  }

  const authorization = asText(args.user_authorization)
  const authChars = [...authorization].length
  if (authChars === 0) {
    return {
      ok: false,
      reason: '缺少 user_authorization：登记误报必须带用户在本会话最近消息中明确要求/同意登记的原话片段；'
        + '没有用户授权不能登记，AI 不能自行编造授权文本或自行豁免。',
    }
  }
  if (authChars < FP_MIN_AUTHORIZATION_CHARS) {
    return {
      ok: false,
      reason: `user_authorization 太短（${authChars} 字，至少 ${FP_MIN_AUTHORIZATION_CHARS} 字）：`
        + '请原样引用用户在本会话最近消息里明确授权登记这条误报的那一段话。',
    }
  }
  // 硬门：核对 user_authorization 是否为本会话最近真实用户消息的原话片段。
  const authorizationGate = checkUserAuthorization(sessionId, authorization, { minChars: FP_MIN_AUTHORIZATION_CHARS })
  if (!authorizationGate.ok) return { ok: false, reason: authorizationGate.reason }

  const ruleId = typeof args.rule_id === 'string' ? args.rule_id.trim().toUpperCase() : ''
  if (!FP_RULE_ID_RE.test(ruleId)) {
    return {
      ok: false,
      reason: `rule_id 不合法：${JSON.stringify(args.rule_id ?? '')}（应形如 AGENT-SEC-36：大写字母开头，3..49 位大写字母/数字/连字符）`,
    }
  }
  const reason = asText(args.reason)
  if (!isReasonSubstantial(reason)) {
    return { ok: false, reason: 'reason 必填且至少 12 个字：写清为什么这处判据是误报（不要只复述告警）' }
  }
  if (typeof args.file !== 'string' || args.file.trim().length === 0) {
    return { ok: false, reason: '缺少 file：必须给出误报所在文件（相对项目根的路径，必须真实存在）' }
  }
  if (args.snippet !== undefined && args.snippet !== null && typeof args.snippet !== 'string') {
    return { ok: false, reason: 'snippet 必须是字符串（该行代码片段）' }
  }
  const hasLine = args.line !== undefined && args.line !== null && args.line !== ''
  const hasSnippet = typeof args.snippet === 'string' && args.snippet.trim().length > 0
  if (!hasLine && !hasSnippet) {
    return { ok: false, reason: '缺少定位信息：line（第几行）与 snippet（代码片段）至少给一个' }
  }
  let line = 0
  if (hasLine) {
    line = Number(args.line)
    if (!Number.isInteger(line) || line <= 0) {
      return { ok: false, reason: `line 必须是正整数（第几行），收到 ${JSON.stringify(args.line)}` }
    }
  }
  let expiresDays = FP_MAX_EXPIRES_DAYS
  if (args.expires_days !== undefined && args.expires_days !== null) {
    expiresDays = Number(args.expires_days)
    if (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > FP_MAX_EXPIRES_DAYS) {
      return { ok: false, reason: `expires_days 必须是 1..${FP_MAX_EXPIRES_DAYS} 之间的整数，收到 ${JSON.stringify(args.expires_days)}` }
    }
  }
  const evidence = typeof args.evidence === 'string' ? args.evidence.trim() : ''
  const registered = registerFpEntry({
    root,
    ruleId,
    kind: 'occurrence',
    file: args.file,
    line,
    snippet: typeof args.snippet === 'string' ? args.snippet : '',
    reason,
    source: FP_AGENT_SOURCE,
    evidence,
    expiresDays,
    createdBy: 'agent',
    extra: {
      operator: 'agent',
      authorization_source: FP_AGENT_AUTHORIZATION_SOURCE,
      authorization_note: authorization,
      session_id: typeof sessionId === 'string' ? sessionId : '',
    },
    now,
    findings,
  })
  if (!registered.ok) return { ok: false, reason: registered.reason }
  return {
    ok: true,
    result: {
      ok: true,
      added: 1,
      entry: registered.entry,
      total: registered.total,
      ...(registered.note ? { note: registered.note } : {}),
    },
  }
}
