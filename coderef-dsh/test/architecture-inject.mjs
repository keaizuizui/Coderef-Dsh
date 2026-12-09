/**
 * 阶段十一 AH 批：`architecture` 作为 inject 信号接入，不做 guard。
 *
 * 唯一权威口径是内部设计文档《角色与权限矩阵》（不随本仓公开） §6 #2：
 * 内核 arch_audit.identity 确定性产出结构化结论（verdict + refs），
 * 裸 fan_in 只是信号不是判据，最终归属由人拍板。
 *
 * 这里的断言全部是真 assert：有数据就读 verdict、零数据就报无数据、
 * 读取失败就报失败，且 priority 低于 [拦截]、不构成任何 guard 注册。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ARCHITECTURE_IDENTITY_PRIORITY,
  GOVERNANCE_STATUS_PRIORITY,
  assembleSections,
  createPreStepHandler,
  renderArchitectureIdentity,
} from '../src/context/index.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const EMPTY_SET = { dir: 'intent', missing: true, records: [], active: [], byId: new Map(), proposals: 0 }

/** 真实内核形状：`arch_audit.identity` 的紧凑项 + `identity_insight` 的 refs 项。 */
const IDENTITY = [
  {
    class_name: 'FusionResearchBot',
    copies: 3,
    active: 1,
    roots: 1,
    verdicts: ['活跃真身', '生产入口候选（无被调用者）', '孤本'],
    lead_src: 'src/live/bot.py',
    refs: [{ file: 'src/live/run.py', line: 12, sym: 'FusionResearchBot' }],
  },
  {
    name: 'LegacyBot',
    copies: [
      { verdict: '活跃真身', refs: [{ file: 'src/legacy/main.py', line: 8, sym: 'LegacyBot' }] },
      { verdict: '孤本', refs: [] },
    ],
  },
]

/** 跑一遍真实的 pre-step handler，拿回注入文本与框架可见的注册器状态。 */
async function inject(readArchitecture) {
  /** @type {any[]} */
  const registered = []
  const handler = createPreStepHandler({
    intentSet: () => EMPTY_SET,
    maxBytes: 8000,
    oncePerTurn: true,
    readArchitecture,
    // 若注入信号试图注册 guard，会落进这个数组；它必须始终为空。
    tools: { register: def => registered.push(def), guard: def => registered.push(def) },
  })
  const result = await handler(
    { agent: { session: { id: 'arch-inject' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  return { text: result.messages[0].content[0].text, registered }
}

console.log('\n# A1 有 identity 数据 → 注入 verdict + refs + fan_in 提示')
await check('结构化结论与引用证据进入注入，不复制内核全文、不写成自动判定', async () => {
  const { text } = await inject(() => IDENTITY)
  assert.match(text, /\[架构身份\]/)
  assert.match(text, /FusionResearchBot：活跃真身/)
  assert.match(text, /活跃真身/)
  assert.match(text, /孤本/)
  assert.match(text, /证据：src\/live\/run\.py:12 FusionResearchBot/, 'refs 被读出')
  assert.match(text, /证据：src\/legacy\/main\.py:8 LegacyBot/, 'identity_insight 形状的 refs 也被读出')
  assert.match(text, /裸 fan_in 只是信号不是判据/)
  assert.match(text, /最终归属由人拍板/)
  assert.doesNotMatch(text, /自动判定/, '不写成自动判定真身')
  assert.doesNotMatch(text, /lead_src|"verdicts"|copies: 3|3 个副本/, '只取 verdict + refs，不复制内核全文与裸计数')
})

console.log('\n# A2 零数据 / 读取失败 → 明说缺数据，不编造 verdict')
await check('空数组、null、无 verdict 的对象都降级为「无架构身份数据」', async () => {
  for (const empty of [[], null, undefined, {}, [{ class_name: 'X', copies: 2 }]]) {
    const { text } = await inject(() => empty)
    assert.match(text, /\[架构身份\] 无架构身份数据/, `输入 ${JSON.stringify(empty)} 必须降级`)
    assert.doesNotMatch(text, /活跃真身|孤本|生产入口候选|X：/, '不得编造 verdict')
  }
  assert.equal(renderArchitectureIdentity([]), '[架构身份] 无架构身份数据')
})

await check('reader 抛错 → 写「读取失败」，其余注入段仍在且无 verdict', async () => {
  const { text } = await inject(() => { throw new Error('kernel unavailable') })
  assert.match(text, /\[架构身份\] 读取失败/)
  assert.doesNotMatch(text, /活跃真身|孤本/)
  assert.match(text, /\[coderef-dsh · 项目意图\]/, '意图摘要未被架构读取失败拖垮')
  assert.equal(renderArchitectureIdentity(undefined), '[架构身份] 无架构身份数据')
})

console.log('\n# A3 priority 低于 [拦截]，且不构成 guard 注册')
await check('priority 3：低于治理状态 2、低于 [拦截] 1，预算收紧时先于 [拦截] 让位', async () => {
  assert.equal(ARCHITECTURE_IDENTITY_PRIORITY, 3)
  assert.ok(ARCHITECTURE_IDENTITY_PRIORITY > 1, '数值更大 = 优先级低于 [拦截] 的 1')
  assert.ok(ARCHITECTURE_IDENTITY_PRIORITY >= GOVERNANCE_STATUS_PRIORITY, '与治理状态同级或更低')
  assert.ok(ARCHITECTURE_IDENTITY_PRIORITY < 4, '高于可再生的记忆段 4')

  const ARCH = '[架构身份] 内核 arch_audit.identity 结构化结论'
  const DENIAL = '[拦截] 本会话已有守卫拒绝：L0×1。'
  const tight = assembleSections({
    maxBytes: DENIAL.length,
    sections: [
      { name: 'architecture', text: ARCH, priority: ARCHITECTURE_IDENTITY_PRIORITY },
      { name: 'denials', text: DENIAL, priority: 1, atomic: true },
    ],
  })
  assert.ok(!tight.text.includes('[架构身份]'), '架构信号先让位')
  assert.ok(tight.text.includes(DENIAL), '[拦截] 是 atomic，永不丢')
})

await check('注入路径不注册任何 guard（register 调用数 0 → 0）', async () => {
  const { text, registered } = await inject(() => IDENTITY)
  assert.deepEqual(registered, [], '架构信号不得注册 guard')
  assert.match(text, /最终归属由人拍板/, '判断留给人')
  assert.doesNotMatch(text, /\[拦截\]/, '架构信号本身不是拦截语句')
})

console.log('\n# A4 apply() 生产路径的 readArchitecture 接线')
{
  const { apply } = await import('../src/index.js')
  const preStepHandlers = []
  const disposers = []
  const ctx = () => ({
    // Capture the disposer: apply() registers the intent watcher here, and a
    // test must unload what it mounted instead of leaking the handle.
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    tools: { guard: () => {}, register: () => {} },
    on: (event, handler) => { if (event === 'agent/pre-step') preStepHandlers.push(handler) },
  })
  const root = mkdtempSync(join(tmpdir(), 'arch-inject-apply-'))
  const identity = [{
    class_name: 'LegacyBot',
    verdicts: ['活跃真身'],
    refs: [{ file: 'src/legacy/main.py', line: 8, sym: 'LegacyBot' }],
  }]
  try {
  await apply(ctx(), {
    projectRoot: root, intentDir: join(root, 'intent'),
    auditTool: false, dreamAutoRun: false, kernel: false,
    readArchitecture: async () => identity,
  })
  await check('apply() 配了 readArchitecture 时注入架构身份段', async () => {
    assert.equal(preStepHandlers.length, 1)
    const decision = await preStepHandlers[0]({ agent: { session: { id: 's1' } } }, async () => ({ kind: 'allow' }))
    const text = JSON.stringify(decision?.messages ?? [])
    assert.match(text, /架构身份|活跃真身/)
  })

  preStepHandlers.length = 0
  await apply(ctx(), {
    projectRoot: root, intentDir: join(root, 'intent'),
    auditTool: false, dreamAutoRun: false, kernel: false,
  })
  await check('apply() 未配 readArchitecture 时不编造架构段', async () => {
    const decision = await preStepHandlers[0]({ agent: { session: { id: 's1' } } }, async () => ({ kind: 'allow' }))
    const text = JSON.stringify(decision?.messages ?? [])
    assert.doesNotMatch(text, /活跃真身|内核 arch_audit\.identity/)
  })
  } finally {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* keep unwinding */ }
    }
  }
}


console.log(`\n${passed} checks passed\n`)
