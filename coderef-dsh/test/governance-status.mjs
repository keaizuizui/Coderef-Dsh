/**
 * 阶段七 S 批：默认配置可见性。
 *
 * 用户判断的前提是「默认配置会骗人」：roleGuards / governance 默认 false，
 * 插件装上去看起来有治理，实际没开。这里全部用真 assert 验证状态确实来自
 * 实际开关、禁令确实来自已确认意图、读不到时不编造。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, governanceDegradation } from '../src/index.js'
import {
  assembleSections,
  GOVERNANCE_STATUS_PRIORITY,
  renderBansFromIntentSet,
  renderGovernanceStatus,
} from '../src/context/index.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const EMPTY_SET = { dir: 'intent', missing: true, records: [], active: [], byId: new Map(), proposals: 0 }
const L0_BAN = {
  id: 'L0-0001',
  tier: 'L0',
  status: 'confirmed',
  title: '禁生成物',
  statement: '不得写 generated 目录',
  compiles_to: { kind: 'forbid_paths', patterns: ['**/generated/**'] },
}

/** 真实跑一遍 apply()，拿回注入文本；intent 目录隔离，避免碰项目里的资产。 */
async function boot(options = {}, intentFiles = []) {
  const root = mkdtempSync(join(tmpdir(), 'coderef-gov-'))
  const intentDir = join(root, 'intent')
  mkdirSync(intentDir)
  for (const [name, body] of intentFiles) writeFileSync(join(intentDir, name), body)
  /** @type {any} */
  let preStep
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: { guard() {}, register() {} },
    on(event, handler) { if (event === 'agent/pre-step') preStep = handler },
    effect() {},
  }
  await apply(ctx, { projectRoot: root, intentDir, kernel: false, ...options })
  return {
    async inject(agent = { session: { id: 'main' } }) {
      const turn = await preStep(
        { agent, turn: 1, step: 1, signal: { aborted: false } },
        async () => ({ kind: 'continue', messages: [] }),
      )
      return turn.messages[0].content[0].text
    },
  }
}

console.log('\n# S1 治理状态两行')
await check('默认配置 → 注入说清两道防线各管什么、都没开，且留了「想打开」的口子', async () => {
  const text = await (await boot()).inject()
  const govLine = text.split('\n').find(line => line.startsWith('[治理]'))
  assert.match(govLine, /不管谁能动哪些工具（写文件那层还拦着）/, '角色守卫没开要说清后果，同时不能声称什么都不拦')
  assert.match(govLine, /不用你点头也能进下一步/, '阶段门没开要说到下一步')
  assert.match(govLine, /想打开的话说一声/, '要给出人能做的动作')
  assert.doesNotMatch(govLine, /roleGuards=|governance=|未启用/, '[治理] 行不再出现配置键和「未启用」这种转述')
  assert.match(text, /\[禁令\] 无生效禁令/)
  assert.equal(text.split('\n').filter(line => line.startsWith('[治理]') || line.startsWith('[禁令]')).length, 2, '恰好两行')
})

await check('显式 roleGuards:true + governance:true + confirm=review + roles → 两道防线都开着，且 auditor 会话收到该注入', async () => {
  const app = await boot({ roleGuards: true, governance: true, confirm: 'review', roles: { auditor: 'auditor' } })
  const auditor = { session: { id: 'auditor' }, role: 'auditor' }
  assert.equal(auditor.session.id, 'auditor', '使用 auditor 会话，而不是匿名会话')
  const text = await app.inject(auditor)
  const govLine = text.split('\n').find(line => line.startsWith('[治理]'))
  assert.match(govLine, /只有指定身份能动指定工具/)
  assert.match(govLine, /进下一步必须你点头/)
  assert.match(govLine, /confirm=review/)
  assert.doesNotMatch(govLine, /想打开的话说一声/, '都开时不再劝人打开')
  assert.doesNotMatch(text, /默认治理开关未启用/, '两个开关都开时不得报降级')
})

console.log('\n# S1b confirm 注入：配置写的是什么 vs 实际会怎样')
{
  const line = (status) => renderGovernanceStatus(status).split('\n')[0]

  await check('auto：显式写 confirm=auto，不说「必须你点头」', () => {
    const text = line({ roleGuards: false, governance: false, confirm: 'auto', roleSystem: false, bans: { ok: true, entries: [] } })
    assert.match(text, /不用你点头也能进下一步/)
    assert.match(text, /confirm=auto/)
    assert.doesNotMatch(text, /必须你点头/)
  })

  await check('review + 已配角色：说「必须你点头」并标明认出人', () => {
    const text = line({ roleGuards: false, governance: false, confirm: 'review', roleSystem: true, bans: { ok: true, entries: [] } })
    assert.match(text, /进下一步必须你点头/)
    assert.match(text, /confirm=review，已配角色/)
    assert.doesNotMatch(text, /实际等同 auto/)
  })

  await check('review 未配角色：如实写「实际等同 auto」（这是低风险口径，不改守卫）', () => {
    const text = line({ roleGuards: false, governance: false, confirm: 'review', roleSystem: false, bans: { ok: true, entries: [] } })
    assert.match(text, /实际等同 auto/)
    assert.match(text, /未配角色/)
    assert.doesNotMatch(text, /已配角色/)
    assert.doesNotMatch(text, /会等你/)
  })

  await check('strict + 已配角色：说「AI 不能代签」', () => {
    const text = line({ roleGuards: false, governance: false, confirm: 'strict', roleSystem: true, bans: { ok: true, entries: [] } })
    assert.match(text, /AI 不能代签/)
    assert.match(text, /confirm=strict/)
  })

  await check('strict 未配角色：说清这道闸会拒绝所有推进，并给出修法', () => {
    const text = line({ roleGuards: false, governance: false, confirm: 'strict', roleSystem: false, bans: { ok: true, entries: [] } })
    assert.match(text, /拒绝所有推进/)
    assert.match(text, /roles/)
    assert.match(text, /confirm=strict，未配角色/)
  })

  await check('真 apply：review 未配 roles 时注入行写的是实际状态', async () => {
    const text = await (await boot({ confirm: 'review' })).inject()
    const govLine = text.split('\n').find(line => line.startsWith('[治理]'))
    assert.match(govLine, /confirm=review，未配角色/)
    assert.match(govLine, /实际等同 auto/)
  })

  await check('真 apply：review + roles 时注入行写「已配角色」', async () => {
    const text = await (await boot({ confirm: 'review', roles: { auditor: 'auditor' } })).inject()
    const govLine = text.split('\n').find(line => line.startsWith('[治理]'))
    assert.match(govLine, /confirm=review，已配角色/)
    assert.doesNotMatch(govLine, /实际等同 auto/)
  })
}

console.log('\n# S1 禁令清单不编造')
await check('已确认 L0 的 forbid 模式进入清单；无意图 →「无生效禁令」', async () => {
  const bans = renderBansFromIntentSet({ ...EMPTY_SET, missing: false, records: [L0_BAN], active: [L0_BAN] })
  assert.deepEqual(bans.entries, ['L0-0001 禁止 **/generated/**'])
  const withBan = renderGovernanceStatus({ roleGuards: false, governance: false, bans })
  assert.match(withBan, /\[禁令\] L0-0001 禁止 \*\*\/generated\/\*\*/)
  assert.doesNotMatch(withBan, /不得写 generated 目录/, '不复制意图全文')
  const none = renderGovernanceStatus({ roleGuards: false, governance: false, bans: { ok: true, entries: [] } })
  assert.match(none, /\[禁令\] 无生效禁令/)
  const draft = { ...L0_BAN, status: 'proposed' }
  assert.deepEqual(renderBansFromIntentSet({ ...EMPTY_SET, active: [draft] }).entries, [], '未确认的不得进入清单')
  const live = await (await boot({}, [['L0-0001.json', JSON.stringify(L0_BAN)]])).inject()
  assert.match(live, /\[禁令\] L0-0001 禁止 \*\*\/generated\/\*\*/, '真实 apply 路径也拿到模式')
})

await check('意图文件损坏 → 降级为「禁令读取失败」，其余段落仍在', async () => {
  const text = await (await boot({}, [['L0-0001.json', '{ this is not json']])).inject()
  assert.match(text, /\[禁令\] 禁令读取失败/)
  assert.match(text, /\[治理\]/, '治理状态段仍在')
  assert.match(text, /\[coderef-dsh · 项目意图\]/, '意图摘要段仍在')
  // 治理开关只由 [治理] 那一行说。若 [能力] 里也出现，用户会以为出了两个问题。
  assert.doesNotMatch(text, /\[能力\][^\n]*两道防线/, '能力降级段不应重复治理开关')
  assert.doesNotMatch(text, /禁止 \*\*\/generated\/\*\*/, '损坏时不得从坏文件里编造禁令')
})

console.log('\n# S2 degradations')
await check('默认关闭时 degradations 有可读项，说清两道防线各是什么', async () => {
  const gap = governanceDegradation({ roleGuards: false, governance: false })
  assert.ok(typeof gap === 'string' && gap.length > 0)
  assert.match(gap, /治理的两道防线默认没开/)
  // 不再露 roleGuards=false / governance=false 这种变量名
  assert.match(gap, /不管谁能动哪些工具/)
  assert.match(gap, /不用你点头也能进下一步/)
  assert.doesNotMatch(gap, /roleGuards=|governance=/)
  assert.equal(governanceDegradation({ roleGuards: true, governance: true }), null, '都开时不记降级')
  const text = await (await boot()).inject()
  // 治理说明仍然必须进注入，只是改由 [治理] 那一行说（不再挤在 [能力] 里重复）
  assert.match(text, /\[治理\][^\n]*想打开的话说一声/, '治理说明必须真的进注入')
})

console.log('\n# priority 顺序')
await check('[拦截] > 治理状态 > 记忆：预算收紧时记忆先让位，治理先于 [拦截] 让位', async () => {
  assert.ok(GOVERNANCE_STATUS_PRIORITY > 1, '治理状态 priority 必须低于 [拦截] 的 1')
  assert.ok(GOVERNANCE_STATUS_PRIORITY < 4, '治理状态 priority 必须高于记忆的 4')
  const DENIAL = '[拦截] 本会话已有守卫拒绝：L0×1。'
  const GOV = renderGovernanceStatus({ roleGuards: false, governance: false, bans: { ok: true, entries: [] } })
  const MEMORY = '[记忆] 环境事实\n- 工具：git'
  const roomy = assembleSections({
    maxBytes: DENIAL.length + GOV.length + 1,
    sections: [
      { name: 'memory', text: MEMORY, priority: 4, regenerable: true },
      { name: 'governance', text: GOV, priority: GOVERNANCE_STATUS_PRIORITY },
      { name: 'denials', text: DENIAL, priority: 1, atomic: true },
    ],
  })
  assert.deepEqual(roomy.dropped, ['memory'], '记忆先被整段丢弃')
  assert.ok(roomy.text.includes('[治理]'), '治理状态留下')
  assert.ok(roomy.text.includes(DENIAL), '[拦截] 留下')
  const tight = assembleSections({
    maxBytes: DENIAL.length,
    sections: [
      { name: 'governance', text: GOV, priority: GOVERNANCE_STATUS_PRIORITY },
      { name: 'denials', text: DENIAL, priority: 1, atomic: true },
    ],
  })
  assert.ok(!tight.text.includes('[治理]'), '再收紧时治理状态先让位')
  assert.ok(tight.text.includes(DENIAL), '[拦截] 是 atomic，永不丢')
})

console.log(`\n${passed} checks passed\n`)
