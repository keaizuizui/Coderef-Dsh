/**
 * coderef_registry 声明测试（阶段十三 M1）。真断言：合法返回渲染成人话、
 * 非法参数与 running 终态正确降级；别名归一结果缺失时拒绝。
 */
import assert from 'node:assert/strict'
import { createKernelTool } from '../src/tools/factory.js'
import {
  registryToolSpec, createRegistryToolDefinition,
  buildRegistryArgs, assertRegistry, renderRegistry,
} from '../src/tools/declarations/registry.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }
const textOf = value => (Array.isArray(value) ? value : (value?.content ?? [])).map(block => block.text ?? '').join('\n')

function fakeTool(answer) {
  const calls = []
  const backend = {
    available: true,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
  const spec = registryToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  return {
    calls, spec,
    tool: createKernelTool(spec),
    definition: createRegistryToolDefinition({ backend, projectRoot: '/project' }),
  }
}

const LIST = { ok: true, action: 'list', count: 1, designs: [{ canonical: 'retry-engine', description: '重试编排' }] }

try {
  console.log('\n# schema：来自内核 manifest，四道闸齐全')
  await check('name / kernelTool 一致，description 第一句是"什么时候该调"', () => {
    const { spec, definition } = fakeTool(LIST)
    assert.equal(spec.name, 'coderef_registry')
    assert.equal(spec.kernelTool, 'coderef_registry')
    assert.match(spec.description, /^用户说.*时调用本工具。/)
    assert.equal(definition.name, 'coderef_registry')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')
  })
  await check('parameters 核对 schema，action 枚举四值，additionalProperties:false', () => {
    const { definition } = fakeTool(LIST)
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(definition.parameters.properties.action.enum, ['list', 'add', 'alias', 'delete'])
  })

  console.log('\n# buildArgs：非法值拒绝 + 强制同步')
  await check('合法参数映射：alias 需要 alias+canonical，background=false', () => {
    const mapped = buildRegistryArgs({ action: 'alias', alias: 'retry', canonical: 'retry-engine' }, { projectRoot: '/project' })
    assert.equal(mapped.project_path, '/project')
    assert.equal(mapped.alias, 'retry')
    assert.equal(mapped.canonical, 'retry-engine')
    assert.equal(mapped.background, false)
  })
  await check('非法 action / add 缺 name / alias 缺参数 → 带工具名 TypeError', () => {
    assert.throws(() => buildRegistryArgs({ action: 'update' }, {}), /coderef_registry: action/)
    assert.throws(() => buildRegistryArgs({ action: 'add' }, {}), /coderef_registry: name/)
    assert.throws(() => buildRegistryArgs({ action: 'alias', alias: 'x' }, {}), /coderef_registry: canonical/)
    assert.throws(() => buildRegistryArgs({ alias: 123 }, {}), /coderef_registry: alias/)
  })

  console.log('\n# 正常返回渲染成人话')
  await check('list 正常：渲染成"已知设计 N 项"且含 canonical，不是裸 JSON', async () => {
    const { tool, definition, calls } = fakeTool(LIST)
    const outcome = await tool.call({ action: 'list' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /已知设计 1 项/)
    assert.match(textOf(outcome), /retry-engine/)
    assert.equal(textOf(outcome).startsWith('{'), false)
    assert.equal(calls[0].args.background, false)
    const value = await definition.execute({ action: 'list' })
    assert.match(value.report, /已知设计 1 项/)
  })
  await check('alias 正常：渲染出归一结果，不是裸 JSON', () => {
    const text = textOf(renderRegistry({ ok: true, action: 'alias', alias: 'retry', canonical: 'retry-engine', resolved: 'retry-engine', message: '别名已归一化' }))
    assert.match(text, /retry/)
    assert.match(text, /retry-engine/)
  })
  await check('list 空库：如实说"已知设计库为空"', () => {
    const text = textOf(renderRegistry({ ok: true, action: 'list', count: 0, designs: [] }))
    assert.match(text, /已知设计库为空/)
  })

  console.log('\n# 终态降级：running / 空壳 / 业务拒绝')
  await check('running 结果被断言拒绝', async () => {
    const { tool } = fakeTool({ status: 'running', task_id: 't-reg' })
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /后台运行/)
  })
  await check('alias 缺 resolved：断言拒绝（归一不可确认）', () => {
    const verdict = assertRegistry({ ok: true, action: 'alias', alias: 'x', canonical: 'y' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /resolved/)
  })
  await check('业务拒绝（不可删除预置设计）：诚实降级，不伪装成功', async () => {
    const { tool } = fakeTool({ ok: false, error: '预置设计不可删除' })
    const outcome = await tool.call({ action: 'delete', name: 'seed' })
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /内核返回错误：预置设计不可删除/)
    assert.match(textOf(outcome), /内核返回原文：.*预置设计不可删除/)
  })
} finally {
  // no filesystem side effects
}

console.log(`\n${passed} checks passed`)
