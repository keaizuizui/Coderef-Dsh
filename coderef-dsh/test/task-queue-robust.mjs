/**
 * 阶段十六 T1：AK 链「不顺利路径」的四组真断言。
 *
 * 边界：这里验证的是队列/确认门/角色守卫在拒绝与并发下的行为，
 * 不是「多 agent 组织成立」，不是动态角色生成，也不是子 agent 自领任务。
 * 跑通顺利路径 + 补了不顺利路径，仍不等于组织成立。
 *
 * 复用现有字段：work_item_id / tier / intent_id / status(proposed)；
 * 不发明 task_card_id / queue_id / 卡内 status 字段。
 * 场景 3 如实现里没有可改的卡状态字段，如实记「不成立」，不编造状态来测。
 *
 * 全部 node:assert/strict；产物只写 mkdtempSync 临时目录。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../src/index.js'
import { createIntentBinding } from '../src/intent/binding.js'
import { createTaskQueue } from '../src/skill/task-queue.js'
import { createConfirmationGate } from '../src/skill/confirmation.js'
import { createKernelTool } from '../src/tools/factory.js'
import { intentCardToolSpec } from '../src/tools/declarations/intent-card.js'

const log = { info() {}, warn() {}, error() {}, debug() {} }
const roots = []
const tempRoot = label => {
  const root = mkdtempSync(join(tmpdir(), label))
  roots.push(root)
  return root
}
const execFor = (session, name, args = {}) => ({
  name,
  arguments: args,
  agent: { session: { id: session } },
})
let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

try {
  // ───────────────────────────────────────────────────────────────────────
  console.log('\n# 1 并发领取：同一张卡两人同时领，只有一个成功')
  await check('在途占位使第二个并发领取立刻 conflict，bind 只被调用一次', async () => {
    tempRoot('coderef-robust-concurrent-')
    let release = null
    const gate = new Promise(resolve => { release = resolve })
    let bindCalls = 0
    // 可控 binding：把第一个领取停在 bind() 内部，制造真正的并发窗口。
    const gatedBinding = {
      async bind(session, input) {
        bindCalls += 1
        if (bindCalls === 1) await gate
        return {
          ok: true,
          idempotent: bindCalls !== 1,
          binding: { work_item_id: input.workItemId, intent_id: input.intentId, tier: input.tier, session },
        }
      },
    }
    const queue = createTaskQueue({
      cards: [{ work_item_id: 'WI-RACE', tier: 'L0', intent_id: 'INT-RACE' }],
      intentBinding: gatedBinding,
      log,
    })
    const first = queue.claimFor('agent-a', 'WI-RACE') // 同步占位后卡在 bind()
    const second = queue.claimFor('agent-b', 'WI-RACE') // 必须看到占位并拒绝
    release()
    const [a, b] = await Promise.all([first, second])

    assert.equal(a.ok, true, '先发起的领取应成功')
    assert.equal(b.ok, false, '并发的第二个领取不得也成功')
    assert.equal(b.conflict, true)
    assert.match(b.reason, /并发领取/)
    assert.equal(queue.claimedBy('WI-RACE'), 'agent-a', '领取索引里 holder 唯一，不出现两人都以为自己领了')
    assert.equal(bindCalls, 1, '被拒者不得绕过占位去调用 bind()')
  })

  await check('真实 binding + Promise.all：两人同时领同一张卡，恰好一个成功', async () => {
    const root = tempRoot('coderef-robust-real-race-')
    const binding = createIntentBinding({ dir: root, log })
    const queue = createTaskQueue({
      cards: [{ work_item_id: 'WI-SHARED', tier: 'L0', intent_id: 'INT-SHARED' }],
      intentBinding: binding,
      log,
    })
    const [r1, r2] = await Promise.all([
      queue.claimFor('agent-1', 'WI-SHARED'),
      queue.claimFor('agent-2', 'WI-SHARED'),
    ])
    const winners = [r1, r2].filter(result => result.ok === true)
    const losers = [r1, r2].filter(result => result.ok !== true)
    assert.equal(winners.length, 1, '多人同时领同一张卡只允许一个 winner')
    assert.equal(losers.length, 1)
    assert.equal(losers[0].conflict, true)
    assert.equal(queue.claimedBy('WI-SHARED'), winners[0] === r1 ? 'agent-1' : 'agent-2')
  })

  // ───────────────────────────────────────────────────────────────────────
  console.log('\n# 2 多卡排队：L0/L1/L2 按 tier 领取，顺序不乱')
  await check('输入乱序仍按 L0→L1→L2 列出并自动领取，每张卡 holder 唯一', async () => {
    const root = tempRoot('coderef-robust-order-')
    const binding = createIntentBinding({ dir: root, log })
    // 故意把 L2 放第一位：必须按 tier 而不是输入顺序。
    const queue = createTaskQueue({
      cards: [
        { work_item_id: 'WI-L2', tier: 'L2', intent_id: 'INT-L2' },
        { work_item_id: 'WI-L1', tier: 'L1', intent_id: 'INT-L1' },
        { work_item_id: 'WI-L0', tier: 'L0', intent_id: 'INT-L0' },
      ],
      intentBinding: binding,
      log,
    })
    assert.deepEqual(queue.list().map(card => card.work_item_id), ['WI-L0', 'WI-L1', 'WI-L2'])

    const c0 = await queue.claimFor('s0')
    const c1 = await queue.claimFor('s1')
    const c2 = await queue.claimFor('s2')
    assert.equal(c0.work_item_id, 'WI-L0', '高优先级未领时不能先领低优先级')
    assert.equal(c1.work_item_id, 'WI-L1')
    assert.equal(c2.work_item_id, 'WI-L2')
    assert.deepEqual(queue.list().map(card => [card.work_item_id, card.claimedBy]), [
      ['WI-L0', 's0'], ['WI-L1', 's1'], ['WI-L2', 's2'],
    ])
  })

  await check('指定卡路径（API 明确支持）仍守互斥：不能抢别人已领的卡', async () => {
    const root = tempRoot('coderef-robust-explicit-')
    const binding = createIntentBinding({ dir: root, log })
    const queue = createTaskQueue({
      cards: [{ work_item_id: 'WI-L0', tier: 'L0', intent_id: 'INT-L0' }],
      intentBinding: binding,
      log,
    })
    await queue.claimFor('owner', 'WI-L0')
    const steal = await queue.claimFor('intruder', 'WI-L0')
    assert.equal(steal.ok, false)
    assert.equal(steal.conflict, true)
    assert.match(steal.reason, /owner/)
    assert.equal(queue.claimedBy('WI-L0'), 'owner', '指定路径也不得静默改领')
  })

  // ───────────────────────────────────────────────────────────────────────
  console.log('\n# 3 竞态：领卡与「改卡状态」同时发生')
  await check('未成立（无状态可改）：队列卡没有 status 字段，外部传入的 status 也不被采纳', async () => {
    const root = tempRoot('coderef-robust-no-status-')
    const binding = createIntentBinding({ dir: root, log })
    const queue = createTaskQueue({
      // 传入一个带 status 的卡，验证队列是否把它当「卡状态」读进去。
      cards: [{ work_item_id: 'WI-STATUS', tier: 'L0', intent_id: 'INT-STATUS', status: 'proposed' }],
      intentBinding: binding,
      log,
    })
    const entry = queue.list()[0]
    assert.equal(Object.prototype.hasOwnProperty.call(entry, 'status'), false,
      'normalizeCard 只取 work_item_id/tier/intent_id，卡没有 status 字段')
    const claimed = await queue.claimFor('s', 'WI-STATUS')
    assert.equal(claimed.ok, true)
    assert.equal(Object.prototype.hasOwnProperty.call(claimed.card, 'status'), false,
      '领取既不读也不写卡状态，「领了又被改」没有可改对象')
    console.log('    说明：无卡状态字段，竞态不成立；不编造 status 来测。卡生效用 .proposals/ → 生效目录的移动表达（见场景 4a）。')
  })

  // ───────────────────────────────────────────────────────────────────────
  console.log('\n# 4 拒绝分支')
  await check('4a 人拒绝卡：确认门记 adjusted，卡停留 proposed 且不进生效目录', async () => {
    const root = tempRoot('coderef-robust-human-reject-')
    const proposalsDir = join(root, '.coderef', 'dsh', 'tasks', '.proposals')
    const proposalFile = join(proposalsDir, 'REJECT-CARD.json')
    const effectiveCard = join(root, '.coderef', 'dsh', 'tasks', 'REJECT-CARD.json')
    const tool = createKernelTool(intentCardToolSpec({ projectRoot: root }))
    const outcome = await tool.call({
      id: 'REJECT-CARD', intent_id: 'INT-R', source_text: '人给的原文，逐字保留',
      acceptance: 'node test/x.mjs 退出码为 0',
    })
    assert.equal(outcome.isError, false)
    assert.equal(JSON.parse(readFileSync(proposalFile, 'utf8')).status, 'proposed')

    const ctx = {
      logger: log,
      tools: { guard() {}, register() {} },
      on() {},
      effect() {},
      // 人侧回答是输入剧本：选「调整」=拒绝当前卡，不是代模型调用工具。
      userQuestions: {
        async askTimed() {
          return {
            answers: [{ id: 'coderef-confirm-card-effective', selected: ['调整'], custom: '人拒绝：验收判据不够具体' }],
            answeredBy: 'human-reject-1',
          }
        },
      },
    }
    const gate = createConfirmationGate({ ctx, log, roles: { 'main-reject': 'human' } })
    const record = await gate.request({
      sessionId: 'main-reject', stage: 'card-effective', title: '任务卡生效确认',
      summary: '草案卡的原文/意图引用/验收判据', deliverablePaths: [proposalFile],
      agent: { session: { id: 'main-reject' } }, timeoutMs: 1000,
    })
    assert.equal(record.state, 'adjusted')
    assert.equal(record.confirmed, false, '人拒绝后确认门不得记为已确认')
    assert.equal(JSON.parse(readFileSync(proposalFile, 'utf8')).status, 'proposed', '卡停留在 proposed')
    assert.equal(existsSync(effectiveCard), false, '人拒绝后卡不进入生效目录')
    assert.equal(typeof gate.requireConfirmed(execFor('main-reject', 'advance'), 'card-effective'), 'string',
      '未确认的门必须继续拒绝推进')
  })

  await check('4b 审计者拒批：报告记录拒绝理由，审计者不可批准且卡不推进', async () => {
    const root = tempRoot('coderef-robust-auditor-reject-')
    const proposalFile = join(root, '.coderef', 'dsh', 'tasks', '.proposals', 'AUDIT-REJECT-CARD.json')
    const effectiveCard = join(root, '.coderef', 'dsh', 'tasks', 'AUDIT-REJECT-CARD.json')
    const report = join(root, '.coderef', 'audit-reports', 'REJECT-AUDIT.md')
    const reason = '拒绝理由：验收判据未逐条核验'
    const tool = createKernelTool(intentCardToolSpec({ projectRoot: root }))
    await tool.call({
      id: 'AUDIT-REJECT-CARD', intent_id: 'INT-A', source_text: '人给的原文，逐字保留',
      acceptance: 'node test/y.mjs 退出码为 0',
    })
    assert.ok(existsSync(proposalFile))

    const guards = []
    await apply({
      effect() {}, logger: log,
      tools: { guard: fn => guards.push(fn), register() {} }, on() {},
    }, {
      projectRoot: root, intentDir: join(root, 'intent'),
      kernel: false, dream: false, metricsTool: false, metricsSnapshotTool: false,
      roleGuards: true, roles: { 'auditor-reject': 'auditor' },
    })
    const approveExec = execFor('auditor-reject', 'coderef_approve', { action: 'advance' })
    // 按行为定位审计者守卫，不依赖 guard 注册顺序。
    const auditorGuard = guards.find(fn => {
      const verdict = fn(approveExec)
      return typeof verdict === 'string' && verdict.includes('审计者不可批准')
    })
    assert.ok(auditorGuard, '应找到审计者只读守卫')

    const writeExec = execFor('auditor-reject', 'write', { file_path: report, content: `# 审计拒批\n${reason}\n` })
    assert.equal(auditorGuard(writeExec), undefined, '审计者应能写审计报告目录')
    mkdirSync(join(root, '.coderef', 'audit-reports'), { recursive: true })
    writeFileSync(report, `# 审计拒批\n${reason}\n`, 'utf8')
    assert.match(readFileSync(report, 'utf8'), /拒绝理由/, '审计报告记录拒绝理由')
    assert.match(auditorGuard(approveExec), /审计者不可批准/, '审计者不得批准/推进')
    assert.equal(existsSync(effectiveCard), false, '审计者拒批后卡不推进')
    assert.equal(JSON.parse(readFileSync(proposalFile, 'utf8')).status, 'proposed', '卡仍停留在 proposed')
  })

  await check('4c 卡被撤销：forget 后 claim 失效，assertClaimed 拒绝', async () => {
    const root = tempRoot('coderef-robust-revoke-')
    const binding = createIntentBinding({ dir: root, log })
    const queue = createTaskQueue({
      cards: [{ work_item_id: 'WI-REVOKE', tier: 'L0', intent_id: 'INT-REVOKE' }],
      intentBinding: binding,
      log,
    })
    const claim = await queue.claimFor('s1', 'WI-REVOKE')
    assert.equal(claim.ok, true)
    assert.equal(queue.assertClaimed(execFor('s1', 'WI-REVOKE'), 'WI-REVOKE'), undefined, '撤销前持有者放行')

    queue.forget('s1')
    assert.equal(queue.claimedBy('WI-REVOKE'), undefined, '撤销后 claim 索引里不再有 holder')
    const afterRevoke = queue.assertClaimed(execFor('s1', 'WI-REVOKE'), 'WI-REVOKE')
    assert.equal(typeof afterRevoke, 'string', '撤销后 assertClaimed 必须拒绝')
    assert.match(afterRevoke, /尚未被领取/)

    const reclaimed = await queue.claimFor('s2', 'WI-REVOKE')
    assert.equal(reclaimed.ok, true, '撤销后可被别人重新领取')
    assert.equal(queue.claimedBy('WI-REVOKE'), 's2')
  })
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
console.log('边界：补的是不顺利路径的健壮性，不表示多 agent 组织成立。')
