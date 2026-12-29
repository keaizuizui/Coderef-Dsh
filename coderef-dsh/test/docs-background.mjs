/**
 * issue #25 回归：`coderef_docs` 后台语义 / 超时预算 / 取消状态一致。
 *
 * 验证点：
 *   1. `background:true, wait:false` 立即返回 task_id + running（不阻塞、不轮询），
 *      assert/render 放行这种"调用方显式要求后台"的启动回执；默认同步下的 running 仍拒绝。
 *   2. 默认同步路径：声明层以 background:true 启动内核任务 → 轮询 coderef_task_status
 *      直到终态；600s（宿主通用 timeoutMs）不再是 docs 的硬上限，默认预算 30 分钟。
 *   3. 等待预算耗尽：调用 coderef_task_cancel，返回带 task_id/最后状态/取消应答的
 *      status:'timeout'，不是一句"内核调用失败"。
 *   4. 内核任务被取消（status:'cancelled'）：不伪装完成，错误里带 task_id/未完成说明。
 *   5. 内核超长任务兜底快照（status:'partial'）不被误当终态，继续轮询。
 *
 * 全程用注入时钟/等待，不真等 30 分钟、零新依赖、全部真断言。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import {
  docsToolSpec,
  assertDocsResult,
  shapeDocs,
  DOCS_DEFAULT_BUDGET_MS,
  DOCS_TERMINAL_STATUSES,
} from '../src/tools/declarations/docs.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

const completedResult = {
  status: 'completed',
  tool: 'coderef_docs',
  project_path: '/project',
  report: '文档探查报告',
  task_id: 'docs-abc12345',
  partial: false,
  errors: [],
  wiki: {
    output_dir: '/project/docs/wiki',
    documents: ['README.md', 'ARCHITECTURE.md', 'MODULES/core.md'],
    module_count: 3,
  },
}

const runningStart = taskId => ({
  status: 'running',
  task_id: taskId,
  message: `已启动。coderef_task_status(task_id='${taskId}') 查询进度`,
})

/** 可编程假内核：记录所有调用，按 (name, args) 返回脚本化应答。 */
function scripted(handler) {
  const calls = []
  return {
    calls,
    available: true,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return handler(name, args, options)
    },
  }
}

function tool(handler, options = {}) {
  const backend = scripted(handler)
  const spec = docsToolSpec({ backend, projectRoot: '/project', timeoutMs: 600_000, ...options })
  const { definition, call } = createKernelTool(spec)
  return { backend, spec, definition, call }
}

/** 注入时钟：sleep 直接推进虚拟时钟，毫秒级跑完 30 分钟预算。 */
function fakeClock(start = 0) {
  const state = { t: start }
  return {
    state,
    now: () => state.t,
    sleep: async ms => { state.t += Math.max(0, ms) },
  }
}

try {
  console.log('\n# 1. 显式后台：background:true, wait:false 立即返回 task_id + running')

  await check('schema 暴露 background/wait 布尔字段且仍禁止额外字段', () => {
    const t = tool(() => runningStart('docs-x'))
    const props = t.spec.parameters.properties
    assert.equal(props.background.type, 'boolean')
    assert.equal(props.wait.type, 'boolean')
    assert.equal(t.spec.parameters.additionalProperties, false)
  })

  await check('background:true, wait:false 立即返回 running + task_id，不做 status 轮询、不等待', async () => {
    const t = tool(name => {
      if (name === 'coderef_docs') return runningStart('docs-bg0001')
      throw new Error(`显式后台不该调用 ${name}`)
    })
    const startedAt = Date.now()
    const outcome = await t.call({ background: true, wait: false, mode: 'full' })
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 500, `应快速返回，实际 ${elapsed}ms`)
    assert.equal(outcome.isError, false, outcome.error?.message)
    const text = textOf(outcome)
    assert.match(text, /running/)
    assert.match(text, /docs-bg0001/)
    assert.match(text, /coderef_task_status/)
    assert.match(text, /启动回执/)
    assert.doesNotMatch(text, /生成完成/)
    // 内核只被调一次，参数是后台任务 + 项目根
    assert.equal(t.backend.calls.length, 1)
    assert.equal(t.backend.calls[0].name, 'coderef_docs')
    assert.equal(t.backend.calls[0].args.background, true)
    assert.equal(t.backend.calls[0].args.project_path, '/project')
    // 声明层内部 async 标记是 symbol，不会漏进内核参数
    assert.deepEqual(Object.getOwnPropertySymbols(t.backend.calls[0].args), [])
    assert.equal('background' in t.backend.calls[0].args && t.backend.calls[0].args.background, true)
  })

  await check('显式后台返回的 running 被 assert 放行并标明尚未完成；无 task_id 仍拒绝', () => {
    const ok = assertDocsResult({ status: 'running', task_id: 'docs-bg1', background: true, wait: false })
    assert.equal(ok.ok, true)
    assert.match(ok.summary, /尚未完成/)
    const noId = assertDocsResult({ status: 'running', background: true })
    assert.equal(noId.ok, false)
    // 没有显式后台标记的 running 仍是"不是终态"，默认同步路径不放行
    const plain = assertDocsResult({ status: 'running', task_id: 'docs-bg1' })
    assert.equal(plain.ok, false)
    assert.match(plain.reason, /尚未给出终态/)
    // 启动回执的直接渲染也不许写成完成
    const text = shapeDocs({ status: 'running', task_id: 'docs-bg1', background: true })
    assert.match(text, /转入后台/)
    assert.match(text, /不是生成结论/)
    assert.doesNotMatch(text, /生成完成/)
  })

  await check('background:true（wait 省略）同样立即返回；wait:true 则回退同步轮询', async () => {
    const immediate = tool(name => runningStart('docs-bg0002'))
    const out = await immediate.call({ background: true })
    assert.equal(out.isError, false, out.error?.message)
    assert.match(textOf(out), /docs-bg0002/)
    assert.equal(immediate.backend.calls.length, 1)

    const clock = fakeClock()
    const waitTrue = tool((name) => {
      if (name === 'coderef_docs') return runningStart('docs-bg0003')
      if (name === 'coderef_task_status') {
        return { status: 'completed', task_id: 'docs-bg0003', content: JSON.stringify(completedResult) }
      }
      throw new Error(`unexpected ${name}`)
    }, { now: clock.now, sleep: clock.sleep, pollIntervalMs: 10 })
    const synced = await waitTrue.call({ background: true, wait: true })
    assert.equal(synced.isError, false, synced.error?.message)
    assert.equal(waitTrue.backend.calls.some(c => c.name === 'coderef_task_status'), true)
  })

  await check('background:true 遇到内核结构化 error 原样透传（不伪装成后台任务）', async () => {
    const t = tool(() => ({ status: 'error', tool: 'coderef_docs', error: '非法 wiki_style' }))
    const outcome = await t.call({ background: true, wait: false })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /非法 wiki_style/)
  })

  console.log('\n# 2. 默认同步：background:true 启动内核任务 + 轮询 task_status 到终态')

  await check('同步轮询直到 completed：最终拿到终态文档清单，不调 cancel', async () => {
    let polls = 0
    const clock = fakeClock()
    const t = tool((name) => {
      if (name === 'coderef_docs') return runningStart('docs-sync0001')
      if (name === 'coderef_task_status') {
        polls += 1
        if (polls < 3) {
          return {
            status: 'running', task_id: 'docs-sync0001',
            progress: { stage: 'wiki生成', done: 2, total: 3 },
            progress_text: '已完成 2/3 阶段，当前: wiki生成',
          }
        }
        // 内核 _tsk 的 completed 回包是 content 字符串，且不一定重复带 task_id
        const { task_id: _omit, ...withoutId } = completedResult
        return { status: 'completed', task_id: 'docs-sync0001', elapsed: 12.5, content: JSON.stringify(withoutId) }
      }
      if (name === 'coderef_task_cancel') {
        throw new Error('completed 不应请求取消')
      }
      throw new Error(`unexpected ${name}`)
    }, { now: clock.now, sleep: clock.sleep, pollIntervalMs: 1_000 })
    const outcome = await t.call({})
    assert.equal(outcome.isError, false, outcome.error?.message)
    const text = textOf(outcome)
    assert.match(text, /Wiki 生成状态：completed/)
    assert.match(text, /已生成 3 篇文档/)
    assert.equal(polls, 3)
    const names = t.backend.calls.map(c => c.name)
    assert.deepEqual(names, ['coderef_docs', 'coderef_task_status', 'coderef_task_status', 'coderef_task_status'])
    // 启动调用是 background:true；状态查询带 task_id
    assert.equal(t.backend.calls[0].args.background, true)
    assert.equal(t.backend.calls[1].args.task_id, 'docs-sync0001')
    // 结果补回 task_id（content 里缺省时用轮询的 task_id）
    assert.equal(outcome.summary, 'Wiki 生成完成：3 篇文档')
  })

  await check('600s 不再是 docs 硬上限：默认预算 30 分钟，超过 600s 的任务仍能同步拿到终态', async () => {
    assert.equal(DOCS_DEFAULT_BUDGET_MS, 1_800_000)
    const clock = fakeClock()
    let polls = 0
    // 宿主 index.js 传 timeoutMs=600_000（auditTimeoutMs 默认）；不传 budgetMs。
    const t = tool((name) => {
      if (name === 'coderef_docs') return runningStart('docs-long0001')
      if (name === 'coderef_task_status') {
        polls += 1
        // 真实时钟已走过 760s（>600s 旧上限），任务仍在生成；到 820s 才完成
        if (clock.state.t < 820_000) {
          return {
            status: 'running', task_id: 'docs-long0001',
            progress_text: `已完成 2/3 阶段，当前: wiki生成（已跑 ${Math.round(clock.state.t / 1000)}s）`,
          }
        }
        return { status: 'completed', task_id: 'docs-long0001', content: JSON.stringify(completedResult) }
      }
      throw new Error(`unexpected ${name}`)
    }, { timeoutMs: 600_000, now: clock.now, sleep: clock.sleep, pollIntervalMs: 60_000 })
    const outcome = await t.call({})
    assert.equal(outcome.isError, false, outcome.error?.message)
    assert.match(textOf(outcome), /Wiki 生成状态：completed/)
    assert.ok(clock.state.t >= 820_000, `虚拟时钟应越过 600s，实际 ${clock.state.t}`)
    assert.ok(polls >= 13, `应轮询超过 10 分钟以上，实际 ${polls} 次`)
    assert.equal(t.backend.calls.some(c => c.name === 'coderef_task_cancel'), false)
  })

  await check('内核超长兜底快照 status:partial 不是终态：继续轮询，最终 completed', async () => {
    const clock = fakeClock()
    let polls = 0
    const t = tool((name) => {
      if (name === 'coderef_docs') return runningStart('docs-partial0001')
      if (name === 'coderef_task_status') {
        polls += 1
        if (polls === 1) {
          return {
            status: 'partial', task_id: 'docs-partial0001', partial: true, elapsed: 861.2,
            progress: { stage: 'wiki生成', done: 2, total: 3 },
            message: '任务已运行 861.2s，超过后台兜底阈值 (860s)，仍在后台继续执行',
          }
        }
        return { status: 'completed', task_id: 'docs-partial0001', content: JSON.stringify(completedResult) }
      }
      throw new Error(`unexpected ${name}`)
    }, { now: clock.now, sleep: clock.sleep, pollIntervalMs: 1_000 })
    const outcome = await t.call({})
    assert.equal(outcome.isError, false, outcome.error?.message)
    assert.match(textOf(outcome), /状态：completed/)
    assert.equal(polls, 2)
  })

  await check('同步轮询若内核直接回终态（没走后台），原样接受且不额外轮询', async () => {
    const t = tool(() => completedResult)
    const outcome = await t.call({})
    assert.equal(outcome.isError, false, outcome.error?.message)
    assert.equal(t.backend.calls.length, 1)
  })

  console.log('\n# 3. 等待预算耗尽：请求取消并明确返回 task_id/状态')

  await check('预算到点：调 coderef_task_cancel，结果带 task_id/最后状态/取消应答，不写成完成', async () => {
    const clock = fakeClock()
    let cancelArgs = null
    const t = tool((name, args) => {
      if (name === 'coderef_docs') return runningStart('docs-timeout0001')
      if (name === 'coderef_task_status') {
        return {
          status: 'running', task_id: 'docs-timeout0001',
          progress: { stage: 'wiki生成', done: 2, total: 3 },
          progress_text: '已完成 2/3 阶段，当前: wiki生成',
        }
      }
      if (name === 'coderef_task_cancel') {
        cancelArgs = args
        return { status: 'cancelled', task_id: 'docs-timeout0001', message: '已请求取消；任务在下一个阶段汇报点协作式收尾，可稍后用 coderef_task_status 查询最终结果' }
      }
      throw new Error(`unexpected ${name}`)
    }, { budgetMs: 120_000, pollIntervalMs: 30_000, now: clock.now, sleep: clock.sleep })
    const startedAt = clock.state.t
    const outcome = await t.call({})
    assert.equal(clock.state.t - startedAt, 120_000, '等待不超过预算')
    assert.equal(outcome.isError, true, '未完成不能当成功返回')
    const message = outcome.error.message
    assert.match(message, /timeout/)
    assert.match(message, /docs-timeout0001/, '必须带 task_id')
    assert.match(message, /已请求内核取消|cancel|取消/)
    assert.match(message, /最后状态=running/)
    assert.match(message, /2\/3/)
    assert.doesNotMatch(message, /生成完成/)
    assert.doesNotMatch(message, /内核调用失败/)
    assert.deepEqual(cancelArgs, { project_path: '/project', task_id: 'docs-timeout0001' })
    const names = t.backend.calls.map(c => c.name)
    assert.equal(names[0], 'coderef_docs')
    assert.equal(names[names.length - 1], 'coderef_task_cancel')
    assert.equal(names.filter(n => n === 'coderef_task_status').length >= 2, true)
  })

  await check('取消请求本身失败也不丢 task_id：timeout 结果里带上取消错误', async () => {
    const clock = fakeClock()
    const t = tool((name) => {
      if (name === 'coderef_docs') return runningStart('docs-timeout0002')
      if (name === 'coderef_task_status') return { status: 'running', task_id: 'docs-timeout0002' }
      if (name === 'coderef_task_cancel') throw new Error('kernel request timed out after 20000ms')
      throw new Error(`unexpected ${name}`)
    }, { budgetMs: 60_000, pollIntervalMs: 30_000, now: clock.now, sleep: clock.sleep })
    const outcome = await t.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /docs-timeout0002/)
    assert.match(outcome.error.message, /取消请求=请求失败/)
  })

  await check('assert 对 timeout / cancelled 一律拒绝并带 task_id；shapeDocs 渲染成未完成', () => {
    assert.equal(DOCS_TERMINAL_STATUSES.includes('timeout'), true)
    assert.equal(DOCS_TERMINAL_STATUSES.includes('cancelled'), true)
    const timeoutResult = {
      status: 'timeout', task_id: 'docs-t1', message: '等待 1800 秒（预算 1800000ms）后 Wiki 仍未完成；task_id=docs-t1；最后状态=running · 2/3 wiki生成；取消请求=cancelled',
      cancel: { status: 'cancelled' },
      hint: '可用 coderef_task_status(task_id="docs-t1") 查询最终状态',
    }
    const verdict = assertDocsResult(timeoutResult)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /docs-t1/)
    assert.match(verdict.reason, /未完成/)
    const shapedTimeout = shapeDocs(timeoutResult)
    assert.match(shapedTimeout, /未完成/)
    assert.match(shapedTimeout, /docs-t1/)
    assert.doesNotMatch(shapedTimeout, /已生成 \d+ 篇文档|生成完成/)

    const cancelledResult = {
      status: 'cancelled', task_id: 'docs-c1', partial: true, errors: ['任务被取消'],
      message: '任务在阶段检查点被取消，Wiki 未生成完成',
    }
    const cancelledVerdict = assertDocsResult(cancelledResult)
    assert.equal(cancelledVerdict.ok, false)
    assert.match(cancelledVerdict.reason, /cancelled/)
    assert.match(cancelledVerdict.reason, /docs-c1/)
    assert.doesNotMatch(cancelledVerdict.reason, /Wiki 生成完成|已生成 \d+ 篇/)
    const shapedCancelled = shapeDocs(cancelledResult)
    assert.match(shapedCancelled, /未完成/)
    assert.match(shapedCancelled, /docs-c1/)
    assert.match(shapedCancelled, /不能当成"文档已就绪"|不可视为完整产物/)
  })

  console.log('\n# 4. 内核取消终态 / 任务丢失')

  await check('task_status 回 cancelled（含 handler 的 cancelled 正文）：错误带 task_id 与未完成说明', async () => {
    const clock = fakeClock()
    const cancelledBody = {
      status: 'cancelled', tool: 'coderef_docs', project_path: '/project',
      task_id: 'docs-cancel0001', partial: true,
      errors: ['任务被取消：Wiki 生成未完成（已落盘的部分文件不是完整产物，不可视为文档就绪）'],
      message: '任务在阶段检查点被取消，Wiki 未生成完成',
      report: '', wiki: { output_dir: '/project/txt', documents: [], module_count: 0 },
    }
    const t = tool((name) => {
      if (name === 'coderef_docs') return runningStart('docs-cancel0001')
      if (name === 'coderef_task_status') {
        return { status: 'cancelled', task_id: 'docs-cancel0001', message: '任务已取消', content: JSON.stringify(cancelledBody) }
      }
      throw new Error(`unexpected ${name}`)
    }, { now: clock.now, sleep: clock.sleep, pollIntervalMs: 1_000 })
    const outcome = await t.call({})
    assert.equal(outcome.isError, true, 'cancelled 不能当成功')
    assert.match(outcome.error.message, /cancelled/)
    assert.match(outcome.error.message, /docs-cancel0001/)
    assert.match(outcome.error.message, /未完成/)
    assert.doesNotMatch(outcome.error.message, /Wiki 生成完成|已生成 \d+ 篇/)
    // 被取消时不用再发 cancel
    assert.equal(t.backend.calls.some(c => c.name === 'coderef_task_cancel'), false)
  })

  await check('内核找不到任务（不存在）：结构化 error 带 task_id，不无限轮询', async () => {
    const clock = fakeClock()
    const t = tool((name) => {
      if (name === 'coderef_docs') return runningStart('docs-lost0001')
      if (name === 'coderef_task_status') return { error: '不存在: docs-lost0001' }
      throw new Error(`unexpected ${name}`)
    }, { now: clock.now, sleep: clock.sleep, pollIntervalMs: 1_000 })
    const outcome = await t.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /docs-lost0001/)
    assert.match(outcome.error.message, /不存在/)
    assert.equal(t.backend.calls.filter(c => c.name === 'coderef_task_status').length, 1)
  })

  await check('task_status 瞬时失败会继续轮询到终态（不把一次查询失败当任务失败）', async () => {
    const clock = fakeClock()
    let polls = 0
    const t = tool((name) => {
      if (name === 'coderef_docs') return runningStart('docs-flaky0001')
      if (name === 'coderef_task_status') {
        polls += 1
        if (polls === 1) throw new Error('kernel request timed out after 1000ms: tools/call')
        return { status: 'completed', task_id: 'docs-flaky0001', content: JSON.stringify(completedResult) }
      }
      throw new Error(`unexpected ${name}`)
    }, { now: clock.now, sleep: clock.sleep, pollIntervalMs: 1_000 })
    const outcome = await t.call({})
    assert.equal(outcome.isError, false, outcome.error?.message)
    assert.equal(polls, 2)
  })

  await check('completed 正文仍按静默空拒绝（0 篇文档不算完成）', async () => {
    const clock = fakeClock()
    const t = tool((name) => {
      if (name === 'coderef_docs') return runningStart('docs-empty0001')
      if (name === 'coderef_task_status') {
        return { status: 'completed', task_id: 'docs-empty0001', content: JSON.stringify({ ...completedResult, wiki: { documents: [] } }) }
      }
      throw new Error(`unexpected ${name}`)
    }, { now: clock.now, sleep: clock.sleep, pollIntervalMs: 1_000 })
    const outcome = await t.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /静默空/)
  })
} finally {
  // 无临时文件；不启动真实内核
}

console.log(`\n${passed} checks passed`)
