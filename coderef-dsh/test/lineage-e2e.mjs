/**
 * 阶段四批次 E：血缘端到端测试（零依赖）。
 *
 * 覆盖：
 *   1 bind L0（s1）→ 经 factory.call(args, exec) 调 dispatch_status，内核收到 intent_id
 *   2 未绑定（s2）→ 内核参数没有 intent_id（不是默认 L0），渲染写"无血缘绑定"
 *   3 进程重启模拟：新 binding 实例从磁盘恢复绑定
 *   4 冲突绑定不被覆盖（回归 B 的语义）
 *   5 exec 没有 session → 回退到 'global' 绑定
 *   6 registry 路径（index.js 传服务的方式）也能透传血缘
 *   7 内核工作树 dispatcher.py / mcp_server.py 含 intent_id / work_item_id
 *   8 内核 py_compile 通过
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createIntentBinding } from '../src/intent/binding.js'
import { createKernelTool } from '../src/tools/factory.js'
import { dispatchStatusToolSpec } from '../src/tools/declarations/dispatch-status.js'
import { createKernelToolDefinitions } from '../src/tools/registry.js'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const kernelRoot = join(repoRoot, '..', 'coderef-ai')
const root = mkdtempSync(join(tmpdir(), 'coderef-lineage-e2e-'))

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const warnings = []
const binding = createIntentBinding({ dir: root, log: { warn: msg => warnings.push(msg) } })

/** 假 backend：捕获内核实际收到的语义参数，回答一个诚实 running 状态。 */
const kernelCalls = []
const backend = {
  available: true,
  async call(name, args, options) {
    kernelCalls.push({ name, args, options })
    // 模拟 patch 0004 后的内核：status() 从 trace 读回血缘字段并放进返回体。
    return {
      status: 'running', tool: name, task_id: 'task-1', intent: 'probe',
      ...(typeof args.intent_id === 'string' ? { intent_id: args.intent_id } : {}),
      ...(typeof args.work_item_id === 'string' ? { work_item_id: args.work_item_id } : {}),
      steps: [], gates: [], trace_path: '/tmp/trace.json',
    }
  },
}

const tool = createKernelTool(dispatchStatusToolSpec({
  backend, projectRoot: root, intentBinding: binding,
}))
const execFor = session => ({ agent: { session: { id: session } } })
const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')
const callStatus = session => tool.call({ task_id: 'task-1' }, execFor(session))

try {
  await check('bind L0（s1）→ 经 factory.call 调 dispatch_status，内核收到 intent_id', async () => {
    const bound = await binding.bind('s1', { intentId: 'L0-0001', tier: 'L0', workItemId: 'WI-1' })
    assert.equal(bound.ok, true)
    assert.equal(bound.idempotent, false)

    kernelCalls.length = 0
    const outcome = await callStatus('s1')
    assert.equal(outcome.isError, false)
    assert.equal(kernelCalls.length, 1)
    assert.equal(kernelCalls[0].name, 'coderef_dispatch_status')
    assert.equal(kernelCalls[0].args.intent_id, 'L0-0001')
    assert.equal(kernelCalls[0].args.work_item_id, 'WI-1')
    assert.equal(kernelCalls[0].args.task_id, 'task-1')
    assert.equal(kernelCalls[0].args.background, false)
    assert.match(textOf(outcome), /intent_id=L0-0001/)
  })

  await check('未绑定（s2）→ 没有 intent_id，不默认 L0', async () => {
    kernelCalls.length = 0
    const outcome = await callStatus('s2')
    assert.equal(outcome.isError, false)
    assert.equal(kernelCalls.length, 1)
    assert.equal('intent_id' in kernelCalls[0].args, false)
    assert.equal('work_item_id' in kernelCalls[0].args, false)
    assert.match(textOf(outcome), /无血缘绑定/)
  })

  await check('进程重启模拟：新 binding 实例读磁盘 s1.json 恢复绑定', async () => {
    const file = join(root, '.coderef', 'dsh', 'intent', 's1.json')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).intent_id, 'L0-0001')

    const revived = createIntentBinding({ dir: root, log: { warn: msg => warnings.push(msg) } })
    const restored = await revived.current('s1')
    assert.equal(restored.intent_id, 'L0-0001')
    assert.equal(restored.tier, 'L0')
    assert.equal(restored.work_item_id, 'WI-1')

    const revivedTool = createKernelTool(dispatchStatusToolSpec({
      backend, projectRoot: root, intentBinding: revived,
    }))
    kernelCalls.length = 0
    const outcome = await revivedTool.call({ task_id: 'task-1' }, execFor('s1'))
    assert.equal(outcome.isError, false)
    assert.equal(kernelCalls[0].args.intent_id, 'L0-0001')
  })

  await check('冲突绑定不被覆盖（回归 B 的语义）', async () => {
    const conflict = await binding.bind('s1', { intentId: 'L1-0002', tier: 'L1', workItemId: 'WI-2' })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.conflict, true)
    assert.match(conflict.reason, /L0-0001/)
    const current = await binding.current('s1')
    assert.equal(current.intent_id, 'L0-0001')
    assert.equal(current.tier, 'L0')

    kernelCalls.length = 0
    const outcome = await callStatus('s1')
    assert.equal(outcome.isError, false)
    assert.equal(kernelCalls[0].args.intent_id, 'L0-0001')
    assert.notEqual(kernelCalls[0].args.intent_id, 'L1-0002')
  })

  await check('exec 没有 session → 回退到 global 绑定；仍没有则不造字段', async () => {
    await binding.bind('global', { intentId: 'L0-G', tier: 'L0', workItemId: 'WI-G' })
    kernelCalls.length = 0
    const withGlobal = await tool.call({ task_id: 'task-1' }, { agent: {} })
    assert.equal(withGlobal.isError, false)
    assert.equal(kernelCalls[0].args.intent_id, 'L0-G')

    // 没有 binding 服务的工具，连 global 也查不到 → 透传 null，不写字段。
    const bare = createKernelTool(dispatchStatusToolSpec({ backend, projectRoot: root }))
    kernelCalls.length = 0
    const withoutService = await bare.call({ task_id: 'task-1' }, execFor('s1'))
    assert.equal(withoutService.isError, false)
    assert.equal('intent_id' in kernelCalls[0].args, false)
  })

  await check('registry 路径（index.js 传服务的方式）也透传血缘', async () => {
    const definitions = createKernelToolDefinitions({ backend, projectRoot: root, intentBinding: binding })
    const status = definitions.find(definition => definition.name === 'coderef_dispatch_status')
    assert.ok(status, 'coderef_dispatch_status 未注册')
    kernelCalls.length = 0
    const value = await status.execute({ task_id: 'task-1' }, execFor('s1'))
    assert.match(value.report, /intent_id=L0-0001/)
    assert.equal(kernelCalls[0].args.intent_id, 'L0-0001')
    assert.equal(kernelCalls[0].args.work_item_id, 'WI-1')
  })

  await check('内核工作树 dispatcher.py / mcp_server.py 含血缘字段', () => {
    const dispatcher = readFileSync(join(kernelRoot, 'core', 'dispatcher.py'), 'utf8')
    const mcp = readFileSync(join(kernelRoot, 'core', 'mcp_server.py'), 'utf8')
    for (const [name, text] of [['dispatcher.py', dispatcher], ['mcp_server.py', mcp]]) {
      assert.match(text, /intent_id/, `${name} 缺少 intent_id`)
      assert.match(text, /work_item_id/, `${name} 缺少 work_item_id`)
    }
  })

  await check('内核 py_compile 通过', () => {
    const python = process.env.CODEREF_PYTHON || 'python'
    assert.doesNotThrow(
      () => execFileSync(python, ['-m', 'py_compile', 'core/dispatcher.py', 'core/mcp_server.py'], {
        cwd: kernelRoot, stdio: 'pipe',
      }),
      '内核 dispatcher.py / mcp_server.py 必须通过 py_compile',
    )
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
