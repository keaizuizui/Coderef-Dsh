/**
 * Shell guard for declared forbidden paths and human-owned intent assets.
 *
 * A shell command is opaque text and interpreters can construct paths at
 * runtime. Once a protected literal appears, an allowlist of clearly read-only
 * commands is safer than an ever-growing list of mutation verbs. The latter
 * missed `python -c`, `node -e`, `install`, `dd`, and many equivalent forms.
 */
import { pathRules } from '../intent/compile.js'
import { globNeedle } from '../intent/glob.js'
import { deny } from './deny.js'
import { shellCommand } from './patch.js'

/**
 * Clearly read-only file inspection commands. Shell metacharacters that can
 * redirect output, substitute commands, or start another shell invalidate the
 * read-only classification. This is deliberately narrow: a false denial costs
 * one retry, while a false allow can delete the policy itself.
 */
const READ_ONLY_COMMAND = /^\s*(?:sudo\s+)?(?:cat|head|tail|less|more|grep|rg|ag|sed\s+(?!-i\b)|git\s+(?:diff|show|status|log)\b|stat|file|wc|type|Get-Content|Select-String)\b[^<>`$()\r\n]*$/i

function readOnly(command) {
  if (/[<>`]|\$\(|\$\{|\b(?:eval|exec|bash|sh|zsh|pwsh|python|python3|node|perl|ruby)\b/i.test(command)) {
    return false
  }
  const segments = command.split(/&&|\|\||[;|\r\n]/).map(part => part.trim()).filter(Boolean)
  return segments.length > 0 && segments.every(segment => READ_ONLY_COMMAND.test(segment))
}

function protectedNeedles(intentSet, protectedPatterns) {
  const needles = new Map()
  for (const rule of pathRules(intentSet())) {
    for (const pattern of rule.patterns) {
      const needle = globNeedle(pattern)
      if (needle.length > 0) needles.set(needle.toLowerCase(), rule)
    }
  }
  for (const pattern of protectedPatterns) {
    const needle = globNeedle(pattern)
    if (needle.length > 0) needles.set(needle.toLowerCase(), {
      intentId: 'INTENT-ASSET',
      title: 'Human-owned intent assets',
      statement: '意图资产只由人维护；模型只能通过 write/edit 写入 intent/.proposals/ 草案通道，不得用 Shell 修改。',
      quote: '',
      directory: needle.replace(/[\\/]+$/, ''),
    })
  }
  return needles
}

/**
 * @param {object} options
 * @param {() => import('../intent/load.js').IntentSet} options.intentSet
 * @param {any} [options.trace]
 * @returns {(exec: any) => string | undefined}
 */
export function createShellGuard({
  intentSet,
  protectedPatterns = () => ['intent/**'],
  trace,
}) {
  return function shellGuard(exec) {
    const command = shellCommand(exec.name, exec.arguments)
    if (command === undefined || readOnly(command)) return undefined

    const patterns = typeof protectedPatterns === 'function' ? protectedPatterns() : protectedPatterns
    const lower = command.toLowerCase()
    // There is deliberately no Shell proposal-directory exception. Shell cannot
    // resolve symlinks/hard links or reliably identify the destination, so draft
    // writes must use the explicit write/edit tools with path checks.
    for (const [needle, rule] of protectedNeedles(intentSet, patterns)) {
      const directory = String(rule.directory ?? '').toLowerCase()
      const mentionsDirectory = directory.length > 0
        && new RegExp(`(?:^|[\\s"'=:(])${directory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[\\s"'\\\\/]|$)`).test(lower)
      if (!lower.includes(needle) && !mentionsDirectory) continue
      return deny(trace, exec, rule.intentId, [
        `coderef-dsh 守卫拒绝：shell 命令可能修改 ${rule.intentId}「${rule.title}」保护的路径`,
        `  依据：${rule.statement}`,
        `  命中：命令含受保护片段 "${needle}"，且不属于明确只读命令`,
        rule.quote ? `  用户原话：「${rule.quote}」` : '',
        '  说明：解释器、安装器和重定向都可能写文件，无法可靠枚举所有写入动词；因此对受保护路径采用保守判定。',
        rule.intentId === 'INTENT-ASSET'
          ? '  出路：草案只能写入 intent/.proposals/，正式意图由人修改。'
          : `  出路：若该决策需要变更，请人修改意图资产 intent/${rule.intentId}.json。`,
      ])
    }
    return undefined
  }
}
