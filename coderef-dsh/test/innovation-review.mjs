/**
 * coderef_innovation_review 声明测试（阶段十三 M1）。真断言：合法排查渲染成人话、
 * 非法参数与 running 终态正确降级；无 API Key 硬阻断只给确定性摘要、不下结论。
 */
import assert from 'node:assert/strict'
import { createKernelTool } from '../src/tools/factory.js'
import {
  innovationReviewToolSpec, createInnovationReviewToolDefinition,
  buildInnovationReviewArgs, assertInnovationReview, renderInnovationReview,
} from '../src/tools/declarations/innovation-review.js'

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
  const spec = innovationReviewToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  return {
    calls, spec,
    tool: createKernelTool(spec),
    definition: createInnovationReviewToolDefinition({ backend, projectRoot: '/project' }),
  }
}

const OK = {
  ok: true, canonical: 'retry-engine',
  subject: { description: '重试编排', adopters: ['a'], signature_count: 3 },
  pipeline: { kg_built: true, modules: 3 },
  wiki: { exists: true },
  llm_available: true,
  judgement: { is_innovation: 'likely', pipeline_matches_wiki: 'consistent' },
  summary: '该设计确属创新 workflow',
}

try {
  console.log('\n# schema：来自内核 manifest，四道闸齐全')
  await check('name / kernelTool 一致，description 第一句是"什么时候该调"', () => {
    const { spec, definition } = fakeTool(OK)
    assert.equal(spec.name, 'coderef_innovation_review')
    assert.equal(spec.kernelTool, 'coderef_innovation_review')
    assert.match(spec.description, /^用户说.*时调用本工具。/)
    assert.match(spec.description, /无 API Key 时硬阻断/)
    assert.equal(definition.name, 'coderef_innovation_review')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')
  })
  await check('parameters 核对 schema，canonical 必填，out_format 三值', () => {
    const { definition } = fakeTool(OK)
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['canonical', 'out_format', 'target'])
    assert.deepEqual(definition.parameters.properties.out_format.enum, ['json', 'text', 'html'])
    assert.ok(definition.parameters.required.includes('canonical'))
  })

  console.log('\n# buildArgs：非法值拒绝 + 强制同步')
  await check('合法参数映射，out_format 默认 json，background=false', () => {
    const mapped = buildInnovationReviewArgs({ canonical: 'retry-engine' }, { projectRoot: '/project' })
    assert.equal(mapped.project_path, '/project')
    assert.equal(mapped.out_format, 'json')
    assert.equal(mapped.background, false)
  })
  await check('canonical 缺失 / target 空串 / out_format 非法 → 带工具名 TypeError', () => {
    assert.throws(() => buildInnovationReviewArgs({}, {}), /coderef_innovation_review: canonical/)
    assert.throws(() => buildInnovationReviewArgs({ canonical: 'x', target: '' }, {}), /coderef_innovation_review: target/)
    assert.throws(() => buildInnovationReviewArgs({ canonical: 'x', out_format: 'pdf' }, {}), /coderef_innovation_review: out_format/)
  })

  console.log('\n# 正常返回渲染成人话')
  await check('正常排查：渲染出主体/管线/AI 意见，不是裸 JSON，标注非事实', async () => {
    const { tool, definition, calls } = fakeTool(OK)
    const outcome = await tool.call({ canonical: 'retry-engine' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /创新排查/)
    assert.match(textOf(outcome), /AI 意见（非确定性事实，仅供参考）/)
    assert.match(textOf(outcome), /不下"必须复刻"指令/)
    assert.equal(textOf(outcome).startsWith('{'), false)
    assert.equal(calls[0].args.background, false)
    const value = await definition.execute({ canonical: 'retry-engine' })
    assert.match(value.report, /创新排查/)
  })

  console.log('\n# 终态降级：running / 缺 judgement / 无 Key 硬阻断')
  await check('running 结果被断言拒绝', async () => {
    const { tool } = fakeTool({ status: 'running', task_id: 't-review' })
    const outcome = await tool.call({ canonical: 'x' })
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /后台运行/)
  })
  await check('声称 LLM 可用却缺 judgement → 断言拒绝', () => {
    const verdict = assertInnovationReview({ ok: true, subject: {}, pipeline: {}, wiki: {}, llm_available: true })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /judgement/)
  })
  await check('无 API Key 硬阻断：给确定性摘要但不下创新/复刻结论', async () => {
    const noKey = {
      ok: false, canonical: 'retry-engine',
      subject: { description: '重试编排', adopters: ['a'], signature_count: 3 },
      pipeline: { kg_built: true }, wiki: {}, llm_available: false,
      error: '未配置有效 API Key',
      summary: '需要 LLM；无 API Key 时硬阻断',
    }
    const { tool } = fakeTool(noKey)
    const outcome = await tool.call({ canonical: 'retry-engine' })
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /内核返回错误：未配置有效 API Key/)
    assert.match(textOf(outcome), /内核返回原文：.*未配置有效 API Key/)
  })
} finally {
  // no filesystem side effects
}

console.log(`\n${passed} checks passed`)
