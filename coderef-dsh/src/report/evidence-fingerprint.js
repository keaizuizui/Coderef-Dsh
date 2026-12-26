/**
 * 证据指纹：给「一条结论引用了某个文件」这件事绑上一个可复算的内容哈希。
 *
 * 为什么要有：传统结论只记「位置」（文件 + 行号）。文件一改，那个位置上的
 * 内容早已不是结论所依据的东西；若下轮还把旧结论当现行结论读，就等于
 * 「拿旧口径的读数当新事实」。这里提供一个只读的文件内容指纹，让引用可以
 * 被复验：文件哈希一致 = 引用对象还是当时的那份字节；不一致/消失 = 旧结论
 * 已过期，应标「需复检」而不是静默沿用。
 *
 * 纪律（与仓库既有口径一致）：
 * - 只读被引用的文件，不做全仓快照（大仓库担不起，也不该担）；
 * - 读不到文件 / 读失败，明确返回 missing，绝不把「读不到」当成「没变」；
 * - 指纹是确定性纯函数（同样的输入必得同样的值），不依赖时间、mtime 或环境。
 *
 * 取证口径借用 ClearAI（clearai-dsh，Apache-2.0）的引用 sha256 思路，实现完全独立。
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize, resolve, sep } from 'node:path'

/** 指纹版本前缀，便于将来换算法时区分（不换算法就不动）。 */
export const FINGERPRINT_PREFIX = 'sha256:'

/**
 * 文件内容指纹（sha256 hex，带 `sha256:` 前缀）。
 * @param {Buffer|string} content
 * @returns {string}
 */
export function fingerprintContent(content) {
  return `${FINGERPRINT_PREFIX}${createHash('sha256').update(content).digest('hex')}`
}

/**
 * 把一条路径锁进给定根目录之内，挡住 `..` 穿越与绝对路径逃逸。
 * @param {string} root
 * @param {string} file
 * @returns {{ path: string, inside: boolean }}
 */
export function confineToRoot(root, file) {
  const base = resolve(String(root ?? ''))
  if (base.length === 0 || typeof file !== 'string' || file.trim().length === 0) {
    return { path: '', inside: false }
  }
  const candidate = isAbsolute(file) ? resolve(file) : resolve(base, normalize(file))
  const rootWithSep = base.endsWith(sep) ? base : base + sep
  const inside = candidate === base || candidate.startsWith(rootWithSep)
  return { path: candidate, inside }
}

/**
 * 读一个文件并返回它的指纹与摘要信息；读不到就说明原因，绝不冒充「未变」。
 *
 * @param {string} projectRoot 项目根（所有相对路径都相对它解析）
 * @param {string} file 被引用的文件（相对项目根，或绝对路径且必须落在项目内）
 * @returns {{ file: string, sha256: string|null, bytes: number|null, status: 'hashed'|'missing'|'outside-root'|'unreadable', reason?: string }}
 */
export function fingerprintFile(projectRoot, file) {
  if (typeof file !== 'string' || file.trim().length === 0) {
    return { file: String(file ?? ''), sha256: null, bytes: null, status: 'missing', reason: '没有给出被引用的文件路径' }
  }
  const { path, inside } = confineToRoot(projectRoot, file)
  if (!inside) {
    // 仓库边界之外的文件不是「项目里的引用」：拒绝拿它充当证据（也挡住 .. 穿越）。
    return { file, sha256: null, bytes: null, status: 'outside-root', reason: `引用路径在项目根之外，拒绝用它作证据：${file}` }
  }
  try {
    const stat = statSync(path)
    if (!stat.isFile()) {
      return { file, sha256: null, bytes: null, status: 'missing', reason: `引用目标是目录，不是文件：${file}` }
    }
    const content = readFileSync(path)
    return { file, sha256: fingerprintContent(content), bytes: content.length, status: 'hashed' }
  } catch (error) {
    const code = error?.code ?? ''
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { file, sha256: null, bytes: null, status: 'missing', reason: `引用文件不存在：${file}` }
    }
    return { file, sha256: null, bytes: null, status: 'unreadable', reason: `引用文件读不到（${code || '未知错误'}）：${file}` }
  }
}

/**
 * 判断一条带指纹的引用现在是否还成立。
 *
 * 三态，互相不能顶替：
 *   current   指纹仍一致 → 引用对象还是当时那份字节；
 *   stale     指纹变了 / 文件没了 → 旧结论已过期，应标「需复检」而不是继续当真；
 *   unproven  当时就没有指纹（旧版记录）或当时文件就读不到 → 谁也没法说它变没变。
 *
 * @param {string} projectRoot
 * @param {{ file?: string, sha256?: string|null, line?: number|null, status?: string }} ref
 * @returns {{ state: 'current'|'stale'|'unproven', reason: string, now: string|null }}
 */
export function checkReference(projectRoot, ref) {
  const recorded = typeof ref?.sha256 === 'string' && ref.sha256.length > 0 ? ref.sha256 : null
  const file = typeof ref?.file === 'string' ? ref.file : ''
  if (file.length === 0) {
    return { state: 'unproven', reason: '这条引用没有文件路径，无法复验', now: null }
  }
  const now = fingerprintFile(projectRoot, file)
  if (now.status !== 'hashed') {
    return { state: 'stale', reason: `${now.reason}；引用对象已在当时的位置上找不到（或读不到）`, now: null }
  }
  if (recorded === null) {
    // 旧版记录没有指纹：不是「变没变」的问题，是当初就没买这份保险。
    return { state: 'unproven', reason: '这条引用记录里没有指纹（可能是旧版结论），无法判断文件有没有变过', now: now.sha256 }
  }
  if (recorded === now.sha256) {
    return { state: 'current', reason: '引用文件的内容指纹与记录一致（引用对象未变）', now: now.sha256 }
  }
  return { state: 'stale', reason: '引用文件的内容指纹与记录不一致：文件已改，旧结论要重新核过', now: now.sha256 }
}

/**
 * 给一条「发现 / 结论」附上引用指纹（不改原对象，返回新对象）。
 *
 * 只处理它已有的 `file`（可选 `line`）：没有文件就没有指纹，原样返回（不编造）。
 *
 * @param {string} projectRoot
 * @param {any} item 带 `{ file, line? }` 的发现/结论
 * @returns {any} 附 `evidenceFingerprint: { file, line?, sha256|null, bytes?, status, reason? }`
 */
export function attachEvidenceFingerprint(projectRoot, item) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
  const file = typeof item.file === 'string' ? item.file : ''
  if (file.length === 0) return item
  const fp = fingerprintFile(projectRoot, file)
  const fingerprint = {
    file,
    ...(Number.isFinite(Number(item.line)) && item.line !== null ? { line: Number(item.line) } : {}),
    sha256: fp.sha256,
    ...(fp.bytes === null ? {} : { bytes: fp.bytes }),
    status: fp.status,
    ...(typeof fp.reason === 'string' && fp.reason.length > 0 ? { reason: fp.reason } : {}),
  }
  return { ...item, evidenceFingerprint: fingerprint }
}

/**
 * 给一批发现/结论批量附指纹。
 * @param {string} projectRoot
 * @param {any[]} items
 * @returns {any[]}
 */
export function attachEvidenceFingerprints(projectRoot, items) {
  if (!Array.isArray(items)) return []
  return items.map(item => attachEvidenceFingerprint(projectRoot, item))
}

/**
 * 一行「引用指纹」文本（给模型看的，不长）。
 *
 * @param {{ sha256?: string|null, status?: string, file?: string, line?: number|null, reason?: string }|undefined} fp
 * @returns {string}
 */
export function describeFingerprint(fp) {
  if (fp === null || typeof fp !== 'object') return '未附指纹'
  const file = typeof fp.file === 'string' ? fp.file : ''
  if (fp.status === 'hashed' && typeof fp.sha256 === 'string') {
    const short = fp.sha256.length > 20 ? fp.sha256.slice(0, 16) + '…' + fp.sha256.slice(-8) : fp.sha256
    const at = fp.line === null || fp.line === undefined ? '' : `:${fp.line}`
    return `引用指纹 ${file}${at} = ${short}`
  }
  return `引用指纹不可用：${fp.reason ?? `状态 ${fp.status ?? 'unknown'}`}${file ? `（${file}）` : ''}`
}
