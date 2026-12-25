/**
 * Shell guard: closes the `bash -c "echo > file"` hole.
 *
 * A shell command is opaque text, so no path is parsed. Instead the guard looks
 * for two things together — a mutation verb *and* a literal fragment of a
 * forbidden path — which keeps `grep mcp README.md` allowed while denying
 * `echo ... > mcp/server.js`. Deliberately conservative: a false denial costs
 * one retry, a false allow costs the whole guarantee.
 *
 * 解释器的内联代码（`python3 -c "open(..., 'w')"`）也算写动作：没有 `>` 也能改文件，
 * 只按写动词判会漏掉这一整类。片段检查不变，所以没有禁用片段的解释器命令仍放行。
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
 * 解释器内联代码：`python3 -c "open(...)"`、`node -e "..."`、`perl -e ...`。
 *
 * 这类命令里没有 `>` / `rm` 之类的写动词，`open('…','w')` 只是字符串，
 * 所以原来整条被放行——一个 `python3 -c` 就能改写被禁路径。
 * 判定按「解释器 + 内联代码开关」处理：有内联代码就算写动作，
 * 再由下面的禁用片段检查判路径；宁可多拒一次，也不放过这条绕过路。
 */
const INTERPRETER_INLINE_CODE = new RegExp(
  String.raw`(^|[\s;&|(])(?:python[0-9.]*|py|pypy[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|pwsh|powershell)`
  + String.raw`(?:\s+--?[\w-]+)*\s+(?:-c|-e|-r|--eval|-Command|-EncodedCommand)\b`,
  'i',
)

/**
 * 内联代码里出现「写」的迹象（2026-12-25 收窄）。
 *
 * 解释器内联代码不再一律算写动作：`python3 -c "print('src/mcp/report')"` 只是只读打印，
 * 之前也会被拒。现在只有代码里出现写入迹象才算写；写动作的关键词按 Python / Node /
 * Perl / PowerShell 常见 API 列出。写入迹象的关键词按「宁可多认」列，漏一个=绕过。
 */
const INLINE_WRITE_SIGN = new RegExp(
  String.raw`(?:open\s*\([^)]*['"][rwabtx+]{1,4}['"]` // python: open(..., 'w'/'a'/'x'/'r+')
  + String.raw`|write\w*\s*\(|writeFile\w*|appendFile\w*|createWriteStream`
  + String.raw`|unlink|remove\s*\(|rmtree|rmdir|rename\w*\s*\(|makedirs|mkdir\s*\(|truncate|chmod`
  + String.raw`|copy\w*\s*\(|move\w*\s*\(`
  + String.raw`|Set-Content|Add-Content|Out-File|Remove-Item|Copy-Item|Move-Item|New-Item`
  + String.raw`|subprocess|system\s*\(|popen|exec\w*\s*\(|eval\s*\(|spawn\w*\s*\(|fs\.\w+)`,
  'i',
)

/** 命令里有没有「写」的语义（写动词；或解释器内联代码里出现写入迹象）。 */
function isWriteCommand(command) {
  if (MUTATION_VERB.test(command)) return true
  if (!INTERPRETER_INLINE_CODE.test(command)) return false
  return INLINE_WRITE_SIGN.test(command)
}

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
    if (!isWriteCommand(command)) return undefined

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
          `  命中：命令含写入动作（写动词或解释器内联代码 -c/-e），且出现禁用片段 "${needle}"（来自禁止面 ${pattern}）`,
          rule.quote ? `  用户原话：「${rule.quote}」` : '',
          '  说明：shell 命令不可静态解析，此判定按「写入动作 + 禁用片段」双条件生效；若为误判，请改用 write/edit 工具操作明确路径。',
          `  出路：若该决策需要变更，请人修改意图资产 intent/${rule.intentId}.json。`,
        ])
      }
    }
    return undefined
  }
}
