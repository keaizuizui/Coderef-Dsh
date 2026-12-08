/**
 * Shell guard: closes the `bash -c "echo > file"` hole.
 *
 * A shell command is opaque text, so no path is parsed. Instead the guard looks
 * for two things together — a mutation verb *and* a literal fragment of a
 * forbidden path — which keeps `grep mcp README.md` allowed while denying
 * `echo ... > mcp/server.js`. Deliberately conservative: a false denial costs
 * one retry, a false allow costs the whole guarantee.
 */
import { pathRules } from '../intent/compile.js'
import { globNeedle } from '../intent/glob.js'
import { deny } from './deny.js'
import { shellCommand } from './patch.js'

/** Verbs that can create, overwrite, move, or delete a path. */
const MUTATION_VERB = new RegExp(
  String.raw`(^|[\s;&|(])(?:>>?|sed\s+-i\b|(?:tee|cp|mv|rm|del|erase|mkdir|touch|truncate|`
  + String.raw`Copy-Item|Move-Item|Remove-Item|Set-Content|Out-File|New-Item)\b)`,
  'i',
)

/**
 * @param {object} options
 * @param {() => import('../intent/load.js').IntentSet} options.intentSet
 * @param {any} [options.trace]
 * @returns {(exec: any) => string | undefined}
 */
export function createShellGuard({ intentSet, trace }) {
  return function shellGuard(exec) {
    const command = shellCommand(exec.name, exec.arguments)
    if (command === undefined) return undefined
    if (!MUTATION_VERB.test(command)) return undefined

    const rules = pathRules(intentSet())
    const lower = command.toLowerCase()
    for (const rule of rules) {
      for (const pattern of rule.patterns) {
        const needle = globNeedle(pattern)
        if (needle.length === 0) continue
        if (!lower.includes(needle.toLowerCase())) continue
        return deny(trace, exec, rule.intentId, [
          `coderef-dsh 守卫拒绝：shell 命令疑似写入意图 ${rule.intentId}「${rule.title}」禁止的路径`,
          `  依据：${rule.statement}`,
          `  命中：命令含写入动作，且出现禁用片段 "${needle}"（来自禁止面 ${pattern}）`,
          rule.quote ? `  用户原话：「${rule.quote}」` : '',
          '  说明：shell 命令不可静态解析，此判定按「写入动作 + 禁用片段」双条件生效；若为误判，请改用 write/edit 工具操作明确路径。',
          `  出路：若该决策需要变更，请人修改意图资产 intent/${rule.intentId}.json。`,
        ])
      }
    }
    return undefined
  }
}
