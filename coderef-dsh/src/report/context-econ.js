/**
 * 上下文经济学度量（6.6.40 / 对标 RAGFlow 的「省 token 的账」；6.7.1 review 收紧）。
 *
 * 它回答一个朴素的问题：**同一件「项目现在有什么问题」，模型从三种渠道拿到的成本差多少？**
 *   A 注入：宿主每轮塞进上下文的 digest 字节数（UTF-8；pre-step 真实装配 + 预算裁剪）；
 *   B 工具返回：模型调 `coderef_audit` 拿到的 findings JSON 原始字节数；
 *   C 直接读原文：把 findings 指向的源文件都读一遍的合计字节数。
 *
 * 纪律（6.7.1 收紧）：
 *   - 三路统一用 **字节（UTF-8）**，不再混「字符 / 字节」；token 只给量级粗估
 *     （`estimateTokens`：4 字节 ≈ 1 token，仅供量级参照，不是计费口径）；
 *   - 读不到就说读不到：文件超过 256KB 上限、JSON 解析失败都返回 `ok:false` + 原因，
 *     **绝不静默报 0**；读取按上限有界（不先整文件读进内存再截断）；
 *   - 只读：stat / 读最多 256KB 的 findings JSON，不写盘、不联网、不调用模型；
 *   - 只解释「上下文成本」；「答对率」这一臂需要真实模型，本模块不测、也不编。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** findings JSON 读数上限 256KB（超过就明说「未计量」，不截断解析）。 */
export const ECON_MAX_READ = 256 * 1024
/** 参与「直接读原文」统计的源文件最多统计多少个（避免大仓库跑很久）。 */
export const ECON_MAX_RAW_FILES = 200

/**
 * 量级粗估 token 数：4 字节（UTF-8）≈ 1 token（英文量级；中文会偏低）。
 * 只是量级参照，不是计费依据。
 * @param {number} bytes
 * @returns {number|null}
 */
export function estimateTokens(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return null
  return Math.round(bytes / 4)
}

/**
 * 三路成本与比值（纯函数；全部为字节）。
 *
 * @param {{ injectionBytes?: number|null, toolBytes?: number|null, rawBytes?: number|null }} input
 * @returns {{ injectionBytes: number|null, toolBytes: number|null, rawBytes: number|null, injectionTokens: number|null, toolTokens: number|null, rawTokens: number|null, injectionVsTool: number|null, injectionVsRaw: number|null }}
 */
export function economicsOf({ injectionBytes = null, toolBytes = null, rawBytes = null } = {}) {
  const num = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)
  const a = num(injectionBytes)
  const b = num(toolBytes)
  const c = num(rawBytes)
  const ratio = (x, y) => (x === null || y === null || y === 0 ? null : Math.round((x / y) * 100) / 100)
  return {
    injectionBytes: a,
    toolBytes: b,
    rawBytes: c,
    injectionTokens: estimateTokens(a),
    toolTokens: estimateTokens(b),
    rawTokens: estimateTokens(c),
    injectionVsTool: ratio(a, b),
    injectionVsRaw: ratio(a, c),
  }
}

/** 最近一份审计 findings 文件（按 mtime 最新；只认普通文件）。 */
function newestFindings(root) {
  try {
    statSync(root)
  } catch {
    return { file: null, reason: '读不到项目根目录' }
  }
  const dir = resolve(root, '.coderef')
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return { file: null, reason: '没有 .coderef 目录（还没跑过审计）' }
  }
  let best = null
  for (const name of entries) {
    if (typeof name !== 'string' || !/^audit_findings_.*\.json$/.test(name)) continue
    const path = resolve(dir, name)
    try {
      const info = statSync(path)
      if (typeof info.isFile !== 'function' || info.isFile() !== true) continue
      if (best === null || (info.mtimeMs ?? 0) > best.mtime) best = { path, mtime: info.mtimeMs ?? 0, size: info.size ?? null }
    } catch { /* 读不到就跳过 */ }
  }
  if (best === null) return { file: null, reason: '还没有 audit_findings_*.json（还没跑过审计）' }
  return { file: best.path, ...best }
}

/**
 * 解析 findings JSON 文本（兼容顶层数组与 {findings:[...]}）；**解析失败返回 ok:false**，
 * 不再把「坏/截断 JSON」当空数组吞掉。
 * @param {string} text
 * @returns {{ ok: true, findings: any[] } | { ok: false, reason: string }}
 */
function parseFindings(text) {
  let parsed
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/u, ''))
  } catch (error) {
    return { ok: false, reason: `findings 不是合法 JSON：${String(error?.message ?? error)}` }
  }
  if (Array.isArray(parsed)) return { ok: true, findings: parsed }
  if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.findings)) {
    return { ok: true, findings: parsed.findings }
  }
  return { ok: false, reason: 'findings JSON 里没有可识别的数组（顶层数组或 {findings:[...]}）' }
}

/** findings 里引用的源文件（去重、仍在项目根内、只认普通文件）。 */
function referencedFiles(root, findings) {
  const realRoot = resolve(root)
  const seen = new Set()
  const files = []
  for (const finding of findings) {
    if (finding === null || typeof finding !== 'object') continue
    const raw = finding.file_path ?? finding.file ?? finding.path
    if (typeof raw !== 'string' || raw.trim().length === 0) continue
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw)
    const rel = relative(realRoot, abs)
    if (rel.length === 0 || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) continue
    const key = rel.split(sep).join('/')
    if (seen.has(key)) continue
    seen.add(key)
    try {
      const info = statSync(abs)
      if (typeof info.isFile !== 'function' || info.isFile() !== true) continue
      files.push({ path: key, bytes: Number.isFinite(info.size) ? info.size : null })
    } catch { /* 文件不在就跳过，不编大小 */ }
    if (files.length >= ECON_MAX_RAW_FILES) break
  }
  return files
}

/**
 * 量一个项目：最新 findings（4 条计数 + JSON 字节数 + 引用源文件合计字节）。
 *
 * 任何一种「读不到 / 超过读数上限 / 解析失败」都返回 `ok:false` + 原因（不报 0）。
 *
 * @param {string} projectRoot
 * @returns {{ ok: true, project: string, findingsFile: string, findingsBytes: number, findingCount: number, high: number, medium: number, low: number, other: number, rawFiles: number, rawBytes: number|null, rawFileList: {path:string,bytes:number|null}[] } | { ok: false, reason: string }}
 */
export function measureProject(projectRoot) {
  const root = typeof projectRoot === 'string' && projectRoot.trim().length > 0 ? resolve(projectRoot.trim()) : ''
  if (root.length === 0) return { ok: false, reason: '缺少项目根' }
  let rootInfo
  try {
    rootInfo = statSync(root)
  } catch {
    return { ok: false, reason: `项目根不可访问：${root}` }
  }
  if (typeof rootInfo.isDirectory !== 'function' || rootInfo.isDirectory() !== true) {
    return { ok: false, reason: `项目根不是目录：${root}` }
  }
  const newest = newestFindings(root)
  if (newest.file === null) return { ok: false, reason: newest.reason }
  let fileSize = null
  try {
    const info = statSync(newest.file)
    fileSize = Number.isFinite(info.size) ? info.size : null
  } catch (error) {
    return { ok: false, reason: `读不了 findings 文件：${String(error?.message ?? error)}` }
  }
  // 有界读取：先看大小，超过上限直接明说「未计量」——不整文件读、不截断解析。
  if (fileSize !== null && fileSize > ECON_MAX_READ) {
    return { ok: false, reason: `findings 文件 ${fileSize} 字节超过 ${ECON_MAX_READ} 字节读数上限，未计量` }
  }
  let raw
  try {
    raw = readFileSync(newest.file)
  } catch (error) {
    return { ok: false, reason: `读不了 findings 文件：${String(error?.message ?? error)}` }
  }
  if (raw.length > ECON_MAX_READ) {
    return { ok: false, reason: `findings 文件 ${raw.length} 字节超过 ${ECON_MAX_READ} 字节读数上限，未计量` }
  }
  const parsed = parseFindings(raw.toString('utf8'))
  if (parsed.ok !== true) return { ok: false, reason: parsed.reason }
  const findings = parsed.findings
  const sev = { high: 0, medium: 0, low: 0, other: 0 }
  for (const f of findings) {
    const s = String(f?.severity ?? '').toLowerCase()
    if (s === 'high' || s === 'critical' || s === 'blocker') sev.high += 1
    else if (s === 'medium') sev.medium += 1
    else if (s === 'low' || s === 'info') sev.low += 1
    else sev.other += 1
  }
  const rawFiles = referencedFiles(root, findings)
  const sizeUnknown = rawFiles.some(f => f.bytes === null)
  const rawBytes = sizeUnknown ? null : rawFiles.reduce((sum, f) => sum + f.bytes, 0)
  return {
    ok: true,
    project: root,
    findingsFile: relative(root, newest.file).split(sep).join('/'),
    findingsBytes: raw.length,
    findingCount: findings.length,
    ...sev,
    rawFiles: rawFiles.length,
    rawBytes,
    rawFileList: rawFiles,
  }
}

/* ------------------------------------------------------------------ *
 * 配对 A/B 汇总（6.7.2 / 借鉴 astra-playbook 的配对协议）
 *
 * 只做汇总——均值 / 配对差中位数 / 通过率；**不声称任何结果**。
 * 输入：配对数组，每对 `{ id?, A: {...}, B: {...} }`，A/B 可有：
 *   ms（耗时）、toolCalls（工具调用数）、outputTokens（输出 token）、
 *   uncachedInputTokens（非缓存输入 token，「没偷工」对照）、passed（功能是否通过，布尔）。
 * 配对差 = A − B（正数表示 A 更大 / 更慢）；缺字段的对或指标跳过并如实计数（不补 0）。
 * ------------------------------------------------------------------ */

/** 参与配对汇总的数值指标。 */
export const PAIRED_METRICS = Object.freeze(['ms', 'toolCalls', 'outputTokens', 'uncachedInputTokens'])

function medianOf(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

const round2 = value => (Number.isFinite(value) ? Math.round(value * 100) / 100 : null)

/**
 * 配对 A/B 汇总（纯函数）。
 *
 * @param {any[]} pairs
 * @returns {{ total: number, valid: number, dropped: number, metrics: Record<string, { n: number, aMean: number|null, bMean: number|null, meanDiff: number|null, medianDiff: number|null }>, pass: { n: number, aPassed: number, bPassed: number, aRate: number|null, bRate: number|null, diff: number|null } }}
 */
export function summarizePairedAb(pairs) {
  const list = Array.isArray(pairs) ? pairs : []
  /** @type {Record<string, { n: number, aMean: number|null, bMean: number|null, meanDiff: number|null, medianDiff: number|null }>} */
  const metrics = {}
  for (const metric of PAIRED_METRICS) {
    const aValues = []
    const bValues = []
    const diffs = []
    for (const pair of list) {
      if (pair === null || typeof pair !== 'object') continue
      const a = pair.A !== null && typeof pair.A === 'object' && !Array.isArray(pair.A) ? pair.A[metric] : undefined
      const b = pair.B !== null && typeof pair.B === 'object' && !Array.isArray(pair.B) ? pair.B[metric] : undefined
      // 只收非负有限数（耗时 / 次数 / token 都应为 ≥0；负值当无效，不混进均值）。
      if (typeof a !== 'number' || !Number.isFinite(a) || a < 0 || typeof b !== 'number' || !Number.isFinite(b) || b < 0) continue
      aValues.push(a)
      bValues.push(b)
      diffs.push(a - b)
    }
    const n = aValues.length
    metrics[metric] = {
      n,
      aMean: n === 0 ? null : round2(aValues.reduce((sum, v) => sum + v, 0) / n),
      bMean: n === 0 ? null : round2(bValues.reduce((sum, v) => sum + v, 0) / n),
      meanDiff: n === 0 ? null : round2(diffs.reduce((sum, v) => sum + v, 0) / n),
      medianDiff: n === 0 ? null : round2(medianOf(diffs)),
    }
  }
  let passN = 0
  let aPassed = 0
  let bPassed = 0
  let valid = 0
  for (const pair of list) {
    if (pair === null || typeof pair !== 'object') continue
    const hasBoth = pair.A !== null && typeof pair.A === 'object' && !Array.isArray(pair.A)
      && pair.B !== null && typeof pair.B === 'object' && !Array.isArray(pair.B)
    if (hasBoth) valid += 1
    if (!hasBoth) continue
    if (typeof pair.A.passed === 'boolean' && typeof pair.B.passed === 'boolean') {
      passN += 1
      if (pair.A.passed) aPassed += 1
      if (pair.B.passed) bPassed += 1
    }
  }
  const aRate = passN === 0 ? null : round2(aPassed / passN)
  const bRate = passN === 0 ? null : round2(bPassed / passN)
  return {
    total: list.length,
    valid,
    dropped: list.length - valid,
    metrics,
    pass: {
      n: passN,
      aPassed,
      bPassed,
      aRate,
      bRate,
      // 先算差值再取整（6.7.3）：避免 0.67 − 0.33 = 0.34 这种二次舍入误差。
      diff: passN === 0 ? null : round2((aPassed - bPassed) / passN),
    },
  }
}
