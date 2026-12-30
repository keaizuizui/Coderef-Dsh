/**
 * 治理族（gov_* + scope + whitelist）的声明测试。
 *
 * 这族的核心不是"工具能调通"，而是"内核的静默空不能被当成好消息"。内核
 * 实测（失败模式审计，内部记录不在本仓）：
 *   - `coderef_gov_issues` 在项目从未 `gov_start` 时返回
 *     `{ok:true, count:0, status_counts:全0, issues:[]}`，没有任何"尚未建档"
 *     的说明。这是全族最大的坑，因为它会被接进注入链路。
 *   - `coderef_gov_transition` 的非法流转返回 `{ok:false, message:"非法流转: ..."}`。
 *
 * 所以本文件的重点是三件事：
 *   1. 每个 assert 断言**返回体的具体字段**，不是"没抛错"；
 *   2. `gov_issues` 的静默空必须被点破，且**不得**渲染成「0 个问题」；
 *   3. `gov_report` 的大内容走"落盘回路径"，整份 HTML 不进上下文。
 *
 * 零依赖：只用 node: 内置模块 + 假 backend。末尾有一段真内核验证。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createKernelTool } from '../src/tools/factory.js'
import { assertGovClose, govCloseToolSpec } from '../src/tools/declarations/gov-close.js'
import { assertGovIssues, govIssuesDigest, govIssuesToolSpec, shapeIssues } from '../src/tools/declarations/gov-issues.js'
import { assertGovReport, govReportToolSpec } from '../src/tools/declarations/gov-report.js'
import { assertGovStart, govStartToolSpec } from '../src/tools/declarations/gov-start.js'
import { assertGovTransition, govTransitionToolSpec } from '../src/tools/declarations/gov-transition.js'
import { assertScope, scopeToolSpec } from '../src/tools/declarations/scope.js'
import { assertWhitelist, whitelistToolSpec } from '../src/tools/declarations/whitelist.js'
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

/** Build a tool from a declaration, wired to a fake backend. */
function tool(spec, answer, options = {}) {
  const backend = fakeBackend(answer, options)
  const built = createKernelTool(spec({ backend, projectRoot: () => '/project' }))
  return { ...built, backend }
}

// ---------------------------------------------------------------------------
// Canned answers copied from the real kernel (measured, not guessed).
// ---------------------------------------------------------------------------

const ZERO_COUNTS = {
  Detected: 0,
  Confirmed: 0,
  Fixing: 0,
  Verified: 0,
  Archived: 0,
  Rejected: 0,
}

/** `coderef_gov_issues` on a project that never started a cycle. */
const ISSUES_UNARCHIVED = {
  ok: true,
  view: 'open',
  count: 0,
  status_counts: { ...ZERO_COUNTS },
  issues: [],
  tool: 'coderef_gov_issues',
  project_path: '/project',
}

/** `coderef_gov_issues` with history, but the requested view is empty. */
const ISSUES_EMPTY_VIEW = {
  ok: true,
  view: 'archived',
  count: 0,
  status_counts: { ...ZERO_COUNTS, Archived: 3, Rejected: 1 },
  issues: [],
  tool: 'coderef_gov_issues',
  project_path: '/project',
}

/** `coderef_gov_issues` with real work items. */
const ISSUES_WITH_ITEMS = {
  ok: true,
  view: 'open',
  count: 2,
  status_counts: { ...ZERO_COUNTS, Detected: 1, Confirmed: 1 },
  issues: [
    { id: 'iss_a', severity: 'high', status: 'Detected', title: '游离模块 util.py' },
    { id: 'iss_b', severity: 'medium', status: 'Confirmed', title: '重复目录 mirror/' },
  ],
  tool: 'coderef_gov_issues',
  project_path: '/project',
}

/** `coderef_gov_start` — the kernel's failure shape when no target arch exists. */
const START_WITHOUT_ARCH = {
  ok: false,
  cycle: {
    id: 'cyc_9b772c1d7536',
    name: '体检 2026-11-26',
    status: 'open',
    start_date: '2026-11-26',
  },
  message: '未找到目标架构，请先 coderef_target_arch_set',
  tool: 'coderef_gov_start',
  project_path: '/project',
}

/** `coderef_gov_start` — the success shape. */
const START_OK = {
  ok: true,
  cycle: {
    id: 'cyc_97b5c006ec1d',
    name: '体检 2026-11-26',
    status: 'open',
    start_date: '2026-11-26',
  },
  new: 4,
  kept: 2,
  recurred: 1,
  reactivated: 0,
  skipped: 0,
  tool: 'coderef_gov_start',
  project_path: '/project',
}

/** `coderef_gov_transition` — a legal move. */
const TRANSITION_OK = {
  ok: true,
  message: 'Detected → Confirmed',
  issue: { id: 'iss_a', status: 'Confirmed', priority: 'high', assignee: 'me' },
  tool: 'coderef_gov_transition',
  project_path: '/project',
}

/** `coderef_gov_transition` — an illegal move (the kernel's own refusal). */
const TRANSITION_ILLEGAL = {
  ok: false,
  message: '非法流转: Detected → Fixing（允许: [\'Confirmed\', \'Rejected\']）',
  issue: { id: 'iss_a', status: 'Detected' },
  tool: 'coderef_gov_transition',
  project_path: '/project',
}

/** `coderef_gov_close` — the success shape. */
const CLOSE_OK = {
  ok: true,
  cycle: { id: 'cyc_97b5c006ec1d', name: '体检 2026-11-26', status: 'closed', end_date: '2026-11-26' },
  summary: {
    cycle_id: 'cyc_97b5c006ec1d',
    total: 6,
    done: 4,
    rejected: 1,
    recurred: 1,
    completion_rate: 0.67,
    remaining: 1,
  },
  tool: 'coderef_gov_close',
  project_path: '/project',
}

/** `coderef_gov_report` — the JSON shape, no cycle ever. */
const REPORT_NO_CYCLE = {
  ok: true,
  active_cycle: null,
  summary: null,
  trend: [],
  status_counts: { ...ZERO_COUNTS },
  tool: 'coderef_gov_report',
  project_path: '/project',
}

/** `coderef_gov_report` — the JSON shape with a live cycle and cross-cycle trend. */
const REPORT_OK = {
  ok: true,
  active_cycle: { id: 'cyc_1', name: '体检 C2', status: 'open' },
  summary: { cycle_id: 'cyc_1', total: 6, done: 4, rejected: 1, recurred: 1, completion_rate: 0.67, remaining: 1 },
  trend: [
    { cycle_id: 'cyc_0', name: '体检 C1', done: 3, remaining: 0, recurred: 2, completion_rate: 1 },
    { cycle_id: 'cyc_1', name: '体检 C2', done: 4, remaining: 1, recurred: 1, completion_rate: 0.67 },
  ],
  status_counts: { ...ZERO_COUNTS, Detected: 1, Confirmed: 1, Verified: 2, Archived: 1, Rejected: 1 },
  tool: 'coderef_gov_report',
  project_path: '/project',
}

/** `coderef_gov_report` — the board shape: the whole HTML sits in the answer. */
const REPORT_BOARD = {
  board_html: '/project/.coderef/gov_board.html',
  board_html_str: `<html><body>${'治理看板内容'.repeat(4000)}</body></html>`,
  active_cycle: { id: 'cyc_1', name: '体检 C2', status: 'open' },
  summary: { cycle_id: 'cyc_1', total: 6, done: 4, rejected: 1, recurred: 1, completion_rate: 0.67, remaining: 1 },
  trend: [],
  status_counts: { ...ZERO_COUNTS, Detected: 1 },
  tool: 'coderef_gov_report',
}

/** `coderef_scope` — the list shape. */
const SCOPE_LIST = {
  scope_path: '/project/.coderef/scope.json',
  version: 1,
  rules: [],
  counts: { exclude_glob: 0, include_override: 0, ignore_lib: 0 },
  note: 'exclude_glob/ignore_lib 只作用于扫描与检索；change_guard 不受 scope 影响',
  status: 'ok',
  tool: 'coderef_scope',
  action: 'list',
}

/** `coderef_whitelist` — the list shape. */
const WHITELIST_LIST = { count: 0, entries: [] }

/** `coderef_whitelist` — the core rules shape. */
const WHITELIST_CORE_RULES = {
  entry_files: ['main.py', 'app.py', 'server.py', 'run.py', '__init__.py'],
  core_names: [],
  min_files: 10,
}

// ---------------------------------------------------------------------------

console.log('\n# gov: buildArgs 映射')
{
  const start = tool(govStartToolSpec, START_OK)
  await start.call({ name: 'C1', description: '体检', end_date: '2026-12-01', max_unassigned: 20 })
  await check('gov_start 把模型参数映射成内核参数', () => {
    assert.equal(start.backend.calls[0].name, 'coderef_gov_start')
    assert.deepEqual(start.backend.calls[0].args, {
      project_path: '/project',
      name: 'C1',
      description: '体检',
      end_date: '2026-12-01',
      max_unassigned: 20,
    })
  })

  const bare = tool(govStartToolSpec, START_OK)
  await bare.call({})
  await check('gov_start 省略可选参数时不下发空值', () => {
    assert.deepEqual(bare.backend.calls[0].args, { project_path: '/project' })
  })

  const transition = tool(govTransitionToolSpec, TRANSITION_OK)
  await transition.call({ issue_id: 'iss_a', action: 'transition', to_state: 'Confirmed', actor: 'me', detail: 'd' })
  await check('gov_transition 映射 issue_id 与目标状态', () => {
    assert.deepEqual(transition.backend.calls[0].args, {
      project_path: '/project',
      issue_id: 'iss_a',
      action: 'transition',
      to_state: 'Confirmed',
      actor: 'me',
      detail: 'd',
    })
  })

  const reject = tool(govTransitionToolSpec, TRANSITION_OK)
  await reject.call({ issue_id: 'iss_a', action: 'reject', reason: '误报' })
  await check('gov_transition 豁免时带 reason 且不带 to_state', () => {
    assert.deepEqual(reject.backend.calls[0].args, {
      project_path: '/project',
      issue_id: 'iss_a',
      action: 'reject',
      reason: '误报',
    })
  })

  const missingId = tool(govTransitionToolSpec, TRANSITION_OK)
  const missingOutcome = await missingId.call({ action: 'transition', to_state: 'Confirmed' })
  await check('gov_transition 缺 issue_id 时连内核都不调', () => {
    assert.equal(missingId.backend.calls.length, 0)
    assert.equal(missingOutcome.isError, true)
    assert.match(missingOutcome.content[0].text, /issue_id/)
  })

  const issues = tool(govIssuesToolSpec, ISSUES_WITH_ITEMS)
  await issues.call({ view: 'high', status: 'Detected', cycle_id: 'cyc_1', assignee: 'me', limit: 10 })
  await check('gov_issues 映射视图与过滤条件', () => {
    assert.deepEqual(issues.backend.calls[0].args, {
      project_path: '/project',
      view: 'high',
      status: 'Detected',
      cycle_id: 'cyc_1',
      assignee: 'me',
      limit: 10,
    })
  })

  const close = tool(govCloseToolSpec, CLOSE_OK)
  await close.call({ cid: 'cyc_1', note: '本期结束' })
  await check('gov_close 映射 cid 与收尾备注', () => {
    assert.deepEqual(close.backend.calls[0].args, {
      project_path: '/project',
      cid: 'cyc_1',
      note: '本期结束',
    })
  })

  const report = tool(govReportToolSpec, REPORT_OK)
  await report.call({ action: 'report', out_format: 'html', cid: 'cyc_1' })
  await check('gov_report 映射 action 与输出格式', () => {
    assert.deepEqual(report.backend.calls[0].args, {
      project_path: '/project',
      action: 'report',
      cid: 'cyc_1',
      out_format: 'html',
    })
  })

  const board = tool(govReportToolSpec, REPORT_BOARD)
  await board.call({ action: 'board', interactive: false })
  await check('gov_report 看板模式只传看板自己的参数', () => {
    assert.deepEqual(board.backend.calls[0].args, {
      project_path: '/project',
      action: 'board',
      interactive: false,
    })
  })
}

console.log('\n# gov_issues: 静默空必须被点破')
{
  const { call } = tool(govIssuesToolSpec, ISSUES_UNARCHIVED)
  const outcome = await call({ view: 'open' })

  await check('尚未建档时判为未通过', () => {
    assert.equal(outcome.isError, true)
  })
  await check('未通过的理由点破「尚未建档」', () => {
    assert.match(outcome.content[0].text, /尚未建档/)
  })
  await check('未通过的理由说明这不是「没有问题」', () => {
    assert.match(outcome.content[0].text, /不等于/)
  })
  await check('未通过的理由给出补救动作', () => {
    assert.match(outcome.content[0].text, /coderef_gov_start/)
  })
  await check('未通过的答案不把「0」说成没问题', () => {
    assert.doesNotMatch(outcome.content[0].text, /0 个问题/)
    assert.doesNotMatch(outcome.content[0].text, /没有待治理的问题/)
  })

  await check('assert 直接调用也拒绝全零答案', () => {
    const verdict = assertGovIssues(ISSUES_UNARCHIVED)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /尚未建档/)
  })

  const { call: call2 } = tool(govIssuesToolSpec, ISSUES_EMPTY_VIEW)
  const emptyView = await call2({ view: 'archived' })
  await check('有历史但视图为空时通过断言（那不是静默空）', () => {
    assert.equal(emptyView.isError, false)
  })
  await check('有历史但视图为空时不说「0 个问题」', () => {
    assert.doesNotMatch(emptyView.content[0].text, /0 个问题/)
  })
  await check('有历史但视图为空时点出这是视图筛选结果', () => {
    assert.match(emptyView.content[0].text, /视图筛选/)
  })

  const { call: call3 } = tool(govIssuesToolSpec, ISSUES_WITH_ITEMS)
  const withItems = await call3({ view: 'open' })
  await check('真有工作项时通过并列出工作项', () => {
    assert.equal(withItems.isError, false)
    assert.match(withItems.content[0].text, /游离模块 util\.py/)
    assert.match(withItems.content[0].text, /重复目录 mirror\//)
  })

  await check('全零答案被明确区别于「视图筛选后为空」', () => {
    assert.equal(assertGovIssues(ISSUES_UNARCHIVED).ok, false)
    assert.equal(assertGovIssues(ISSUES_EMPTY_VIEW).ok, true)
  })

  // The renderer is exported and may be reached from outside the factory
  // (the injection path). It must be safe on its own, not only because the
  // assertion happens to block that shape first.
  await check('直接调用渲染时，全零答案也点破「尚未建档」', () => {
    const text = shapeIssues(ISSUES_UNARCHIVED)
    assert.match(text, /尚未建档/)
    assert.doesNotMatch(text, /0 个问题/)
  })
  await check('直接调用渲染时，也不出现「没有待治理的问题」这种说法', () => {
    assert.doesNotMatch(shapeIssues(ISSUES_UNARCHIVED), /没有待治理的问题/)
    assert.doesNotMatch(shapeIssues(ISSUES_EMPTY_VIEW), /没有待治理的问题/)
  })
}

console.log('\n# gov_issues: 注入素材')
{
  await check('全零答案不进上下文（宁可这一轮不注入）', () => {
    assert.equal(govIssuesDigest(ISSUES_UNARCHIVED), '')
  })
  await check('注入素材不说「0 个问题」', () => {
    const digest = govIssuesDigest(ISSUES_UNARCHIVED)
    assert.doesNotMatch(digest, /0 个问题/)
    assert.doesNotMatch(digest, /没有待治理/)
  })
  await check('有工作项时注入摘要', () => {
    const digest = govIssuesDigest(ISSUES_WITH_ITEMS)
    assert.match(digest, /在途工作项 2 项/)
    assert.match(digest, /游离模块 util\.py/)
  })
  await check('视图为空但有历史时注入的是筛选结果而不是「无问题」', () => {
    const digest = govIssuesDigest(ISSUES_EMPTY_VIEW)
    assert.match(digest, /无在途工作项/)
    assert.doesNotMatch(digest, /0 个问题/)
  })
  await check('坏答案不进上下文', () => {
    assert.equal(govIssuesDigest(null), '')
    assert.equal(govIssuesDigest({ ok: true }), '')
    assert.equal(govIssuesDigest({ ok: false, issues: [] }), '')
  })
}

console.log('\n# gov_issues: 协议层 spill 信封必须先解包')
{
  /** 把载荷写成真实文件，返回内核那种信封。 */
  const spillEnvelope = (payload) => {
    const dir = mkdtempSync(join(tmpdir(), 'coderef-gov-spill-'))
    const file = join(dir, 'result.json')
    writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
    return { note: '结果较大，已落盘（避免 MCP 转义膨胀）。请用 Read 读取文件内容。', file_path: file, chars: 12560 }
  }

  const readable = spillEnvelope(ISSUES_WITH_ITEMS)
  await check('可读 spill：断言解包后通过，不把「已落盘」当成没回答', () => {
    const verdict = assertGovIssues(readable)
    assert.equal(verdict.ok, true, verdict.reason)
    assert.match(verdict.summary, /在途工作项 2 项/)
  })
  await check('可读 spill：渲染读的是载荷而不是信封', () => {
    const text = shapeIssues(readable)
    assert.match(text, /游离模块 util\.py/)
    assert.doesNotMatch(text, /file_path|result\.json/)
  })
  await check('可读 spill：注入素材能取到载荷', () => {
    assert.match(govIssuesDigest(readable), /在途工作项 2 项/)
  })
  await check('可读 spill：走工厂后模型看到的是工作项而不是落盘路径', async () => {
    const { call } = tool(govIssuesToolSpec, readable)
    const outcome = await call({ view: 'open' })
    assert.equal(outcome.isError, false)
    assert.match(outcome.content[0].text, /游离模块 util\.py/)
    assert.doesNotMatch(outcome.content[0].text, /mcp_out|result\.json/)
  })

  const missing = { note: '结果较大，已落盘', file_path: '/nonexistent/coderef/result_missing.json', chars: 9000 }
  await check('路径不存在：fail-closed 且理由里写明路径', () => {
    const verdict = assertGovIssues(missing)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /result_missing\.json/)
    assert.match(verdict.reason, /读不回/)
    assert.doesNotMatch(verdict.reason, /内核没有以 ok:true 回答/)
  })
  await check('路径不存在：工厂把路径作为拒绝理由交给模型', async () => {
    const { call } = tool(govIssuesToolSpec, missing)
    const outcome = await call({ view: 'open' })
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /result_missing\.json/)
  })
  await check('路径不存在：注入链路这一轮不注入（不编造「没有问题」）', () => {
    assert.equal(govIssuesDigest(missing), '')
  })

  await check('载荷是 error：解包后把内核的错误原因透传，不报成「没回答」', () => {
    const failed = spillEnvelope({ ok: false, error: '治理库被另一个进程锁住，本次查询未完成' })
    const verdict = assertGovIssues(failed)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /治理库被另一个进程锁住/)
    assert.doesNotMatch(verdict.reason, /内核没有以 ok:true 回答/)
  })
  await check('载荷是坏 JSON：fail-closed 并写明路径', () => {
    const broken = spillEnvelope('{ this is not json')
    const verdict = assertGovIssues(broken)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /result\.json/)
  })
  await check('真实返回体自带 file_path 时不当信封：仍按原答案判定', () => {
    const inline = { ...ISSUES_WITH_ITEMS, file_path: '/project/report.html' }
    const verdict = assertGovIssues(inline)
    assert.equal(verdict.ok, true, verdict.reason)
  })
}

console.log('\n# gov_transition: 非法流转要显式报错')
{
  const { call } = tool(govTransitionToolSpec, TRANSITION_ILLEGAL)
  const outcome = await call({ issue_id: 'iss_a', action: 'transition', to_state: 'Fixing' })

  await check('非法流转判为错误', () => {
    assert.equal(outcome.isError, true)
  })
  await check('错误文本带上内核给的非法流转原因', () => {
    assert.match(outcome.content[0].text, /非法流转/)
    assert.match(outcome.content[0].text, /Detected → Fixing/)
  })
  await check('错误文本说明是内核拒绝了这次流转', () => {
    assert.match(outcome.content[0].text, /内核拒绝了这次流转/)
  })
  await check('非法流转不把当前状态说成新状态', () => {
    assert.doesNotMatch(outcome.content[0].text, /状态 Fixing/)
  })

  await check('assert 对非法流转返回 ok:false', () => {
    const verdict = assertGovTransition(TRANSITION_ILLEGAL)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /非法流转/)
  })

  const { call: okCall } = tool(govTransitionToolSpec, TRANSITION_OK)
  const okOutcome = await okCall({ issue_id: 'iss_a', action: 'transition', to_state: 'Confirmed' })
  await check('合法流转通过并给出新状态', () => {
    assert.equal(okOutcome.isError, false)
    assert.match(okOutcome.content[0].text, /Confirmed/)
  })

  await check('内核说明与 issue.status 不一致时判为未通过', () => {
    const verdict = assertGovTransition({
      ok: true,
      message: 'Detected → Confirmed',
      issue: { id: 'iss_a', status: 'Fixing' },
    })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /不一致/)
  })

  await check('缺少新状态时判为未通过', () => {
    assert.equal(assertGovTransition({ ok: true, message: 'Detected → Confirmed' }).ok, false)
    assert.equal(assertGovTransition({ ok: true, issue: { id: 'x' } }).ok, false)
  })

  await check('不在状态机内的状态判为未通过', () => {
    const verdict = assertGovTransition({ ok: true, issue: { id: 'x', status: 'Done' } })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /不在状态机内/)
  })

  await check('豁免成功时状态必须是 Rejected', () => {
    assert.equal(assertGovTransition({
      ok: true,
      message: '已豁免 (Rejected)',
      issue: { id: 'x', status: 'Rejected' },
    }).ok, true)
    assert.equal(assertGovTransition({
      ok: true,
      message: '已豁免 (Rejected)',
      issue: { id: 'x', status: 'Detected' },
    }).ok, false)
  })
}

console.log('\n# gov_start: 周期必须真的建出来')
{
  const { call } = tool(govStartToolSpec, START_OK)
  const outcome = await call({ name: 'C1' })
  await check('建档成功时通过并给出周期 id', () => {
    assert.equal(outcome.isError, false)
    assert.match(outcome.content[0].text, /cyc_97b5c006ec1d/)
  })
  await check('建档成功时给出差距导入统计', () => {
    assert.match(outcome.content[0].text, /新 4 条/)
    assert.match(outcome.content[0].text, /复发 1 条/)
  })

  await check('返回体没有周期 id 时判为未通过', () => {
    const verdict = assertGovStart({ ok: true, cycle: { name: 'C1' }, new: 0, kept: 0, recurred: 0 })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /缺少周期 id/)
  })
  await check('返回体没有 cycle 对象时判为未通过', () => {
    const verdict = assertGovStart({ ok: true, new: 0, kept: 0, recurred: 0 })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /缺少 cycle/)
  })
  await check('没有周期 id 的答案不会到达模型', async () => {
    const broken = tool(govStartToolSpec, { ok: true, new: 0, kept: 0, recurred: 0 })
    const brokenOutcome = await broken.call({})
    assert.equal(brokenOutcome.isError, true)
    assert.doesNotMatch(brokenOutcome.content[0].text, /体检 C1/)
  })
  await check('缺差距导入统计时判为未通过', () => {
    const verdict = assertGovStart({ ok: true, cycle: { id: 'cyc_x' } })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /导入统计/)
  })
  await check('内核明确报错（无目标架构）时是诚实的失败，能通过但渲染为失败', async () => {
    const failed = tool(govStartToolSpec, START_WITHOUT_ARCH)
    const failedOutcome = await failed.call({})
    assert.equal(failedOutcome.isError, false)
    assert.match(failedOutcome.content[0].text, /建档未成功/)
    assert.match(failedOutcome.content[0].text, /未找到目标架构/)
  })
}

console.log('\n# gov_close: 统计字段必须真的存在')
{
  const { call } = tool(govCloseToolSpec, CLOSE_OK)
  const outcome = await call({})
  await check('收尾成功时通过并给出本期统计', () => {
    assert.equal(outcome.isError, false)
    assert.match(outcome.content[0].text, /总数 6/)
    assert.match(outcome.content[0].text, /完成率 67%/)
  })
  await check('收尾成功时给出复发数', () => {
    assert.match(outcome.content[0].text, /复发 1/)
  })

  await check('缺 summary 时判为未通过', () => {
    const verdict = assertGovClose({ ok: true, cycle: { id: 'cyc_1' } })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /缺少 summary/)
  })
  await check('summary 少一个统计字段时判为未通过', () => {
    const partial = { ...CLOSE_OK.summary }
    delete partial.completion_rate
    const verdict = assertGovClose({ ok: true, cycle: { id: 'cyc_1' }, summary: partial })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /缺少统计字段/)
    assert.match(verdict.reason, /completion_rate/)
  })
  await check('没有 open 周期时是内核的明确拒绝，报错', () => {
    const verdict = assertGovClose({ ok: false, message: '没有 open 周期可关闭，请先用 coderef_gov_start 建档' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /没有 open 周期/)
  })
  await check('没有 open 周期时不渲染成「本期完成率 0%」', async () => {
    const failed = tool(govCloseToolSpec, { ok: false, message: '没有 open 周期可关闭' })
    const failedOutcome = await failed.call({})
    assert.equal(failedOutcome.isError, true)
    assert.doesNotMatch(failedOutcome.content[0].text, /完成率 0%/)
  })
}

console.log('\n# gov_report: 大内容走「落盘回路径」')
{
  const { call } = tool(govReportToolSpec, REPORT_BOARD)
  const outcome = await call({ action: 'board' })

  await check('看板报告通过断言', () => {
    assert.equal(outcome.isError, false)
  })
  await check('渲染只给产物路径，不含整份 HTML', () => {
    const text = outcome.content[0].text
    assert.match(text, /gov_board\.html/)
    assert.doesNotMatch(text, /治理看板内容/)
    assert.doesNotMatch(text, /<html>/)
  })
  await check('渲染不含 issues 明细数组', () => {
    assert.doesNotMatch(outcome.content[0].text, /iss_a/)
  })
  await check('渲染的长度远小于 HTML 本体', () => {
    assert.ok(outcome.content[0].text.length < 1000, `渲染长度 ${outcome.content[0].text.length} 过大`)
  })

  const spilled = tool(govReportToolSpec, {
    note: '结果较大，已落盘（避免 MCP 转义膨胀）。请用 Read 读取文件内容。',
    file_path: 'D:/kernel/cache/mcp_out/result_1b63.json',
    chars: 12560,
  })
  const spilledOutcome = await spilled.call({ action: 'board' })
  await check('内核 spill 载荷读不回时 fail closed，不凭路径说报告已生成', () => {
    // 这条 file_path 是合成的不存在文件（非内核真实 spill 载荷）。
    // 新语义：只回路径不算成功——assert 拒绝，渲染走降级文案。
    assert.equal(spilledOutcome.isError, true)
    // assert 层在解包失败时就拒绝，工具只返回拒绝理由——不会走到 shapeReport
    // 的降级文案（那是另一条测试覆盖的形状）。这里断言拒绝理由本身。
    assert.match(spilledOutcome.content[0].text, /载荷读不回|不能只凭一个路径/)
  })

  const { call: okCall } = tool(govReportToolSpec, REPORT_OK)
  const okOutcome = await okCall({ action: 'report' })
  await check('有周期的报告通过并给出完成率与复发', () => {
    assert.equal(okOutcome.isError, false)
    assert.match(okOutcome.content[0].text, /完成率 67%/)
    assert.match(okOutcome.content[0].text, /复发率 17%/)
  })
  await check('有周期的报告给出跨期趋势', () => {
    assert.match(okOutcome.content[0].text, /跨期趋势（2 期）/)
    assert.match(okOutcome.content[0].text, /体检 C1/)
  })

  const { call: noneCall } = tool(govReportToolSpec, REPORT_NO_CYCLE)
  const noneOutcome = await noneCall({ action: 'report' })
  await check('从未治理过的报告判为未通过（不是「完成率 0%」）', () => {
    assert.equal(noneOutcome.isError, true)
    assert.match(noneOutcome.content[0].text, /尚未建档/)
    assert.doesNotMatch(noneOutcome.content[0].text, /完成率 0%/)
  })
  await check('assert 对无周期报告返回 ok:false', () => {
    const verdict = assertGovReport(REPORT_NO_CYCLE)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /尚未建档/)
  })
  await check('缺 status_counts 时判为未通过', () => {
    const verdict = assertGovReport({ ok: true, active_cycle: { id: 'cyc_1' }, trend: [] })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /status_counts/)
  })
}

console.log('\n# scope / whitelist: 只读边界')
{
  const scope = tool(scopeToolSpec, SCOPE_LIST)
  const scopeOutcome = await scope.call({ action: 'list' })

  await check('scope 只读工具能读到范围规则', () => {
    assert.equal(scopeOutcome.isError, false)
    assert.match(scopeOutcome.content[0].text, /scope\.json/)
  })
  await check('scope 的参数 schema 里没有任何写动作', () => {
    const spec = scopeToolSpec({ backend: fakeBackend({}), projectRoot: () => '/project' })
    const properties = Object.keys(spec.parameters.properties)
    assert.deepEqual(properties, ['action'])
    const serialised = JSON.stringify(spec.parameters)
    for (const verb of ['write', 'add', 'remove', 'set', 'delete', 'update', 'create', 'drop']) {
      assert.ok(
        !new RegExp(`"${verb}"`, 'i').test(serialised),
        `参数 schema 里出现了写动作 "${verb}"`,
      )
    }
    assert.deepEqual(spec.parameters.properties.action.enum, ['list'])
  })
  await check('scope 只透传只读动作，模型拼不出写入动作', async () => {
    const sneaky = tool(scopeToolSpec, SCOPE_LIST)
    await sneaky.call({ action: 'add', pattern: 'vendor/**' })
    assert.equal(sneaky.backend.calls[0].args.action, 'list')
    assert.equal(sneaky.backend.calls[0].args.pattern, undefined)
  })
  await check('scope 的任何写入动作都到不了内核（逐个试）', async () => {
    const sneaky = tool(scopeToolSpec, SCOPE_LIST)
    for (const attempt of [
      { action: 'add', pattern: 'vendor/**' },
      { action: 'remove', kind: 'exclude_glob', pattern: 'x' },
      { action: 'verify' },
      { pattern: 'y' },
    ]) {
      await sneaky.call(attempt)
    }
    assert.equal(sneaky.backend.calls.length, 4)
    for (const call of sneaky.backend.calls) {
      assert.equal(call.args.action, 'list')
      assert.equal(call.args.pattern, undefined)
      assert.equal(call.args.rules, undefined)
      assert.equal(call.args.kind, undefined)
    }
  })
  await check('scope 描述里写明修改需人工执行', () => {
    const spec = scopeToolSpec({ backend: fakeBackend({}), projectRoot: () => '/project' })
    assert.match(spec.description, /人工执行/)
  })
  await check('scope 的规则数为零时不说成「范围已收紧」', () => {
    const verdict = assertScope(SCOPE_LIST)
    assert.equal(verdict.ok, true)
  })
  await check('scope 缺 counts 时判为未通过', () => {
    const verdict = assertScope({ ...SCOPE_LIST, counts: undefined })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /counts/)
  })
  await check('scope 的 counts 与 rules 长度不一致时判为未通过', () => {
    const verdict = assertScope({ ...SCOPE_LIST, counts: { exclude_glob: 2, include_override: 0, ignore_lib: 0 } })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /不一致/)
  })

  const whitelist = tool(whitelistToolSpec, WHITELIST_LIST)
  const whitelistOutcome = await whitelist.call({ action: 'list' })
  await check('whitelist 只读工具能读到白名单', () => {
    assert.equal(whitelistOutcome.isError, false)
    assert.match(whitelistOutcome.content[0].text, /误报白名单/)
  })
  await check('whitelist 参数 schema 声明只读动作 + 受控 add（带授权字段，无其它写动作）', () => {
    const spec = whitelistToolSpec({ backend: fakeBackend({}), projectRoot: () => '/project' })
    const properties = Object.keys(spec.parameters.properties)
    assert.deepEqual(properties, [
      'action', 'rule_id', 'file', 'line', 'snippet', 'reason', 'user_authorization', 'evidence', 'kind', 'expires_days',
    ])
    assert.equal(spec.parameters.additionalProperties, false)
    assert.deepEqual(spec.parameters.properties.action.enum, ['list', 'core_rules_get', 'add'])
    // 宽口径不由 AI 通道表达：kind 只允许 occurrence。
    assert.deepEqual(spec.parameters.properties.kind.enum, ['occurrence'])
    assert.match(spec.parameters.properties.user_authorization.description, /授权/)
    const serialised = JSON.stringify(spec.parameters)
    for (const verb of ['clear', 'core_rules_set', 'core_rules_reset', 'remove', 'delete', 'write']) {
      assert.ok(
        !new RegExp(`"${verb}"`, 'i').test(serialised),
        `参数 schema 里出现了未受控写动作 "${verb}"`,
      )
    }
  })
  await check('whitelist 未知动作直接报错，不再静默降级成 list', async () => {
    const sneaky = tool(whitelistToolSpec, WHITELIST_LIST)
    const outcome = await sneaky.call({ action: 'clear', entries: [{ file: 'x.py' }] })
    assert.equal(outcome.isError, true, '未知 action 必须报错')
    assert.match(outcome.error.message, /未知 action/)
    assert.equal(sneaky.backend.calls.length, 0, '未识别的动作连内核都不该触达')
  })
  await check('whitelist 的 add 没有 user_authorization 一律拒绝且不触达内核', async () => {
    const sneaky = tool(whitelistToolSpec, WHITELIST_LIST)
    const outcome = await sneaky.call({
      action: 'add', rule_id: 'AGENT-SEC-36', file: 'src/a.js', line: 1,
      reason: '这里用参数数组调用，外部输入拼不进 shell',
    })
    assert.equal(outcome.isError, true, '无授权登记必须被拒')
    assert.match(outcome.error.message, /user_authorization/)
    assert.equal(sneaky.backend.calls.length, 0)
  })
  await check('whitelist 的受控写动作都到不了内核（逐个试）', async () => {
    const sneaky = tool(whitelistToolSpec, WHITELIST_LIST)
    for (const attempt of [
      { action: 'clear' },
      { action: 'core_rules_set', core_rules: { entry_files: [] } },
      { action: 'core_rules_reset' },
      {
        action: 'add', rule_id: 'AGENT-SEC-36', file: 'src/a.js', line: 1,
        reason: '这里用参数数组调用，外部输入拼不进 shell',
        user_authorization: '用户明确说这条是误报，帮我登记',
      },
    ]) {
      const outcome = await sneaky.call(attempt)
      assert.equal(outcome.isError, true, `未受控/不合法的动作必须被拒：${attempt.action}`)
    }
    assert.equal(sneaky.backend.calls.length, 0)
  })
  await check('whitelist 描述写明受控 add 需用户授权、宽口径与核心规则修改仍需人工', () => {
    const spec = whitelistToolSpec({ backend: fakeBackend({}), projectRoot: () => '/project' })
    assert.match(spec.description, /人工执行/)
    assert.match(spec.description, /user_authorization/)
    assert.match(spec.description, /action=add/)
  })

  const coreRules = tool(whitelistToolSpec, WHITELIST_CORE_RULES)
  const coreOutcome = await coreRules.call({ action: 'core_rules_get' })
  await check('whitelist 的核心模块规则形状也能读', () => {
    assert.equal(coreOutcome.isError, false)
    assert.match(coreOutcome.content[0].text, /核心模块判定规则/)
    assert.match(coreOutcome.content[0].text, /min_files|文件数阈值/)
  })
  await check('核心模块规则缺字段时判为未通过', () => {
    assert.equal(assertWhitelist({ entry_files: ['a.py'] }).ok, false)
    assert.equal(assertWhitelist({ entry_files: [], core_names: [] }).ok, false)
    assert.equal(assertWhitelist({ core_names: [], min_files: 3 }).ok, false)
  })
  await check('白名单 count 与 entries 长度不一致时判为未通过', () => {
    const verdict = assertWhitelist({ count: 3, entries: [] })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /不一致/)
  })
  await check('白名单两种形状都不认时判为未通过', () => {
    const verdict = assertWhitelist({ something: 'else' })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /既没有 entries/)
  })
}

console.log('\n# 工厂的失败路径（assert 缺失 / 抛错 / 内核抛错）')
{
  const broken = createKernelTool({
    name: 'coderef_broken',
    description: '测试用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    kernelTool: 'coderef_gov_issues',
    buildArgs: (_args, ctx) => ({ project_path: ctx.projectRoot }),
    render: () => [{ type: 'text', text: 'ok' }],
    ctx: { backend: fakeBackend(ISSUES_WITH_ITEMS), projectRoot: () => '/project' },
  })
  const missing = await broken.call({})
  await check('声明没有 assert 时判为失败', () => {
    assert.equal(missing.isError, true)
    assert.match(missing.content[0].text, /未声明内容断言/)
  })

  const throwing = createKernelTool({
    name: 'coderef_throwing',
    description: '测试用。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    kernelTool: 'coderef_gov_issues',
    buildArgs: (_args, ctx) => ({ project_path: ctx.projectRoot }),
    assert: () => { throw new Error('断言读到坏字段') },
    render: () => [{ type: 'text', text: 'ok' }],
    ctx: { backend: fakeBackend(ISSUES_WITH_ITEMS), projectRoot: () => '/project' },
  })
  const crashed = await throwing.call({})
  await check('assert 抛错时判为失败并带上原因', () => {
    assert.equal(crashed.isError, true)
    assert.match(crashed.content[0].text, /内容断言执行异常/)
    assert.match(crashed.content[0].text, /断言读到坏字段/)
  })

  const dead = tool(govIssuesToolSpec, null, { throws: new Error('内核不可用') })
  const deadOutcome = await dead.call({})
  await check('内核抛错时判为失败并带上原因', () => {
    assert.equal(deadOutcome.isError, true)
    assert.match(deadOutcome.content[0].text, /内核调用失败/)
    assert.match(deadOutcome.content[0].text, /内核不可用/)
  })
}

console.log('\n# 每个工具的 assert 都断言具体字段')
{
  await check('gov_start 的 assert 读 cycle.id 与导入统计', () => {
    assert.equal(assertGovStart(START_OK).ok, true)
    assert.equal(assertGovStart({ ...START_OK, cycle: { id: '' } }).ok, false)
  })
  await check('gov_transition 的 assert 读 issue.status', () => {
    assert.equal(assertGovTransition(TRANSITION_OK).ok, true)
    assert.equal(assertGovTransition({ ...TRANSITION_OK, issue: null }).ok, false)
  })
  await check('gov_issues 的 assert 读 count / issues / status_counts', () => {
    assert.equal(assertGovIssues(ISSUES_WITH_ITEMS).ok, true)
    assert.equal(assertGovIssues({ ...ISSUES_WITH_ITEMS, count: 5 }).ok, false)
    assert.equal(assertGovIssues({ ...ISSUES_WITH_ITEMS, issues: undefined }).ok, false)
  })
  await check('gov_close 的 assert 读 summary 的六个统计字段', () => {
    assert.equal(assertGovClose(CLOSE_OK).ok, true)
    assert.equal(assertGovClose({ ok: true, cycle: { id: 'c' }, summary: {} }).ok, false)
  })
  await check('gov_report 的 assert 读 trend / status_counts / 产物路径', () => {
    assert.equal(assertGovReport(REPORT_OK).ok, true)
    assert.equal(assertGovReport({ ...REPORT_OK, trend: undefined }).ok, false)
    // 只凭路径不再算成功（合成输入，非内核返回）：载荷读不回必须拒绝。
    assert.equal(assertGovReport({ file_path: '/tmp/x.json', chars: 10 }).ok, false)
    assert.equal(assertGovReport({ report_html: '/tmp/r.html' }).ok, true)
  })
  await check('scope 的 assert 读 scope_path / rules / counts', () => {
    assert.equal(assertScope(SCOPE_LIST).ok, true)
    assert.equal(assertScope({ ...SCOPE_LIST, rules: undefined }).ok, false)
    assert.equal(assertScope({ ...SCOPE_LIST, scope_path: '' }).ok, false)
  })
  await check('whitelist 的 assert 读 entries、核心模块规则字段或 add 成功回执', () => {
    assert.equal(assertWhitelist(WHITELIST_LIST).ok, true)
    assert.equal(assertWhitelist(WHITELIST_CORE_RULES).ok, true)
    assert.equal(assertWhitelist({}).ok, false)
    assert.equal(assertWhitelist({ ok: true, added: 1, entry: { id: 'fp-1', rule_id: 'AGENT-SEC-36' }, total: 3 }).ok, true)
    assert.equal(assertWhitelist({ ok: true, added: 1, entry: { id: '' }, total: 3 }).ok, false)
    assert.equal(assertWhitelist({ ok: true, added: 0, entry: { id: 'fp-1' }, total: 3 }).ok, false)
  })
}

console.log('\n# 真内核')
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
    await check('内核起来了', () => {
      assert.equal(started, true, backend.error)
    })

    const root = mkdtempSync(join(tmpdir(), 'coderef-gov-'))
    writeFileSync(join(root, 'app.js'), 'export function run(x) {\n  return x\n}\n', 'utf8')

    // A project that never started a governance cycle: the kernel answers
    // `count:0` with no "not archived yet" note at all. This is the answer the
    // whole family is measured against.
    const rawIssues = await backend.call('coderef_gov_issues', { project_path: root, view: 'open' }, { timeoutMs: 60_000 })

    await check('真内核的 gov_issues 返回体确有这些字段', () => {
      assert.equal(rawIssues.ok, true)
      assert.equal(rawIssues.view, 'open')
      assert.equal(typeof rawIssues.count, 'number')
      assert.ok(Array.isArray(rawIssues.issues))
      assert.equal(typeof rawIssues.status_counts, 'object')
      assert.equal(typeof rawIssues.status_counts.Detected, 'number')
      assert.equal(rawIssues.count, rawIssues.issues.length)
    })

    await check('真内核的空治理库确实触发了「尚未建档」这条拒绝', () => {
      const allZero = Object.values(rawIssues.status_counts).every(v => v === 0)
      assert.equal(rawIssues.count, 0)
      assert.equal(allZero, true)
      const verdict = assertGovIssues(rawIssues)
      assert.equal(verdict.ok, false)
      assert.match(verdict.reason, /尚未建档/)
    })

    await check('真内核的空治理库不产出注入素材', () => {
      assert.equal(govIssuesDigest(rawIssues), '')
    })

    const { call } = createKernelTool(
      govIssuesToolSpec({ backend, projectRoot: () => root }),
    )
    const outcome = await call({ view: 'open' })
    await check('真内核走工厂时，静默空被判为未通过且点破原因', () => {
      assert.equal(outcome.isError, true)
      assert.match(outcome.content[0].text, /尚未建档/)
      assert.doesNotMatch(outcome.content[0].text, /0 个问题/)
    })

    const rawScope = await backend.call('coderef_scope', { project_path: root, action: 'list' }, { timeoutMs: 60_000 })
    await check('真内核的 scope 返回体确有这些字段', () => {
      assert.equal(rawScope.status, 'ok')
      assert.equal(rawScope.action, 'list')
      assert.equal(typeof rawScope.scope_path, 'string')
      assert.ok(Array.isArray(rawScope.rules))
      assert.equal(typeof rawScope.counts, 'object')
      assert.equal(typeof rawScope.counts.exclude_glob, 'number')
    })

    await check('真内核的 scope 答案通过只读断言', () => {
      const verdict = assertScope(rawScope)
      assert.equal(verdict.ok, true, verdict.reason)
    })

    const scopeTool = createKernelTool(scopeToolSpec({ backend, projectRoot: () => root }))
    const scopeOutcome = await scopeTool.call({ action: 'list' })
    await check('真内核走工厂时 scope 能读到规则', () => {
      assert.equal(scopeOutcome.isError, false)
      assert.match(scopeOutcome.content[0].text, /scope\.json/)
    })

    backend.close()
  }
}

console.log(`\n${passed} checks passed\n`)
