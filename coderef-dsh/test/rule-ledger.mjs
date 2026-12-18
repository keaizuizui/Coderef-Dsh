/**
 * 规则账本 + 生命周期（weakreferee 的观察期 / 误报台账 / 退役，重写实现）。
 *
 * 钉住五条判据：
 *   1. 120 秒内重复触发只算一次（否则一次循环就能把「观察期」刷满）；
 *   2. 零命中记「未观测」，既不转正也不退役；观察满 30 天零触发才建议撤；
 *   3. 误报超一成 → 建议降为只提醒；
 *   4. 没人核过 → 没有升级资格（不是默认没错）；
 *   5. 误报只能由人登记，坏输入被拒；账本读取/写入失败不抛。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEDUPE_WINDOW_MS,
  MAX_FALSE_POSITIVE_RATE,
  PROMOTE_MIN_HITS,
  RETIRE_AFTER_DAYS,
  classify,
  createRuleLedger,
} from '../src/observation/rule-ledger.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# classify：阈值是唯一的，不靠感觉')

check('零命中 + 观察满 30 天 → 建议撤掉', () => {
  const verdict = classify({ hits: 0, ageDays: RETIRE_AFTER_DAYS, reviewed: false, falsePositiveRate: null, judgedTotal: 0 })
  assert.equal(verdict.health, 'retire')
})

check('零命中但观察期不足 → 未观测（不转正、不退役）', () => {
  const verdict = classify({ hits: 0, ageDays: 3, reviewed: false, falsePositiveRate: null, judgedTotal: 0 })
  assert.equal(verdict.health, 'unobserved')
  assert.match(verdict.reason, /还没观测/)
})

check('误报超过一成 → 建议降级（即使命中很多）', () => {
  const verdict = classify({ hits: 100, ageDays: 10, reviewed: true, falsePositiveRate: 0.2, judgedTotal: 5 })
  assert.equal(verdict.health, 'demote')
})

check('没人核过 → 再观察（没有升级资格）', () => {
  const verdict = classify({ hits: 50, ageDays: 10, reviewed: false, falsePositiveRate: null, judgedTotal: 0 })
  assert.equal(verdict.health, 'hold')
  assert.match(verdict.reason, /没人核过/)
})

check('命中不够门槛 → 再观察', () => {
  const verdict = classify({ hits: PROMOTE_MIN_HITS - 1, ageDays: 10, reviewed: true, falsePositiveRate: 0, judgedTotal: 2 })
  assert.equal(verdict.health, 'hold')
})

check('命中够 + 误报 ≤ 一成 + 人工已核 → 可转正', () => {
  const verdict = classify({
    hits: PROMOTE_MIN_HITS, ageDays: 10, reviewed: true, falsePositiveRate: MAX_FALSE_POSITIVE_RATE, judgedTotal: 4,
  })
  assert.equal(verdict.health, 'promote')
})

console.log('\n# snapshot：从两份落盘证据聚合')

const root = mkdtempSync(join(tmpdir(), 'coderef-ledger-'))
const dir = join(root, '.coderef', 'dsh')
const now = Date.parse('2026-12-16T12:00:00.000Z')

/** 10 次真实命中，间隔 10 分钟（跨 120 秒去重窗口），另加一次「同窗口重复」。 */
const denials = []
for (let i = 0; i < 10; i += 1) {
  denials.push({
    ts: new Date(now - (10 - i) * 600_000).toISOString(),
    kind: 'guard_denial',
    rule_id: 'PROMOTE-01',
    tool: 'bash',
  })
}
denials.push({
  ts: new Date(now - 5 * 600_000 + 30_000).toISOString(),
  kind: 'guard_denial',
  rule_id: 'PROMOTE-01',
  tool: 'bash',
})
// 一条已生效但误报超一成的规则
denials.push({
  ts: new Date(now - 3_600_000).toISOString(),
  kind: 'guard_denial',
  rule_id: 'DEMOTE-01',
  tool: 'write',
})

const ledger = createRuleLedger({ dir, now: () => now, readDenials: () => denials })
ledger.record({ ruleId: 'WARN-ONLY-01', action: 'warn', tool: 'bash', session: 's' })
ledger.record({ ruleId: 'SKIP-ONLY-01', action: 'skip', tool: 'read', session: 's', reason: '没有调用历史' })
ledger.recordHumanVerdict({ ruleId: 'PROMOTE-01', verdict: 'true_positive', note: '人工核过 10 条全真' })
ledger.recordHumanVerdict({ ruleId: 'DEMOTE-01', verdict: 'false_positive', note: '正常重构被误判' })

const snapshot = ledger.snapshot()
const byId = Object.fromEntries(snapshot.map(row => [row.ruleId, row]))

check('同一条判据 120 秒内重复触发只算一次', () => {
  assert.equal(byId['PROMOTE-01'].hits, 10, '11 次拦截记录里同窗口那次不重复计数')
  assert.equal(byId['PROMOTE-01'].blocks, 11, '原始拦截数仍如实保留（去重只用于观察期）')
})

check('warn 也是真实触发，进命中计数', () => {
  assert.equal(byId['WARN-ONLY-01'].hits, 1)
  assert.equal(byId['WARN-ONLY-01'].health, 'hold', '没人核过 → 再观察')
})

check('命中够 + 人工核过 → promote', () => {
  assert.equal(byId['PROMOTE-01'].health, 'promote')
  assert.equal(byId['PROMOTE-01'].reviewed, true)
})

check('误报超一成 → demote', () => {
  assert.equal(byId['DEMOTE-01'].health, 'demote')
  assert.equal(byId['DEMOTE-01'].falsePositiveRate, 1)
})

check('只有 skip 的判据 → 未观测（命中去重不含 skip）', () => {
  assert.equal(byId['SKIP-ONLY-01'].hits, 0)
  assert.equal(byId['SKIP-ONLY-01'].skips, 1)
  assert.equal(byId['SKIP-ONLY-01'].health, 'unobserved')
})

check('报告只出结论：写明该降/该留，并声明不改判据', () => {
  const report = ledger.report()
  assert.match(report, /PROMOTE-01：可转正候选/)
  assert.match(report, /DEMOTE-01：建议降为只提醒/)
  assert.match(report, /引擎只出结论，不改判据/)
})

console.log('\n# 跨来源合并：block 与 warn 必须按时间统一去重')

check('后发生的 block 不能吞掉先发生的 warn（相隔 10 分钟是两次触发）', () => {
  const mixedDir = join(root, 'mixed-order')
  const denials = []
  let at = now - 3_600_000
  const mixed = createRuleLedger({ dir: mixedDir, now: () => at, readDenials: () => denials })
  // 先 warn，10 分钟后再 block。旧实现先数 block，再看 warn 时时间差为负，
  // 落进 120 秒窗口被当成重复丢弃 → 两次真实触发只记一次，转正被推迟。
  mixed.record({ ruleId: 'MIXED-01', action: 'warn', tool: 'bash' })
  at += 600_000
  denials.push({ ts: new Date(at).toISOString(), kind: 'guard_denial', rule_id: 'MIXED-01', tool: 'bash' })
  const row = mixed.snapshot().find(item => item.ruleId === 'MIXED-01')
  assert.equal(row.hits, 2, `两类命中相隔 10 分钟，应计 2 次，实际 ${row.hits}`)
  assert.equal(row.warns, 1)
  assert.equal(row.blocks, 1)
})

check('跨来源落在同一 120 秒窗口内仍只算一次', () => {
  const mixedDir = join(root, 'mixed-window')
  const denials = []
  let at = now - 7_200_000
  const mixed = createRuleLedger({ dir: mixedDir, now: () => at, readDenials: () => denials })
  mixed.record({ ruleId: 'MIXED-02', action: 'warn', tool: 'bash' })
  at += 30_000
  denials.push({ ts: new Date(at).toISOString(), kind: 'guard_denial', rule_id: 'MIXED-02', tool: 'bash' })
  const row = mixed.snapshot().find(item => item.ruleId === 'MIXED-02')
  assert.equal(row.hits, 1, '同一窗口内的两类命中只算一次')
  assert.equal(row.blocks, 1)
  assert.equal(row.warns, 1)
})

console.log('\n# 写入纪律：误报只能由人登记')

check('非法 verdict 被拒', () => {
  assert.equal(ledger.recordHumanVerdict({ ruleId: 'X-01', verdict: 'maybe' }).ok, false)
  assert.equal(ledger.recordHumanVerdict({ ruleId: '', verdict: 'true_positive' }).ok, false)
})

check('合法登记落盘并在下次读取时生效', () => {
  const ok = ledger.recordHumanVerdict({ ruleId: 'SKIP-ONLY-01', verdict: 'false_positive', note: '人工误报' })
  assert.equal(ok.ok, true)
  const next = createRuleLedger({ dir, now: () => now, readDenials: () => denials })
  const row = next.snapshot().find(item => item.ruleId === 'SKIP-ONLY-01')
  assert.equal(row.reviewed, true)
  assert.equal(row.falsePositiveRate, 1)
})

check('空账本报告说「还没观测」，不说「全部正常」', () => {
  const empty = createRuleLedger({ dir: join(root, 'empty'), now: () => now })
  const report = empty.report()
  assert.match(report, /还没观测|未观测/)
  assert.doesNotMatch(report, /全部正常|判据都正确。/)
})

check('坏账本行被跳过，不连累其它记录', () => {
  const broken = join(root, 'broken')
  const fs = createRuleLedger({ dir: broken, now: () => now })
  fs.record({ ruleId: 'A-01', action: 'warn', tool: 'x' })
  writeFileSync(join(broken, 'rule-events.jsonl'), '{bad json\n', { flag: 'a' })
  const rows = fs.snapshot()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].ruleId, 'A-01')
})

check('去重窗口常量就是 120 秒（文档与实现一致）', () => {
  assert.equal(DEDUPE_WINDOW_MS, 120_000)
})

console.log(`\n${passed} checks passed`)
