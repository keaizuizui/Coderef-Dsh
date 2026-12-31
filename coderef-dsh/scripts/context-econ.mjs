#!/usr/bin/env node
/**
 * 上下文经济学实测 CLI（6.6.40）。
 *
 * 用法：
 *   node scripts/context-econ.mjs [projectRoot] [--json]
 *
 * 量三路「拿到同样一份项目现状」的上下文成本（字符数；token 为 4 字符 ≈ 1 的粗估）：
 *   A 注入：pre-step 真实装配出的一份 digest（用该项目真实的 findings 计数构造读者输出，
 *           预算 4000 由真实 createPreStepHandler 裁剪）——是「样例注入」，不是宿主实录；
 *   B 工具返回：最新 audit_findings_*.json 的原样字节数（模型调 coderef_audit 时的底层数据）；
 *   C 直接读原文：findings 指向的源文件合计字节数（模型自己读代码的代价）。
 *
 * 只量成本；「答对率」一臂需要真实模型，见 docs/experiments/context-economics-6.6.40.md。
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPreStepHandler } from '../src/context/index.js'
import { economicsOf, measureProject } from '../src/report/context-econ.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const asJson = args.includes('--json')
const rootArg = args.find(arg => !arg.startsWith('--'))
const projectRoot = resolve(rootArg ?? process.cwd())

const measured = measureProject(projectRoot)
if (measured.ok !== true) {
  console.error(`context-econ: ${measured.reason}`)
  process.exit(2)
}

// 样例注入：用真实 pre-step 装配 + 预算裁剪，读者输出只用该项目的真实计数。
const EMPTY_SET = { dir: resolve(projectRoot, 'intent'), missing: true, records: [], active: [], byId: new Map(), proposals: 0 }
const handler = createPreStepHandler({
  intentSet: () => EMPTY_SET,
  maxBytes: 4000,
  oncePerTurn: false,
  injectMode: 'always',
  readHealth: async () => `[常驻] 审计发现 ${measured.findingCount} 条（高 ${measured.high} / 中 ${measured.medium} / 低 ${measured.low}）；具体定位回 coderef_audit 取当次结果`,
})
const decision = await handler(
  { agent: { session: { id: 'context-econ' } }, turn: 1, step: 1, signal: { aborted: false } },
  async () => ({ kind: 'continue', messages: [] }),
)
const injectionChars = (decision.messages?.[0]?.content ?? []).map(part => part.text ?? '').join('').length

const econ = economicsOf({
  injectionChars,
  toolChars: measured.findingsBytes,
  rawChars: measured.rawBytes,
})

if (asJson) {
  console.log(JSON.stringify({ measured, injectionChars, economics: econ }, null, 2))
  process.exit(0)
}

const pct = ratio => (ratio === null ? '—' : `${Math.round(ratio * 100)}%`)
console.log(`项目：${projectRoot}`)
console.log(`最新 findings：${measured.findingsFile}（${measured.findingCount} 条：高 ${measured.high} / 中 ${measured.medium} / 低 ${measured.low}${measured.findingsTruncated ? '；文件超 256KB 已截断' : ''}）`)
console.log('')
console.log('| 渠道 | 字符数 | token 粗估（÷4） | 相对注入 |')
console.log('|---|---:|---:|---:|')
console.log(`| A 注入（pre-step 样例 digest，上限 4000） | ${econ.injectionChars} | ${econ.injectionTokens} | 1× |`)
console.log(`| B 工具返回（audit_findings JSON） | ${econ.toolChars ?? '—'} | ${econ.toolTokens ?? '—'} | ${pct(econ.injectionVsTool)} |`)
console.log(`| C 直接读原文（${measured.rawFiles} 个被引源文件） | ${econ.rawChars} | ${econ.rawTokens} | ${pct(econ.injectionVsRaw)} |`)
console.log('')
console.log(`口径：A/B = ${econ.injectionVsTool ?? '—'}，A/C = ${econ.injectionVsRaw ?? '—'}（越小=注入越省；仅上下文成本，不含答对率）`)
