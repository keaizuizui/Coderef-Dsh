/**
 * F1/F2/R10 回植：内核前置闸门 warn（context.gate_warnings）、结论信封与新鲜度
 * 硬戳，以及 consumer_contract / remind 提示，在声明 render 尾部按需出现。
 *
 * 断言全部用声明的生产 spec + fake backend（形状照内核真实返回体：
 * core/mcp_server.py:1125-1126 把 gate_warnings 并进 context；audit/scan/report/
 * interpret/arch_gap/arch_verify 的 envelope 来自 core/result_envelope.py +
 * core/freshness_guard.py:176-182；query 的 freshness 是顶层字段）。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import { auditToolSpec, shape } from '../src/tools/declarations/audit.js'
import { queryToolSpec, shapeQueryResult } from '../src/tools/declarations/query.js'
import { shapeDispatchReport } from '../src/tools/declarations/dispatch-report.js'
import { gateWarningLines, envelopeNoticeLines, kernelNoticeLines, withKernelNotices } from '../src/tools/kernel-notices.js'

let passed = 0
const check = (label, fn) => {
  fn()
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

const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

const AUDIT_BASE = {
  status: 'completed',
  tool: 'coderef_audit',
  project_path: '/project',
  report: '# 审计报告\n0 条发现',
  report_path: '',
  summary: { total_files: 1, total_lines: 1, findings: 0, high: 0, medium: 0, low: 0 },
  errors: [],
  envelope: {
    verdict: '审计完成：0 条发现',
    usable_for_decisions: true,
    blocked_by: [],
    owner_actions: { coderef: [], consumer: [] },
    cannot_conclude: ['未发现的问题'],
    guardrails: ['findings=0 不代表无问题'],
    limitations: ['KL-03', 'KL-07'],
    freshness: { artifacts_used: [], code_newer: false, stale_reason: '', refresh_action: '' },
  },
}

const GATE_HIT = {
  id: 'G-A',
  title: '未恢复操作记忆',
  reason: '本次会话尚未恢复操作记忆，先 recover 再产出结论',
  owner: 'consumer',
  owner_actions: ['coderef_operation_memory(action=recover)'],
}

console.log('\n# F1 闸门 warn 能到模型（fake backend 返回 context.gate_warnings）')
{
  const withGate = { ...AUDIT_BASE, context: { gate_warnings: [GATE_HIT] } }
  const { call } = createKernelTool(auditToolSpec({ backend: fakeBackend(withGate), projectRoot: '/project' }))
  const outcome = await call({})
  check('audit：context.gate_warnings 非空 → render 含「内核闸门提示」与建议动作', () => {
    assert.equal(outcome.isError, false)
    const text = textOf(outcome)
    assert.match(text, /\[内核闸门提示\] G-A 未恢复操作记忆：本次会话尚未恢复操作记忆/)
    assert.match(text, /coderef_operation_memory\(action=recover\)/)
    // 原有审计摘要不被破坏
    assert.match(text, /审计完成：/)
  })

  const plainResult = { ...AUDIT_BASE, envelope: { ...AUDIT_BASE.envelope, limitations: [] } }
  const { call: call2 } = createKernelTool(auditToolSpec({ backend: fakeBackend(plainResult), projectRoot: '/project' }))
  const plain = await call2({})
  check('audit：无 gate_warnings / limitations 为空时输出与旧 render 逐字相同', () => {
    const text = textOf(plain)
    assert.equal(text, shape(plainResult, {}, '/project'))
    assert.doesNotMatch(text, /\[内核闸门提示\]|\[已知限制\]|\[结论信封\]|\[新鲜度\]/)
  })

  const dupResult = {
    ...AUDIT_BASE,
    envelope: { ...AUDIT_BASE.envelope, limitations: [] },
    context: { gate_warnings: [GATE_HIT, { ...GATE_HIT }, GATE_HIT] },
  }
  const { call: call3 } = createKernelTool(auditToolSpec({ backend: fakeBackend(dupResult), projectRoot: '/project' }))
  const dup = textOf(await call3({}))
  check('同一条闸门提示只显示一次（去重）', () => {
    const hits = dup.split('\n').filter(line => line.startsWith('[内核闸门提示] G-A'))
    assert.equal(hits.length, 1)
  })
}

console.log('\n# F2 信封 / 新鲜度硬戳（只有对应字段才出现）')
{
  const { call } = createKernelTool(auditToolSpec({ backend: fakeBackend(AUDIT_BASE), projectRoot: '/project' }))
  const auditOut = await call({})
  check('envelope.limitations 非空 → 附 KL 号摘要（指向 consumer_contract）', () => {
    const text = textOf(auditOut)
    assert.match(text, /\[已知限制\] KL-03、KL-07（KL 登记表与使用契约见 consumer_contract）/)
    assert.doesNotMatch(text, /\[结论信封\]/)
    assert.doesNotMatch(text, /\[新鲜度\]/)
  })

  const queryResult = {
    node_count: 3,
    edge_count: 2,
    node_types: { function: 3 },
    edge_types: { CALLS: 2 },
    freshness: {
      artifacts_used: [],
      code_newer: true,
      stale_reason: '代码比产物新: 知识图谱',
      refresh_action: 'coderef_memory(action=sync, mode=incr)',
    },
    context: { gate_warnings: [] },
  }
  const { call: callQuery } = createKernelTool(queryToolSpec({ backend: fakeBackend(queryResult), projectRoot: '/project' }))
  const queryOut = await callQuery({ query_type: 'stats' })
  check('query：freshness.code_newer=true → 附 stale_reason 与 refresh_action', () => {
    const text = textOf(queryOut)
    assert.match(text, /\[新鲜度\] 代码比产物新；代码比产物新: 知识图谱 —— 刷新：coderef_memory\(action=sync, mode=incr\)/)
    assert.ok(text.startsWith('知识图谱：3 节点 / 2 边。'))
  })

  const cleanQuery = { node_count: 1, edge_count: 1, freshness: { code_newer: false, stale_reason: '', refresh_action: '' } }
  const { call: callClean } = createKernelTool(queryToolSpec({
    backend: fakeBackend(cleanQuery), projectRoot: '/project',
  }))
  const cleanOut = await callClean({ query_type: 'stats' })
  check('query：freshness 干净时输出与旧 render 逐字相同', () => {
    assert.equal(textOf(cleanOut), shapeQueryResult(cleanQuery))
    assert.doesNotMatch(textOf(cleanOut), /\[新鲜度\]|\[内核闸门提示\]/)
  })

  check('envelope.usable_for_decisions=false → 附 cannot_conclude 与 blocked_by 摘要', () => {
    const lines = envelopeNoticeLines({
      envelope: {
        verdict: '定标过期：本轮对齐分不可用',
        usable_for_decisions: false,
        blocked_by: [{ id: 'stale_target_arch', owner: 'consumer', human: 'target_arch 已过期，请先重新定标' }],
        cannot_conclude: ['对齐分', '维度得分'],
        limitations: [],
      },
    })
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^\[结论信封\] usable_for_decisions=false：不能下结论：对齐分、维度得分；被挡住：target_arch 已过期/)
  })

  check('没有这些字段时 kernelNoticeLines 为空数组（声明输出不变）', () => {
    assert.deepEqual(kernelNoticeLines({ status: 'ok' }), [])
    assert.deepEqual(kernelNoticeLines(null), [])
    assert.equal(withKernelNotices('原样文本', { ok: true }), '原样文本')
  })

  check('闸门提示最多 3 行（超出折叠为一行计数）', () => {
    const warnings = ['G-A', 'G-B', 'G-C', 'G-D'].map(id => ({ id, title: `闸门${id}`, reason: '未满足', owner_actions: [] }))
    const lines = gateWarningLines({ context: { gate_warnings: warnings } })
    assert.equal(lines.length, 3)
    assert.match(lines[2], /另有 2 项前置条件提示未列出/)
  })
}

console.log('\n# R10 / F3：dispatch_report 附 consumer_contract 与 remind 入口')
{
  check('链报告尾部含 KL/使用契约摘要与 remind 入口（既有字段不变）', () => {
    const text = shapeDispatchReport({
      status: 'ok',
      task_id: 'tid-1',
      envelope: { verdict: '调度完成：remind 链共 1 步', usable_for_decisions: true },
      step_index: [{ id: 'recall', status: 'completed' }],
    })
    assert.match(text, /结论：调度完成：remind 链共 1 步/)
    assert.match(text, /consumer_contract/)
    assert.match(text, /KL-01~KL-09/)
    assert.match(text, /coderef_execute\(intent="remind"\)/)
  })
}

console.log(`\n${passed} checks passed`)
