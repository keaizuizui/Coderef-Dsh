/**
 * `coderef_owasp` 声明的 4 条真断言。
 *
 * 这条工具最容易被误用的是"混同"：把 OWASP LLM Top 10 归并说成 CVE 扫描，
 * 或把 sca 的 CVE 命中说成 LLM 合规问题。所以除了常规的渲染 / 零值降级 /
 * 非法参数 / running 四道闸，还要断言渲染文本里明确写出两者边界。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import {
  assertOwasp,
  LLM_IDS,
  owaspToolSpec,
  shapeOwasp,
} from '../src/tools/declarations/owasp.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 内核替身：记录调用，用固定载荷应答。 */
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
  const spec = owaspToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  const { call, definition } = createKernelTool(spec)
  return { backend, spec, definition, call }
}

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

/** 内核正常产出：2 条 LLM 风险，按编号归并。 */
const VALID = {
  ok: true,
  status: 'completed',
  tool: 'coderef_owasp',
  project_path: '/project',
  // Real kernel shape (handlers_engine.py:162 + owasp_compliance):
  // categories keyed by LLM id, summary.total_findings/covered_count.
  categories: {
    LLM01: {
      code: 'LLM01', name: '提示注入', severity: 'HIGH', covered: true,
      note: '应改为模板参数化',
      findings: [{ title: '用户输入直接拼接系统提示', file: 'src/prompt.js', line: 8 }],
    },
    LLM06: {
      code: 'LLM06', name: '过度代理', severity: 'MEDIUM', covered: true,
      findings: [{ title: '工具调用无人工确认', file: 'src/agent.js', line: 33 }],
    },
  },
  summary: { total_findings: 2, covered_count: 2, uncovered_count: 8, total_files: 12 },
}

/** 内核跑完但零命中：最容易被读成"合规通过"的形状。 */
const ZERO = {
  ok: true,
  status: 'completed',
  tool: 'coderef_owasp',
  project_path: '/project',
  categories: {
    LLM01: { code: 'LLM01', name: '提示注入', severity: 'LOW', covered: false, findings: [] },
  },
  summary: { total_findings: 0, covered_count: 0, uncovered_count: 10, total_files: 12 },
}

console.log('\n# coderef_owasp 声明：四道闸 + 与 sca/CVE 的边界')

await check('1. 正常渲染：LLM01–LLM10 归并明细 + 非 CVE 声明', async () => {
  const { backend, spec, definition, call } = tool(VALID)

  assert.equal(spec.name, 'coderef_owasp')
  assert.equal(spec.kernelTool, 'coderef_owasp')
  assert.equal(typeof spec.buildArgs, 'function')
  assert.equal(typeof spec.assert, 'function')
  assert.equal(typeof spec.render, 'function')
  assert.equal(definition.name, 'coderef_owasp')
  assert.match(spec.description, /LLM01–LLM10/)
  assert.match(spec.description, /不是 CVE/)
  assert.match(spec.description, /coderef_scan/)

  const outcome = await call({ path: 'app', ids: ['LLM01', 'LLM06'] })
  assert.equal(outcome.isError, false)
  assert.equal(backend.calls[0].name, 'coderef_owasp')
  assert.equal(backend.calls[0].args.project_path, 'app')
  assert.equal(backend.calls[0].args.background, false)
  assert.deepEqual(backend.calls[0].args.ids, ['LLM01', 'LLM06'])

  const text = textOf(outcome)
  assert.match(text, /OWASP LLM Top 10/)
  assert.match(text, /LLM01 提示词注入/)
  assert.match(text, /LLM06 过度代理/)
  assert.match(text, /src\/prompt\.js:8/)
  assert.match(text, /用户输入直接拼接系统提示/)
  assert.match(text, /这不是 CVE \/ 依赖漏洞扫描/)
  assert.match(text, /coderef_scan\(tool=sca\)/)
  assert.match(text, /不可混同/)
  assert.match(outcome.summary, /非 CVE \/ 依赖扫描（sca）结论/)
})

await check('2. 零数据降级：零命中不等于合规认证', async () => {
  const { call } = tool(ZERO)
  const outcome = await call({})
  assert.equal(outcome.isError, false)
  const text = textOf(outcome)
  assert.match(text, /零命中/)
  assert.match(text, /不等于合规认证/)
  assert.match(text, /这不是 CVE \/ 依赖漏洞扫描/)
  assert.doesNotMatch(text, /合规通过/)

  const verdict = assertOwasp(ZERO)
  assert.equal(verdict.ok, true)
  assert.match(verdict.summary, /零命中/)
  assert.match(verdict.summary, /不等于合规认证/)
  assert.match(verdict.summary, /不是 CVE/)
})

await check('3. 非法参数 / 计数串台：LLM 编号与 sca 不能混', async () => {
  const backend = fakeBackend(VALID)
  const spec = owaspToolSpec({ backend, projectRoot: '/project', timeoutMs: 1000 })
  const { call } = createKernelTool(spec)

  const badId = await call({ ids: ['LLM99'] })
  assert.equal(badId.isError, true)
  assert.match(badId.error.message, /ids/)
  const emptyId = await call({ ids: [] })
  assert.equal(emptyId.isError, true)
  // 非法参数在 buildArgs 就被挡住，不该惊动内核。
  assert.equal(backend.calls.length, 0)

  // 串台：sca（CVE）的回显不能冒充 LLM Top 10 归并。
  const crosstalk = tool({ ...VALID, tool: 'coderef_scan' })
  const cross = await crosstalk.call({})
  assert.equal(cross.isError, true)
  assert.match(cross.error.message, /串台/)

  // Real-kernel invariants: summary.total_findings must match the per-category
  // arrays, and category keys must stay inside LLM01–LLM10 (no CVE ids).
  const inflated = assertOwasp({ ...VALID, summary: { ...VALID.summary, total_findings: 9 } })
  assert.equal(inflated.ok, false)
  assert.match(inflated.reason, /不符/)
  const outsider = assertOwasp({
    ...VALID,
    categories: { ...VALID.categories, 'CVE-2024-0001': { code: 'CVE-2024-0001', findings: [] } },
  })
  assert.equal(outsider.ok, false)
  assert.match(outsider.reason, /LLM01–LLM10/)
  assert.equal(LLM_IDS.length, 10)
})

await check('4. running 拒绝：进度不是结论', async () => {
  const running = { status: 'running', task_id: 't-owasp-1' }
  const { call } = tool(running)
  const outcome = await call({})
  assert.equal(outcome.isError, true)
  assert.match(outcome.error.message, /running/)

  const verdict = assertOwasp(running)
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /running/)
  // 即便被直接渲染，也不许把运行中写成结论。
  assert.match(shapeOwasp(running), /进度不是结论/)
})

await check('5. R11：out_format=report 透传内核并附中文合规报告（report_markdown）；非法值被挡', async () => {
  const withReport = {
    ...VALID,
    out_format: 'report',
    report_markdown: '# OWASP LLM Top 10 合规报告\n\n## 摘要\n共有 2 条风险信号。',
  }
  const { backend, spec, call } = tool(withReport)
  assert.deepEqual([...spec.parameters.properties.out_format.enum], ['json', 'report'])
  assert.match(spec.description, /report_markdown/)

  const outcome = await call({ out_format: 'report' })
  assert.equal(outcome.isError, false)
  assert.equal(backend.calls[0].args.out_format, 'report')
  const text = textOf(outcome)
  assert.match(text, /中文合规报告/)
  assert.match(text, /OWASP LLM Top 10 合规报告/)
  assert.match(text, /共有 2 条风险信号/)
  // report 只是附加排版：风险口径与「不是 CVE 扫描」边界仍在
  assert.match(text, /这不是 CVE \/ 依赖漏洞扫描/)
  assert.equal(outcome.summary.includes('非 CVE / 依赖扫描（sca）结论'), true)

  // 默认（不传）不送 out_format，内核按 json 返回，渲染里也不出现报告段
  const plain = tool(VALID)
  const plainOut = await plain.call({})
  assert.equal('out_format' in plain.backend.calls[0].args, false)
  assert.doesNotMatch(textOf(plainOut), /中文合规报告/)

  // 非法 out_format 在 buildArgs 被拦下，不惊动内核
  const badBackend = fakeBackend(VALID)
  const bad = createKernelTool(owaspToolSpec({ backend: badBackend, projectRoot: '/project', timeoutMs: 1000 }))
  for (const value of ['html', 'markdown', '']) {
    const failed = await bad.call({ out_format: value })
    assert.equal(failed.isError, true)
    assert.match(failed.error.message, /out_format/)
  }
  assert.equal(badBackend.calls.length, 0)
})

console.log(`\n${passed} passed\n`)
