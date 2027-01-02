/**
 * F4 回植：coderef_operation_memory 从 recover-only 放开到只读子集
 * （recover 默认 / query / find / status / export），sync 与 setup_* 仍拒绝。
 *
 * 返回体形状来自内核源码（core/dream_memory.py:146-195 / 197-220 / 222-261 /
 * 326-375；core/handlers_engine.py:78-123 统一覆盖 tool/project_path）。
 * 全部用 fake backend + 生产 spec，不冒充真内核。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import { KERNEL_TOOL_SPECS } from '../src/tools/registry.js'
import { operationMemoryToolSpec } from '../src/tools/declarations/operation-memory.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

function fakeBackend(makeAnswer) {
  const calls = []
  return {
    calls,
    available: true,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return typeof makeAnswer === 'function' ? makeAnswer(name, args) : makeAnswer
    },
  }
}

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')
const ROOT = '/project'

const RECOVER_OK = {
  status: 'ok',
  tool: 'coderef_operation_memory',
  source: 'dream',
  project_path: ROOT,
  last_sync: '2027-01-01T00:00:00',
  env_tools: [{ name: 'git', path: '/usr/bin/git', location: 'env', note: '' }],
  resources: { env_tool: 1 },
  hint: '工具位置以 env_tools 为准',
}

async function main() {
  console.log('\n# 声明面：只读子集 + 拒绝写动作')
  const spec = operationMemoryToolSpec({ backend: fakeBackend(RECOVER_OK), projectRoot: ROOT })

  await check('生产声明注册在 KERNEL_TOOL_SPECS 内且 schema 只开放只读 action 枚举', () => {
    const built = KERNEL_TOOL_SPECS.map(build => build({ backend: fakeBackend(RECOVER_OK), projectRoot: ROOT }))
      .filter(item => item.name === 'coderef_operation_memory')
    assert.equal(built.length, 1)
    const props = spec.parameters.properties
    assert.equal(spec.parameters.additionalProperties, false)
    assert.deepEqual(props.action.enum, ['recover', 'query', 'find', 'status', 'export'])
    assert.deepEqual(Object.keys(props).sort(), ['action', 'keyword', 'limit', 'name', 'output_path', 'query_type'])
    for (const forbidden of ['sync', 'setup_status', 'setup_install', 'setup_upgrade', 'setup_uninstall']) {
      assert.equal(JSON.stringify(props).includes(forbidden), false, `${forbidden} 不应出现在声明里`)
    }
    assert.deepEqual(props.query_type.enum, ['all', 'resource', 'tool', 'doc', 'decision', 'convention', 'pitfall'])
  })

  await check('默认（不传 action）仍是 recover，limit 缺省 8', async () => {
    const backend = fakeBackend(RECOVER_OK)
    const tool = createKernelTool(operationMemoryToolSpec({ backend, projectRoot: ROOT }))
    const outcome = await tool.call({})
    assert.equal(outcome.isError, false)
    assert.deepEqual(backend.calls[0].args, { action: 'recover', limit: 8, project_path: ROOT })
    assert.match(textOf(outcome), /^\[操作记忆\] 环境事实（1 项，确定性扫描）/)
  })

  await check('只读 action=query：透传 query_type/keyword/limit 并渲染命中列表', async () => {
    const answer = {
      status: 'ok', tool: 'coderef_operation_memory', source: 'dream', query_type: 'decision',
      keyword: '缓存', total: 2,
      results: [
        { id: 'n1', category: 'decision', summary: '缓存用 sqlite 落盘', name: '' },
        { path: 'src/cache.js', name: 'cache', category: 'tool' },
      ],
    }
    const backend = fakeBackend(answer)
    const tool = createKernelTool(operationMemoryToolSpec({ backend, projectRoot: ROOT }))
    const outcome = await tool.call({ action: 'query', query_type: 'decision', keyword: '缓存', limit: 5 })
    assert.equal(outcome.isError, false)
    assert.deepEqual(backend.calls[0].args, {
      action: 'query', project_path: ROOT, query_type: 'decision', keyword: '缓存', limit: 5,
    })
    const text = textOf(outcome)
    assert.match(text, /\[操作记忆\] 检索（类型 decision，关键词「缓存」）：命中 2 条/)
    assert.match(text, /缓存用 sqlite 落盘/)
    assert.match(text, /\[tool\] cache：src\/cache\.js/)
  })

  await check('query 0 命中是诚实结论（不是错误，也不说成没问题）', async () => {
    const answer = {
      status: 'ok', tool: 'coderef_operation_memory', source: 'dream', query_type: 'all',
      keyword: '不存在', total: 0, results: [],
    }
    const tool = createKernelTool(operationMemoryToolSpec({ backend: fakeBackend(answer), projectRoot: ROOT }))
    const outcome = await tool.call({ action: 'query', keyword: '不存在' })
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /没有命中。0 命中只代表当前索引与检索条件下没有匹配/)
  })

  await check('action=find：透传 name，缺 name 在参数映射阶段拒绝且不调内核', async () => {
    const backend = fakeBackend((name, args) => ({
      status: 'ok', tool: 'coderef_operation_memory', name: args.name, total: 1,
      results: [{ name: 'jest', path: 'node_modules/.bin/jest', category: 'tool', side: 'project' }],
    }))
    const tool = createKernelTool(operationMemoryToolSpec({ backend, projectRoot: ROOT }))
    const ok = await tool.call({ action: 'find', name: 'jest', limit: 3 })
    assert.equal(ok.isError, false)
    assert.deepEqual(backend.calls[0].args, { action: 'find', project_path: ROOT, name: 'jest', limit: 3 })
    assert.match(textOf(ok), /\[操作记忆\] 定位「jest」：命中 1 项/)
    assert.match(textOf(ok), /jest：node_modules\/\.bin\/jest/)
    const before = backend.calls.length
    const bad = await tool.call({ action: 'find' })
    assert.equal(bad.isError, true)
    assert.match(textOf(bad), /action=find 需要非空 name/)
    assert.equal(backend.calls.length, before)
  })

  await check('action=status：渲染健康计数与待确认项；未建立时如实拒绝', async () => {
    const answer = {
      status: 'ok', tool: 'coderef_operation_memory', source: 'dream',
      last_sync: '2027-01-01T00:00:00', index_missing: false,
      resource_counts: { env_tool: 2, tool: 1, doc: 0 },
      covered_categories: ['env_tool', 'tool'],
      knowledge_counts: { decision: 3, convention: 1, pitfall: 2 },
      pending_human: 4,
      dream_notes: { total: 7, active: 6, by_status: { verified: 5, hypothesis: 1, rejected: 1 } },
      index_path: '/project/.coderef/dream/memory_index.json',
    }
    const backend = fakeBackend(answer)
    const tool = createKernelTool(operationMemoryToolSpec({ backend, projectRoot: ROOT }))
    const outcome = await tool.call({ action: 'status' })
    assert.equal(outcome.isError, false)
    assert.equal(backend.calls[0].args.action, 'status')
    const text = textOf(outcome)
    assert.match(text, /\[操作记忆\] 记忆健康状态/)
    assert.match(text, /环境资源：env_tool=2、tool=1/)
    assert.match(text, /知识条目：decision=3、convention=1、pitfall=2/)
    assert.match(text, /待人工确认：4 项/)
    assert.match(text, /梦笔记：共 7 条，活跃 6 条（verified=5 \/ hypothesis=1 \/ rejected=1）/)

    const missing = createKernelTool(operationMemoryToolSpec({
      backend: fakeBackend({ status: 'error', message: '梦记忆尚未建立，请先调用 coderef_operation_memory(action=sync)' }),
      projectRoot: ROOT,
    }))
    const err = await missing.call({ action: 'status' })
    assert.equal(err.isError, true)
    assert.match(textOf(err), /梦记忆尚未建立/)
  })

  await check('action=export：透传 output_path 并渲染导出路径与字符数', async () => {
    const backend = fakeBackend({ status: 'ok', tool: 'coderef_operation_memory', output_path: '/project/.coderef/dream/MEMORY.md', chars: 1234, notes: 5 })
    const tool = createKernelTool(operationMemoryToolSpec({ backend, projectRoot: ROOT }))
    const outcome = await tool.call({ action: 'export' })
    assert.equal(outcome.isError, false)
    assert.equal(backend.calls[0].args.action, 'export')
    assert.equal(backend.calls[0].args.output_path, undefined)
    const text = textOf(outcome)
    assert.match(text, /\[操作记忆\] 已导出 Markdown：\/project\/\.coderef\/dream\/MEMORY\.md（1234 字符，含笔记 5 条）/)

    const exportBackend = fakeBackend({ status: 'ok', tool: 'coderef_operation_memory', output_path: '/tmp/x.md', chars: 10, notes: 1 })
    await createKernelTool(operationMemoryToolSpec({ backend: exportBackend, projectRoot: ROOT })).call({ action: 'export', output_path: '/tmp/x.md' })
    assert.equal(exportBackend.calls[0].args.output_path, '/tmp/x.md')
  })

  await check('sync / setup_* 一律拒绝（不触达内核）', async () => {
    const backend = fakeBackend(RECOVER_OK)
    const tool = createKernelTool(operationMemoryToolSpec({ backend, projectRoot: ROOT }))
    for (const action of ['sync', 'setup_status', 'setup_install', 'setup_upgrade', 'setup_uninstall', 'weird']) {
      const outcome = await tool.call({ action })
      assert.equal(outcome.isError, true, `${action} 必须被拒`)
      assert.match(textOf(outcome), /action 必须是 recover \/ query \/ find \/ status \/ export 之一/)
    }
    assert.equal(backend.calls.length, 0, '被拒的 action 不得调用内核')
  })

  await check('render 单独调用遇到非对象/未知形状不抛错且沿用旧降级文案', () => {
    assert.equal(spec.render(null)[0].text, '这次没有可展示的操作记忆。')
    assert.equal(spec.render({ status: 'ok', tool: 'coderef_operation_memory' })[0].text, '这次没有可展示的操作记忆。')
    assert.match(spec.render({ status: 'error', message: 'limit 必须大于 0' })[0].text, /操作记忆未执行：limit 必须大于 0。/)
  })

  console.log(`\n${passed} checks passed`)
}

main().catch(error => {
  console.error(`FAIL: ${String(error?.stack ?? error)}`)
  process.exitCode = 1
})
