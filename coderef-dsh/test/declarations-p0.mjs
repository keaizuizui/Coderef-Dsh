/**
 * P0 declarations: the dream's acceptance gate and the system's self-proof.
 *
 * Two declarations are checked here, and both are checked for the same
 * reason: the failure they guard against is not a crash, it is a *lie*.
 *
 *   - `coderef_verify_findings` decides whether a finding is proven, refuted
 *     or unknown. The dangerous case is the third one: an unverifiable
 *     finding rendered with the wording of a proof is how a model comes to
 *     act on something nobody checked.
 *   - `coderef_dispatch_metrics` reports whether the guards are actually
 *     firing. The dangerous case is an empty audit log read as "zero
 *     violations, all healthy" — zero measured and nothing measured are
 *     different facts, and only one of them is good news.
 *
 * The fake backend speaks the kernel's real JSON shapes (read off the live
 * kernel), so the assertions are written against what the kernel actually
 * returns rather than against what the declaration hopes it returns. The last
 * section runs against the real kernel.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createKernelTool } from '../src/tools/factory.js'
import {
  createVerifyFindingsToolDefinition,
  verifyFindingsToolSpec,
} from '../src/tools/declarations/verify-findings.js'
import {
  createDispatchMetricsToolDefinition,
  dispatchMetricsToolSpec,
} from '../src/tools/declarations/dispatch-metrics.js'
import { createMetricsProbe } from '../src/resident/metrics.js'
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

/**
 * A verification answer in the kernel's real shape.
 * @param {Array<{verdict: string, title?: string, file?: string}>} findings
 */
function verificationAnswer(findings) {
  const tally = {
    confirmed: 0,
    refuted: 0,
    partially_confirmed: 0,
    file_exists_only: 0,
    unverifiable: 0,
  }
  const results = findings.map((finding, index) => {
    tally[finding.verdict] += 1
    return {
      title: finding.title ?? `论断 ${index + 1}`,
      rule: '',
      severity: 'major',
      file: finding.file ?? null,
      line: null,
      verdict: finding.verdict,
      label_zh: '',
      rank: 0,
      reason: finding.reason ?? '论断引用的代码符号在项目中真实存在',
      evidence: {
        graph_exists: true,
        file: finding.file ?? null,
        file_found: finding.file ? true : null,
        line: null,
        symbols: finding.symbols ?? [],
        entry: null,
        in_pipeline: null,
      },
    }
  })
  return {
    ok: true,
    graph_stats: { has_kg: true, db: '/tmp/kg.db' },
    count: results.length,
    tally,
    results,
    summary: `共核验 ${results.length} 条论断`,
    tool: 'coderef_verify_findings',
    project_path: '/project',
  }
}

/** An observation answer in the kernel's real shape. */
function metricsAnswer({ totalCalls = 0, checked = 0, hits = 0, injected = 0, available = 0 } = {}) {
  return {
    status: 'ok',
    tool: 'coderef_dispatch_metrics',
    project_path: '/project',
    window_days: 7,
    total_calls: totalCalls,
    top_tools: [],
    gate: {
      checked,
      hits,
      hit_rate: checked > 0 ? Math.round((hits / checked) * 1000) / 1000 : 0,
      by_gate: {},
      top: [],
    },
    blocked: { count: 0, by_gate: {}, top_reasons: [] },
    memory: {
      injected,
      available,
      hit_rate: injected > 0 ? Math.round((available / injected) * 1000) / 1000 : 0,
      note: 'hit_rate = 注入且可用的会话次数 / 注入次数；为空说明记忆层尚无内容',
    },
    freshness: { stale_calls: 0, code_newer_calls: 0, refresh_events: 0, top_refresh_actions: [] },
    scope: { calls_with_rules: 0, max_rules: 0 },
    dispatcher: { total: 0, by_status: {} },
    note: '只统计 .coderef/audit_log 实际落盘记录；unknown/missing 是事实，不做推断补齐',
  }
}

console.log('\n# verify_findings: the three outcomes')

{
  const backend = fakeBackend(verificationAnswer([
    { verdict: 'confirmed', title: 'run 未处理空值', file: 'src/index.js', symbols: [{ symbol: 'run', found: true, callers: 2, callees: 0, node: 'run (/project/src/index.js:1)' }] },
  ]))
  const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })
  const outcome = await tool.execute({
    findings: [{ title: 'run 未处理空值', file: 'src/index.js', symbols: ['run'] }],
  }, {})

  await check('a confirmed finding is rendered as 引用已确认', () => {
    assert.match(outcome.report, /引用已确认/)
    assert.match(outcome.report, /verdict=confirmed/)
  })
  await check('the text carries the evidence behind the verdict', () => {
    assert.match(outcome.report, /证据/)
    assert.match(outcome.report, /src\/index\.js/)
  })
  await check('the model arguments are mapped onto the kernel arguments', () => {
    assert.equal(backend.calls[0].name, 'coderef_verify_findings')
    assert.equal(backend.calls[0].args.project_path, '/project')
    assert.equal(backend.calls[0].args.findings[0].title, 'run 未处理空值')
    assert.deepEqual(backend.calls[0].args.findings[0].symbols, ['run'])
  })
  await check('the kernel is asked inline, not backgrounded', () => {
    // The kernel backgrounds this tool by default, which answers
    // `{status:'running', task_id}` — a shape with no verdict in it.
    assert.equal(backend.calls[0].args.background, false)
  })
}

{
  const backend = fakeBackend(verificationAnswer([
    { verdict: 'refuted', title: '引用了不存在的文件', file: 'src/nope.js', reason: '论断所指文件在项目中不存在' },
  ]))
  const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })
  const outcome = await tool.execute({
    findings: [{ title: '引用了不存在的文件', file: 'src/nope.js' }],
  }, {})

  await check('a refuted finding is rendered as 引用不存在', () => {
    assert.match(outcome.report, /引用不存在/)
    assert.match(outcome.report, /verdict=refuted/)
  })
  await check('a refuted finding is not dressed up as a proof', () => {
    assert.doesNotMatch(outcome.report, /引用已确认/)
  })
}

{
  const backend = fakeBackend(verificationAnswer([
    { verdict: 'unverifiable', title: '含糊的论断', reason: '论断未包含可静态核验的符号或文件引用，无法确证' },
  ]))
  const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })
  const outcome = await tool.execute({ findings: [{ title: '含糊的论断' }] }, {})

  await check('an unverifiable finding is rendered as 无法核验', () => {
    assert.match(outcome.report, /无法核验/)
    assert.match(outcome.report, /verdict=unverifiable/)
  })
  await check('an unverifiable finding is never rendered as 引用已确认', () => {
    // The word must not appear anywhere — not even next to a count of zero.
    assert.doesNotMatch(outcome.report, /引用已确认/)
  })
  await check('an unverifiable finding is not counted as a proof in the headline', () => {
    assert.match(outcome.report, /引用核验（只核引用，不核语义）：1 条 —— 无法核验 1 条/)
  })
}

{
  const backend = fakeBackend(verificationAnswer([
    { verdict: 'partially_confirmed', title: '部分符号存在' },
    { verdict: 'file_exists_only', title: '只有文件存在' },
  ]))
  const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })
  const outcome = await tool.execute({
    findings: [{ title: '部分符号存在' }, { title: '只有文件存在' }],
  }, {})

  await check('partially confirmed and file-exists-only are both 无法核验', () => {
    assert.match(outcome.report, /verdict=partially_confirmed/)
    assert.match(outcome.report, /verdict=file_exists_only/)
    assert.doesNotMatch(outcome.report, /引用已确认/)
  })
  await check('the two unknown findings are counted as unknown, not as proofs', () => {
    assert.match(outcome.report, /引用核验（只核引用，不核语义）：2 条 —— 无法核验 2 条/)
  })
}

console.log('\n# verify_findings: R11 out_format（内核真实支持 json|html|text）')

{
  const base = verificationAnswer([
    { verdict: 'confirmed', title: 'run 未处理空值', file: 'src/index.js' },
  ])
  await check('默认不送 out_format（内核默认 json），schema 枚举与内核 manifest 一致', async () => {
    const backend = fakeBackend(base)
    const spec = verifyFindingsToolSpec({ backend, projectRoot: () => '/project' })
    assert.deepEqual([...spec.parameters.properties.out_format.enum], ['json', 'html', 'text'])
    const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })
    await tool.execute({ findings: [{ title: 'run 未处理空值' }] }, {})
    assert.equal('out_format' in backend.calls[0].args, false)
  })

  await check('out_format 透传给内核；text 追加 report_text、html 追加 report_html（不改变 verdict 口径）', async () => {
    // 模拟内核 handlers_misc.py:335-338：只有请求对应格式才追加对应报告字段。
    const answer = (name, args) => ({
      ...base,
      ...(args.out_format === 'text' ? { report_text: '论断核验报告===\n[OK] #1「run 未处理空值」 已证实' } : {}),
      ...(args.out_format === 'html' ? { report_html: '<!DOCTYPE html><html><body><h1>论断核验报告</h1></body></html>' } : {}),
    })
    const backend = fakeBackend(answer)
    const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })

    const textOutcome = await tool.execute({ findings: [{ title: 'run 未处理空值' }], out_format: 'text' }, {})
    assert.equal(backend.calls[0].args.out_format, 'text')
    assert.match(textOutcome.report, /终端文本版报告/)
    assert.match(textOutcome.report, /论断核验报告===/)
    assert.match(textOutcome.report, /引用已确认/)
    assert.doesNotMatch(textOutcome.report, /HTML 报告/)

    const htmlOutcome = await tool.execute({ findings: [{ title: 'run 未处理空值' }], out_format: 'html' }, {})
    assert.equal(backend.calls[1].args.out_format, 'html')
    assert.match(htmlOutcome.report, /HTML 报告/)
    assert.match(htmlOutcome.report, /<!DOCTYPE html>/)
    assert.match(htmlOutcome.report, /自包含/)
    // 报告只是附加排版：verdict 段落照旧
    assert.match(htmlOutcome.report, /verdict=confirmed/)
  })

  await check('非法 out_format 在 buildArgs 拦下（不惊动内核）', async () => {
    const backend = fakeBackend(base)
    const { call } = createKernelTool(verifyFindingsToolSpec({ backend, projectRoot: () => '/project' }))
    for (const bad of ['markdown', '', 42]) {
      const outcome = await call({ findings: [{ title: 'x' }], out_format: bad })
      assert.equal(outcome.isError, true)
      assert.match(outcome.error.message, /out_format/)
    }
    assert.equal(backend.calls.length, 0)
  })
}

console.log('\n# verify_findings: material_guard（核验期间材料被改 → 结论需复算）')

{
  const baseAnswer = verificationAnswer([
    { verdict: 'confirmed', title: 'run 未处理空值', file: 'src/index.js' },
  ])
  const plainTool = createVerifyFindingsToolDefinition({
    backend: fakeBackend(baseAnswer), projectRoot: () => '/project',
  })
  const plain = await plainTool.execute({ findings: [{ title: 'run 未处理空值', file: 'src/index.js' }] }, {})

  await check('无 material_guard / ok=true 时输出不含材料提示', async () => {
    assert.doesNotMatch(plain.report, /材料在核验期间发生变化/)
    const okTool = createVerifyFindingsToolDefinition({
      backend: fakeBackend({ ...baseAnswer, material_guard: { ok: true, checked: 1, changed: [], missing: [] } }),
      projectRoot: () => '/project',
    })
    const okOutcome = await okTool.execute({ findings: [{ title: 'run 未处理空值', file: 'src/index.js' }] }, {})
    assert.equal(okOutcome.report, plain.report)
  })

  await check('material_guard.ok=false 时追加一行提示（changed 路径可见，verdict 不改）', async () => {
    const tool = createVerifyFindingsToolDefinition({
      backend: fakeBackend({
        ...baseAnswer,
        material_guard: { ok: false, checked: 1, changed: ['src/index.js'], missing: [] },
        material_note: '核验期间材料发生变化，结论需复算',
      }),
      projectRoot: () => '/project',
    })
    const outcome = await tool.execute({ findings: [{ title: 'run 未处理空值', file: 'src/index.js' }] }, {})
    assert.match(outcome.report, /⚠ 材料在核验期间发生变化（changed: src\/index\.js）→ 结论需复算/)
    assert.match(outcome.report, /verdict=confirmed/)
  })
}

console.log('\n# verify_findings: the content assertion')

{
  // The kernel's tally is the number the model reads. If it disagrees with
  // the per-finding verdicts, the tally is the lie.
  const answer = verificationAnswer([{ verdict: 'unverifiable', title: '含糊的论断' }])
  answer.tally.confirmed = 1
  const backend = fakeBackend(answer)
  const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })

  await check('a tally that inflates the confirmed bucket is refused', async () => {
    await assert.rejects(
      () => tool.execute({ findings: [{ title: '含糊的论断' }] }, {}),
      /未通过内容断言/,
    )
  })
  await check('the refusal names the count that disagrees', async () => {
    await assert.rejects(
      () => tool.execute({ findings: [{ title: '含糊的论断' }] }, {}),
      /tally\.confirmed=1 与逐条核验的 0 条不符/,
    )
  })
}

{
  const backend = fakeBackend({ ok: true, graph_stats: { has_kg: true }, count: 0, tally: {}, results: [] })
  const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })

  await check('an empty result set is refused rather than read as "nothing found"', async () => {
    await assert.rejects(() => tool.execute({ findings: [{ title: 'x' }] }, {}), /未通过内容断言/)
  })
  await check('the refusal says the findings were never checked', async () => {
    await assert.rejects(() => tool.execute({ findings: [{ title: 'x' }] }, {}), /没有核验任何一条论断/)
  })
}

{
  const backend = fakeBackend({
    ok: false,
    graph_stats: { has_kg: false, db: '/tmp/none.db' },
    summary: '知识图谱不存在(/tmp/none.db)，请先运行 coderef_audit 或 coderef_memory(action=sync) 构建知识图谱后再核验',
    results: [],
  })
  const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })
  const outcome = await tool.execute({ findings: [{ title: 'x' }] }, {})

  await check('a missing knowledge graph is reported as 无法核验, not as a failure', () => {
    assert.match(outcome.report, /无法核验/)
    assert.match(outcome.report, /知识图谱不存在/)
  })
  await check('a missing knowledge graph never produces a verdict', () => {
    assert.doesNotMatch(outcome.report, /引用已确认|引用不存在/)
  })
}

{
  const backend = fakeBackend(verificationAnswer([{ verdict: 'confirmed', title: 'ok' }]))
  const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })

  await check('an empty findings list is refused before the kernel is called', async () => {
    await assert.rejects(() => tool.execute({ findings: [] }, {}), /参数映射失败/)
    assert.equal(backend.calls.length, 0)
  })
  await check('a finding without a title is refused before the kernel is called', async () => {
    await assert.rejects(() => tool.execute({ findings: [{ detail: 'no title' }] }, {}), /参数映射失败/)
    assert.equal(backend.calls.length, 0)
  })
}

console.log('\n# dispatch_metrics: the tool the model can ask')

{
  const backend = fakeBackend(metricsAnswer({ totalCalls: 84, checked: 84, hits: 10, injected: 40, available: 12 }))
  const tool = createDispatchMetricsToolDefinition({ backend, projectRoot: () => '/project' })
  const outcome = await tool.execute({}, {})

  await check('the hit rate reaches the model as a number', () => {
    assert.match(outcome.report, /闸门命中率 12%/)
    assert.match(outcome.report, /检查 84 次 \/ 命中 10 次/)
  })
  await check('the injection rate reaches the model as a number', () => {
    assert.match(outcome.report, /记忆注入命中率 30%/)
  })
  await check('the model arguments are mapped onto the kernel arguments', () => {
    assert.equal(backend.calls[0].name, 'coderef_dispatch_metrics')
    assert.equal(backend.calls[0].args.project_path, '/project')
    assert.equal(backend.calls[0].args.days, 7)
  })
}

{
  const backend = fakeBackend(metricsAnswer())
  const tool = createDispatchMetricsToolDefinition({ backend, projectRoot: () => '/project' })
  const outcome = await tool.execute({}, {})

  await check('an empty audit log is reported as 不可算', () => {
    assert.match(outcome.report, /不可算/)
    assert.match(outcome.report, /尚无审计记录/)
  })
  await check('an empty audit log is never rendered as "0 拦截"', () => {
    assert.doesNotMatch(outcome.report, /0 拦截|0 命中|拦截 0 次/)
  })
  await check('an empty audit log is not rendered as a healthy zero', () => {
    assert.doesNotMatch(outcome.report, /闸门命中率 0%/)
  })
}

{
  // The kernel's own numbers disagreeing with each other is a broken answer.
  const answer = metricsAnswer({ totalCalls: 10, checked: 4, hits: 9 })
  const backend = fakeBackend(answer)
  const tool = createDispatchMetricsToolDefinition({ backend, projectRoot: () => '/project' })

  await check('a gate count that contradicts itself is refused', async () => {
    await assert.rejects(() => tool.execute({}, {}), /未通过内容断言/)
  })
  await check('the refusal names the contradiction', async () => {
    await assert.rejects(() => tool.execute({}, {}), /gate\.hits=9 大于 gate\.checked=4/)
  })
}

console.log('\n# dispatch_metrics: the metrics probe')

{
  const backend = fakeBackend(metricsAnswer({ totalCalls: 84, checked: 84, hits: 10, injected: 40, available: 12 }))
  const probe = createMetricsProbe({ backend, projectRoot: () => '/project' })
  await probe.refresh()

  await check('the probe summary says how many attempts were checked, in a sentence', () => {
    assert.match(probe.summary(), /检查了 84 次动手/)
    assert.match(probe.summary(), /其中 10 次没放行/)
    assert.doesNotMatch(probe.summary(), /命中率|检查 84 次 \/ 命中 10 次/, '不再堆 slash 分隔的计数')
  })
  await check('the probe summary says what the memory was worth, not a percentage', () => {
    assert.match(probe.summary(), /有 28 轮没找到可用内容/)
    assert.doesNotMatch(probe.summary(), /注入命中率/)
  })
  await check('the probe asks the kernel for the aggregation', () => {
    assert.equal(backend.calls[0].name, 'coderef_dispatch_metrics')
    assert.equal(backend.calls[0].args.project_path, '/project')
  })
}

{
  const backend = fakeBackend(metricsAnswer())
  const probe = createMetricsProbe({ backend, projectRoot: () => '/project' })
  await probe.refresh()

  await check('the probe says the log is empty instead of "not computable"', () => {
    assert.match(probe.summary(), /账本里一条记录都还没有/)
    assert.match(probe.summary(), /不是「一切正常」/)
  })
  await check('the probe never writes "0 拦截" when there are no records', () => {
    assert.doesNotMatch(probe.summary(), /0 拦截|0 命中/)
  })
  await check('the probe never writes a zero hit rate when there are no records', () => {
    assert.doesNotMatch(probe.summary(), /0%|命中率/)
  })
}

{
  const backend = fakeBackend(metricsAnswer({ totalCalls: 5, checked: 0, hits: 0, injected: 0, available: 0 }))
  const probe = createMetricsProbe({ backend, projectRoot: () => '/project' })
  await probe.refresh()

  await check('records without a gate check say the count cannot be stated', () => {
    assert.match(probe.summary(), /没有一次把关记录/)
    assert.match(probe.summary(), /不是零，是没测到/)
  })
  await check('records without a memory injection say none was carried', () => {
    assert.match(probe.summary(), /一次都没带上/)
  })
}

{
  const backend = fakeBackend(null, { throws: new Error('内核不可用：kernel unavailable') })
  const probe = createMetricsProbe({ backend, projectRoot: () => '/project' })

  await check('a throwing backend does not throw out of refresh()', async () => {
    await assert.doesNotReject(() => probe.refresh(), '采集抛错必须被 refresh 吞掉并记账')
  })
  await check('a failed collection is reported as uncertainty instead of a rate', () => {
    assert.match(probe.summary(), /读不到我自己的账本/)
    assert.match(probe.summary(), /不确定/)
  })
  await check('a failed collection is never read as a healthy zero', () => {
    assert.doesNotMatch(probe.summary(), /0 拦截|0%/)
  })
  await check('the failure is kept for the status report', () => {
    assert.match(probe.status().lastError, /内核不可用/)
  })
}

{
  const probe = createMetricsProbe({ backend: fakeBackend(metricsAnswer()), projectRoot: () => '/project' })

  await check('the probe says nothing before it has measured anything', () => {
    assert.equal(probe.summary(), '')
  })
}

{
  const backend = fakeBackend(metricsAnswer({ totalCalls: 84, checked: 84, hits: 10 }))
  const probe = createMetricsProbe({ backend, projectRoot: () => '/project', options: { minIntervalMs: 300_000 } })
  await probe.refresh()
  await probe.refresh()

  await check('a poll inside the interval reuses the last measurement', () => {
    assert.equal(backend.calls.length, 1)
  })

  await probe.refresh('forced', { force: true })
  await check('a forced poll asks the kernel again', () => {
    assert.equal(backend.calls.length, 2)
  })
}

console.log('\n# the factory contract these declarations rely on')

{
  // A declaration without an assertion must fail, not pass silently. The
  // declaration builders here are the ones under test, so the assertion is
  // removed from a real spec rather than from a synthetic one.
  const spec = verifyFindingsToolSpec({ backend: fakeBackend(verificationAnswer([{ verdict: 'confirmed' }])), projectRoot: () => '/project' })
  delete spec.assert
  const { call } = createKernelTool(spec)
  const outcome = await call({ findings: [{ title: 'x' }] })

  await check('a declaration without an assertion is refused', () => {
    assert.equal(outcome.isError, true)
  })
  await check('the refusal says the assertion is missing', () => {
    assert.match(outcome.content[0].text, /未声明内容断言/)
  })
  await check('the unverified answer never reaches the model', () => {
    assert.doesNotMatch(outcome.content[0].text, /引用已确认/)
  })
}

{
  const spec = dispatchMetricsToolSpec({ backend: fakeBackend(metricsAnswer()), projectRoot: () => '/project' })
  delete spec.assert
  const { call } = createKernelTool(spec)
  const outcome = await call({})

  await check('the same holds for the metrics declaration', () => {
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /未声明内容断言/)
  })
}

{
  const backend = fakeBackend(null, { throws: new Error('内核不可用：kernel unavailable') })
  const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => '/project' })

  await check('a throwing kernel becomes a structured error', async () => {
    await assert.rejects(() => tool.execute({ findings: [{ title: 'x' }] }, {}), /未通过内容断言/)
  })
  await check('the structured error names the cause', async () => {
    await assert.rejects(() => tool.execute({ findings: [{ title: 'x' }] }, {}), /内核调用失败.*内核不可用/)
  })
  await check('a throwing kernel never produces a verdict', async () => {
    await assert.rejects(() => tool.execute({ findings: [{ title: 'x' }] }, {}), /^(?!.*引用已确认).*$/)
  })
}

{
  const backend = fakeBackend(null, { throws: new Error('内核不可用：kernel unavailable') })
  const tool = createDispatchMetricsToolDefinition({ backend, projectRoot: () => '/project' })

  await check('a throwing kernel becomes a structured error here too', async () => {
    await assert.rejects(() => tool.execute({}, {}), /未通过内容断言/)
  })
  await check('a throwing kernel never produces a zero rate here either', async () => {
    await assert.rejects(() => tool.execute({}, {}), /^(?!.*0 拦截).*$/)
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
    const backend = createBackend({
      command: python,
      args: ['-m', 'core.mcp_server'],
      cwd: home,
      env: { CODEREF_TOOL_PROFILE: 'full', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      timeoutMs: 120_000,
    })
    const started = await backend.start()
    await check('the kernel answers', () => {
      assert.equal(started, true, backend.error)
    })

    const root = mkdtempSync(join(tmpdir(), 'coderef-p0-'))
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'index.js'), 'export function run(x) {\n  return x + 1\n}\n', 'utf8')

    // The knowledge graph has to exist before a verdict can be reached at
    // all: without it the kernel answers "图谱不存在" and there is nothing
    // to verify.
    await backend.call(
      'coderef_memory',
      { project_path: root, action: 'sync', mode: 'full', background: false },
      { timeoutMs: 180_000 },
    )

    const raw = await backend.call(
      'coderef_verify_findings',
      {
        project_path: root,
        background: false,
        findings: [
          { title: 'run 可能未处理空值', file: 'src/index.js', symbols: ['run'], severity: 'major' },
          { title: '引用了不存在的文件', file: 'src/nope.js', severity: 'minor' },
          // 只有文件、没有可核验符号：按 5.X 语义只能证明「文件存在」，
          // 不是「论断成立」。这条专门锁 file_exists_only 不等于 confirmed。
          { title: '文件里可能有硬编码凭据', file: 'src/index.js', severity: 'minor' },
        ],
      },
      { timeoutMs: 180_000 },
    )

    await check('the real kernel answers with a verdict on every finding', () => {
      assert.equal(raw.ok, true)
      assert.equal(raw.results.length, 3)
      for (const finding of raw.results) {
        assert.equal(typeof finding.verdict, 'string')
        assert.ok(finding.verdict.length > 0, 'verdict must not be empty')
        assert.equal(typeof finding.reason, 'string')
        assert.ok(finding.evidence !== undefined, 'evidence must be present')
      }
    })
    await check('the real kernel proves the existing symbol at most partially, and refutes the missing file', () => {
      // 5.X 的判定顺序：符号命中也可能因为入口管线外降级为 partially_confirmed，
      // 所以这里接受 confirmed / partially_confirmed 两种确定性结论；
      // 但不接受任何「无法核验」混进来当作引用已确认以外的第三态混淆。
      const byTitle = new Map(raw.results.map(f => [f.title, f.verdict]))
      const symbolVerdict = byTitle.get('run 可能未处理空值')
      assert.ok(
        symbolVerdict === 'confirmed' || symbolVerdict === 'partially_confirmed',
        `expected confirmed or partially_confirmed for the existing symbol, got ${symbolVerdict}`,
      )
      assert.equal(byTitle.get('引用了不存在的文件'), 'refuted')
    })
    await check('file_exists_only is not a proof: a file-only finding is never confirmed', () => {
      const fileOnly = raw.results.find(f => f.title === '文件里可能有硬编码凭据')
      assert.ok(fileOnly !== undefined, '内核没有返回仅文件存在的那条论断')
      assert.equal(fileOnly.verdict, 'file_exists_only', `仅文件存在应判 file_exists_only，实际 ${fileOnly.verdict}`)
      assert.notEqual(fileOnly.verdict, 'confirmed', 'file_exists_only 不得判为 confirmed')
      assert.match(fileOnly.reason, /仅可证明文件存在|未提取到可核验的符号/)
    })
    await check('the real tally agrees with the real verdicts', () => {
      for (const verdict of ['confirmed', 'refuted', 'partially_confirmed', 'file_exists_only']) {
        assert.equal(
          raw.tally[verdict],
          raw.results.filter(f => f.verdict === verdict).length,
          `tally.${verdict} 与逐条结果不符`,
        )
      }
    })

    const tool = createVerifyFindingsToolDefinition({ backend, projectRoot: () => root })
    const outcome = await tool.execute({
      findings: [
        { title: 'run 可能未处理空值', file: 'src/index.js', symbols: ['run'] },
        { title: '引用了不存在的文件', file: 'src/nope.js' },
        { title: '文件里可能有硬编码凭据', file: 'src/index.js' },
      ],
    }, {})

    await check('the declaration renders the real verdicts', () => {
      const lines = outcome.report.split('\n').filter(line => /^#\d+ /.test(line))
      assert.equal(lines.length, 3, '每条论断都要有一行结论')
      const verdicts = lines.map(line => {
        const matched = /verdict=([a-z_]+)/.exec(line)
        return matched === null ? '' : matched[1]
      })
      assert.deepEqual(verdicts, raw.results.map(f => f.verdict))
      assert.match(outcome.report, /引用不存在 1 条/)
    })
    await check('the declaration never lets a file-only finding borrow the word 引用已确认', () => {
      const fileOnlyLine = outcome.report.split('\n').find(line => line.includes('verdict=file_exists_only'))
      assert.ok(fileOnlyLine !== undefined, '报告里没有 file_exists_only 那一行')
      assert.match(fileOnlyLine, /无法核验/)
      assert.doesNotMatch(fileOnlyLine, /引用已确认/)
      // 汇总行只数真实结论：本轮没有 confirmed，就不许出现「引用已确认 N 条」。
      const unknown = raw.results.filter(f => f.verdict !== 'confirmed' && f.verdict !== 'refuted').length
      assert.ok(outcome.report.includes(`无法核验 ${unknown} 条`), '汇总行没有如实计入无法核验的条数')
    })

    // An observation answer with records on disk: the kernel reads the audit
    // log, so the log has to exist for the numbers to mean anything. The
    // kernel names the file by its own local date, so the local date is used
    // here too — a UTC-named file would be invisible.
    const now = new Date()
    const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
    const logDir = join(root, '.coderef', 'audit_log')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(join(logDir, `${day}.jsonl`), [
      JSON.stringify({ tool: 'coderef_scan', gate: { result: 'hit', hits: ['G-A'] }, memory_digest: { injected: true, available: true } }),
      JSON.stringify({ tool: 'coderef_scan', gate: { result: 'pass' } }),
    ].join('\n') + '\n', 'utf8')

    const observed = await backend.call(
      'coderef_dispatch_metrics',
      { project_path: root, days: 7 },
      { timeoutMs: 60_000 },
    )
    await check('the real kernel counts the records that were written', () => {
      assert.equal(observed.status, 'ok')
      assert.ok(observed.total_calls >= 2, `expected at least 2 records, got ${observed.total_calls}`)
      assert.equal(observed.gate.checked >= 2, true)
      assert.equal(observed.gate.hits >= 1, true)
    })

    const metricsTool = createDispatchMetricsToolDefinition({ backend, projectRoot: () => root })
    const metricsOutcome = await metricsTool.execute({}, {})
    await check('the declaration renders the real hit rate', () => {
      assert.match(metricsOutcome.report, /闸门命中率/)
      assert.doesNotMatch(metricsOutcome.report, /不可算/, 'records exist, so the rate must be computable')
    })

    const probe = createMetricsProbe({ backend, projectRoot: () => root })
    await probe.refresh()
    await check('the probe reports the real counts in a sentence, not a rate', () => {
      assert.match(probe.summary(), /检查了 \d+ 次动手/)
      assert.match(probe.summary(), /次没放行/)
      assert.doesNotMatch(probe.summary(), /命中率|%/, '真实记录下也要说人话，不回报百分比')
    })

    backend.close()
  }
}

console.log(`\n${passed} checks passed\n`)
