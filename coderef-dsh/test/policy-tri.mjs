/**
 * 门三态口径（6.7.5 / trustgraph 的 Allowed/Filtered/Violation + policy.evaluation）：
 *
 * 钉住：
 *   - 映射纯函数：相关性门（false→filtered）、证据门槛（none/insufficient→filtered，partial/sufficient→allowed）、
 *     方向门、工具策略；未知/非法输入一律 → null（不 fail-open 成 allowed）；
 *     policyEvaluation 非法 determination / null 入参 → null（不编状态、不抛）；
 *   - pre-step 事件附带 `policy` + `determination` 字段（只增字段），旧字段不变；
 *   - 带三态字段的事件 replay 仍然 0 漂移（replay 只比 state/line/related）。
 */
import assert from 'node:assert/strict'

import {
  TRI_STATES,
  determinationForDirection,
  determinationForEvidence,
  determinationForRelevance,
  determinationForToolPolicy,
  policyEvaluation,
} from '../src/context/policy-tri.js'
import { createPreStepHandler } from '../src/context/index.js'
import { replayEvents } from '../src/replay/replay.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

console.log('\n# 1. 映射纯函数')

await check('三态表与各门映射：filtered 只用于「跳过/隐藏/降级」，不改变既有判定', () => {
  assert.deepEqual([...TRI_STATES], ['allowed', 'filtered', 'violation'])
  assert.equal(determinationForRelevance(false), 'filtered')
  assert.equal(determinationForRelevance(true), 'allowed')
  assert.equal(determinationForRelevance(null), 'allowed', '缺用户消息=不适用，不拦')
  assert.equal(determinationForEvidence('none'), 'filtered')
  assert.equal(determinationForEvidence('insufficient'), 'filtered')
  assert.equal(determinationForEvidence('partial'), 'allowed')
  assert.equal(determinationForEvidence('sufficient'), 'allowed')
  assert.equal(determinationForDirection(false), 'filtered')
  assert.equal(determinationForDirection(true), 'allowed')
  assert.equal(determinationForToolPolicy(false), 'filtered')
  assert.equal(determinationForToolPolicy(true), 'allowed')
})

await check('未知/非法输入 → null（不 fail-open 成 allowed）：拼错状态、undefined、非布尔、数字', () => {
  assert.equal(determinationForRelevance(undefined), null)
  assert.equal(determinationForRelevance('false'), null)
  assert.equal(determinationForRelevance(0), null)
  assert.equal(determinationForEvidence('NONE'), null, '大小写拼错不得当 allowed')
  assert.equal(determinationForEvidence('insufficent'), null, '拼写错误不得当 allowed')
  assert.equal(determinationForEvidence('error'), null)
  assert.equal(determinationForEvidence(undefined), null)
  assert.equal(determinationForEvidence(null), null)
  assert.equal(determinationForEvidence(''), null)
  assert.equal(determinationForDirection(undefined), null)
  assert.equal(determinationForDirection(null), null)
  assert.equal(determinationForDirection('false'), null)
  assert.equal(determinationForToolPolicy(undefined), null)
  assert.equal(determinationForToolPolicy(null), null)
  assert.equal(determinationForToolPolicy(0), null)
})

await check('policyEvaluation：合法三态产出事件形状；非法 determination / 缺 policy / null 入参 → null（不编、不抛）', () => {
  const ev = policyEvaluation({ policy: 'evidence_gate', determination: 'filtered', reason: '审计过期' })
  assert.deepEqual(ev, { type: 'policy.evaluation', policy: 'evidence_gate', determination: 'filtered', reason: '审计过期' })
  const withBlocks = policyEvaluation({ policy: 'tool', determination: 'filtered', blocks: true, request: 'req-1' })
  assert.equal(withBlocks.blocks, true)
  assert.equal(withBlocks.request, 'req-1')
  assert.equal(policyEvaluation({ policy: 'x', determination: 'denied' }), null)
  assert.equal(policyEvaluation({ determination: 'allowed' }), null)
  assert.equal(policyEvaluation(), null)
  assert.equal(policyEvaluation(null), null, 'null 入参不抛 TypeError')
  assert.equal(policyEvaluation('x'), null)
})

console.log('\n# 2. pre-step 事件附带三态（只增字段）')

const EMPTY_SET = { dir: 'intent', missing: true, records: [], active: [], byId: new Map(), proposals: 0 }

async function runOnce({ gate, content }) {
  const events = []
  const handler = createPreStepHandler({
    intentSet: () => EMPTY_SET,
    maxBytes: 8000,
    oncePerTurn: false,
    injectMode: 'auto',
    readEvidenceGate: async () => gate,
    onEvent: event => events.push(event),
  })
  const payload = {
    agent: { session: { id: 'tri-s' } }, turn: 1, step: 1, signal: { aborted: false },
    messages: [{ role: 'user', source: { kind: 'user' }, content }],
  }
  await handler(payload, async () => ({ kind: 'continue', messages: [] }))
  return events
}

await check('事件带 policy + determination：相关回合 allowed、无关回合 filtered；证据不足 filtered、充分 allowed', async () => {
  const relevant = await runOnce({ gate: { auditRan: false }, content: '帮我看看这个项目的审计结果' })
  const rel = relevant.find(e => e.kind === 'inject_relevance')
  assert.equal(rel?.payload.policy, 'inject_relevance')
  assert.equal(rel?.payload.determination, 'allowed')
  const gateEv = relevant.find(e => e.kind === 'evidence_gate')
  assert.equal(gateEv?.payload.policy, 'evidence_gate')
  assert.equal(gateEv?.payload.determination, 'filtered', 'auditRan=false → 门槛 none → filtered')
  assert.equal(gateEv?.payload.state, 'none', '旧字段不变')

  const sufficient = await runOnce({ gate: { auditRan: true, stale: false, findings: 1, located: 1 }, content: '看看这个项目的审计报告' })
  assert.equal(sufficient.find(e => e.kind === 'evidence_gate')?.payload.determination, 'allowed')
  assert.equal(sufficient.find(e => e.kind === 'evidence_gate')?.payload.state, 'sufficient')

  const irrelevant = await runOnce({ gate: { auditRan: false }, content: '今天天气不错，随便聊聊' })
  const relI = irrelevant.find(e => e.kind === 'inject_relevance')
  assert.equal(relI?.payload.related, false)
  assert.equal(relI?.payload.determination, 'filtered')
})

await check('带三态字段的事件回放仍 0 漂移（replay 只比既有字段）', async () => {
  const events = await runOnce({ gate: { auditRan: true, stale: true, findings: 2, located: 2 }, content: '帮我审计这个项目' })
  const replay = replayEvents(events)
  assert.equal(replay.mismatched, 0, JSON.stringify(replay.diffs))
  assert.equal(replay.checked, events.length)
})

console.log(`\n${passed} checks passed`)
