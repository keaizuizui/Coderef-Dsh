/**
 * 上下文经济学度量（6.6.40 / 对标 RAGFlow 的「省 token 的账」）。
 *
 * 它回答一个朴素的问题：**同一件「项目现在有什么问题」，模型从三种渠道拿到的成本差多少？**
 *   A 注入：宿主每轮塞进上下文的 digest 字符数（pre-step 真实装配 + 预算裁剪）；
 *   B 工具返回：模型调 `coderef_audit` 拿到的 findings JSON 字节数；
 *   C 直接读原文：把 findings 指向的源文件都读一遍的字节数。
 *
 * 纪律：
 *   - 全部是**字符/字节数**，token 只给粗估（`estimateTokens`：4 字符 ≈ 1 token 的保守口径），
 *     不冒充精确计费；
 *   - 读不到就说读不到（返回 ok:false / null），不编造数字；
 *   - 只读：stat / 读最多 256KB 的 findings JSON，不写盘、不联网、不调用模型；
 *   - 只解释「上下文成本」；「答对率」这一臂需要真实模型，本模块不测、也不编。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** findings JSON 只读前 256KB（与 artifacts 同一上限，避免超大文件拖垮度量）。 */
export const ECON_MAX_READ = 256 * 1024
/** 参与「直接读原文」统计的源文件最多统计多少个（避免大仓库跑很久）。 */
export const ECON_MAX_RAW_FILES = 200

/**
 * 粗估 token 数：4 字符 ≈ 1 token（中英混排的保守折算）。
 * 只是量级参照，不是计费依据。
 * @param {number} chars
 * @returns {number|null}
 */
export function estimateTokens(chars) {
  if (!Number.isFinite(chars) || chars < 0) return null
  return Math.round(chars / 4)
}

/**
 * 三路成本与比值（纯函数）。
 *
 * @param {{ injectionChars?: number|null, toolChars?: number|null, rawChars?: number|null }} input
 * @returns {{ injectionChars: number|null, toolChars: number|null, rawChars: number|null, injectionTokens: number|null, toolTokens: number|null, rawTokens: number|null, injectionVsTool: number|null, injectionVsRaw: number|null }}
 */
export function economicsOf({ injectionChars = null, toolChars = null, rawChars = null } = {}) {
  const num = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)
  const a = num(injectionChars)
  const b = num(toolChars)
  const c = num(rawChars)
  const ratio = (x, y) => (x === null || y === null || y === 0 ? null : Math.round((x / y) * 100) / 100)
  return {
    injectionChars: a,
    toolChars: b,
    rawChars: c,
    injectionTokens: estimateTokens(a),
    toolTokens: estimateTokens(b),
    rawTokens: estimateTokens(c),
    injectionVsTool: ratio(a, b),
    injectionVsRaw: ratio(a, c),
  }
}

/** 最近一份审计 findings 文件（按 mtime 最新；只认普通文件）。 */
function newestFindings(root) {
  let names
  try {
    names = readdirSync(root)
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

/** 从 findings JSON 文本里解析 finding 数组（兼容顶层数组与 {findings:[...]}）。 */
function parseFindings(text) {
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/u, ''))
    if (Array.isArray(parsed)) return parsed
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.findings)) return parsed.findings
    return []
  } catch {
    return []
  }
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
 * 量一个项目：最新 findings（4 条计数 + JSON 大小 + 引用源文件合计字节）。
 *
 * @param {string} projectRoot
 * @returns {{ ok: true, project: string, findingsFile: string, findingsBytes: number|null, findingCount: number, high: number, medium: number, low: number, other: number, rawFiles: number, rawBytes: number|null, rawFileList: {path:string,bytes:number|null}[] } | { ok: false, reason: string }}
 */
export function measureProject(projectRoot) {
  const root = typeof projectRoot === 'string' && projectRoot.trim().length > 0 ? resolve(projectRoot.trim()) : ''
  if (root.length === 0) return { ok: false, reason: '缺少项目根' }
  try {
    if (typeof statSync(root).isDirectory !== 'function' || statSync(root).isDirectory() !== true) {
      return { ok: false, reason: `项目根不是目录：${root}` }
    }
  } catch {
    return { ok: false, reason: `项目根不可访问：${root}` }
  }
  const newest = newestFindings(root)
  if (newest.file === null) return { ok: false, reason: newest.reason }
  let text = ''
  let truncated = false
  try {
    const raw = readFileSync(newest.file)
    text = raw.length > ECON_MAX_READ ? raw.subarray(0, ECON_MAX_READ).toString('utf8') : raw.toString('utf8')
    truncated = raw.length > ECON_MAX_READ
  } catch (error) {
    return { ok: false, reason: `读不了 findings 文件：${String(error?.message ?? error)}` }
  }
  const findings = parseFindings(text)
  const sev = { high: 0, medium: 0, low: 0, other: 0 }
  for (const f of findings) {
    const s = String(f?.severity ?? '').toLowerCase()
    if (s === 'high' || s === 'critical' || s === 'blocker') sev.high += 1
    else if (s === 'medium') sev.medium += 1
    else if (s === 'low' || s === 'info') sev.low += 1
    else sev.other += 1
  }
  const rawFiles = referencedFiles(root, findings)
  const rawBytes = rawFiles.reduce((sum, f) => sum + (f.bytes ?? 0), 0)
  return {
    ok: true,
    project: root,
    findingsFile: relative(root, newest.file).split(sep).join('/'),
    findingsBytes: truncated ? null : text.length,
    ...(truncated ? { findingsTruncated: true } : {}),
    findingCount: findings.length,
    ...sev,
    rawFiles: rawFiles.length,
    rawBytes,
    rawFileList: rawFiles,
  }
}
