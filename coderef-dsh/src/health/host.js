/**
 * Host version probe.
 *
 * The plugin declares `engines.dsh`, but the host only consults that declaration
 * on the plugin-manager path. A `file:` install, a hand-edited profile, or a
 * profile migrated from another machine all skip it. The result is a plugin that
 * runs against a host version nobody checked, and the first symptom is a seam
 * behaving differently rather than a clear "unsupported".
 *
 * So the plugin asks the question itself at load time and says the answer in the
 * injection. Two rules keep that honest:
 *   - the range comes from this package's own `package.json`, never a second
 *     literal that can drift;
 *   - an unreadable version is reported as unknown, not as supported. "I could
 *     not tell" and "it fits" are different answers.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readService } from '../skill/host.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const MANIFEST = join(HERE, '..', '..', 'package.json')

/**
 * This package's declared host range. Missing/unreadable manifest yields an
 * empty string: callers must treat that as "no range", not as "any version".
 * @returns {string}
 */
export function declaredHostRange() {
  try {
    const parsed = JSON.parse(readFileSync(MANIFEST, 'utf8'))
    return typeof parsed?.engines?.dsh === 'string' ? parsed.engines.dsh : ''
  } catch {
    return ''
  }
}

/** @param {string} text */
function parseVersion(text) {
  const matched = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(text).trim())
  if (!matched) return null
  return {
    major: Number(matched[1]),
    minor: Number(matched[2]),
    patch: Number(matched[3]),
    pre: matched[4] === undefined ? [] : matched[4].split('.'),
  }
}

/**
 * semver ordering, prerelease included: a prerelease sorts before the release
 * with the same numbers, which is exactly why `engines <0.3.0` let 0.3.0-rc.1
 * through while looking sealed.
 * @param {string} a @param {string} b @returns {number | null} null when unparsable
 */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left === null || right === null) return null
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i += 1) {
    const x = left.pre[i]
    const y = right.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny && Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
    if (nx !== ny) return nx ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/**
 * Same comparison the host uses (`semver.satisfies(..., { includePrerelease: true })`).
 * Supported: `||` unions of space-separated AND groups, each token one of
 * `>= <= > <`. Anything else throws so a range the host would read differently
 * cannot be silently "verified".
 * @param {string} version
 * @param {string} range
 * @returns {boolean}
 */
export function satisfiesRange(version, range) {
  if (typeof range !== 'string' || range.trim().length === 0) return false
  const clauses = range.split('||').map(clause => clause.trim())
  // 先校验全部子句，避免短路让后半段的非法 token 被静默跳过。
  for (const clause of clauses) {
    if (clause.length === 0) throw new Error('unsupported range token: (empty)')
    for (const token of clause.split(/\s+/)) {
      if (/^(>=|<=|>|<)(.+)$/.test(token) === false) {
        throw new Error(`unsupported range token: ${token}`)
      }
    }
  }
  return clauses.some(clause => clause.split(/\s+/).every(token => {
    const matched = /^(>=|<=|>|<)(.+)$/.exec(token)
    const order = compareVersions(version, matched[2].trim())
    if (order === null) return false
    const operator = matched[1]
    if (operator === '>=' && order < 0) return false
    if (operator === '<=' && order > 0) return false
    if (operator === '>' && order <= 0) return false
    if (operator === '<' && order >= 0) return false
    return true
  }))
}

/**
 * Ask the running host what version it is.
 *
 * Order: the version the host injected through `ctx`, then an explicit
 * `DSH_VERSION` (tests, exotic launchers), then an injected `resolve` (tests).
 *
 * Deliberately **no** `require.resolve('@deepseek-ai/dsh/package.json')`: that
 * reaches into host internals and is exactly what intent L0-0005 forbids. The
 * host can change its package layout at any time; a missing version is reported
 * as unknown, not guessed from a path that may not exist.
 *
 * @param {{ env?: Record<string, string | undefined>, resolve?: () => string | null, ctx?: any }} [options]
 * @returns {{ version: string, source: string, error: string }}
 */
export function detectHostVersion({ env = process.env, resolve, ctx } = {}) {
  const injected = versionFromContext(ctx)
  if (injected.length > 0) return { version: injected, source: 'ctx', error: '' }
  const explicit = String(env?.DSH_VERSION ?? '').trim()
  if (explicit.length > 0) return { version: explicit, source: 'env', error: '' }
  if (typeof resolve === 'function') {
    try {
      const version = resolve()
      if (typeof version === 'string' && version.length > 0) {
        return { version, source: 'manifest', error: '' }
      }
      return { version: '', source: 'none', error: '' }
    } catch (error) {
      return { version: '', source: 'none', error: String(error?.message ?? error) }
    }
  }
  return { version: '', source: 'none', error: '' }
}

/**
 * The version a host may expose on the Cordis `ctx`.
 *
 * Cordis 0.3 wraps `ctx` in a proxy that throws
 * `cannot get property 'version' without inject` for any service the plugin
 * did not declare in `inject`. Reading `ctx.version` (or `ctx.app.version`)
 * directly therefore aborts plugin activation before a single guard is
 * registered. Every lookup goes through `readService`, which uses the
 * unchecked routes `ctx.reflect.get(name, false)` / `ctx.get(name)` and never
 * throws — a missing version is a fact to degrade on, not a load failure.
 *
 * @param {any} ctx
 * @returns {string}
 */
function versionFromContext(ctx) {
  if (ctx === null || typeof ctx !== 'object') return ''
  for (const name of ['version', 'app', 'host', 'dsh']) {
    const value = readService(ctx, name)
    const text = versionOf(value)
    if (text.length > 0) return text
  }
  return ''
}

/**
 * Accept a bare version string or a service object carrying `.version`.
 * @param {unknown} value
 * @returns {string}
 */
function versionOf(value) {
  if (typeof value === 'string') return value.trim()
  if (value !== null && typeof value === 'object' && typeof value.version === 'string') {
    return value.version.trim()
  }
  return ''
}

/**
 * Verdict plus the injection line, if any.
 *
 * Supported hosts inject nothing: a line saying "everything is fine" every turn
 * is noise, and noise is what makes the real warnings ignorable.
 * @param {{ env?: Record<string, string | undefined>, resolve?: () => string | null, range?: string, ctx?: any }} [options]
 * @returns {{ version: string, source: string, range: string, supported: boolean | null, line: string }}
 */
export function probeHost({ env = process.env, resolve, range, ctx } = {}) {
  const declared = typeof range === 'string' && range.length > 0 ? range : declaredHostRange()
  const detected = detectHostVersion({ env, resolve, ctx })
  const version = detected.version
  if (version.length === 0 || declared.length === 0) {
    return {
      version,
      source: detected.source,
      range: declared,
      supported: null,
      line: `[宿主] 读不到宿主的版本，无法确认与 engines.dsh（${declared || '未声明'}）是否匹配；本插件的判定照常生效`,
    }
  }
  let supported
  try {
    supported = satisfiesRange(version, declared)
  } catch (error) {
    return {
      version,
      source: detected.source,
      range: declared,
      supported: null,
      line: `[宿主] 版本 ${version} 无法用声明的区间（${declared}）判定：${String(error?.message ?? error)}`,
    }
  }
  if (supported) {
    return { version, source: detected.source, range: declared, supported: true, line: '' }
  }
  return {
    version,
    source: detected.source,
    range: declared,
    supported: false,
    line: `[宿主] dsh ${version} 不在实测区间（${declared}）内：宿主接缝可能已变，判定照常执行，但结论的可信度按未验证版本算`,
  }
}

/** Whether the plugin's own manifest exists (guards the "no range" verdict). */
export function hasManifest() {
  return existsSync(MANIFEST)
}
