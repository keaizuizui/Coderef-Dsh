/**
 * 误报登记表（fp-store）：运行时唯一真源。
 *
 * 数据落在项目自己的 `.coderef/dsh/false-positives.json`（运行时产物，不进 git），
 * 结构为 `{ version: 1, entries: [...] }`。四个出口共用这一份判定：
 *   - 人话报告（`report/tech-plain.js`）
 *   - 常驻巡检（`resident/scan-probe.js`）
 *   - 模型侧审计（`tools/declarations/audit.js`）
 *   - 指标 / 规则账本（`metrics/indicators.js`）
 *
 * 三条纪律（每一条都对应一次踩过的坑）：
 *   1. **误报是人的判定，AI 只能在用户明确授权后执行登记**。写入口有两个：
 *      人工脚本 `scripts/fp-entry.mjs`（可登记 rule/file 宽口径、停用与 promote）；
 *      宿主工具 `coderef_whitelist(action=add)`——必须带 `user_authorization`
 *      （本会话最近用户消息里明确授权登记的原话片段，宿主用 user-notice 记录核对；
 *      模型自编/改写会被硬门拒绝），只登记 occurrence 具体位置，
 *      `source='agent-authorized'`，并把 operator/authorization_source/
 *      authorization_note/session_id 一并落盘供审计（见 `fp-register.js`）。
 *      没有授权的模型推断仍只能往 `fp-proposals.jsonl` 里提议（无过滤效力，见 `fp-proposal.js`）。
 *   2. **读不出来就明说**。文件不存在 = 还没人登记（空表）；JSON 坏了、结构不对、
 *      版本不认识 = 抛 `FpStoreError`。绝不静默当空表——那等于把已登记的误报
 *      重新报给用户，而且没人知道为什么。
 *   3. **指纹失配宁可不抑制**。源码改动后 `occurrence` 条目的指纹对不上，
 *      就当作没登记（继续报），不按规则/文件模糊吞掉。
 *
 * 条目字段（至少）：
 *   id / kind(occurrence|rule|file) / rule_id / fingerprint / file / line_hint /
 *   reason / source / evidence / created_by / created_at / expires_at /
 *   status(active|expired|disabled)
 *
 * 过期语义：`expires_at` 到点后自动降级为「只标注、不过滤」——报告里照常列出，
 * 但加一句「这条登记已过期，等你复核」。`status` 仍是 `active`，是否过期由时间算。
 */
import { createHash } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { ruleIdOfTitle } from './known-false-positives.js'
import { compareScope } from './scope-match.js'

/** 数据文件版本。结构变动必须升版本，不认识的版本直接报错。 */
export const FP_STORE_VERSION = 1

/** 三种登记粒度。`rule` / `file` 是宽口径，登记时必须显式确认。 */
export const FP_KINDS = Object.freeze(['occurrence', 'rule', 'file'])

/** 条目状态。`expired` 一般由时间自动推导，也允许人手动落成该状态。 */
export const FP_STATUSES = Object.freeze(['active', 'expired', 'disabled'])

/**
 * 判定来源，四选一：
 *   - human            人工复核后直接登记（scripts/fp-entry.mjs）
 *   - agent-proposal   模型提议、人工用 `fp-entry.mjs promote` 转正
 *   - migration        从旧 `wl_*.json` 迁移过来的历史条目
 *   - agent-authorized AI 收到用户明确授权后经 coderef_whitelist(action=add) 登记的具体位置误报
 *                      （只允许 occurrence；条目带 authorization_note / session_id 审计字段）
 */
export const FP_SOURCES = Object.freeze(['human', 'agent-proposal', 'migration', 'agent-authorized'])

/** 默认有效期：180 天。到期自动降级为只标注。 */
export const FP_DEFAULT_TTL_DAYS = 180

/** 相对项目根的固定位置。 */
export const FP_STORE_REL = join('.coderef', 'dsh', 'false-positives.json')
export const FP_PROPOSALS_REL = join('.coderef', 'dsh', 'fp-proposals.jsonl')

const DAY_MS = 24 * 60 * 60 * 1000
const FP_FINGERPRINT_RE = /^[0-9a-f]{16}$/
const SNIPPET_LIMIT = 200

/** 读取/结构问题统一抛它，调用方据此明确告警，而不是当空表。 */
export class FpStoreError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'FpStoreError'
  }
}

/** @param {string} root @returns {string} */
export function fpStorePath(root) {
  return join(String(root ?? ''), FP_STORE_REL)
}

/** @param {string} root @returns {string} */
export function fpProposalsPath(root) {
  return join(String(root ?? ''), FP_PROPOSALS_REL)
}

/**
 * 规范化代码片段：去首尾空白、压缩连续空白、去注释、截断 200 字符。
 *
 * 去注释是启发式的：`//` 与 `/* *\/` 按 JS 处理，行首/空白后的 `#` 按 Python 处理。
 * 宁可多去掉一点，也不要让同一行因为注释改动而指纹漂移。
 *
 * @param {unknown} snippet
 * @returns {string}
 */
export function normalizeSnippet(snippet) {
  let text = String(snippet ?? '')
  // 块注释先删，避免其中的 // 被当成行注释后留下半截。
  text = text.replace(/\/\*[\s\S]*?\*\//g, ' ')
  text = text.replace(/\/\/[^\n]*/g, ' ')
  text = text.replace(/(^|\s)#[^\n]*/g, ' ')
  return text.trim().replace(/\s+/g, ' ').slice(0, SNIPPET_LIMIT)
}

/**
 * 指纹：`sha256(rule_id + "\n" + relpath + "\n" + normalize(snippet))[:16]`。
 *
 * @param {{ ruleId?: unknown, rule_id?: unknown, relPath?: unknown, rel_path?: unknown, snippet?: unknown }} input
 * @returns {string} 16 位小写十六进制
 */
export function fingerprintOf(input = {}) {
  const ruleId = asText(input.ruleId ?? input.rule_id).toUpperCase()
  const relPath = toPosix(asText(input.relPath ?? input.rel_path))
  const snippet = normalizeSnippet(input.snippet)
  return createHash('sha256').update(`${ruleId}\n${relPath}\n${snippet}`).digest('hex').slice(0, 16)
}

/**
 * 从 finding 里取规则 ID。与报告/巡检同口径：显式 `rule`/`code` 优先，其次标题
 * 开头的 `[RULE-ID]`。
 * @param {any} finding
 * @returns {string}
 */
export function ruleIdOfFinding(finding) {
  const explicit = asText(finding?.rule ?? finding?.code).toUpperCase()
  if (/^[A-Z][A-Z0-9-]*$/.test(explicit)) return explicit
  return ruleIdOfTitle(asText(finding?.title))
}

/**
 * finding 的相对路径（相对项目根，posix 分隔符）。
 * @param {any} finding
 * @param {string} root
 * @returns {string}
 */
export function relPathOfFinding(finding, root) {
  const raw = asText(finding?.file ?? finding?.file_path ?? finding?.path)
  if (raw.length === 0) return ''
  const base = asText(root)
  if (base.length > 0 && isAbsolute(raw)) {
    const rel = relative(resolve(base), resolve(raw))
    // 跑到项目根外面就保留绝对路径：至少不会把两个不同项目拼成同一个键。
    return toPosix(rel.startsWith('..') ? raw : rel)
  }
  return toPosix(raw.replace(/^\.\//, ''))
}

/**
 * 在文件里按规范化片段定位，返回离 line_hint 最近的命中行。
 * 多命中时不猜第一条：同一行片段在文件里出现多次很常见（复制粘贴），
 * 取离登记行最近的才是「这一处」。
 *
 * @param {string} fileText
 * @param {unknown} snippet
 * @param {number} [lineHint]
 * @returns {{ line: number, text: string } | null}
 */
export function locateSnippet(fileText, snippet, lineHint = 0) {
  const target = normalizeSnippet(snippet)
  if (target.length === 0 || typeof fileText !== 'string') return null
  const hint = Number.isFinite(Number(lineHint)) && Number(lineHint) > 0 ? Number(lineHint) : 0
  let best = null
  const lines = fileText.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!normalizeSnippet(line).includes(target)) continue
    const lineNo = index + 1
    const distance = hint === 0 ? lineNo : Math.abs(lineNo - hint)
    if (best === null || distance < best.distance) best = { line: lineNo, text: line, distance }
  }
  return best === null ? null : { line: best.line, text: best.text }
}

/**
 * finding 的指纹。拿不到源码（文件不可读、没有片段也没有行号）时返回 null——
 * 调用方必须把它当成「不能证明是这条误报」，而不是命中。
 *
 * @param {any} finding
 * @param {{ root?: string, fs?: any, cache?: Map<string, string | null> }} [context]
 * @returns {string | null}
 */
export function fingerprintForFinding(finding, context = {}) {
  const ruleId = ruleIdOfFinding(finding)
  if (ruleId.length === 0) return null
  const rel = relPathOfFinding(finding, asText(context.root))
  if (rel.length === 0) return null

  let snippet = asText(finding?.snippet ?? finding?.code_excerpt ?? finding?.line_content)
  if (snippet.length === 0) {
    const line = Number(finding?.line ?? finding?.line_no ?? finding?.row)
    const text = readSource(rel, context)
    if (text === null || !Number.isFinite(line) || line <= 0) return null
    snippet = text.split('\n')[Math.trunc(line) - 1] ?? ''
  }
  if (normalizeSnippet(snippet).length === 0) return null
  return fingerprintOf({ ruleId, relPath: rel, snippet })
}

/**
 * 读源码（带缓存）；读不到返回 null，绝不抛给调用方。
 * @param {string} rel
 * @param {{ root?: string, fs?: any, cache?: Map<string, string | null> }} context
 * @returns {string | null}
 */
function readSource(rel, context) {
  const root = asText(context.root)
  if (root.length === 0) return null
  const cache = context.cache instanceof Map ? context.cache : null
  if (cache !== null && cache.has(rel)) return cache.get(rel)
  const io = context.fs && typeof context.fs === 'object' ? context.fs : nodeFs
  let text = null
  try {
    text = io.readFileSync(join(root, rel), 'utf8')
    if (typeof text !== 'string') text = text === null || text === undefined ? null : String(text)
  } catch {
    text = null
  }
  if (cache !== null) cache.set(rel, text)
  return text
}

/**
 * 条目当前状态。过期由时间推导，不依赖人手改 `status`。
 * @param {any} entry
 * @param {number} [now]
 * @returns {'active'|'expired'|'disabled'}
 */
export function entryState(entry, now = Date.now()) {
  if (entry?.status === 'disabled') return 'disabled'
  if (entry?.status === 'expired') return 'expired'
  const expires = Date.parse(asText(entry?.expires_at))
  if (!Number.isFinite(expires)) return 'expired'
  return now > expires ? 'expired' : 'active'
}

/**
 * 仍然生效（未过期、未停用）的条目。
 * @param {any[]} entries
 * @param {number} [now]
 * @returns {any[]}
 */
export function activeEntries(entries, now = Date.now()) {
  return asArray(entries).filter(entry => entryState(entry, now) === 'active')
}

/**
 * 已过期（到期自动降级）的条目。
 * @param {any[]} entries
 * @param {number} [now]
 * @returns {any[]}
 */
export function expiredEntries(entries, now = Date.now()) {
  return asArray(entries).filter(entry => entryState(entry, now) === 'expired')
}

/**
 * 单条登记是否命中一条 finding。
 *
 * - `rule`：规则 ID 相同即命中，不看文件/行（宽口径，登记时已要求显式确认）。
 * - `file`：文件相同（可选再按 rule_id 收窄）。
 * - `occurrence`：规则相同且指纹相同。指纹算不出来 = 不命中。
 *
 * @param {any} entry
 * @param {any} finding
 * @param {{ root?: string, fs?: any, now?: number, cache?: Map<string, string | null> }} [context]
 * @returns {boolean}
 */
export function matchFp(entry, finding, context = {}) {
  return matchEntry(entry, finding, context) !== null
}

/**
 * 命中时返回 `{ entry, state }`，未命中返回 null。
 * @param {any} entry
 * @param {any} finding
 * @param {{ root?: string, fs?: any, now?: number, cache?: Map<string, string | null> }} [context]
 * @returns {{ entry: any, state: 'active'|'expired' } | null}
 */
export function matchEntry(entry, finding, context = {}) {
  if (entry === null || typeof entry !== 'object') return null
  const state = entryState(entry, Number.isFinite(context.now) ? context.now : Date.now())
  if (state === 'disabled') return null

  const ruleId = ruleIdOfFinding(finding)
  const entryRule = asText(entry.rule_id).toUpperCase()
  if (entryRule.length > 0 && ruleId !== entryRule) return null

  // 适用范围：登记写了 scope 就只在该范围内生效——当前 finding 不在适用范围
  // 内就不能拿这条登记去过滤（不把旧范围成立的豁免套到新范围头上）。
  // 没写 scope 的旧条目保持原有行为（宽口径按 kind 匹配，不因缺 scope 被拒）。
  if (entry.scope !== undefined && entry.scope !== null) {
    const findingFile = relPathOfFinding(finding, asText(context.root))
    const verdict = compareScope(entry.scope, { path: findingFile })
    if (verdict.state !== 'applies') return null
  }

  if (entry.kind === 'rule') {
    // 规则级登记必须写 rule_id：没有规则的「整个规则」没有意义。
    return entryRule.length === 0 ? null : { entry, state }
  }
  if (entry.kind === 'file') {
    const entryFile = toPosix(asText(entry.file))
    if (entryFile.length === 0) return null
    const findingFile = relPathOfFinding(finding, asText(context.root))
    if (findingFile.length === 0) return null
    return sameFile(entryFile, findingFile) ? { entry, state } : null
  }
  if (entry.kind !== 'occurrence') return null

  const expected = asText(entry.fingerprint).toLowerCase()
  if (!FP_FINGERPRINT_RE.test(expected)) return null
  const actual = fingerprintForFinding(finding, context)
  if (actual === null || actual !== expected) return null
  return { entry, state }
}

/**
 * 按条目顺序找第一条生效的命中；没有返回 null。
 *
 * @param {any} finding
 * @param {any[]} entries
 * @param {{ root?: string, fs?: any, now?: number, cache?: Map<string, string | null> }} [context]
 * @returns {any | null}
 */
export function fpForFinding(finding, entries, context = {}) {
  // 过期条目在前面时不能挡住后面的生效条目：逐个找，只返回生效的那条。
  for (const entry of asArray(entries)) {
    const hit = matchEntry(entry, finding, context)
    if (hit !== null && hit.state === 'active') return hit.entry
  }
  return null
}

/**
 * 找一个命中并带状态（active / expired）。用于「过期只标注、不过滤」。
 *
 * @param {any} finding
 * @param {any[]} entries
 * @param {{ root?: string, fs?: any, now?: number, cache?: Map<string, string | null> }} [context]
 * @returns {{ entry: any, state: 'active'|'expired' } | null}
 */
export function fpMatchForFinding(finding, entries, context = {}) {
  for (const entry of asArray(entries)) {
    const hit = matchEntry(entry, finding, context)
    if (hit !== null) return hit
  }
  return null
}

/**
 * 读取登记表。文件不存在 = 还没登记（空表）；其余问题一律抛 `FpStoreError`。
 *
 * @param {{ root?: string, fs?: any }} [options]
 * @returns {{ path: string, version: number, entries: any[], exists: boolean }}
 */
export function loadFpStore({ root, fs } = {}) {
  const base = asText(root)
  if (base.length === 0) throw new FpStoreError('误报登记读取失败：没有项目根，无法定位 false-positives.json')
  const io = fs && typeof fs === 'object' ? fs : nodeFs
  const path = fpStorePath(base)

  let text
  try {
    text = io.readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { path, version: FP_STORE_VERSION, entries: [], exists: false }
    throw new FpStoreError(`误报登记读取失败（${path}）：${String(error?.message ?? error)}`)
  }
  if (typeof text !== 'string') text = String(text ?? '')

  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw new FpStoreError(`误报登记文件损坏（${path}）：${String(error?.message ?? error)}`)
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new FpStoreError(`误报登记结构不对（${path}）：顶层必须是对象`)
  }
  if (data.version !== FP_STORE_VERSION) {
    throw new FpStoreError(
      `误报登记版本不认识（${path}）：文件是 ${JSON.stringify(data.version)}，本插件只认 ${FP_STORE_VERSION}`,
    )
  }
  if (!Array.isArray(data.entries)) {
    throw new FpStoreError(`误报登记结构不对（${path}）：entries 必须是数组`)
  }
  validateEntries(data.entries, path)
  return { path, version: data.version, entries: data.entries, exists: true }
}

/**
 * 校验一组条目（字段 + id 唯一）。供读取与回归门（夹具 store）共用，
 * 避免「夹具能过、运行时才炸」。
 *
 * @param {any[]} entries
 * @param {string} [label]
 * @returns {any[]} 原数组
 */
export function validateEntries(entries, label = 'entries') {
  if (!Array.isArray(entries)) {
    throw new FpStoreError(`误报登记结构不对（${label}）：entries 必须是数组`)
  }
  entries.forEach((entry, index) => validateEntry(entry, index, label))
  const ids = new Set()
  for (const entry of entries) {
    if (ids.has(entry.id)) throw new FpStoreError(`误报登记有重复 id（${label}）：${entry.id}`)
    ids.add(entry.id)
  }
  return entries
}

/**
 * 原子写入（先写临时文件再 rename）。调用方是人工脚本 `scripts/fp-entry.mjs`
 * 与宿主受控登记通道（`fp-register.js` 的 `registerFpEntry`，仅在带用户授权时执行）。
 *
 * @param {{ root?: string, fs?: any, entries: any[] }} options
 * @returns {string} 写入路径
 */
export function writeFpStore({ root, fs, entries } = {}) {
  const base = asText(root)
  if (base.length === 0) throw new FpStoreError('误报登记写入失败：没有项目根')
  const io = fs && typeof fs === 'object' ? fs : nodeFs
  const path = fpStorePath(base)
  const list = asArray(entries)
  list.forEach((entry, index) => validateEntry(entry, index, path))
  // 撤回黏性（吸收 ClearAI 的 retracted 只能人做）：一条已被停用的登记，
  // 不允许被某次写盘静默改回 active（哪怕是「新增一条同 id 的 active」）。
  // 要重新启用，必须由人显式做（删掉旧 disabled 记录或换新 id 并写明理由），
  // 不能靠一次普通的写表把它「洗白」。
  try {
    const previous = loadFpStore({ root: base, fs: io }).entries
    const disabledBefore = new Map()
    for (const old of previous) {
      if (old?.status === 'disabled' && asText(old.id).length > 0) disabledBefore.set(asText(old.id), old)
    }
    for (const next of list) {
      const id = asText(next?.id)
      const old = disabledBefore.get(id)
      if (old === undefined) continue
      if (next?.status !== 'disabled') {
        throw new FpStoreError(
          `误报登记写入拒绝：条目 ${id} 已被停用（人做的撤回），不得静默改回 ${String(next?.status ?? '未填')}；`
          + '要重新启用必须由人显式处理（写下新的理由并换新条目 id），不能靠一次普通写表复活。',
        )
      }
    }
  } catch (error) {
    if (error instanceof FpStoreError) throw error
    // 旧表读不出来（第一次写/坏文件）：不阻断写入，交给 loadFpStore 的正常错误路径。
  }
  const payload = `${JSON.stringify({ version: FP_STORE_VERSION, entries: list }, null, 2)}\n`
  // 临时文件名必须唯一：固定 `.tmp` 在同目录并发写时会互相覆盖/抢 rename，
  // 把 A 的内容当成 B 的结果落盘。唯一后缀让「写-改-写」至少不会互踩临时文件。
  // 注意：这只保证单次写入原子与临时文件隔离，不提供跨进程互斥（见文件尾说明）。
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.tmp`
  try {
    io.mkdirSync(dirname(path), { recursive: true })
    io.writeFileSync(tmp, payload, 'utf8')
    io.renameSync(tmp, path)
  } catch (error) {
    try {
      io.unlinkSync?.(tmp)
    } catch { /* 清理失败不掩盖原始错误 */ }
    throw new FpStoreError(`误报登记写入失败（${path}）：${String(error?.message ?? error)}`)
  }
  // 写后回读校验：落盘结果必须能被原样读回，条目 id 顺序与数量一致。
  // rename 成功不等于内容就是我们写的那份（例如并发写者抢先/文件系统异常）。
  let written
  try {
    written = loadFpStore({ root: base, fs: io })
  } catch (error) {
    if (error instanceof FpStoreError) {
      throw new FpStoreError(`误报登记写入后回读失败（${path}）：${error.message}`)
    }
    throw new FpStoreError(`误报登记写入后回读失败（${path}）：${String(error?.message ?? error)}`)
  }
  const expectedIds = list.map(entry => asText(entry.id))
  const actualIds = written.entries.map(entry => asText(entry.id))
  if (expectedIds.length !== actualIds.length || expectedIds.some((id, index) => id !== actualIds[index])) {
    throw new FpStoreError(
      `误报登记写入后回读不一致（${path}）：期望 ${expectedIds.length} 条，读回 ${actualIds.length} 条`
        + '（疑似并发写入覆盖了本次结果）',
    )
  }
  return path
}

/**
 * 一次加载 + 预建匹配器，供四个消费者共用。读失败会抛，调用方必须显式处理。
 *
 * @param {{ root?: string, fs?: any, now?: number }} [options]
 */
export function createFpMatcher({ root, fs, now } = {}) {
  const loaded = loadFpStore({ root, fs })
  const context = {
    root: asText(root),
    fs,
    now: Number.isFinite(now) ? now : Date.now(),
    cache: new Map(),
  }
  return {
    path: loaded.path,
    exists: loaded.exists,
    entries: loaded.entries,
    active: activeEntries(loaded.entries, context.now),
    expired: expiredEntries(loaded.entries, context.now),
    /** @param {any} finding */
    match(finding) {
      const hit = fpMatchForFinding(finding, this.active, context)
      return hit === null ? null : hit.entry
    },
    /** 过期条目命中（只标注、不过滤）。 */
    expiredMatch(finding) {
      const hit = fpMatchForFinding(finding, this.expired, context)
      return hit === null ? null : hit.entry
    },
    /** @param {any} finding */
    reasonOf(finding) {
      const entry = this.match(finding)
      return entry === null ? '' : asText(entry.reason)
    },
  }
}

/**
 * 条目统计（给指标与 verify 用）。
 * @param {any[]} entries
 * @param {number} [now]
 */
export function summarizeEntries(entries, now = Date.now()) {
  const list = asArray(entries)
  const byState = { active: 0, expired: 0, disabled: 0 }
  const byKind = { occurrence: 0, rule: 0, file: 0 }
  for (const entry of list) {
    byState[entryState(entry, now)] += 1
    if (entry?.kind in byKind) byKind[entry.kind] += 1
  }
  return { total: list.length, byState, byKind }
}

/**
 * `--reason` / 新增条目的解释门槛：至少 12 个字（按字符数，中文一个字算一个）。
 * @param {unknown} reason
 * @returns {boolean}
 */
export function isReasonSubstantial(reason) {
  return [...asText(reason)].length >= 12
}

/**
 * 过滤占比：active 条目能命中的 finding 数 / finding 总数。
 * 没有 findings 可算时返回 null（不拿 0 冒充「占比很低」）。
 *
 * @param {any[]} findings
 * @param {any[]} entries
 * @param {{ root?: string, fs?: any, now?: number }} [context]
 * @returns {{ total: number, matched: number, ratio: number, matchedIds: string[] } | null}
 */
export function filteredRatio(findings, entries, context = {}) {
  const list = asArray(findings)
  if (list.length === 0) return null
  const now = Number.isFinite(context.now) ? context.now : Date.now()
  const active = activeEntries(entries, now)
  const cache = new Map()
  const matchedIds = new Set()
  let matched = 0
  for (const finding of list) {
    const hit = fpMatchForFinding(finding, active, { ...context, now, cache })
    if (hit === null) continue
    matched += 1
    matchedIds.add(String(hit.entry.id ?? ''))
  }
  return { total: list.length, matched, ratio: matched / list.length, matchedIds: [...matchedIds] }
}

/** 字段级校验；坏数据必须当场报出来，不能等到过滤时静默失效。 */
function validateEntry(entry, index, path) {
  const at = `entries[${index}]`
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at} 必须是对象`)
  }
  if (asText(entry.id).length === 0) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at} 缺少 id`)
  }
  if (!FP_KINDS.includes(entry.kind)) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at}.kind=${JSON.stringify(entry.kind)} 不是 ${FP_KINDS.join('/')}`)
  }
  if (!FP_STATUSES.includes(entry.status)) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at}.status=${JSON.stringify(entry.status)} 不是 ${FP_STATUSES.join('/')}`)
  }
  if (asText(entry.reason).length === 0) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at} 缺少 reason（误报必须有解释）`)
  }
  if (asText(entry.expires_at).length === 0) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at} 缺少 expires_at（不允许无期限登记）`)
  }
  if (!Number.isFinite(Date.parse(asText(entry.expires_at)))) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at}.expires_at 不是可解析时间`)
  }
  if (asText(entry.source).length > 0 && !FP_SOURCES.includes(entry.source)) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at}.source=${JSON.stringify(entry.source)} 不是 ${FP_SOURCES.join('/')}`)
  }
  if (entry.kind === 'rule' && asText(entry.rule_id).length === 0) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at} 是 rule 条目但没有 rule_id`)
  }
  if (entry.kind === 'file' && asText(entry.file).length === 0) {
    throw new FpStoreError(`误报登记结构不对（${path}）：${at} 是 file 条目但没有 file`)
  }
  if (entry.kind === 'occurrence') {
    if (asText(entry.rule_id).length === 0) {
      throw new FpStoreError(`误报登记结构不对（${path}）：${at} 是 occurrence 条目但没有 rule_id`)
    }
    if (!FP_FINGERPRINT_RE.test(asText(entry.fingerprint).toLowerCase())) {
      throw new FpStoreError(`误报登记结构不对（${path}）：${at}.fingerprint 必须是 16 位十六进制`)
    }
  }
  // AI 受控通道写入的条目必须带齐审计字段：source=agent-authorized 只由
  // coderef_whitelist(action=add) 产生，手造/损坏的条目缺 operator/authorization_note
  // 或把 created_by 写成非 agent，就不该被当成「AI 获用户授权登记」读进来。
  if (entry.source === 'agent-authorized') {
    if (asText(entry.authorization_note).length === 0) {
      throw new FpStoreError(`误报登记结构不对（${path}）：${at} 是 agent-authorized 条目但没有 authorization_note（授权原文/转述）`)
    }
    if (asText(entry.created_by) !== 'agent' || asText(entry.operator) !== 'agent') {
      throw new FpStoreError(`误报登记结构不对（${path}）：${at} 是 agent-authorized 条目，created_by/operator 必须是 agent`)
    }
  }
}

function sameFile(left, right) {
  const a = toPosix(left)
  const b = toPosix(right)
  if (a === b) return true
  // 只有「一绝对一相对」才按后缀比：两边都是相对路径时必须是同一个路径，
  // 否则 `lib/src/a.js` 会被 `src/a.js` 误判成同一文件。
  const absolute = a.startsWith('/')
  if (absolute === b.startsWith('/')) return false
  const abs = absolute ? a : b
  const rel = absolute ? b : a
  return abs.endsWith(`/${rel}`)
}

function toPosix(value) {
  return asText(value).replace(/\\/g, '/').replace(/^\.\//, '')
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

/** 给调用方构造「默认过期时间」用（+180 天，ISO 日期时间）。 */
export function defaultExpiresAt(now = Date.now()) {
  return new Date(now + FP_DEFAULT_TTL_DAYS * DAY_MS).toISOString()
}

/**
 * 「被停用的条目能不能被新登记静默复活」检查（吸收 ClearAI 的 refuted/retracted 黏性）。
 *
 * 停用（`status:'disabled'`）是人做过的判断：「这条判据已不成立 / 已修，不再放过」。
 * 之后再 `add` 一条同样靶子的新条目（同指纹、同 rule+file、同 rule），如果
 * 不拦，就等于把人的停用决定无声地推翻了——台账上看不出「停用又被激活」。
 *
 * 这里给出判定：新条目和某条**已停用**条目打在同一处靶子上时，不算「可自动新增」，
 * 返回那条被停用的条目，由调用方要求人显式处理（复核、改判据、或换 id 写明为什么
 * 上一次停用不再成立）。`disabled` 永远不会被基于这个新条目自动改回 active。
 *
 * 靶子相同 = 判据相同（rule_id 同）+ 位置相同：
 *   - occurrence：fingerprint 相同（同一文件同一片段同一规则）；
 *     另外，宽口径的停用条目覆盖的范围也必须挡住具体位置的新增：
 *     - 已停用 kind='rule' 且 rule_id 相同 → 同规则下任何 occurrence 都算复活；
 *     - 已停用 kind='file' 且 file 相同（该条目 rule_id 相同或为空）→ 算复活。
 *     否则 AI 新增一条同规则的 occurrence 就能绕过「停用不许无声复活」。
 *   - file：file 相同（可再按 rule 收窄）；
 *   - rule：rule_id 相同。
 *
 * @param {any[]} entries 现有条目（含 disabled）
 * @param {any} candidate 拟新增条目
 * @returns {any | null} 命中的被停用条目，或 null
 */
export function disabledRevivedBy(entries, candidate) {
  if (candidate === null || typeof candidate !== 'object') return null
  const cRule = asText(candidate.rule_id).toUpperCase()
  const cKind = candidate.kind
  const cFp = asText(candidate.fingerprint).toLowerCase()
  const cFile = toPosix(asText(candidate.file))
  for (const entry of asArray(entries)) {
    if (entry?.status !== 'disabled') continue
    const eRule = asText(entry.rule_id).toUpperCase()
    if (cRule.length > 0 && eRule.length > 0 && cRule !== eRule) continue
    if (cKind === 'occurrence') {
      // 宽口径停用条目：规则级停用挡住该规则下所有具体位置。
      if (entry.kind === 'rule' && cRule.length > 0 && eRule === cRule) return entry
      // 文件级停用挡住该文件上的具体位置（条目自带 rule_id 时必须同规则）。
      if (entry.kind === 'file' && cRule.length > 0 && cFile.length > 0
        && sameFile(cFile, toPosix(asText(entry.file)))
        && (eRule.length === 0 || eRule === cRule)) {
        return entry
      }
      // 同指纹（同一文件同一片段同一规则）的 occurrence 停用条目。
      if (eRule === cRule && cFp.length > 0 && cFp === asText(entry.fingerprint).toLowerCase()) return entry
      continue
    }
    if (cKind === 'file' && cFile.length > 0 && sameFile(cFile, toPosix(asText(entry.file)))
      && (eRule.length === 0 || cRule === eRule)) {
      return entry
    }
    if (cKind === 'rule' && eRule === cRule && cRule.length > 0) return entry
  }
  return null
}

/** 跨进程锁文件：与 false-positives.json 同目录，名字是 store 路径加 `.lock`。 */
export function fpLockPath(root) {
  return `${fpStorePath(root)}.lock`
}

/** 拿不到锁时的重试间隔（毫秒）。 */
export const FP_LOCK_RETRY_MS = 50
/** 拿不到锁时的默认等待上限（毫秒）：50ms × 40 次 = 2s。 */
export const FP_LOCK_TIMEOUT_MS = 2000
/** 锁文件 mtime 超过这个时间视为陈旧锁（持有进程大概率已异常退出）。 */
export const FP_LOCK_STALE_MS = 30_000

/** 本进程当前持有的锁（可重入，避免同一调用链里嵌套加锁把自己锁死）。 */
const heldLocks = new Set()

/** @param {number} ms */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // 极少数禁止 Atomics.wait 的环境：退化成忙等一小会儿，不引入异步。
    const until = Date.now() + ms
    while (Date.now() < until) { /* spin */ }
  }
}

/**
 * 锁文件是否陈旧：mtime 超过 staleMs，或锁里写的 pid 已经不在运行（ESRCH）。
 * 读不到/解析不了内容时不凭内容判陈旧（可能另一个进程刚创建还没写完），只按 mtime。
 * @param {string} lockPath
 * @param {number} staleMs
 * @param {any} io
 * @param {number} now
 * @returns {boolean}
 */
function isStaleLock(lockPath, staleMs, io, now) {
  let stat
  try {
    stat = io.statSync(lockPath)
  } catch {
    return false
  }
  if (Number.isFinite(stat?.mtimeMs) && now - stat.mtimeMs > staleMs) return true
  let text = ''
  try {
    text = String(io.readFileSync(lockPath, 'utf8'))
  } catch {
    return false
  }
  try {
    const info = JSON.parse(text)
    const pid = Number(info?.pid)
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0)
      } catch (error) {
        if (/** @type {any} */ (error)?.code === 'ESRCH') return true
      }
    }
  } catch { /* 内容不是 JSON：只按 mtime 判 */ }
  return false
}

/**
 * 跨进程文件锁保护「读表 → 合并 → 写表」：独占创建 `<store>.lock`（open 'wx'），
 * 已被占用就短暂重试；陈旧锁（mtime 超过 staleMs 或 pid 已不存在）清理后重试；
 * `finally` 里关闭并只删除自己持有的锁（fn 抛错同样释放）。
 *
 * 同一进程内的嵌套调用可重入（进程内 Set 记录持有中的锁路径），因此
 * `commitFpEntry` 与外层 CLI 命令包装同一把锁不会死锁；fn 必须是同步函数。
 *
 * @template T
 * @param {string} root
 * @param {() => T} fn 锁内要执行的同步函数
 * @param {{ timeoutMs?: number, retryMs?: number, staleMs?: number, fs?: any }} [options]
 * @returns {T}
 */
export function withFpLock(root, fn, options = {}) {
  const base = asText(root)
  if (base.length === 0) throw new FpStoreError('误报登记加锁失败：没有项目根')
  if (typeof fn !== 'function') throw new FpStoreError('误报登记加锁失败：缺少要执行的函数')
  const io = options.fs && typeof options.fs === 'object' ? options.fs : nodeFs
  const retryMs = Number.isFinite(options.retryMs) ? Math.max(0, Number(options.retryMs)) : FP_LOCK_RETRY_MS
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(0, Number(options.timeoutMs)) : FP_LOCK_TIMEOUT_MS
  const staleMs = Number.isFinite(options.staleMs) ? Math.max(0, Number(options.staleMs)) : FP_LOCK_STALE_MS
  const lockPath = fpLockPath(base)
  const lockKey = resolve(lockPath)

  // 可重入：本进程已持有同一把锁（外层 CLI 命令包住 commitFpEntry），直接执行。
  if (heldLocks.has(lockKey)) return fn()

  try {
    io.mkdirSync(dirname(lockPath), { recursive: true })
  } catch (error) {
    throw new FpStoreError(`误报登记加锁失败（无法创建锁目录 ${dirname(lockPath)}）：${String(error?.message ?? error)}`)
  }

  const deadline = Date.now() + timeoutMs
  let fd = null
  let clearedStale = false
  for (;;) {
    try {
      fd = io.openSync(lockPath, 'wx')
      break
    } catch (error) {
      const code = /** @type {any} */ (error)?.code
      if (code !== 'EEXIST') {
        throw new FpStoreError(`误报登记加锁失败（${lockPath}）：${String(error?.message ?? error)}`)
      }
      if (!clearedStale && isStaleLock(lockPath, staleMs, io, Date.now())) {
        try {
          io.unlinkSync(lockPath)
        } catch { /* 另一个进程可能抢先清掉了；继续重试 */ }
        clearedStale = true
        continue
      }
      if (Date.now() >= deadline) {
        throw new FpStoreError(
          `误报登记文件被占用（${lockPath}）：等待 ${timeoutMs}ms 仍拿不到锁（另一个登记/停用/转正可能正在进行，或陈旧锁仍在）——请稍后重试`,
        )
      }
      sleepSync(Math.max(1, retryMs))
    }
  }

  heldLocks.add(lockKey)
  try {
    try {
      io.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    } catch { /* 写锁信息失败不阻断持锁 */ }
    return fn()
  } finally {
    heldLocks.delete(lockKey)
    try {
      io.closeSync(fd)
    } catch { /* ignore */ }
    try {
      io.unlinkSync(lockPath)
    } catch { /* ignore */ }
  }
}

/**
 * 并发写边界（#36 第二轮 review 残余风险，已由上面的 `withFpLock` 收口）：
 * `writeFpStore` 是「唯一临时文件 + rename 原子替换 + 写后回读校验」，保证单次
 * 落盘不半截；跨进程「读表 → 合并新增 → 写表」由 `commitFpEntry`（锁内重新
 * loadFpStore → 防复活/预算 → 追加 → writeFpStore）与 `scripts/fp-entry.mjs`
 * 的 add/disable/promote 共同经 `withFpLock` 串行化，避免两个进程同时登记时
 * 后写者覆盖先写者（last-writer-wins）。
 *
 * 已知剩余边界：锁是进程/文件系统级协作锁，不防 NFS 等不保证 'wx' 原子性的
 * 共享文件系统；持有锁的进程被强杀时锁文件会留下，靠 mtime 过期（默认 30s）
 * 或 pid 不存在（ESRCH）在下次加锁时清理。
 */
export { DAY_MS, SNIPPET_LIMIT, FP_FINGERPRINT_RE }
