/**
 * Guards: the intervention layer.
 *
 * A guard has no "allow" result — returning a reason denies the call outright,
 * so no later listener can turn the denial back into permission. Every denial
 * names what enforced it: a project intent (`L0-…`) or a built-in judgement
 * (`CHANGE-0n`). The model can always tell which one stopped it.
 */
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, parse, resolve } from 'node:path'

import { pathRules } from '../intent/compile.js'
import { firstMatch, relativeTo, toPosix } from '../intent/glob.js'
import { deny } from './deny.js'
import { touchedPaths } from './patch.js'

export { createChangeGuard, countGuardSignals } from './change.js'
export { createImportGuard } from './imports.js'
export { createShellGuard } from './shell.js'
export { parsePatch, removedPaths, shellCommand, touchedPaths } from './patch.js'

/**
 * Resolve a possibly-relative path into the POSIX form matched against globs.
 * @param {string} p
 * @param {string} root
 * @returns {string}
 */
function canonicalPath(path) {
  const absolute = resolve(path)
  try {
    return realpathSync(absolute)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    // A dangling final symlink is itself a redirection to another path. Read it
    // before resolving the nearest existing parent; otherwise writing through
    // `proposals/draft -> ../L0.json` would look like a harmless new draft.
    try {
      const stat = lstatSync(absolute)
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(absolute)
        return canonicalPath(isAbsolute(target) ? target : resolve(dirname(absolute), target))
      }
    } catch (linkError) {
      if (linkError?.code !== 'ENOENT') throw linkError
    }
    // Resolve the nearest existing ancestor so a symlinked parent directory
    // cannot hide where a new file will be created.
    let current = dirname(absolute)
    const { root: filesystemRoot } = parse(current)
    while (current !== filesystemRoot && !existsSync(current)) {
      current = dirname(current)
    }
    try {
      const parent = realpathSync(current)
      return join(parent, absolute.slice(current.length).replace(/^[\\/]+/, ''))
    } catch {
      return absolute
    }
  }
}

function pathForms(candidate, root) {
  const lexicalRoot = resolve(root)
  const realRoot = canonicalPath(lexicalRoot)
  const base = isAbsolute(candidate) ? normalize(candidate) : join(lexicalRoot, candidate)
  const lexicalAbs = resolve(base)
  const realAbs = canonicalPath(lexicalAbs)
  // Both views are relative to their own root. A project-root alias therefore
  // does not look like an escape, while a link to a different real target does.
  const rel = relativeTo(toPosix(realAbs), realRoot)
  const lexicalRel = relativeTo(toPosix(lexicalAbs), lexicalRoot)
  const absolute = toPosix(realAbs)
  return { lexicalAbs, rel, lexicalRel, relativeForms: [...new Set([rel, lexicalRel])], forms: [...new Set([rel, lexicalRel, absolute])] }
}

function sameInodeAsProtectedFile(candidate, root, patterns) {
  let stat
  try {
    stat = statSync(candidate)
  } catch {
    return undefined
  }
  if (!stat.isFile()) return undefined
  const intentDir = join(root, 'intent')
  let entries = []
  try {
    entries = readdirSync(intentDir)
  } catch {
    return undefined
  }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue
    const protectedPath = join(intentDir, name)
    const protectedRel = relativeTo(toPosix(protectedPath), toPosix(resolve(root)))
    if (!firstMatch(protectedRel, patterns)) continue
    try {
      const protectedStat = statSync(protectedPath)
      if (protectedStat.dev === stat.dev && protectedStat.ino === stat.ino) return protectedRel
    } catch {
      // A concurrently removed intent file cannot be compared; normal path
      // checks and OS permissions still apply.
    }
  }
  return undefined
}

function resolveForMatch(p, root) {
  return pathForms(p, root).rel
}

function matchesPath(candidate, root, patterns, allow = []) {
  const { lexicalAbs, rel, forms } = pathForms(candidate, root)
  // realpath() follows symlinks but cannot identify hard links. Compare the
  // opened file identity against human-owned JSON before allowing a proposal.
  const inodeHit = sameInodeAsProtectedFile(lexicalAbs, root, patterns)
  if (inodeHit !== undefined) return { hit: inodeHit, rel: inodeHit }
  // Authorize the actual destination after resolving symlinks/parent aliases.
  // Lexical forms still participate in the denial loop below, so an alias to a
  // formal intent cannot become a proposal merely because its spelling looks
  // harmless. A root alias is not treated as a path escape.
  if (allow.length > 0 && firstMatch(rel, allow) !== undefined) {
    return { allowed: true, rel }
  }
  for (const path of forms) {
    const hit = firstMatch(path, patterns)
    if (hit !== undefined) return { hit, rel: path }
  }
  return { rel }
}

/**
 * @param {object} options
 * @param {() => import('../intent/load.js').IntentSet} options.intentSet
 * @param {() => string} options.projectRoot
 * @param {any} [options.trace]
 * @returns {(exec: any) => string | undefined}
 */
export function createIntentGuard({ intentSet, projectRoot, trace }) {
  return function intentGuard(exec) {
    const raw = touchedPaths(exec.name, exec.arguments)
    if (raw.length === 0) return undefined
    const rules = pathRules(intentSet())
    if (rules.length === 0) return undefined
    const root = projectRoot()
    for (const candidate of raw) {
      for (const rule of rules) {
        const match = matchesPath(candidate, root, rule.patterns)
        if (match.hit === undefined) continue
        return deny(trace, exec, rule.intentId, renderDenial(rule, match.rel, match.hit))
      }
    }
    return undefined
  }
}

/**
 * @param {import('../intent/compile.js').CompiledRule} rule
 * @param {string} path
 * @param {string} pattern
 * @returns {string[]}
 */
function renderDenial(rule, path, pattern) {
  const lines = [
    `coderef-dsh 守卫拒绝：违反意图 ${rule.intentId}「${rule.title}」`,
    `  依据：${rule.statement}`,
    `  命中：${path} 匹配禁止面 ${pattern}`,
  ]
  if (rule.quote) lines.push(`  用户原话：「${rule.quote}」`)
  lines.push(`  出路：若该决策需要变更，请人修改意图资产 intent/${rule.intentId}.json；AI 不得自行改写意图。`)
  return lines
}

/**
 * The intent assets belong to the human. Refusing model writes here is what
 * keeps the guard from being edited away by the thing it guards.
 * @param {object} options
 * @param {() => string[]} options.patterns
 * @param {() => string} options.projectRoot
 * @param {any} [options.trace]
 * @returns {(exec: any) => string | undefined}
 */
export function createIntentAssetGuard({ patterns, allow = [], projectRoot, trace }) {
  return function intentAssetGuard(exec) {
    const raw = touchedPaths(exec.name, exec.arguments)
    if (raw.length === 0) return undefined
    const list = patterns()
    if (list.length === 0) return undefined
    const allowList = typeof allow === 'function' ? allow() : allow
    const root = projectRoot()
    for (const candidate of raw) {
      const match = matchesPath(candidate, root, list, allowList)
      // The proposals channel is the legal way for a model to draft an intent.
      // Allowing it is what turns a refusal into an instruction.
      if (match.allowed) continue
      if (match.hit === undefined) continue
      return deny(trace, exec, 'INTENT-ASSET', [
        `coderef-dsh 守卫拒绝：意图资产只由人维护（命中 ${match.hit}）`,
        `  目标：${match.rel}`,
        '  原因：意图是人的确认结果，不是模型的产物。模型能提出草案，不能决定。',
        '  出路：把草案写到 intent/.proposals/<id>.json，由人确认后移入 intent/。',
      ])
    }
    return undefined
  }
}
