/**
 * 能力对齐回补：coderef_query / coderef_memory / coderef_dream 的声明面。
 *
 * 这三个工具在 6.X 曾被整体移出工具面，模型侧因此没有图谱查询、语义记忆
 * 检索与梦的草稿/评估入口。
 *
 * 两类用例，界限写死在这里，别再混用：
 *   A. 声明契约（显式 mock）：参数映射、内容断言、渲染、只读边界。
 *      stats / relations / call_graph 的 mock 直接读
 *      `test/fixtures/kernel-answers.json`——那是从真内核 core.mcp_server
 *      捕获的返回体，不是手写的理想形状。旧 fixture 自造 query_type /
 *      type_counts / from-to，把「内核不回显 query_type」这个真问题盖住了。
 *   B. 真集成（需内核）：建真图谱，经工厂 call() 打真内核，核对 stats 与
 *      调用边的模型可见文本。缺内核时如实 skipped，不算 PASS。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'kernel-answers.json'), 'utf8'))

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
const checkAsync = async (label, fn) => {
  await fn()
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

check('KERNEL_TOOL_SPECS 60 条，业务画布与架构身份各一条', () => {
  assert.equal(KERNEL_TOOL_SPECS.length, 60)
  const specs = KERNEL_TOOL_SPECS.map(buildSpec => buildSpec({ backend: { call: async () => ({}) }, projectRoot: '/project' }))
  for (const name of ['coderef_query', 'coderef_memory', 'coderef_dream', 'coderef_canvas_board']) {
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

console.log('\n# coderef_query（声明契约，mock = 真内核捕获体）')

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

check('缺必填参数显式报错，不把空查询的 0 命中当结论', async () => {
  const { backend, tool } = build(queryToolSpec, { nodes: [], total: 0 })
  for (const [queryType, missing] of [['callers', /func_name/], ['impact', /file_path/], ['relations', /node_id/], ['search', /keyword/]]) {
    const outcome = await tool.call({ query_type: queryType })
    assert.equal(outcome.isError, true, `${queryType} 缺参必须报错`)
    assert.match(outcome.error.message, missing)
    assert.match(outcome.error.message, /0 命中/)
  }
  assert.equal(backend.calls.length, 0, '缺参不该发出内核调用')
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

check('真内核 stats 没有 query_type：按形状识别并渲染 node_types/edge_types', () => {
  const stats = FIXTURE.query_stats
  // 这条断言就是 P0-1 的回归闸：真内核不回显 query_type，任何靠它分派
  // 的实现都会把 stats 判成「缺少 nodes 数组」。
  assert.equal('query_type' in stats, false, '真内核 stats 返回体不含 query_type')
  assert.equal(assertQueryResult(stats).ok, true)
  const text = shapeQueryResult(stats)
  assert.match(text, new RegExp(`${stats.node_count} 节点 / ${stats.edge_count} 边`))
  assert.match(text, /function=2/)
  assert.match(text, /CALLS=1/)
  assert.equal(assertQueryResult({ query_type: 'stats', node_count: 2 }).ok, false, '缺 edge_count 不能当统计')
})

check('relations/call_graph 的边按 source/target 渲染，不被静默丢弃', () => {
  assert.equal(assertQueryResult({ query_type: 'relations', nodes: [], total: 0 }).ok, false)
  const relations = FIXTURE.query_relations
  assert.equal('query_type' in relations, false, '真内核 query 返回体不含 query_type')
  assert.ok(relations.edges.length > 0, 'fixture 必须带真边')
  assert.equal(assertQueryResult(relations).ok, true)
  const text = shapeQueryResult(relations)
  assert.match(text, /\[function\] run — /)
  assert.match(text, /func:pkg\/app:run → func:pkg\/util:helper（CALLS）/)

  const callGraph = FIXTURE.query_call_graph
  const graphText = shapeQueryResult(callGraph)
  assert.match(graphText, /func:pkg\/app:run → func:pkg\/util:helper（CALLS）/)
})

check('query_type 前置在 buildArgs 校验（不经工厂也不漏）', () => {
  const backend = fakeBackend({ nodes: [], total: 0 })
  const spec = queryToolSpec({ backend, projectRoot: '/project' })
  assert.throws(() => spec.buildArgs({}, { projectRoot: '/project' }), /query_type 必须是/)
})

console.log('\n# coderef_memory（声明契约，mock = 真内核捕获体）')

check('只暴露 query/quality/status 三个只读动作，不含 sync', () => {
  assert.deepEqual([...MEMORY_ACTIONS], ['query', 'quality', 'status'])
  assert.equal(MEMORY_QUERY_TYPES.includes('semantic'), true)
  const backend = fakeBackend({ results: [], total: 0, status: 'ok' })
  const spec = memoryToolSpec({ backend, projectRoot: '/project' })
  assert.deepEqual(spec.parameters.properties.action.enum, ['query', 'quality', 'status'])
})

check('R11：status 同步调用内核，断言认内核真实形状，渲染覆盖度/置信度/盲区且不吐整页 HTML', async () => {
  const statusAnswer = {
    status: 'ok',
    project_path: '/project',
    tool: 'coderef_memory',
    coverage: 62.5,
    confidence_map: { 'src/a': 'high', 'src/b': 'medium', 'src/c': 'low' },
    blindspots: [
      { category: 'dynamic', category_label: '动态调用', item: 'src/c/factory.py', detail: 'getattr 动态派发未见调用边', risk_level: 'medium' },
    ],
    dashboard_path: '/tmp/coderef-report/memory_cognitive_map_abc.html',
    html: '<!DOCTYPE html><html><body>整页认知地图</body></html>',
  }
  const { backend, tool } = build(memoryToolSpec, statusAnswer)
  const outcome = await tool.call({ action: 'status' })
  assert.equal(outcome.isError, false)
  const call = backend.calls[0]
  assert.equal(call.name, 'coderef_memory')
  assert.equal(call.args.action, 'status')
  assert.equal(call.args.background, false)
  assert.equal('auto_fix' in call.args, false)
  const text = outcome.content.map(b => b.text ?? '').join('\n')
  assert.match(text, /认知覆盖度 62\.5%/)
  assert.match(text, /高 1 \/ 中 1 \/ 低 1/)
  assert.match(text, /认知盲区：1 条/)
  assert.match(text, /动态调用\/medium/)
  assert.match(text, /getattr 动态派发未见调用边/)
  assert.match(text, /memory_cognitive_map_abc\.html/)
  assert.doesNotMatch(text, /整页认知地图/, '整页 HTML 不得塞进模型上下文')
  assert.equal(assertMemoryResult(statusAnswer).ok, true)

  // 缺 blindspots / coverage 非数值 → 判否（不把残缺返回当覆盖度结论）
  assert.equal(assertMemoryResult({ status: 'ok', coverage: 50 }).ok, false)
  assert.equal(assertMemoryResult({ status: 'ok', coverage: 'high', blindspots: [] }).ok, false)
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
  assert.equal(spec.buildArgs({ action: 'query', keyword: 'run' }, { projectRoot: '/p' }).background, false)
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

check('结构查询缺必填参数显式报错，不返回「0 条」', () => {
  const backend = fakeBackend({ status: 'ok', results: [], total: 0 })
  const spec = memoryToolSpec({ backend, projectRoot: '/project' })
  for (const queryType of ['semantic', 'search', 'entity', 'callers', 'impact', 'relations', 'call_graph']) {
    assert.throws(
      () => spec.buildArgs({ action: 'query', query_type: queryType }, { projectRoot: '/p' }),
      /缺少必填参数/,
      `${queryType} 缺参必须报错`,
    )
  }
})

check('真内核 stats 没有 results/total：按形状识别，不渲染成 0 条', () => {
  const stats = FIXTURE.memory_stats
  assert.equal('results' in stats, false, '真内核 memory stats 没有 results')
  assert.equal(assertMemoryResult(stats).ok, true)
  const text = shapeMemoryResult(stats)
  assert.match(text, new RegExp(`记忆图谱：${stats.node_count} 节点 / ${stats.edge_count} 边`))
  assert.match(text, /function=2/)
})

check('memory 的 relations/call_graph 边也进模型可见文本', () => {
  const callGraph = FIXTURE.memory_call_graph
  assert.ok(callGraph.edges.length > 0, 'fixture 必须带真边')
  const text = shapeMemoryResult(callGraph)
  assert.match(text, /func:pkg\/app:run → func:pkg\/util:helper（CALLS）/)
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
  assert.equal(spec.buildArgs({ action: 'query', keyword: 'x', limit: 9999 }, { projectRoot: '/p' }).limit, 50)
  assert.equal(spec.buildArgs({ action: 'query', keyword: 'x', limit: 0 }, { projectRoot: '/p' }).limit, 10)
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

console.log('\n# 真内核集成（缺内核则 skipped，不算 PASS）')
{
  const { resolveKernelPython } = await import('./helpers/kernel-python.mjs')
  const python = resolveKernelPython({ repoRoot: REPO }).python
  const home = process.env.CODEREF_HOME ?? join(REPO, 'mods', 'coderef-ai')
  if (!python || !existsSync(join(home, 'core', 'mcp_server.py'))) {
    console.log(`  --  skipped: kernel not installed (${python ?? '请设置 CODEREF_PYTHON'})`)
  } else {
    const { createBackend } = await import('../src/backend/client.js')
    const { createGraphKeeper } = await import('../src/graph/keeper.js')
    const quiet = { info() {}, warn() {}, error() {}, debug() {} }
    const backend = createBackend({
      command: python,
      args: ['-m', 'core.mcp_server'],
      cwd: home,
      env: { CODEREF_TOOL_PROFILE: 'full', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      timeoutMs: 300_000,
    })
    const root = mkdtempSync(join(tmpdir(), 'coderef-parity-real-'))
    mkdirSync(join(root, 'pkg'), { recursive: true })
    writeFileSync(join(root, 'pkg', 'util.py'), 'def helper(x):\n    return x + 1\n')
    writeFileSync(join(root, 'pkg', 'app.py'), 'from pkg.util import helper\n\n\ndef run():\n    return helper(1)\n')

    const keeper = createGraphKeeper({
      backend,
      projectRoot: () => root,
      log: quiet,
      options: { watch: false, debounceMs: 10, minIntervalMs: 0, deadlineMs: 240_000 },
    })
    const built = await keeper.refresh('parity')
    await checkAsync('真内核建图成功（stats 与边都有真实数据）', async () => {
      assert.equal(built.ok, true, keeper.status().lastError)
      const raw = await backend.call('coderef_query', { project_path: root, query_type: 'stats' }, { timeoutMs: 120_000 })
      assert.ok(raw.node_count > 0 && raw.edge_count > 0, '样例项目应产生节点与边')
    })
    keeper.close()

    const exec = { agent: { session: { id: 'parity' } } }
    const queryTool = createKernelTool(queryToolSpec({ backend, projectRoot: root }))
    const memoryTool = createKernelTool(memoryToolSpec({ backend, projectRoot: root }))

    await checkAsync('coderef_query(stats) 过真内核：不报断言失败，且带类型计数', async () => {
      const raw = await backend.call('coderef_query', { project_path: root, query_type: 'stats' }, { timeoutMs: 120_000 })
      assert.equal('query_type' in raw, false, '内核 stats 仍不回显 query_type（P0-1 的成因）')
      const outcome = await queryTool.call({ query_type: 'stats' }, exec)
      assert.equal(outcome.isError, false, outcome.error?.message)
      const text = textOf(outcome)
      assert.match(text, new RegExp(`${raw.node_count} 节点 / ${raw.edge_count} 边`))
      assert.match(text, /function=\d+/)
    })

    await checkAsync('coderef_query(call_graph) 过真内核：调用边可见', async () => {
      const outcome = await queryTool.call({ query_type: 'call_graph', func_name: 'run' }, exec)
      assert.equal(outcome.isError, false, outcome.error?.message)
      const text = textOf(outcome)
      assert.match(text, /→/)
      assert.match(text, /CALLS/)
    })

    await checkAsync('coderef_memory(stats) 过真内核：不报断言失败', async () => {
      const outcome = await memoryTool.call({ action: 'query', query_type: 'stats' }, exec)
      assert.equal(outcome.isError, false, outcome.error?.message)
      assert.match(textOf(outcome), /记忆图谱：\d+ 节点 \/ \d+ 边/)
    })

    await checkAsync('coderef_memory(call_graph) 过真内核：调用边可见', async () => {
      const outcome = await memoryTool.call({ action: 'query', query_type: 'call_graph', func_name: 'run' }, exec)
      assert.equal(outcome.isError, false, outcome.error?.message)
      assert.match(textOf(outcome), /→[\s\S]*CALLS/)
    })

    await checkAsync('缺必填参数在真内核路径上仍然显式报错', async () => {
      const outcome = await queryTool.call({ query_type: 'callers' }, exec)
      assert.equal(outcome.isError, true)
      assert.match(outcome.error.message, /缺少必填参数 func_name/)
    })

    backend.close()
  }
}

console.log(`\n${passed} checks passed`)
