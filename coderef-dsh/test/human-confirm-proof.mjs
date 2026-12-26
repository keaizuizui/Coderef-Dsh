/**
 * 人门凭证（P2）：堵住「AI 自己编一个名字就把字签了」的缝。
 *
 * 旧的缝：`gov_confirm` / `retrofit_sign` 的 confirmedBy 是模型从工具参数里
 * 给的自由文本——AI 写 `confirmedBy: "李醉"` 就能签。角色守卫在未配置 roles
 * 时是 fail-open（放行），所以默认配置下这道门并不成立。
 *
 * 现在：confirmedBy 必须真的出现在该会话确认门的 answeredBy 记录里（宿主
 * userQuestions 的真实人侧回答），否则拒签。没有确认门记录 → 拒，不靠角色配置。
 */
import assert from 'node:assert/strict'

import { checkHumanConfirmProof } from '../src/skill/human-confirm-proof.js'
import { buildGovConfirmTool } from '../src/tools/declarations/gov-confirm-tool.js'
import { buildRetrofitSignTool } from '../src/tools/declarations/retrofit-sign.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 造一个最小确认门替身：answeredBySources 给固定记录。 */
const gateWith = answeredBySources => ({ answeredBySources: () => answeredBySources })
const noGate = gateWith({})

console.log('\n# checkHumanConfirmProof：凭据校验')

await check('confirmedBy 空 → 拒（缺确认人）', () => {
  const r = checkHumanConfirmProof({ confirmation: noGate, sessionId: 's1', confirmedBy: '' })
  assert.equal(r.ok, false)
  assert.match(r.reason, /缺少确认人/)
})

await check('确认门没有 answeredBySources → 拒，不默默放行', () => {
  const r = checkHumanConfirmProof({ confirmation: {}, sessionId: 's1', confirmedBy: '李醉' })
  assert.equal(r.ok, false)
  assert.match(r.reason, /无法取得/)
})

await check('会话没有任何 answeredBy 记录 → 拒（不能自己编个名字代签）', () => {
  const r = checkHumanConfirmProof({ confirmation: noGate, sessionId: 's1', confirmedBy: '李醉' })
  assert.equal(r.ok, false)
  assert.match(r.reason, /还没有经过确认门的人侧回答/)
})

await check('confirmedBy 不在 answeredBy 里 → 拒，并列出在案的人', () => {
  const gate = gateWith({ s1: ['张三'] })
  const r = checkHumanConfirmProof({ confirmation: gate, sessionId: 's1', confirmedBy: '李醉' })
  assert.equal(r.ok, false)
  assert.match(r.reason, /不在确认门记录/)
  assert.match(r.reason, /张三/)
})

await check('confirmedBy 命中 answeredBy → 放行', () => {
  const gate = gateWith({ s1: ['李醉'] })
  const r = checkHumanConfirmProof({ confirmation: gate, sessionId: 's1', confirmedBy: '李醉' })
  assert.equal(r.ok, true)
  assert.equal(r.grantedBy, '李醉')
})

await check('别的会话的人回答不能为这个会话作保', () => {
  const gate = gateWith({ s1: ['张三'], s2: ['李醉'] })
  const r = checkHumanConfirmProof({ confirmation: gate, sessionId: 's1', confirmedBy: '李醉' })
  assert.equal(r.ok, false)
})

console.log('\n# 两个签字工具：有确认门时校验人门凭证')

const fakeConfirmBackend = () => {
  const calls = []
  return {
    calls,
    available: true,
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'coderef_gov_issues') {
        return { ok: true, status_counts: { Detected: 1 }, issues: [{ id: 'ISSUE-1', status: 'Detected', title: '示例' }] }
      }
      if (name === 'coderef_gov_transition') return { ok: true, issue: { status: 'Confirmed' } }
      return { ok: true }
    },
  }
}

/** 最小可用 retrofit chain 替身：有待签阶段，record 仅在有 confirmedBy 时成功。 */
function fakeChain() {
  return {
    signingDraft: () => ({ stage: 'reverse-requirement', evidence: { text: 'x' }, title: '反推需求' }),
    status: () => ({ pending: [{ stage: 'reverse-requirement', evidence: { text: 'x' } }] }),
    record: (stage, evidence) => ({ ok: true }),
  }
}

await check('gov_confirm：有确认门 + 编名字 → 拒签，不调 transition', async () => {
  const backend = fakeConfirmBackend()
  const tool = buildGovConfirmTool({ backend, projectRoot: () => '/project', confirmation: noGate })
  const out = await tool.execute({ mode: 'sign', issue_id: 'ISSUE-1', confirmedBy: '李醉' }, { agent: { session: { id: 's1' } } })
  const text = JSON.stringify(out)
  assert.match(text, /还没有经过确认门的人侧回答|无法取得/)
  assert.equal(backend.calls.filter(c => c.name === 'coderef_gov_transition').length, 0)
})

await check('gov_confirm：有确认门 + 在案人 → 放行并调 transition', async () => {
  const backend = fakeConfirmBackend()
  const tool = buildGovConfirmTool({ backend, projectRoot: () => '/project', confirmation: gateWith({ s1: ['李醉'] }) })
  const out = await tool.execute({ mode: 'sign', issue_id: 'ISSUE-1', confirmedBy: '李醉' }, { agent: { session: { id: 's1' } } })
  assert.equal(backend.calls.filter(c => c.name === 'coderef_gov_transition').length, 1)
  assert.match(JSON.stringify(out), /Confirmed|已签/)
})

await check('retrofit_sign：有确认门 + 编名字 → 拒签，record 不被调', async () => {
  const recorded = []
  const chain = { ...fakeChain(), record: (stage, evidence) => { recorded.push({ stage, evidence }); return { ok: true } } }
  const tool = buildRetrofitSignTool({ retrofitChain: chain, confirmation: noGate })
  const out = await tool.execute({ mode: 'sign', confirmedBy: '李醉' }, { agent: { session: { id: 's1' } } })
  assert.match(JSON.stringify(out), /还没有经过确认门的人侧回答|不在确认门记录/)
  assert.equal(recorded.length, 0)
})

await check('retrofit_sign：有确认门 + 在案人 → 放行，record 被调', async () => {
  const recorded = []
  const chain = { ...fakeChain(), record: (stage, evidence) => { recorded.push({ stage, evidence }); return { ok: true } } }
  const tool = buildRetrofitSignTool({ retrofitChain: chain, confirmation: gateWith({ s1: ['李醉'] }) })
  await tool.execute({ mode: 'sign', confirmedBy: '李醉' }, { agent: { session: { id: 's1' } } })
  assert.equal(recorded.length, 1)
})

await check('无 confirmation 时兼容旧行为（不因改动把老调用拦死）', async () => {
  const backend = fakeConfirmBackend()
  const tool = buildGovConfirmTool({ backend, projectRoot: () => '/project' })
  await tool.execute({ mode: 'sign', issue_id: 'ISSUE-1', confirmedBy: '李醉' })
  assert.equal(backend.calls.filter(c => c.name === 'coderef_gov_transition').length, 1)
})

console.log(`\n${passed} checks passed`)
