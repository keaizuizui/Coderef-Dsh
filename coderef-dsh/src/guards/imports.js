/**
 * Import guard: the intent layer's second compiled form.
 *
 * `forbid_paths` says where a write may land. `forbid_imports` says what the
 * resulting file may depend on — which is how an architecture decision ("the
 * kernel never depends on the host API") stops being a sentence in a README.
 *
 * The check reads the text the call is about to publish, so a denial happens
 * before the import exists, not after.
 */
import { isAbsolute, join, normalize } from 'node:path'

import { importRules } from '../intent/compile.js'
import { firstMatch, globToRegExp, relativeTo, toPosix } from '../intent/glob.js'
import { deny } from './deny.js'

/** ES imports, dynamic imports, CJS require, resolution helpers, and Python imports. */
const IMPORT_PATTERNS = [
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  // 解析类调用：require.resolve(...) / import.meta.resolve(...) /
  // createRequire(...).resolve(...)。这三类都不含 `require(`，旧规则一条都看不见；
  // 宿主包常以 `@deepseek-ai/dsh/package.json` 这种子路径被这样解析。
  /\.\s*resolve\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /^\s*import\s+([\w.]+)/gm,
  /^\s*from\s+([\w.]+)\s+import\b/gm,
]

/**
 * Remove comments so a JSDoc type reference (`{import('x').T}`) is not mistaken
 * for a runtime import. Strings are left alone: an import specifier lives in one.
 * @param {string} text
 * @returns {string}
 */
export function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    .replace(/^\s*#[^\n]*/gm, '')
}

/**
 * Every module specifier mentioned in a piece of source text.
 * @param {string} text
 * @returns {string[]}
 */
export function extractImports(text) {
  const source = stripComments(text)
  const found = new Set()
  for (const re of IMPORT_PATTERNS) {
    re.lastIndex = 0
    for (const match of source.matchAll(re)) {
      const spec = match[1]
      if (typeof spec === 'string' && spec.length > 0) found.add(spec)
    }
  }
  return [...found]
}

/**
 * The text a mutation would publish, and the path it lands on.
 * For `edit` only the replacement is inspected: that is the part being added.
 * @param {string} toolName
 * @param {any} args
 * @returns {{ path: string, text: string } | undefined}
 */
function publishedText(toolName, args) {
  if (args === null || typeof args !== 'object') return undefined
  if (toolName === 'write' && typeof args.file_path === 'string' && typeof args.content === 'string') {
    return { path: args.file_path, text: args.content }
  }
  if (toolName === 'edit' && typeof args.file_path === 'string' && typeof args.new_string === 'string') {
    return { path: args.file_path, text: args.new_string }
  }
  if (toolName === 'str_replace_editor' && typeof args.path === 'string') {
    if (args.command === 'view') return undefined
    const text = args.file_text ?? args.new_str
    if (typeof text !== 'string') return undefined
    return { path: args.path, text }
  }
  if (toolName === 'apply_patch' && typeof args.input === 'string') {
    const added = args.input.split(/\r?\n/).filter(line => line.startsWith('+')).join('\n')
    const header = /^\*\*\* (?:Add|Update) File: (.+)$/m.exec(args.input)
    if (!header) return undefined
    return { path: header[1].trim(), text: added }
  }
  return undefined
}

/**
 * @param {object} options
 * @param {() => import('../intent/load.js').IntentSet} options.intentSet
 * @param {() => string} options.projectRoot
 * @param {any} [options.trace]
 * @returns {(exec: any) => string | undefined}
 */
export function createImportGuard({ intentSet, projectRoot, trace }) {
  return function importGuard(exec) {
    const published = publishedText(exec.name, exec.arguments)
    if (published === undefined) return undefined
    const rules = importRules(intentSet())
    if (rules.length === 0) return undefined

    const root = projectRoot()
    const abs = isAbsolute(published.path) ? normalize(published.path) : join(root, published.path)
    const rel = relativeTo(toPosix(abs), root)

    const imports = extractImports(published.text)
    if (imports.length === 0) return undefined

    for (const rule of rules) {
      if (firstMatch(rel, rule.patterns) === undefined) continue
      for (const spec of imports) {
        const hit = (rule.modules ?? []).find(m => globToRegExp(m).test(spec) || spec.startsWith(m.replace(/\*+$/, '')))
        if (hit === undefined) continue
        return deny(trace, exec, rule.intentId, [
          `coderef-dsh 守卫拒绝：违反意图 ${rule.intentId}「${rule.title}」`,
          `  依据：${rule.statement}`,
          `  命中：${rel} 引入 "${spec}"，匹配禁止依赖 ${hit}`,
          rule.quote ? `  用户原话：「${rule.quote}」` : '',
          `  出路：若该决策需要变更，请人修改意图资产 intent/${rule.intentId}.json。`,
        ])
      }
    }
    return undefined
  }
}
