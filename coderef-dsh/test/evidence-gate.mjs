/**
 * 证据门槛 + 熔断（6.6.37 / 对标 RAGFlow evidence gate + decision breaker）：
 *
 * 钉住的契约：
 *   - evaluateEvidenceGate 四态：none（没审计过）/ insufficient（过期 / 全无定位）/
 *     partial（新鲜度或定位完整度未知/不全）/ sufficient（有数据、不过期、都有定位）；
 *   - 只有 none / insufficient 产出 `[证据不足] … → 下一步：\`coderef_audit\`` 一行；
 *   - gateInputFromStatus 把报告探针 status 映射成快照：available→auditRan，
 *     fresh true/false/null → stale 反向，high+medium+low→findings，located 不知道就是 null；
 *   - 熔断：连败 3 次打开、冷却 60s、冷却后只放一个探针、探针成功关闭、失败重开；
 *     失败时调用方跳过（保持旧行为、不丢证据、不拖慢）；
 *   - pre-step 接线：相关回合注入该行；sufficient/partial 不注入；读取抛错 3 次后
 *     第 4 次不再调用；无关回合 / injectMode off / 方向 writing 都不调用也不注入。
 */
import assert from 'node:assert/strict'

import {
  GATE_NEXT_STEP,
  GATE_STATES,
  evaluateEvidenceGate,
  gateInputFromStatus,
  renderEvidenceGateLine,
} from '../src/context/evidence-gate.js'
import { createCircuitBreaker } from '../src/context/circuit-breaker.js'
import { createPreStepHandler } from '../src/context/index.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const EMPTY_SET = { dir: 'intent', missing: true, records: [], active: [], byId: new Map(), proposals: 0 }

/** 跑一遍真实 pre-step handler，返回注入文本 + readEvidenceGate 被调用次数。 */
async function runPreStep({ worker = {}, payload = {} } = {}) {
  let calls = 0
  const opts = { ...worker }
  const baseReader = opts.readEvidenceGate
  if (typeof baseReader === 'function') {
    opts.readEvidenceGate = async (...args) => { calls += 1; return baseReader(...args) }
  }
  const handler = createPreStepHandler({
    intentSet: () => EMPTY_SET,
    maxBytes: 8000,
    oncePerTurn: false,
    ...opts,
  })
  const result = await handler(
    { agent: { session: { id: 'evidence-gate-s' } }, turn: 1, step: 1, signal: { aborted: false }, ...payload },
    async () => ({ kind: 'continue', messages: [] }),
  )
  return { text: result.messages?.[0]?.content?.[0]?.text ?? '', calls }
}

const RELATED = [{ role: 'user', source: { kind: 'user' }, content: '帮我看看这个项目的审计结果' }]
const UNRELATED = [{ role: 'user', source: { kind: 'user' }, content: '今天天气不错，聊聊天' }]

console.log('\n# 1. 门槛判定（evaluateEvidenceGate）')

await check('GATE_STATES 有序、下一步默认 coderef_audit', () => {
  assert.deepEqual([...GATE_STATES], ['none', 'insufficient', 'partial', 'sufficient'])
  assert.equal(GATE_NEXT_STEP, 'coderef_audit')
})

await check('没跑过/读不到审计（auditRan=false 或空输入）→ none', () => {
  assert.equal(evaluateEvidenceGate({ auditRan: false }).state, 'none')
  assert.equal(evaluateEvidenceGate(null).state, 'none')
  assert.equal(evaluateEvidenceGate({}).state, 'none')
})

await check('数据过期（stale=true）→ insufficient，原因写明过期', () => {
  const r = evaluateEvidenceGate({ auditRan: true, stale: true, findings: 5, located: 5 })
  assert.equal(r.state, 'insufficient')
  assert.match(r.reason, /过期/)
})

await check('全无定位（findings>0 且 located=0）→ insufficient，写明只作线索', () => {
  const r = evaluateEvidenceGate({ auditRan: true, stale: false, findings: 3, located: 0 })
  assert.equal(r.state, 'insufficient')
  assert.match(r.reason, /3 条发现.*没有可定位/)
  assert.match(r.reason, /线索/)
})

await check('数据新鲜、有发现、都有定位 → sufficient；0 发现且新鲜 → sufficient', () => {
  assert.equal(evaluateEvidenceGate({ auditRan: true, stale: false, findings: 4, located: 4 }).state, 'sufficient')
  assert.equal(evaluateEvidenceGate({ auditRan: true, stale: false, findings: 0, located: 0 }).state, 'sufficient')
})

await check('部分未知 → partial：新鲜度未知 / located 未知 / 部分无定位 / findings 读不出', () => {
  assert.equal(evaluateEvidenceGate({ auditRan: true, stale: null, findings: 4, located: 4 }).state, 'partial')
  assert.equal(evaluateEvidenceGate({ auditRan: true, stale: false, findings: 4, located: null }).state, 'partial')
  assert.equal(evaluateEvidenceGate({ auditRan: true, stale: false, findings: 4, located: 2 }).state, 'partial')
  assert.equal(evaluateEvidenceGate({ auditRan: true, stale: false, findings: null, located: null }).state, 'partial')
})

console.log('\n# 2. 探针状态映射（gateInputFromStatus）')

await check('available→auditRan；fresh true/false/null→stale false/true/null；high+medium+low→findings', () => {
  assert.deepEqual(gateInputFromStatus({ available: true, fresh: true, high: 1, medium: 2, low: 3, totalFiles: 10 }), {
    auditRan: true, stale: false, findings: 6, located: null, files: 10,
  })
  assert.deepEqual(gateInputFromStatus({ available: true, fresh: false, high: 1, medium: 0, low: 0 }), {
    auditRan: true, stale: true, findings: 1, located: null, files: null,
  })
  assert.deepEqual(gateInputFromStatus({ available: false, fresh: null }), {
    auditRan: false, stale: null, findings: null, located: null, files: null,
  })
  assert.deepEqual(gateInputFromStatus(null), { auditRan: false, stale: null, findings: null, located: null, files: null })
})

console.log('\n# 3. 提示行渲染（renderEvidenceGateLine）')

await check('只有 none / insufficient 输出一行 `[证据不足] … → 下一步：\`coderef_audit\``；其余返回空串', () => {
  const none = renderEvidenceGateLine(evaluateEvidenceGate({ auditRan: false }))
  assert.match(none, /^\[证据不足\] .+ → 下一步：`coderef_audit`$/)
  const stale = renderEvidenceGateLine(evaluateEvidenceGate({ auditRan: true, stale: true, findings: 1, located: 1 }))
  assert.match(stale, /^\[证据不足\] .*过期.* → 下一步：`coderef_audit`$/)
  assert.equal(renderEvidenceGateLine(evaluateEvidenceGate({ auditRan: true, stale: false, findings: 1, located: 1 })), '')
  assert.equal(renderEvidenceGateLine(evaluateEvidenceGate({ auditRan: true, stale: null, findings: 1, located: 1 })), '')
  assert.equal(renderEvidenceGateLine(null), '')
})

console.log('\n# 4. 熔断器（circuit-breaker）')

await check('连败到阈值打开；冷却内拒绝；冷却到期只放一个探针；探针成功关闭', () => {
  let t = 0
  const b = createCircuitBreaker({ threshold: 3, cooldownMs: 1000, now: () => t })
  assert.equal(b.allow(), true)
  b.recordFailure(); b.recordFailure()
  assert.equal(b.allow(), true, '未到阈值仍放行')
  b.recordFailure()
  assert.equal(b.state().open, true)
  assert.equal(b.allow(), false, '打开后冷却内不放行')
  t = 999
  assert.equal(b.allow(), false)
  t = 1000
  assert.equal(b.allow(), true, '冷却到期放一个探针')
  assert.equal(b.allow(), false, '探针在途时第二个调用被拒')
  b.recordSuccess()
  assert.deepEqual({ open: b.state().open, failures: b.state().failures, probing: b.state().probing }, { open: false, failures: 0, probing: false })
  assert.equal(b.allow(), true)
})

await check('探针失败重新打开并重新计时；reset 回到初始态', () => {
  let t = 0
  const b = createCircuitBreaker({ threshold: 2, cooldownMs: 500, now: () => t })
  b.recordFailure(); b.recordFailure()
  assert.equal(b.state().open, true)
  t = 500
  assert.equal(b.allow(), true)
  b.recordFailure()
  assert.equal(b.state().open, true, '探针失败仍打开')
  assert.equal(b.allow(), false, '重新计时，冷却内不放行')
  t = 999
  assert.equal(b.allow(), false)
  t = 1000
  assert.equal(b.allow(), true, '新冷却到期再放一个探针')
  b.recordSuccess()
  assert.equal(b.state().open, false)
  b.recordFailure(); b.recordFailure()
  b.reset()
  assert.deepEqual({ open: b.state().open, failures: b.state().failures, probing: b.state().probing }, { open: false, failures: 0, probing: false })
})

await check('cooldownMs=0 合法（打开后下一次立即放探针）；非法阈值回落默认 3；时钟抛错不炸', () => {
  const zero = createCircuitBreaker({ threshold: 1, cooldownMs: 0, now: () => 5 })
  zero.recordFailure()
  assert.equal(zero.state().open, true)
  assert.equal(zero.allow(), true, '冷却为 0：立刻可探针')
  const bad = createCircuitBreaker({ threshold: 0, cooldownMs: -1, now: () => { throw new Error('clock down') } })
  for (let i = 0; i < 3; i += 1) bad.recordFailure()
  assert.equal(bad.state().threshold, 3, '阈值 0 非法 → 默认 3')
  assert.equal(bad.state().cooldownMs, 60000, '负冷却 → 默认 60000')
  assert.doesNotThrow(() => bad.allow())
})

console.log('\n# 5. pre-step 接线（读取、熔断、与其它门的顺序）')

await check('相关回合：auditRan=false → 注入 `[证据不足]` 行；同时保留 [引用规则] 等常规注入', async () => {
  const { text } = await runPreStep({
    worker: { readEvidenceGate: async () => ({ auditRan: false }) },
    payload: { messages: RELATED },
  })
  assert.match(text, /\[证据不足\] /)
  assert.match(text, /下一步：`coderef_audit`/)
  assert.match(text, /\[引用规则\] 注入不是证据/)
})

await check('相关回合：stale → 注入过期提示；sufficient / partial → 不注入', async () => {
  const stale = await runPreStep({
    worker: { readEvidenceGate: async () => ({ auditRan: true, stale: true, findings: 2, located: 2 }) },
    payload: { messages: RELATED },
  })
  assert.match(stale.text, /\[证据不足\] .*过期/)
  const ok = await runPreStep({
    worker: { readEvidenceGate: async () => ({ auditRan: true, stale: false, findings: 2, located: 2 }) },
    payload: { messages: RELATED },
  })
  assert.doesNotMatch(ok.text, /\[证据不足\]/)
  const partial = await runPreStep({
    worker: { readEvidenceGate: async () => ({ auditRan: true, stale: null, findings: 2, located: null }) },
    payload: { messages: RELATED },
  })
  assert.doesNotMatch(partial.text, /\[证据不足\]/)
})

await check('读取连续抛错 3 次后熔断：第 4 轮不再调用读取器，且注入不中断（旧行为）', async () => {
  let calls = 0
  const handler = createPreStepHandler({
    intentSet: () => EMPTY_SET,
    maxBytes: 8000,
    oncePerTurn: false,
    injectMode: 'always',
    readEvidenceGate: async () => { calls += 1; throw new Error('probe down') },
  })
  for (let turn = 1; turn <= 5; turn += 1) {
    const result = await handler(
      { agent: { session: { id: 'gate-break' } }, turn, step: 1, signal: { aborted: false } },
      async () => ({ kind: 'continue', messages: [] }),
    )
    const text = result.messages?.[0]?.content?.[0]?.text ?? ''
    assert.match(text, /\[引用规则\]/, '读取器坏了也不影响注入')
    assert.doesNotMatch(text, /\[证据不足\]/, '失败不猜、不产出提示行')
  }
  assert.equal(calls, 3, '连续失败 3 次后熔断，不再调用读取器')
})

await check('无关回合 / injectMode off / 方向 writing：读取器不被调用，也不注入', async () => {
  const unrelated = await runPreStep({
    worker: { readEvidenceGate: async () => ({ auditRan: false }) },
    payload: { messages: UNRELATED },
  })
  assert.equal(unrelated.calls, 0)
  assert.doesNotMatch(unrelated.text, /\[证据不足\]/)

  const off = await runPreStep({
    worker: { injectMode: 'off', readEvidenceGate: async () => ({ auditRan: false }) },
    payload: { messages: RELATED },
  })
  assert.equal(off.calls, 0)

  const inactive = await runPreStep({
    worker: { injectMode: 'always', isActive: () => false, readEvidenceGate: async () => ({ auditRan: false }) },
    payload: { messages: RELATED },
  })
  assert.equal(inactive.calls, 0)
  assert.equal(inactive.text, '', 'writing 方向 0 字节注入')
})

await check('没有 readEvidenceGate（旧调用方）：行为与 6.6.36 完全一致（无 [证据不足]）', async () => {
  const { text } = await runPreStep({ worker: { injectMode: 'always' }, payload: { messages: RELATED } })
  assert.doesNotMatch(text, /\[证据不足\]/)
  assert.match(text, /\[引用规则\]/)
})

console.log(`\n${passed} checks passed`)
