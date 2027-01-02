/**
 * 材料指纹 / 快照（6.7.8，收尾包 F；补 ClearAI 悬空项「核验/评审期间材料被改」）。
 *
 * 场景：一次核验或评审开始时，先对「这次要看的材料文件」拍一份 sha256 快照；
 * 结束时（或事后复核时）重新复算，任何文件被改 / 被删 → 快照作废（`ok:false`），
 * 结论不能拿旧材料背书。
 *
 * 纪律：
 *   - 纯只读：从不写盘、不建目录、不删文件；
 *   - 确定性：输入文件列表先去重、再按字典序排序，输出与输入顺序无关；
 *     `digest` 只由「排序后的 path:hash 行」决定（同一份材料两次快照得到同一 digest）；
 *   - 输入容错：非字符串 / 空串 / 重复项过滤；绝对路径、带盘符/UNC 路径、
 *     以及 `..` 跑出 projectRoot 的相对路径一律排除（**不读根外文件**）；
 *   - 读不到如实标注：不存在 → `status:'missing'`，其它读取错误 → `status:'unreadable'`，
 *     绝不编一个空 hash 顶上，也绝不抛错；
 *   - 不带 mtime 进 digest：mtime 会因复制/检出变化，指纹只认内容。
 *
 * 说明（6.7.8）：本模块目前是**可用模块**，尚未接进 audit / verify_findings 的实时流程
 * （它们刚在 6.7.6/6.7.7 改过，避免顺手破坏）；后续接入方式见 `snapshotMaterial` /
 * `verifyMaterial` 的导出。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** 快照 schema 标识。 */
export const MATERIAL_SNAPSHOT_SCHEMA = 'coderef.material-snapshot/1'

const SHA256_RE = /^[0-9a-f]{64}$/

/**
 * 把输入项归一成「项目根内的规范相对路径（POSIX 风格）」；不合法/出根 → null。
 * 纯字面判断，不触碰磁盘（符号链接是否出根不在本函数判断范围）。
 * @param {string} projectRoot
 * @param {unknown} raw
 * @returns {string|null}
 */
function normalizeRelPath(projectRoot, raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0) return null
  // 绝对路径 / 带盘符 / UNC：一律拒绝（不能靠 resolve 把它当相对路径拼进根里）。
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return null
  const posix = trimmed.replace(/\\/g, '/')
  const rootAbs = resolve(projectRoot)
  const abs = resolve(rootAbs, posix)
  const rel = relative(rootAbs, abs)
  if (rel.length === 0) return null
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

/**
 * 读一个根内文件并算 sha256；缺失/读失败如实返回状态，不抛。
 * @param {string} abs
 * @param {string} path 规范相对路径（POSIX）
 * @returns {{ path: string, status: 'ok', sha256: string, bytes: number } | { path: string, status: 'missing' | 'unreadable' }}
 */
function hashOne(abs, path) {
  try {
    const buf = readFileSync(abs)
    return {
      path,
      status: 'ok',
      sha256: createHash('sha256').update(buf).digest('hex'),
      bytes: buf.length,
    }
  } catch (error) {
    const code = error?.code
    const status = code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable'
    return { path, status }
  }
}

/** 一条文件记录 → digest 行（`path:sha256:<hex>` / `path:missing` / `path:unreadable`）。 */
function digestLine(entry) {
  if (entry.status === 'ok') return `${entry.path}:sha256:${entry.sha256}`
  return `${entry.path}:${entry.status}`
}

/** 由（已排序的）文件记录算快照 digest：`sha256:<hex>`。 */
function snapshotDigest(entries) {
  const text = entries.map(digestLine).join('\n')
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}

/**
 * 给一组材料文件拍 sha256 快照（纯只读、确定性）。
 *
 * @param {string} projectRoot 项目根（只读根内相对路径）
 * @param {string[]} files 相对 projectRoot 的文件路径列表（任意顺序，内部排序去重）
 * @returns {{ schema: string, files: Array<{ path: string, status: string, sha256?: string, bytes?: number }>, digest: string }}
 */
export function snapshotMaterial(projectRoot, files) {
  const rootAbs = resolve(typeof projectRoot === 'string' && projectRoot.length > 0 ? projectRoot : '.')
  const list = Array.isArray(files) ? files : []
  /** @type {Set<string>} */
  const seen = new Set()
  for (const raw of list) {
    const rel = normalizeRelPath(rootAbs, raw)
    if (rel !== null) seen.add(rel)
  }
  const paths = [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const entries = paths.map(rel => hashOne(resolve(rootAbs, ...rel.split('/')), rel))
  return { schema: MATERIAL_SNAPSHOT_SCHEMA, files: entries, digest: snapshotDigest(entries) }
}

/**
 * 用当前磁盘内容复算并核验一份快照。
 *
 * 语义：
 *   - 快照里 `status:'ok'` 的文件：现在读不到（缺失）→ 进 `missing`；内容 hash 变了 /
 *     读失败 → 进 `mismatches`（`{ path, expected, actual }`，actual 是当前 sha256 或
 *     `'unreadable'`）；
 *   - 快照里本就 `missing`/`unreadable` 的文件：现在仍读不到 → 一致；现在读得到了 →
 *     进 `mismatches`（`expected` 为快照状态，`actual` 为 `sha256:<hex>`）；
 *   - 畸形快照（非对象 / files 非数组）→ `{ ok:false, mismatches:[], missing:[] }`，不抛；
 *   - `ok` 当且仅当 `mismatches` 与 `missing` 都为空。
 *
 * @param {string} projectRoot
 * @param {any} snapshot snapshotMaterial 的返回值（或同结构对象）
 * @returns {{ ok: boolean, mismatches: { path: string, expected: any, actual: any }[], missing: string[] }}
 */
export function verifyMaterial(projectRoot, snapshot) {
  /** @type {{ path: string, expected: any, actual: any }[]} */
  const mismatches = []
  /** @type {string[]} */
  const missing = []
  if (snapshot === null || typeof snapshot !== 'object' || !Array.isArray(snapshot.files)) {
    return { ok: false, mismatches, missing }
  }
  const rootAbs = resolve(typeof projectRoot === 'string' && projectRoot.length > 0 ? projectRoot : '.')
  for (const entry of snapshot.files) {
    if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string') continue
    const rel = normalizeRelPath(rootAbs, entry.path)
    if (rel === null) {
      mismatches.push({ path: entry.path, expected: entry.sha256 ?? entry.status ?? null, actual: 'invalid-path' })
      continue
    }
    const now = hashOne(resolve(rootAbs, ...rel.split('/')), rel)
    const expectedSha = typeof entry.sha256 === 'string' && SHA256_RE.test(entry.sha256) ? entry.sha256 : null
    if (expectedSha !== null) {
      if (now.status === 'missing') {
        missing.push(rel)
      } else if (now.status === 'unreadable') {
        mismatches.push({ path: rel, expected: expectedSha, actual: 'unreadable' })
      } else if (now.sha256 !== expectedSha) {
        mismatches.push({ path: rel, expected: expectedSha, actual: now.sha256 })
      }
      continue
    }
    // 快照记录为 missing/unreadable：现在读得到就算材料变了。
    if (now.status === 'ok') {
      mismatches.push({ path: rel, expected: typeof entry.status === 'string' ? entry.status : 'missing', actual: `sha256:${now.sha256}` })
    }
  }
  return { ok: mismatches.length === 0 && missing.length === 0, mismatches, missing }
}
