/**
 * 梦的声明级引用（Synthadoc 的 claim → `file:line`，重写实现）。
 *
 * 目标只有一个：让「梦里的每句话能不能被点开核对」变成一个可数的状态，
 * 而不是一段 LLM 写的小说。三条判据：
 *   - 每条论断要么带行内引用 `^[path:Lstart-Lend]`，要么显式记「未溯源」；
 *   - 引用能被定位（文件在、行区间在且非空）才算 grounded；定位失败记 broken；
 *   - 未溯源的论断仍然展示，但不能被当成已验证结论——这是**下限**，不是通过。
 *
 * 刻意不做「语义忠实度」：那需要 LLM 判断，与「判定要可复算」冲突。这里只做
 * 确定性部分（行区间存在且非空），并在文案里写明边界。
 *
 * 只用 `node:` 内置。
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize, relative, sep } from 'node:path'

/** 行内引用：`^[src/a.js:L10-L20]` / `^[src/a.js:L10]`（大小写与全角冒号都兼容）。 */
const CITATION = /\^\[([^\[\]:：]+)[:：]L(\d+)(?:\s*[-–]\s*L?(\d+))?\]/u

/** 生命周期五态；只有 active / stale 允许进注入。 */
export const CLAIM_STATES = Object.freeze(['draft', 'active', 'contradicted', 'stale', 'archived'])

/** 允许进注入的状态：索引即信任范围。 */
export const INJECTABLE_STATES = Object.freeze(['active', 'stale'])

/** 引用可定位状态。 */
export const CITE_STATUS = Object.freeze(['cited', 'uncited', 'broken'])

/**
 * 论断 id：去掉引用后的正文哈希。改一个字就换 id——不给「改了正文还沿用旧状态」
 * 留后门。
 * @param {string} text
 * @returns {string}
 */
export function claimId(text) {
  const normalized = String(text ?? '')
    .replace(CITATION, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return createHash('sha1').update(normalized, 'utf8').digest('hex').slice(0, 12)
}

/**
 * 从一行里取引用。
 * @param {string} line
 * @returns {{ file: string, startLine: number, endLine: number, raw: string } | null}
 */
export function citationOf(line) {
  const match = CITATION.exec(String(line ?? ''))
  if (match === null) return null
  const start = Number(match[2])
  const end = match[3] === undefined ? start : Number(match[3])
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) return null
  return { file: match[1].trim(), startLine: start, endLine: end, raw: match[0] }
}

/**
 * 把 DREAM.md 拆成论断。
 *
 * 跳过：frontmatter、标题、分隔线、空行、代码围栏内的内容（围栏里的行是示例，
 * 不是论断）。保留：列表项与普通段落行。
 *
 * @param {string} markdown
 * @returns {Array<{ id: string, text: string, line: number, citation: any, status: 'cited'|'uncited' }>}
 */
export function parseClaims(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/)
  /** @type {Array<any>} */
  const claims = []
  let inFence = false
  let inFrontmatter = false
  let frontmatterSeen = 0

  for (const [index, raw] of lines.entries()) {
    const line = raw.trim()
    if (index === 0 && line === '---') {
      inFrontmatter = true
      frontmatterSeen = 1
      continue
    }
    if (inFrontmatter) {
      if (line === '---') {
        inFrontmatter = false
        continue
      }
      frontmatterSeen += 1
      if (frontmatterSeen > 200) inFrontmatter = false
      continue
    }
    if (/^```/u.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (line.length === 0) continue
    if (/^#{1,6}\s/u.test(line)) continue
    if (/^([-*_])\1{2,}$/u.test(line)) continue
    // 纯结构行（章节标记）不算论断。
    if (/^[|>]/u.test(line)) continue

    const text = line.replace(/^[-*+]\s+/u, '').trim()
    if (text.length < 4) continue
    const citation = citationOf(text)
    claims.push({
      id: claimId(text),
      text,
      line: index + 1,
      citation,
      status: citation === null ? 'uncited' : 'cited',
    })
  }
  return claims
}

/**
 * 确定性核验引用：文件能读、行区间非空。
 *
 * **边界（必须原样转述）**：这只回答「引用的行存不存在」，不回答「那几行是否支持
 * 这句话」。语义忠实度需要 LLM，与可复算冲突，故不做。
 *
 * @param {{ file: string, startLine: number, endLine: number }} citation
 * @param {{ projectRoot?: string, readFile?: (path: string) => string, exists?: (path: string) => boolean }} [options]
 * @returns {{ ok: boolean, reason: string, lines?: number }}
 */
export function verifyCitation(citation, options = {}) {
  const file = String(citation?.file ?? '')
  if (file.length === 0) return { ok: false, reason: '引用没有文件路径' }
  const root = typeof options.projectRoot === 'string' ? options.projectRoot : ''
  if (isAbsolute(file)) return { ok: false, reason: '引用必须是项目内相对路径（绝对路径不可移植）' }
  if (file.split(/[\\/]/u).includes('..')) return { ok: false, reason: '引用路径越界（含 ..）' }

  const target = root.length > 0 ? join(root, normalize(file)) : file
  if (root.length > 0) {
    const rel = relative(root, target)
    if (rel === '..' || rel.startsWith(`..${sep}`)) return { ok: false, reason: '引用路径越界' }
  }

  const exists = typeof options.exists === 'function' ? options.exists : path => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  }
  if (!exists(target)) return { ok: false, reason: `引用的文件不存在：${file}` }

  let text
  try {
    text = typeof options.readFile === 'function' ? options.readFile(target) : readFileSync(target, 'utf8')
  } catch (error) {
    return { ok: false, reason: `引用的文件读不出来：${String(error?.message ?? error)}` }
  }
  const total = text.split(/\r?\n/u).length
  if (citation.startLine > total) {
    return { ok: false, reason: `引用行号越界：${file}:${citation.startLine} 超出文件 ${total} 行` }
  }
  const slice = text.split(/\r?\n/u).slice(citation.startLine - 1, citation.endLine)
  if (slice.join('').trim().length === 0) {
    return { ok: false, reason: `引用行区间为空：${file}:${citation.startLine}-${citation.endLine}` }
  }
  return { ok: true, reason: '', lines: slice.length }
}

/**
 * 审计整篇梦：逐条给 cited / uncited / broken。
 *
 * 没有 `projectRoot` 时只解析、不核验定位（`verified:false`）——不假装核过，
 * 也不把「没核」记成 broken。
 *
 * @param {string} markdown
 * @param {{ projectRoot?: string, readFile?: Function, exists?: Function }} [options]
 * @returns {{
 *   claims: Array<any>,
 *   cited: number, uncited: number, broken: number, total: number,
 *   verified: boolean,
 *   groundedRate: number | null,
 * }}
 */
export function auditClaims(markdown, options = {}) {
  const canVerify = typeof options.projectRoot === 'string' && options.projectRoot.length > 0
  const maxVerify = Number.isInteger(options.maxVerify) && options.maxVerify > 0 ? options.maxVerify : 50
  let verifiedCount = 0
  const claims = parseClaims(markdown).map(claim => {
    if (claim.citation === null) return claim
    if (!canVerify) return { ...claim, status: 'cited', unverified: true }
    // 有上限：一篇梦引用几百个文件时，注入不能变成全仓 IO。
    if (verifiedCount >= maxVerify) return { ...claim, status: 'cited', unverified: true }
    verifiedCount += 1
    const checked = verifyCitation(claim.citation, options)
    return { ...claim, status: checked.ok ? 'cited' : 'broken', brokenReason: checked.ok ? undefined : checked.reason }
  })
  const total = claims.length
  const cited = claims.filter(claim => claim.status === 'cited').length
  const uncited = claims.filter(claim => claim.status === 'uncited').length
  const broken = claims.filter(claim => claim.status === 'broken').length
  return {
    claims,
    cited,
    uncited,
    broken,
    total,
    verified: canVerify,
    groundedRate: total === 0 || !canVerify ? null : cited / total,
  }
}

/**
 * 注入用的一行溯源小结。**不冒充结论**：未溯源与引用失效都如实计数。
 * @param {{ cited: number, uncited: number, broken: number, total: number, verified?: boolean, groundedRate: number|null }} audit
 * @returns {string}
 */
export function renderClaimSummary(audit) {
  if (audit.total === 0) return '[梦·溯源] 本篇没有可识别的论断，引用状态不可评'
  if (audit.verified === false) {
    const lines = [
      `[梦·溯源] ${audit.total} 条论断：带行内引用 ${audit.cited} 条（本轮未核验定位）、未溯源 ${audit.uncited} 条`,
      '带引用不等于引用成立：采信前回工具核验当次行区间。',
    ]
    return lines.join('\n')
  }
  const rate = audit.groundedRate === null ? '不可算' : `${Math.round(audit.groundedRate * 100)}%`
  const lines = [
    `[梦·溯源] ${audit.total} 条论断：带行内引用且可定位 ${audit.cited}、未溯源 ${audit.uncited}、引用失效 ${audit.broken}（可定位率 ${rate}）`,
  ]
  if (audit.uncited > 0) lines.push('未溯源的论断只能当假设：引用前先回工具取证据，不要转述成已核结论。')
  if (audit.broken > 0) lines.push('引用失效说明梦引用的行已经变了：先重新核验，再决定是否采信。')
  return lines.join('\n')
}

/**
 * 生命周期过滤：只有 active / stale 进注入，未登记的按 active 处理（梦是内核
 * 写的，默认没有生命周期账；账本存在时才可能压住某条）。
 *
 * @param {Array<any>} claims
 * @param {{ stateOf?: (id: string) => string | undefined } | null} lifecycle
 * @returns {{ kept: Array<any>, withheld: Array<{ id: string, state: string, text: string }> }}
 */
export function partitionClaims(claims, lifecycle) {
  if (lifecycle === null || lifecycle === undefined || typeof lifecycle.stateOf !== 'function') {
    return { kept: Array.isArray(claims) ? claims : [], withheld: [] }
  }
  const kept = []
  const withheld = []
  for (const claim of Array.isArray(claims) ? claims : []) {
    const state = lifecycle.stateOf(claim.id)
    if (state === undefined || INJECTABLE_STATES.includes(state)) {
      kept.push(claim)
      continue
    }
    withheld.push({ id: claim.id, state, text: claim.text })
  }
  return { kept, withheld }
}
