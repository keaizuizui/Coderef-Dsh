/**
 * Declaration tests: the architecture and flow family.
 *
 * Six declarations share one job — take a kernel answer that the kernel is
 * *measured* to produce on empty or broken input, and decide whether that
 * answer may reach the model. The kernel's measured behaviours are:
 *
 *   - `coderef_arch_audit` answers `ok:true`, `health:10`, `health_label:"优秀"`
 *     on a graph with **zero CALLS edges**. The most dangerous shape in the
 *     whole family, because it is a positive conclusion built on no data.
 *   - `coderef_arch_verify` answers `score:0` when the knowledge graph is
 *     missing. Zero is a number; it reads as "0 分" instead of "未执行".
 *   - `coderef_arch_gap` answers "未设 target_arch" for a path that does not
 *     exist — a configuration gap dressed as an analysis result.
 *   - `coderef_flow_verify` answers "入口未找到" both when the graph is missing
 *     and when the entry genuinely is not there. Two different problems, one
 *     wording.
 *
 * So the tests assert on *content*, not on "did it throw": the error text has
 * to say which failure it is, the passing text has to carry the data volume
 * that produced the number, and the fields the declarations claim to check
 * have to actually be checked.
 *
 * The last section runs against the real kernel, so the field names asserted
 * here are the ones the kernel really returns.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createKernelTool } from '../src/tools/factory.js'
import { archAuditToolSpec, renderArchAudit } from '../src/tools/declarations/arch-audit.js'
import { archGapToolSpec } from '../src/tools/declarations/arch-gap.js'
import { archVerifyToolSpec } from '../src/tools/declarations/arch-verify.js'
import { flowVerifyToolSpec } from '../src/tools/declarations/flow-verify.js'
import { planToolSpec } from '../src/tools/declarations/plan.js'
import { scanToolSpec } from '../src/tools/declarations/scan.js'
import { resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const startedAt = Date.now()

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

/** Build the model-facing tool out of a declaration, with a fake backend. */
function tool(specBuilder, answer, options = {}) {
  const backend = fakeBackend(answer, options)
  const spec = specBuilder({ backend, projectRoot: '/project', timeoutMs: 1000 })
  const { call } = createKernelTool(spec)
  return { backend, spec, call }
}

/** The text the model would read. */
const textOf = outcome => outcome.content.map(block => block.text ?? '').join('\n')

// ── the real kernel's shapes, transcribed ────────────────────────────────

/** `coderef_arch_audit` on a graph with zero CALLS edges: the danger shape. */
const ARCH_AUDIT_ZERO_EDGES = {
  project_path: '/project',
  tool: 'coderef_arch_audit',
  graph_stats: {
    has_kg: true,
    nodes: 5,
    calls_edges: 0,
    imports_edges: 0,
    modules: 0,
    modules_in_call_graph: 0,
    modules_in_import_graph: 0,
    modules_total: 1,
    scope_note: 'modules_total=图谱中的模块节点总数',
  },
  summary: {
    health: 10,
    health_label: '优秀',
    cycles: 0,
    import_cycles: 0,
    call_cycles: 0,
    god_modules: 0,
    layer_violations: 0,
    large_modules: 0,
    function_recursions: 0,
    self_loops: 0,
  },
  ok: true,
  cycles: [],
  cycle_details: [],
  package_cycles: [],
  self_loops: [],
  god_modules: [],
  fan_top: [],
  layer_violations: [],
  large_modules: [],
  function_recursions: [],
  identity: [],
  identity_count: 0,
}

/** `coderef_arch_audit` on a graph that has edges: the usable shape. */
const ARCH_AUDIT_WITH_EDGES = {
  project_path: '/project',
  tool: 'coderef_arch_audit',
  graph_stats: {
    has_kg: true,
    nodes: 412,
    calls_edges: 132,
    imports_edges: 64,
    modules: 96,
    modules_in_call_graph: 96,
    modules_in_import_graph: 88,
    modules_total: 140,
  },
  summary: {
    health: 6.5,
    health_label: '中等',
    cycles: 1,
    import_cycles: 1,
    call_cycles: 1,
    god_modules: 2,
    layer_violations: 0,
    large_modules: 1,
    function_recursions: 0,
    self_loops: 0,
  },
  ok: true,
  cycles: [['core.a', 'core.b']],
  cycle_details: [{
    modules: ['core.a', 'core.b'],
    min_cycle: ['core.a', 'core.b', 'core.a'],
    key_edges: [{ source: 'core.a', target: 'core.b', reverse: false }],
    size: 2,
    hint_large_scc: false,
    kind: 'import+call',
  }],
  package_cycles: [],
  self_loops: [],
  god_modules: [{ module: 'core.hub', fan_out: 41, fan_in: 12 }],
  fan_top: [],
  layer_violations: [],
  large_modules: [{ module: 'core.big', symbols: 812 }],
  function_recursions: [],
}

/** `coderef_arch_audit` with no knowledge graph at all. */
const ARCH_AUDIT_NO_KG = {
  project_path: '/project',
  tool: 'coderef_arch_audit',
  graph_stats: { has_kg: false },
  summary: '知识图谱不存在，需先构建（coderef_audit / coderef_memory(action=sync)）',
  ok: false,
}

/** `coderef_arch_verify` with no knowledge graph: `score: 0` that is not a score. */
const ARCH_VERIFY_NO_KG = {
  ok: false,
  project_path: '/project',
  message: '知识图谱不存在，需先构建',
  score: 0,
  dimensions: {},
  gaps: [],
  tool: 'coderef_arch_verify',
  envelope: {
    verdict: '架构对齐验证未执行：知识图谱不存在，需先构建',
    usable_for_decisions: false,
    guardrails: ['score=0 在未执行时不是评分结果'],
  },
}

/** `coderef_arch_verify` that actually ran: 0–1 weighted score + four dimensions. */
const ARCH_VERIFY_OK = {
  ok: true,
  project_path: '/project',
  tool: 'coderef_arch_verify',
  mode: 'full',
  changed_files: [],
  score: 0.8,
  target_health: { specs_total: 4, specs_missing: 0, missing_ratio: 0, stale: false, warning: '' },
  score_status: 'ok',
  score_note: '',
  dimensions: {
    responsibility: { score: 0.5, weight: 0.4, assigned: 5, total_modules: 10 },
    dependency: { score: 1, weight: 0.3, violations: 0, module_edges: 132 },
    business: { score: 1, weight: 0.2, implemented_roles: 2, total_roles: 2 },
    health: { score: 1, weight: 0.1, arch_health_raw: 6.5 },
  },
  gaps: [{ type: 'unassigned', severity: 'medium', module: 'core.loose', detail: '游离模块' }],
  remaining: { total: 1, high: 0, medium: 1, low: 0 },
}

/** `coderef_arch_gap` with no target architecture: the configuration gap. */
const ARCH_GAP_NO_TARGET = {
  status: 'error',
  tool: 'coderef_arch_gap',
  project_path: '/project',
  error: '项目尚未设置目标架构，请先用 coderef_target_arch_set 设置，或在本工具参数中直接传入 target_arch',
}

/** `coderef_arch_gap` that actually ran. */
const ARCH_GAP_OK = {
  project_path: '/project',
  tool: 'coderef_arch_gap',
  ok: true,
  gaps: [
    { type: 'unassigned', severity: 'medium', module: 'core.loose', monitored: 'free', fan_in: 0, detail: '无任何调用者' },
    { type: 'missing', severity: 'high', role_id: 'core', detail: '目标角色声明的模块不存在' },
  ],
  summary: {
    total: 2, high: 1, medium: 1, low: 0,
    duplicate: 0, directory_duplicate: 0, twin_identity: 0,
    unassigned_total: 1, unassigned_shown: 1, unassigned_free: 1, unassigned_unmodeled: 0,
  },
  alignment: {
    role_coverage: 0.75,
    module_assigned: 0.5,
    modules_production: 20,
    note: 'Phase 0 简化对齐度',
  },
  graph_stats: { has_kg: true, nodes: 412, calls_edges: 132 },
  target_health: { specs_total: 4, specs_missing: 0, missing_ratio: 0, stale: false, warning: '' },
  envelope: { verdict: '差距分析完成：可参考对齐度与差距清单', usable_for_decisions: true },
}

/** `coderef_flow_verify` with no knowledge graph. */
const FLOW_VERIFY_NO_KG = {
  ok: false,
  entry: { spec: 'core.main', found: false },
  steps: [],
  graph_stats: { has_kg: false, db: '/project/cache/kg/x.db' },
  summary: '知识图谱不存在(/project/cache/kg/x.db)，请先运行 coderef_audit 或 coderef_memory(action=sync) 构建知识图谱',
  tool: 'coderef_flow_verify',
}

/** `coderef_flow_verify` where the entry genuinely is not in the graph. */
const FLOW_VERIFY_ENTRY_NOT_FOUND = {
  entry: { spec: 'core.main', found: false, suggestions: ['main (core.py:12)'] },
  steps: [],
  ok: false,
  summary: '入口未找到: core.main',
  cross_lang: [],
  static_signals: [],
  cross_lang_contract: [],
  tool: 'coderef_flow_verify',
}

/** `coderef_flow_verify` that ran and found the entry. */
const FLOW_VERIFY_OK = {
  entry: { spec: 'core.main', found: true, id: 'func:core:main', node: 'main (core.py:12)' },
  steps: [
    { keyword: 'analyze', status: 'ordered', reason: '该符号在入口调用链上，且能从已确证的上一步调用关系推出', node: 'analyze (core.py:30)', evidence: 'func:core:analyze' },
    { keyword: 'render', status: 'in_pipeline', reason: '该符号确认在入口调用链上，但顺序未确证', node: 'render (core.py:60)', evidence: 'func:core:render' },
  ],
  param_contract: [],
  param_contract_in_entry: [],
  cross_lang: [],
  ok: true,
  order_confirmed: false,
  graph_stats: { nodes: 412, calls_edges: 132 },
  static_signals: [],
  cross_lang_contract: [],
  tool: 'coderef_flow_verify',
}

/** `coderef_scan` that completed with no findings: a real conclusion. */
const SCAN_COMPLETED_EMPTY = {
  status: 'completed',
  tool: 'coderef_scan',
  dimension: 'td',
  project_path: '/project',
  findings: [],
  summary: {
    total_files: 12, total_lines: 340, findings: 0, findings_weighted: 0,
    high: 0, medium: 0, low: 0, elapsed: 0.4,
  },
  errors: [],
  envelope: { verdict: '单维度扫描完成（td）：0 条发现', usable_for_decisions: true },
}

/** `coderef_scan` that completed with findings. */
const SCAN_COMPLETED_WITH_FINDINGS = {
  status: 'completed',
  tool: 'coderef_scan',
  dimension: 'agent',
  project_path: '/project',
  findings: [{
    id: 'AGENT-001',
    category: 'agent',
    severity: 'high',
    tier: 'high',
    file: 'core/run.py',
    line: 42,
    title: '危险命令执行',
    detail: 'subprocess 调用启用了 shell=True',
    suggestion: '改用参数列表形式调用',
    xval_by: [],
    count: 1,
    locations: [],
  }],
  summary: {
    total_files: 12, total_lines: 340, findings: 1, findings_weighted: 1,
    high: 1, medium: 0, low: 0, elapsed: 0.9,
  },
  errors: [],
  envelope: { verdict: '单维度扫描完成（agent）：1 条发现', usable_for_decisions: true },
}

/** `coderef_plan` that produced a card. */
const PLAN_OK = {
  status: 'ok',
  tool: 'coderef_plan',
  plan_id: '1f3212b4',
  intent: 'probe',
  title: 'L1 变更探查',
  project_path: '/project',
  steps: [
    { id: 'version', tool: 'coderef_version', args: { project_path: '{project_path}' }, fail: 'stop' },
    { id: 'audit_incr', tool: 'coderef_audit', args: {}, fail: 'continue' },
    { id: 'scan_agent', tool: 'coderef_scan', args: {}, fail: 'continue' },
  ],
  estimated_tool_count: 3,
  estimated_seconds: 90,
  decision_points: [],
  mode: 'rule',
  intent_text: '',
  router: { mode: 'rule', note: '枚举意图（形态 A）' },
  note: '纯规划不执行；确认后用 coderef_execute(plan_id=...) 执行',
  chain_source: '/kernel/core/dispatch_chains.yaml',
}

/** `coderef_plan` with an intent the dispatcher does not know. */
const PLAN_UNKNOWN_INTENT = {
  status: 'error',
  tool: 'coderef_plan',
  intent: 'nonsense',
  error: "未知意图 'nonsense'，支持: probe/single_audit/recover/governance/asset/remind",
}

console.log('\n# declarations: arguments')

{
  const { backend, call } = tool(scanToolSpec, SCAN_COMPLETED_EMPTY)
  await call({ tool: 'td', path: '/elsewhere' })

  await check('scan maps the dimension and the path onto the kernel arguments', () => {
    assert.equal(backend.calls.length, 1)
    assert.equal(backend.calls[0].name, 'coderef_scan')
    assert.equal(backend.calls[0].args.tool, 'td')
    assert.equal(backend.calls[0].args.project_path, '/elsewhere')
    assert.equal(backend.calls[0].args.background, false, 'must run synchronously to get findings back')
  })
}

{
  const { backend, call } = tool(scanToolSpec, SCAN_COMPLETED_EMPTY)
  await call({ tool: 'td' })

  await check('scan falls back to the project root when no path is given', () => {
    assert.equal(backend.calls[0].args.project_path, '/project')
  })
}

{
  const { backend, call } = tool(flowVerifyToolSpec, FLOW_VERIFY_OK)
  await call({ entry: 'core.main', steps: ['analyze', 'render'], depth: 12 })

  await check('flow_verify maps the entry, the steps and the depth', () => {
    assert.equal(backend.calls[0].name, 'coderef_flow_verify')
    assert.equal(backend.calls[0].args.entry, 'core.main')
    assert.deepEqual(backend.calls[0].args.steps, ['analyze', 'render'])
    assert.equal(backend.calls[0].args.depth, 12)
    assert.equal(backend.calls[0].args.project_path, '/project')
  })
}

{
  const { backend, call } = tool(flowVerifyToolSpec, FLOW_VERIFY_OK)
  await call({ entry: 'core.main', steps: ['analyze', '', '   '] })

  await check('flow_verify drops empty steps instead of passing them to the kernel', () => {
    assert.deepEqual(backend.calls[0].args.steps, ['analyze'])
  })
}

{
  const { backend, call } = tool(archVerifyToolSpec, ARCH_VERIFY_OK)
  await call({ changed_files: ['core/a.py', 'core/b.py'] })

  await check('arch_verify passes the changed files through for an incremental check', () => {
    assert.equal(backend.calls[0].name, 'coderef_arch_verify')
    assert.deepEqual(backend.calls[0].args.changed_files, ['core/a.py', 'core/b.py'])
  })
}

{
  const { backend, call } = tool(archVerifyToolSpec, ARCH_VERIFY_OK)
  await call({})

  await check('arch_verify omits changed_files when none are given', () => {
    assert.equal('changed_files' in backend.calls[0].args, false)
  })
}

{
  const { backend, call } = tool(planToolSpec, PLAN_OK)
  await call({ intent: 'governance' })

  await check('plan maps the intent onto the kernel arguments', () => {
    assert.equal(backend.calls[0].name, 'coderef_plan')
    assert.equal(backend.calls[0].args.intent, 'governance')
    assert.equal(backend.calls[0].args.project_path, '/project')
  })
}

{
  const { backend, call } = tool(planToolSpec, PLAN_OK)
  await call({ intent: 'probe', intent_text: '帮我做一次提交前自查' })

  await check('plan carries a natural-language intent through', () => {
    assert.equal(backend.calls[0].args.intent_text, '帮我做一次提交前自查')
  })
}

{
  const { backend, call } = tool(planToolSpec, PLAN_OK)
  await call({})

  await check('plan omits an empty intent rather than sending a blank one', () => {
    assert.equal('intent' in backend.calls[0].args, false)
    assert.equal('intent_text' in backend.calls[0].args, false)
  })
}

{
  const { backend, call } = tool(archGapToolSpec, ARCH_GAP_OK)
  await call({ path: '/elsewhere' })

  await check('arch_gap maps the path onto the kernel arguments', () => {
    assert.equal(backend.calls[0].name, 'coderef_arch_gap')
    assert.equal(backend.calls[0].args.project_path, '/elsewhere')
  })
}

{
  const { backend, call } = tool(archAuditToolSpec, ARCH_AUDIT_WITH_EDGES)
  await call({})

  await check('arch_audit maps the project path onto the kernel arguments', () => {
    assert.equal(backend.calls[0].name, 'coderef_arch_audit')
    assert.equal(backend.calls[0].args.project_path, '/project')
  })
}

console.log('\n# declarations: arch_audit R11 include_deferred')

{
  const spec = archAuditToolSpec({ backend: { call: async () => ARCH_AUDIT_WITH_EDGES }, projectRoot: '/project' })
  await check('include_deferred is declared as an optional boolean', () => {
    assert.equal(spec.parameters.properties.include_deferred.type, 'boolean')
    assert.equal(spec.parameters.required, undefined)
  })

  const { backend, call } = tool(archAuditToolSpec, ARCH_AUDIT_WITH_EDGES)
  await call({})
  await check('include_deferred is not sent when the model omits it (kernel default false)', () => {
    assert.equal('include_deferred' in backend.calls[0].args, false)
  })

  const withDeferred = tool(archAuditToolSpec, ARCH_AUDIT_WITH_EDGES)
  const outcome = await withDeferred.call({ include_deferred: true })
  await check('include_deferred=true is forwarded to the kernel', () => {
    assert.equal(outcome.isError, false)
    assert.equal(withDeferred.backend.calls[0].args.include_deferred, true)
  })

  const bad = tool(archAuditToolSpec, ARCH_AUDIT_WITH_EDGES)
  const failed = await bad.call({ include_deferred: 'yes' })
  await check('non-boolean include_deferred is refused before the kernel is called', () => {
    assert.equal(failed.isError, true)
    assert.match(failed.error.message, /include_deferred/)
    assert.equal(bad.backend.calls.length, 0)
  })

  await check('deferred_import_refs are surfaced in the rendered text, not silently dropped', () => {
    const text = renderArchAudit({
      ...ARCH_AUDIT_WITH_EDGES,
      deferred_import_refs: [{ from: 'src/a.js', to: 'src/b.js' }],
    })[0].text
    assert.match(text, /函数内延迟导入 1 处/)
    assert.match(text, /include_deferred=true/)
  })
}

console.log('\n# declarations: arch_audit refuses the zero-edge "优秀"')

{
  const { call } = tool(archAuditToolSpec, ARCH_AUDIT_ZERO_EDGES)
  const outcome = await call({})

  await check('a zero-edge graph is refused', () => {
    assert.equal(outcome.isError, true)
  })
  await check('the refusal names the zero-edge problem', () => {
    assert.match(textOf(outcome), /零条边/)
    assert.match(textOf(outcome), /calls_edges=0/)
    assert.match(textOf(outcome), /imports_edges=0/)
  })
  await check('the refusal says the health score is not evaluable', () => {
    assert.match(textOf(outcome), /不可评/)
  })
  await check('the refusal says zero edges may mean the graph is broken', () => {
    assert.match(textOf(outcome), /建图失败/)
  })
  await check('the "10 分 优秀" verdict never reaches the model', () => {
    assert.doesNotMatch(textOf(outcome), /优秀/)
    assert.doesNotMatch(textOf(outcome), /health/)
  })
}

{
  const { call } = tool(archAuditToolSpec, ARCH_AUDIT_NO_KG)
  const outcome = await call({})

  await check('a missing knowledge graph is refused', () => {
    assert.equal(outcome.isError, true)
  })
  await check('the refusal says the graph is missing and how to build it', () => {
    assert.match(textOf(outcome), /知识图谱不存在/)
    assert.match(textOf(outcome), /coderef_memory\(action=sync\)/)
  })
}

{
  const { call } = tool(archAuditToolSpec, ARCH_AUDIT_WITH_EDGES)
  const outcome = await call({})

  await check('a graph with edges passes', () => {
    assert.equal(outcome.isError, false)
  })
  await check('the rendered text carries the edge count that produced the score', () => {
    assert.match(textOf(outcome), /132 条调用边/)
  })
  await check('the rendered text also carries the import edge count', () => {
    assert.match(textOf(outcome), /64 条导入边/)
  })
  await check('the rendered cycle names its kind, size and real min-cycle', () => {
    const text = textOf(outcome)
    assert.match(text, /循环依赖\[导入\+调用\]（2 个模块）/)
    assert.match(text, /最小真环：core\.a → core\.b → core\.a/)
  })
  await check('the rendered text carries the health score and its label', () => {
    assert.match(textOf(outcome), /6\.5/)
    assert.match(textOf(outcome), /中等/)
  })
  await check('the rendered text lists the four architecture symptoms', () => {
    assert.match(textOf(outcome), /循环依赖/)
    assert.match(textOf(outcome), /上帝模块/)
    assert.match(textOf(outcome), /分层违例/)
    assert.match(textOf(outcome), /大文件/)
  })
  await check('the rendered text warns that the score depends on the sample size', () => {
    assert.match(textOf(outcome), /样本量/)
  })
}

{
  // 26 个模块纯 import 成环：调用边为 0，旧口径会直接判零边拒绝，环永远报不出来。
  const ring = Array.from({ length: 26 }, (_, i) => `m${i}`)
  const pureImport = {
    ...ARCH_AUDIT_WITH_EDGES,
    graph_stats: {
      has_kg: true,
      nodes: 52,
      calls_edges: 0,
      imports_edges: 26,
      modules: 0,
      modules_in_call_graph: 0,
      modules_in_import_graph: 26,
      modules_total: 26,
    },
    summary: {
      ...ARCH_AUDIT_WITH_EDGES.summary,
      health: 7,
      health_label: '良好',
      cycles: 1,
      import_cycles: 1,
      call_cycles: 0,
      god_modules: 0,
      large_modules: 0,
    },
    cycles: [ring],
    cycle_details: [{
      modules: ring,
      min_cycle: [...ring, ring[0]],
      key_edges: ring.map((name, i) => ({ source: name, target: ring[(i + 1) % ring.length], reverse: false })),
      size: 26,
      hint_large_scc: true,
      kind: 'import',
    }],
    god_modules: [],
    large_modules: [],
  }
  const { call } = tool(archAuditToolSpec, pureImport)
  const outcome = await call({})

  await check('纯导入环不再被零调用边误判为建图失败', () => {
    assert.equal(outcome.isError, false, textOf(outcome))
  })
  await check('导入期环在首行提示', () => {
    assert.match(textOf(outcome), /^导入期环 1 处/m)
  })
  await check('26 个成员不拼成假路径，超出上限时指向 cycle_details', () => {
    const text = textOf(outcome)
    assert.match(text, /循环依赖\[导入\]（26 个模块）：m0、m1、m2/)
    assert.doesNotMatch(text, /循环依赖\[导入\]（26 个模块）：m0 → m1/)
    assert.match(text, /共 26 个，完整列表见 cycle_details/)
  })
  await check('大分量提示与最小真环都渲染出来', () => {
    const text = textOf(outcome)
    assert.match(text, /整个子图被圈为强连通分量/)
    assert.match(text, /最小真环：m0 → m1/)
  })
}

{
  const { call } = tool(archAuditToolSpec, {
    ...ARCH_AUDIT_WITH_EDGES,
    summary: { ...ARCH_AUDIT_WITH_EDGES.summary, health: null, health_label: '无代码' },
  })
  const outcome = await call({})

  await check('a null health score is refused rather than read as a number', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /健康度不可评/)
  })
}

{
  const { call } = tool(archAuditToolSpec, {
    ...ARCH_AUDIT_WITH_EDGES,
    graph_stats: { ...ARCH_AUDIT_WITH_EDGES.graph_stats, calls_edges: undefined },
  })
  const outcome = await call({})

  await check('a missing edge count is refused: the score has no visible basis', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /calls_edges/)
  })
}

{
  const { call } = tool(archAuditToolSpec, {
    ...ARCH_AUDIT_WITH_EDGES,
    god_modules: undefined,
  })
  const outcome = await call({})

  await check('a missing symptom list is refused: the four classes were not computed', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /god_modules/)
  })
}

console.log('\n# declarations: arch_verify never reports a missing graph as 0 分')

{
  const { call } = tool(archVerifyToolSpec, ARCH_VERIFY_NO_KG)
  const outcome = await call({})

  await check('a missing knowledge graph is refused', () => {
    assert.equal(outcome.isError, true)
  })
  await check('the refusal quotes the zero it is refusing', () => {
    assert.match(textOf(outcome), /score=0/)
  })
  await check('the refusal says the zero is not a score', () => {
    assert.match(textOf(outcome), /不是评分结果/)
  })
  await check('the refusal does not present a score of 0 as a verdict', () => {
    assert.doesNotMatch(textOf(outcome), /架构对齐度 0/)
  })
}

{
  const { call } = tool(archVerifyToolSpec, ARCH_VERIFY_OK)
  const outcome = await call({})

  await check('a real verification passes', () => {
    assert.equal(outcome.isError, false)
  })
  await check('the rendered text shows the score with its four dimensions', () => {
    assert.match(textOf(outcome), /0\.8/)
    assert.match(textOf(outcome), /responsibility 0\.5/)
    assert.match(textOf(outcome), /dependency 1/)
    assert.match(textOf(outcome), /business 1/)
    assert.match(textOf(outcome), /health 1/)
  })
  await check('the rendered text shows the remaining gaps', () => {
    assert.match(textOf(outcome), /剩余差距 1 条/)
  })
}

{
  // A score that does not follow from its own four dimensions is not a score.
  const { call } = tool(archVerifyToolSpec, {
    ...ARCH_VERIFY_OK,
    score: 15,
  })
  const outcome = await call({})

  await check('a score that contradicts its dimensions is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /对不上/)
  })
}

{
  const { call } = tool(archVerifyToolSpec, {
    ...ARCH_VERIFY_OK,
    dimensions: { responsibility: { score: 0.5, weight: 0.4 } },
  })
  const outcome = await call({})

  await check('a partial dimension set is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /dimensions\./)
  })
}

{
  const { call } = tool(archVerifyToolSpec, {
    ...ARCH_VERIFY_OK,
    score: undefined,
  })
  const outcome = await call({})

  await check('a missing score is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /score/)
  })
}

console.log('\n# declarations: arch_gap treats a missing target architecture as configuration')

{
  const { call } = tool(archGapToolSpec, ARCH_GAP_NO_TARGET)
  const outcome = await call({})

  await check('a missing target architecture is refused', () => {
    assert.equal(outcome.isError, true)
  })
  await check('the refusal says it is a configuration gap, not an architecture gap', () => {
    assert.match(textOf(outcome), /配置缺失/)
    assert.match(textOf(outcome), /不是架构差距/)
  })
  await check('the refusal names the tool that fixes it', () => {
    assert.match(textOf(outcome), /coderef_target_arch_set/)
  })
  await check('the refusal does not present an empty gap list as a result', () => {
    assert.doesNotMatch(textOf(outcome), /差距 0 条/)
  })
}

{
  const { call } = tool(archGapToolSpec, ARCH_GAP_OK)
  const outcome = await call({})

  await check('a real gap analysis passes', () => {
    assert.equal(outcome.isError, false)
  })
  await check('the rendered text shows the gap counts and the alignment', () => {
    assert.match(textOf(outcome), /差距 2 条/)
    assert.match(textOf(outcome), /high 1/)
    assert.match(textOf(outcome), /角色覆盖 0\.75/)
  })
  await check('the rendered text carries the edge count behind the numbers', () => {
    assert.match(textOf(outcome), /132 条调用边/)
  })
  await check('the rendered text says the gap depends on the target architecture', () => {
    assert.match(textOf(outcome), /目标架构/)
  })
}

{
  const { call } = tool(archGapToolSpec, {
    ...ARCH_GAP_OK,
    target_health: { specs_total: 4, specs_missing: 3, missing_ratio: 0.75, stale: true, warning: '定标可能已过期' },
  })
  const outcome = await call({})

  await check('a stale target architecture is refused: the gap would be measured against an old target', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /过期/)
  })
}

{
  const { call } = tool(archGapToolSpec, {
    ...ARCH_GAP_OK,
    summary: { ...ARCH_GAP_OK.summary, total: 99 },
  })
  const outcome = await call({})

  await check('a gap count that contradicts the gap list is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /自相矛盾/)
  })
}

console.log('\n# declarations: arch_gap 的两层信封（spill → blocked）')

/** 造一份真实落盘的内核答案，返回协议层信封。 */
function spillEnvelope(payload) {
  const dir = mkdtempSync(join(tmpdir(), 'coderef-arch-spill-'))
  const file = join(dir, 'result.json')
  writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
  return { note: '结果较大，已落盘（避免 MCP 转义膨胀）。请用 Read 读取文件内容。', file_path: file, chars: 20480 }
}

{
  const envelope = spillEnvelope(ARCH_GAP_OK)
  const { call, spec } = tool(archGapToolSpec, envelope)
  const outcome = await call({})

  await check('可读 spill：差距分析通过断言（不报「未产出清单」）', () => {
    assert.equal(outcome.isError, false)
  })
  await check('可读 spill：渲染读的是载荷，差距与对齐度都在', () => {
    assert.match(textOf(outcome), /差距 2 条/)
    assert.match(textOf(outcome), /角色覆盖 0\.75/)
  })
  await check('可读 spill：渲染不出现 ? 占位符', () => {
    assert.doesNotMatch(textOf(outcome), /\?/)
    assert.doesNotMatch(spec.render(envelope).map(block => block.text).join('\n'), /\?/)
  })

  const missing = { note: '结果较大，已落盘', file_path: '/nonexistent/arch/result_missing.json', chars: 20480 }
  const { call: missingCall } = tool(archGapToolSpec, missing)
  const missingOutcome = await missingCall({})
  await check('信封读不回：fail-closed 并写明路径', () => {
    assert.equal(missingOutcome.isError, true)
    assert.match(textOf(missingOutcome), /result_missing\.json/)
    assert.match(textOf(missingOutcome), /读不回/)
    assert.doesNotMatch(textOf(missingOutcome), /未产出清单/)
  })
}

/** 内核前置闸门拒绝：字段名与 `preconditions.blocked_result()` 一致。 */
const ARCH_GAP_BLOCKED = {
  status: 'blocked',
  tool: 'coderef_arch_gap',
  gate: 'G-E',
  reason: '项目记忆契约未恢复，差距分析不执行',
  envelope: {
    blocked_by: [{ id: 'G-E', human: '项目已安装记忆契约，但本会话还没 recover' }],
    owner_actions: { consumer: ['coderef_memory(action=recover)'] },
  },
}

{
  const { call, spec } = tool(archGapToolSpec, ARCH_GAP_BLOCKED)
  const outcome = await call({})

  await check('blocked：判为未通过，不把闸门拒绝当成差距清单', () => {
    assert.equal(outcome.isError, true)
  })
  await check('blocked：理由带闸门、内核原文与 consumer 下一步', () => {
    const text = textOf(outcome)
    assert.match(text, /status=blocked/)
    assert.match(text, /G-E/)
    assert.match(text, /项目已安装记忆契约/)
    assert.match(text, /coderef_memory\(action=recover\)/)
  })
  await check('blocked：渲染与 audit 同一份话术（未执行 / 不可评 / 不是落盘结果）', () => {
    const text = spec.render(ARCH_GAP_BLOCKED).map(block => block.text).join('\n')
    assert.match(text, /架构差距分析未执行/)
    assert.match(text, /本次没有差距清单，不可评/)
    assert.match(text, /不是落盘结果/)
    assert.match(text, /项目已安装记忆契约/)
    assert.doesNotMatch(text, /\?/)
  })
  await check('blocked 与 audit 共用同一个实现', async () => {
    const { blockedReasonText } = await import('../src/tools/declarations/audit.js')
    const shared = await import('../src/tools/declarations/blocked.js')
    assert.equal(blockedReasonText, shared.blockedReasonText)
    assert.match(blockedReasonText(ARCH_GAP_BLOCKED, '架构差距'), /status=blocked/)
  })
}

{
  const envelope = spillEnvelope(ARCH_VERIFY_OK)
  const { call } = tool(archVerifyToolSpec, envelope)
  const outcome = await call({})
  await check('arch_verify 可读 spill：解包后给出对齐度', () => {
    assert.equal(outcome.isError, false, textOf(outcome))
    assert.match(textOf(outcome), /架构对齐度/)
  })
  const missing = { note: '结果较大', file_path: '/nonexistent/verify/result_missing.json', chars: 9000 }
  const { call: missingCall } = tool(archVerifyToolSpec, missing)
  const missingOutcome = await missingCall({})
  await check('arch_verify 信封读不回：fail-closed 并写明路径', () => {
    assert.equal(missingOutcome.isError, true)
    assert.match(textOf(missingOutcome), /result_missing\.json/)
  })
}

{
  const envelope = spillEnvelope(FLOW_VERIFY_OK)
  const { call } = tool(flowVerifyToolSpec, envelope)
  const outcome = await call({ entry: 'core.main', steps: ['analyze'] })
  await check('flow_verify 可读 spill：解包后给出步骤核对', () => {
    assert.equal(outcome.isError, false, textOf(outcome))
    assert.match(textOf(outcome), /期望步骤/)
  })
  const missing = { note: '结果较大', file_path: '/nonexistent/flow/result_missing.json', chars: 9000 }
  const { call: missingCall } = tool(flowVerifyToolSpec, missing)
  const missingOutcome = await missingCall({ entry: 'core.main', steps: ['analyze'] })
  await check('flow_verify 信封读不回：fail-closed 并写明路径', () => {
    assert.equal(missingOutcome.isError, true)
    assert.match(textOf(missingOutcome), /result_missing\.json/)
  })
}

console.log('\n# declarations: flow_verify tells "no graph" apart from "no such entry"')

{
  const { call } = tool(flowVerifyToolSpec, FLOW_VERIFY_NO_KG)
  const outcome = await call({ entry: 'core.main', steps: ['analyze'] })

  await check('a missing knowledge graph is refused', () => {
    assert.equal(outcome.isError, true)
  })
  await check('the refusal names the missing graph', () => {
    assert.match(textOf(outcome), /知识图谱不存在/)
  })
  await check('the refusal says it is not the entry name and not a flow verdict', () => {
    assert.match(textOf(outcome), /不是"入口没找到"/)
    assert.match(textOf(outcome), /不是"流程不合规"/)
  })
}

{
  const { call } = tool(flowVerifyToolSpec, FLOW_VERIFY_ENTRY_NOT_FOUND)
  const outcome = await call({ entry: 'core.main', steps: ['analyze'] })

  await check('an entry that is genuinely missing is refused too', () => {
    assert.equal(outcome.isError, true)
  })
  await check('the refusal names the entry, not the graph', () => {
    assert.match(textOf(outcome), /入口未找到：core\.main/)
    assert.doesNotMatch(textOf(outcome), /知识图谱不存在/)
  })
  await check('the refusal says the entry name is wrong, not that the flow is broken', () => {
    assert.match(textOf(outcome), /入口名写错/)
    assert.match(textOf(outcome), /不是流程不合规/)
  })
  await check('the refusal carries the near-miss symbols', () => {
    assert.match(textOf(outcome), /main \(core\.py:12\)/)
  })
}

{
  const { call } = tool(flowVerifyToolSpec, FLOW_VERIFY_OK)
  const outcome = await call({ entry: 'core.main', steps: ['analyze', 'render'] })

  await check('a real flow verification passes', () => {
    assert.equal(outcome.isError, false)
  })
  await check('the rendered text shows the entry and the graph it was checked against', () => {
    assert.match(textOf(outcome), /core\.main/)
    assert.match(textOf(outcome), /132 条调用边/)
  })
  await check('the rendered text marks each step with its status', () => {
    assert.match(textOf(outcome), /确证/)
    assert.match(textOf(outcome), /在管线/)
  })
  await check('the rendered text says the order was not fully confirmed', () => {
    assert.match(textOf(outcome), /顺序未确证/)
  })
}

{
  const { call } = tool(flowVerifyToolSpec, {
    ...FLOW_VERIFY_OK,
    steps: [{ keyword: 'analyze', status: 'weird' }],
  })
  const outcome = await call({ entry: 'core.main', steps: ['analyze'] })

  await check('an unknown step status is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /不在已知状态集内/)
  })
}

{
  const { call } = tool(flowVerifyToolSpec, {
    ...FLOW_VERIFY_OK,
    graph_stats: undefined,
  })
  const outcome = await call({ entry: 'core.main', steps: ['analyze'] })

  await check('a missing edge count is refused: the check has no visible basis', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /calls_edges/)
  })
}

console.log('\n# declarations: scan asserts on findings, summary and dimension')

{
  const { call } = tool(scanToolSpec, SCAN_COMPLETED_EMPTY)
  const outcome = await call({ tool: 'td' })

  await check('a completed scan with no findings passes', () => {
    assert.equal(outcome.isError, false)
  })
  await check('the rendered text says the dimension and the count', () => {
    assert.match(textOf(outcome), /td/)
    assert.match(textOf(outcome), /0 条发现/)
  })
  await check('the rendered text says the scan really ran', () => {
    assert.match(textOf(outcome), /真实结论/)
  })
  await check('the rendered text says a single dimension is not a full audit', () => {
    assert.match(textOf(outcome), /不能当全量审计结论/)
  })
}

{
  const { call } = tool(scanToolSpec, SCAN_COMPLETED_WITH_FINDINGS)
  const outcome = await call({ tool: 'agent' })

  await check('a scan with findings passes and lists them', () => {
    assert.equal(outcome.isError, false)
    assert.match(textOf(outcome), /危险命令执行/)
    assert.match(textOf(outcome), /core\/run\.py:42/)
  })
}

{
  const { call } = tool(scanToolSpec, { ...SCAN_COMPLETED_EMPTY, findings: undefined })
  const outcome = await call({ tool: 'td' })

  await check('a missing findings array is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /findings/)
  })
}

{
  const { call } = tool(scanToolSpec, { ...SCAN_COMPLETED_EMPTY, summary: undefined })
  const outcome = await call({ tool: 'td' })

  await check('a missing summary is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /summary/)
  })
}

{
  const { call } = tool(scanToolSpec, { ...SCAN_COMPLETED_EMPTY, dimension: undefined })
  const outcome = await call({ tool: 'td' })

  await check('a missing dimension is refused: the conclusion cannot be attributed', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /dimension/)
  })
}

{
  const { call } = tool(scanToolSpec, { ...SCAN_COMPLETED_EMPTY, dimension: 'not-a-dimension' })
  const outcome = await call({ tool: 'td' })

  await check('an unknown dimension is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /不在受支持的维度清单内/)
  })
}

{
  const { call } = tool(scanToolSpec, {
    ...SCAN_COMPLETED_EMPTY,
    summary: { ...SCAN_COMPLETED_EMPTY.summary, findings: 7 },
  })
  const outcome = await call({ tool: 'td' })

  await check('a finding count that contradicts the findings array is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /自相矛盾/)
  })
}

{
  const { call } = tool(scanToolSpec, { ...SCAN_COMPLETED_EMPTY, errors: ['td 维度执行失败'] })
  const outcome = await call({ tool: 'td' })

  await check('a scan with execution errors is refused: the conclusion is incomplete', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /结论不完整/)
  })
}

{
  const { call } = tool(scanToolSpec, { status: 'error', error: 'coderef_scan: project_path 目录不存在: /nope' })
  const outcome = await call({ tool: 'td' })

  await check('a kernel error is refused with the kernel text', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /目录不存在/)
  })
}

console.log('\n# declarations: plan asserts the card really lists steps')

{
  const { call } = tool(planToolSpec, PLAN_OK)
  const outcome = await call({ intent: 'probe' })

  await check('a real plan card passes', () => {
    assert.equal(outcome.isError, false)
  })
  await check('the rendered text lists every step with its tool', () => {
    assert.match(textOf(outcome), /version → coderef_version/)
    assert.match(textOf(outcome), /audit_incr → coderef_audit/)
    assert.match(textOf(outcome), /scan_agent → coderef_scan/)
  })
  await check('the rendered text says the plan has not been executed', () => {
    assert.match(textOf(outcome), /还没有执行任何一步/)
  })
  await check('the rendered text names the plan id for the execution step', () => {
    assert.match(textOf(outcome), /plan_id=1f3212b4/)
  })
}

{
  const { call } = tool(planToolSpec, { ...PLAN_OK, steps: [] })
  const outcome = await call({ intent: 'probe' })

  await check('a plan card with no steps is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /没有列出任何步骤/)
  })
}

{
  const { call } = tool(planToolSpec, { ...PLAN_OK, steps: undefined })
  const outcome = await call({ intent: 'probe' })

  await check('a plan card without a steps array is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /steps/)
  })
}

{
  const { call } = tool(planToolSpec, {
    ...PLAN_OK,
    steps: [{ id: 'version', args: {} }],
  })
  const outcome = await call({ intent: 'probe' })

  await check('a step without a tool is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /缺少 tool/)
  })
}

{
  const { call } = tool(planToolSpec, { ...PLAN_OK, plan_id: undefined })
  const outcome = await call({ intent: 'probe' })

  await check('a plan card without a plan id is refused: it cannot be executed', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /plan_id/)
  })
}

{
  const { call } = tool(planToolSpec, { ...PLAN_OK, decision_points: undefined })
  const outcome = await call({ intent: 'probe' })

  await check('a plan card without decision points is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /decision_points/)
  })
}

{
  const { call } = tool(planToolSpec, PLAN_UNKNOWN_INTENT)
  const outcome = await call({ intent: 'nonsense' })

  await check('an unknown intent is refused with the kernel message', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /未知意图/)
  })
}

{
  // The LLM intent layer with no key: blocked, with a fallback that says what to do.
  const { call } = tool(planToolSpec, {
    status: 'blocked',
    tool: 'coderef_plan',
    intent_text: '帮我做一次提交前自查',
    mode: 'rule',
    router: {
      status: 'blocked',
      mode: 'rule',
      reason: '未配置可用的 LLM API Key，形态 B 不可用；已降级为规则模式',
      fallback: '改用 coderef_plan(intent=<枚举>) 选择链',
      supported_intents: ['probe', 'single_audit', 'recover', 'governance', 'asset', 'remind'],
    },
  })
  const outcome = await call({ intent_text: '帮我做一次提交前自查' })

  await check('a blocked intent layer is refused', () => {
    assert.equal(outcome.isError, true)
  })
  await check('the refusal carries the router reason and the fallback', () => {
    assert.match(textOf(outcome), /未配置可用的 LLM API Key/)
    assert.match(textOf(outcome), /intent=<枚举>/)
  })
}

console.log('\n# declarations: a broken declaration fails structurally')

{
  const spec = archAuditToolSpec({ backend: fakeBackend(ARCH_AUDIT_WITH_EDGES), projectRoot: '/project' })
  delete spec.assert
  const { call } = createKernelTool(spec)
  const outcome = await call({})

  await check('a declaration without an assertion is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /未声明内容断言/)
  })
  await check('the unverified answer never reaches the model', () => {
    assert.doesNotMatch(textOf(outcome), /架构健康度/)
  })
}

{
  const spec = archAuditToolSpec({ backend: fakeBackend(ARCH_AUDIT_WITH_EDGES), projectRoot: '/project' })
  spec.assert = () => { throw new Error('断言读到坏字段') }
  const { call } = createKernelTool(spec)
  const outcome = await call({})

  await check('a throwing assertion is refused', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /内容断言执行异常/)
    assert.match(textOf(outcome), /断言读到坏字段/)
  })
}

{
  const { call } = tool(archAuditToolSpec, null, { throws: new Error('内核不可用：kernel unavailable') })
  const outcome = await call({})

  await check('a dead kernel is refused with the kernel text', () => {
    assert.equal(outcome.isError, true)
    assert.match(textOf(outcome), /内核调用失败/)
    assert.match(textOf(outcome), /内核不可用/)
  })
}

{
  const { call } = tool(archAuditToolSpec, null, { throws: new Error('boom') })
  const outcome = await call({})

  await check('an assertion that returns nothing is refused', () => {
    // The kernel answers with `null`; there is nothing to check, so the
    // assertion must not pass it on.
    assert.equal(outcome.isError, true)
  })
}

console.log('\n# the real kernel')

// 真内核段按维度分片：冷缓存时单次全跑可能超过 300s，可分片执行。
// ARCH_SHARD=all（默认）执行全部分片；audit / scan / verify 各跑一段。
const ARCH_SHARD = process.env.ARCH_SHARD ?? 'all'
const SHARDS = ['all', 'audit', 'scan', 'verify']
if (!SHARDS.includes(ARCH_SHARD)) {
  throw new Error(`ARCH_SHARD 必须是 ${SHARDS.join(' / ')} 之一，收到: ${ARCH_SHARD}`)
}
const want = name => ARCH_SHARD === 'all' || ARCH_SHARD === name
console.log(`  shard: ${ARCH_SHARD}`)

{
  const resolvedPython = resolveKernelPython({ repoRoot })
const python = resolvedPython.python
  const home = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')

  if (!python || !existsSync(join(home, 'core', 'mcp_server.py'))) {
    // 真内核段是本用例的核心断言：缺内核时不能再静默降级成「88 checks passed, exit 0」。
    // 顶格 skipped: 让 run-all 的第四态能识别整段降级；同时把降级计入非零退出。
    console.log(`skipped: 真内核段未执行，kernel not installed (${python ?? '请设置 CODEREF_PYTHON'}, home=${home})；降级计入非零退出，不报 PASS`)
    console.log('  （纯逻辑断言仍全部通过；真内核断言未验证，不能算 PASS）')
    process.exitCode = 1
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

    // A project with code but no cross-module calls: the graph exists, and the
    // edge count is zero. This is the accident shape — health 10 "优秀" on a
    // graph that never proved anything.
    const root = mkdtempSync(join(tmpdir(), 'coderef-decl-'))
    writeFileSync(join(root, 'solo.js'), 'export function lonely() { return 1 }\n', 'utf8')
    await backend.call('coderef_memory', { action: 'sync', project_path: root, mode: 'full', background: false }, { timeoutMs: 180_000 })

    if (want('audit')) {
      const raw = await backend.call('coderef_arch_audit', { project_path: root }, { timeoutMs: 120_000 })
  
      await check('the kernel really answers the zero-edge "优秀" shape', () => {
        assert.equal(raw.ok, true)
        assert.equal(raw.graph_stats.has_kg, true)
        assert.equal(raw.graph_stats.calls_edges, 0)
        assert.equal(raw.summary.health, 10)
        assert.equal(raw.summary.health_label, '优秀')
      })
  
      const { call } = createKernelTool(archAuditToolSpec({ backend, projectRoot: root }))
      const outcome = await call({})
      await check('the declaration refuses the real zero-edge answer', () => {
        assert.equal(outcome.isError, true)
        assert.match(textOf(outcome), /零条边/)
        assert.match(textOf(outcome), /不可评/)
      })
      await check('the real "10 分 优秀" never reaches the model', () => {
        assert.doesNotMatch(textOf(outcome), /优秀/)
      })
    }

    if (want('scan')) {
      const rawScan = await backend.call('coderef_scan', { project_path: root, tool: 'agent', background: false }, { timeoutMs: 180_000 })
  
      await check('the kernel returns a scan answer with the expected fields', () => {
        assert.equal(rawScan.status, 'completed')
        assert.equal(rawScan.tool, 'coderef_scan')
        assert.equal(rawScan.dimension, 'agent')
        assert.equal(rawScan.project_path, root)
        assert.ok(Array.isArray(rawScan.findings), 'findings must be an array')
        assert.equal(typeof rawScan.summary, 'object')
        assert.equal(typeof rawScan.summary.findings, 'number')
        assert.equal(typeof rawScan.summary.total_files, 'number')
        assert.equal(typeof rawScan.summary.total_lines, 'number')
        assert.equal(typeof rawScan.summary.findings_weighted, 'number')
        assert.ok(Array.isArray(rawScan.errors))
        assert.equal(typeof rawScan.envelope.verdict, 'string')
      })
  
      const scanTool = createKernelTool(scanToolSpec({ backend, projectRoot: root }))
      const scanOutcome = await scanTool.call({ tool: 'agent' })
      await check('the declaration accepts the real scan answer', () => {
        assert.equal(scanOutcome.isError, false)
        assert.match(textOf(scanOutcome), /agent/)
      })
    }

    if (want('verify')) {
      // The kernel's own doc string calls the alignment score "0–100", but the
      // implementation is a weighted average of four 0–1 dimension scores, so it
      // really comes back as 0–1. The declaration must accept whatever the
      // kernel actually returns as long as it follows from its own dimensions.
      const targetArch = {
        version: '1.0',
        tech_roles: [{ id: 'core', name: '核心', target_modules: ['solo'] }],
        business_flows: [{ id: 'f1', name: '主流程', steps: [{ id: 's1', name: 'lonely' }] }],
      }
      const rawVerify = await backend.call('coderef_arch_verify', { project_path: root, target_arch: targetArch }, { timeoutMs: 120_000 })
  
      await check('the kernel returns an alignment answer with the expected fields', () => {
        assert.equal(rawVerify.ok, true)
        assert.equal(typeof rawVerify.score, 'number')
        assert.equal(typeof rawVerify.dimensions, 'object')
        for (const name of ['responsibility', 'dependency', 'business', 'health']) {
          assert.equal(typeof rawVerify.dimensions[name].score, 'number', `${name}.score`)
          assert.equal(typeof rawVerify.dimensions[name].weight, 'number', `${name}.weight`)
        }
        assert.ok(Array.isArray(rawVerify.gaps))
        assert.equal(typeof rawVerify.remaining.total, 'number')
      })
      await check('the real score is the weighted sum of its own four dimensions', () => {
        const weighted = ['responsibility', 'dependency', 'business', 'health']
          .reduce((sum, name) => sum + rawVerify.dimensions[name].score * rawVerify.dimensions[name].weight, 0)
        assert.ok(
          Math.abs(weighted - rawVerify.score) <= 0.02 || Math.abs(weighted * 100 - rawVerify.score) <= 2,
          `score ${rawVerify.score} is neither the 0–1 nor the 0–100 reading of ${weighted}`,
        )
      })
  
      const verifyTool = createKernelTool(archVerifyToolSpec({ backend, projectRoot: root }))
      const verifyOutcome = await verifyTool.call({})
      // This project has no target_arch configured, so the kernel's score:0 means
      // "not executed", not "bad architecture". The declaration must refuse it.
      // The happy path (a real score with four dimensions) is covered above with
      // a fake backend that returns the kernel's measured shape.
      await check('the declaration refuses a real un-executed alignment answer', () => {
        assert.equal(verifyOutcome.isError, true)
        const text = textOf(verifyOutcome)
        assert.match(text, /未执行|目标架构|未设置/)
        assert.doesNotMatch(text, /架构对齐度 [0-9]/, 'never present score:0 as a real score')
      })
  
      // The same tool on a project with no knowledge graph: the kernel answers
      // `score: 0`, and the declaration must refuse it rather than report 0 分.
      const bare = mkdtempSync(join(tmpdir(), 'coderef-decl-bare-'))
      writeFileSync(join(bare, 'x.js'), 'export const x = 1\n', 'utf8')
      // 裸调用没有声明层兜底：内核若不响应，这里会抛到任何 check 之外，
      // 进程直接终止、日志只剩一行匿名 FAIL（D15）。接住它，把超时变成
      // 一条有名字的断言失败 —— 「拒绝也算应答」，沉默必须被看见。
      const rawMissing = await backend
        .call('coderef_arch_verify', { project_path: bare }, { timeoutMs: 120_000 })
        .catch(error => ({ __kernelError: String(error?.message ?? error) }))
  
      await check('the kernel really answers score 0 when the graph is missing', () => {
        assert.equal(rawMissing.__kernelError, undefined,
          `内核没有作答：${rawMissing.__kernelError}`)
        assert.equal(rawMissing.ok, false)
        assert.equal(rawMissing.score, 0)
        assert.equal(typeof rawMissing.message, 'string')
      })
  
      const missingTool = createKernelTool(archVerifyToolSpec({ backend, projectRoot: bare }))
      const missingOutcome = await missingTool.call({})
      await check('the declaration refuses the real missing-graph answer', () => {
        assert.equal(missingOutcome.isError, true)
        assert.match(textOf(missingOutcome), /不是评分结果/)
      })
      await check('the missing-graph answer is never rendered as a score of 0', () => {
        assert.doesNotMatch(textOf(missingOutcome), /架构对齐度 0/)
      })
    }

    backend.close()
  }
}

console.log(`\n${passed} checks passed (${Date.now() - startedAt} ms, shard=${ARCH_SHARD})\n`)
