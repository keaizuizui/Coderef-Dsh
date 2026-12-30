/**
 * 批准凭据（门槛 4）三条真断言。
 *
 * `confirm()` 不再能自批：调用者只能由 exec.agent.session.id 经 options.roles
 * 映射得到，人侧凭据只能来自 ctx.userQuestions.askTimed 记录的 answeredBy。
 * 审计者的批准拒绝复用既有角色守卫，本文件不重复实现该判定。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfirmationGate } from '../src/skill/confirmation.js'
import { apply } from '../src/index.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const SESSION = 's-approve-1'
const AUDIT_SESSION = 's-audit-1'
const STAGE = 'define-target'
const HUMAN = 'human-operator'
const roles = { [SESSION]: 'main_ai', [AUDIT_SESSION]: 'auditor' }
const log = { info() {}, warn() {}, debug() {}, error() {} }

/** 自述角色故意不放进 agent.role：角色只能由 roles 映射得到。 */
const execFor = (sessionId, selfRole) => ({
  name: 'coderef_stage',
  arguments: { action: 'confirm' },
  agent: { session: { id: sessionId }, ...(selfRole ? { role: selfRole } : {}) },
  turn: 1,
})

const ctx = {
  logger: log,
  effect() {},
  userQuestions: {
    async askTimed(payload) {
      const question = payload?.questions?.[0]
      return {
        answers: [{ id: question?.id, selected: ['确认继续'] }],
        answeredBy: HUMAN,
      }
    },
  },
}
const gate = createConfirmationGate({ ctx, log, roles })

console.log('\n# 批准凭据（门槛 4）')

await check('1. 主 AI 自批被拒：无 answeredBy，理由点名无调用者/人侧凭据', async () => {
  const self = gate.confirm(SESSION, STAGE, {
    exec: execFor(SESSION),
    role: 'human',
    reason: '我自己确认',
  })
  assert.equal(self.confirmed, false, '自批不得写入已确认')
  assert.match(self.reason, /无调用者\/人侧凭据/)
  assert.equal(gate.isConfirmed(SESSION, STAGE), false)
  assert.match(gate.requireConfirmed(execFor(SESSION), STAGE), /无调用者\/人侧凭据/)

  const noCaller = gate.confirm(SESSION, 'no-caller-stage', { reason: '自报确认' })
  assert.equal(noCaller.confirmed, false, '无调用者不得写入已确认')
  assert.match(noCaller.reason, /无调用者\/人侧凭据/)

  const forged = gate.confirm(SESSION, 'forged-source-stage', {
    exec: execFor(SESSION),
    answeredBy: HUMAN,
    reason: '自报人侧来源',
  })
  assert.equal(forged.confirmed, false, 'meta 自报 answeredBy 不算人侧凭据')
  assert.match(forged.reason, /无调用者\/人侧凭据/)
})

// 走真实 apply() 拿到注册好的角色守卫；审计者角色只由 options.roles 映射得来。
const root = mkdtempSync(join(tmpdir(), 'coderef-approval-'))
mkdirSync(join(root, 'intent'), { recursive: true })
const guards = []
const cleanups = []
await apply({
  logger: log,
  effect(fn) {
    const cleanup = fn()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  },
  tools: { guard(fn) { guards.push(fn) }, register() {} },
  on() {},
}, {
  projectRoot: root,
  intentDir: join(root, 'intent'),
  kernel: false,
  roleGuards: true,
  // 这条用例要验「谁能批准」，需要人闸在场；默认 confirm=auto 不挂人闸，
  // 所以这里显式要 review，才是它原本要测的那套完整守卫栈。
  confirm: 'review',
  roles,
})
for (const cleanup of cleanups) cleanup()

await check('2. 审计者批准被拒：复用已有角色守卫，理由点名批准权', async () => {
  assert.equal(guards.length, 11, '路径/角色守卫（含 reviewer-guard）+ 治理人闸 + 画布标注人闸 + 链尾参数判据')
  const verdict = guards[5](execFor(AUDIT_SESSION))
  assert.equal(typeof verdict, 'string')
  assert.match(String(verdict), /批准权/)
  assert.match(String(verdict), /auditor/)
})

await check('3. 人侧回答后写入成功且带来源：confirmed:true + answeredBy', async () => {
  const asked = await gate.request({
    sessionId: SESSION,
    stage: STAGE,
    title: '定标',
    summary: '目标架构 v2 已落盘',
    agent: execFor(SESSION).agent,
    timeoutMs: 1000,
  })
  assert.equal(asked.confirmed, true)
  assert.equal(asked.answeredBy, HUMAN, 'askTimed 的人侧来源必须进记录')

  const recorded = gate.confirm(SESSION, STAGE, {
    exec: execFor(SESSION, 'human'),
    reason: '确认人：人（human-operator）；理由：交付物无误',
  })
  assert.equal(recorded.confirmed, true)
  assert.equal(recorded.state, 'confirmed')
  assert.equal(recorded.answeredBy, HUMAN, '确认记录必须带人侧来源')
  assert.equal(gate.isConfirmed(SESSION, STAGE), true)
  assert.equal(gate.requireConfirmed(execFor(SESSION), STAGE), undefined)
})

// The stage tool used to call confirm() with two arguments and report success
// unconditionally; with roles enabled that produced a false "已记录确认".
await check('4. stage 工具不谎报成功：确认被拒时回报未写入', async () => {
  const { createStageToolDefinition } = await import('../src/tools/stage.js')
  let seenStage = null
  let seenExec = false
  const gate = {
    confirm: (sessionId, stage, meta) => {
      seenStage = stage
      seenExec = Boolean(meta?.exec)
      return { confirmed: false, reason: '批准凭据拒绝：无调用者/人侧凭据' }
    },
  }
  const stages = { position: () => ({ stageId: 'map-pipeline', index: 0 }), summary: () => '' }
  const tool = createStageToolDefinition({ stageMachine: stages, confirmation: gate })
  const out = await tool.execute({ action: 'confirm', confirmed: true }, { agent: { session: { id: SESSION } } })
  const text = out.content?.[0]?.text ?? JSON.stringify(out)
  assert.equal(seenStage, 'map-pipeline', 'stage 必须是真实阶段 id，不是错位的对象')
  assert.equal(seenExec, true, '必须把 exec 传给凭据校验')
  assert.match(text, /确认未写入/)
  assert.doesNotMatch(text, /^已记录确认/)
})


console.log(`\n${passed} passed`)
