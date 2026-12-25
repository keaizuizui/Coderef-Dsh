/**
 * 治理确认的人闸。
 *
 * 这条测的是「谁能签字」——一张台账的全部意义就在这里。
 * 测的重点不是拦不拦得住，而是**拦得准不准**：
 * 拦错了（比如连改备注都拦），人就不爱用；拦漏了，台账就不作数。
 */
import assert from 'node:assert/strict'

import { createGovConfirmGuard } from '../src/guards/gov-confirm.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 造一个调用事件。 */
const call = (args, name = 'coderef_gov_transition') => ({ name, args })
const asHuman = () => 'human'
const asAgent = () => 'agent'
// 这一组测的是「有角色体系时拦得准不准」，所以默认开着
const withRoles = () => true

// ── 该拦的 ──

check('AI 不能自己把问题标成「已确认」', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  const reason = guard(call({ action: 'transition', to_state: 'Confirmed', issue_id: 'i1' }))
  assert.ok(reason.length > 0, '必须拒绝')
  assert.match(reason, /这一步必须由你（人）决定/)
  assert.match(reason, /已确认/)
})

check('AI 不能自己把问题标成「正在修」（也是认可）', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  assert.ok(guard(call({ action: 'transition', to_state: 'Fixing' })).length > 0)
})

check('AI 不能自己判定「误报」（豁免也是人的判断）', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  const reason = guard(call({ action: 'reject', reason: '假的' }))
  assert.ok(reason.length > 0)
  assert.match(reason, /豁免/)
})

check('有角色体系但这个人不是人 → 拒（机器不能自签）', () => {
  // 注意：这不是「读不出角色」。「读不出角色」意味着没有角色体系，
  // 那时闸整个不生效（见下面那一组）。这里是「体系在、但你是 AI」。
  const guard = createGovConfirmGuard({ mappedRoleFor: () => 'agent', hasRoleSystem: withRoles })
  assert.ok(guard(call({ action: 'transition', to_state: 'Confirmed' })).length > 0)
})

// ── 该放行的 ──

check('人自己可以确认', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asHuman, hasRoleSystem: withRoles })
  assert.equal(guard(call({ action: 'transition', to_state: 'Confirmed' })), undefined)
})

check('人自己可以豁免', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asHuman, hasRoleSystem: withRoles })
  assert.equal(guard(call({ action: 'reject', reason: '误报' })), undefined)
})

check('改优先级/负责人/备注不拦（那是登记，不是判断）', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  assert.equal(guard(call({ action: 'meta', priority: 'high', assignee: '张三' })), undefined)
})

check('退回 Detected 不拦（那不是「认可」，是撤销）', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  assert.equal(guard(call({ action: 'transition', to_state: 'Detected' })), undefined)
})

check('别的工具完全不归它管', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  assert.equal(guard(call({ to_state: 'Confirmed' }, 'coderef_gov_issues')), undefined)
  assert.equal(guard(call({ to_state: 'Confirmed' }, 'coderef_audit')), undefined)
})

check('没有 action 字段时按 transition 处理，不会被绕过', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  // 有人可能只想传 to_state 不传 action —— 不能因此放行
  assert.ok(guard(call({ to_state: 'Confirmed' })).length > 0)
})

check('放行必须返回 undefined，不能返回空串（否则被当成「拒绝但没理由」）', () => {
  // Host 的 checkGuards 只看 `denial !== undefined` 就判拒绝。
  // 返回 '' 会被当成拒绝，而错误消息是空串——用户看到「出错了」但没有任何解释。
  // 这个坑实际踩过：新闸一上线，所有写文件工具全部静默失败。
  const guard = createGovConfirmGuard({ mappedRoleFor: asHuman, hasRoleSystem: withRoles })
  assert.equal(guard(call({ action: 'meta' })), undefined)
  assert.equal(guard(call({ to_state: 'Confirmed' }, 'write')), undefined)
})

// ── 没配角色体系时 ──

check('没配角色体系时，这道闸不生效（否则连人也会被拒，工具没法用）', () => {
  // 默认配置（cordis.patch.yml 没有 roles）下「谁是人都判不出来」。
  // 若这时按 fail-closed 处理，人和 AI 一起被拒 —— 治理工具就等于废了。
  // 代价是默认下 AI 仍能自签，这一点必须诚实写在提示里，不能让人误以为闸生效了。
  const guard = createGovConfirmGuard({ mappedRoleFor: () => null, hasRoleSystem: () => false })
  assert.equal(guard(call({ action: 'transition', to_state: 'Confirmed' })), undefined)
  assert.equal(guard(call({ action: 'reject', reason: 'x' })), undefined)
})

check('hasRoleSystem 没传时按「没配」处理，不误拦', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent })
  assert.equal(guard(call({ action: 'transition', to_state: 'Confirmed' })), undefined)
})

// ── 专项改造签字（coderef_retrofit_sign）：同一类「只有人能做的判断」 ──

check('AI 不能用 mode=sign 给专项改造签字（不能代签）', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  const reason = guard(call({ mode: 'sign', confirmedBy: '张三' }, 'coderef_retrofit_sign'))
  assert.ok(reason.length > 0, '必须拒绝')
  assert.match(reason, /这一步必须由你（人）决定/)
  assert.match(reason, /签字/)
})

check('人自己可以给专项改造签字', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asHuman, hasRoleSystem: withRoles })
  assert.equal(guard(call({ mode: 'sign', confirmedBy: '李四' }, 'coderef_retrofit_sign')), undefined)
})

check('preview 或没传 mode 时放行（只看要签什么，不是签字）', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  assert.equal(guard(call({ mode: 'preview' }, 'coderef_retrofit_sign')), undefined)
  assert.equal(guard(call({}, 'coderef_retrofit_sign')), undefined)
})

check('strict 且没配角色体系时：专项改造签字也拒绝，并写明修法', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: () => null, hasRoleSystem: () => false, forbidSelfSign: true })
  const reason = guard(call({ mode: 'sign' }, 'coderef_retrofit_sign'))
  assert.ok(reason.length > 0)
  assert.match(reason, /签字/)
  assert.match(reason, /roles/)
})

check('review 且没配角色体系时：按既有策略放行（不额外误拦）', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: () => null, hasRoleSystem: () => false })
  assert.equal(guard(call({ mode: 'sign' }, 'coderef_retrofit_sign')), undefined)
})

// ── 拒绝话术 ──

check('拒绝要说清「为什么 + 你该怎么办」，不是冷冰冰一句被拒', () => {
  const guard = createGovConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  const reason = guard(call({ action: 'transition', to_state: 'Confirmed' }))
  assert.match(reason, /台账/, '要解释这张台账为什么会在意')
  assert.match(reason, /自己点确认|整理出来给你看/, '要给一条出路')
})

console.log(`\n  ${passed} checks passed`)
