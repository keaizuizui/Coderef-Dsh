/**
 * 阶段十三 M6：`coderef_docs_read` 声明测试（零数据拒绝 + 正文交付）。
 *
 * 零新依赖；全部真断言。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import {
  docsReadToolSpec,
  createDocsReadToolDefinition,
  assertDocsRead,
  shapeDocsRead,
} from '../src/tools/declarations/docs-read.js'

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

function tool(answer) {
  const backend = fakeBackend(answer)
  const spec = docsReadToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  const { definition, call } = createKernelTool(spec)
  return { backend, spec, definition, call }
}

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

const listResult = {
  status: 'ok',
  tool: 'coderef_docs_read',
  project_path: '/project',
  output_dir: '/project/docs/wiki',
  documents: ['README.md', 'ARCHITECTURE.md', 'MODULES/core.md'],
  count: 3,
}
const readResult = {
  status: 'ok',
  tool: 'coderef_docs_read',
  doc: 'README.md',
  output_dir: '/project/docs/wiki',
  file_path: '/project/docs/wiki/README.md',
  chars: 120,
  truncated: false,
  content: '# 项目说明\n\n这是一段正文。',
}

try {
  console.log('\n# 1. 声明面：什么时候该调 + 同步工具不后台化')
  await check('name/kernelTool 正确，description 第一句写清"什么时候该调"', () => {
    const t = tool(listResult)
    assert.equal(t.spec.name, 'coderef_docs_read')
    assert.equal(t.spec.kernelTool, 'coderef_docs_read')
    assert.match(t.spec.description, /用户要.*读.*正文.*时调用本工具/)
    const definition = createDocsReadToolDefinition({ backend: t.backend, projectRoot: '/project' })
    assert.equal(definition.name, 'coderef_docs_read')
    assert.match(definition.description, /时调用本工具/)
  })
  await check('buildArgs 映射 doc/output_dir/max_chars，不引入 background', async () => {
    const t = tool(readResult)
    await t.call({ path: '/x', doc: 'README.md', output_dir: '/x/wiki', max_chars: 5000 })
    const { name, args } = t.backend.calls[0]
    assert.equal(name, 'coderef_docs_read')
    assert.equal(args.project_path, '/x')
    assert.equal(args.doc, 'README.md')
    assert.equal(args.output_dir, '/x/wiki')
    assert.equal(args.max_chars, 5000)
    assert.equal('background' in args, false, '同步工具不该有后台参数')
    assert.equal('background' in t.spec.parameters.properties, false)
  })

  console.log('\n# 2. assert：接受真实形状，拒绝静默空 / 失败态')
  await check('列表模式 count>0 被接受', () => {
    const verdict = assertDocsRead(listResult)
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /3 篇/)
  })
  await check('正文模式有 content 被接受，summary 带字符数', () => {
    const verdict = assertDocsRead(readResult)
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /120 字符/)
  })
  await check('未读全时不把已读前段字符数谎报为全文长度', () => {
    const verdict = assertDocsRead({
      ...readResult,
      chars: 13,
      returned_chars: 10,
      chars_is_total: false,
      source_bytes_total: 60000,
      source_bytes_read: 40,
      truncated: true,
    })
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /已读前段 13 字符/)
    assert.doesNotMatch(verdict.summary, /全文 13 字符/)
  })
  await check('列表 0 篇文档 = 静默空，被结构化拒绝', async () => {
    const empty = tool({ ...listResult, documents: [], count: 0 })
    const outcome = await empty.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /documents=0|尚未生成|静默空/)
    assert.equal(assertDocsRead({ ...listResult, documents: [] }).ok, false)
  })
  await check('正文为空被拒绝（不包装成"已就绪"）', async () => {
    const blank = tool({ ...readResult, content: '' })
    const outcome = await blank.call({ doc: 'README.md' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /正文为空|静默空/)
    assert.equal(assertDocsRead({ ...readResult, content: '' }).ok, false)
  })
  await check('not_found / error / 未知 status 被拒绝', () => {
    assert.equal(assertDocsRead({ status: 'not_found', error: '文档不存在' }).ok, false)
    assert.equal(assertDocsRead({ status: 'error', error: 'max_chars 非法' }).ok, false)
    assert.equal(assertDocsRead({ status: 'weird', doc: 'README.md' }).ok, false)
    assert.equal(assertDocsRead({ status: 'running', task_id: 'x' }).ok, false)
  })

  console.log('\n# 3. render：正文交付 + 零数据降级')
  await check('正文模式把 content 原文交给调用方（这是本工具的交付物）', async () => {
    const t = tool(readResult)
    const outcome = await t.call({ doc: 'README.md' })
    assert.equal(outcome.isError, false)
    const text = textOf(outcome)
    assert.match(text, /文档 README\.md 正文/)
    assert.match(text, /# 项目说明/)
    assert.match(text, /这是一段正文/)
    assert.match(outcome.summary, /120 字符/)
  })
  await check('列表模式渲染成人话清单，有篇数和下一步提示', async () => {
    const t = tool(listResult)
    const outcome = await t.call({})
    assert.equal(outcome.isError, false)
    const text = textOf(outcome)
    assert.match(text, /Wiki 文档清单：3 篇/)
    assert.match(text, /README\.md/)
    assert.match(text, /用 doc 参数指定某篇可读正文/)
    assert.equal(text.includes('{'), false, '不要 JSON 倒进上下文')
  })
  await check('零数据/失败即使被直接渲染也降级，不给空正面结论', () => {
    const emptyList = shapeDocsRead({ status: 'ok', documents: [], count: 0 })
    assert.match(emptyList, /为空|不可读/)
    assert.doesNotMatch(emptyList, /0 篇.*一切正常|一切正常/)
    const blank = shapeDocsRead({ status: 'ok', doc: 'README.md', content: '' })
    assert.match(blank, /正文为空|不可读/)
    const failed = shapeDocsRead({ status: 'not_found', error: '文档不存在' })
    assert.match(failed, /不可读.*文档不存在/)
  })
} finally {
  // 无临时文件
}

console.log(`\n${passed} checks passed`)
