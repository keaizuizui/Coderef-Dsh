/**
 * coderef_prompt_governance 声明测试（阶段十三 M1）。真断言：合法治理编排渲染成人话、
 * 非法参数与 running 终态正确降级；未审计/零资产如实标注，不渲染成"无风险"。
 */
import assert from 'node:assert/strict'
import { createKernelTool } from '../src/tools/factory.js'
import {
  promptGovernanceToolSpec, createPromptGovernanceToolDefinition,
  buildPromptGovernanceArgs, assertPromptGovernance, renderPromptGovernance,
} from '../src/tools/declarations/prompt-governance.js'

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
  const spec = promptGovernanceToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  return {
    calls, spec,
    tool: createKernelTool(spec),
    definition: createPromptGovernanceToolDefinition({ backend, projectRoot: '/project' }),
  }
}

const OVERVIEW = {
  ok: true, action: 'overview',
  assets: [{ name: 'system-prompt', version: 'v2' }], asset_count: 1,
  compliance: { prompt_count: 5, injection_count: 0, consistency_count: 1, findings: [] },
  cross_module: [], cross_module_count: 0,
  summary: '治理总览：1 个 Prompt 资产，合规审计 5 条',
}

try {
  console.log('\n# schema：来自内核 manifest，四道闸齐全')
  await check('name / kernelTool 一致，description 第一句是"什么时候该调"', () => {
    const { spec, definition } = fakeTool(OVERVIEW)
    assert.equal(spec.name, 'coderef_prompt_governance')
    assert.equal(spec.kernelTool, 'coderef_prompt_governance')
    assert.match(spec.description, /^用户说.*时调用本工具。/)
    assert.match(spec.description, /未审计如实标注/)
    assert.equal(definition.name, 'coderef_prompt_governance')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')
  })
  await check('parameters 核对 schema，四个 action 枚举 + asset_action 四值，additionalProperties:false', () => {
    const { definition } = fakeTool(OVERVIEW)
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(definition.parameters.properties.action.enum, ['overview', 'assets', 'audit', 'cross_module'])
    assert.deepEqual(definition.parameters.properties.asset_action.enum, ['list', 'version', 'compare', 'abtest'])
  })

  console.log('\n# buildArgs：非法值拒绝 + 强制同步')
  await check('合法参数映射，action 默认 overview，background=false', () => {
    const mapped = buildPromptGovernanceArgs({}, { projectRoot: '/project' })
    assert.equal(mapped.project_path, '/project')
    assert.equal(mapped.action, 'overview')
    assert.equal(mapped.out_format, 'json')
    assert.equal(mapped.background, false)
  })
  await check('非法 action / out_format / asset_action → 带工具名 TypeError', () => {
    assert.throws(() => buildPromptGovernanceArgs({ action: 'nope' }, {}), /coderef_prompt_governance: action/)
    assert.throws(() => buildPromptGovernanceArgs({ out_format: 'pdf' }, {}), /coderef_prompt_governance: out_format/)
    assert.throws(() => buildPromptGovernanceArgs({ asset_action: 'delete' }, {}), /coderef_prompt_governance: asset_action/)
  })
  await check('version 缺 name/content → 带工具名 TypeError', () => {
    assert.throws(() => buildPromptGovernanceArgs({ asset_action: 'version', name: 'x' }, {}), /coderef_prompt_governance: asset_action=version.*content/)
  })

  console.log('\n# 正常返回渲染成人话')
  await check('overview 正常：渲染出资产/审计数字，不是裸 JSON，护栏完整', async () => {
    const { tool, definition, calls } = fakeTool(OVERVIEW)
    const outcome = await tool.call({ action: 'overview' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /Prompt 治理 · overview/)
    assert.match(textOf(outcome), /资产 1 项/)
    assert.match(textOf(outcome), /未审计不等于无风险/)
    assert.equal(textOf(outcome).startsWith('{'), false)
    assert.equal(calls[0].args.background, false)
    const value = await definition.execute({ action: 'overview' })
    assert.match(value.report, /Prompt 治理 · overview/)
  })
  await check('cross_module 正常：漂移是风险提示，非已发生故障', () => {
    const text = textOf(renderPromptGovernance({
      ok: true, action: 'cross_module', cross_module_count: 1, intra_consistency_count: 0,
      cross_module: [{}], intra_consistency: [], summary: '跨模块一致性关注 1 处',
    }))
    assert.match(text, /跨模块关注 1 处/)
    assert.match(text, /风险提示，非已发生故障/)
  })
  await check('零资产概览：如实说"暂无已登记 Prompt 资产"，不渲染成健康', () => {
    const text = textOf(renderPromptGovernance({
      ok: true, action: 'overview', asset_count: 0, assets: [], cross_module_count: 0,
      compliance: { prompt_count: 0 }, summary: '当前项目暂无已登记的 Prompt 资产',
    }))
    assert.match(text, /暂无已登记的 Prompt 资产/)
  })

  console.log('\n# 终态降级：running / 空壳 / 未知 action')
  await check('running 结果被断言拒绝', async () => {
    const { tool } = fakeTool({ status: 'running', task_id: 't-gov' })
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /后台运行/)
  })
  await check('overview 缺 compliance 的空壳成功体被拒绝', () => {
    const verdict = assertPromptGovernance({ ok: true, action: 'overview', summary: '总览' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /compliance/)
  })
  await check('未知 action 的 ok:false：诚实降级，不伪装成总览', async () => {
    const { tool } = fakeTool({ ok: false, action: 'nope', error: '未知 action: nope' })
    const outcome = await tool.call({ action: 'overview' })
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /内核返回错误：未知 action: nope/)
    assert.match(textOf(outcome), /内核返回原文：.*未知 action/)
  })
} finally {
  // no filesystem side effects
}

console.log(`\n${passed} checks passed`)
