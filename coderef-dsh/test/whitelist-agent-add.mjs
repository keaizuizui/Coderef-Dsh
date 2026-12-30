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
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createKernelTool } from '../src/tools/factory.js'
import { createWhitelistToolDefinition, whitelistToolSpec } from '../src/tools/declarations/whitelist.js'
import {
  createFpMatcher,
  fingerprintOf,
  fpStorePath,
  loadFpStore,
  writeFpStore,
} from '../src/report/fp-store.js'
import { registerAgentAuthorizedFp } from '../src/report/fp-register.js'
import { renderTechReport } from '../src/report/tech-plain.js'
import { renderRuleLedgerReport } from '../src/metrics/indicators.js'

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
  const outcome = await tool.call({
    action: 'add', rule_id: RULE, file: 'src/b.js', line: 1,
    snippet: 'riskyCall(input)', reason: REASON, user_authorization: AUTH,
    expires_days: 30,
  })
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
  const outcome = await tool.call(goodArgs())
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

  const blocked = await tool.call(goodArgs({ rule_id: 'IRON-SEC-01', line: 3, snippet: "console.log('done')" }))
  await check('新增后过滤占比将达 50%（>30%）→ 拒绝并说明占比', () => {
    assert.equal(blocked.isError, true)
    assert.match(blocked.error.message, /过滤占比 50%（2\/4）超过 30%/)
    assert.equal(loadFpStore({ root }).entries.length, 1, '拒绝时不得写入')
  })

  const allowed = await tool.call(goodArgs({ rule_id: 'NEW-SEC-99', line: 3, snippet: "console.log('done')" }))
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
  const outcome = await tool.call(goodArgs())
  await check('AI 带授权也不能静默复活被停用的同一靶子', async () => {
    assert.equal(outcome.isError, true)
    assert.match(outcome.error.message, /已停用的条目 fp-disabled-1/)
    const again = await tool.call(goodArgs({ reason: '换一个理由再登记一次也不能绕过停用决定' }))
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

console.log(`\n${passed} checks passed`)
