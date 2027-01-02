/**
 * Factory test: the forwarding layer every kernel tool is built on.
 *
 * The point of these checks is not that the kernel answers — it is that an
 * answer which does not *mean* anything never reaches the model. The kernel is
 * measured to answer `health:10` ("优秀") on a graph with zero CALLS edges and
 * "0 issues" for a project that never had a governance cycle, so "the call did
 * not throw" is not evidence of anything.
 *
 * Every failure is checked for its *text*, not merely for `isError`: a failure
 * the model cannot read is a failure the model cannot act on.
 *
 * The last section runs against the real kernel, so the assertions are written
 * against the shape the kernel actually returns.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createKernelTool, createKernelTools } from '../src/tools/factory.js'
import { createAuditToolDefinition } from '../src/tools/audit.js'
import { scanToolSpec } from '../src/tools/declarations/scan.js'
import { createKernelToolDefinitions, KERNEL_TOOL_SPECS } from '../src/tools/registry.js'
import { resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** A kernel stand-in: records its calls and answers with a canned payload. */
function fakeBackend(answer, { throws = null } = {}) {
  const calls = []
  return {
    calls,
    available: true,
    async call(name, args, options) {
      calls.push({ name, args, options })
      if (throws !== null) throw throws
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
}

/** The declaration every test starts from, with one piece swapped per case. */
function spec(overrides = {}) {
  return {
    name: 'coderef_probe',
    description: '测试用的内核工具声明。',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false },
    kernelTool: 'coderef_probe',
    buildArgs: (args, ctx) => ({ project_path: ctx.projectRoot, path: args.path }),
    assert: () => ({ ok: true }),
    render: result => [{ type: 'text', text: `probe:${result.value}` }],
    ctx: { backend: fakeBackend({ value: 7 }), projectRoot: '/project' },
    ...overrides,
  }
}

console.log('\n# factory: arguments')
{
  const backend = fakeBackend({ value: 1 })
  const { call } = createKernelTool(spec({ ctx: { backend, projectRoot: '/project' } }))
  const outcome = await call({ path: 'src/a.js' })

  await check('maps the model arguments onto the kernel arguments', () => {
    assert.equal(backend.calls.length, 1)
    assert.equal(backend.calls[0].name, 'coderef_probe')
    assert.deepEqual(backend.calls[0].args, { project_path: '/project', path: 'src/a.js' })
  })
  await check('hands the context to buildArgs', () => {
    assert.equal(backend.calls[0].args.project_path, '/project')
  })
  await check('passes the declared timeout to the kernel call', () => {
    assert.deepEqual(backend.calls[0].options, { timeoutMs: 120000 })
  })
  await check('reports a successful call as content, not as an error', () => {
    assert.equal(outcome.isError, false)
    assert.deepEqual(outcome.content, [{ type: 'text', text: 'probe:1' }])
  })
}

console.log('\n# factory: a failing buildArgs')
{
  const backend = fakeBackend({ value: 1 })
  const { call } = createKernelTool(spec({
    ctx: { backend, projectRoot: '/project' },
    buildArgs: () => { throw new Error('路径无法解析') },
  }))
  const outcome = await call({ path: 'x' })

  await check('turns a mapping failure into a structured error', () => {
    assert.equal(outcome.isError, true)
  })
  await check('names the tool and the cause in the error text', () => {
    assert.match(outcome.content[0].text, /coderef 工具 coderef_probe/)
    assert.match(outcome.content[0].text, /参数映射失败/)
    assert.match(outcome.content[0].text, /路径无法解析/)
  })
  await check('does not reach the kernel at all', () => {
    assert.equal(backend.calls.length, 0)
  })
}

console.log('\n# factory: the content assertion')
{
  const backend = fakeBackend({ value: 1 })
  const { call } = createKernelTool(spec({
    ctx: { backend, projectRoot: '/project' },
    assert: () => ({ ok: false, reason: '图谱零调用边，健康度不可信' }),
  }))
  const outcome = await call({})

  await check('refuses an answer the assertion rejected', () => {
    assert.equal(outcome.isError, true)
  })
  await check('carries the assertion reason into the text', () => {
    assert.match(outcome.content[0].text, /coderef 工具 coderef_probe 未通过内容断言：图谱零调用边，健康度不可信/)
  })
  await check('keeps the reason on the error message too', () => {
    assert.match(outcome.error.message, /图谱零调用边，健康度不可信/)
  })
  await check('does not hand the unverified answer to the model', () => {
    assert.doesNotMatch(outcome.content[0].text, /probe:1/)
  })
}

console.log('\n# factory: a missing assertion')
{
  const backend = fakeBackend({ value: 1 })
  const declaration = spec({ ctx: { backend, projectRoot: '/project' } })
  delete declaration.assert
  const { call } = createKernelTool(declaration)
  const outcome = await call({})

  await check('refuses the answer when no assertion is declared', () => {
    assert.equal(outcome.isError, true)
  })
  await check('says the assertion is missing rather than letting it pass', () => {
    assert.match(outcome.content[0].text, /coderef 工具 coderef_probe 未通过内容断言：未声明内容断言/)
  })
  await check('does not hand the unverified answer to the model', () => {
    assert.doesNotMatch(outcome.content[0].text, /probe:1/)
  })
}

console.log('\n# factory: a throwing assertion')
{
  const backend = fakeBackend({ value: 1 })
  const { call } = createKernelTool(spec({
    ctx: { backend, projectRoot: '/project' },
    assert: () => { throw new Error('断言读到坏字段') },
  }))
  const outcome = await call({})

  await check('refuses the answer when the assertion itself fails', () => {
    assert.equal(outcome.isError, true)
  })
  await check('reports the assertion crash in the text', () => {
    assert.match(outcome.content[0].text, /coderef 工具 coderef_probe 未通过内容断言：内容断言执行异常/)
    assert.match(outcome.content[0].text, /断言读到坏字段/)
  })
  await check('does not hand the unverified answer to the model', () => {
    assert.doesNotMatch(outcome.content[0].text, /probe:1/)
  })
}

console.log('\n# factory: a failing kernel')
{
  const backend = fakeBackend(null, { throws: new Error('内核不可用：kernel unavailable') })
  const { call } = createKernelTool(spec({ ctx: { backend, projectRoot: '/project' } }))
  const outcome = await call({})

  await check('turns a kernel crash into a structured error', () => {
    assert.equal(outcome.isError, true)
  })
  await check('reports the kernel failure in the text', () => {
    assert.match(outcome.content[0].text, /coderef 工具 coderef_probe 未通过内容断言：内核调用失败/)
    assert.match(outcome.content[0].text, /内核不可用/)
  })
}

console.log('\n# factory: rendering')
{
  const backend = fakeBackend({ value: 42 })
  const { call } = createKernelTool(spec({
    ctx: { backend, projectRoot: '/project' },
    render: result => [{ type: 'text', text: `结果 ${result.value}` }],
  }))
  const outcome = await call({})

  await check('uses the declared renderer for a good answer', () => {
    assert.deepEqual(outcome.content, [{ type: 'text', text: '结果 42' }])
  })
}

{
  const backend = fakeBackend({ value: 42, extra: 'kept' })
  const declaration = spec({ ctx: { backend, projectRoot: '/project' } })
  delete declaration.render
  const { call } = createKernelTool(declaration)
  const outcome = await call({})

  await check('serializes the answer when no renderer is declared', () => {
    assert.equal(outcome.isError, false)
    assert.equal(outcome.content.length, 1)
    assert.equal(outcome.content[0].type, 'text')
    assert.match(outcome.content[0].text, /"value":42/)
    assert.match(outcome.content[0].text, /"extra":"kept"/)
  })
}

console.log('\n# factory: the host-facing definition')
{
  const backend = fakeBackend({ value: 7 })
  const { definition } = createKernelTool(spec({
    ctx: { backend, projectRoot: '/project' },
    requiresAnswer: true,
  }))

  await check('declares the name, description and parameters', () => {
    assert.equal(definition.name, 'coderef_probe')
    assert.equal(definition.description, '测试用的内核工具声明。')
    assert.equal(definition.parameters.type, 'object')
  })
  await check('declares an output contract the host accepts', () => {
    assert.equal(definition.output.schema.type, 'object')
    assert.deepEqual(definition.output.schema.required, ['report'])
  })
  await check('keeps the requiresAnswer marker for the later user-question wiring', () => {
    assert.equal(definition.requiresAnswer, true)
  })
  await check('renders the canonical value as one text block', () => {
    const blocks = definition.output.render({}, { report: '结论' })
    assert.deepEqual(blocks, [{ type: 'text', text: '结论' }])
  })
  await check('execute returns the canonical value', async () => {
    const value = await definition.execute({}, {})
    assert.deepEqual(value, { report: 'probe:7' })
  })
}

console.log('\n# factory: a rejected answer never reaches the model')
{
  const backend = fakeBackend({ value: 7 })
  const { definition } = createKernelTool(spec({
    ctx: { backend, projectRoot: '/project' },
    assert: () => ({ ok: false, reason: '静默空' }),
  }))

  await check('execute fails instead of returning the answer', async () => {
    await assert.rejects(() => definition.execute({}, {}), /未通过内容断言：静默空/)
  })
  await check('the failure content says the same thing the programmatic path says', () => {
    const blocks = definition.finalizeContent({}, { isError: true, error: { message: 'coderef 工具 coderef_probe 未通过内容断言：静默空' } })
    assert.deepEqual(blocks, [{ type: 'text', text: 'coderef 工具 coderef_probe 未通过内容断言：静默空' }])
  })
}

console.log('\n# factory: many tools at once')
{
  const definitions = createKernelTools([
    spec({ name: 'coderef_one', ctx: { backend: fakeBackend({ value: 1 }), projectRoot: '/p' } }),
    spec({ name: 'coderef_two', ctx: { backend: fakeBackend({ value: 2 }), projectRoot: '/p' } }),
  ])

  await check('returns one definition per declaration', () => {
    assert.equal(definitions.length, 2)
  })
  await check('keeps the names distinct', () => {
    assert.deepEqual(definitions.map(d => d.name), ['coderef_one', 'coderef_two'])
    assert.equal(new Set(definitions.map(d => d.name)).size, 2)
  })
  await check('refuses two declarations that claim the same name', () => {
    assert.throws(
      () => createKernelTools([
        spec({ name: 'coderef_same', ctx: { backend: fakeBackend({}), projectRoot: '/p' } }),
        spec({ name: 'coderef_same', ctx: { backend: fakeBackend({}), projectRoot: '/p' } }),
      ]),
      /工具名重复：coderef_same/,
    )
  })
}

console.log('\n# audit on the factory')
{
  const backend = fakeBackend({
    status: 'completed',
    report: '# 报告\n发现 3 个问题',
    report_path: '/project/.coderef/report/coderef_audit_abcdef12_20261217_101010.md',
    summary: { total_files: 9, total_lines: 100, findings: 3, high: 1, medium: 2, low: 0 },
  })
  const audit = createAuditToolDefinition({ backend, projectRoot: () => '/project' })
  const value = await audit.execute({}, {})

  await check('keeps the tool name and the parameter shape', () => {
    assert.equal(audit.name, 'coderef_audit')
    assert.equal(audit.parameters.type, 'object')
    // strategy 是 2026-12-05 新增：不暴露它的话，内核 auto 在无基线时静默退回全量，
    // 7804 文件要 27 分钟。默认 auto，显式值原样透传（见 audit-real.mjs 第 4 条）。
    // with_dashboard 是 6.7.9 恢复的可选参数（内核 manifest 已有；默认不传=不产仪表盘）。
    assert.deepEqual(
      Object.keys(audit.parameters.properties),
      ['path', 'strategy', 'detail', 'severity', 'rule', 'page', 'page_size', 'with_dashboard'],
    )
  })
  await check('still forwards to the kernel with a project path', () => {
    assert.equal(backend.calls[0].name, 'coderef_audit')
    assert.equal(backend.calls[0].args.project_path, '/project')
    assert.equal(backend.calls[0].args.background, false)
  })
  await check('default answer is an aggregate summary, not the full report body', () => {
    assert.equal(typeof value.report, 'string')
    assert.match(value.report, /共 3 条发现/)
    assert.match(value.report, /按检测器 tier/)
    assert.doesNotMatch(value.report, /发现 3 个问题/, '报告正文不应整段塞进上下文')
    // 反例：正常报告不能被 blocked 分支吞掉或改写成「不可评」。
    assert.doesNotMatch(value.report, /blocked|不可评|未执行/)
  })
}

{
  const backend = fakeBackend({ status: 'completed', report: '# 报告' })
  const audit = createAuditToolDefinition({ backend, projectRoot: () => '/project' })
  await audit.execute({ path: '/elsewhere' }, {})

  await check('honours an explicit path', () => {
    assert.equal(backend.calls[0].args.project_path, '/elsewhere')
  })
}

{
  // The kernel can answer "completed" while saying nothing about the audit.
  // That answer must not be read as an audit that found nothing.
  const backend = fakeBackend({ status: 'completed' })
  const audit = createAuditToolDefinition({ backend, projectRoot: () => '/project' })

  await check('rejects a silent-empty audit answer', async () => {
    await assert.rejects(() => audit.execute({}, {}), /未通过内容断言/)
  })
  await check('says why the answer was refused', async () => {
    await assert.rejects(() => audit.execute({}, {}), /既无 report 也无 file_path/)
  })
}

{
  // 读不回的落盘信封不是报告：不能再说「结果较大已落盘，请去读」。
  const backend = fakeBackend({ status: 'completed', file_path: '/tmp/report.md', chars: 13268 })
  const audit = createAuditToolDefinition({ backend, projectRoot: () => '/project' })
  const value = await audit.execute({}, {})

  await check('an unreadable audit spill degrades to 不可评, not a report pointer', () => {
    assert.match(value.report, /本次无报告，不可评/)
    assert.match(value.report, /\/tmp\/report\.md/)
    assert.match(value.report, /13268/)
    assert.doesNotMatch(value.report, /请用 read 工具读取该文件/)
  })
}

{
  // 可读的落盘信封：读回真实载荷后再判，摘要里的计数才是真数。
  const dir = mkdtempSync(join(tmpdir(), 'coderef-audit-spill-'))
  try {
    const spillPath = join(dir, 'result_spill.json')
    writeFileSync(spillPath, JSON.stringify({
      status: 'completed',
      tool: 'coderef_audit',
      report: '# 报告',
      report_path: '/project/.coderef/report/coderef_audit_abcdef12_20261217_101010.md',
      summary: { total_files: 3, total_lines: 30, findings: 2, high: 1, medium: 1, low: 0 },
    }), 'utf8')
    const backend = fakeBackend({ note: '结果较大，已落盘。', file_path: spillPath, chars: 2048 })
    const audit = createAuditToolDefinition({ backend, projectRoot: () => '/project' })
    const value = await audit.execute({}, {})

    await check('a readable audit spill is unwrapped before it is judged', () => {
      assert.match(value.report, /审计完成：3 个文件 \/ 30 行/)
      assert.match(value.report, /共 2 条发现/)
      assert.doesNotMatch(value.report, /本次无报告/)
      assert.doesNotMatch(value.report, /结果较大/)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  // blocked 是内核前置闸门的明确拒绝：没有报告，也不是「结果较大」。
  const blockedReason = '记忆契约已安装，但本次会话尚未 recover；先调用 '
    + 'coderef_operation_memory(action=recover) 再继续'
  const backend = fakeBackend({
    status: 'blocked',
    tool: 'coderef_audit',
    gate: 'G-E',
    reason: blockedReason,
    owner_actions: { consumer: ['coderef_operation_memory(action=recover)'] },
    envelope: {
      usable_for_decisions: false,
      blocked_by: [{ id: 'G-E', owner: 'consumer', human: blockedReason }],
      owner_actions: { coderef: [], consumer: ['coderef_operation_memory(action=recover)'] },
      guardrails: ['blocked 是事实：先补齐前置动作再重试；不要把它当工具故障'],
    },
  })
  const audit = createAuditToolDefinition({ backend, projectRoot: () => '/project' })

  await check('a blocked audit fails at the tool face and keeps the kernel reason', async () => {
    await assert.rejects(() => audit.execute({}, {}), error => {
      const message = String(error.message)
      assert.match(message, /未通过内容断言/)
      assert.match(message, /status=blocked/)
      assert.match(message, /G-E/)
      assert.match(message, /先执行 coderef_operation_memory\(action=recover\)/)
      assert.doesNotMatch(message, /结果较大/)
      return true
    })
  })
}

{
  const backend = fakeBackend({ status: 'error', error: '缺少必填参数: project_path' })
  const audit = createAuditToolDefinition({ backend, projectRoot: () => '/project' })

  await check('still reports a kernel error as a failure report', () => assert.rejects(
    () => audit.execute({}, {}),
    error => {
      assert.match(String(error.message), /内核返回错误：缺少必填参数: project_path/)
      assert.match(String(error.message), /内核返回原文：.*缺少必填参数/)
      return true
    },
  ))
}

console.log('\n# scan: a spilled answer is unwrapped before it is judged')
{
  const dir = mkdtempSync(join(tmpdir(), 'coderef-scan-spill-'))
  try {
    const spillPath = join(dir, 'result_scan.json')
    writeFileSync(spillPath, JSON.stringify({
      status: 'completed',
      tool: 'coderef_scan',
      dimension: 'td',
      project_path: dir,
      findings: [{ tier: 'high', severity: 'high', title: '过长函数', file: 'a.js', line: 3 }],
      summary: { total_files: 1, total_lines: 5, findings: 1, high: 1, medium: 0, low: 0 },
      errors: [],
    }), 'utf8')
    const backend = fakeBackend({ note: '结果较大，已落盘。', file_path: spillPath, chars: 4096 })
    const { call } = createKernelTool(scanToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 }))
    const outcome = await call({ tool: 'td' })

    await check('正例：spill 读回后按真结论通过，不是 status=null 假失败', () => {
      assert.equal(outcome.isError, false)
      assert.doesNotMatch(outcome.content[0].text, /扫描未完成/)
    })
    await check('正例：渲染的是解包后的条数', () => {
      assert.match(outcome.content[0].text, /：1 条发现/)
      assert.match(outcome.content[0].text, /过长函数/)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  const missing = join(tmpdir(), `coderef-scan-missing-${process.pid}.json`)
  const backend = fakeBackend({ note: '结果较大，已落盘。', file_path: missing, chars: 8192 })
  const { call } = createKernelTool(scanToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 }))
  const outcome = await call({ tool: 'td' })

  await check('反例：落盘读不回时 fail-closed，并明说「已落盘但读不回」', () => {
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /已落盘但读不回/)
  })
  await check('反例：读不回既不是扫描失败，也不是 0 条发现', () => {
    assert.doesNotMatch(outcome.content[0].text, /扫描未完成/)
    assert.doesNotMatch(outcome.content[0].text, /：\d+ 条发现/)
  })
}

console.log('\n# the registry')
{
  const backend = fakeBackend({ status: 'completed', report: '# 报告' })
  const definitions = createKernelToolDefinitions({ backend, projectRoot: () => '/project' })

  await check('builds a definition for every declared tool', () => {
    assert.equal(definitions.length, KERNEL_TOOL_SPECS.length)
    // Names must be unique; the set itself grows, so it is not hard-coded here.
    assert.equal(new Set(definitions.map(d => d.name)).size, definitions.length, 'tool names must be unique')
    assert.ok(definitions.some(d => d.name === 'coderef_audit'))
  })
  await check('the registry and the direct builder agree', () => {
    const direct = createAuditToolDefinition({ backend, projectRoot: () => '/project' })
    assert.equal(direct.name, definitions[0].name)
    assert.deepEqual(direct.parameters, definitions[0].parameters)
    assert.deepEqual(direct.output.schema, definitions[0].output.schema)
  })
}

console.log('\n# the real kernel')
{
  const resolvedPython = resolveKernelPython({ repoRoot })
const python = resolvedPython.python
  const home = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')

  if (!python || !existsSync(join(home, 'core', 'mcp_server.py'))) {
    console.log(`  --  skipped: kernel not installed (${python ?? '请设置 CODEREF_PYTHON'})`)
  } else {
    // One fresh kernel process per real call. Reusing a single process across
    // several tools/call intermittently blocks >60s on later calls; a new
    // process answers the same request in ms (verified in audit-real.mjs).
    const newBackend = () => createBackend({
      command: python,
      args: ['-m', 'core.mcp_server'],
      cwd: home,
      env: { CODEREF_TOOL_PROFILE: 'full', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      timeoutMs: 120_000,
    })
    const withKernel = async fn => {
      const backend = newBackend()
      try {
        if (!await backend.start()) throw new Error(backend.error || 'kernel did not start')
        return await fn(backend)
      } finally {
        backend.close()
      }
    }
    // withKernel throws when start() fails, so reaching this check proves the
    // kernel answered the initialize handshake.
    await withKernel(async backend => {
      await check('the kernel answers', () => {
        assert.equal(typeof backend.call, 'function')
      })
    })

    const root = mkdtempSync(join(tmpdir(), 'coderef-factory-'))
    writeFileSync(join(root, 'app.js'), 'export function run(x) {\n  return x\n}\n', 'utf8')

    // A scan of a project with no knowledge graph: the answer is honest but
    // empty, and the envelope says so. This is the shape the assertion has to
    // read without being fooled by `findings: []`.
    const raw = await withKernel(backend => backend.call(
      'coderef_scan', { project_path: root, tool: 'td', background: false }, { timeoutMs: 180_000 }))

    await check('the kernel returns a scan answer with the expected fields', () => {
      assert.equal(raw.status, 'completed')
      assert.equal(raw.tool, 'coderef_scan')
      assert.equal(raw.dimension, 'td')
      assert.equal(raw.project_path, root)
      assert.ok(Array.isArray(raw.findings), 'findings must be an array')
      assert.equal(typeof raw.summary, 'object')
      assert.equal(typeof raw.summary.findings, 'number')
      assert.equal(typeof raw.summary.total_files, 'number')
      assert.ok(Array.isArray(raw.errors))
      assert.equal(typeof raw.envelope.verdict, 'string')
    })

    const outcome = await withKernel(backend => {
    const scan = createKernelTool({
      name: 'coderef_scan',
      description: '对项目跑一个维度的静态扫描。',
      parameters: {
        type: 'object',
        properties: { tool: { type: 'string' } },
        required: ['tool'],
        additionalProperties: false,
      },
      kernelTool: 'coderef_scan',
      buildArgs: (args, ctx) => ({ project_path: ctx.projectRoot, tool: args.tool, background: false }),
      // The scan is honest about what it found, so the answer passes — but only
      // because the fields that carry the answer are actually there.
      assert: result => {
        if (result?.status !== 'completed') return { ok: false, reason: `扫描未完成：${result?.status}` }
        if (!Array.isArray(result.findings)) return { ok: false, reason: '返回体缺少 findings 数组' }
        if (typeof result.summary?.findings !== 'number') return { ok: false, reason: '返回体缺少 summary.findings 计数' }
        return { ok: true, summary: `${result.summary.findings} 条发现` }
      },
      render: result => [{ type: 'text', text: `扫描完成：${result.summary.findings} 条发现（${result.summary.total_files} 个文件）` }],
      ctx: { backend, projectRoot: root },
    })
    return scan.call({ tool: 'td' })
    })
    await check('the factory forwards the real scan and keeps the answer', () => {
      assert.equal(outcome.isError, false)
      assert.match(outcome.content[0].text, /扫描完成：\d+ 条发现（\d+ 个文件）/)
    })

    const strictOutcome = await withKernel(backend => {
    const strict = createKernelTool({
      name: 'coderef_scan_strict',
      description: '严格版的扫描转发。',
      parameters: { type: 'object', properties: { tool: { type: 'string' } }, additionalProperties: false },
      kernelTool: 'coderef_scan',
      buildArgs: (args, ctx) => ({ project_path: ctx.projectRoot, tool: args.tool, background: false }),
      assert: result => (result?.summary?.total_files === undefined
        ? { ok: false, reason: '返回体缺少 summary.total_files' }
        : { ok: true }),
      render: () => [{ type: 'text', text: 'ok' }],
      ctx: { backend, projectRoot: root },
    })
    return strict.call({ tool: 'td' })
    })
    await check('the same real answer passes a stricter assertion', () => {
      assert.equal(strictOutcome.isError, false)
    })

    // The graph-less project: `coderef_query` reports the missing graph instead
    // of a node count. An assertion that only checked "did it throw" would let
    // this through; one that checks for the field refuses it.
    const emptyOutcome = await withKernel(backend => {
    const empty = createKernelTool({
      name: 'coderef_query_stats',
      description: '查询一个项目的图谱统计。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      kernelTool: 'coderef_query',
      buildArgs: (_args, ctx) => ({ project_path: ctx.projectRoot, query_type: 'stats' }),
      assert: result => {
        if (typeof result?.node_count !== 'number') {
          return { ok: false, reason: `返回体缺少 node_count：${JSON.stringify(result).slice(0, 120)}` }
        }
        return { ok: true }
      },
      render: result => [{ type: 'text', text: `节点 ${result.node_count}` }],
      ctx: { backend, projectRoot: root },
    })
    return empty.call({})
    })
    await check('a query on a graph-less project is refused by the assertion', () => {
      assert.equal(emptyOutcome.isError, true)
      assert.match(emptyOutcome.content[0].text, /未通过内容断言/)
    })
    await check('the refusal names the field that was missing', () => {
      assert.match(emptyOutcome.content[0].text, /node_count/)
    })

  }
}

console.log(`\n${passed} checks passed\n`)
