/**
 * coderef_asset_blueprint 声明测试（阶段十三 M1）。真断言：合法写回渲染成人话、
 * 非法参数与"空补全"（未写回任何确定性字段）正确降级。
 */
import assert from 'node:assert/strict'
import { createKernelTool } from '../src/tools/factory.js'
import {
  assetBlueprintToolSpec, createAssetBlueprintToolDefinition,
  buildAssetBlueprintArgs, assertAssetBlueprint, renderAssetBlueprint,
} from '../src/tools/declarations/asset-blueprint.js'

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
  const spec = assetBlueprintToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  return {
    calls, spec,
    tool: createKernelTool(spec),
    definition: createAssetBlueprintToolDefinition({ backend, projectRoot: '/project' }),
  }
}

const OK = {
  ok: true, canonical: 'retry-engine',
  blueprint: { entry_points: ['src/retry.js'], verified_findings: [{ verdict: 'confirmed' }], notes: '4.4 补全' },
  message: '蓝图已补全',
}

try {
  console.log('\n# schema：来自内核 manifest，四道闸齐全')
  await check('name / kernelTool 一致，description 第一句是"什么时候该调"', () => {
    const { spec, definition } = fakeTool(OK)
    assert.equal(spec.name, 'coderef_asset_blueprint')
    assert.equal(spec.kernelTool, 'coderef_asset_blueprint')
    assert.match(spec.description, /^用户说.*时调用本工具。/)
    assert.equal(definition.name, 'coderef_asset_blueprint')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')
  })
  await check('parameters 核对 schema，canonical 必填，entry_points 为字符串数组', () => {
    const { definition } = fakeTool(OK)
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(Object.keys(definition.parameters.properties).sort(), ['canonical', 'entry_points'])
    assert.ok(definition.parameters.required.includes('canonical'))
    assert.equal(definition.parameters.properties.entry_points.items.type, 'string')
  })

  console.log('\n# buildArgs：非法值拒绝 + 强制同步')
  await check('合法参数映射，entry_points 保序，background=false', () => {
    const mapped = buildAssetBlueprintArgs({ canonical: 'retry-engine', entry_points: ['a', 'b'] }, { projectRoot: '/project' })
    assert.equal(mapped.project_path, '/project')
    assert.deepEqual(mapped.entry_points, ['a', 'b'])
    assert.equal(mapped.background, false)
  })
  await check('canonical 缺失 / entry_points 非字符串数组 → 带工具名 TypeError', () => {
    assert.throws(() => buildAssetBlueprintArgs({}, {}), /coderef_asset_blueprint: canonical/)
    assert.throws(() => buildAssetBlueprintArgs({ canonical: 'x', entry_points: 'a,b' }, {}), /coderef_asset_blueprint: entry_points/)
    assert.throws(() => buildAssetBlueprintArgs({ canonical: 'x', entry_points: [1] }, {}), TypeError)
  })

  console.log('\n# 正常返回渲染成人话')
  await check('正常写回：渲染出入口与核验，不是裸 JSON，说明未臆断 steps', async () => {
    const { tool, definition, calls } = fakeTool(OK)
    const outcome = await tool.call({ canonical: 'retry-engine', entry_points: ['src/retry.js'] })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /蓝图已补全/)
    assert.match(textOf(outcome), /src\/retry\.js/)
    assert.match(textOf(outcome), /未由本工具臆断/)
    assert.equal(textOf(outcome).startsWith('{'), false)
    assert.equal(calls[0].args.background, false)
    const value = await definition.execute({ canonical: 'retry-engine' })
    assert.match(value.report, /蓝图已补全/)
  })

  console.log('\n# 终态降级：running / 空补全 / 未固化')
  await check('running 结果被断言拒绝', async () => {
    const { tool } = fakeTool({ status: 'running', task_id: 't-blue' })
    const outcome = await tool.call({ canonical: 'x' })
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /后台运行/)
  })
  await check('blueprint 的 entry_points/verified_findings 均空 → 拒绝"空补全"', () => {
    const verdict = assertAssetBlueprint({ ok: true, canonical: 'x', blueprint: {} })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /没有写入任何确定性字段/)
  })
  await check('资产未固化 ok:false：诚实说"蓝图未补全"', async () => {
    const { tool } = fakeTool({ ok: false, canonical: 'ghost', message: '资产「ghost」尚未固化' })
    const outcome = await tool.call({ canonical: 'ghost' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /蓝图未补全.*尚未固化/)
  })
} finally {
  // no filesystem side effects
}

console.log(`\n${passed} checks passed`)
