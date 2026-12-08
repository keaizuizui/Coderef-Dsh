/**
 * coderef_innovation 声明测试（阶段十三 M1）。真断言：合法返回渲染成人话、
 * 非法参数与 running 终态正确降级。零新依赖。
 */
import assert from 'node:assert/strict'
import { createKernelTool } from '../src/tools/factory.js'
import {
  innovationToolSpec, createInnovationToolDefinition,
  buildInnovationArgs, assertInnovation, renderInnovation,
} from '../src/tools/declarations/innovation.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }
const textOf = value => (Array.isArray(value) ? value : (value?.content ?? [])).map(block => block.text ?? '').join('\n')

function fakeTool(answer, builder = innovationToolSpec) {
  const calls = []
  const backend = {
    available: true,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
  const spec = builder({ backend, projectRoot: '/project', timeoutMs: 1000 })
  return { calls, spec, tool: createKernelTool(spec), definition: createInnovationToolDefinition({ backend, projectRoot: '/project' }) }
}

const OK = {
  ok: true,
  project_path: '/project',
  total_workflows: 2,
  workflows: [{ name: 'a' }, { name: 'b' }],
  designs: [{ canonical: 'retry-engine', adoption_count: 2, description: '重试编排' }],
  gaps: [{ type: 'validation', severity: 'medium', detail: '校验设计无人跟进' }],
}

try {
  console.log('\n# schema：来自内核 manifest，四道闸齐全')
  await check('name / kernelTool 一致，description 第一句是"什么时候该调"', () => {
    const { spec, definition } = fakeTool(OK)
    assert.equal(spec.name, 'coderef_innovation')
    assert.equal(spec.kernelTool, 'coderef_innovation')
    assert.match(spec.description, /^用户说.*时调用本工具。/)
    assert.equal(definition.name, 'coderef_innovation')
    assert.equal(typeof spec.buildArgs, 'function')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')
  })
  await check('parameters 核对 schema，additionalProperties:false', () => {
    const { definition } = fakeTool(OK)
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['intent', 'min_adoption'])
  })

  console.log('\n# buildArgs：非法值拒绝 + 强制同步')
  await check('合法参数映射，background=false，带项目根', () => {
    const mapped = buildInnovationArgs({ intent: 'retry', min_adoption: 0.5 }, { projectRoot: '/project' })
    assert.equal(mapped.project_path, '/project')
    assert.equal(mapped.intent, 'retry')
    assert.equal(mapped.min_adoption, 0.5)
    assert.equal(mapped.background, false)
  })
  await check('非法 min_adoption / intent 抛带工具名的 TypeError', () => {
    assert.throws(() => buildInnovationArgs({ min_adoption: 2 }, {}), /coderef_innovation: min_adoption/)
    assert.throws(() => buildInnovationArgs({ min_adoption: '0.5' }, {}), TypeError)
    assert.throws(() => buildInnovationArgs({ intent: 123 }, {}), /coderef_innovation: intent/)
  })

  console.log('\n# 正常返回渲染成人话')
  await check('正常结果：isError=false，文本是人话且带设计名，不是裸 JSON', async () => {
    const { tool, definition, calls } = fakeTool(OK)
    const outcome = await tool.call({ intent: 'retry' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /创新识别/)
    assert.match(textOf(outcome), /retry-engine/)
    assert.equal(textOf(outcome).startsWith('{'), false)
    assert.match(outcome.summary, /识别 2 个 workflow/)
    assert.equal(calls[0].args.background, false)
    const value = await definition.execute({})
    assert.match(value.report, /创新识别/)
  })
  await check('零 workflow：渲染成"未识别"，不杜撰成功结论', () => {
    const text = textOf(renderInnovation({ ok: true, total_workflows: 0, workflows: [], designs: [], gaps: [] }))
    assert.match(text, /未识别到任何 workflow/)
    assert.doesNotMatch(text, /识别到 \d+ 项设计/)
  })

  console.log('\n# 终态降级：running / 空壳 / 内核报错')
  await check('running 结果被断言拒绝，不当结论', async () => {
    const { tool } = fakeTool({ status: 'running', task_id: 't-1' })
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /后台运行/)
  })
  await check('缺少 workflows 的空壳成功体被拒绝', () => {
    const verdict = assertInnovation({ ok: true, total_workflows: 0 })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /workflows/)
  })
  await check('内核报错体被渲染为"未执行"，不给结论', async () => {
    const { tool } = fakeTool({ status: 'error', error: '内核未就绪' })
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /内核返回错误：内核未就绪/)
    assert.match(textOf(outcome), /内核返回原文：.*内核未就绪/)
  })
} finally {
  // no filesystem side effects
}

console.log(`\n${passed} checks passed`)
