#!/usr/bin/env node
/**
 * 规则本体校验（6.7.5）：把登记册与现有真源**双向**交叉比对——`param-rules.json` 的 id 与 title、
 * `src/guards/change.js` 的 `CHANGE_RULE_IDS`、`verify-hints` 的检查类与 `ruleId → 检查类` 映射；
 * 任何一边新增/改名/误加而另一边没跟就报错（防漂移）。
 * 真源里解析不到任何规则（空数组/键改名）时明确报错 exit 2，拒绝给 ok。
 *
 * 用法：node scripts/rules-ontology.mjs [--json]
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CHANGE_RULE_IDS } from '../src/guards/change.js'
import { VERIFY_CHECK_CLASSES, verifyHintInfo } from '../src/report/verify-hints.js'
import { listRules, validateRulesOntology } from '../src/rules/ontology.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const asJson = args.includes('--json')

/** 真源不可用/解析不到规则：拒绝给 ok，exit 2。 */
function refuse(message) {
  if (asJson) console.log(JSON.stringify({ ok: false, errors: [message], count: 0 }, null, 2))
  console.error(`rules-ontology: ${message}`)
  process.exit(2)
}

let paramRules
try {
  paramRules = JSON.parse(readFileSync(join(ROOT, 'src', 'guards', 'rules', 'param-rules.json'), 'utf8'))
} catch (error) {
  refuse(`读不了 param-rules.json：${String(error?.message ?? error)}`)
}
if (paramRules === null || typeof paramRules !== 'object' || !Array.isArray(paramRules.rules)) {
  refuse('param-rules.json 结构变了：缺少 rules 数组（拒绝给 ok）')
}
const rawRules = paramRules.rules.filter(r => r !== null && typeof r === 'object')
const guardRuleIds = rawRules.map(r => r.id).filter(id => typeof id === 'string' && id.length > 0)
if (guardRuleIds.length === 0) {
  refuse('真源 param-rules.json 的 rules 里没解析到任何规则 id（空/键改名），拒绝给 ok')
}
const guardTitles = guardRuleIds.map(id => {
  const rule = rawRules.find(r => r.id === id)
  return { id, title: typeof rule?.title === 'string' ? rule.title : '' }
})

// 变更守护的规则号真源：src/guards/change.js 导出的 CHANGE_RULE_IDS（与实际 deny 的 CHANGE-0n 一致）。
const changeIds = CHANGE_RULE_IDS.filter(id => typeof id === 'string' && id.length > 0)
if (changeIds.length === 0) {
  refuse('真源 src/guards/change.js 的 CHANGE_RULE_IDS 里没解析到任何规则 id，拒绝给 ok')
}

const hintClasses = VERIFY_CHECK_CLASSES.filter(cls => typeof cls === 'string' && cls.length > 0)
if (hintClasses.length === 0) {
  refuse('真源 src/report/verify-hints.js 的 VERIFY_CHECK_CLASSES 里没解析到任何检查类，拒绝给 ok')
}

// ruleId → verify-hints 实际检查类（null = 该类规则没有提示）；由脚本算好传入，ontology.js 保持纯函数。
const hintClassByRule = {}
for (const rule of listRules()) {
  if (typeof rule.id !== 'string' || rule.id.length === 0) continue
  hintClassByRule[rule.id] = verifyHintInfo(rule.id)?.check ?? null
}

const result = validateRulesOntology(undefined, {
  guardRuleIds,
  changeIds,
  hintClasses,
  guardTitles,
  hintClassByRule,
})
if (asJson) {
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}
if (result.ok) {
  console.log(`rules-ontology: ok（${result.count} 条登记；PARAM/CROSS、CHANGE、verify-hints 检查类与真源双向一致）`)
  process.exit(0)
}
console.error('rules-ontology: 校验失败：')
for (const e of result.errors) console.error(` - ${e}`)
process.exit(1)
