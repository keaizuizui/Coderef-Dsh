#!/usr/bin/env node
/**
 * 导出 OKF 快照（只导出，不改内部真源）。
 *
 *   node scripts/export-okf.mjs --root <项目根> [--out .coderef/export/okf] [--at 2026-12-16T00:00:00Z]
 *
 * 导出什么：判据包里的规则、项目意图（intent/*.json）、以及一份导出摘要。
 * 不导出什么：知识图谱（内部真源在 SQLite，OKF 的无类型边表达不了行号与符号关系）。
 *
 * 三条纪律：
 *   1. 同一份输入 + 同一个 --at 必须产出同样的字节（便于 git diff 与复跑）；
 *   2. 私有字段只走 `x-coderef-*`，不污染 OKF 标准字段；
 *   3. 坏链接/缺 type 只报告（lint），不让导出失败——规范要求宽松消费。
 *
 * 退出码：0 成功（含「有 lint 警告」）/ 2 写失败 / 64 参数不对。
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { loadIntents } from '../src/intent/load.js'
import { loadRulePack } from '../src/guards/evaluate.js'
import { buildOkfBundle, lintBundle, renderConcept, writeOkfBundle } from '../src/report/okf.js'

const USAGE = '用法：node scripts/export-okf.mjs --root <项目根> [--out .coderef/export/okf] [--at <ISO 时间>]'

const argv = process.argv.slice(2)
/** @param {string} name @param {string} fallback */
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = argv[index + 1]
  if (typeof value !== 'string' || value.startsWith('--')) {
    console.error(`coderef-dsh OKF 导出：--${name} 缺少取值`)
    console.error(USAGE)
    process.exit(64)
  }
  return value
}

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}

const root = resolve(flag('root', process.cwd()))
if (!existsSync(root)) {
  console.error(`coderef-dsh OKF 导出：项目根不存在 ${root}`)
  process.exit(64)
}
const outDir = resolve(root, flag('out', '.coderef/export/okf'))
const at = flag('at', new Date().toISOString())

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8'))
const generatedBy = `coderef-dsh/${pkg.version}`

const pack = loadRulePack()
const concepts = []
for (const rule of pack.rules) {
  concepts.push({
    id: `rules/${rule.id}`,
    type: 'Rule',
    title: rule.title,
    status: Array.isArray(rule.testedOn) && rule.testedOn.length > 0 ? 'stable' : 'draft',
    sources: [{ resource: 'coderef-dsh/src/guards/rules/param-rules.json', title: rule.id }],
    tags: [rule.action, rule.severity],
    body: [`判定：${rule.message}`, '', `出路：${rule.fix}`].join('\n'),
    extra: {
      'x-coderef-action': rule.action,
      'x-coderef-severity': rule.severity,
      'x-coderef-scope': rule.scope,
    },
  })
}

const intents = await loadIntents(resolve(root, 'intent'))
for (const record of intents.records) {
  concepts.push({
    id: `intents/${record.id}`,
    type: 'Intent',
    title: record.title,
    status: record.status === 'confirmed' ? 'stable' : record.status === 'retired' ? 'deprecated' : 'draft',
    sources: [{ resource: `intent/${record.id}.json` }],
    tags: [record.tier, record.status],
    body: String(record.statement ?? ''),
    extra: {
      'x-coderef-tier': record.tier,
      'x-coderef-status': record.status,
      ...(record.compiles_to?.kind ? { 'x-coderef-compiles-to': record.compiles_to.kind } : {}),
    },
  })
}

concepts.push({
  id: 'report/summary',
  type: 'Report',
  title: '本仓知识快照摘要',
  status: 'stable',
  body: [
    `- 判据：${pack.rules.length} 条（拒装 ${pack.rejected.length} 条）`,
    `- 意图：${intents.records.length} 条（生效 ${intents.active.length} 条）`,
    '- 说明：本目录是派生快照，内部真源在 SQLite 与内核；冲突时以工具返回为准。',
  ].join('\n'),
  links: pack.rules.slice(0, 12).map(rule => ({ to: `rules/${rule.id}`, label: rule.id })),
  extra: { 'x-coderef-export-dir': '.coderef/export/okf' },
})

const bundle = buildOkfBundle({
  concepts,
  generatedBy,
  at,
  bundle: { title: 'CodeRef 知识快照', description: '只读导出：判据与意图。内部真源不在这里。' },
  log: [{ at, note: `导出 ${concepts.length} 条概念（${generatedBy}）` }],
})

const lint = lintBundle(bundle.files)
const written = writeOkfBundle({ files: bundle.files, outDir })
if (!written.ok) {
  console.error(`coderef-dsh OKF 导出：${written.reason}`)
  process.exit(2)
}

// 二次确认：文件确实是 renderConcept 的产物（防止「写了但内容不是格式」）。
const sample = bundle.files.find(file => file.path.startsWith('rules/'))
if (sample !== undefined) {
  const expected = renderConcept(concepts[0], { generatedBy, at })
  if (sample.content !== expected) {
    console.error('coderef-dsh OKF 导出：产物与 renderConcept 不一致（导出器有 bug）')
    process.exit(2)
  }
}

console.log(`已导出 ${written.written} 个文件到 ${written.outDir}`)
console.log(`概念 ${lint.concepts} 条；坏链 ${lint.brokenLinks.length}；缺 type ${lint.missingType.length}；重复 id ${lint.duplicates.length}`)
if (bundle.rejected.length > 0) console.log(`被拒概念：${bundle.rejected.map(item => `${item.id}（${item.reason}）`).join('、')}`)
if (lint.brokenLinks.length > 0) console.log(`坏链（只报告，不阻断）：${lint.brokenLinks.join('、')}`)
console.log('说明：导出是派生快照，内部真源不动；同一 --at 复跑应得到同样字节。')
