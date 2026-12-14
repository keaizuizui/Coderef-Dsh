/**
 * 能力对齐回补：coderef_query / coderef_memory / coderef_dream 的声明面。
 *
 * 这三个工具在 6.X 曾被整体移出工具面，模型侧因此没有图谱查询、语义记忆
 * 检索与梦的草稿/评估入口。本测试只验声明契约（参数映射、内容断言、渲染、
 * 只读边界），不要求真内核；真内核路径由 tool-contract-matrix 的 M9 覆盖。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import { KERNEL_TOOL_SPECS } from '../src/tools/registry.js'
import { QUERY_TYPES, queryToolSpec, assertQueryResult, shapeQueryResult } from '../src/tools/declarations/query.js'
import {
  MEMORY_ACTIONS,
  MEMORY_QUERY_TYPES,
  memoryToolSpec,
  assertMemoryResult,
  shapeMemoryResult,
} from '../src/tools/declarations/memory.js'
import {
  DREAM_ACTIONS,
  dreamToolSpec,
  assertDreamResult,
  shapeDreamResult,
} from '../src/tools/declarations/dream.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

function fakeBackend(answer) {
  const calls = []
  return {
    calls,
    available: true,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
}

function build(spec, answer) {
  const backend = fakeBackend(answer)
  return { backend, tool: createKernelTool(spec({ backend, projectRoot: '/project' })) }
}

console.log('\n# 注册表：三个只读入口都在，且只出现一次')

check('KERNEL_TOOL_SPECS 从 55 增至 58，三个新入口各一条', () => {
  assert.equal(KERNEL_TOOL_SPECS.length, 58)
  const specs = KERNEL_TOOL_SPECS.map(buildSpec => buildSpec({ backend: { call: async () => ({}) }, projectRoot: '/project' }))
  for (const name of ['coderef_query', 'coderef_memory', 'coderef_dream']) {
    const named = specs.filter(spec => spec.name === name)
    assert.equal(named.length, 1, `${name} 必须恰好一条声明`)
    assert.equal(named[0].kernelTool, name)
    assert.equal(typeof named[0].assert, 'function')
    assert.equal(typeof named[0].render, 'function')
  }
})

check('宿主侧 5 条工具仍不进内核表（口径分离）', () => {
  const names = KERNEL_TOOL_SPECS.map(buildSpec => buildSpec({ backend: { call: async () => ({}) }, projectRoot: '/project' }).name)
  for (const name of ['coderef_metrics_report', 'coderef_metrics_snapshot', 'coderef_retrofit_sign', 'coderef_gov_confirm', 'coderef_asset_chain']) {
    assert.equal(names.includes(name), false, `${name} 是宿主侧工具，不应写进 KERNEL_TOOL_SPECS`)
  }
})

console.log('\n# coderef_query')

check('九种 5.X 查询类型全部保留，project_path 不来自模型', () => {
  assert.deepEqual([...QUERY_TYPES], ['stats', 'entity', 'callers', 'callees', 'impact', 'relations', 'file_entities', 'search', 'call_graph'])
  const { backend, tool } = build(queryToolSpec)
  const spec = tool.spec ?? queryToolSpec({ backend, projectRoot: '/project' })
  assert.equal('project_path' in spec.parameters.properties, false)
  assert.deepEqual(spec.parameters.required, ['query_type'])
  assert.equal(spec.parameters.additionalProperties, false)
  const mapped = spec.buildArgs({ query_type: 'callers', func_name: 'process_order' }, { projectRoot: '/project' })
  assert.deepEqual(mapped, { project_path: '/project', query_type: 'callers', func_name: 'process_order' })
})

check('非法 query_type 在参数映射阶段就拒绝，不发给内核', async () => {
  const { backend, tool } = build(queryToolSpec, { nodes: [], total: 0 })
  const outcome = await tool.call({ query_type: 'drop_table' })
  assert.equal(outcome.isError, true)
  assert.match(outcome.error.message, /query_type 必须是/)
  assert.equal(backend.calls.length, 0, '非法参数不该发出内核调用')
})

check('缺图谱的错误信封被判否，不渲染成 0 结果', () => {
  const verdict = assertQueryResult({ error: '知识图谱不存在，请先运行 coderef_audit/coderef_docs/coderef_architecture' })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /知识图谱不存在/)
  const text = shapeQueryResult({ status: 'error', message: '图谱不存在' })
  assert.match(text, /图谱不存在/)
})

check('callers 的 0 命中是有效答案，但会提示不要读成「项目里没有」', () => {
  const verdict = assertQueryResult({ query_type: 'callers', nodes: [], total: 0, kg_built_at: '2026-12-14 10:00' })
  assert.equal(verdict.ok, true)
  const text = shapeQueryResult({ query_type: 'callers', nodes: [], total: 0, kg_built_at: '2026-12-14 10:00' })
  assert.match(text, /没有命中/)
  assert.match(text, /coderef_flow_verify/)
  assert.match(text, /图谱构建于 2026-12-14 10:00/)
})

check('stats 缺 node_count/edge_count 判否；正常 stats 渲染计数', () => {
  assert.equal(assertQueryResult({ query_type: 'stats', node_count: 2 }).ok, false)
  const stats = {
    query_type: 'stats',
    node_count: 12,
    edge_count: 7,
    type_counts: { function: 9, module: 3 },
    edge_type_counts: { CALLS: 7 },
  }
  assert.equal(assertQueryResult(stats).ok, true)
  const text = shapeQueryResult(stats)
  assert.match(text, /12 节点 \/ 7 边/)
  assert.match(text, /function=9/)
})

check('relations 缺 edges 判否；节点渲染带类型与位置', () => {
  assert.equal(assertQueryResult({ query_type: 'relations', nodes: [], total: 0 }).ok, false)
  const result = {
    query_type: 'relations',
    total: 1,
    nodes: [{ id: 'n1', type: 'function', name: 'run', file_path: 'src/a.js', start_line: 3 }],
    edges: [{ from: 'n0', to: 'n1', type: 'CALLS' }],
  }
  assert.equal(assertQueryResult(result).ok, true)
  const text = shapeQueryResult(result)
  assert.match(text, /\[function\] run — src\/a\.js:3/)
  assert.match(text, /n0 → n1（CALLS）/)
})

check('query_type 前置在 buildArgs 校验（不经工厂也不漏）', () => {
  const backend = fakeBackend({ nodes: [], total: 0 })
  const spec = queryToolSpec({ backend, projectRoot: '/project' })
  assert.throws(() => spec.buildArgs({}, { projectRoot: '/project' }), /query_type 必须是/)
})

console.log('\n# coderef_memory')

check('只暴露 query/quality 两个只读动作，不含 sync', () => {
  assert.deepEqual([...MEMORY_ACTIONS], ['query', 'quality'])
  assert.equal(MEMORY_QUERY_TYPES.includes('semantic'), true)
  const backend = fakeBackend({ results: [], total: 0, status: 'ok' })
  const spec = memoryToolSpec({ backend, projectRoot: '/project' })
  assert.deepEqual(spec.parameters.properties.action.enum, ['query', 'quality'])
})

check('quality 强制 auto_fix=false，模型不能借体检改记忆', async () => {
  const { backend, tool } = build(memoryToolSpec, {
    status: 'ok', findings: [], coverage: { covered: 1, total: 1, ratio: 1 }, summary: 'ok',
  })
  await tool.call({ action: 'quality', auto_fix: true })
  const call = backend.calls[0]
  assert.equal(call.args.action, 'quality')
  assert.equal(call.args.auto_fix, false)
  // 内核默认把重型工具后台化；不显式给 false 会拿到 task_id，断言也就无从判断。
  assert.equal(call.args.background, false)
})

check('query 同样强制同步，拿到可断言的结果而不是 task_id', () => {
  const backend = fakeBackend({ status: 'ok', results: [], total: 0 })
  const spec = memoryToolSpec({ backend, projectRoot: '/project' })
  assert.equal(spec.buildArgs({ action: 'query' }, { projectRoot: '/p' }).background, false)
})

check('relations 把 node_id 映射为内核约定的 keyword', () => {
  const backend = fakeBackend({ status: 'ok', results: [], total: 0 })
  const spec = memoryToolSpec({ backend, projectRoot: '/project' })
  const mapped = spec.buildArgs(
    { action: 'query', query_type: 'relations', node_id: 'n42' },
    { projectRoot: '/project' },
  )
  assert.equal(mapped.keyword, 'n42')
  assert.equal(mapped.query_type, 'relations')
})

check('语义检索缺记忆库时判否；降级会如实说明', () => {
  assert.equal(assertMemoryResult({ status: 'error', message: '记忆库不存在' }).ok, false)
  const result = {
    status: 'ok', query_type: 'semantic', engine: 'keyword', degraded: true,
    total: 1, results: [{ name: 'run', file_path: 'src/a.js', score: 0.8, type: 'function', code: 'function run() {}' }],
  }
  assert.equal(assertMemoryResult(result).ok, true)
  const text = shapeMemoryResult(result)
  assert.match(text, /降级为关键词匹配/)
  assert.match(text, /相关度 0.8/)
})

check('quality 体检渲染覆盖率与发现，并声明不自动修复', () => {
  const result = {
    findings: [{ kind: 'coverage', title: '缺少摘要', detail: 'src/a.js' }],
    coverage: { covered: 3, total: 5, ratio: 0.6 },
    summary: '覆盖率 60%',
  }
  assert.equal(assertMemoryResult({ ...result, action: 'quality' }).ok, true)
  const text = shapeMemoryResult({ ...result, action: 'quality' })
  assert.match(text, /缺少摘要/)
  assert.match(text, /不自动修复/)
})

check('limit 被夹到上限，0/负数回到默认值', () => {
  const backend = fakeBackend({ status: 'ok', results: [], total: 0 })
  const spec = memoryToolSpec({ backend, projectRoot: '/project' })
  assert.equal(spec.buildArgs({ action: 'query', limit: 9999 }, { projectRoot: '/p' }).limit, 50)
  assert.equal(spec.buildArgs({ action: 'query', limit: 0 }, { projectRoot: '/p' }).limit, 10)
})

console.log('\n# coderef_dream')

check('只读动作集合不含 run/seed', () => {
  assert.deepEqual([...DREAM_ACTIONS], ['status', 'read', 'drafts', 'evals'])
  const backend = fakeBackend({ status: 'ok', action: 'status', notes: {} })
  const spec = dreamToolSpec({ backend, projectRoot: '/project' })
  assert.deepEqual(spec.parameters.properties.action.enum, ['status', 'read', 'drafts', 'evals'])
  assert.throws(() => spec.buildArgs({ action: 'run' }, { projectRoot: '/p' }), /不含 run\/seed/)
})

check('status 渲染补梦时机、笔记/草稿/评估数与 LLM 可用性', () => {
  const result = {
    status: 'ok', action: 'status', due: true,
    notes: { total: 5, by_status: { verified: 3, hypothesis: 2 } },
    drafts: { total: 2 }, evals: { total: 1 },
    last_dream_at: '2026-12-14 09:00', last_status: 'ok',
    llm: { available: true },
  }
  assert.equal(assertDreamResult(result).ok, true)
  const text = shapeDreamResult(result)
  assert.match(text, /该补梦/)
  assert.match(text, /5 条（已验证 3 \/ 假设 2）/)
  assert.match(text, /草稿：2 份；评估回放：1 份/)
  assert.match(text, /主 LLM：可用/)
})

check('read 缺 notes 判否；正常笔记带证据', () => {
  assert.equal(assertDreamResult({ status: 'ok', action: 'read' }).ok, false)
  const text = shapeDreamResult({
    status: 'ok', action: 'read',
    notes: [{ status: 'verified', text: '[坑] 改完先跑测试', evidence: ['audit:CHANGE-01'] }],
  })
  assert.match(text, /\[verified\] \[坑\] 改完先跑测试/)
  assert.match(text, /证据：audit:CHANGE-01/)
})

check('drafts 渲染必须保留「待人工确认」，且不含应用动作', () => {
  const result = {
    status: 'ok', action: 'drafts',
    drafts: [{
      draft_id: 'review_draft-1', job: 'review_draft', generated_at: '2026-12-14',
      items: 2, requires_confirmation: true, next_tools: ['coderef_review'],
    }],
    guardrail: '草稿是建议不是结论；应用前必须用户确认。',
  }
  assert.equal(assertDreamResult(result).ok, true)
  const text = shapeDreamResult(result)
  assert.match(text, /2 条建议/)
  assert.match(text, /待人工确认/)
  assert.match(text, /应用前必须用户确认/)
  const spec = dreamToolSpec({ backend: fakeBackend(result), projectRoot: '/project' })
  assert.deepEqual(spec.parameters.properties.action.enum.includes('run'), false)
})

check('evals 缺 evals 判否；正常评估渲染指标与摘要', () => {
  assert.equal(assertDreamResult({ status: 'ok', action: 'evals' }).ok, false)
  const text = shapeDreamResult({
    status: 'ok', action: 'evals',
    evals: [{ eval_id: 'eval-1', generated_at: '2026-12-14', metrics: { notes: 4, rejected: 1 }, summary: '回放完成' }],
  })
  assert.match(text, /notes=4/)
  assert.match(text, /回放完成/)
})

check('非 ok 状态如实判否，不把失败当空结果', () => {
  const verdict = assertDreamResult({ status: 'error', error: '非法 action' })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /非法 action/)
})

console.log(`\n${passed} checks passed`)
