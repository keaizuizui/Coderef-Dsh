/**
 * 阶段十七 U2：coderef_task_list 的三条真断言。
 *
 * 全部 node:assert/strict。队列复用真实 createTaskQueue + createIntentBinding，
 * 领取互斥 / assertClaimed 全走 task-queue 已有实现，本文件不重写判定。
 * 本批只新建工具声明与测试；registry / index 的接线由主进程统一做。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createIntentBinding } from '../src/intent/binding.js'
import { createTaskQueue } from '../src/skill/task-queue.js'
import { createKernelTool } from '../src/tools/factory.js'
import { TASK_LIST_TOOL, taskListToolSpec } from '../src/tools/declarations/task-list.js'

const root = mkdtempSync(join(tmpdir(), 'coderef-task-list-'))
const binding = createIntentBinding({ dir: root, log: { warn() {} } })
// 故意把 L1 放在输入第一位：必须按 tier 排序，而不是输入顺序。
const cards = [
  { work_item_id: 'WI-L1', tier: 'L1', intent_id: 'INT-L1' },
  { work_item_id: 'WI-L0-b', tier: 'L0', intent_id: 'INT-L0-B' },
  { work_item_id: 'WI-L0-a', tier: 'L0', intent_id: 'INT-L0-A' },
]
const queue = createTaskQueue({ cards, intentBinding: binding, log: { warn() {} } })

// 本工具的数据源是队列；真内核不应被调用（本地适配见 task-list.js）。
const kernelBackend = {
  call: async (name) => { throw new Error(`不应触达内核：${name}`) },
}
const spec = taskListToolSpec({ backend: kernelBackend, projectRoot: root, taskQueue: queue })
const { definition, call } = createKernelTool(spec)
const execFor = (session, workItemId) => ({
  name: 'finish',
  arguments: { work_item_id: workItemId },
  agent: { session: { id: session } },
})
const cardLines = text => text.split('\n').filter(line => /^\d+\. work_item_id=/.test(line))

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

try {
  console.log('\n# 1 模型从 3 张卡里按优先级自己选：L0 → L0 → L1，且标出可领取状态')
  await check('四道闸齐全；输出按 tier 排序、逐张标注可领取；看队列不等于已领取', async () => {
    assert.equal(definition.name, TASK_LIST_TOOL)
    assert.ok(spec.ctx && typeof spec.ctx.backend?.call === 'function', 'ctx 必须显式接住 backend（scan-list 的坑）')
    assert.equal(typeof spec.ctx.projectRoot, 'function')
    assert.equal(spec.ctx.taskQueue, queue, 'ctx 必须显式接住 taskQueue')
    assert.equal(typeof spec.buildArgs, 'function')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')

    const outcome = await call({}, execFor('s1', ''))
    assert.equal(outcome.isError, false)
    assert.match(outcome.summary, /列出 3 张任务卡/)

    const text = outcome.content.map(block => block.text).join('\n')
    assert.match(text, /^\[任务队列\] 共 3 张任务卡（优先级 L0 → L1 → L2）/)
    // render 不倒大 JSON：只有人话字段，没有序列化对象。
    assert.doesNotMatch(text, /"work_item_id"\s*:/)
    assert.doesNotMatch(text, /\{/)

    const lines = cardLines(text)
    assert.equal(lines.length, 3)
    assert.deepEqual(lines.map(line => line.match(/work_item_id=(\S+)/)[1]), ['WI-L0-a', 'WI-L0-b', 'WI-L1'])
    assert.deepEqual(lines.map(line => line.match(/tier=(\S+)/)[1]), ['L0', 'L0', 'L1'])
    assert.ok(lines.every(line => /可领取（尚未领取）/.test(line)), '每张未领卡都要标出可领取')
    assert.equal(lines.some(line => /已领取/.test(line)), false)

    // assert 真拒绝非结构化返回 / 数据源报错 / 缺 cards，不静默当空队列放行。
    assert.equal(spec.assert(null).ok, false)
    assert.equal(spec.assert('不是对象').ok, false)
    assert.equal(spec.assert({ tool: TASK_LIST_TOOL, error: '队列未启用' }).ok, false)
    assert.equal(spec.assert({ tool: TASK_LIST_TOOL, cards: '不是数组' }).ok, false)

    // 只读：看完队列一张也没领。
    for (const id of ['WI-L0-a', 'WI-L0-b', 'WI-L1']) {
      assert.equal(queue.claimedBy(id), undefined, `${id} 只是被查看，不应被领取`)
    }
  })

  await check('taskQueue 未注入时返回 enabled:false，不抛错、不冒充空队列', async () => {
    const disabled = taskListToolSpec({ backend: kernelBackend, projectRoot: root, taskQueue: null })
    const disabledTool = createKernelTool(disabled)
    const outcome = await disabledTool.call({}, execFor('s1', ''))
    assert.equal(outcome.isError, false)
    assert.match(outcome.summary, /任务队列未启用/)
    const text = outcome.content.map(block => block.text).join('\n')
    assert.match(text, /\[任务队列\] 未启用/)
    assert.match(text, /这是配置决定，不是错误/)
    assert.doesNotMatch(text, /共 0 张任务卡/, '未启用不能被读成“队列为空”')
  })

  console.log('\n# 2 选了已领的卡会被 conflict：list 显示领取者，再 claim 被拒')
  await check('已领卡显示领取者，第二人 claim 复用队列互斥被拒、不覆盖', async () => {
    const claim = await queue.claimFor('s1', 'WI-L0-a')
    assert.equal(claim.ok, true)
    assert.equal(queue.claimedBy('WI-L0-a'), 's1')

    const outcome = await call({}, execFor('s2', ''))
    assert.equal(outcome.isError, false)
    const lines = cardLines(outcome.content.map(block => block.text).join('\n'))
    const claimedLine = lines.find(line => line.includes('work_item_id=WI-L0-a'))
    assert.match(claimedLine, /tier=L0 \| 已领取（领取者：s1）/)
    assert.doesNotMatch(claimedLine, /可领取/)
    assert.ok(lines.some(line => line.includes('work_item_id=WI-L0-b') && /可领取/.test(line)), '其他卡仍可领')

    // 互斥判定直接复用 task-queue，不在这里重写。
    const conflict = await queue.claimFor('s2', 'WI-L0-a')
    assert.equal(conflict.ok, false)
    assert.equal(conflict.conflict, true)
    assert.match(conflict.reason, /WI-L0-a/)
    assert.match(conflict.reason, /s1/)
    assert.equal(queue.claimedBy('WI-L0-a'), 's1', '被拒后领取者不变')
    assert.equal(await binding.current('s2'), null, '第二个 session 没有产生落盘绑定')
  })

  console.log('\n# 3 不选卡直接 finish 要能识别：assertClaimed 调用点给理由，不写执行完成')
  await check('finish 接 assertClaimed：未指定 / 未领 / 他人领取都被拒，本人已领才放行', () => {
    // finish 调用点（生产接线由主进程做；本批不改 index.js）。
    // 任何收尾入口都必须先过队列已有的 assertClaimed，拿不到 undefined 就拒绝。
    const finish = (exec, workItemId) => {
      const denial = queue.assertClaimed(exec, workItemId)
      return denial === undefined ? { finished: true } : { finished: false, reason: denial }
    }

    const noCard = finish(execFor('s3', ''), '')
    assert.equal(noCard.finished, false)
    assert.match(noCard.reason, /^coderef-dsh 任务队列拒绝/)
    assert.match(noCard.reason, /未指定 work_item_id/)
    assert.doesNotMatch(noCard.reason, /^(执行完成|已完成)/)

    const unclaimed = finish(execFor('s3', 'WI-L1'), 'WI-L1')
    assert.equal(unclaimed.finished, false)
    assert.match(unclaimed.reason, /WI-L1/)
    assert.match(unclaimed.reason, /^coderef-dsh 任务队列拒绝/)
    assert.match(unclaimed.reason, /尚未被领取，不能执行/)
    assert.doesNotMatch(unclaimed.reason, /^(执行完成|已完成)/)

    const mine = finish(execFor('s1', 'WI-L0-a'), 'WI-L0-a')
    assert.deepEqual(mine, { finished: true }, '本人已领取才放行')

    const other = finish(execFor('s2', 'WI-L0-a'), 'WI-L0-a')
    assert.equal(other.finished, false)
    assert.match(other.reason, /^coderef-dsh 任务队列拒绝/)
    assert.match(other.reason, /已由 session s1 领取/)
    assert.doesNotMatch(other.reason, /^(执行完成|已完成)/)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
