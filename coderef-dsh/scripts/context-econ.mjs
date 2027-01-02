#!/usr/bin/env node
/**
 * 上下文经济学实测 CLI（6.6.40 / 6.7.1 口径收紧：三路统一字节）。
 *
 * 用法：
 *   node scripts/context-econ.mjs [projectRoot] [--json]
 *   node scripts/context-econ.mjs --pairs <pairs.json> [--json]   # 配对 A/B 汇总（6.7.2）
 *
 * 量三路「拿到同样一份项目现状」的上下文成本（**字节（UTF-8）**；token 为 4 字节 ≈ 1 的
 * 量级粗估，仅供量级参照，不是计费口径）：
 *   A 注入：pre-step 真实装配出的一份 digest（用该项目真实的 findings 计数构造读者输出，
 *           预算 4000 由真实 createPreStepHandler 裁剪）——是「样例注入」，不是宿主实录；
 *   B 工具返回：最新 audit_findings_*.json 的原始字节数（模型调 coderef_audit 时的底层数据）；
 *   C 直接读原文：findings 指向的源文件合计字节数（模型自己读代码的代价）。
 *
 * 只量成本；「答对率」一臂需要真实模型，见 docs/experiments/context-economics-6.6.40.md。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { createPreStepHandler } from '../src/context/index.js'
import { PAIRED_METRICS, economicsOf, measureProject, summarizePairedAb } from '../src/report/context-econ.js'

const args = process.argv.slice(2)
const asJson = args.includes('--json')

// 配对 A/B 汇总模式（6.7.2）：只做统计，不声称任何结果；见 docs/experiments/context-economics-6.6.40.md §四。
// 同时支持 `--pairs <file>` 与 `--pairs=<file>` 两种写法（6.7.3）。
const pairsEq = args.find(arg => arg.startsWith('--pairs='))
const pairsIdx = pairsEq ? -1 : args.indexOf('--pairs')
if (pairsEq || pairsIdx >= 0) {
  const pairsPath = pairsEq ? pairsEq.slice('--pairs='.length) : args[pairsIdx + 1]
  if (!pairsPath || pairsPath.startsWith('--')) {
    console.error('context-econ: --pairs 需要一个 JSON 文件（配对数组：[{ A: {...}, B: {...} }, ...]）')
    process.exit(2)
  }
  let pairs
  try {
    pairs = JSON.parse(readFileSync(pairsPath, 'utf8'))
  } catch (error) {
    console.error(`context-econ: 读不了配对文件 ${pairsPath}：${String(error?.message ?? error)}`)
    process.exit(2)
  }
  if (!Array.isArray(pairs)) {
    console.error(`context-econ: 配对文件必须是 JSON 数组（[{ A: {...}, B: {...} }, ...]），收到 ${typeof pairs}`)
    process.exit(2)
  }
  const summary = summarizePairedAb(pairs)
  if (asJson) {
    console.log(JSON.stringify(summary, null, 2))
    process.exit(0)
  }
  const LABELS = {
    ms: '耗时（ms）',
    toolCalls: '工具调用数',
    outputTokens: '输出 token',
    uncachedInputTokens: '非缓存输入 token',
  }
  console.log('配对 A/B 汇总（配对差 = A − B；正数表示 A 更大/更慢；只汇总，不声称结果）')
  console.log('')
  console.log('| 指标 | 对数 n | A 均值 | B 均值 | 平均差（A−B） | 差中位数 |')
  console.log('|---|---:|---:|---:|---:|---:|')
  for (const metric of PAIRED_METRICS) {
    const s = summary.metrics[metric]
    console.log(`| ${LABELS[metric]} | ${s.n} | ${s.aMean ?? '—'} | ${s.bMean ?? '—'} | ${s.meanDiff ?? '—'} | ${s.medianDiff ?? '—'} |`)
  }
  const p = summary.pass
  const rateText = (passed, rate) => (rate === null ? '—' : `${passed}/${p.n}（${rate}）`)
  console.log(`| 功能通过 | ${p.n} | ${rateText(p.aPassed, p.aRate)} | ${rateText(p.bPassed, p.bRate)} | ${p.diff ?? '—'} | — |`)
  console.log('')
  console.log(`共 ${summary.total} 对；有效 ${summary.valid} 对；剔除/无效 ${summary.dropped} 对（剔除须交代是哪一组、为什么）。`)
  process.exit(0)
}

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
const injectionText = (decision.messages?.[0]?.content ?? []).map(part => part.text ?? '').join('')
const injectionBytes = Buffer.byteLength(injectionText, 'utf8')

const econ = economicsOf({
  injectionBytes,
  toolBytes: measured.findingsBytes,
  rawBytes: measured.rawBytes,
})

if (asJson) {
  console.log(JSON.stringify({ measured, injectionBytes, economics: econ }, null, 2))
  process.exit(0)
}

const pct = ratio => (ratio === null ? '—' : `${Math.round(ratio * 100)}%`)
console.log(`项目：${projectRoot}`)
console.log(`最新 findings：${measured.findingsFile}（${measured.findingCount} 条：高 ${measured.high} / 中 ${measured.medium} / 低 ${measured.low}）`)
console.log('')
console.log('| 渠道 | 字节数（UTF-8） | token 量级粗估（÷4） | 注入 ÷ 该项 |')
console.log('|---|---:|---:|---:|')
console.log(`| A 注入（pre-step 样例 digest，上限 4000 字节级） | ${econ.injectionBytes} | ${econ.injectionTokens} | 1× |`)
console.log(`| B 工具返回（audit_findings JSON） | ${econ.toolBytes ?? '—'} | ${econ.toolTokens ?? '—'} | ${pct(econ.injectionVsTool)} |`)
console.log(`| C 直接读原文（${measured.rawFiles} 个被引源文件） | ${econ.rawBytes ?? '—'} | ${econ.rawTokens ?? '—'} | ${pct(econ.injectionVsRaw)} |`)
console.log('')
console.log(`口径：注入÷工具 = ${econ.injectionVsTool ?? '—'}，注入÷原文 = ${econ.injectionVsRaw ?? '—'}（<1 表示注入比该项省；仅上下文成本，不含答对率）`)
