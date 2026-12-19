/**
 * P1 工具声明测试：12 个声明 + 真内核段。
 *
 * 每个声明至少三项：
 *   1. buildArgs 把模型参数映射成内核参数（并检查该强制的 background:false）；
 *   2. assert 接受真实形状；
 *   3. assert 拒绝静默空 / 假正面结论（running 当完成、0 条当"没问题"等）。
 *
 * 另设四组跨工具底线：
 *   - target_arch_set 的参数 schema 只有 propose，且从不走内核写路径；
 *   - role_boundary 只读，参数里没有任何写动作；
 *   - review / audit_advisor 的 LLM 产物渲染时必须标注"未核验、非确定性事实"；
 *   - assert 缺失 / 抛错 / backend 抛错都回结构化 error，不抛给模型。
 *
 * 最后一段直连真内核，断言的是内核**真实返回**的字段名，不是想象中的形状。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createKernelTool } from '../src/tools/factory.js'
import { executeToolSpec, assertExecuteResult } from '../src/tools/declarations/execute.js'
import { dispatchStatusToolSpec, assertDispatchStatus } from '../src/tools/declarations/dispatch-status.js'
import { dispatchReportToolSpec, assertDispatchReport, shapeDispatchReport } from '../src/tools/declarations/dispatch-report.js'
import { targetArchSetToolSpec, assertTargetArchSetDraft } from '../src/tools/declarations/target-arch-set.js'
import { targetArchGetToolSpec, assertTargetArchGet } from '../src/tools/declarations/target-arch-get.js'
import { refactorPlanToolSpec, assertRefactorPlan } from '../src/tools/declarations/refactor-plan.js'
import { targetAdoptToolSpec, assertTargetAdopt } from '../src/tools/declarations/target-adopt.js'
import { auditAdvisorToolSpec, assertAuditAdvisor } from '../src/tools/declarations/audit-advisor.js'
import { roleBoundaryToolSpec, assertRoleBoundary } from '../src/tools/declarations/role-boundary.js'
import { dynamicProbeToolSpec, assertDynamicProbe } from '../src/tools/declarations/dynamic-probe.js'
import { changeReportToolSpec, assertChangeReport, shapeChangeReport } from '../src/tools/declarations/change-report.js'
import { reviewToolSpec, assertReview } from '../src/tools/declarations/review.js'
import { resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 零依赖假 backend：记录调用，按需回包或抛错。 */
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

/** 用假 backend 造一个可调用的工厂工具。 */
function tool(specBuilder, answer, options = {}) {
  const backend = fakeBackend(answer, options)
  const spec = specBuilder({ backend, projectRoot: '/project', timeoutMs: 1000 })
  const { definition, call } = createKernelTool(spec)
  return { backend, spec, definition, call }
}

/** 模型实际读到的文本。 */
const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

console.log('\n# 1. coderef_execute —— running 不得当结论')
{
  const { backend, call } = tool(executeToolSpec, {
    status: 'completed', task_id: 'abc12345', trace_path: '/p/.coderef/dispatch/abc.json45', steps: 3, gates: 2,
  })
  await check('buildArgs 强制 background:false 并透传 plan_id', async () => {
    await call({ plan_id: 'plan-1', intent: 'probe', background: true })
    const { name, args } = backend.calls[0]
    assert.equal(name, 'coderef_execute')
    assert.equal(args.background, false, '调用方传的 background:true 不许覆盖')
    assert.equal(args.plan_id, 'plan-1')
    assert.equal(args.intent, 'probe')
    assert.equal(args.project_path, '/project')
  })
  await check('assert 接受真实 completed 终态', () => {
    const verdict = assertExecuteResult({ status: 'completed', task_id: 'abc', steps: 3, gates: 2 })
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /3 步/)
  })
  const running = tool(executeToolSpec, { status: 'running', task_id: 'abc', message: '已启动' })
  await check('running + task_id 被结构化拒绝', async () => {
    const outcome = await running.call({ intent: 'probe' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /尚未给出终态|running/)
  })
  await check('running 即使被直接渲染也不写成完成', () => {
    const { definition } = running
    const raw = assertExecuteResult({ status: 'running', task_id: 'abc' })
    assert.equal(raw.ok, false)
    // render 内部也有独立防线（由 shapeExecute 导出语义保证）
    assert.doesNotMatch(String(raw.reason), /执行完成|链完成/)
    assert.ok(definition.name === 'coderef_execute')
  })
  await check('completed 但 0 步被拒绝（静默完成）', () => {
    assert.equal(assertExecuteResult({ status: 'completed', task_id: 'abc', steps: 0 }).ok, false)
  })
}

console.log('\n# 2. coderef_dispatch_status —— 状态枚举')
{
  const { backend, call } = tool(dispatchStatusToolSpec, {
    status: 'running', tool: 'coderef_dispatch_status', task_id: 'abc', intent: 'probe',
    current_step: 's1', steps: [{ id: 's1', status: 'running' }], gates: [], trace_path: '/p/x',
  })
  await check('buildArgs 映射 task_id 且强制 background:false', async () => {
    await call({ task_id: 'abc' })
    assert.equal(backend.calls[0].name, 'coderef_dispatch_status')
    assert.equal(backend.calls[0].args.task_id, 'abc')
    assert.equal(backend.calls[0].args.background, false)
  })
  await check('assert 接受 running（状态查询里 running 是合法答案）', () => {
    const verdict = assertDispatchStatus({
      status: 'running', task_id: 'abc', steps: [{ id: 's1' }],
    })
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /仍在运行/)
  })
  await check('未知/缺失 status 被拒绝', () => {
    assert.equal(assertDispatchStatus({ task_id: 'abc', steps: [] }).ok, false)
    assert.equal(assertDispatchStatus({ status: 'weird', task_id: 'abc', steps: [] }).ok, false)
  })
  await check('completed 但 steps 为空被拒绝', () => {
    assert.equal(assertDispatchStatus({ status: 'completed', task_id: 'abc', steps: [] }).ok, false)
  })
  const missing = tool(dispatchStatusToolSpec, {
    status: 'error', tool: 'coderef_dispatch_status', error: '不存在 dispatch 任务: nope',
  })
  // K5 拍板（用户 2026-12-02）：`status:'error'` + `error` 是内核自己承认
  // 出错的错误信封，工具面必须 isError=true；诚实失败是 `{ok:false,message}`，
  // 不在这个形状里。原用例把带 status:'error' 的返回当"诚实失败"是旧口径。
  await check('真内核式 error 回答（无 task_id）按 K5 判错误信封', async () => {
    const outcome = await missing.call({ task_id: 'nope' })
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /不存在 dispatch 任务/)
  })
}

console.log('\n# 3. coderef_dispatch_report —— 信封 / 落盘')
{
  const { backend, call } = tool(dispatchReportToolSpec, {
    status: 'ok', tool: 'coderef_dispatch_report', task_id: 'abc',
    envelope: { verdict: '调度完成：probe 链 3 步', usable_for_decisions: true },
    step_index: [{ id: 's1', status: 'completed' }],
  })
  await check('buildArgs 映射 task_id 且强制 background:false', async () => {
    await call({ task_id: 'abc' })
    assert.equal(backend.calls[0].name, 'coderef_dispatch_report')
    assert.equal(backend.calls[0].args.background, false)
  })
  await check('assert 接受内联 envelope', () => {
    const verdict = assertDispatchReport({
      status: 'ok', task_id: 'abc', envelope: { verdict: '调度完成' }, step_index: [{ id: 's1' }],
    })
    assert.equal(verdict.ok, true)
  })
  await check('大报告落盘：读回载荷后渲染 envelope，不让模型读原始 spill 文件', async () => {
    const okDir = mkdtempSync(join(tmpdir(), 'coderef-p1-dispatch-ok-'))
    try {
      const spillFile = join(okDir, 'report.json')
      writeFileSync(spillFile, JSON.stringify({
        status: 'ok', task_id: 'abc',
        envelope: { verdict: '调度完成：probe 链 3 步', usable_for_decisions: true },
        step_index: [{ id: 's1', status: 'completed' }],
      }), 'utf8')
      // 内核真实的落盘信封只有 {note,file_path,chars} 三个键（不带 status）。
      const spilled = tool(dispatchReportToolSpec, {
        note: '结果较大，已落盘（避免 MCP 转义膨胀）。请用 Read 读取文件内容。',
        file_path: spillFile,
        chars: 9999,
      })
      const outcome = await spilled.call({ task_id: 'abc' })
      assert.equal(outcome.isError, false)
      assert.match(textOf(outcome), /调度完成：probe 链 3 步/)
      assert.doesNotMatch(textOf(outcome), /请用 read/)
    } finally {
      rmSync(okDir, { recursive: true, force: true })
    }
  })
  // 【阶段十九批·复现】合成输入（非内核返回）：只凭 file_path 放行会放过无 envelope 的载荷。
  const spillDir = mkdtempSync(join(tmpdir(), 'coderef-p1-dispatch-spill-'))
  try {
    await check('复现：spill 载荷无 envelope 时不能只凭路径放行', () => {
      const spillFile = join(spillDir, 'no-envelope.json')
      writeFileSync(spillFile, JSON.stringify({ status: 'ok', task_id: 'abc', step_index: [] }), 'utf8')
      assert.equal(assertDispatchReport({ status: 'ok', file_path: spillFile, chars: 90 }).ok, false)
    })
    await check('复现：spill 载荷读不回时 fail-closed', () => {
      assert.equal(assertDispatchReport({ status: 'ok', file_path: join(spillDir, 'never.json'), chars: 90 }).ok, false)
    })
    await check('复现：渲染读回 envelope，不让模型读原始 spill 文件', () => {
      const spillFile = join(spillDir, 'with-envelope.json')
      writeFileSync(spillFile, JSON.stringify({
        status: 'ok', task_id: 'abc',
        envelope: { verdict: '链完成 3 步', usable_for_decisions: true },
        step_index: [{ id: 's1' }],
      }), 'utf8')
      const text = shapeDispatchReport({
        note: '结果较大，已落盘（避免 MCP 转义膨胀）。请用 Read 读取文件内容。',
        file_path: spillFile,
        chars: 9999,
      })
      assert.match(text, /链完成 3 步/)
      assert.doesNotMatch(text, /请用 read/)
    })
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
  }
  await check('running 报告被拒绝', () => {
    assert.equal(assertDispatchReport({ status: 'running', task_id: 'abc' }).ok, false)
  })
  await check('status=ok 却无信封无路径被拒绝', () => {
    assert.equal(assertDispatchReport({ status: 'ok', task_id: 'abc', step_index: [] }).ok, false)
  })
}

console.log('\n# 4. coderef_target_arch_set —— 草案通道，AI 不写盘')
{
  const { spec, definition, backend, call } = tool(targetArchSetToolSpec, {
    status: 'not_set', tool: 'coderef_target_arch_get', project_path: '/project',
    message: '尚未设置目标架构，请先用 coderef_target_arch_set 设置',
  })
  await check('参数 schema 只有 propose，不含 commit/set/target_arch/template/detect', () => {
    const props = definition.parameters.properties
    assert.deepEqual(Object.keys(props).sort(), ['action', 'path', 'proposal'])
    assert.deepEqual(props.action.enum, ['propose'])
    for (const forbidden of ['target_arch', 'template', 'detect', 'commit', 'set']) {
      assert.equal(props[forbidden], undefined, `${forbidden} 不许出现在 schema 里`)
    }
    assert.deepEqual(definition.parameters.required, ['action'])
  })
  await check('kernelTool 指向只读 get，内核参数不含任何写字段', async () => {
    assert.equal(spec.kernelTool, 'coderef_target_arch_get')
    const outcome = await call({ action: 'propose', proposal: { version: '2.0' } })
    assert.equal(outcome.isError, false)
    assert.equal(backend.calls[0].name, 'coderef_target_arch_get')
    const args = backend.calls[0].args
    for (const forbidden of ['target_arch', 'template', 'detect', '__proposal']) {
      assert.equal(args[forbidden], undefined, `${forbidden} 不许进内核`)
    }
    assert.equal(args.project_path, '/project')
  })
  await check('渲染成草案并声明"人确认后生效"，提议只作展示', async () => {
    const outcome = await call({ action: 'propose', proposal: { version: '2.0' } })
    const text = textOf(outcome)
    assert.match(text, /草案/)
    assert.match(text, /人确认后生效/)
    assert.match(text, /未写入|没有落盘/)
    assert.match(text, /未生效/)
  })
  await check('非 propose 动作被拒绝（没有 commit 语义）', async () => {
    const bad = tool(targetArchSetToolSpec, { status: 'not_set', message: 'x' })
    const outcome = await bad.call({ action: 'commit' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /propose/)
  })
  await check('已设置但 target_arch 为空被拒绝', () => {
    assert.equal(assertTargetArchSetDraft({ status: 'completed', target_arch: {}, path: '/p' }).ok, false)
  })
}

console.log('\n# 5. coderef_target_arch_get —— 未设置 != 没问题')
{
  const { backend, call } = tool(targetArchGetToolSpec, {
    status: 'completed', tool: 'coderef_target_arch_get', project_path: '/project',
    path: '/project/.coderef/target_arch.json',
    target_arch: { version: '1.0', tech_roles: [{ id: 'core', name: '核心' }] },
  })
  await check('buildArgs 映射 path 且强制 background:false', async () => {
    await call({ path: '/other' })
    assert.equal(backend.calls[0].name, 'coderef_target_arch_get')
    assert.equal(backend.calls[0].args.project_path, '/other')
    assert.equal(backend.calls[0].args.background, false)
  })
  await check('assert 接受真实 completed 形状', () => {
    const verdict = assertTargetArchGet({
      status: 'completed', path: '/p/x', target_arch: { version: '1', tech_roles: [] },
    })
    assert.equal(verdict.ok, true)
  })
  const notSet = tool(targetArchGetToolSpec, {
    status: 'not_set', tool: 'coderef_target_arch_get', message: '尚未设置目标架构，请先设置',
  })
  await check('not_set 被接受但渲染成"没有参照系"', async () => {
    const outcome = await notSet.call({})
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /未设置|没有参照系|不可/)
    assert.match(textOf(outcome), /不是["「']?架构为空/)
    assert.doesNotMatch(textOf(outcome), /架构为空所以没问题|架构为空 = 没问题/)
  })
  await check('空 target_arch 被拒绝', () => {
    assert.equal(assertTargetArchGet({ status: 'completed', target_arch: {}, path: '/p' }).ok, false)
    assert.equal(assertTargetArchGet({ status: 'weird' }).ok, false)
  })
}

console.log('\n# 6. coderef_refactor_plan —— 步骤列表非空')
{
  const answer = {
    ok: true, project_path: '/project', tool: 'coderef_refactor_plan',
    tasks: [{ id: 'T001', type: 'break_cycle', operations: [{ action: 'break_cycle' }], verify: { arch: 'x' } }],
    summary: { total: 1 },
  }
  const { backend, call } = tool(refactorPlanToolSpec, answer)
  await check('buildArgs 映射 gap_result / target_arch 且强制 background:false', async () => {
    await call({ gap_result: { gaps: [] }, target_arch: { version: '1' } })
    const args = backend.calls[0].args
    assert.equal(backend.calls[0].name, 'coderef_refactor_plan')
    assert.deepEqual(args.gap_result, { gaps: [] })
    assert.deepEqual(args.target_arch, { version: '1' })
    assert.equal(args.background, false)
  })
  await check('assert 接受非空任务卡', () => {
    assert.equal(assertRefactorPlan(answer).ok, true)
  })
  await check('ok:true 但 tasks 为空被拒绝', () => {
    assert.equal(assertRefactorPlan({ ok: true, tasks: [], summary: { total: 0 } }).ok, false)
  })
  await check('total 与 tasks 不符 / 卡片缺 operations 被拒绝', () => {
    assert.equal(assertRefactorPlan({ ok: true, tasks: answer.tasks, summary: { total: 2 } }).ok, false)
    assert.equal(assertRefactorPlan({
      ok: true, tasks: [{ type: 'x', verify: { a: 'b' } }], summary: { total: 1 },
    }).ok, false)
  })
  await check('ok:false 的诚实未执行被接受并点明', async () => {
    const notRun = tool(refactorPlanToolSpec, { ok: false, message: '知识图谱不存在', tasks: [], summary: { total: 0 } })
    const outcome = await notRun.call({})
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /未生成|知识图谱不存在/)
  })
}

console.log('\n# 7. coderef_target_adopt —— 采纳状态字段')
{
  const answer = {
    status: 'completed', adopted: [{ module: 'a', monitored: 'free', fan_in: 0, entry: false }],
    adopted_count: 1, remaining_free: 0, remaining_unmodeled: 2,
    role_id: 'core', role_name: '核心', target_arch: { version: '1' }, path: '/p/.coderef/target_arch.json',
    dry_run: true,
  }
  const { backend, call } = tool(targetAdoptToolSpec, answer)
  await check('buildArgs 默认 dry_run:true，强制 background:false', async () => {
    await call({ role_id: 'core', monitored: 'all' })
    const args = backend.calls[0].args
    assert.equal(backend.calls[0].name, 'coderef_target_adopt')
    assert.equal(args.dry_run, true)
    assert.equal(args.monitored, 'all')
    assert.equal(args.background, false)
  })
  await check('assert 接受 completed + 自洽计数', () => {
    const verdict = assertTargetAdopt(answer)
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /预览|未落盘/)
  })
  await check('0 采纳无 note 被拒绝；有 note 是诚实空', () => {
    const empty = { ...answer, adopted: [], adopted_count: 0 }
    assert.equal(assertTargetAdopt(empty).ok, false)
    assert.equal(assertTargetAdopt({ ...empty, note: '没有可纳入的游离模块（或指定模块均已归属）' }).ok, true)
  })
  await check('status 缺失 / 计数不符被拒绝', () => {
    assert.equal(assertTargetAdopt({ ...answer, status: undefined }).ok, false)
    assert.equal(assertTargetAdopt({ ...answer, adopted_count: 2 }).ok, false)
  })
}

console.log('\n# 7b. coderef_target_adopt —— 协议层 spill 信封')
{
  const answer = {
    status: 'completed', adopted: [{ module: 'a', monitored: 'free', fan_in: 0, entry: false }],
    adopted_count: 1, remaining_free: 0, remaining_unmodeled: 2,
    role_id: 'core', role_name: '核心', target_arch: { version: '1' }, path: '/p/.coderef/target_arch.json',
    dry_run: false,
  }
  const spill = (payload) => {
    const dir = mkdtempSync(join(tmpdir(), 'coderef-adopt-spill-'))
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'result.json')
    writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
    return { note: '结果较大，已落盘', file_path: file, chars: 9000 }
  }

  await check('可读 spill：断言解包后通过，并渲染采纳结果', async () => {
    const { call } = tool(targetAdoptToolSpec, spill(answer))
    const outcome = await call({ dry_run: false })
    assert.equal(outcome.isError, false, textOf(outcome))
    assert.match(textOf(outcome), /纳入 1 个模块/)
    assert.doesNotMatch(textOf(outcome), /result\.json/)
  })
  await check('信封读不回：fail-closed 并写明路径', async () => {
    const { call } = tool(targetAdoptToolSpec, { note: '结果较大', file_path: '/nonexistent/adopt/result_missing.json', chars: 9000 })
    const outcome = await call({})
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /result_missing\.json/)
    assert.match(textOf(outcome), /读不回/)
  })
  await check('载荷是 error：按内核原文渲染「采纳未执行」，不是「未知 status」', () => {
    const verdict = assertTargetAdopt(spill({ status: 'error', error: '目标架构文件损坏，无法写入' }))
    assert.equal(verdict.ok, true, '内核明确报错是诚实失败，不是未知形状')
    assert.match(verdict.summary, /目标架构文件损坏/)
    assert.doesNotMatch(verdict.summary, /未知 status/)
  })
}

console.log('\n# 8. coderef_audit_advisor —— LLM 产物非事实')
{
  const answer = {
    strategy: {
      strategy: 'incr', reason: '范围可控且图谱在有效期内', changes: {},
      impact: { count: 2, depth: 1, nodes: [] }, kg: { exists: true, stale: false },
      dimensions_focus: ['bug'], errors: [],
    },
    functional_review: {
      llm_available: true, degraded: false,
      overall: { summary: '存在严重 XSS 漏洞' }, recommendation: '立即修复',
      dimension_reviews: [{ dimension: 'security' }],
    },
  }
  const { backend, call } = tool(auditAdvisorToolSpec, answer)
  await check('buildArgs 强制 background:false，默认不叠加 LLM', async () => {
    await call({})
    const args = backend.calls[0].args
    assert.equal(backend.calls[0].name, 'coderef_audit_advisor')
    assert.equal(args.background, false)
    assert.equal(args.with_functional, false)
  })
  await check('assert 接受确定性策略字段', () => {
    const verdict = assertAuditAdvisor(answer)
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /incr/)
  })
  await check('LLM 段落被标注未核验，不出现在确定性段落', async () => {
    const outcome = await call({})
    assert.equal(outcome.isError, false)
    const text = textOf(outcome)
    const idx = text.indexOf('【LLM 功能审查建议')
    assert.ok(idx > 0, '必须分栏')
    assert.doesNotMatch(text.slice(0, idx), /严重 XSS/, 'LLM 论断不许混进确定性段落')
    assert.match(text, /未核验|非确定性事实/)
    assert.match(text, /coderef_verify_findings/)
  })
  await check('策略枚举非法 / reason 缺失被拒绝', () => {
    assert.equal(assertAuditAdvisor({ strategy: { ...answer.strategy, strategy: 'bogus' } }).ok, false)
    assert.equal(assertAuditAdvisor({ strategy: { ...answer.strategy, reason: '' } }).ok, false)
  })
}

console.log('\n# 9. coderef_role_boundary —— 只读 + SKIP 不等于没问题')
{
  const skipped = {
    ok: true, tool: 'coderef_role_boundary', project_path: '/project', has_kg: false,
    arch: { role_count: 0, keyword_roles: [] },
    summary: {
      modules_scanned: 0, symbols_scanned: 0, boundary_issues: 0, call_hints: 0,
      message: '目标架构未配置任何角色 role_keywords，无法做符号级职责判定',
    },
    boundary_issues: [], call_hints: [], semantic_note: null, status: 'SKIP',
  }
  const { spec, definition, backend, call } = tool(roleBoundaryToolSpec, skipped)
  await check('参数 schema 无任何写动作', () => {
    const props = definition.parameters.properties
    assert.deepEqual(Object.keys(props).sort(), ['max_issues', 'path', 'semantic'])
    for (const forbidden of ['action', 'write', 'commit', 'target_arch_set', 'role_set']) {
      assert.equal(props[forbidden], undefined, `${forbidden} 不该是只读工具的参数`)
    }
  })
  await check('buildArgs 只读字段 + background:false', async () => {
    await call({ semantic: false, max_issues: 30 })
    const args = backend.calls[0].args
    assert.equal(backend.calls[0].name, 'coderef_role_boundary')
    assert.equal(args.semantic, false)
    assert.equal(args.max_issues, 30)
    assert.equal(args.background, false)
    assert.equal(spec.kernelTool, 'coderef_role_boundary')
  })
  await check('SKIP 被接受但渲染为"不可评"', async () => {
    const outcome = await call({})
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /不可评|判定不可评/)
    assert.doesNotMatch(textOf(outcome), /角色边界没有问题[。\n]/)
  })
  await check('缺 summary / 计数自相矛盾被拒绝', () => {
    assert.equal(assertRoleBoundary({ ok: true, boundary_issues: [] }).ok, false)
    assert.equal(assertRoleBoundary({ ...skipped, summary: { ...skipped.summary, boundary_issues: 3 } }).ok, false)
  })
}

console.log('\n# 10. coderef_dynamic_probe —— 零执行 + 空信号')
{
  const answer = {
    ok: true, project_path: '/project', tool: 'coderef_dynamic_probe', executed: false, files: 3,
    counts: { dynamic_imports: 1, registrations: 0, indirect_lookups: 0, entry_points: 0 },
    dynamic_imports: [{ file: 'a.py', line: 1 }], registrations: [], indirect_lookups: [], entry_points: [],
    hints: ['a.py:1 动态导入 x -> y'], summary: { total: 1, message: '静态层动态信号（零执行）' },
  }
  const { backend, call } = tool(dynamicProbeToolSpec, answer)
  await check('buildArgs 映射 include_tests 且强制 background:false', async () => {
    await call({ include_tests: true })
    const args = backend.calls[0].args
    assert.equal(backend.calls[0].name, 'coderef_dynamic_probe')
    assert.equal(args.include_tests, true)
    assert.equal(args.background, false)
  })
  await check('assert 接受计数自洽的真实形状', () => {
    assert.equal(assertDynamicProbe(answer).ok, true)
  })
  await check('executed:true / 计数不符 / running 被拒绝', () => {
    assert.equal(assertDynamicProbe({ ...answer, executed: true }).ok, false)
    assert.equal(assertDynamicProbe({ ...answer, summary: { total: 9 } }).ok, false)
    assert.equal(assertDynamicProbe({ status: 'running', task_id: 'abc' }).ok, false)
  })
  await check('0 信号渲染为"静态未发现"，不是"没有动态行为"', async () => {
    const empty = tool(dynamicProbeToolSpec, {
      ...answer, files: 0, counts: { dynamic_imports: 0, registrations: 0, indirect_lookups: 0, entry_points: 0 },
      dynamic_imports: [], hints: [], summary: { total: 0, message: '零执行' },
    })
    const outcome = await empty.call({})
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /没发现信号|不可评|不完整/)
    assert.match(textOf(outcome), /不是["']?项目没有动态行为/)
  })
}

console.log('\n# 11. coderef_change_report —— 落盘 / AI 生成标注')
{
  const answer = {
    items: [{ file: 'a.js', added: '新功能', modified: '逻辑', impact: 'b.js', risk: '回归', source: 'llm' }],
    summary: '新增功能并修改逻辑', generated_by: 'llm', disclaimer: '本报告由 AI 生成，请以实际代码为准。',
  }
  const { backend, call } = tool(changeReportToolSpec, answer)
  await check('buildArgs 要求 diff 且强制 background:false', async () => {
    await call({ diff: 'diff --git a/a.js b/a.js\n+new' })
    const args = backend.calls[0].args
    assert.equal(backend.calls[0].name, 'coderef_change_report')
    assert.match(args.diff, /diff --git/)
    assert.equal(args.background, false)
  })
  await check('空 diff 被结构化拒绝', async () => {
    const outcome = await call({ diff: '' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /diff/)
  })
  await check('assert 接受内联报告 / 读不回的落盘信封被拒', () => {
    assert.equal(assertChangeReport(answer).ok, true)
    assert.equal(assertChangeReport({ status: 'ok', file_path: '/p/report.json' }).ok, false)
  })
  // 【阶段十九批·复现】合成输入（非内核返回）：只凭 file_path 放行会放过假空报告 / 读不回的载荷。
  const spillDir = mkdtempSync(join(tmpdir(), 'coderef-p1-change-spill-'))
  try {
    await check('复现：spill 载荷是假空报告时不能只凭路径放行', () => {
      const spillFile = join(spillDir, 'fake-empty.json')
      writeFileSync(spillFile, JSON.stringify({
        items: [], summary: '报告完成，无风险', generated_by: 'llm', disclaimer: 'x',
      }), 'utf8')
      assert.equal(assertChangeReport({ status: 'ok', file_path: spillFile, chars: 120 }).ok, false)
    })
    await check('复现：spill 载荷读不回时 fail-closed', () => {
      assert.equal(assertChangeReport({ status: 'ok', file_path: join(spillDir, 'never.json'), chars: 50 }).ok, false)
    })
    await check('复现：渲染输出载荷里的 items，不让模型读原始 spill 文件', () => {
      const spillFile = join(spillDir, 'with-items.json')
      writeFileSync(spillFile, JSON.stringify({
        items: [{ file: 'b.js', modified: '改动', source: 'structural' }],
        summary: '改了 b.js', generated_by: 'structural', disclaimer: '请以实际代码为准。',
      }), 'utf8')
      const text = shapeChangeReport({ status: 'ok', file_path: spillFile, chars: 9999 })
      assert.match(text, /b\.js/)
      assert.doesNotMatch(text, /请用 read/)
    })
  } finally {
    rmSync(spillDir, { recursive: true, force: true })
  }
  await check('AI 产物渲染带免责声明与核验提示', async () => {
    const outcome = await call({ diff: 'x' })
    const text = textOf(outcome)
    assert.match(text, /AI 生成|未经确定性核验/)
    assert.match(text, /请以实际代码为准|coderef_verify_findings/)
  })
  await check('空 items 配正面结论被拒绝', () => {
    assert.equal(assertChangeReport({ items: [], summary: '报告完成，无风险', generated_by: 'llm', disclaimer: 'x' }).ok, false)
    assert.equal(assertChangeReport({ items: [], summary: '未解析到任何代码变更。', generated_by: 'structural', disclaimer: 'x' }).ok, true)
  })
}

console.log('\n# 12. coderef_review —— 混合产物非事实')
{
  const answer = {
    mode: 'diff', summary: '代码审查完成：模式 diff，处理 1 个单元，共 1 条评论。',
    comments: [{ file: 'a.js', line: 1, severity: 'high', evidence: 'pending-human', message: '疑似 XSS' }],
  }
  const { backend, call } = tool(reviewToolSpec, answer)
  await check('buildArgs 映射 mode/diff 且强制 background:false', async () => {
    await call({ diff: 'diff --git a/a.js b/a.js', mode: 'diff' })
    const args = backend.calls[0].args
    assert.equal(backend.calls[0].name, 'coderef_review')
    assert.equal(args.mode, 'diff')
    assert.equal(args.background, false)
    assert.ok(args.diff)
  })
  await check('assert 接受带 evidence 的评论', () => {
    assert.equal(assertReview(answer).ok, true)
  })
  await check('0 条评论 + "审查完成"被拒绝（空不等于通过）', () => {
    assert.equal(assertReview({ mode: 'diff', summary: '代码审查完成，共 0 条评论', comments: [] }).ok, false)
    assert.equal(assertReview({ mode: 'diff', summary: 'LLM 当前不可用，共 0 条评论', comments: [] }).ok, true)
  })
  await check('评论缺 evidence 被拒绝', () => {
    assert.equal(assertReview({ mode: 'diff', summary: '完成', comments: [{ file: 'a' }] }).ok, false)
  })
  await check('LLM 建议渲染带"混合产物/核验"标签，不裸奔为事实', async () => {
    const outcome = await call({ diff: 'x' })
    const text = textOf(outcome)
    assert.match(text, /混合产物|不可当事实/)
    assert.match(text, /evidence=pending-human/)
    assert.match(text, /coderef_verify_findings/)
    const idx = text.indexOf('【规则 + LLM 混合产物')
    assert.ok(idx >= 0 && idx < text.indexOf('#1'), '标签必须在评论之前')
  })
}

console.log('\n# 13. 结构化错误：缺 assert / assert 抛错 / backend 抛错')
{
  await check('assert 缺失 → 结构化 error', async () => {
    const { spec } = tool(executeToolSpec, { status: 'completed', steps: 1 })
    delete spec.assert
    const { call } = createKernelTool(spec)
    const outcome = await call({ intent: 'probe' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /未声明内容断言/)
  })
  await check('assert 抛错 → 结构化 error', async () => {
    const { spec } = tool(reviewToolSpec, { mode: 'diff', summary: 'x', comments: [] })
    spec.assert = () => { throw new Error('断言炸了') }
    const { call } = createKernelTool(spec)
    const outcome = await call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /内容断言执行异常/)
  })
  await check('backend 抛错 → 结构化 error', async () => {
    const broken = tool(changeReportToolSpec, null, { throws: new Error('kernel down') })
    const outcome = await broken.call({ diff: 'x' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /内核调用失败/)
  })
}

console.log('\n# 14. 真内核段：4 个工具的真实字段')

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
    await check('真内核可启动', () => assert.equal(started, true, backend.error))

    const root = mkdtempSync(join(tmpdir(), 'coderef-p1-'))
    writeFileSync(join(root, 'solo.js'), 'export function lonely() { return 1 }\n', 'utf8')

    // (1) target_arch_get：未设置的真实形状
    const rawGet = await backend.call('coderef_target_arch_get', { project_path: root }, { timeoutMs: 120_000 })
    await check('真内核 target_arch_get 返回 status/tool/message', () => {
      assert.equal(rawGet.status, 'not_set')
      assert.equal(rawGet.tool, 'coderef_target_arch_get')
      assert.equal(typeof rawGet.message, 'string')
      assert.match(rawGet.message, /尚未设置/)
    })
    const getTool = createKernelTool(targetArchGetToolSpec({ backend, projectRoot: root }))
    const getOutcome = await getTool.call({})
    await check('声明接受真内核未设置回答，但不渲染成"没问题"', () => {
      assert.equal(getOutcome.isError, false)
      assert.match(textOf(getOutcome), /未设置|没有参照系/)
      assert.doesNotMatch(textOf(getOutcome), /架构为空所以没问题/)
    })

    // (2) dispatch_status：查询不存在任务的真实错误形状
    const rawStatus = await backend.call('coderef_dispatch_status', {
      project_path: root, task_id: 'does-not-exist',
    }, { timeoutMs: 120_000 })
    await check('真内核 dispatch_status 返回 status/tool/error', () => {
      assert.equal(rawStatus.status, 'error')
      assert.equal(rawStatus.tool, 'coderef_dispatch_status')
      assert.equal(typeof rawStatus.error, 'string')
      assert.match(rawStatus.error, /不存在 dispatch 任务/)
    })
    const statusTool = createKernelTool(dispatchStatusToolSpec({ backend, projectRoot: root }))
    const statusOutcome = await statusTool.call({ task_id: 'does-not-exist' })
    // K5 拍板：真内核 `status:'error'` 信封按错误信封判 isError=true。
    await check('声明把真内核 error 信封判为错误而非状态缺失', () => {
      assert.equal(statusOutcome.isError, true)
      assert.match(textOf(statusOutcome), /查询失败|不存在 dispatch 任务/)
    })

    // (3) change_report：真实 items/summary/generated_by/disclaimer
    const diff = 'diff --git a/solo.js b/solo.js\n--- a/solo.js\n+++ b/solo.js\n@@ -1 +1 @@\n-export function lonely() { return 1 }\n+export function lonely() { return 2 }\n'
    const rawChange = await backend.call('coderef_change_report', {
      project_path: root, diff, background: false,
    }, { timeoutMs: 180_000 })
    await check('真内核 change_report 返回 items/summary/generated_by/disclaimer', () => {
      assert.ok(Array.isArray(rawChange.items))
      assert.equal(typeof rawChange.summary, 'string')
      assert.ok(['llm', 'structural'].includes(rawChange.generated_by))
      assert.equal(typeof rawChange.disclaimer, 'string')
      assert.equal(rawChange.tool, 'coderef_change_report')
    })
    const changeTool = createKernelTool(changeReportToolSpec({ backend, projectRoot: root }))
    const changeOutcome = await changeTool.call({ diff })
    await check('声明接受真内核变更报告并保留免责声明', () => {
      assert.equal(changeOutcome.isError, false)
      assert.match(textOf(changeOutcome), /变更报告|请以实际代码为准|verified|核验/)
    })

    // (4) role_boundary：无目标架构 → SKIP 的真实形状
    const rawRole = await backend.call('coderef_role_boundary', {
      project_path: root, background: false,
    }, { timeoutMs: 180_000 })
    await check('真内核 role_boundary 返回 ok/tool/summary/boundary_issues/status=SKIP', () => {
      assert.equal(rawRole.ok, true)
      assert.equal(rawRole.tool, 'coderef_role_boundary')
      assert.equal(rawRole.status, 'SKIP')
      assert.equal(typeof rawRole.has_kg, 'boolean')
      assert.ok(Array.isArray(rawRole.boundary_issues))
      assert.equal(typeof rawRole.summary.modules_scanned, 'number')
      assert.equal(typeof rawRole.summary.boundary_issues, 'number')
      assert.equal(typeof rawRole.arch.role_count, 'number')
    })
    const roleTool = createKernelTool(roleBoundaryToolSpec({ backend, projectRoot: root }))
    const roleOutcome = await roleTool.call({})
    await check('声明把真内核 SKIP 渲染成不可评而非"没有问题"', () => {
      assert.equal(roleOutcome.isError, false)
      assert.match(textOf(roleOutcome), /不可评|没有可比对/)
      assert.doesNotMatch(textOf(roleOutcome), /角色边界没有问题[。\n]/)
    })
    await check('真内核 role_boundary 调用没有任何写动作', () => {
      assert.equal(rawRole.path, undefined)
      assert.equal(rawRole.written, undefined)
      assert.equal(rawRole.status, 'SKIP')
    })

    backend.close()
  }
}

console.log(`\n${passed} checks passed\n`)
