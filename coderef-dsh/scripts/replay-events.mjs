#!/usr/bin/env node
/**
 * 事件回放 / 判定漂移检查（6.6.41）。
 *
 * 用法：
 *   node scripts/replay-events.mjs [projectRoot] [--json]
 *
 * 读 `<projectRoot>/.coderef/dsh/events/events-*.jsonl`，把里面记录的判定
 * （`evidence_gate` 证据门槛 / `inject_relevance` 相关性门）用当前代码重算一遍，
 * 与记录的结果比对：不一致就是「行为漂移」的 diff（退出码 1）。
 * `guard_decision`（守卫拒绝/异常，6.7.8）不可重算，只做结构自洽校验（合法计 checked，
 * 畸形计 skipped，不产生 diff）；事件里只带 ruleId/decision/tool/argsSha1，不含原文。
 *
 * 注（6.7.1）：事件日志不再放 `audit_log/`（那里会被 metrics 当内核审计记录读走）；
 * `inject_relevance` 默认不落用户消息原文，无原文的事件只做结构一致性校验。
 *
 * 退出码：0 无漂移；1 有 diff（行为漂移）；2 没有事件日志（先把插件装上跑一轮真实会话）。
 */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { listEventFiles, readEventFiles } from '../src/replay/event-log.js'
import { replayEvents } from '../src/replay/replay.js'

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const rootArg = args.find(arg => !arg.startsWith('--'))
const projectRoot = resolve(rootArg ?? process.cwd())
const dir = join(projectRoot, '.coderef', 'dsh', 'events')

const files = listEventFiles(dir)
if (files.length === 0) {
  console.error('replay-events: 没有事件日志（.coderef/dsh/events/events-*.jsonl）；先跑一轮真实会话再来')
  process.exit(2)
}
const { events, bad } = readEventFiles(files)
const result = replayEvents(events)

if (asJson) {
  console.log(JSON.stringify({ files: files.length, events: events.length, badLines: bad, ...result }, null, 2))
  process.exit(result.mismatched > 0 ? 1 : 0)
}

console.log(`项目：${projectRoot}`)
console.log(`事件文件：${files.length} 个；事件 ${events.length} 条（坏行 ${bad} 条已跳过）`)
console.log(`可回放判定：${result.checked} 条；跳过（不认识/不适用）：${result.skipped} 条；行为漂移：${result.mismatched} 处`)
for (const diff of result.diffs.slice(0, 20)) {
  console.log(`  - [事件 #${diff.index} ${diff.kind}] ${diff.field}：记录=${JSON.stringify(diff.expected)}，重放=${JSON.stringify(diff.actual)}`)
}
if (result.diffs.length > 20) console.log(`  … 还有 ${result.diffs.length - 20} 处未列出（用 --json 看全部）`)
process.exit(result.mismatched > 0 ? 1 : 0)
