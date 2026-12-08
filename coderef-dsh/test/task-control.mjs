/**
 * 后台任务的「停」与「看」。
 *
 * 存在的理由很具体：内核早就有 coderef_task_cancel，5.x 也在用，
 * 但 6.x 插件一条声明都没有——模型看不到它，用户只能干等或重启宿主。
 * 所以测的重点是：
 *   - 声明真的存在、且参数够用（否则又是「话说得对、路是断的」）
 *   - 「已请求取消」不被说成「已停止」（这两个差得远）
 *   - 任务已结束时给真实终态，而不是报错
 */
import assert from 'node:assert/strict'

import { taskCancelToolSpec, taskStatusToolSpec } from '../src/tools/declarations/task-control.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 内核替身：按预设回答，并记账。 */
function fakeBackend(answer) {
  const calls = []
  return {
    calls,
    call: async (name, args) => {
      calls.push({ name, args })
      const reply = typeof answer === 'function' ? answer(name, args) : answer
      return reply
    },
  }
}

const specOf = (build, backend) => build({ backend, projectRoot: () => '/p', timeoutMs: 1000 })

// ── 声明本身 ──

check('两个工具都声明了，且指向同名内核工具', () => {
  const cancel = specOf(taskCancelToolSpec, fakeBackend({}))
  const status = specOf(taskStatusToolSpec, fakeBackend({}))
  assert.equal(cancel.name, 'coderef_task_cancel')
  assert.equal(cancel.kernelTool, 'coderef_task_cancel')
  assert.equal(status.name, 'coderef_task_status')
  assert.equal(status.kernelTool, 'coderef_task_status')
})

check('cancel 必须传 task_id（不然不知道停哪个）', () => {
  const cancel = specOf(taskCancelToolSpec, fakeBackend({}))
  assert.deepEqual(cancel.parameters.required, ['task_id'])
  assert.throws(() => cancel.buildArgs({}, { projectRoot: '/p' }), /task_id/)
})

check('status 的 task_id 可选（不传就列全部）', () => {
  const status = specOf(taskStatusToolSpec, fakeBackend({}))
  assert.deepEqual(status.parameters.required, [])
  assert.deepEqual(status.buildArgs({}, { projectRoot: '/p' }), { project_path: '/p' })
})

// ── 取消：说清是「请求」还是「已停」 ──

check('还在跑的任务：说「已请求取消、等它自己收尾」，不说已停', () => {
  const cancel = specOf(taskCancelToolSpec, fakeBackend({
    status: 'cancelled',
    task_id: 't1',
    message: '已请求取消；任务在下一个阶段汇报点协作式收尾，可稍后用 coderef_task_status 查询最终结果',
  }))
  const verdict = cancel.assert({
    status: 'cancelled',
    message: '已请求取消；任务在下一个阶段汇报点协作式收尾',
  })
  assert.equal(verdict.ok, true)
  assert.match(verdict.summary, /请求取消/)
})

check('任务已经结束：说清「不用再停」并给终态，不报错', () => {
  const cancel = specOf(taskCancelToolSpec, fakeBackend({}))
  const verdict = cancel.assert({
    status: 'completed',
    message: '任务已结束，无需取消',
  })
  assert.equal(verdict.ok, true, '「没什么可取消」不是错误')
  assert.match(verdict.summary, /已结束/)
})

check('任务不存在：明确说不存在，不假装停成', () => {
  const cancel = specOf(taskCancelToolSpec, fakeBackend({}))
  const verdict = cancel.assert({ error: '不存在: t-999' })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /没有找到这个任务/)
})

check('内核回字符串（JSON 文本）也能认', () => {
  const cancel = specOf(taskCancelToolSpec, fakeBackend({}))
  const verdict = cancel.assert('{"status":"cancelled","message":"已请求取消"}')
  assert.equal(verdict.ok, true)
})

check('内核回了但没状态 → 拒（不能默认当成成功）', () => {
  const cancel = specOf(taskCancelToolSpec, fakeBackend({}))
  const verdict = cancel.assert({ task_id: 't1' })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /没有状态/)
})

check('取消的渲染文案分两种：要收尾 vs 已结束', () => {
  const cancel = specOf(taskCancelToolSpec, fakeBackend({}))
  const running = cancel.render({ status: 'cancelled', message: '已请求取消' })
  assert.match(running[0].text, /已请求停止/)
  const settled = cancel.render({ status: 'completed', message: '任务已结束，无需取消' })
  assert.match(settled[0].text, /已经结束/)
})

// ── 查询 ──

check('查单个任务：说人话状态，不把 running 直接丢给用户', () => {
  const status = specOf(taskStatusToolSpec, fakeBackend({}))
  const out = status.render({ status: 'running', progress: '3/7' })
  assert.match(out[0].text, /还在跑/)
  assert.match(out[0].text, /3\/7/)
})

check('四种终态都翻成人话', () => {
  const status = specOf(taskStatusToolSpec, fakeBackend({}))
  for (const [raw, plain] of [['completed', /跑完了/], ['cancelled', /已取消/], ['error', /出错了/], ['failed', /出错了/]]) {
    const out = status.render({ status: raw })
    assert.match(out[0].text, plain, `${raw} 应翻成 ${plain}`)
  }
})

check('不传 id 时列出在跑的任务；空列表说不清「没有」而不是 0 条', () => {
  const status = specOf(taskStatusToolSpec, fakeBackend({}))
  const empty = status.render({ tasks: [] })
  assert.match(empty[0].text, /没有在跑/)
  const some = status.render({ tasks: [{ task_id: 't1', status: 'running' }, { task_id: 't2', status: 'running' }] })
  assert.match(some[0].text, /有 2 个任务/)
})

check('查询也给「找不到」的诚实回答', () => {
  const status = specOf(taskStatusToolSpec, fakeBackend({}))
  const verdict = status.assert({ error: '不存在: t-1' })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /没有找到/)
})

console.log(`\n  ${passed} checks passed`)
