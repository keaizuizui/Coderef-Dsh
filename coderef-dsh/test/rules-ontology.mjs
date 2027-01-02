/**
 * 规则本体 v0（6.7.5 / trustgraph 借鉴：本体是版本化数据 + 约束校验）：
 *
 * 钉住：
 *   - 真实登记册通过校验（与 param-rules.json id、CHANGE-01..06、verify-hints 检查类一致）；
 *   - 漂移检测：缺 PARAM/CHANGE/HINT、id 重复、非法 status、observation 写成 active 或缺正反例 → 校验报错；
 *   - 观察态：FALSY-01 = observation/observed；`isFindingRule` 对它返回 false（不得进 findings）；
 *   - CLI `scripts/rules-ontology.mjs` exit 0。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  ONTOLOGY_VERSION,
  RULE_KINDS,
  RULE_STATUS,
  getRule,
  isFindingRule,
  listRules,
  observedRules,
  validateRulesOntology,
} from '../src/rules/ontology.js'
import { VERIFY_CHECK_CLASSES, verifyHintFor } from '../src/report/verify-hints.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const paramRules = JSON.parse(readFileSync(join(ROOT, 'src', 'guards', 'rules', 'param-rules.json'), 'utf8'))
const refs = {
  guardRuleIds: paramRules.rules.map(r => r.id),
  changeIds: ['CHANGE-01', 'CHANGE-02', 'CHANGE-03', 'CHANGE-04', 'CHANGE-05', 'CHANGE-06'],
  hintClasses: [...VERIFY_CHECK_CLASSES],
}

console.log('\n# 1. 真实登记册校验')

await check('真实真源交叉校验通过：17 条登记、PARAM/CROSS + CHANGE + 5 个提示类全部对齐', () => {
  assert.match(ONTOLOGY_VERSION, /^\d+\.\d+$/)
  assert.deepEqual([...RULE_STATUS], ['observed', 'active', 'deprecated'])
  assert.deepEqual([...RULE_KINDS], ['guard', 'code', 'hint', 'observation'])
  const r = validateRulesOntology(undefined, refs)
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  assert.equal(r.count, 17)
  // 每条 hint 类都能在 verify-hints 里取到提示
  for (const cls of VERIFY_CHECK_CLASSES) {
    const rule = listRules().find(x => x.kind === 'hint' && x.hintClass === cls)
    assert.ok(rule, `缺少 hint 类 ${cls}`)
  }
  assert.ok(verifyHintFor('PARAM-EXEC-01').length > 0)
})

console.log('\n# 2. 漂移检测（本体没跟真源走就报错）')

const clone = () => listRules().map(r => ({ ...r, ...(r.examples ? { examples: { ...r.examples } } : {}) }))
const hasError = (list, refsOverride, pattern) => {
  const r = validateRulesOntology(list, refsOverride ?? refs)
  assert.equal(r.ok, false, `应校验失败（期望命中 ${pattern}）`)
  assert.ok(r.errors.some(e => pattern.test(e)), JSON.stringify(r.errors))
}

await check('缺真源里的 PARAM / CHANGE / hint 类 → 报错', () => {
  hasError(clone().filter(r => r.id !== 'PARAM-EXEC-01'), refs, /PARAM-EXEC-01.*未登记/)
  hasError(clone().filter(r => r.id !== 'CHANGE-03'), refs, /CHANGE-03.*未登记/)
  hasError(clone().filter(r => r.id !== 'HINT-BOUNDARY'), refs, /boundary.*未登记/)
})

await check('id 重复 / status 非法 / kind 非法 / 缺 title 或 source → 报错', () => {
  const dup = clone(); dup.push({ ...dup[0] })
  hasError(dup, refs, /id 重复/)
  const badStatus = clone(); badStatus[0] = { ...badStatus[0], status: 'draft' }
  hasError(badStatus, refs, /status 非法/)
  const badKind = clone(); badKind[0] = { ...badKind[0], kind: 'rule' }
  hasError(badKind, refs, /kind 非法/)
  const noTitle = clone(); noTitle[0] = { ...noTitle[0], title: '' }
  hasError(noTitle, refs, /缺 title/)
})

await check('observation 规则：不许 status=active（不得进 findings）、必须带 scanner 与正/反例', () => {
  const active = clone()
  const i = active.findIndex(r => r.id === 'FALSY-01')
  active[i] = { ...active[i], status: 'active' }
  hasError(active, refs, /observation 规则不能是 active/)
  const noEx = clone()
  const j = noEx.findIndex(r => r.id === 'FALSY-01')
  noEx[j] = { ...noEx[j], examples: undefined }
  hasError(noEx, refs, /正\/反例/)
  const noScanner = clone()
  const k = noScanner.findIndex(r => r.id === 'FALSY-01')
  noScanner[k] = { ...noScanner[k], scanner: '' }
  hasError(noScanner, refs, /缺 scanner/)
})

console.log('\n# 3. 观察态与 finding 门')

await check('FALSY-01 = observation/observed；isFindingRule 为 false，普通 guard 为 true，未知为 false', () => {
  assert.deepEqual(observedRules().map(r => r.id), ['FALSY-01'])
  const rule = getRule('FALSY-01')
  assert.equal(rule?.kind, 'observation')
  assert.equal(rule?.status, 'observed')
  assert.match(rule?.examples?.positive ?? '', /\|\|\s*\d+/)
  assert.match(rule?.examples?.negative ?? '', /\?\?/)
  assert.equal(isFindingRule('FALSY-01'), false)
  assert.equal(isFindingRule('PARAM-EXEC-01'), true)
  assert.equal(isFindingRule('CHANGE-02'), true)
  assert.equal(isFindingRule('HINT-BOUNDARY'), true, 'hint 不是 findings 规则但 id 仍在册（非 observation）')
  assert.equal(isFindingRule('NO-SUCH-RULE'), false)
  assert.equal(getRule(null), null)
})

await check('CLI rules-ontology.mjs：--json 与文本输出；exit 0', () => {
  const script = join(ROOT, 'scripts', 'rules-ontology.mjs')
  const out = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(JSON.parse(out.stdout).ok, true)
  const text = spawnSync(process.execPath, [script], { encoding: 'utf8' })
  assert.equal(text.status, 0)
  assert.match(text.stdout, /rules-ontology: ok/)
})

console.log(`\n${passed} checks passed`)
