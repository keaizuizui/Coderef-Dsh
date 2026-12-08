/**
 * 阶段十四 R3：多卡队列的三条真断言。
 *
 * 全部用 node:assert/strict。绑定语义（幂等 / 冲突不覆盖）来自真实
 * createIntentBinding，队列只复用它，不重写。队列本身不传 dir —— 证明
 * 内存 Map 模式无需真实队列磁盘即可运行。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createIntentBinding } from '../src/intent/binding.js'
import { createTaskQueue } from '../src/skill/task-queue.js'

const root = mkdtempSync(join(tmpdir(), 'coderef-task-queue-'))
const binding = createIntentBinding({ dir: root, log: { warn() {} } })
// 故意把 L1 放在输入第一位：必须按 tier 而不是输入顺序排队。
const cards = [
  { work_item_id: 'WI-L1', tier: 'L1', intent_id: 'INT-L1' },
  { work_item_id: 'WI-L0-b', tier: 'L0', intent_id: 'INT-L0-B' },
  { work_item_id: 'WI-L0-a', tier: 'L0', intent_id: 'INT-L0-A' },
]
const queue = createTaskQueue({ cards, intentBinding: binding, log: { warn() {} } })
const execFor = (session, workItemId) => ({
  name: 'execute',
  arguments: { work_item_id: workItemId },
  agent: { session: { id: session } },
})

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

try {
  console.log('\n# 1 优先级顺序：L0 卡先于 L1 被列出 / 领取')
  await check('list 按 tier 排序，claimFor 自动领走最高优先级的 L0 卡', async () => {
    const listed = queue.list()
    assert.deepEqual(listed.map(c => c.work_item_id), ['WI-L0-a', 'WI-L0-b', 'WI-L1'])
    assert.deepEqual(listed.map(c => c.tier), ['L0', 'L0', 'L1'])

    const claimed = await queue.claimFor('s1')
    assert.equal(claimed.ok, true)
    assert.equal(claimed.work_item_id, 'WI-L0-a', '自动领取应拿到第一张 L0 卡，而非输入第一张 L1 卡')
    assert.equal(claimed.card.tier, 'L0')
    assert.equal(claimed.binding.work_item_id, 'WI-L0-a')
    assert.equal(queue.claimedBy('WI-L0-a'), 's1')
  })

  console.log('\n# 2 领取互斥：同一 work_item_id 被两个 session 领 → 第二个拒绝')
  await check('互斥拒绝不静默覆盖；会话层冲突透传 bind() 的判定', async () => {
    const result = await queue.claimFor('s2', 'WI-L0-a')
    assert.equal(result.ok, false)
    assert.equal(result.conflict, true)
    assert.match(result.reason, /WI-L0-a/)
    assert.match(result.reason, /s1/)
    assert.match(result.reason, /未覆盖/)
    assert.equal(queue.claimedBy('WI-L0-a'), 's1', '被拒后领取者不得改变')
    assert.equal(await binding.current('s2'), null, '第二个 session 没有产生任何落盘绑定')

    // 会话层冲突来自 bind()：s1 已绑 INT-L0-A，改领另一张卡由 bind 拒绝。
    const byBoundSession = await queue.claimFor('s1', 'WI-L0-b')
    assert.equal(byBoundSession.ok, false)
    assert.equal(byBoundSession.conflict, true)
    assert.match(byBoundSession.reason, /INT-L0-A/)
    assert.equal(queue.claimedBy('WI-L0-b'), undefined)
  })

  console.log('\n# 3 未领取不能执行：assertClaimed 返回拒绝理由')
  await check('未领取返回理由；本人已领取放行；他人领取拒绝', () => {
    const unclaimed = queue.assertClaimed(execFor('s3', 'WI-L1'), 'WI-L1')
    assert.equal(typeof unclaimed, 'string')
    assert.match(unclaimed, /WI-L1/)
    assert.match(unclaimed, /尚未被领取，不能执行/)

    const mine = queue.assertClaimed(execFor('s1', 'WI-L0-a'), 'WI-L0-a')
    assert.equal(mine, undefined, '已由本 session 领取的卡应放行')

    const other = queue.assertClaimed(execFor('s2', 'WI-L0-a'), 'WI-L0-a')
    assert.equal(typeof other, 'string')
    assert.match(other, /已由 session s1 领取/)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
