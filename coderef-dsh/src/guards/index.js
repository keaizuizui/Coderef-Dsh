/**
 * Guards: the intervention layer.
 *
 * A guard has no "allow" result — returning a reason denies the call outright,
 * so no later listener can turn the denial back into permission. Every denial
 * names what enforced it: a project intent (`L0-…`) or a built-in judgement
 * (`CHANGE-0n`). The model can always tell which one stopped it.
 */
import { isAbsolute, join, normalize } from 'node:path'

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
function resolveForMatch(p, root) {
  const abs = isAbsolute(p) ? normalize(p) : join(root, p)
  return relativeTo(toPosix(abs), root)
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
      const rel = resolveForMatch(candidate, root)
      for (const rule of rules) {
        const hit = firstMatch(rel, rule.patterns)
        if (hit === undefined) continue
        return deny(trace, exec, rule.intentId, renderDenial(rule, rel, hit))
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
      const rel = resolveForMatch(candidate, root)
      // The proposals channel is the legal way for a model to draft an intent.
      // Allowing it is what turns a refusal into an instruction.
      if (allowList.length > 0 && firstMatch(rel, allowList) !== undefined) continue
      const hit = firstMatch(rel, list)
      if (hit === undefined) continue
      return deny(trace, exec, 'INTENT-ASSET', [
        `coderef-dsh 守卫拒绝：意图资产只由人维护（命中 ${hit}）`,
        `  目标：${rel}`,
        '  原因：意图是人的确认结果，不是模型的产物。模型能提出草案，不能决定。',
        '  出路：把草案写到 intent/.proposals/<id>.json，由人确认后移入 intent/。',
      ])
    }
    return undefined
  }
}
