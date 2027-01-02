/**
 * 规则本体 v0（6.7.5 / trustgraph 借鉴：本体是版本化数据 + 约束校验）：
 *
 * 钉住：
 *   - 真实登记册通过双向交叉校验（与 param-rules.json 的 id+title、CHANGE_RULE_IDS、verify-hints 检查类
 *     与 ruleId→检查类 映射一致）；CHANGE 规则号从 src/guards/change.js 的真源常量取，不抄字面量；
 *   - 漂移检测：缺 PARAM/CHANGE/HINT、id 重复、非法 status、observation 写成 active 或缺正反例 → 校验报错；
 *   - 反向检测：本体多出的幽灵 guard/code、未知/重复 hintClass、hintClass 与 verify-hints 映射不一致、
 *     title 与 param-rules.json 不一致 → 报错；
 *   - 空 refs / 非数组 refs 不得 ok；refs=null 不抛；不传 refs 只做本体自检（设计如此；公开契约给 ok）；
 *   - 返回拷贝：改 getRule/observedRules/listRules 的返回值不污染登记册；
 *   - 观察态：FALSY-01 = observation/observed；`isFindingRule` 对它和 HINT-* 返回 false（不是 findings 规则）；
 *   - CLI `scripts/rules-ontology.mjs` exit 0；真源 param-rules.json 为空/键改名/非数组时 exit 2（不给假绿）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
import { CHANGE_RULE_IDS } from '../src/guards/change.js'
import { VERIFY_CHECK_CLASSES, verifyHintFor, verifyHintInfo } from '../src/report/verify-hints.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const paramRules = JSON.parse(readFileSync(join(ROOT, 'src', 'guards', 'rules', 'param-rules.json'), 'utf8'))
const paramRuleList = paramRules.rules
const guardTitles = paramRuleList.map(r => ({ id: r.id, title: r.title }))

/** 按给定登记册现算 ruleId → verify-hints 检查类（null = 无提示）；hint 条目本身不在此列。 */
function hintClassMapFor(list) {
  const map = {}
  for (const rule of list) {
    if (rule && typeof rule.id === 'string' && rule.id.length > 0) {
      map[rule.id] = verifyHintInfo(rule.id)?.check ?? null
    }
  }
  return map
}

/** 真源齐全的 refs（给某个登记册版本现算 hint 映射）。 */
function refsFor(list = listRules()) {
  return {
    guardRuleIds: paramRuleList.map(r => r.id),
    changeIds: [...CHANGE_RULE_IDS],
    hintClasses: [...VERIFY_CHECK_CLASSES],
    guardTitles,
    hintClassByRule: hintClassMapFor(list),
  }
}

console.log('\n# 1. 真实登记册校验')

await check('真实真源交叉校验通过：17 条登记、PARAM/CROSS + CHANGE + 5 个提示类全部对齐', () => {
  assert.match(ONTOLOGY_VERSION, /^\d+\.\d+$/)
  assert.deepEqual([...RULE_STATUS], ['observed', 'active', 'deprecated'])
  assert.deepEqual([...RULE_KINDS], ['guard', 'code', 'hint', 'observation'])
  assert.deepEqual([...CHANGE_RULE_IDS], ['CHANGE-01', 'CHANGE-02', 'CHANGE-03', 'CHANGE-04', 'CHANGE-05', 'CHANGE-06'])
  const r = validateRulesOntology(undefined, refsFor())
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  assert.equal(r.count, 17)
  // 每条 hint 类都能在 verify-hints 里取到提示
  for (const cls of VERIFY_CHECK_CLASSES) {
    const rule = listRules().find(x => x.kind === 'hint' && x.hintClass === cls)
    assert.ok(rule, `缺少 hint 类 ${cls}`)
  }
  assert.ok(verifyHintFor('PARAM-EXEC-01').length > 0)
})

console.log('\n# 2. 漂移检测（真源 → 本体）')

const clone = () => listRules().map(r => ({ ...r, ...(r.examples ? { examples: { ...r.examples } } : {}) }))
/** 断言校验失败且错误里命中 pattern；refs 默认按待检登记册现算（齐全）。 */
const hasError = (list, pattern, refsOverride) => {
  const r = validateRulesOntology(list, refsOverride ?? refsFor(list))
  assert.equal(r.ok, false, `应校验失败（期望命中 ${pattern}）`)
  assert.ok(r.errors.some(e => pattern.test(e)), JSON.stringify(r.errors))
  return r
}

await check('缺真源里的 PARAM / CHANGE / hint 类 → 报错', () => {
  hasError(clone().filter(r => r.id !== 'PARAM-EXEC-01'), /PARAM-EXEC-01.*未登记/)
  hasError(clone().filter(r => r.id !== 'CHANGE-03'), /CHANGE-03.*未登记/)
  hasError(clone().filter(r => r.id !== 'HINT-BOUNDARY'), /boundary.*未登记/)
})

await check('id 重复 / status 非法 / kind 非法 / 缺 title 或 source → 报错', () => {
  const dup = clone(); dup.push({ ...dup[0] })
  hasError(dup, /id 重复/)
  const badStatus = clone(); badStatus[0] = { ...badStatus[0], status: 'draft' }
  hasError(badStatus, /status 非法/)
  const badKind = clone(); badKind[0] = { ...badKind[0], kind: 'rule' }
  hasError(badKind, /kind 非法/)
  const noTitle = clone(); noTitle[0] = { ...noTitle[0], title: '' }
  hasError(noTitle, /缺 title/)
})

await check('observation 规则：不许 status=active（不得进 findings）、必须带 scanner 与正/反例', () => {
  const active = clone()
  const i = active.findIndex(r => r.id === 'FALSY-01')
  active[i] = { ...active[i], status: 'active' }
  hasError(active, /observation 规则不能是 active/)
  const noEx = clone()
  const j = noEx.findIndex(r => r.id === 'FALSY-01')
  noEx[j] = { ...noEx[j], examples: undefined }
  hasError(noEx, /正\/反例/)
  const noScanner = clone()
  const k = noScanner.findIndex(r => r.id === 'FALSY-01')
  noScanner[k] = { ...noScanner[k], scanner: '' }
  hasError(noScanner, /缺 scanner/)
})

console.log('\n# 2b. 反向校验（本体 → 真源）')

await check('本体多出的幽灵 guard / code、未知/重复 hintClass → 报错', () => {
  const ghostGuard = clone()
  ghostGuard.push({ id: 'PARAM-GHOST-99', kind: 'guard', status: 'active', title: '幽灵守卫', source: 'x' })
  hasError(ghostGuard, /PARAM-GHOST-99.*真源 param-rules\.json 里没有/)

  const ghostCode = clone()
  ghostCode.push({ id: 'CHANGE-07', kind: 'code', status: 'active', title: '幽灵变更', source: 'x' })
  hasError(ghostCode, /CHANGE-07.*真源 CHANGE 规则/)

  const unknownHint = clone()
  unknownHint.push({ id: 'HINT-GHOST', kind: 'hint', status: 'active', title: '幽灵提示', source: 'x', hintClass: 'not-a-class' })
  hasError(unknownHint, /not-a-class.*不在 verify-hints 检查类/)

  const dupHint = clone()
  dupHint.push({ id: 'HINT-BOUNDARY-2', kind: 'hint', status: 'active', title: '重复提示', source: 'x', hintClass: 'boundary' })
  hasError(dupHint, /hintClass boundary 被多条 hint 条目重复登记/)
})

await check('hintClass 与 verify-hints 实际 ruleId→检查类 映射不一致（改错类 / 给无提示规则加 hintClass）→ 报错', () => {
  const wrongMap = clone()
  const i = wrongMap.findIndex(r => r.id === 'CHANGE-05')
  wrongMap[i] = { ...wrongMap[i], hintClass: 'boundary' }
  hasError(wrongMap, /CHANGE-05：本体 hintClass=boundary，与 verify-hints 实际映射 wrong-fix 不一致/)

  const invented = clone()
  const j = invented.findIndex(r => r.id === 'CHANGE-01')
  invented[j] = { ...invented[j], hintClass: 'wrong-fix' }
  hasError(invented, /CHANGE-01：本体 hintClass=wrong-fix，与 verify-hints 实际映射 \(无提示\) 不一致/)
})

await check('title 漂移：传了 guardTitles 才比（与 param-rules.json 不一致即报错）', () => {
  const drifted = clone()
  const i = drifted.findIndex(r => r.id === 'PARAM-EXEC-01')
  drifted[i] = { ...drifted[i], title: '改过的标题' }
  hasError(drifted, /PARAM-EXEC-01：本体 title「改过的标题」与 param-rules\.json「空的 shell 命令」不一致/)
  // 不传 guardTitles 时跳过 title 比对（其它 refs 齐全 → ok）
  const refs = refsFor(drifted)
  delete refs.guardTitles
  assert.equal(validateRulesOntology(drifted, refs).ok, true, '未声明 guardTitles 时跳过 title 比对')
})

console.log('\n# 2c. refs 容错：空 refs / 非数组 refs 不得 ok')

await check('空 refs 不得 ok；非数组/畸形 refs 字段报错；refs=null 不抛；不传 refs 只做自检（ok）', () => {
  const empty = validateRulesOntology(undefined, { guardRuleIds: [], changeIds: [], hintClasses: [] })
  assert.equal(empty.ok, false, '空 refs 不得 ok')
  assert.ok(empty.errors.some(e => /guard.*真源 param-rules\.json 里没有/.test(e)), JSON.stringify(empty.errors))
  assert.ok(empty.errors.some(e => /code.*真源 CHANGE 规则/.test(e)), JSON.stringify(empty.errors))
  assert.ok(empty.errors.some(e => /不在 verify-hints 检查类/.test(e)), JSON.stringify(empty.errors))

  const onlyGuardEmpty = validateRulesOntology(undefined, { guardRuleIds: [] })
  assert.equal(onlyGuardEmpty.ok, false, 'guardRuleIds 为空数组不得 ok')

  const badRefs = [
    { guardRuleIds: 'PARAM-EXEC-01' },
    { changeIds: 'CHANGE-01' },
    { hintClasses: 'param-field' },
    { guardRuleIds: ['PARAM-EXEC-01', 123] },
    { guardRuleIds: null },
    { guardTitles: 'x' },
    { hintClassByRule: [] },
  ]
  for (const bad of badRefs) {
    const r = validateRulesOntology(undefined, bad)
    assert.equal(r.ok, false, `畸形 refs 不得 ok：${JSON.stringify(bad)}`)
    assert.ok(r.errors.some(e => /refs\./.test(e)), JSON.stringify(r.errors))
  }

  assert.doesNotThrow(() => validateRulesOntology(undefined, null))
  assert.equal(validateRulesOntology(undefined, null).ok, true, 'refs=null 容错成 {}，只做本体自检')
  assert.equal(validateRulesOntology(undefined, {}).ok, true, '不传 refs 只做本体自检（设计如此）')
  assert.equal(validateRulesOntology(undefined).ok, true)
})

console.log('\n# 3. 观察态与 finding 门')

await check('FALSY-01 = observation/observed；isFindingRule 对 observation 与 hint 为 false，普通 guard/code 为 true', () => {
  assert.deepEqual(observedRules().map(r => r.id), ['FALSY-01'])
  const rule = getRule('FALSY-01')
  assert.equal(rule?.kind, 'observation')
  assert.equal(rule?.status, 'observed')
  assert.match(rule?.examples?.positive ?? '', /\|\|\s*\d+/)
  assert.match(rule?.examples?.negative ?? '', /\?\?/)
  assert.equal(isFindingRule('FALSY-01'), false)
  assert.equal(isFindingRule('PARAM-EXEC-01'), true)
  assert.equal(isFindingRule('CHANGE-02'), true)
  assert.equal(isFindingRule('HINT-BOUNDARY'), false, 'hint 是「怎么验」提示族，不是 findings 规则')
  assert.equal(isFindingRule('HINT-PARAM-FIELD'), false)
  assert.equal(isFindingRule('NO-SUCH-RULE'), false)
  assert.equal(getRule(null), null)
})

await check('getRule / observedRules / listRules 返回独立拷贝：改返回值不污染登记册', () => {
  const rule = getRule('FALSY-01')
  rule.status = 'deprecated'
  rule.title = '被改的标题'
  rule.examples.positive = '被改的正例'
  const observed = observedRules()
  observed[0].status = 'deprecated'
  observed[0].examples.positive = '又被改的正例'
  const listed = listRules()
  listed[0].status = 'deprecated'
  listed[0].title = '被改的标题'

  const fresh = getRule('FALSY-01')
  assert.equal(fresh.status, 'observed')
  assert.match(fresh.title, /显式 0/)
  assert.equal(fresh.examples.positive, 'const limit = opts.limit || 100')
  assert.deepEqual(observedRules().map(r => r.id), ['FALSY-01'])
  assert.equal(observedRules()[0].examples.positive, 'const limit = opts.limit || 100')
  assert.equal(listRules()[0].status, 'active')
  assert.equal(getRule('PARAM-EXEC-01').status, 'active')
  assert.equal(isFindingRule('FALSY-01'), false)
  // 登记册未被改坏 → 真实校验仍通过
  assert.equal(validateRulesOntology(undefined, refsFor()).ok, true)
})

console.log('\n# 4. CLI（scripts/rules-ontology.mjs）')

await check('CLI rules-ontology.mjs：--json 与文本输出；exit 0', () => {
  const script = join(ROOT, 'scripts', 'rules-ontology.mjs')
  const out = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  assert.equal(JSON.parse(out.stdout).ok, true)
  const text = spawnSync(process.execPath, [script], { encoding: 'utf8' })
  assert.equal(text.status, 0)
  assert.match(text.stdout, /rules-ontology: ok/)
})

await check('真源 param-rules.json 为空 / 键改名 / rules 非数组 → exit 2 明确说因（不假绿、不误报读不了）', () => {
  const sim = mkdtempSync(join(tmpdir(), 'coderef-ontology-sim-'))
  try {
    cpSync(join(ROOT, 'src'), join(sim, 'src'), { recursive: true })
    cpSync(join(ROOT, 'scripts'), join(sim, 'scripts'), { recursive: true })
    const script = join(sim, 'scripts', 'rules-ontology.mjs')
    const paramFile = join(sim, 'src', 'guards', 'rules', 'param-rules.json')

    const healthy = spawnSync(process.execPath, [script], { encoding: 'utf8' })
    assert.equal(healthy.status, 0, healthy.stderr)
    assert.match(healthy.stdout, /rules-ontology: ok/)

    // 空 rules 数组
    writeFileSync(paramFile, JSON.stringify({ rules: [] }), 'utf8')
    const empty = spawnSync(process.execPath, [script], { encoding: 'utf8' })
    assert.equal(empty.status, 2, empty.stdout + empty.stderr)
    assert.match(empty.stderr, /没解析到任何.*规则.*拒绝给 ok/)
    assert.doesNotMatch(empty.stderr, /读不了/)
    const emptyJson = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8' })
    assert.equal(emptyJson.status, 2)
    assert.equal(JSON.parse(emptyJson.stdout).ok, false)

    // 键改名
    writeFileSync(paramFile, JSON.stringify({ ruleset: [{ id: 'PARAM-EXEC-01', title: '空的 shell 命令' }] }), 'utf8')
    const renamed = spawnSync(process.execPath, [script], { encoding: 'utf8' })
    assert.equal(renamed.status, 2, renamed.stdout + renamed.stderr)
    assert.match(renamed.stderr, /结构变了.*缺少 rules 数组/)
    assert.doesNotMatch(renamed.stderr, /读不了/)

    // rules 不是数组（对象）→ 报结构变了，而不是「读不了文件」
    writeFileSync(paramFile, JSON.stringify({ rules: { 'PARAM-EXEC-01': {} } }), 'utf8')
    const shaped = spawnSync(process.execPath, [script], { encoding: 'utf8' })
    assert.equal(shaped.status, 2, shaped.stdout + shaped.stderr)
    assert.match(shaped.stderr, /结构变了/)
    assert.doesNotMatch(shaped.stderr, /读不了/)
    assert.doesNotMatch(shaped.stderr, /is not a function/)
  } finally {
    try { rmSync(sim, { recursive: true, force: true }) } catch { /* 已删 */ }
  }
})

console.log(`\n${passed} checks passed`)
