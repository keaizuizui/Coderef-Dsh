/**
 * F3：remind 的宿主常驻触发点（src/resident/remind.js）。
 *
 * 用 fake backend（形状照内核：coderef_execute(intent=remind) →
 * {status:'completed', task_id}；coderef_dispatch_report(task_id) →
 * {status:'ok', forgotten[], passed[], unknown[]}，见 core/dispatcher.py:560-570）
 * 验证：只在 forgotten 非空时产出 `[提醒]` 行；内核未就绪/间隔未到/报错时不产出。
 */
import assert from 'node:assert/strict'

import { createRemindProbe, renderRemindLine } from '../src/resident/remind.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
const settle = () => new Promise(resolve => setImmediate(resolve))

const FORGOTTEN = [
  {
    id: 'memory_recovered',
    title: '未恢复操作记忆',
    evidence: '会话状态中没有 24 小时内的 memory_recovered_at',
    owner_actions: ['coderef_operation_memory(action=recover)'],
  },
  {
    id: 'knowledge_graph',
    title: '知识图谱落后于代码',
    evidence: '图谱构建后已有 4 个代码文件变更',
    owner_actions: ['coderef_memory(action=sync, mode=incr)'],
  },
]

function fakeBackend({ report = { status: 'ok', forgotten: FORGOTTEN, passed: [], unknown: [] }, execute, failure } = {}) {
  const calls = []
  return {
    calls,
    available: true,
    async call(name, args) {
      calls.push({ name, args })
      if (failure !== undefined) throw failure
      if (name === 'coderef_execute') {
        return typeof execute === 'function' ? execute(args) : (execute ?? { status: 'completed', task_id: 'tid-1', steps: 1, gates: 0 })
      }
      if (name === 'coderef_dispatch_report') {
        return typeof report === 'function' ? report(args) : report
      }
      throw new Error(`unexpected call ${name}`)
    },
  }
}

async function main() {
  console.log('\n# remind 探针')
  await check('内核未就绪（available=false）时不调用、不产出提醒', async () => {
    const calls = []
    const probe = createRemindProbe({
      backend: { available: false, call: async (...args) => { calls.push(args) } },
      projectRoot: () => '/project',
    })
    assert.equal(probe.schedule('pre-step'), false)
    await settle()
    assert.equal(calls.length, 0)
    assert.equal(probe.summary(), '')
  })

  await check('forgotten 非空 → 走 execute(remind)+dispatch_report，产出 [提醒] 行', async () => {
    const backend = fakeBackend()
    const probe = createRemindProbe({ backend, projectRoot: () => '/project', intervalMs: 1000 })
    assert.equal(probe.schedule('pre-step'), true)
    await settle()
    await settle()
    assert.equal(backend.calls.length, 2)
    assert.equal(backend.calls[0].name, 'coderef_execute')
    assert.deepEqual(backend.calls[0].args, { project_path: '/project', intent: 'remind', background: false })
    assert.equal(backend.calls[1].name, 'coderef_dispatch_report')
    assert.deepEqual(backend.calls[1].args, { project_path: '/project', task_id: 'tid-1', background: false })
    const line = probe.summary()
    assert.match(line, /^\[提醒\] 纪律复盘（你忘了什么）：未恢复操作记忆/)
    assert.match(line, /coderef_operation_memory\(action=recover\)/)
    assert.match(line, /知识图谱落后于代码/)
    assert.equal(probe.status().lastError, '')
  })

  await check('forgotten 为空 → summary 为空串（注入文本不受影响）', async () => {
    const backend = fakeBackend({ report: { status: 'ok', forgotten: [], passed: [{ id: 'memory_recovered' }], unknown: [] } })
    const probe = createRemindProbe({ backend, projectRoot: () => '/project' })
    probe.schedule('pre-step')
    await settle()
    await settle()
    assert.equal(backend.calls.length, 2)
    assert.equal(probe.summary(), '')
  })

  await check('间隔未到不重复触发；间隔到了再触发（用注入时钟）', async () => {
    let clock = 1_000
    const backend = fakeBackend({ report: { status: 'ok', forgotten: [], passed: [], unknown: [] } })
    const probe = createRemindProbe({ backend, projectRoot: () => '/project', intervalMs: 500, now: () => clock })
    assert.equal(probe.schedule('pre-step'), true)
    await settle()
    await settle()
    assert.equal(backend.calls.length, 2)
    assert.equal(probe.schedule('pre-step'), false, '同一时间窗内不得重复跑')
    clock += 600
    assert.equal(probe.schedule('pre-step'), true)
    await settle()
    await settle()
    assert.equal(backend.calls.length, 4)
  })

  await check('调用抛错 / execute 非终态 / 报告缺 forgotten：不产出提醒、不抛、记录 lastError', async () => {
    const thrown = createRemindProbe({ backend: fakeBackend({ failure: new Error('kernel down') }), projectRoot: () => '/project' })
    assert.equal(thrown.schedule(), true)
    await settle()
    await settle()
    assert.equal(thrown.summary(), '')
    assert.match(thrown.status().lastError, /kernel down/)

    const pending = createRemindProbe({ backend: fakeBackend({ execute: { status: 'running', task_id: 't' } }), projectRoot: () => '/project' })
    pending.schedule()
    await settle()
    await settle()
    assert.equal(pending.summary(), '')
    assert.match(pending.status().lastError, /未到终态/)

    const noList = createRemindProbe({ backend: fakeBackend({ report: { status: 'ok' } }), projectRoot: () => '/project' })
    noList.schedule()
    await settle()
    await settle()
    assert.equal(noList.summary(), '')
    assert.match(noList.status().lastError, /缺少 forgotten/)
  })

  await check('close 之后不再触发', async () => {
    const backend = fakeBackend()
    const probe = createRemindProbe({ backend, projectRoot: () => '/project' })
    probe.close()
    assert.equal(probe.schedule(), false)
    await settle()
    assert.equal(backend.calls.length, 0)
  })

  await check('renderRemindLine：最多列 3 项并给出条数；空列表为空串', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ id: `f${i}`, title: `遗漏${i}`, evidence: '', owner_actions: [] }))
    const line = renderRemindLine(many)
    assert.match(line, /^\[提醒\] 纪律复盘（你忘了什么）：遗漏0；遗漏1；遗漏2；另有 2 项。$/)
    assert.equal(renderRemindLine([]), '')
    assert.equal(renderRemindLine(null), '')
  })

  console.log(`\n${passed} checks passed`)
}

main().catch(error => {
  console.error(`FAIL: ${String(error?.stack ?? error)}`)
  process.exitCode = 1
})
