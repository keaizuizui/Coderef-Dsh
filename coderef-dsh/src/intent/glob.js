/**
 * Minimal glob matching for `compiles_to.patterns`.
 *
 * Only the shapes intent authors actually write are supported:
 *   `**` crosses directories, `*` stays inside one segment, `?` is one character.
 * Paths are compared in POSIX form so a Windows checkout and a Linux one agree.
 */

/**
 * Compile one glob into an anchored RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globToRegExp(pattern) {
  const p = pattern.replace(/\\/g, '/')
  let out = ''
  let i = 0
  while (i < p.length) {
    const c = p[i]
    if (c === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
          continue
        }
        out += '.*'
        i += 2
        continue
      }
      out += '[^/]*'
      i += 1
      continue
    }
    if (c === '?') {
      out += '[^/]'
      i += 1
      continue
    }
    out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    i += 1
  }
  return new RegExp(`^${out}$`)
}

/**
 * Normalise a filesystem path into the POSIX form used for matching.
 * @param {string} p
 * @returns {string}
 */
export function toPosix(p) {
  return p.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
}

/**
 * Return the repository-relative form of `absolutePath`, or the original POSIX
 * path when it does not live under `root`.
 * @param {string} absolutePath
 * @param {string} root
 * @returns {string}
 */
export function relativeTo(absolutePath, root) {
  const abs = toPosix(absolutePath)
  const base = toPosix(root).replace(/\/$/, '')
  if (base.length > 0 && abs.toLowerCase().startsWith(`${base.toLowerCase()}/`)) {
    return abs.slice(base.length + 1)
  }
  return abs
}

/**
 * First pattern matching the path, or undefined.
 * @param {string} path
 * @param {readonly string[]} patterns
 * @returns {string | undefined}
 */
export function firstMatch(path, patterns) {
  for (const pattern of patterns) {
    if (globToRegExp(pattern).test(path)) return pattern
  }
  return undefined
}

/**
 * Longest literal fragment of a glob, for scanning opaque text (a shell command)
 * where no path is parsed. Returns '' when the pattern has no usable literal.
 * @param {string} pattern
 * @returns {string}
 */
export function globNeedle(pattern) {
  const parts = pattern.replace(/\\/g, '/').split('/')
  let best = ''
  for (const part of parts) {
    const stripped = part.replace(/^\*+/, '').replace(/\*+$/, '')
    if (stripped.includes('*') || stripped.length < 3) continue
    if (stripped.startsWith('.')) continue
    if (stripped.length > best.length) best = stripped
  }
  return best
}

