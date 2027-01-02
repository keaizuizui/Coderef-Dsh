#!/usr/bin/env node
/**
 * 「显式 0 被当缺省」观察扫描 CLI（6.7.4，astra-playbook ② 的最可控试点）。
 *
 * 用法：
 *   node scripts/falsy-scan.mjs [projectRoot] [--json]
 *
 * 只读、opt-in、**只产出「观察候选」**——不是 findings，不进报告/指标，不改任何文件：
 *   - 只匹配 JS/TS 里 `<计数/阈值类标识符> || <数字>`（`opts.limit || 100` 会把显式 0 当缺省）；
 *   - 不含 `??`（不塌缩 false/0）、不含字符串默认值、注释/字符串内的不算；
 *   - 跳过 node_modules/.git/dist/build 等目录与 >256KB 文件。
 * 每条候选都需人工复核；观察足够多、确认精度够高后，才谈要不要转成正式检测规则。
 */
import { resolve } from 'node:path'

import {
  FALSY_MAX_BYTES,
  FALSY_MAX_FILES,
  FALSY_MAX_HITS,
  scanProject,
} from '../src/report/falsy-scan.js'

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const rootArg = args.find(arg => !arg.startsWith('--'))
const projectRoot = resolve(rootArg ?? process.cwd())

const result = scanProject(projectRoot)
if (result.ok !== true) {
  console.error(`falsy-scan: ${result.reason}`)
  process.exit(2)
}
if (asJson) {
  console.log(JSON.stringify(result, null, 2))
  process.exit(0)
}
console.log('「显式 0 被当缺省」观察候选（未确认；不是 findings，不进报告/指标，不改任何文件）')
if (result.rule) console.log(`规则本体：${result.rule.id}（kind=${result.rule.kind}，status=${result.rule.status}）${result.disabled ? ' —— 已停用' : ''}`)
if (result.disabled) {
  console.log('该观察规则在规则本体里不是 observed（可能已 deprecated / 未登记）：本次不扫描。')
  process.exit(0)
}
console.log(`扫描 ${result.scannedFiles} 个 JS/TS 文件（跳过 >${Math.round(FALSY_MAX_BYTES / 1024)}KB 文件 ${result.skippedLarge} 个；上限 ${FALSY_MAX_FILES} 文件 / ${FALSY_MAX_HITS} 条候选）`)
console.log(`命中候选：${result.candidates.length} 条${result.truncatedFiles ? '（文件数已截断）' : ''}${result.truncatedHits ? '（候选数已截断）' : ''}`)
console.log('')
for (const c of result.candidates) {
  console.log(`- ${c.file}:${c.line}  ${c.name} || ${c.defaultValue}`)
  console.log(`    ${c.snippet}`)
}
console.log('')
console.log('口径：只匹配「计数/阈值类标识符 || 数字」的 JS/TS 写法（不含 `??`、不含字符串默认值）。')
console.log('每条都需人工复核：可能是故意的兜底；确认是缺陷后再自行处理。')
