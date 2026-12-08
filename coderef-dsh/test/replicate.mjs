/**
 * coderef_replicate 声明测试（阶段十三 M1）。真断言：合法铺排渲染成人话、
 * 非法参数与 running 终态正确降级；资产未固化的 ok:false 诚实渲染。
 */
import assert from 'node:assert/strict'
import { createKernelTool } from '../src/tools/factory.js'
import {
  replicateToolSpec, createReplicateToolDefinition,
  buildReplicateArgs, assertReplicate, renderReplicate,
} from '../src/tools/declarations/replicate.js'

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
  const spec = replicateToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  return {
    calls, spec,
    tool: createKernelTool(spec),
    definition: createReplicateToolDefinition({ backend, projectRoot: '/project' }),
  }
}

const OK = {
  ok: true, canonical: 'retry-engine',
  gap_report: { total_modules: 4, adopted_count: 1 },
  steps: ['在入口接入重试引擎'],
  entry_points: ['src/retry.js'],
  verified_findings: [{ verdict: 'confirmed' }],
  blueprint_complete: true,
  message: '铺排完成',
}

try {
  console.log('\n# schema：来自内核 manifest，四道闸齐全')
  await check('name / kernelTool 一致，description 第一句是"什么时候该调"', () => {
    const { spec, definition } = fakeTool(OK)
    assert.equal(spec.name, 'coderef_replicate')
    assert.equal(spec.kernelTool, 'coderef_replicate')
    assert.match(spec.description, /^用户说.*时调用本工具。/)
    assert.equal(definition.name, 'coderef_replicate')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')
  })
  await check('parameters 核对 schema，canonical 必填，additionalProperties:false', () => {
    const { definition } = fakeTool(OK)
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['canonical', 'verify_symbols'])
    assert.ok(definition.parameters.required.includes('canonical'))
  })

  console.log('\n# buildArgs：非法值拒绝 + 强制同步')
  await check('合法参数映射，verify_symbols 默认 true，background=false', () => {
    const mapped = buildReplicateArgs({ canonical: 'retry-engine' }, { projectRoot: '/project' })
    assert.equal(mapped.project_path, '/project')
    assert.equal(mapped.canonical, 'retry-engine')
    assert.equal(mapped.verify_symbols, true)
    assert.equal(mapped.background, false)
  })
  await check('canonical 缺失 / verify_symbols 非布尔 → 带工具名 TypeError', () => {
    assert.throws(() => buildReplicateArgs({}, {}), /coderef_replicate: canonical/)
    assert.throws(() => buildReplicateArgs({ canonical: 'x', verify_symbols: 'false' }, {}), /coderef_replicate: verify_symbols/)
  })

  console.log('\n# 正常返回渲染成人话')
  await check('正常铺排：渲染出缺口/步骤/入口，不是裸 JSON，护栏完整', async () => {
    const { tool, definition, calls } = fakeTool(OK)
    const outcome = await tool.call({ canonical: 'retry-engine' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /复刻铺排/)
    assert.match(textOf(outcome), /src\/retry\.js/)
    assert.match(textOf(outcome), /不自动改代码/)
    assert.equal(textOf(outcome).startsWith('{'), false)
    assert.equal(calls[0].args.background, false)
    const value = await definition.execute({ canonical: 'retry-engine' })
    assert.match(value.report, /复刻铺排/)
  })
  await check('步骤为空：如实说"无可确定性给出的步骤"，不臆造', () => {
    const text = textOf(renderReplicate({ ...OK, steps: [], blueprint_complete: false, blueprint_missing_fields: ['steps'] }))
    assert.match(text, /无可确定性给出的步骤/)
    assert.match(text, /待补全/)
  })

  console.log('\n# 终态降级：running / 空壳 / 未固化')
  await check('running 结果被断言拒绝', async () => {
    const { tool } = fakeTool({ status: 'running', task_id: 't-rep' })
    const outcome = await tool.call({ canonical: 'retry-engine' })
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /后台运行/)
  })
  await check('缺 gap_report 的空壳成功体被拒绝', () => {
    const verdict = assertReplicate({ ok: true, canonical: 'x' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /gap_report/)
  })
  await check('资产未固化 ok:false：诚实说"铺排未执行"，不伪装成缺口报告', async () => {
    const { tool } = fakeTool({ ok: false, canonical: 'ghost', message: '资产「ghost」尚未固化' })
    const outcome = await tool.call({ canonical: 'ghost' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /铺排未执行.*尚未固化/)
  })
} finally {
  // no filesystem side effects
}

console.log(`\n${passed} checks passed`)
