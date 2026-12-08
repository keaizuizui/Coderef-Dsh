/**
 * coderef_asset 声明测试（阶段十三 M1）。
 *
 * 重点证明本族最容易接坏的一点：内核在"零资产"时仍返回 ok:true + count:0 +
 * assets:[]，声明必须显式写"无资产/不可评"，绝不静默返回空列表。
 */
import assert from 'node:assert/strict'
import { createKernelTool } from '../src/tools/factory.js'
import {
  assetToolSpec, createAssetToolDefinition,
  buildAssetArgs, assertAsset, renderAsset,
} from '../src/tools/declarations/asset.js'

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
  const spec = assetToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  return {
    calls,
    spec,
    tool: createKernelTool(spec),
    definition: createAssetToolDefinition({ backend, projectRoot: '/project' }),
  }
}

const LIST_WITH_DATA = {
  ok: true, action: 'list', count: 1,
  assets: [{ canonical: 'retry-engine', description: '重试编排', adoption_count: 2 }],
}
const LIST_EMPTY = { ok: true, action: 'list', count: 0, assets: [] }

try {
  console.log('\n# schema：来自内核 manifest，四道闸齐全')
  await check('name / kernelTool 一致，description 第一句是"什么时候该调"', () => {
    const { spec, definition } = fakeTool(LIST_WITH_DATA)
    assert.equal(spec.name, 'coderef_asset')
    assert.equal(spec.kernelTool, 'coderef_asset')
    assert.match(spec.description, /^用户说.*时调用本工具。/)
    assert.match(spec.description, /无资产\/不可评/)
    assert.equal(definition.name, 'coderef_asset')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')
  })
  await check('parameters 核对 schema，action 枚举恰为四值，additionalProperties:false', () => {
    const { definition } = fakeTool(LIST_WITH_DATA)
    assert.equal(definition.parameters.additionalProperties, false)
    assert.deepEqual(definition.parameters.properties.action.enum, ['list', 'get', 'export', 'commit'])
    assert.ok(definition.parameters.properties.blueprint)
  })

  console.log('\n# buildArgs：非法值拒绝 + 强制同步')
  await check('合法参数映射，action 默认 list，background=false', () => {
    const mapped = buildAssetArgs({ canonical: 'retry-engine', action: 'commit' }, { projectRoot: '/project' })
    assert.equal(mapped.project_path, '/project')
    assert.equal(mapped.action, 'commit')
    assert.equal(mapped.background, false)
    assert.equal(buildAssetArgs({}, { projectRoot: '/p' }).action, 'list')
  })
  await check('非法 action / get 缺 canonical / blueprint 非对象 → 带工具名 TypeError', () => {
    assert.throws(() => buildAssetArgs({ action: 'destroy' }, {}), /coderef_asset: action/)
    assert.throws(() => buildAssetArgs({ action: 'get' }, {}), /coderef_asset: action=get.*canonical/)
    assert.throws(() => buildAssetArgs({ action: 'commit' }, {}), /coderef_asset: action=commit.*canonical/)
    assert.throws(() => buildAssetArgs({ blueprint: [] }, {}), /coderef_asset: blueprint/)
  })

  console.log('\n# 零数据闸门：无资产必须显式写"无资产/不可评"')
  await check('list 零资产：断言通过但摘要点明"无资产"，渲染显式写"无资产/不可评"', async () => {
    const verdict = assertAsset(LIST_EMPTY)
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /无资产\/不可评/)
    const { tool, definition } = fakeTool(LIST_EMPTY)
    const outcome = await tool.call({ action: 'list' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /无资产\/不可评/)
    const value = await definition.execute({ action: 'list' })
    assert.match(value.report, /无资产\/不可评/)
  })
  await check('get 资产不存在：found:false 明确写"无资产/不可评"，不静默返回空', () => {
    const text = textOf(renderAsset({ ok: false, action: 'get', canonical: 'ghost', found: false, asset: null, message: '资产「ghost」不存在' }))
    assert.match(text, /无资产\/不可评/)
    assert.match(text, /ghost/)
  })
  await check('export 零资产同样显式写"无资产/不可评"', () => {
    const text = textOf(renderAsset({ ok: true, action: 'export', count: 0, assets: [] }))
    assert.match(text, /无资产\/不可评/)
  })
  await check('commit 被防污染拒绝：写"不可评"，不伪装成已固化', () => {
    const text = textOf(renderAsset({ ok: false, action: 'commit', canonical: 'retry-engine', adoption_count: 1, solidified: false, message: '拒绝固化（防污染）' }))
    assert.match(text, /不可评/)
    assert.match(text, /防污染/)
  })

  console.log('\n# 正常返回渲染成人话')
  await check('有资产时：文本是人话且列出 canonical，不是裸 JSON', async () => {
    const { tool, calls } = fakeTool(LIST_WITH_DATA)
    const outcome = await tool.call({ action: 'list' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /已固化资产 1 项/)
    assert.match(textOf(outcome), /retry-engine/)
    assert.equal(textOf(outcome).startsWith('{'), false)
    assert.equal(calls[0].args.background, false)
  })

  console.log('\n# 终态降级：running / 计数矛盾')
  await check('running 结果被断言拒绝', async () => {
    const { tool } = fakeTool({ status: 'running', task_id: 't-asset' })
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /后台运行/)
  })
  await check('count 与 assets 条数不一致被拒绝（空壳不可信）', () => {
    const verdict = assertAsset({ ok: true, action: 'list', count: 5, assets: [] })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /不一致/)
  })
} finally {
  // no filesystem side effects
}

console.log(`\n${passed} checks passed`)
