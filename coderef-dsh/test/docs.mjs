/**
 * 阶段十三 M6：`coderef_docs` 声明测试（终态闸）。
 *
 * patch 0006 已修早报（pr_stages.py / wiki_generator.py 的 3/3 → 2/3，
 * pipeline_runner.py 在 _wiki() 完成后补真 3/3）。所以这里**信任终态**：
 * 只认 completed / partial_failed / error，running + 3/3 不再出现，但仍拒绝 running。
 *
 * 零新依赖；全部真断言。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import {
  docsToolSpec,
  createDocsToolDefinition,
  assertDocsResult,
  shapeDocs,
  DOCS_TERMINAL_STATUSES,
} from '../src/tools/declarations/docs.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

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

function tool(answer, options = {}) {
  const backend = fakeBackend(answer)
  const spec = docsToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000, ...options })
  const { definition, call } = createKernelTool(spec)
  return { backend, spec, definition, call }
}

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

const completed = {
  status: 'completed',
  tool: 'coderef_docs',
  project_path: '/project',
  task_id: 'docs-abc12345',
  report: '文档探查报告',
  errors: [],
  wiki: {
    output_dir: '/project/docs/wiki',
    documents: ['README.md', 'ARCHITECTURE.md', 'MODULES/core.md'],
    module_count: 3,
  },
}

try {
  console.log('\n# 1. 声明面：什么时候该调 + 四道闸齐备')
  await check('name/kernelTool 正确，description 第一句写清"什么时候该调"', () => {
    const t = tool(completed)
    assert.equal(t.spec.name, 'coderef_docs')
    assert.equal(t.spec.kernelTool, 'coderef_docs')
    assert.match(t.spec.description, /用户要.*生成文档.*时调用本工具/)
    const definition = createDocsToolDefinition({ backend: t.backend, projectRoot: '/project' })
    assert.equal(definition.name, 'coderef_docs')
    assert.match(definition.description, /时调用本工具/)
  })
  await check('终态枚举含 docs 实际终态（含 cancelled/timeout），不含 running', () => {
    assert.deepEqual([...DOCS_TERMINAL_STATUSES], ['completed', 'partial_failed', 'error', 'cancelled', 'timeout'])
    assert.equal(DOCS_TERMINAL_STATUSES.includes('running'), false)
  })

  console.log('\n# 2. buildArgs：内核一律后台任务启动，映射项目根；显式后台用 schema 字段')
  await check('内核调用始终 background:true（声明层自己轮询），schema 暴露 background/wait', async () => {
    const t = tool(completed)
    await t.call({ path: '/x', wiki_style: 'tutorial', mode: 'full' })
    const { name, args } = t.backend.calls[0]
    assert.equal(name, 'coderef_docs')
    assert.equal(args.background, true, '一律以后台任务启动，长请求不悬着')
    assert.equal(args.project_path, '/x')
    assert.equal(args.wiki_style, 'tutorial')
    assert.equal(args.mode, 'full')
    assert.equal('wait' in args, false, '不把 wait 传进内核（由声明层轮询）')
    assert.equal('background' in t.spec.parameters.properties, true, 'schema 应暴露 background')
    assert.equal('wait' in t.spec.parameters.properties, true, 'schema 应暴露 wait')
  })

  console.log('\n# 3. assert：只放行终态，拒绝 running / 静默空')
  await check('completed + 文档清单被接受，summary 带篇数', () => {
    const verdict = assertDocsResult(completed)
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /3 篇/)
  })
  await check('终态正确渲染成人话（含篇数、输出目录、下一步 doc_read）', async () => {
    const t = tool(completed)
    const outcome = await t.call({})
    assert.equal(outcome.isError, false)
    const text = textOf(outcome)
    assert.match(text, /Wiki 生成状态：completed/)
    assert.match(text, /已生成 3 篇文档/)
    assert.match(text, /coderef_docs_read/)
    assert.doesNotMatch(text, /3\/3/, '终态渲染不该依赖阶段计数')
    assert.equal(text.includes('{'), false, '不要 JSON 倒进上下文')
  })
  await check('默认同步下 running + task_id + 3/3 永不终态：预算到点取消并结构化拒绝', async () => {
    const running = tool({
      status: 'running', task_id: 'docs-abc12345',
      stage: 'wiki生成', done: 3, total: 3, message: '3/3',
    }, { budgetMs: 30, pollIntervalMs: 3 })
    const outcome = await running.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /尚未给出终态|running/)
    assert.match(outcome.error.message, /docs-abc12345/, '失败原因必须带 task_id')
    assert.doesNotMatch(outcome.error.message, /生成完成/)
    assert.equal(running.backend.calls.some(c => c.name === 'coderef_task_status'), true)
    assert.equal(running.backend.calls.some(c => c.name === 'coderef_task_cancel'), true)
    const verdict = assertDocsResult({ status: 'running', task_id: 'docs-abc', done: 3 })
    assert.equal(verdict.ok, false)
  })
  await check('有 task_id 但无终态也被拒绝；未知 status 被拒绝', () => {
    assert.equal(assertDocsResult({ task_id: 'docs-abc' }).ok, false)
    assert.equal(assertDocsResult({ status: 'weird', task_id: 'docs-abc' }).ok, false)
  })
  await check('completed 但 0 篇文档 = 静默空，拒绝', async () => {
    const empty = tool({ ...completed, wiki: { ...completed.wiki, documents: [] } })
    const outcome = await empty.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /静默空|documents/)
    assert.equal(assertDocsResult({ ...completed, wiki: { documents: [] } }).ok, false)
  })
  await check('partial_failed 是终态：接受但渲染成"部分成功"，写明失败项', async () => {
    const partial = tool({
      ...completed,
      status: 'partial_failed',
      errors: ['MODULES/x.md 生成失败'],
    })
    const outcome = await partial.call({})
    assert.equal(outcome.isError, false)
    const text = textOf(outcome)
    assert.match(text, /部分成功|部分生成/)
    assert.match(text, /MODULES\/x\.md 生成失败/)
    assert.equal(assertDocsResult({
      ...completed, status: 'partial_failed', errors: ['x'],
    }).ok, true)
  })
  await check('error 终态：按 K5 判错误信封，不伪装成成功', async () => {
    const err = tool({ status: 'error', error: '非法 wiki_style' })
    const outcome = await err.call({})
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /内核返回错误：非法 wiki_style/)
    assert.equal(assertDocsResult({ status: 'error' }).ok, false, 'error 无原因也拒绝')
  })
  await check('shapeDocs 直接渲染 running 也不写成完成', () => {
    const text = shapeDocs({ status: 'running', task_id: 'docs-abc', done: 3, total: 3 })
    assert.match(text, /仍在生成/)
    assert.doesNotMatch(text, /生成完成/)
  })
} finally {
  // 无临时文件
}

console.log(`\n${passed} checks passed`)
