/**
 * Change guard: refuses a mutation that looks like a regression.
 *
 * Runs before the write, not after, so the damage never lands. Two rules only,
 * both chosen for low false-positive cost:
 *
 *   CHANGE-01  deleting a test file
 *   CHANGE-02  a full-file rewrite that drops most of the file's guard clauses
 *
 * These are built-in judgements, not project intents: they carry their own id
 * (`CHANGE-0n`) so a denial never pretends to be a human decision.
 */
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'

import { relativeTo, toPosix } from '../intent/glob.js'
import { deny, sessionKey } from './deny.js'
import { removedPaths } from './patch.js'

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
 * @param {string} filePath
 * @param {string} root
 * @returns {string}
 */
function absolute(filePath, root) {
  return isAbsolute(filePath) ? normalize(filePath) : join(root, filePath)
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
      return undefined
    }

    if (mode !== 'all' || exec.name !== 'write') return undefined
    const filePath = exec.arguments?.file_path
    const next = exec.arguments?.content
    if (typeof filePath !== 'string' || typeof next !== 'string') return undefined

    const target = absolute(filePath, root)
    let previous
    try {
      if (statSync(target).size > MAX_COMPARE_BYTES) return undefined
      previous = readFileSync(target, 'utf8')
    } catch {
      return undefined // new file: nothing to regress from
    }

    const before = countGuardSignals(previous)
    const after = countGuardSignals(next)
    // Two clauses halving is already a strong signal; one clause is too easy to
    // lose legitimately (a single `throw` moved into a helper).
    if (before < 2 || after * 2 > before) return undefined

    const session = sessionKey(exec)
    const rewritten = trace?.writeCount?.(session, relativeTo(toPosix(target), root)) ?? 0
    return deny(trace, exec, 'CHANGE-02', [
      'coderef-dsh 变更守卫拒绝：整文件重写正在大幅削弱校验与异常处理（CHANGE-02）',
      `  目标：${filePath}`,
      `  判据：throw / try / catch / assert / raise 等校验信号 ${before} → ${after}（下降超过一半）`,
      rewritten > 0 ? `  归因：本回合该文件已被写入 ${rewritten} 次，这不是第一次改动。` : '',
      '  出路：若确实要重构，请改用 edit / apply_patch 做局部修改，让每一处删除可见；',
      '        或由人确认这是一次有意的简化。',
    ])
  }
}
