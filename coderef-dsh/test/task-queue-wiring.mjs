/**
 * 阶段十五 S1：把 R3 的多卡队列接进 index.js 的接线断言。
 *
 * 三条必需断言：
 *   1. 默认不启用：不传 options.taskQueue → 不创建实例 / 主会话绑定文件不变
 *   2. 领取互斥：两个会话领同一张卡 → 第二个拒绝
 *   3. 主会话绑定不被覆盖：领取只写 task:<id> 的绑定，<session>.json 逐字不变
 *
 * 附加一条：显式列出 guardedTools 时，assertClaimed 真的接进工具执行路径；
 * 不列名单时不注册守卫（默认不冻结任何既有工具）。
 *
 * 全部 node:assert/strict，不碰 task-queue.js / binding.js / 既有测试。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../src/index.js'
import { createIntentBinding } from '../src/intent/binding.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const roots = []
function boot() {
  const root = mkdtempSync(join(tmpdir(), 'coderef-task-wiring-'))
  roots.push(root)
  const guards = []
  const effects = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    tools: { guard: fn => guards.push(fn), register() {} },
    on() {},
    effect: fn => effects.push(fn),
  }
  return { root, ctx, guards, effects }
}
/** 隔离的 options：关掉内核与只读报告工具，只留下队列接线相关路径。 */
const opts = (root, extra = {}) => ({
  projectRoot: root,
  intentDir: join(root, 'intent'),
  kernel: false,
  dream: false,
  metricsTool: false,
  metricsSnapshotTool: false,
  ...extra,
})
const bindingFile = (root, session) => join(root, '.coderef', 'dsh', 'intent', `${session}.json`)
const readBytes = file => readFileSync(file, 'utf8')
const writeMainBinding = async (root, session = 's-main') => {
  const binding = createIntentBinding({ dir: root, log: { warn() {} } })
  const result = await binding.bind(session, { intentId: 'MAIN-INTENT', tier: 'L2', workItemId: 'MAIN-WI' })
  assert.equal(result.ok, true)
  return bindingFile(root, session)
}
/** 领取后 intent 目录下除主会话文件外，应当多出一个 task- 开头的绑定文件。 */
function taskBindingFiles(root, mainSession = 's-main') {
  const dir = join(root, '.coderef', 'dsh', 'intent')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(name => name.endsWith('.json') && name !== `${mainSession}.json` && name.startsWith('task-'))
    .sort()
}

try {
  console.log('\n# 1 默认不启用')
  await check('不传 options.taskQueue → 无实例 / 无 assertClaimed / 主会话绑定文件逐字不变', async () => {
    const { root, ctx } = boot()
    const mainFile = await writeMainBinding(root)
    const before = readBytes(mainFile)

    const result = await apply(ctx, opts(root))

    assert.equal(result.taskQueueEnabled, false)
    assert.equal(result.taskQueue, null)
    assert.equal(result.assertClaimed, undefined)
    assert.equal(readBytes(mainFile), before, '默认路径不得动主会话绑定文件')
    assert.deepEqual(taskBindingFiles(root), [], '默认路径不得写 task:<id> 绑定')
  })

  console.log('\n# 2 领取互斥')
  await check('两个会话领同一张卡 → 第二个被拒，领取者不变', async () => {
    const { root, ctx } = boot()
    const result = await apply(ctx, opts(root, {
      taskQueue: { cards: [{ work_item_id: 'WI-SHARED', tier: 'L0', intent_id: 'INT-SHARED' }] },
    }))
    assert.equal(result.taskQueueEnabled, true)
    const queue = result.taskQueue
    assert.ok(queue, 'opt-in 后应创建队列实例')

    const first = await queue.claimFor('s-a', 'WI-SHARED')
    assert.equal(first.ok, true)

    const second = await queue.claimFor('s-b', 'WI-SHARED')
    assert.equal(second.ok, false)
    assert.equal(second.conflict, true)
    assert.match(second.reason, /WI-SHARED/)
    assert.match(second.reason, /s-a/)
    assert.match(second.reason, /未覆盖/)
    assert.equal(queue.claimedBy('WI-SHARED'), 's-a', '被拒后领取者不得改变')
  })

  console.log('\n# 3 主会话绑定不被覆盖')
  await check('主 AI 已有 <session>.json → 用它领卡后该文件逐字不变，只写 task:<id>', async () => {
    const { root, ctx } = boot()
    const mainFile = await writeMainBinding(root)
    const before = readBytes(mainFile)

    const result = await apply(ctx, opts(root, {
      taskQueue: { cards: [{ work_item_id: 'WI-CARD', tier: 'L0', intent_id: 'CARD-INTENT' }] },
    }))
    const claim = await result.taskQueue.claimFor('s-main', 'WI-CARD')

    // 若接线仍用主会话 session 去 bind()，这里会因为 intent 不同而 conflict；
    // 能领取成功本身就证明 bind 的 key 不是 s-main。
    assert.equal(claim.ok, true, JSON.stringify(claim))
    assert.equal(claim.binding.work_item_id, 'WI-CARD')
    assert.equal(readBytes(mainFile), before, '主 AI 的 <session>.json 必须逐字不变')

    const taskFiles = taskBindingFiles(root)
    assert.deepEqual(taskFiles, ['task-WI_2d_CARD.json'], '领取只能写 task:<id> 的绑定文件')
    const wrote = JSON.parse(readBytes(join(root, '.coderef', 'dsh', 'intent', taskFiles[0])))
    assert.equal(wrote.work_item_id, 'WI-CARD')
    assert.equal(wrote.intent_id, 'CARD-INTENT')
    assert.match(wrote.session, /^task-/, '领取绑定的 session 必须是任务 key，不是主会话 id')
    assert.notEqual(wrote.session, 's-main')
  })

  console.log('\n# 4（附加）显式名单才把 assertClaimed 接进执行路径')
  await check('guardedTools 非空 → 守卫在工具执行前拒绝未领取/他人领取；名单外工具不受影响', async () => {
    const { root, ctx, guards } = boot()
    // 无 roleGuards：基础 5 道守卫已注册，claim 守卫应为第 6 道（index 5）。
    const result = await apply(ctx, opts(root, {
      taskQueue: {
        cards: [{ work_item_id: 'WI-GUARD', tier: 'L0', intent_id: 'INT-GUARD' }],
        guardedTools: ['coderef_execute'],
      },
    }))
    // 5 道路径 + claim 守卫；confirm=auto 不挂人闸（原先那道在链尾，已不注册）
    assert.equal(guards.length, 7)
    const claimGuard = guards[5]
    const exec = (session, tool = 'coderef_execute') => ({
      name: tool,
      arguments: { work_item_id: 'WI-GUARD' },
      agent: { session: { id: session } },
    })

    const unclaimed = claimGuard(exec('s-x'))
    assert.equal(typeof unclaimed, 'string')
    assert.match(unclaimed, /WI-GUARD/)
    assert.match(unclaimed, /尚未被领取，不能执行/)

    await result.taskQueue.claimFor('s-x', 'WI-GUARD')
    assert.equal(claimGuard(exec('s-x')), undefined, '领取者本人应放行')

    const other = claimGuard(exec('s-y'))
    assert.equal(typeof other, 'string')
    assert.match(other, /已由 session s-x 领取/)

    assert.equal(claimGuard(exec('s-y', 'coderef_intent_bind')), undefined, '名单外工具不得被拦')

    const noGuard = boot()
    await apply(noGuard.ctx, opts(noGuard.root, {
      taskQueue: { cards: [{ work_item_id: 'WI-N', tier: 'L0', intent_id: 'INT-N' }] },
    }))
    assert.equal(noGuard.guards.length, 6, '未列 guardedTools 时不得注册 claim 守卫（人闸与链尾参数判据仍在）')
  })
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
