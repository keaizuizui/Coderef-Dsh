/**
 * Change guard: refuses a mutation that looks like a regression.
 *
 * Runs before the write, not after, so the damage never lands. The rules are
 * built-in judgements, not project intents: they carry their own id
 * (`CHANGE-0n`) so a denial never pretends to be a human decision.
 *
 *   CHANGE-01  deleting a test file
 *   CHANGE-02  a full-file rewrite that drops most of the file's guard clauses
 *   CHANGE-03  the validation chain disappeared (5.X capability_missing)
 *   CHANGE-04  retry / timeout protection disappeared (5.X logic_weakened)
 *   CHANGE-05  input constraints disappeared (5.X constraint_removed)
 *   CHANGE-06  a removed exported symbol is still used elsewhere (5.X regression_risk)
 *
 * CHANGE-01/02 predate the 6.X split and are kept byte-for-byte in behaviour.
 * 03–06 restore the four degradation classes 5.X's `core/change_guard.py` caught
 * before the write, instead of only discovering them at the end of the turn.
 * They are deliberately conservative: a category only fires when it was present
 * before and is completely gone after, so moving one `assert` cannot trip it.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, normalize } from 'node:path'

import { relativeTo, toPosix } from '../intent/glob.js'
import { deny, sessionKey } from './deny.js'
import { movePairs, parsePatch, removedPaths, touchedPaths } from './patch.js'

/** Files whose deletion is almost always a regression. */
const TEST_FILE = /(?:^|[/\\])(?:__tests__[/\\]|[^/\\]*[._-](?:test|spec)[^/\\]*)$/i

/** Signals that code validates, throws, or asserts. */
const GUARD_SIGNALS = [
  /\bthrow\b/g,
  /\btry\s*\{/g,
  /\bcatch\s*[({]/g,
  /\bif\s*\(\s*!/g,
  /\bassert\b/g,
  /\braise\b/g,
  /\bexcept\b/g,
  /\bpanic\(/g,
  /\bunwrap\(\)/g,
]

/** Files above this size are not re-read for comparison; the check is skipped. */
const MAX_COMPARE_BYTES = 512 * 1024

/** Source files the degradation rules understand; docs/JSON are not code. */
const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.pyi', '.go', '.java', '.rs', '.rb', '.php', '.cs', '.kt', '.swift',
])

/** Category patterns, kept separate so each rule can name what it lost. */
const CATEGORY_SIGNALS = Object.freeze({
  validation: Object.freeze([
    /\bvalidat\w*/gi,
    /\bsanitiz\w*/gi,
    /\bnormaliz\w*/gi,
    /\bisinstance\s*\(/g,
    /\bassert\b/g,
    /\bthrow\b/g,
    /\braise\b/g,
    /\bexcept\b/g,
    /\btry\s*\{/g,
    /\bcatch\s*[({]/g,
    /\bif\s*\(\s*!/g,
  ]),
  retry: Object.freeze([
    /\bretr(?:y|ies)\b/gi,
    /\bbackoff\b/gi,
    /\bmax_attempts\b/gi,
    /\btimeout\b/gi,
  ]),
  constraint: Object.freeze([
    /\bassert\b/g,
    /\blen\s*\(/g,
    /\bmax_(?:length|size|count|len|value)\b/gi,
    /\bmin_(?:length|size|count|len|value)\b/gi,
    /\blimit\b/gi,
    /\brange\s*\(/g,
    /\bbound(?:s|ary)?\b/gi,
  ]),
})

/** Exported declarations, used for the regression-risk rule. */
const EXPORT_PATTERNS = Object.freeze([
  /^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm,
  /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm,
  /^class\s+([A-Za-z_]\w*)\b/gm,
])

/** Project scan bounds for the regression rule; a guard must stay cheap. */
const SCAN_MAX_FILES = 300
const SCAN_MAX_BYTES = 128 * 1024
const SCAN_IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.coderef', '__pycache__', '.venv', 'venv'])

/**
 * @param {string} text
 * @returns {number}
 */
export function countGuardSignals(text) {
  let total = 0
  for (const re of GUARD_SIGNALS) {
    const matches = text.match(re)
    if (matches) total += matches.length
  }
  return total
}

/**
 * Count the signals of one degradation category.
 * A fresh regex is used per call because global regexes keep `lastIndex`.
 *
 * @param {string} text
 * @param {keyof typeof CATEGORY_SIGNALS} category
 * @returns {number}
 */
export function countCategorySignals(text, category) {
  const patterns = CATEGORY_SIGNALS[category]
  if (!patterns) return 0
  let total = 0
  for (const source of patterns) {
    const re = new RegExp(source.source, source.flags)
    const matches = text.match(re)
    if (matches) total += matches.length
  }
  return total
}

/**
 * @param {string} filePath
 * @param {string} root
 * @returns {string}
 */
function absolute(filePath, root) {
  return isAbsolute(filePath) ? normalize(filePath) : join(root, filePath)
}

/**
 * Read a file for comparison, or null when it cannot be compared.
 *
 * @param {string} target absolute path
 * @returns {string | null}
 */
function readComparable(target) {
  try {
    if (statSync(target).size > MAX_COMPARE_BYTES) return null
    return readFileSync(target, 'utf8')
  } catch {
    return null // new file: nothing to regress from
  }
}

/**
 * Is this a file the degradation rules apply to?
 * @param {string} path
 * @returns {boolean}
 */
function isCodeFile(path) {
  return CODE_EXTENSIONS.has(extname(path).toLowerCase())
}

/**
 * Derive the post-edit text for the mutation tools that carry a textual edit.
 * Returns null when the tool/arguments do not describe one — the guard then
 * stays silent instead of guessing.
 *
 * @param {string} toolName
 * @param {any} args
 * @param {string} previous current file content
 * @param {string} root project root
 * @returns {string | null}
 */
function deriveNext(toolName, args, previous, root) {
  if (toolName === 'edit') {
    if (typeof args?.old_string !== 'string' || typeof args?.new_string !== 'string') return null
    if (!previous.includes(args.old_string)) return null
    return previous.replace(args.old_string, args.new_string)
  }

  if (toolName === 'str_replace_editor') {
    if (typeof args?.old_str !== 'string' || typeof args?.new_str !== 'string') return null
    if (!previous.includes(args.old_str)) return null
    return previous.replace(args.old_str, args.new_str)
  }

  if (toolName === 'apply_patch' && typeof args?.input === 'string') {
    const filePath = String(args.path ?? '')
    if (filePath.length === 0) return null
    const edits = patchLineEdits(args.input, filePath)
    if (edits === null) return null
    return applyLineEdits(previous, edits)
  }

  return null
}

/**
 * Extract the deleted / added lines of one `*** Update File` block.
 *
 * @param {string} input patch body
 * @param {string} wanted path of the file being compared
 * @returns {{ deleted: string[], added: string[] } | null}
 */
function patchLineEdits(input, wanted) {
  const lines = input.split(/\r?\n/)
  let current = ''
  let inFile = false
  const result = { deleted: [], added: [] }
  for (const line of lines) {
    const header = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
    if (header) {
      current = header[2].trim()
      inFile = header[1] === 'Update File' && current === wanted
      continue
    }
    if (!inFile) continue
    if (line.startsWith('@@')) continue
    if (line.startsWith('---') || line.startsWith('+++')) continue
    if (line.startsWith('-')) result.deleted.push(line.slice(1))
    else if (line.startsWith('+')) result.added.push(line.slice(1))
  }
  if (result.deleted.length === 0 && result.added.length === 0) return null
  return result
}

/**
 * Approximate the post-patch text: remove the deleted lines, append the added
 * ones. The approximation is only used for signal counting, and it only errs
 * towards keeping signals (a deleted line that cannot be found stays in place).
 *
 * @param {string} previous
 * @param {{ deleted: string[], added: string[] }} edits
 * @returns {string}
 */
function applyLineEdits(previous, edits) {
  let text = previous
  for (const removedLine of edits.deleted) {
    const at = text.indexOf(removedLine)
    if (at < 0) continue
    text = text.slice(0, at) + text.slice(at + removedLine.length)
  }
  return `${text}\n${edits.added.join('\n')}`
}

/**
 * Remove comments before looking for exported names or references.
 *
 * A comment is not a contract: `// export function oldName()` was counted as an
 * export, and a symbol mentioned only in a comment counted as a caller. Both
 * turned ordinary comment edits into CHANGE-06 denials. Approximation is
 * deliberate — this only feeds a heuristic, and erring towards fewer signals
 * can only make the guard quieter, never destructive.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripComments(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
    .replace(/^[ \t]*#[^\n]*$/gm, '')
}

/**
 * Collect exported symbol names from a file.
 * @param {string} text
 * @returns {Set<string>}
 */
function exportedNames(text) {
  const names = new Set()
  const code = stripComments(text)
  for (const pattern of EXPORT_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags)
    let match
    while ((match = re.exec(code)) !== null) {
      const name = match[1]
      // Python 私有/dunder 不是对外契约，改名不应触发回归风险。
      if (name.startsWith('_')) continue
      names.add(name)
    }
  }
  return names
}

/**
 * Does any other project file reference one of these names?
 * Bounded scan; a false negative only means this rule stays silent.
 *
 * @param {string} root
 * @param {string} selfRel
 * @param {string[]} names
 * @param {Set<string>} [skip] files this same call mutates (coordinated rename)
 * @returns {{ name: string, file: string } | null}
 */
function findExternalReference(root, selfRel, names, skip) {
  if (names.length === 0) return null
  const patterns = names.map(name => ({ name, re: new RegExp(`\\b${escapeRegExp(name)}\\b`) }))
  let visited = 0
  /**
   * @param {string} dir
   * @param {string} relBase
   * @returns {{ name: string, file: string } | null}
   */
  function walk(dir, relBase) {
    if (visited >= SCAN_MAX_FILES) return null
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const entry of entries) {
      if (visited >= SCAN_MAX_FILES) return null
      if (SCAN_IGNORE.has(entry.name)) continue
      const rel = relBase.length === 0 ? entry.name : `${relBase}/${entry.name}`
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        const hit = walk(full, rel)
        if (hit !== null) return hit
        continue
      }
      if (!entry.isFile() || rel === selfRel || !isCodeFile(rel)) continue
      // 同一次调用里被改写的文件是新内容，盘上还是旧引用；
      // 原子重命名（定义 + 调用方一起改）不该被当成「引用未更新」。
      if (skip instanceof Set && skip.has(rel)) continue
      visited += 1
      let text
      try {
        if (statSync(full).size > SCAN_MAX_BYTES) continue
        text = stripComments(readFileSync(full, 'utf8'))
      } catch {
        continue
      }
      for (const { name, re } of patterns) {
        if (re.test(text)) return { name, file: rel }
      }
    }
    return null
  }
  return walk(root, '')
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * @param {object} options
 * @param {() => string} options.projectRoot
 * @param {'off' | 'test-deletion' | 'all'} options.mode
 * @param {any} [options.trace]
 * @returns {(exec: any) => string | undefined}
 */
export function createChangeGuard({ projectRoot, mode, trace }) {
  return function changeGuard(exec) {
    if (mode === 'off') return undefined
    const root = projectRoot()

    if (exec.name === 'apply_patch') {
      for (const path of removedPaths(exec.name, exec.arguments ?? {})) {
        if (!TEST_FILE.test(path)) continue
        return deny(trace, exec, 'CHANGE-01', [
          'coderef-dsh 变更守卫拒绝：删除测试文件（CHANGE-01）',
          `  目标：${path}`,
          '  判据：删除测试是 AI 改坏代码后最常见的一步，且几乎不可能是本意。',
          '  出路：如确需删除，请人执行，或先在会话中确认。',
        ])
      }
      // `Move to` 把测试文件移出测试路径，效果等同删除；只改了目的地时它曾完全绕过本规则。
      for (const pair of movePairs(exec.arguments ?? {})) {
        if (pair.from.length === 0) continue
        if (!TEST_FILE.test(pair.from) || TEST_FILE.test(pair.to)) continue
        return deny(trace, exec, 'CHANGE-01', [
          'coderef-dsh 变更守卫拒绝：测试文件被移出测试路径（CHANGE-01）',
          `  来源：${pair.from} → ${pair.to}`,
          '  判据：Move 之后原路径不再有测试，效果等同删除测试文件。',
          '  出路：如确需调整测试位置，请让目的路径仍匹配测试文件命名，或由人确认。',
        ])
      }
    }

    if (mode !== 'all') return undefined

    const targets = mutationTargets(exec)
    if (targets.length === 0) return undefined

    // 同一次调用里被改写的文件（原子重命名：定义与调用方一起改）。
    const mutated = new Set(
      touchedPaths(exec.name, exec.arguments ?? {})
        .map(path => toPosix(relativeTo(toPosix(absolute(path, root)), root))),
    )

    for (const target of targets) {
      const targetAbs = absolute(target, root)
      if (!isCodeFile(targetAbs)) continue
      const previous = readComparable(targetAbs)
      if (previous === null) continue
      const next = exec.name === 'write'
        ? (typeof exec.arguments?.content === 'string' ? exec.arguments.content : null)
        : deriveNext(exec.name, { ...exec.arguments, path: target }, previous, root)
      if (next === null) continue

      const reason = inspectDegradation(exec, target, previous, next, root, trace, mutated)
      if (reason !== undefined) return reason
    }

    // Move 还会覆盖目的路径：目的文件原有的校验能力不能因为一次搬迁而悄悄消失。
    if (exec.name === 'apply_patch' && typeof exec.arguments?.input === 'string') {
      for (const pair of movePairs(exec.arguments)) {
        if (pair.from.length === 0 || !isCodeFile(pair.to)) continue
        const previous = readComparable(absolute(pair.to, root))
        const source = readComparable(absolute(pair.from, root))
        if (previous === null || source === null) continue
        const edits = patchLineEdits(exec.arguments.input, pair.from)
        const next = edits === null ? source : applyLineEdits(source, edits)
        const reason = inspectDegradation(exec, pair.to, previous, next, root, trace, mutated)
        if (reason !== undefined) return reason
      }
    }
    return undefined
  }
}

/**
 * Paths a mutation tool writes, including the `apply_patch` update blocks.
 * @param {any} exec
 * @returns {string[]}
 */
function mutationTargets(exec) {
  const args = exec.arguments ?? {}
  if (exec.name === 'write' || exec.name === 'edit') {
    return typeof args.file_path === 'string' ? [args.file_path] : []
  }
  if (exec.name === 'str_replace_editor') {
    if (args.command === 'view' || args.command === 'create') return []
    return typeof args.path === 'string' ? [args.path] : []
  }
  if (exec.name === 'apply_patch' && typeof args.input === 'string') {
    return parsePatch(args.input).updates
  }
  return []
}

/**
 * The four degradation rules, plus the original whole-file rewrite rule.
 *
 * @param {any} exec
 * @param {string} target path as the caller wrote it
 * @param {string} previous
 * @param {string} next
 * @param {string} root
 * @param {any} trace
 * @param {Set<string>} [mutated] files this same call rewrites (atomic rename)
 * @returns {string | undefined}
 */
function inspectDegradation(exec, target, previous, next, root, trace, mutated) {
  const before = countGuardSignals(previous)
  const after = countGuardSignals(next)

  // CHANGE-02: the original rule, kept first so its wording and threshold are
  // stable for callers that already rely on it.
  if (before >= 2 && after * 2 <= before) {
    const session = sessionKey(exec)
    const rewritten = trace?.writeCount?.(
      session,
      relativeTo(toPosix(absolute(target, root)), root),
    ) ?? 0
    return deny(trace, exec, 'CHANGE-02', [
      'coderef-dsh 变更守卫拒绝：整文件重写正在大幅削弱校验与异常处理（CHANGE-02）',
      `  目标：${target}`,
      `  判据：throw / try / catch / assert / raise 等校验信号 ${before} → ${after}（下降超过一半）`,
      rewritten > 0 ? `  归因：本回合该文件已被写入 ${rewritten} 次，这不是第一次改动。` : '',
      '  出路：若确实要重构，请改用 edit / apply_patch 做局部修改，让每一处删除可见；',
      '        或由人确认这是一次有意的简化。',
    ])
  }

  const validationBefore = countCategorySignals(previous, 'validation')
  const validationAfter = countCategorySignals(next, 'validation')
  if (validationBefore >= 2 && validationAfter === 0) {
    return deny(trace, exec, 'CHANGE-03', [
      'coderef-dsh 变更守卫拒绝：校验链疑似被删除（CHANGE-03）',
      `  目标：${target}`,
      `  判据：改动前有 ${validationBefore} 处校验/防御信号（validate / sanitize / assert / raise / try-catch 等），改动后一处不剩。`,
      '  出路：确认不是误删；若确实要移除，请说明原因并补充等价的输入校验，或由人确认。',
    ])
  }

  const retryBefore = countCategorySignals(previous, 'retry')
  const retryAfter = countCategorySignals(next, 'retry')
  if (retryBefore > 0 && retryAfter === 0) {
    return deny(trace, exec, 'CHANGE-04', [
      'coderef-dsh 变更守卫拒绝：重试/超时保护疑似被削弱（CHANGE-04）',
      `  目标：${target}`,
      `  判据：改动前有 ${retryBefore} 处重试/退避/超时信号，改动后一处不剩。`,
      '  出路：确认是否保留原有重试与超时；若改为调用方兜底，请在改动说明里写清。',
    ])
  }

  const constraintBefore = countCategorySignals(previous, 'constraint')
  const constraintAfter = countCategorySignals(next, 'constraint')
  if (constraintBefore >= 2 && constraintAfter === 0) {
    return deny(trace, exec, 'CHANGE-05', [
      'coderef-dsh 变更守卫拒绝：输入约束疑似被移除（CHANGE-05）',
      `  目标：${target}`,
      `  判据：改动前有 ${constraintBefore} 处约束信号（assert / len / max_length / limit / range 等），改动后一处不剩。`,
      '  出路：确认不是误删；边界与长度限制请保留，或由人确认为有意放宽。',
    ])
  }

  // CHANGE-06 only when the edit actually removed an exported symbol *and*
  // another project file still references it — a rename without callers is
  // ordinary refactoring, not a regression. Files rewritten by the same call
  // are not counted as stale callers: that is what makes a coordinated rename
  // atomic instead of a false positive.
  const namesAfter = exportedNames(next)
  const removed = [...exportedNames(previous)].filter(name => !namesAfter.has(name))
  if (removed.length > 0) {
    const selfRel = toPosix(relativeTo(toPosix(absolute(target, root)), root))
    const hit = findExternalReference(root, selfRel, removed, mutated)
    if (hit !== null) {
      return deny(trace, exec, 'CHANGE-06', [
        'coderef-dsh 变更守卫拒绝：删除的导出符号仍被其他文件引用（CHANGE-06）',
        `  目标：${target}`,
        `  判据：本次改动移除了导出 ${hit.name}，但 ${hit.file} 仍在引用它——这是一处会断的回归风险。`,
        '  出路：保留该导出（或先改完所有调用方再删）；若确需删除，请由人确认并一并修改引用处。',
      ])
    }
  }

  return undefined
}
