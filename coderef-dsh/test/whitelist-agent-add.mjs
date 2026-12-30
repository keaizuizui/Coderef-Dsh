/**
 * issue #36 回归：AI 收到用户授权后可经 coderef_whitelist(action=add) 登记误报；
 * 无授权不能静默自我豁免；审计字段落盘可追溯；只读动作不回归。
 *
 * 判据：
 *   A1 有 user_authorization → 写宿主 fp-store 1 条 occurrence 条目，字段齐全
 *      （fingerprint/file/line_hint/reason/source='agent-authorized'/created_by='agent'/
 *      operator/authorization_source/authorization_note/session_id/created_at/expires_at），
 *      createFpMatcher 能按指纹过滤该 finding，返回体含 entry id 与 total；
 *   A2 无授权（缺失/空串/空白/过短/非字符串）→ 拒绝，store 文件不创建、条目数不变，
 *      重复调用也不会静默写；
 *   A3 字段不合法（reason/rule_id/file 不存在/越界/绝对路径/目录/line 与 snippet 都缺/
 *      snippet 找不到或为空/line 非法/kind=rule|file/expires_days 越界）→ 拒绝且不写盘；
 *   A4 预算闸门：活跃条目将超 200，或过滤占比将超 30% → 拒绝；未超则成功并回报占比；
 *   A5 已停用条目同靶子（disabledRevivedBy）→ 拒绝复活，disabled 记录保持原样；
 *   A6 list / core_rules_get 仍走内核只读路径（action 原样透传），add 不触达内核；
 *   A7 展示侧能区分「AI 获用户授权登记」（技术报告 / 规则账本的误报段）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createKernelTool } from '../src/tools/factory.js'
import { createWhitelistToolDefinition, whitelistToolSpec } from '../src/tools/declarations/whitelist.js'
import {
  createFpMatcher,
  fingerprintOf,
  fpStorePath,
  loadFpStore,
  writeFpStore,
} from '../src/report/fp-store.js'
import {
  budgetGuard,
  latestAuditFindings,
  latestAuditFindingsInfo,
  registerAgentAuthorizedFp,
  resolveOccurrenceTarget,
} from '../src/report/fp-register.js'
import { renderTechReport } from '../src/report/tech-plain.js'
import { renderRuleLedgerReport } from '../src/metrics/indicators.js'
import {
  __resetUserNotices,
  checkUserAuthorization,
  peekUserNotices,
  recordUserNotice,
} from '../src/context/user-notice.js'

let passed = 0
/** @param {string} label @param {() => any} fn */
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const REASON = '这里用参数数组调用，外部输入拼不进 shell 命令，判据在本项目不成立'
const AUTH = '用户说：这条是误报，帮我登记一下'
const RULE = 'AGENT-SEC-36'
const APP = [
  "const cp = require('child_process')",
  "exec(cp, ['-c', userInput])",
  "console.log('done')",
].join('\n')
const SNIPPET = "exec(cp, ['-c', userInput])"
const FP_FUTURE = '2099-01-01T00:00:00.000Z'

/** @param {Record<string, string>} files */
function project(files = { 'src/app.js': APP }) {
  const root = mkdtempSync(join(tmpdir(), 'whitelist-agent-add-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  return root
}

/** @param {string} root @param {any} [answer] */
function makeTool(root, answer = { count: 0, entries: [] }) {
  const calls = []
  const backend = {
    available: true,
    calls,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
  const built = createKernelTool(whitelistToolSpec({ backend, projectRoot: () => root }))
  return { ...built, backend }
}

const roots = []
const tracked = root => {
  roots.push(root)
  return root
}
process.on('exit', () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/**
 * 记录本会话的真实用户消息（模拟每轮 pre-step 宿主看到的 payload.messages）。
 * 默认用户消息里包含 AUTH 这段原话，硬门核对才能通过。
 * @param {string} sessionId
 * @param {string} [text]
 */
function seedUserNotice(sessionId, text = `请把这条误报登记掉：${AUTH}。`) {
  return recordUserNotice(sessionId, [{ role: 'user', source: { kind: 'user' }, content: text }])
}

/**
 * 已记录用户原话的授权调用：先 seed 本会话用户消息，再带会话 exec 调工具。
 * @param {any} tool
 * @param {any} args
 * @param {string} [sessionId]
 * @param {string} [userText]
 */
function callAuthorized(tool, args, sessionId = 'sess-ok', userText) {
  seedUserNotice(sessionId, userText)
  return tool.call(args, { agent: { session: { id: sessionId } } })
}

/** 与工具调用同形的合法 add 入参。 */
function goodArgs(overrides = {}) {
  return {
    action: 'add',
    rule_id: RULE,
    file: 'src/app.js',
    line: 2,
    snippet: SNIPPET,
    reason: REASON,
    user_authorization: AUTH,
    evidence: 'src/app.js:2 参数数组调用',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
console.log('\n# A1 有用户授权 → 成功登记并可按指纹过滤')
{
  const root = tracked(project())
  const tool = makeTool(root)
  const exec = { agent: { session: { id: 'sess-a1' } } }
  seedUserNotice('sess-a1')
  const before = Date.now()
  const outcome = await tool.call(goodArgs(), exec)

  await check('有授权时登记成功且不经内核', () => {
    assert.equal(outcome.isError, false, outcome.error?.message)
    assert.match(outcome.content[0].text, /已登记误报/)
    assert.equal(tool.backend.calls.length, 0, 'add 是本地受控通道，不应调用内核')
  })

  await check('fp-store 写入 1 条 occurrence 条目，审计字段齐全', () => {
    const store = loadFpStore({ root })
    assert.equal(store.exists, true)
    assert.equal(store.entries.length, 1)
    const entry = store.entries[0]
    const expectedFp = fingerprintOf({ ruleId: RULE, relPath: 'src/app.js', snippet: SNIPPET })
    assert.match(entry.id, /^fp-\d{8}-[0-9a-f]{8}$/)
    assert.equal(entry.kind, 'occurrence')
    assert.equal(entry.rule_id, RULE)
    assert.equal(entry.file, 'src/app.js')
    assert.equal(entry.line_hint, 2)
    assert.equal(entry.snippet, SNIPPET)
    assert.equal(entry.fingerprint, expectedFp)
    assert.equal(entry.reason, REASON)
    assert.equal(entry.evidence, 'src/app.js:2 参数数组调用')
    assert.equal(entry.source, 'agent-authorized')
    assert.equal(entry.created_by, 'agent')
    assert.equal(entry.operator, 'agent')
    assert.equal(entry.authorization_source, 'user-notice')
    assert.equal(entry.authorization_note, AUTH)
    assert.equal(entry.session_id, 'sess-a1')
    assert.equal(entry.status, 'active')
    assert.ok(Number.isFinite(Date.parse(entry.created_at)))
    const ttl = Date.parse(entry.expires_at) - Date.parse(entry.created_at)
    assert.ok(Math.abs(ttl - 180 * 24 * 60 * 60 * 1000) < 60_000, `默认有效期应为 180 天，实际 ${ttl} ms`)
    assert.ok(Date.parse(entry.expires_at) > before)
  })

  await check('返回体文本含条目 id、指纹、来源与总数', () => {
    const entry = loadFpStore({ root }).entries[0]
    const text = outcome.content[0].text
    assert.ok(text.includes(entry.id), text)
    assert.ok(text.includes(entry.fingerprint), text)
    assert.match(text, /agent-authorized（AI 获用户授权登记）/)
    assert.match(text, /当前误报登记共 1 条/)
  })

  await check('createFpMatcher 能按指纹过滤该 finding，非同处/同规则不误伤', () => {
    const matcher = createFpMatcher({ root })
    const entry = matcher.entries[0]
    const finding = {
      rule: RULE, file: 'src/app.js', line: 2, snippet: SNIPPET,
      title: `[${RULE}] 命令注入`, severity: 'high',
    }
    assert.equal(matcher.match(finding)?.id, entry.id)
    assert.equal(matcher.reasonOf(finding), REASON)
    // 同规则不同片段的边界 finding：指纹失配，不能被吞。
    assert.equal(matcher.match({ ...finding, line: 1, snippet: "const cp = require('child_process')" }), null)
    assert.equal(matcher.match({ ...finding, rule: 'IRON-SEC-01' }), null)
  })

  await check('工具返回的 add 结果形状与 handle 约定一致', () => {
    const root2 = tracked(project())
    seedUserNotice('sess-shape')
    const direct = registerAgentAuthorizedFp({ root: root2, input: goodArgs(), sessionId: 'sess-shape' })
    assert.equal(direct.ok, true)
    assert.equal(direct.result.ok, true)
    assert.equal(direct.result.added, 1)
    assert.equal(typeof direct.result.entry.id, 'string')
    assert.equal(direct.result.total, 1)
  })

  await check('经 definition.execute 调用也走同一受控通道并返回 report', async () => {
    const root3 = tracked(project())
    const backend = { available: true, calls: [], async call(...args) { this.calls.push(args); return { count: 0, entries: [] } } }
    const definition = createWhitelistToolDefinition({ backend, projectRoot: () => root3 })
    seedUserNotice('sess-exec')
    const result = await definition.execute(goodArgs({ rule_id: 'IRON-SEC-04' }), { agent: { session: { id: 'sess-exec' } } })
    assert.equal(typeof result.report, 'string')
    assert.match(result.report, /已登记误报/)
    const entry = loadFpStore({ root: root3 }).entries[0]
    assert.equal(entry.session_id, 'sess-exec')
    assert.equal(entry.rule_id, 'IRON-SEC-04')
    assert.equal(backend.calls.length, 0)
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A1b snippet 优先定位 / 只给 snippet / expires_days 生效')
{
  const content = [
    'const a = 1',
    'const b = 2',
    'const c = 3',
    'riskyCall(input)',
    'const d = 4',
  ].join('\n')
  const root = tracked(project({ 'src/b.js': content }))
  const tool = makeTool(root)
  const outcome = await callAuthorized(tool, {
    action: 'add', rule_id: RULE, file: 'src/b.js', line: 1,
    snippet: 'riskyCall(input)', reason: REASON, user_authorization: AUTH,
    expires_days: 30,
  }, 'sess-a1b')
  await check('snippet 优先用于定位（line 只是提示），expires_days 生效', () => {
    assert.equal(outcome.isError, false, outcome.error?.message)
    const entry = loadFpStore({ root }).entries[0]
    assert.equal(entry.line_hint, 4)
    const ttl = Date.parse(entry.expires_at) - Date.parse(entry.created_at)
    assert.ok(Math.abs(ttl - 30 * 24 * 60 * 60 * 1000) < 60_000, `expires_days=30 应约 30 天，实际 ${ttl} ms`)
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A2 无授权不能静默自我豁免')
{
  const root = tracked(project())
  const tool = makeTool(root)
  const attempts = [
    ['缺失 user_authorization', (() => { const a = goodArgs(); delete a.user_authorization; return a })()],
    ['空串', goodArgs({ user_authorization: '' })],
    ['纯空白', goodArgs({ user_authorization: '     ' })],
    ['过短（2 字）', goodArgs({ user_authorization: '同意' })],
    ['非字符串', goodArgs({ user_authorization: 12345 })],
  ]
  await check('缺失/空/过短/非字符串授权一律拒绝，原因指向 user_authorization', async () => {
    for (const [label, args] of attempts) {
      const outcome = await tool.call(args, { agent: { session: { id: 'sess-x' } } })
      assert.equal(outcome.isError, true, `${label} 必须被拒绝`)
      assert.match(outcome.error.message, /user_authorization/, `${label} 的拒绝原因应说明缺授权`)
    }
  })
  await check('被拒后 store 文件没有创建，重复调用也不会静默写条目', async () => {
    for (let i = 0; i < 3; i += 1) {
      const outcome = await tool.call(goodArgs({ user_authorization: '' }))
      assert.equal(outcome.isError, true)
    }
    assert.equal(existsSync(fpStorePath(root)), false, '无授权调用不得创建 false-positives.json')
    assert.equal(loadFpStore({ root }).exists, false)
    assert.equal(loadFpStore({ root }).entries.length, 0)
    assert.equal(tool.backend.calls.length, 0)
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A3 字段不合法 → 结构化拒绝且不写半截')
{
  const root = tracked(project())
  const tool = makeTool(root)
  seedUserNotice('sess-bad')
  const cases = [
    ['缺 reason', goodArgs({ reason: undefined }), /reason/],
    ['reason 过短', goodArgs({ reason: '太短了' }), /reason/],
    ['rule_id 不合法（含下划线）', goodArgs({ rule_id: 'bad_rule' }), /rule_id/],
    ['rule_id 过短', goodArgs({ rule_id: 'A-' }), /rule_id/],
    ['rule_id 缺失', goodArgs({ rule_id: undefined }), /rule_id/],
    ['file 缺失', goodArgs({ file: undefined }), /file/],
    ['file 不存在', goodArgs({ file: 'src/nope.js' }), /不存在/],
    ['file 含 ..（越界）', goodArgs({ file: '../outside.js' }), /\.\.|越出/],
    ['file 是绝对路径', goodArgs({ file: join(root, 'src', 'app.js') }), /绝对路径/],
    ['file 是目录', goodArgs({ file: 'src' }), /不是普通文件/],
    ['line 与 snippet 都不给', goodArgs({ line: undefined, snippet: undefined }), /定位信息|line/],
    ['line=0', goodArgs({ line: 0 }), /line 必须是正整数/],
    ['line 负数', goodArgs({ line: -2, snippet: undefined }), /line 必须是正整数/],
    ['line 小数', goodArgs({ line: 1.5 }), /line 必须是正整数/],
    ['snippet 非字符串', goodArgs({ snippet: 42 }), /snippet 必须是字符串/],
    ['snippet 在文件里找不到', goodArgs({ snippet: 'this text is not in the file' }), /找不到/],
    ['snippet 只有注释', goodArgs({ snippet: '// only comment' }), /片段为空/],
    ['kind=rule 宽口径', goodArgs({ kind: 'rule' }), /宽口径/],
    ['kind=file 宽口径', goodArgs({ kind: 'file' }), /宽口径/],
    ['expires_days=0', goodArgs({ expires_days: 0 }), /expires_days/],
    ['expires_days=181', goodArgs({ expires_days: 181 }), /expires_days/],
    ['expires_days 非整数', goodArgs({ expires_days: 'abc' }), /expires_days/],
  ]
  await check(`${cases.length} 种非法入参全部拒绝并给出原因`, async () => {
    for (const [label, args, pattern] of cases) {
      const outcome = await tool.call(args, { agent: { session: { id: 'sess-bad' } } })
      assert.equal(outcome.isError, true, `${label} 必须被拒绝`)
      assert.match(outcome.error.message, pattern, `${label} 原因不符：${outcome.error.message}`)
    }
  })
  await check('非法入参不会留下任何条目（store 仍未创建）', () => {
    assert.equal(existsSync(fpStorePath(root)), false, '被拒的登记不得写盘')
    assert.equal(loadFpStore({ root }).entries.length, 0)
    assert.equal(tool.backend.calls.length, 0)
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A4 预算闸门：活跃条目上限与过滤占比')
{
  const root = tracked(project())
  const entries = []
  for (let i = 0; i < 200; i += 1) {
    entries.push({
      id: `fp-seed-${String(i).padStart(3, '0')}`,
      kind: 'rule', rule_id: `RULE-SEED-${i}`, fingerprint: '', file: '', line_hint: 0, snippet: '',
      reason: '这是一条测试用的历史误报登记理由（足够长）', source: 'human', evidence: '',
      created_by: 'test', created_at: '2026-01-01T00:00:00.000Z', expires_at: FP_FUTURE, status: 'active',
    })
  }
  writeFpStore({ root, entries })
  const tool = makeTool(root)
  const outcome = await callAuthorized(tool, goodArgs(), 'sess-a4a')
  await check('已有 200 条活跃条目时拒绝新增（上限 200）', () => {
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /超过上限 200/)
    assert.equal(loadFpStore({ root }).entries.length, 200, '拒绝时不得写入')
  })
}
{
  const root = tracked(project())
  const fp1 = fingerprintOf({ ruleId: RULE, relPath: 'src/app.js', snippet: SNIPPET })
  writeFpStore({
    root,
    entries: [{
      id: 'fp-seed-ratio', kind: 'occurrence', rule_id: RULE, fingerprint: fp1,
      file: 'src/app.js', line_hint: 2, snippet: SNIPPET,
      reason: '这是一条测试用的历史误报登记理由（足够长）', source: 'human', evidence: '',
      created_by: 'test', created_at: '2026-01-01T00:00:00.000Z', expires_at: FP_FUTURE, status: 'active',
    }],
  })
  const findings = [
    { rule: RULE, file: 'src/app.js', line: 2, snippet: SNIPPET, title: `[${RULE}] a` },
    { rule: 'IRON-SEC-01', file: 'src/app.js', line: 3, snippet: "console.log('done')", title: '[IRON-SEC-01] b' },
    { rule: 'RULE-X-1', file: 'src/app.js', line: 1, snippet: "const cp = require('child_process')", title: '[RULE-X-1] c' },
    { rule: 'RULE-X-2', file: 'src/app.js', line: 1, snippet: "const cp = require('child_process')", title: '[RULE-X-2] d' },
  ]
  mkdirSync(join(root, '.coderef'), { recursive: true })
  writeFileSync(join(root, '.coderef', 'audit_findings_test.json'), JSON.stringify({ findings }), 'utf8')
  const tool = makeTool(root)

  const blocked = await callAuthorized(tool, goodArgs({ rule_id: 'IRON-SEC-01', line: 3, snippet: "console.log('done')" }), 'sess-a4b')
  await check('新增后过滤占比将达 50%（>30%）→ 拒绝并说明占比', () => {
    assert.equal(blocked.isError, true)
    assert.match(blocked.error.message, /过滤占比 50%（2\/4）超过 30%/)
    assert.equal(loadFpStore({ root }).entries.length, 1, '拒绝时不得写入')
  })

  const allowed = await callAuthorized(tool, goodArgs({ rule_id: 'NEW-SEC-99', line: 3, snippet: "console.log('done')" }), 'sess-a4b')
  await check('占比未超阈值（25%）时允许登记，并在回执里回报过滤占比', () => {
    assert.equal(allowed.isError, false, allowed.error?.message)
    assert.match(allowed.content[0].text, /过滤占比 25%（1\/4）/)
    assert.equal(loadFpStore({ root }).entries.length, 2)
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A5 已停用条目同靶子 → 拒绝复活')
{
  const root = tracked(project())
  const fp = fingerprintOf({ ruleId: RULE, relPath: 'src/app.js', snippet: SNIPPET })
  writeFpStore({
    root,
    entries: [{
      id: 'fp-disabled-1', kind: 'occurrence', rule_id: RULE, fingerprint: fp,
      file: 'src/app.js', line_hint: 2, snippet: SNIPPET,
      reason: '这是一条被人停用的历史登记理由（足够长）', source: 'human', evidence: '',
      created_by: 'human', created_at: '2026-01-01T00:00:00.000Z', expires_at: FP_FUTURE, status: 'active',
    }],
  })
  // 人为停用（模拟 fp-entry disable）。
  const disabled = loadFpStore({ root }).entries.map(entry => ({
    ...entry, status: 'disabled', disabled_at: '2026-12-20T00:00:00.000Z',
    disabled_by: 'human', disabled_reason: '判据已修，不再适用',
  }))
  writeFpStore({ root, entries: disabled })
  const tool = makeTool(root)
  seedUserNotice('sess-a5')
  const outcome = await tool.call(goodArgs(), { agent: { session: { id: 'sess-a5' } } })
  await check('AI 带授权也不能静默复活被停用的同一靶子', async () => {
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /已停用的条目 fp-disabled-1/)
    const again = await tool.call(goodArgs({ reason: '换一个理由再登记一次也不能绕过停用决定' }), { agent: { session: { id: 'sess-a5' } } })
    assert.equal(again.isError, true)
    const store = loadFpStore({ root })
    assert.equal(store.entries.length, 1)
    assert.equal(store.entries[0].status, 'disabled')
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A6 只读动作仍走内核原路径，不回归')
{
  const root = tracked(project())
  const tool = makeTool(root, (name, args) => {
    if (args.action === 'core_rules_get') {
      return { entry_files: ['main.ts'], core_names: ['core'], min_files: 8 }
    }
    return { count: 0, entries: [] }
  })
  const listOutcome = await tool.call({ action: 'list' })
  const coreOutcome = await tool.call({ action: 'core_rules_get' })
  await check('list / core_rules_get 透传内核且渲染正常', () => {
    assert.equal(listOutcome.isError, false, listOutcome.error?.message)
    assert.match(listOutcome.content[0].text, /误报白名单/)
    assert.match(listOutcome.content[0].text, /action=add/)
    assert.equal(coreOutcome.isError, false, coreOutcome.error?.message)
    assert.match(coreOutcome.content[0].text, /核心模块判定规则/)
    assert.match(coreOutcome.content[0].text, /人工执行/)
    assert.equal(tool.backend.calls.length, 2)
    assert.equal(tool.backend.calls[0].name, 'coderef_whitelist')
    assert.deepEqual(tool.backend.calls[0].args, { project_path: root, action: 'list' })
    assert.deepEqual(tool.backend.calls[1].args, { project_path: root, action: 'core_rules_get' })
  })
  await check('只读调用与 add 混用：add 仍本地处理、不触达内核', async () => {
    seedUserNotice('sess-mix')
    const outcome = await tool.call(goodArgs(), { agent: { session: { id: 'sess-mix' } } })
    assert.equal(outcome.isError, false, outcome.error?.message)
    assert.equal(tool.backend.calls.length, 2, 'add 不应新增内核调用')
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A7 展示侧区分「AI 获用户授权登记」')
{
  const root = tracked(project())
  const tool = makeTool(root)
  seedUserNotice('sess-a7')
  const outcome = await tool.call(goodArgs(), { agent: { session: { id: 'sess-a7' } } })
  assert.equal(outcome.isError, false, outcome.error?.message)
  const matcher = createFpMatcher({ root })
  const finding = {
    rule: RULE, title: `[${RULE}] 命令注入`, file: 'src/app.js', line: 2,
    snippet: SNIPPET, severity: 'high', tool: 'iron', category: 'injection', detail: '外部输入进入命令执行',
  }
  await check('技术报告（人话）在误报说明里标注来源', () => {
    const text = renderTechReport([finding], { scannedFiles: 1, totalFiles: 1 }, true, matcher)
    assert.ok(text.includes('AI 获用户授权登记'), text.slice(0, 400))
  })
  await check('规则账本的误报登记段标出 agent-authorized 条目', () => {
    const text = renderRuleLedgerReport({ root })
    assert.ok(text.includes('AI 获用户授权登记'), text.slice(0, 400))
    assert.ok(text.includes('agent-authorized'), text.slice(0, 400))
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A5b HIGH-1：宽口径停用（rule / file）挡住 AI 新增同范围 occurrence')
{
  const seedDisabled = overrides => ({
    id: 'fp-seed', kind: 'rule', rule_id: RULE, fingerprint: '', file: '', line_hint: 0, snippet: '',
    reason: '这是一条被人工停用的宽口径登记理由（足够长）', source: 'human', evidence: '',
    created_by: 'human', created_at: '2026-01-01T00:00:00.000Z', expires_at: FP_FUTURE, status: 'disabled',
    disabled_at: '2026-12-20T00:00:00.000Z', disabled_by: 'human',
    disabled_reason: '这条规则已确认整体不再适用，别再放过',
    ...overrides,
  })

  seedUserNotice('sess-a5b')
  const asA5b = { agent: { session: { id: 'sess-a5b' } } }
  const rootRule = tracked(project())
  writeFpStore({ root: rootRule, entries: [seedDisabled({ id: 'fp-disabled-rule' })] })
  const outRule = await makeTool(rootRule).call(goodArgs(), asA5b)
  await check('已停用同规则 rule 条目 → AI 新增同规则 occurrence 被拒且不写盘', () => {
    assert.equal(outRule.isError, true)
    assert.match(outRule.error.message, /已停用的条目 fp-disabled-rule/)
    const store = loadFpStore({ root: rootRule })
    assert.equal(store.entries.length, 1)
    assert.equal(store.entries[0].status, 'disabled')
  })
  const outRuleOther = await makeTool(rootRule).call(goodArgs({ rule_id: 'OTHER-SEC-77' }), asA5b)
  await check('已停用 rule 条目是别的规则 → 不同规则仍允许登记', () => {
    assert.equal(outRuleOther.isError, false, outRuleOther.error?.message)
    assert.equal(loadFpStore({ root: rootRule }).entries.length, 2)
  })

  const rootFile = tracked(project())
  writeFpStore({ root: rootFile, entries: [seedDisabled({ id: 'fp-disabled-file', kind: 'file', file: 'src/app.js' })] })
  const outFile = await makeTool(rootFile).call(goodArgs(), asA5b)
  await check('已停用同文件同规则 file 条目 → AI 新增该文件 occurrence 被拒且不写盘', () => {
    assert.equal(outFile.isError, true)
    assert.match(outFile.error.message, /已停用的条目 fp-disabled-file/)
    assert.equal(loadFpStore({ root: rootFile }).entries.length, 1)
  })

  const rootFileNoRule = tracked(project())
  writeFpStore({
    root: rootFileNoRule,
    entries: [seedDisabled({ id: 'fp-disabled-file-any', kind: 'file', rule_id: '', file: 'src/app.js' })],
  })
  const outFileNoRule = await makeTool(rootFileNoRule).call(goodArgs(), asA5b)
  await check('已停用同文件、rule_id 为空的 file 条目 → AI 新增该文件 occurrence 被拒', () => {
    assert.equal(outFileNoRule.isError, true)
    assert.match(outFileNoRule.error.message, /已停用的条目 fp-disabled-file-any/)
    assert.equal(loadFpStore({ root: rootFileNoRule }).entries.length, 1)
  })

  const rootFileOther = tracked(project({ 'src/app.js': APP, 'src/other.js': APP }))
  writeFpStore({
    root: rootFileOther,
    entries: [seedDisabled({ id: 'fp-disabled-file-2', kind: 'file', file: 'src/other.js' })],
  })
  const outFileOther = await makeTool(rootFileOther).call(goodArgs(), asA5b)
  await check('已停用 file 条目是别的文件 → 不同文件仍允许登记', () => {
    assert.equal(outFileOther.isError, false, outFileOther.error?.message)
    assert.equal(loadFpStore({ root: rootFileOther }).entries.length, 2)
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A8 HIGH-2：符号链接/junction 逃不出项目根（register / 工具 / CLI 同口径）')
{
  const FP_ENTRY = fileURLToPath(new URL('../scripts/fp-entry.mjs', import.meta.url))
  const runFpEntry = args => spawnSync(process.execPath, [FP_ENTRY, ...args], { encoding: 'utf8' })
  const root = tracked(project())
  const outside = tracked(mkdtempSync(join(tmpdir(), 'whitelist-outside-')))
  writeFileSync(join(outside, 'secret.js'), `${SNIPPET}\n`, 'utf8')

  seedUserNotice('sess-a8')
  const asA8 = { agent: { session: { id: 'sess-a8' } } }

  // 目录 junction：Windows 非管理员即可创建（不依赖管理员权限），POSIX 退化为目录软链。
  let linked = false
  try {
    symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch (error) {
    console.log(`    SKIP: 当前环境无法创建目录 junction/软链（${error?.code ?? error?.message}）`)
  }
  if (linked) {
    await check('resolveOccurrenceTarget：经 junction 指向根外 → 拒绝', () => {
      const target = resolveOccurrenceTarget({ root, ruleId: RULE, file: 'linked/secret.js', snippet: SNIPPET })
      assert.equal(target.ok, false)
      assert.match(target.reason, /越出项目根/)
    })
    await check('工具 add：file 经 junction 指向根外 → 拒绝且不写盘', async () => {
      const tool = makeTool(root)
      const outcome = await tool.call(goodArgs({ file: 'linked/secret.js' }), asA8)
      assert.equal(outcome.isError, true)
      assert.match(outcome.error.message, /越出项目根/)
      assert.equal(existsSync(fpStorePath(root)), false, '逃逸路径被拒后不得写盘')
      assert.equal(tool.backend.calls.length, 0)
    })
    await check('CLI add：file 经 junction 指向根外 → 非零退出、无栈崩、不写盘', () => {
      const res = runFpEntry([
        'add', '--rule', RULE, '--file', 'linked/secret.js', '--line', '1',
        '--reason', REASON, '--source', 'human', '--root', root,
      ])
      assert.equal(res.status, 64, res.stderr)
      assert.match(res.stderr, /越出项目根/)
      assert.ok(!/\n\s+at /.test(res.stderr), `CLI 不应栈崩：${res.stderr}`)
      assert.equal(existsSync(fpStorePath(root)), false)
    })
  }

  // 文件级逃逸分支不允许空跑：先试文件符号链接（Windows 非管理员可能 EPERM），
  // 失败就回退到目录 junction 下的文件路径 `linked/secret.js`（同一个「file 参数
  // 指向根外真实文件」的逃逸面），并硬断言至少一种链接方式创建成功。
  let fileLinked = false
  try {
    symlinkSync(join(outside, 'secret.js'), join(root, 'evil-file.js'), 'file')
    fileLinked = true
  } catch (error) {
    console.log(`    SKIP: 当前环境无法创建文件符号链接，回退用目录 junction 覆盖文件路径逃逸（${error?.code ?? error?.message}）`)
  }
  const escapeFile = fileLinked ? 'evil-file.js' : (linked ? 'linked/secret.js' : '')
  await check('文件路径逃逸分支不空跑：文件软链或目录 junction 至少一种可用', () => {
    assert.ok(escapeFile.length > 0, '既建不了文件符号链接也建不了目录 junction，无法验证根外文件逃逸（请检查临时目录权限）')
    console.log(`    逃逸方式：${fileLinked ? '文件符号链接 evil-file.js' : '目录 junction 下 linked/secret.js'}`)
  })
  await check('文件路径指向根外 → resolveOccurrenceTarget / 工具都拒绝且不写盘', async () => {
    seedUserNotice('sess-a8-escape')
    const target = resolveOccurrenceTarget({ root, ruleId: RULE, file: escapeFile, snippet: SNIPPET })
    assert.equal(target.ok, false)
    assert.match(target.reason, /越出项目根/)
    const outcome = await makeTool(root).call(goodArgs({ file: escapeFile }), { agent: { session: { id: 'sess-a8-escape' } } })
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /越出项目根/)
    assert.equal(existsSync(fpStorePath(root)), false)
  })

  await check('CLI add：--file 是目录 → fail 明确原因（非栈崩）而非 readFileSync 异常', () => {
    const res = runFpEntry([
      'add', '--rule', RULE, '--file', 'src', '--line', '1',
      '--reason', REASON, '--source', 'human', '--root', root,
    ])
    assert.equal(res.status, 64, res.stderr)
    assert.match(res.stderr, /不是普通文件/)
    assert.ok(!/\n\s+at /.test(res.stderr), `CLI 不应栈崩：${res.stderr}`)
    assert.equal(existsSync(fpStorePath(root)), false)
  })

  await check('根内普通文件：CLI add 仍正常成功并落盘', () => {
    const res = runFpEntry([
      'add', '--rule', RULE, '--file', 'src/app.js', '--line', '2',
      '--reason', REASON, '--source', 'human', '--root', root,
    ])
    assert.equal(res.status, 0, res.stderr)
    const store = loadFpStore({ root })
    assert.equal(store.exists, true)
    assert.equal(store.entries.length, 1)
    assert.equal(store.entries[0].kind, 'occurrence')
    assert.equal(store.entries[0].file, 'src/app.js')
    assert.equal(store.entries[0].line_hint, 2)
    assert.equal(store.entries[0].source, 'human')
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A9 MEDIUM-5：latestAuditFindings / budgetGuard 健壮性')
{
  const fp1 = fingerprintOf({ ruleId: RULE, relPath: 'src/app.js', snippet: SNIPPET })
  const candidate = {
    id: 'fp-cand-1', kind: 'occurrence', rule_id: RULE, fingerprint: fp1,
    file: 'src/app.js', line_hint: 2, snippet: SNIPPET,
    reason: '这是一条测试候选误报登记理由（足够长）', source: 'human', evidence: '',
    created_by: 'test', created_at: '2026-01-01T00:00:00.000Z', expires_at: FP_FUTURE, status: 'active',
  }
  const findings = [
    { rule: RULE, file: 'src/app.js', line: 2, snippet: SNIPPET, title: `[${RULE}] a` },
    { rule: 'IRON-SEC-01', file: 'src/app.js', line: 3, snippet: "console.log('done')", title: '[IRON-SEC-01] b' },
    { rule: 'RULE-X-1', file: 'src/app.js', line: 1, snippet: "const cp = require('child_process')", title: '[RULE-X-1] c' },
  ]

  // 1) 只有形状不支持的明细（对象里没有 findings 数组）
  const shapeRoot = tracked(project())
  mkdirSync(join(shapeRoot, '.coderef'), { recursive: true })
  writeFileSync(join(shapeRoot, '.coderef', 'audit_findings_shape.json'), JSON.stringify({ summary: { ok: true } }), 'utf8')
  await check('形状不支持：latestAuditFindings 返回 null，info 区分 unsupported-shape', () => {
    assert.equal(latestAuditFindings(shapeRoot), null)
    assert.equal(latestAuditFindingsInfo(shapeRoot).problem, 'unsupported-shape')
  })
  await check('budgetGuard 对「形状不支持」如实说明，不冒充「没有可读文件」', () => {
    const guard = budgetGuard({ root: shapeRoot, entries: [], candidate })
    assert.equal(guard.ok, true)
    assert.match(guard.note, /形状不支持/)
    assert.doesNotMatch(guard.note, /没有可读的 \.coderef/)
  })

  // 2) 只有坏 JSON
  const badRoot = tracked(project())
  mkdirSync(join(badRoot, '.coderef'), { recursive: true })
  writeFileSync(join(badRoot, '.coderef', 'audit_findings_bad.json'), '{ broken', 'utf8')
  await check('只有坏 JSON：返回 null 且 info 标 unreadable，budgetGuard 说明读不出/坏文件', () => {
    assert.equal(latestAuditFindings(badRoot), null)
    assert.equal(latestAuditFindingsInfo(badRoot).problem, 'unreadable')
    const guard = budgetGuard({ root: badRoot, entries: [], candidate })
    assert.equal(guard.ok, true)
    assert.match(guard.note, /读不出|坏文件|不是合法 JSON/)
  })

  // 3) 目录都不存在
  const emptyRoot = tracked(project())
  await check('没有 .coderef/audit_findings_*.json：info 标 no-files，budgetGuard 跳过并说明', () => {
    assert.equal(latestAuditFindings(emptyRoot), null)
    assert.equal(latestAuditFindingsInfo(emptyRoot).problem, 'no-files')
    const guard = budgetGuard({ root: emptyRoot, entries: [], candidate })
    assert.equal(guard.ok, true)
    assert.match(guard.note, /没有可读的 \.coderef\/audit_findings_\*\.json/)
  })

  // 4) 最新：悬空链接（stat 抛错）/ 坏 JSON / 形状不支持；更旧：合法的顶层数组
  const mixedRoot = tracked(project())
  const coderefDir = join(mixedRoot, '.coderef')
  mkdirSync(coderefDir, { recursive: true })
  const topFile = join(coderefDir, 'audit_findings_top.json')
  const badFile = join(coderefDir, 'audit_findings_bad.json')
  const shapeFile = join(coderefDir, 'audit_findings_shape.json')
  writeFileSync(topFile, JSON.stringify(findings), 'utf8') // 顶层数组（不是 {findings:[...]}）
  writeFileSync(badFile, '{ broken', 'utf8')
  writeFileSync(shapeFile, JSON.stringify({ summary: { ok: true } }), 'utf8')
  const ago = seconds => new Date(Date.now() - seconds * 1000)
  utimesSync(topFile, ago(3600), ago(3600))
  utimesSync(shapeFile, ago(1800), ago(1800))
  utimesSync(badFile, ago(60), ago(60))
  let dangling = false
  try {
    // 指向根外不存在路径的 junction，让 statSync 抛 ENOENT（目录 junction 在 Windows 无需管理员）。
    const missingBase = tracked(mkdtempSync(join(tmpdir(), 'whitelist-missing-')))
    symlinkSync(join(missingBase, 'does-not-exist'), join(coderefDir, 'audit_findings_dangling.json'), 'junction')
    dangling = true
  } catch (error) {
    console.log(`    （当前环境无法创建悬空 junction，跳过悬空文件断言：${error?.code ?? error?.message}）`)
  }
  await check('顶层数组 findings 可读；坏 JSON / 悬空链接被跳过且不抛（悬空文件不导致崩溃）', () => {
    let found
    assert.doesNotThrow(() => { found = latestAuditFindings(mixedRoot) })
    assert.ok(Array.isArray(found))
    assert.equal(found.length, findings.length)
    assert.equal(latestAuditFindingsInfo(mixedRoot).problem, null)
    if (!dangling) console.log('    （无悬空 junction 用例：仅验证坏 JSON 跳过）')
  })
  await check('顶层数组 findings 能算过滤占比；新增后 33%（>30%）→ budgetGuard 拒绝', () => {
    const guard = budgetGuard({ root: mixedRoot, entries: [], candidate })
    assert.equal(guard.ok, false)
    assert.match(guard.reason, /过滤占比 33%（1\/3）超过 30%/)
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A10 LOW-10：CLI --source 与 agent-authorized 条目结构校验')
{
  const FP_ENTRY = fileURLToPath(new URL('../scripts/fp-entry.mjs', import.meta.url))
  const runFpEntry = args => spawnSync(process.execPath, [FP_ENTRY, ...args], { encoding: 'utf8' })
  const root = tracked(project())
  await check('CLI --source agent-authorized 被拒（只能工具写入），不写盘', () => {
    const res = runFpEntry([
      'add', '--rule', RULE, '--file', 'src/app.js', '--line', '2',
      '--reason', REASON, '--source', 'agent-authorized', '--root', root,
    ])
    assert.equal(res.status, 64, res.stderr)
    assert.match(res.stderr, /agent-authorized/)
    assert.match(res.stderr, /coderef_whitelist\(action=add\)/)
    assert.equal(existsSync(fpStorePath(root)), false)
  })

  const fp1 = fingerprintOf({ ruleId: RULE, relPath: 'src/app.js', snippet: SNIPPET })
  const base = {
    id: 'fp-forged-1', kind: 'occurrence', rule_id: RULE, fingerprint: fp1,
    file: 'src/app.js', line_hint: 2, snippet: SNIPPET, reason: REASON,
    source: 'agent-authorized', evidence: '',
    created_by: 'agent', created_at: '2026-01-01T00:00:00.000Z', expires_at: FP_FUTURE, status: 'active',
  }
  const seedStore = entries => {
    const dir = tracked(project())
    mkdirSync(join(dir, '.coderef', 'dsh'), { recursive: true })
    writeFileSync(join(dir, '.coderef', 'dsh', 'false-positives.json'), JSON.stringify({ version: 1, entries }), 'utf8')
    return dir
  }
  await check('手造 agent-authorized 缺 authorization_note / operator → loadFpStore 拒绝', () => {
    const missingNote = seedStore([base])
    assert.throws(() => loadFpStore({ root: missingNote }), /agent-authorized.*authorization_note/)
    const missingOperator = seedStore([{ ...base, authorization_note: AUTH }])
    assert.throws(() => loadFpStore({ root: missingOperator }), /created_by\/operator 必须是 agent/)
  })
  await check('手造 agent-authorized 的 created_by 不是 agent → loadFpStore 拒绝', () => {
    const wrongCreator = seedStore([{ ...base, authorization_note: AUTH, operator: 'agent', created_by: 'human' }])
    assert.throws(() => loadFpStore({ root: wrongCreator }), /created_by\/operator 必须是 agent/)
  })
  await check('带齐审计字段的 agent-authorized 条目可正常读回', () => {
    const valid = seedStore([{ ...base, operator: 'agent', authorization_note: AUTH }])
    const store = loadFpStore({ root: valid })
    assert.equal(store.entries.length, 1)
    assert.equal(store.entries[0].source, 'agent-authorized')
  })
}

// ---------------------------------------------------------------------------
console.log('\n# A11 授权硬门：user_authorization 必须是本会话用户消息的原话片段')
{
  const asSession = id => ({ agent: { session: { id } } })

  // 1) 没有任何用户消息记录 → 拒绝且不写盘
  {
    const root = tracked(project())
    const tool = makeTool(root)
    const outcome = await tool.call(goodArgs(), asSession('gate-none'))
    await check('本会话没有用户消息记录 → 拒绝且不写盘', () => {
      assert.equal(outcome.isError, true)
      assert.match(outcome.error.message, /user_authorization/)
      assert.match(outcome.error.message, /没有可信的用户消息记录|未通过核对/)
      assert.equal(existsSync(fpStorePath(root)), false, '硬门拒绝不得创建 fp-store')
      assert.equal(loadFpStore({ root }).entries.length, 0)
      assert.equal(tool.backend.calls.length, 0)
    })
  }

  // 2) 模型自编授权文本（会话里用户说的是别的话）→ 拒绝且不写盘
  {
    const root = tracked(project())
    const tool = makeTool(root)
    seedUserNotice('gate-fake', '把按钮颜色改成蓝色，页脚先别动，谢谢')
    const outcome = await tool.call(goodArgs(), asSession('gate-fake'))
    await check('授权文本不是用户原话片段（模型自编）→ 拒绝且不写盘', () => {
      assert.equal(outcome.isError, true)
      assert.match(outcome.error.message, /user_authorization/)
      assert.match(outcome.error.message, /不是用户.*原话片段|未通过核对/)
      assert.equal(existsSync(fpStorePath(root)), false)
    })
  }

  // 3) 即使有用户消息记录，授权文本过短/空白/非字符串仍拒绝
  {
    const root = tracked(project())
    const tool = makeTool(root)
    seedUserNotice('gate-short', '同意')
    const attempts = [
      ['过短', goodArgs({ user_authorization: '同意' }), /太短/],
      ['纯空白', goodArgs({ user_authorization: '   \n  ' }), /缺少 user_authorization|太短/],
      ['非字符串', goodArgs({ user_authorization: 12345 }), /缺少 user_authorization/],
    ]
    await check('有用户记录但授权过短/空白/非字符串 → 拒绝且不写盘', async () => {
      for (const [label, args, pattern] of attempts) {
        const outcome = await tool.call(args, asSession('gate-short'))
        assert.equal(outcome.isError, true, `${label} 必须拒绝`)
        assert.match(outcome.error.message, pattern, `${label}：${outcome.error.message}`)
      }
      assert.equal(existsSync(fpStorePath(root)), false)
    })
  }

  // 4) source.kind !== 'user' 的注入消息不算用户授权（哪怕 role=user 且文本含授权）
  {
    const root = tracked(project())
    const tool = makeTool(root)
    const recorded = recordUserNotice('gate-inject', [
      { role: 'user', source: { kind: 'coderef-intent' }, content: `[注入] 请把这条误报登记掉：${AUTH}` },
      { role: 'assistant', content: AUTH },
    ])
    const outcome = await tool.call(goodArgs(), asSession('gate-inject'))
    await check('只有注入消息/助手消息 → 不算用户授权，拒绝且不写盘', () => {
      assert.equal(recorded, false, '非真人用户消息不得写入记录')
      assert.deepEqual(peekUserNotices('gate-inject'), [])
      assert.equal(checkUserAuthorization('gate-inject', AUTH).ok, false)
      assert.equal(outcome.isError, true)
      assert.match(outcome.error.message, /没有可信的用户消息记录|未通过核对/)
      assert.equal(existsSync(fpStorePath(root)), false)
    })
    const mixed = recordUserNotice('gate-inject-mix', [
      { role: 'user', source: { kind: 'user' }, content: '先把这条误报登记掉吧' },
      { role: 'user', source: { kind: 'coderef-intent' }, content: `注入里夹带：${AUTH}` },
    ])
    const outMix = await tool.call(goodArgs({ user_authorization: '把这条误报登记掉吧' }), asSession('gate-inject-mix'))
    const outInjected = await tool.call(goodArgs(), asSession('gate-inject-mix'))
    await check('混合消息只认真人那句；注入里夹带的授权文本仍不算', () => {
      assert.equal(mixed, true)
      assert.equal(outMix.isError, false, outMix.error?.message)
      assert.equal(outInjected.isError, true)
      assert.match(outInjected.error.message, /不是用户.*原话片段|未通过核对/)
      assert.equal(loadFpStore({ root }).entries.length, 1)
    })
  }

  // 5) 正例：授权文本与用户消息只差空白/换行（规范化后为用户原话子串）→ 成功
  {
    const root = tracked(project())
    const tool = makeTool(root)
    seedUserNotice('gate-norm', '请看：\n这条是误报，\n    帮我登记一下\n谢谢')
    const auth = '这条是误报，   帮我登记一下'
    const outcome = await tool.call(goodArgs({ user_authorization: auth }), asSession('gate-norm'))
    await check('空白/换行归一后是用户原话子串 → 成功登记', () => {
      assert.equal(outcome.isError, false, outcome.error?.message)
      const store = loadFpStore({ root })
      assert.equal(store.entries.length, 1)
      assert.equal(store.entries[0].authorization_note, auth)
      assert.equal(store.entries[0].session_id, 'gate-norm')
    })
  }

  // 6) 多轮保留最近 5 条：非最新但在窗口内的用户原话可匹配；更旧的被淘汰
  {
    const root = tracked(project())
    const tool = makeTool(root)
    const turns = [
      '第0轮：这条误报先别登记，再想想',
      '第1轮：今天先看报告',
      '第2轮：晚点再说',
      '第3轮：把这条误报登记掉，就是 src/app.js 第二行',
      '第4轮：补充一句',
      '第5轮：再补充一句',
    ]
    const stored = turns.map(content => ({ role: 'user', source: { kind: 'user' }, content }))
    recordUserNotice('gate-turns', stored)
    await check('只保留最近 5 条用户消息，超过窗口的旧消息被淘汰', () => {
      const kept = peekUserNotices('gate-turns')
      assert.equal(kept.length, 5)
      assert.ok(!kept.includes('第0轮：这条误报先别登记，再想想'))
      assert.ok(kept.includes('第1轮：今天先看报告'))
      assert.equal(checkUserAuthorization('gate-turns', '第0轮：这条误报先别登记，再想想').ok, false)
    })
    const outcome = await tool.call(goodArgs({ user_authorization: '把这条误报登记掉' }), asSession('gate-turns'))
    await check('最近几条用户消息（非仅最新一条）里的原话片段可匹配 → 成功', () => {
      assert.equal(outcome.isError, false, outcome.error?.message)
      const store = loadFpStore({ root })
      assert.equal(store.entries.length, 1)
      assert.equal(store.entries[0].authorization_note, '把这条误报登记掉')
    })
    await check('本轮 payload 没有用户消息时不覆盖旧记录', () => {
      assert.equal(recordUserNotice('gate-turns', [{ role: 'assistant', content: '收到' }]), false)
      assert.equal(peekUserNotices('gate-turns').length, 5)
      assert.equal(checkUserAuthorization('gate-turns', '把这条误报登记掉').ok, true)
    })
  }

  // 7) 无会话 / 空会话 / 'global' 占位 / 直接调 register 都过不了硬门
  {
    const root = tracked(project())
    const tool = makeTool(root)
    const noExec = await tool.call(goodArgs())
    const emptySession = await tool.call(goodArgs(), asSession(''))
    const globalSession = await tool.call(goodArgs(), asSession('global'))
    const direct = registerAgentAuthorizedFp({ root, input: goodArgs(), sessionId: 'gate-direct' })
    await check('无会话/空会话/global 占位/直接调用 register 均被硬门拒绝且不写盘', () => {
      for (const outcome of [noExec, emptySession, globalSession]) {
        assert.equal(outcome.isError, true)
        assert.match(outcome.error.message, /user_authorization/)
        assert.match(outcome.error.message, /没有可信的会话|无法核验/)
      }
      assert.equal(direct.ok, false)
      assert.match(direct.reason, /没有可信的用户消息记录|未通过核对/)
      assert.equal(existsSync(fpStorePath(root)), false)
    })
  }

  // 8) 记录模块自身：空/无效 session 不记录；check 纯口径
  {
    await check('recordUserNotice 对空 session / 无用户文本返回 false 且不伪造记录', () => {
      assert.equal(recordUserNotice('', [{ role: 'user', content: AUTH }]), false)
      assert.equal(recordUserNotice('   ', [{ role: 'user', content: AUTH }]), false)
      assert.equal(recordUserNotice('global', [{ role: 'user', content: AUTH }]), false)
      assert.equal(recordUserNotice('gate-empty', [{ role: 'user', content: '   \n\t ' }]), false)
      assert.deepEqual(peekUserNotices('gate-empty'), [])
      assert.equal(checkUserAuthorization('gate-empty', AUTH).ok, false)
      assert.equal(checkUserAuthorization('gate-none', AUTH).ok, false)
      assert.equal(checkUserAuthorization('gate-empty', '同意').ok, false)
    })
  }
}

console.log(`\n${passed} checks passed`)
