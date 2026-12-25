/**
 * 状态词表契约测试（docs/agent-tool-contract.md §2）。
 *
 * 四种「不是结论」的状态必须各说各的话，不许互相串词：
 *   - blocked      内核前置闸门明确拒绝执行（不是工具故障、不是没有结果）
 *   - unreadable   结果已落盘但读不回（是读取失败，不是没有结果）
 *   - no-baseline  驱动数据量为 0（不可评，不是良好）
 *   - 未明确成功    既没有 status 也没有 ok=true（拒给结论，不是 0 条发现）
 * 并各自给出「下一步」。这是契约的「词」被钉死的地方。
 */
import assert from 'node:assert/strict'

import { blockedReasonText, shapeBlocked, gateFixHint } from '../src/tools/declarations/blocked.js'
import { spillUnreadableReason } from '../src/tools/declarations/spill.js'
import { createEmptyGate } from '../src/resident/gates.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# 状态词表：blocked / unreadable / no-baseline / 未明确成功')

// 照内核 preconditions.blocked_result() 的真实形状（G-E：记忆契约已安装但未 recover）
const blockedWithActions = {
  status: 'blocked',
  gate: 'G-E',
  reason: '记忆契约已安装，但本次会话尚未 recover；先调用 coderef_operation_memory(action=recover) 再继续',
  owner_actions: { consumer: ['coderef_operation_memory(action=recover)'] },
  envelope: {
    blocked_by: [{
      id: 'G-E',
      owner: 'consumer',
      human: '记忆契约已安装，但本次会话尚未 recover；先调用 coderef_operation_memory(action=recover) 再继续',
    }],
    owner_actions: { consumer: ['coderef_operation_memory(action=recover)'] },
    guardrails: ['blocked 是事实：先补齐前置动作再重试；不要把它当工具故障'],
  },
}

check('blocked：理由写明闸门 + 下一步 + 「不是工具故障、也不是没有结果」', () => {
  const text = blockedReasonText(blockedWithActions)
  assert.match(text, /^内核拒绝执行（status=blocked，闸门 G-E）/)
  assert.match(text, /先执行 coderef_operation_memory\(action=recover\)/)
  assert.match(text, /这不是工具故障，也不是「没有结果」/)

  const body = shapeBlocked(blockedWithActions)
  assert.match(body, /审计未执行/)
  assert.match(body, /不是落盘结果/)
})

check('blocked 信封只有 gate id、没有 consumer 动作 → 兜底给一句话修复动作', () => {
  const bare = {
    status: 'blocked',
    gate: 'G-E',
    envelope: { blocked_by: [{ id: 'G-E', human: '记忆契约已安装，但本次会话尚未 recover' }] },
  }
  const text = blockedReasonText(bare)
  assert.match(text, /下一步：先恢复本会话的记忆/)
  assert.match(text, /coderef_operation_memory\(action=recover\)/)

  const body = shapeBlocked(bare)
  assert.match(body, /下一步：/)

  assert.equal(gateFixHint('G-E'), '先恢复本会话的记忆：coderef_operation_memory(action=recover)')
  assert.equal(gateFixHint('g-e'), gateFixHint('G-E'), 'gate id 大小写不敏感')
  assert.equal(gateFixHint('G-X'), '', '未知闸门不编动作')
  assert.match(gateFixHint('G-X/G-E'), /恢复本会话的记忆/, '合并写法也能识别其中已知闸门')
})

check('unreadable：spill 读不回说的是「读取失败，不是没有结果」', () => {
  const reason = spillUnreadableReason({ path: '/tmp/x.json', chars: 12 })
  assert.match(reason, /已落盘但读不回/)
  assert.match(reason, /这是读取失败，不是「没有结果」/)
})

check('no-baseline：驱动量为 0 → 不可评（不是良好）', () => {
  const gate = createEmptyGate()
  const r = gate.inspect({ status: 'ok', count: 0, health_hint: '良好' })
  assert.equal(r.usable, false)
  assert.equal(r.degradedText, '数据不足，不可评')
  assert.match(r.reason, /count=0/)
})

check('未明确成功：既没有 status 也没有 ok → 拒给结论（不是 0 条发现）', () => {
  const gate = createEmptyGate()
  const r = gate.inspect({ findings: [] })
  assert.equal(r.usable, false)
  assert.match(r.reason, /未明确成功/)
})

check('四种状态的用词互不串（各说各的事实）', () => {
  const blocked = blockedReasonText(blockedWithActions)
  const unreadable = spillUnreadableReason({ path: '/tmp/x.json', chars: 0 })
  const zero = createEmptyGate().inspect({ status: 'ok', count: 0 })
  const notStated = createEmptyGate().inspect({})

  assert.ok(blocked.includes('内核拒绝执行'))
  assert.ok(!blocked.includes('读不回'), 'blocked 不能说成读不回')

  assert.ok(unreadable.includes('已落盘但读不回'))
  assert.ok(!unreadable.includes('内核拒绝执行'), 'unreadable 不能说成内核拒绝')

  assert.equal(zero.degradedText, '数据不足，不可评')
  assert.ok(notStated.reason.includes('未明确成功'))
  assert.ok(!notStated.reason.includes('不可评'), '未明确成功 ≠ 没数据可评')
})

console.log(`\n${passed} checks passed`)
