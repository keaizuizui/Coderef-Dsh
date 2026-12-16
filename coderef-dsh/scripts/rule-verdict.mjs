#!/usr/bin/env node
/**
 * 规则误报登记（只由人跑）。
 *
 *   node scripts/rule-verdict.mjs CHANGE-01 false_positive --note "这个删测试是误报：它在移动测试"
 *   node scripts/rule-verdict.mjs CROSS-ARG-01 true_positive
 *
 * 为什么是一个脚本而不是一个工具：误报是**人的判定**，不是模型的推断。把写入口
 * 暴露成工具，等于让 AI 自己改标尺——「它就能自己给自己开路」。所以：
 *   - 模型侧只有只读账本（`coderef_metrics_report(action=rules)`）；
 *   - 写只从这里进，记 `by`（默认取系统用户名），append-only。
 *
 * 退出码：0 写入成功 / 64 参数或环境不对（不猜）。
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { userInfo } from 'node:os'

import { HUMAN_VERDICTS, createRuleLedger } from '../src/observation/rule-ledger.js'

const USAGE = `用法：node scripts/rule-verdict.mjs <规则ID> <${HUMAN_VERDICTS.join('|')}> [--note "…"] [--root <项目根>] [--by <署名>]`

/** @param {string} message @param {number} [code] */
function fail(message, code = 64) {
  console.error(`coderef-dsh 规则误报登记：${message}`)
  console.error(USAGE)
  process.exit(code)
}

const argv = process.argv.slice(2)
if (argv.length < 2) fail('缺少规则 ID 或判定')
const [ruleId, verdict] = argv

if (!/^[A-Z][A-Z0-9-]{2,48}$/u.test(ruleId)) fail(`规则 ID 不合法：${JSON.stringify(ruleId)}`)
if (!HUMAN_VERDICTS.includes(verdict)) {
  fail(`判定只能是 ${HUMAN_VERDICTS.join(' / ')}，收到 ${JSON.stringify(verdict)}`)
}

/** @param {string} name @param {string} fallback */
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = argv[index + 1]
  if (typeof value !== 'string' || value.startsWith('--')) fail(`--${name} 缺少取值`)
  return value
}

const root = resolve(flag('root', process.cwd()))
if (!existsSync(root)) fail(`项目根不存在：${root}`)

const by = flag('by', (() => {
  try {
    return userInfo().username
  } catch {
    return 'human'
  }
})())

const ledger = createRuleLedger({ dir: resolve(root, '.coderef', 'dsh') })
const result = ledger.recordHumanVerdict({
  ruleId,
  verdict,
  note: flag('note', ''),
  by,
})

if (!result.ok) fail(String(result.reason ?? '写入失败'))

console.log(`已登记：${ruleId} → ${verdict}（by ${by}）`)
console.log(`账本：${resolve(root, '.coderef', 'dsh', 'rule-verdicts.jsonl')}（append-only，不改判据）`)
console.log('查看结论：让模型调 coderef_metrics_report(action=rules)，它只出「该降/该撤/该留」，不改规则。')
