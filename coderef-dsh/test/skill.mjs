/**
 * Skill orchestration mechanism tests.
 *
 * The ratio that matters here: most cases assert refusal of the false
 * confirmation. A gate that lets a skipped, timed-out, or unasked stage pass is
 * worse than no gate at all — it is a gate that teaches the model to skip.
 *
 * The degraded path (no `ctx.userQuestions`) is tested as loudly as the working
 * one: a gate that silently stops enforcing must be visible, or the next
 * release inherits a fiction.
 */
import assert from 'node:assert/strict'

import { createConfirmationGate, CONFIRMATION_STATES } from '../src/skill/confirmation.js'
import { createStageMachine } from '../src/skill/stages.js'
import { createDreamProtocol, MAX_SEEDS_PER_TURN } from '../src/skill/dream-protocol.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/**
 * A stand-in for `ctx.userQuestions` that answers with a scripted batch.
 * @param {any} answer what `askTimed` resolves to
 * @returns {{ ctx: any, asked: any[] }}
 */
function fakeCtx(answer) {
  const asked = []
  return {
    asked,
    ctx: {
      userQuestions: {
        askTimed: async (request, callId, timeoutMs) => {
          asked.push({ request, callId, timeoutMs })
          return typeof answer === 'function' ? answer(request) : answer
        },
      },
    },
  }
}

/** The batch shape the host returns for one answered question. */
const answer = (selected, extra = {}) => ({
  answers: [{ id: 'coderef-confirm-define-target', selected, ...extra }],
})

const STAGE = 'define-target'
const SESSION = 'session-1'

console.log('\n# 软确认门：确认')
{
  const { ctx, asked } = fakeCtx(answer(['确认继续']))
  const gate = createConfirmationGate({ ctx })
  const result = await gate.request({
    sessionId: SESSION,
    stage: STAGE,
    title: '定标',
    summary: '目标架构 v2 已落盘',
    deliverablePaths: ['.coderef/target_arch.json'],
  })
  await check('askTimed 返回答复 → confirmed:true，状态为 confirmed', async () => {
    assert.equal(result.confirmed, true)
    assert.equal(result.state, CONFIRMATION_STATES.CONFIRMED)
    assert.equal(result.state, 'confirmed')
  })
  await check('门真的问了：调用了 askTimed，并带上问题与选项', () => {
    assert.equal(asked.length, 1)
    const question = asked[0].request.questions[0]
    assert.match(question.question, /定标/)
    assert.match(question.question, /目标架构 v2 已落盘/)
    assert.match(question.question, /\.coderef\/target_arch\.json/)
    assert.deepEqual(question.options.map(o => o.label), ['确认继续', '调整', '跳过'])
  })
  await check('isConfirmed 查自建状态', () => {
    assert.equal(gate.isConfirmed(SESSION, STAGE), true)
    assert.equal(gate.isConfirmed('other-session', STAGE), false)
  })
  await check('确认后 requireConfirmed 返回 undefined', () => {
    assert.equal(gate.requireConfirmed({ agent: { session: { id: SESSION } } }, STAGE), undefined)
  })
}

console.log('\n# 软确认门：跳过不是确认')
{
  const { ctx } = fakeCtx(answer([]))
  const gate = createConfirmationGate({ ctx })
  const result = await gate.request({ sessionId: SESSION, stage: STAGE, summary: '简报' })
  await check('空选中且无自定义 → state:skipped', async () => {
    assert.equal(result.state, 'skipped')
    assert.equal(result.state, CONFIRMATION_STATES.SKIPPED)
    assert.equal(result.confirmed, false)
  })
  await check('跳过之后 requireConfirmed 仍然拒绝', () => {
    const reason = gate.requireConfirmed({ agent: { session: { id: SESSION } } }, STAGE)
    assert.ok(typeof reason === 'string' && reason.trim().length > 0, '拒绝理由必须非空')
    assert.match(reason, /跳过/)
  })
  await check('跳过后 isConfirmed 仍为 false', () => {
    assert.equal(gate.isConfirmed(SESSION, STAGE), false)
  })
}

console.log('\n# 软确认门：超时 pending 不是确认')
{
  const { ctx } = fakeCtx({ pending: true, callId: 'call-1' })
  const gate = createConfirmationGate({ ctx })
  const result = await gate.request({ sessionId: SESSION, stage: STAGE, summary: '简报' })
  await check('pending → state:pending', async () => {
    assert.equal(result.state, 'pending')
    assert.equal(result.state, CONFIRMATION_STATES.PENDING)
    assert.equal(result.confirmed, false)
  })
  await check('pending 之后 requireConfirmed 拒绝', () => {
    const reason = gate.requireConfirmed({ agent: { session: { id: SESSION } } }, STAGE)
    assert.ok(typeof reason === 'string' && reason.trim().length > 0)
    assert.match(reason, /超时|未答/)
  })
  await check('pending 与 skipped 是两个不同的状态', () => {
    assert.notEqual(CONFIRMATION_STATES.PENDING, CONFIRMATION_STATES.SKIPPED)
  })
}

console.log('\n# 软确认门：降级必须诚实')
{
  const gate = createConfirmationGate({ ctx: {} })
  const result = await gate.request({ sessionId: SESSION, stage: STAGE, summary: '简报' })
  await check('没有 ctx.userQuestions → state:unavailable，不抛错', async () => {
    assert.equal(result.state, 'unavailable')
    assert.equal(result.state, CONFIRMATION_STATES.UNAVAILABLE)
    assert.equal(result.confirmed, false)
  })
  await check('这道门没生效，必须看得出来：理由写明降级', () => {
    assert.match(result.reason, /userQuestions|无法提问|降级/)
    assert.match(result.reason, /inject/)
  })
  await check('降级不冒充确认：isConfirmed 为 false', () => {
    assert.equal(gate.isConfirmed(SESSION, STAGE), false)
  })
  await check('降级状态下 requireConfirmed 拒绝并说明门不可用', () => {
    const reason = gate.requireConfirmed({ agent: { session: { id: SESSION } } }, STAGE)
    assert.ok(typeof reason === 'string' && reason.trim().length > 0)
    assert.match(reason, /不可用/)
  })
  await check('提问本身抛错也降级为 unavailable，不把异常抛给调用方', async () => {
    const failing = createConfirmationGate({
      ctx: {
        userQuestions: {
          askTimed: async () => {
            throw new Error('boom')
          },
        },
      },
    })
    const failed = await failing.request({ sessionId: SESSION, stage: STAGE })
    assert.equal(failed.state, 'unavailable')
    assert.match(failed.reason, /提问失败/)
  })
}

console.log('\n# 软确认门：拒绝理由')
{
  const { ctx } = fakeCtx(answer(['确认继续']))
  const gate = createConfirmationGate({ ctx })
  await check('未确认时 requireConfirmed 返回非空理由字符串', async () => {
    const reason = gate.requireConfirmed({ agent: { session: { id: SESSION } } }, STAGE)
    assert.ok(typeof reason === 'string', '必须是字符串')
    assert.ok(reason.trim().length > 0, '必须非空')
  })
  await check('理由写明依据与出路', () => {
    const reason = gate.requireConfirmed({ agent: { session: { id: SESSION } } }, STAGE)
    assert.match(reason, /未获确认/)
    assert.match(reason, /出路/)
  })
  await check('取不到 session id 时退回 global', () => {
    const reason = gate.requireConfirmed({ name: 'write' }, STAGE)
    assert.ok(typeof reason === 'string' && reason.trim().length > 0)
    assert.equal(gate.isConfirmed('global', STAGE), false)
  })
  await check('未指定阶段时拒绝，并说明缺阶段', () => {
    const reason = gate.requireConfirmed({ agent: { session: { id: SESSION } } })
    assert.ok(typeof reason === 'string' && reason.trim().length > 0)
    assert.match(reason, /阶段/)
  })
  await check('调整后仍不算确认：state 为 adjusted', async () => {
    const adjust = createConfirmationGate({ ctx: fakeCtx(answer(['调整'], { custom: '范围要收窄' })).ctx })
    const result = await adjust.request({ sessionId: SESSION, stage: STAGE })
    assert.equal(result.state, 'adjusted')
    assert.equal(result.confirmed, false)
    assert.ok(adjust.requireConfirmed({ agent: { session: { id: SESSION } } }, STAGE))
  })
  await check('timeout=-1 走阻塞提问，不走 timed', async () => {
    const calls = []
    const blocking = createConfirmationGate({
      ctx: {
        userQuestions: {
          ask: async payload => {
            calls.push('ask')
            return answer(['确认继续'])
          },
          askTimed: async () => {
            calls.push('askTimed')
            return answer(['确认继续'])
          },
        },
      },
    })
    const result = await blocking.request({ sessionId: SESSION, stage: STAGE, timeoutMs: -1 })
    assert.deepEqual(calls, ['ask'])
    assert.equal(result.state, 'confirmed')
  })
  await check('只有 timed 通道时，-1 如实降级为 unavailable', async () => {
    const timedOnly = createConfirmationGate({ ctx: fakeCtx(answer(['确认继续'])).ctx })
    const result = await timedOnly.request({ sessionId: SESSION, stage: STAGE, timeoutMs: -1 })
    assert.equal(result.state, 'unavailable')
    assert.match(result.reason, /无限等待/)
  })
}

console.log('\n# 阶段状态机')
{
  const STAGES = [
    { id: 'map-pipeline', title: '捋管线', requiresConfirmation: false },
    { id: 'define-target', title: '定标', requiresConfirmation: true },
    { id: 'refactor-along', title: '照管线治理', requiresConfirmation: true },
    { id: 'verify-advance', title: '验通推进', requiresConfirmation: false },
    { id: 'health-cycle', title: '周期体检', requiresConfirmation: false },
  ]
  const gate = createConfirmationGate({ ctx: fakeCtx(answer(['确认继续'])).ctx })
  const machine = createStageMachine({ stages: STAGES, confirmation: gate })

  await check('初始位置是第一阶段', () => {
    assert.equal(machine.current('m1'), 'map-pipeline')
  })
  await check('不能跳级：① 直接进 ③ 被拒', () => {
    assert.equal(machine.canEnter('m1', 'refactor-along'), false)
    const result = machine.enter('m1', 'refactor-along')
    assert.equal(result.entered, false)
    assert.match(result.reason, /跳级/)
  })
  await check('需要确认的阶段未确认 → canEnter 为 false', () => {
    // ① 不需要确认，所以可以进 ②
    assert.equal(machine.canEnter('m1', 'define-target'), true)
    assert.equal(machine.enter('m1', 'define-target').entered, true)
    // ② 需要确认而未确认，所以不能进 ③
    assert.equal(machine.canEnter('m1', 'refactor-along'), false)
    assert.equal(machine.enter('m1', 'refactor-along').entered, false)
  })
  await check('确认后 → 可以进入', () => {
    gate.confirm('m1', 'define-target')
    assert.equal(gate.isConfirmed('m1', 'define-target'), true)
    assert.equal(machine.canEnter('m1', 'refactor-along'), true)
    assert.equal(machine.enter('m1', 'refactor-along').entered, true)
    assert.equal(machine.current('m1'), 'refactor-along')
  })
  await check('summary 含阶段标题与「待确认」标记', () => {
    // m3 停在需要确认的 ② 上
    const m3 = createStageMachine({ stages: STAGES, confirmation: gate })
    m3.enter('m3', 'define-target')
    const line = m3.summary('m3')
    assert.match(line, /治理进度/)
    assert.match(line, /定标/, '必须含阶段标题')
    assert.match(line, /待确认/, '必须含待确认标记')
    assert.match(line, /⑤/, '必须给出阶段总数')
  })
  await check('summary 在不需要确认的阶段不乱标待确认', () => {
    const m3b = createStageMachine({ stages: STAGES, confirmation: gate })
    assert.match(m3b.summary('m3b'), /捋管线/)
    assert.doesNotMatch(m3b.summary('m3b'), /待确认/)
  })
  await check('已确认的阶段标出已确认', () => {
    const m4 = createStageMachine({ stages: STAGES, confirmation: gate })
    m4.enter('m4', 'define-target')
    gate.confirm('m4', 'define-target')
    assert.match(m4.summary('m4'), /定标（已确认）/)
  })
  await check('未知阶段进不去', () => {
    assert.equal(machine.canEnter('m1', 'no-such-stage'), false)
    assert.equal(machine.enter('m1', 'no-such-stage').entered, false)
  })
  await check('不同会话互不影响', () => {
    const m5 = createStageMachine({ stages: STAGES, confirmation: gate })
    m5.enter('m5', 'define-target')
    m5.enter('m6', 'define-target')
    assert.equal(m5.current('m5'), 'define-target')
    assert.equal(m5.current('m6'), 'define-target')
    // 一个会话确认了，另一个会话不受影响
    gate.confirm('m5', 'define-target')
    assert.equal(m5.canEnter('m5', 'refactor-along'), true)
    assert.equal(m5.canEnter('m6', 'refactor-along'), false)
  })
  await check('会话之间状态隔离：m6 的 ② 未确认，m5 的已确认', () => {
    const m5 = createStageMachine({ stages: STAGES, confirmation: gate })
    m5.enter('m5', 'define-target')
    m5.enter('m6', 'define-target')
    gate.confirm('m5', 'define-target')
    assert.equal(m5.canEnter('m6', 'refactor-along'), false, '未确认的会话仍被拦住')
    assert.equal(m5.canEnter('m5', 'refactor-along'), true, '已确认的会话可以进')
  })
}

console.log('\n# 梦协议')
{
  const seeds = []
  const protocol = createDreamProtocol({
    readDream: async () => '# 梦\n- [假设] 改完先跑 change_guard\n',
    seed: note => { seeds.push(note) },
  })
  await check('有梦时 openingNote 非空', async () => {
    const note = await protocol.openingNote('d1')
    assert.ok(typeof note === 'string' && note.trim().length > 0)
  })
  await check('openingNote 只提醒去看梦，不复制梦的内容', async () => {
    const note = await protocol.openingNote('d1')
    assert.match(note, /看梦/)
    assert.doesNotMatch(note, /change_guard/, '梦的内容不得被复制进提示词')
  })
  await check('无梦时 openingNote 为空', async () => {
    const empty = createDreamProtocol({ readDream: async () => '', seed: () => {} })
    assert.equal(await empty.openingNote('d2'), '')
  })
  await check('读梦失败时 openingNote 为空且不抛错', async () => {
    const broken = createDreamProtocol({
      readDream: async () => { throw new Error('read failed') },
      seed: () => {},
    })
    assert.equal(await broken.openingNote('d3'), '')
  })
  await check('四类关键节点各自触发一次 seed', async () => {
    seeds.length = 0
    const cases = [
      { type: 'user-correction', text: '用户说这条不是真身' },
      { type: 'guard-blocked', text: '守卫拦下了删除测试文件' },
      { type: 'findings-refuted', text: 'verify_findings 推翻了论断' },
      { type: 'decision', text: '决定收敛到 queue 那条真身' },
    ]
    for (const [index, event] of cases.entries()) {
      const result = await protocol.onEvent({ ...event, sessionId: 'd1', turn: `t${index}` })
      assert.equal(result.seeded, true, `${event.type} 应当投一条梦料`)
    }
    assert.equal(seeds.length, 4)
    assert.deepEqual(seeds.map(note => note.trigger), [
      'user-correction',
      'guard-blocked',
      'findings-refuted',
      'decision',
    ])
  })
  await check('同一回合超过 3 条时不再 seed', async () => {
    seeds.length = 0
    for (let i = 0; i < 5; i += 1) {
      await protocol.onEvent({ type: 'decision', text: `第 ${i} 次决策`, sessionId: 'd4', turn: 'same' })
    }
    assert.equal(seeds.length, MAX_SEEDS_PER_TURN)
    const last = await protocol.onEvent({ type: 'decision', text: '再一次', sessionId: 'd4', turn: 'same' })
    assert.equal(last.seeded, false)
    assert.match(last.reason, /上限/)
  })
  await check('每条梦料不超过 200 字', async () => {
    seeds.length = 0
    await protocol.onEvent({
      type: 'decision',
      text: '长'.repeat(500),
      sessionId: 'd5',
      turn: 'long',
    })
    assert.equal(seeds.length, 1)
    assert.ok([...seeds[0].text].length <= 200, '不得超过 200 字')
  })
  await check('非关键节点不投梦料', async () => {
    seeds.length = 0
    const result = await protocol.onEvent({ type: 'tool-call', text: '读了一个文件', sessionId: 'd6' })
    assert.equal(result.seeded, false)
    assert.equal(seeds.length, 0)
  })
  await check('seed 抛错时如实转述，不抛给调用方', async () => {
    const broken = createDreamProtocol({
      readDream: async () => 'dream',
      seed: () => { throw new Error('seed failed') },
    })
    const result = await broken.onEvent({ type: 'decision', text: 'x' })
    assert.equal(result.seeded, false)
    assert.match(result.reason, /投梦料失败/)
  })
}

console.log(`\n${passed} checks passed\n`)
