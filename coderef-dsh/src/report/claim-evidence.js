/**
 * 结论—证据成对（claim–evidence，6.6.36 / #RAGFlow 对标）。
 *
 * 一条结论如果不带「可定位的出处」（文件 + 行），就只是一句线索，不能当证据用；
 * 带了出处，还要说清「这份文件现在还是不是当时那份字节」——所以每条定位都配一个
 * 短指纹（sha256 前 8 位）和新鲜度（fresh / stale / missing / unproven）。
 *
 * 纪律（与 `evidence-fingerprint.js` 同源，绝不另造一份哈希）：
 *   - 指纹一律由 `fingerprintFile()` / `checkReference()` 算，读不到就是读不到；
 *   - 没有文件路径 → 没有证据（located=false），不编造占位；
 *   - 文件不存在 → freshness=missing；在项目根之外/读不了 → unproven；
 *   - 有记录指纹（旧结论附带的 sha256）时比对：一致 fresh、不一致 stale；
 *     没有记录指纹时，本次现算的指纹只当「此刻快照」，freshness=fresh；
 *   - 纯函数：不写盘、不联网、不抛错（输入多畸形都只降级）。
 */
import { fingerprintFile } from './evidence-fingerprint.js'

/** 新鲜度取值（有序，便于展示/断言）。 */
export const FRESHNESS = Object.freeze(['fresh', 'stale', 'missing', 'unproven'])

/**
 * 短指纹：`sha256:前 8 位小写`。
 * 接受 `sha256:<hex>` 或裸 64 位 hex；不是合法 sha256 就返回 null（不截断乱认）。
 *
 * @param {unknown} sha
 * @returns {string|null}
 */
export function shortSha(sha) {
  if (typeof sha !== 'string') return null
  const raw = sha.startsWith('sha256:') ? sha.slice('sha256:'.length) : sha
  if (!/^[0-9a-f]{64}$/i.test(raw)) return null
  return `sha256:${raw.slice(0, 8).toLowerCase()}`
}

/** 把各种哈希写法归一成裸 64 位小写 hex；不合法返回 null。 */
function normalizeSha(sha) {
  if (typeof sha !== 'string') return null
  const raw = sha.startsWith('sha256:') ? sha.slice('sha256:'.length) : sha
  return /^[0-9a-f]{64}$/i.test(raw) ? raw.toLowerCase() : null
}

/**
 * 从一条 finding / 结论对象里取「定位」（文件、行号）；找不到就给空。
 * 兼容内核与宿主常见的几种字段拼写（`file_path|file|path`、`line|line_number`）。
 *
 * @param {any} item
 * @returns {{ file: string, line: number }}
 */
export function locatorOf(item) {
  if (item === null || typeof item !== 'object') return { file: '', line: 0 }
  const pick = (...keys) => {
    for (const key of keys) {
      const value = item[key]
      if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    }
    return ''
  }
  const file = pick('file_path', 'file', 'path')
  const rawLine = Number(item.line ?? item.line_number ?? 0)
  const line = Number.isFinite(rawLine) && rawLine > 0 ? Math.trunc(rawLine) : 0
  return { file, line }
}

/**
 * 一条结论的证据指针（不带就返回 null，表示「未定位」= 只能当线索，不算结论）。
 *
 * @param {string} projectRoot 项目根（相对路径相对它解析；空串=无法核验，直接 null）
 * @param {any} item finding / 结论对象，或其 { file, line } 定位
 * @param {{ recordedSha?: string|null }} [options] 旧结论附带的记录指纹（可选，用于比对出 stale）
 * @returns {{ file: string, line?: number, sha256: string|null, fp: string|null, freshness: 'fresh'|'stale'|'missing'|'unproven', reason?: string }|null}
 */
export function evidenceOf(projectRoot, item, options = {}) {
  if (typeof projectRoot !== 'string' || projectRoot.trim().length === 0) return null
  const { file, line } = locatorOf(item)
  if (file.length === 0) return null

  const recorded = normalizeSha(options?.recordedSha ?? item?.evidenceFingerprint?.sha256 ?? item?.evidence_sha256 ?? null)

  // 同一次附件收集内按路径记忆化（6.7.1）：同一文件被多条 finding 引用时不重复整读+哈希。
  const memo = options?.memo instanceof Map ? options.memo : null
  let fpInfo
  if (memo !== null && memo.has(file)) {
    fpInfo = memo.get(file)
  } else {
    try {
      fpInfo = fingerprintFile(projectRoot, file)
    } catch (error) {
      fpInfo = { file, sha256: null, bytes: null, status: 'unreadable', reason: `读取指纹失败：${String(error?.message ?? error)}` }
    }
    if (memo !== null) memo.set(file, fpInfo)
  }

  /** @type {{ file: string, line?: number, sha256: string|null, fp: string|null, freshness: 'fresh'|'stale'|'missing'|'unproven', reason?: string }} */
  let out
  if (fpInfo.status === 'hashed' && typeof fpInfo.sha256 === 'string') {
    const now = normalizeSha(fpInfo.sha256)
    const freshness = recorded === null ? 'fresh' : recorded === now ? 'fresh' : 'stale'
    out = {
      file,
      ...(line > 0 ? { line } : {}),
      sha256: fpInfo.sha256,
      fp: shortSha(fpInfo.sha256),
      freshness,
      ...(freshness === 'stale' ? { reason: '文件内容已改：记录的指纹与现在不一致，旧结论需复检' } : {}),
    }
  } else if (fpInfo.status === 'missing') {
    out = { file, ...(line > 0 ? { line } : {}), sha256: null, fp: null, freshness: 'missing', ...(fpInfo.reason ? { reason: fpInfo.reason } : {}) }
  } else {
    // outside-root / unreadable / 其它：都不能拿它当证据
    out = {
      file,
      ...(line > 0 ? { line } : {}),
      sha256: null,
      fp: null,
      freshness: 'unproven',
      ...(typeof fpInfo.reason === 'string' && fpInfo.reason.length > 0 ? { reason: fpInfo.reason } : {}),
    }
  }
  return out
}

/**
 * 结论 + 证据打包（claim）：无定位时 `located=false`、`evidence=null`，
 * 调用方据此决定「只当线索」而不是当结论交付。
 *
 * @param {string} projectRoot
 * @param {any} item
 * @param {{ recordedSha?: string|null }} [options]
 * @returns {{ located: boolean, evidence: ReturnType<typeof evidenceOf> }}
 */
export function claimOf(projectRoot, item, options = {}) {
  const evidence = evidenceOf(projectRoot, item, options)
  return { located: evidence !== null, evidence }
}

/**
 * 给报告「定位」行/注入证据引用用的短标签：`sha256:1a2b3c4d · fresh`。
 * evidence 为 null → 返回空串（调用方自己决定是否写「未定位」）。
 *
 * @param {ReturnType<typeof evidenceOf>} evidence
 * @returns {string}
 */
export function evidenceTag(evidence) {
  if (evidence === null || typeof evidence !== 'object') return ''
  const fp = typeof evidence.fp === 'string' && evidence.fp.length > 0 ? evidence.fp : '无指纹'
  const freshness = typeof evidence.freshness === 'string' ? evidence.freshness : 'unproven'
  return `${fp} · ${freshness}`
}

/**
 * 给一批 finding 附上 `claimEvidence`（有文件=证据指针，无文件=null）。
 * 读盘只在调用方（`plain-page.js` 生成报告时）做一次；渲染器（`tech-plain.js`）
 * 只读这个字段，保持「渲染是纯函数、不读盘」的既有约束。
 *
 * @param {string} projectRoot
 * @param {any[]} items
 * @returns {any[]} 新数组（不改原对象）；projectRoot 为空时原样返回
 */
export function attachClaimEvidence(projectRoot, items) {
  if (!Array.isArray(items)) return []
  if (typeof projectRoot !== 'string' || projectRoot.trim().length === 0) return items
  // 同一批 findings 共享的指纹缓存：同一文件只读一次、算一次哈希。
  const memo = new Map()
  return items.map(item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return { ...item, claimEvidence: evidenceOf(projectRoot, item, { memo }) }
  })
}

/**
 * 空定位时写给人看的一句话（供报告落「证据」行用）。
 * @param {any} item
 * @returns {string}
 */
export function unlocatedNote(item) {
  const { file, line } = locatorOf(item)
  if (file.length === 0) return '未定位（没有可定位的文件，只作线索，不当作已核实的结论）'
  return `未定位（${file}${line > 0 ? `:${line}` : ''} 的指纹读不到或不在项目根内，只作线索）`
}

/**
 * 一条可注入的「结论行」（只给确实有定位的结论）：`- 结论（证据：src/a.js:12 · sha256:abcd1234 · fresh）`。
 * 无证据返回空串（不输出半句无证据的结论）。
 *
 * @param {{ text?: unknown, evidence?: ReturnType<typeof evidenceOf> }} claim
 * @returns {string}
 */
export function renderClaimLine(claim) {
  const text = typeof claim?.text === 'string' ? claim.text.trim() : ''
  const ev = claim?.evidence ?? null
  if (text.length === 0 || ev === null || typeof ev !== 'object') return ''
  const loc = `${ev.file}${Number.isFinite(Number(ev.line)) && Number(ev.line) > 0 ? `:${Number(ev.line)}` : ''}`
  return `- ${text}（证据：${loc} · ${evidenceTag(ev)}）`
}

/**
 * 按预算裁剪「结论行」：优先保留靠前的结论，放不下的丢弃并在结尾注明还有几条。
 *
 * @param {string[]} lines
 * @param {number} maxChars
 * @returns {{ lines: string[], dropped: number }}
 */
export function clipClaimLines(lines, maxChars) {
  const list = Array.isArray(lines) ? lines.filter(line => typeof line === 'string' && line.length > 0) : []
  const budget = Number.isFinite(maxChars) ? Math.max(0, Math.trunc(maxChars)) : 0
  if (budget <= 0) return { lines: [], dropped: list.length }
  /** @type {string[]} */
  const kept = []
  let used = 0
  for (const line of list) {
    const cost = line.length + (kept.length > 0 ? 1 : 0)
    if (used + cost > budget) break
    kept.push(line)
    used += cost
  }
  const dropped = list.length - kept.length
  return { lines: kept, dropped }
}
