#!/usr/bin/env node
/**
 * 规则本体校验（6.7.5）：把登记册与现有真源交叉比对——`param-rules.json` 的 id、
 * `CHANGE-01..06`、`verify-hints` 的检查类；任何一边新增/改名而本体没跟就报错（防漂移）。
 *
 * 用法：node scripts/rules-ontology.mjs [--json]
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { VERIFY_CHECK_CLASSES } from '../src/report/verify-hints.js'
import { validateRulesOntology } from '../src/rules/ontology.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const asJson = args.includes('--json')

let guardRuleIds = []
try {
  const paramRules = JSON.parse(readFileSync(join(ROOT, 'src', 'guards', 'rules', 'param-rules.json'), 'utf8'))
  guardRuleIds = (paramRules.rules ?? []).map(r => r.id).filter(id => typeof id === 'string')
} catch (error) {
  console.error(`rules-ontology: 读不了 param-rules.json：${String(error?.message ?? error)}`)
  process.exit(2)
}
// 变更守护 6 条在 src/guards/change.js 里以字面量判断；这里列 id 与本体交叉比对。
const changeIds = ['CHANGE-01', 'CHANGE-02', 'CHANGE-03', 'CHANGE-04', 'CHANGE-05', 'CHANGE-06']

const result = validateRulesOntology(undefined, {
  guardRuleIds,
  changeIds,
  hintClasses: [...VERIFY_CHECK_CLASSES],
})
if (asJson) {
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}
if (result.ok) {
  console.log(`rules-ontology: ok（${result.count} 条登记；PARAM/CROSS、CHANGE、verify-hints 检查类与真源一致）`)
  process.exit(0)
}
console.error('rules-ontology: 校验失败：')
for (const e of result.errors) console.error(` - ${e}`)
process.exit(1)
