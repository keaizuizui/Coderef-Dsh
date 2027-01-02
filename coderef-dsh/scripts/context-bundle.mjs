#!/usr/bin/env node
/**
 * 上下文包导出（6.7.5，opt-in、只读）。
 *
 * 用法：
 *   node scripts/context-bundle.mjs [projectRoot]                        # JSON 打到 stdout
 *   node scripts/context-bundle.mjs [projectRoot] --out <file.json>      # 显式写到指定文件
 *   node scripts/context-bundle.mjs [projectRoot] --out=<file.json>      # 同上（等号写法）
 *
 * 产物 = `coderef.context-bundle/1`：8 类成果（含 provenance 与 PROV 映射）+ 规则本体摘要 + digest。
 * 只读项目（不写 .coderef、不改任何文件）；不自动落盘——要存文件必须显式给 --out。
 * `--out` 写失败（目标是目录 / 父目录不存在等）→ 一句 `context-bundle: 无法写出 <path>：<原因>` + exit 2。
 *
 * 脱敏闸门（6.7.8，spidermap 悬空项 #1，fail-closed）：产物文本输出/写出前先过
 * `findSensitive`（`src/report/redact.js`）；命中敏感形态（私钥块 / sk- 令牌 / ghp_ 令牌 /
 * AKIA 密钥 / Bearer token / 绝对 Windows 用户路径）→ **拒绝输出也不写出**，
 * stderr 列出命中类型 + exit 2。`--json`/`--out`/stdout 全走同一处检查，不存在旁路。
 */
import { statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { collectArtifacts } from '../src/artifacts/collect.js'
import { buildContextBundle, verifyBundleDigest } from '../src/report/context-bundle.js'
import { findSensitive } from '../src/report/redact.js'

const args = process.argv.slice(2)

// 解析 --out <file> 与 --out=<file> 两种写法。
let outIdx = -1
let outPath = ''
let outTakesNext = false
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]
  if (arg === '--out') {
    outIdx = i
    outTakesNext = true
    outPath = typeof args[i + 1] === 'string' ? args[i + 1] : ''
    break
  }
  if (arg.startsWith('--out=')) {
    outIdx = i
    outTakesNext = false
    outPath = arg.slice('--out='.length)
    break
  }
}
if (outIdx >= 0 && (outPath.length === 0 || (outTakesNext && outPath.startsWith('--')))) {
  console.error('context-bundle: --out 需要一个文件路径')
  process.exit(2)
}
const rootArg = args.find((arg, i) => !arg.startsWith('--') && !(outTakesNext && outIdx >= 0 && i === outIdx + 1))
const projectRoot = resolve(rootArg ?? process.cwd())

const collected = collectArtifacts({ projectRoot })
if (collected.ok !== true) {
  console.error(`context-bundle: ${collected.error}`)
  process.exit(2)
}
const bundle = buildContextBundle({
  project: collected.project,
  artifacts: collected.artifacts,
  counts: collected.counts,
})
const text = `${JSON.stringify(bundle, null, 2)}\n`

// 脱敏闸门（fail-closed）：在 stdout 输出与 --out 写出之前统一检查，命中即拒绝。
const sensitiveHits = findSensitive(text)
if (sensitiveHits.length > 0) {
  console.error(`context-bundle: 拒绝输出——产物命中敏感内容（${sensitiveHits.join('、')}）；未写出任何内容（fail-closed）`)
  process.exit(2)
}

if (outPath.length > 0) {
  const target = resolve(outPath)
  let isDirectory = false
  try {
    isDirectory = statSync(target).isDirectory()
  } catch {
    isDirectory = false // 不存在 → 交给 writeFileSync 报出原因
  }
  if (isDirectory) {
    console.error(`context-bundle: 无法写出 ${target}：目标是目录，需要一个文件路径`)
    process.exit(2)
  }
  try {
    writeFileSync(target, text, 'utf8')
  } catch (error) {
    console.error(`context-bundle: 无法写出 ${target}：${String(error?.message ?? error)}`)
    process.exit(2)
  }
  console.log(`context-bundle: 已写出 ${target}`)
  console.log(`digest=${bundle.digest}（自校验=${verifyBundleDigest(bundle) ? '通过' : '失败'}）`)
  process.exit(0)
}
process.stdout.write(text)
