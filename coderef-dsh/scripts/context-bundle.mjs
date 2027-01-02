#!/usr/bin/env node
/**
 * 上下文包导出（6.7.5，opt-in、只读）。
 *
 * 用法：
 *   node scripts/context-bundle.mjs [projectRoot]                    # JSON 打到 stdout
 *   node scripts/context-bundle.mjs [projectRoot] --out <file.json>  # 显式写到指定文件
 *
 * 产物 = `coderef.context-bundle/1`：8 类成果（含 provenance 与 PROV 映射）+ 规则本体摘要 + digest。
 * 只读项目（不写 .coderef、不改任何文件）；不自动落盘——要存文件必须显式给 --out。
 */
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { collectArtifacts } from '../src/artifacts/collect.js'
import { buildContextBundle, verifyBundleDigest } from '../src/report/context-bundle.js'

const args = process.argv.slice(2)
const outIdx = args.indexOf('--out')
const outPath = outIdx >= 0 ? args[outIdx + 1] : ''
if (outIdx >= 0 && (!outPath || outPath.startsWith('--'))) {
  console.error('context-bundle: --out 需要一个文件路径')
  process.exit(2)
}
const rootArg = args.find((arg, i) => !arg.startsWith('--') && !(outIdx >= 0 && i === outIdx + 1))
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

if (outPath.length > 0) {
  const target = resolve(outPath)
  writeFileSync(target, text, 'utf8')
  console.log(`context-bundle: 已写出 ${target}`)
  console.log(`digest=${bundle.digest}（自校验=${verifyBundleDigest(bundle) ? '通过' : '失败'}）`)
  process.exit(0)
}
process.stdout.write(text)
