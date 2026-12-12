/**
 * 治理签字工具 + 报告页生成器。
 *
 * 两件事一起测，因为它们解决的是同一个病：
 * 「系统说等你点头，但没地方点」和「系统指着报告页，但那是三天前的」。
 * 共同点都是——话说得对，用户照做不了。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildGovConfirmTool } from '../src/tools/declarations/gov-confirm-tool.js'
import { createPlainReportWriter, plainReportExists } from '../src/report/plain-page.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 造一个内核替身：记下每次调用，按预设回答。 */
function fakeBackend({ issues = [], counts = null, transitionOk = true, transitionMessage = '' } = {}) {
  const calls = []
  return {
    calls,
    call: async (name, args) => {
      calls.push({ name, args })
      if (name === 'coderef_gov_issues') {
        const statusCounts = counts ?? { Detected: issues.length, Confirmed: 0, Fixing: 0, Verified: 0, Archived: 0, Rejected: 0 }
        return { ok: true, count: issues.length, issues, status_counts: statusCounts }
      }
      if (name === 'coderef_gov_transition') {
        return transitionOk
          ? { ok: true, issue: { id: args.issue_id, status: 'Confirmed' }, message: 'ok' }
          : { ok: false, message: transitionMessage || '不允许这个流转' }
      }
      return { ok: false, error: `unknown tool ${name}` }
    },
  }
}

const twoIssues = [
  { id: 'G-001', title: '同一段代码抄了两份', severity: 'medium', status: 'Detected' },
  { id: 'G-002', title: '有个文件特别大', severity: 'high', status: 'Detected' },
]

const HOST_EXEC = { host: { auth: { actor: '张三' } } }
const tool = (backend, root = '/p') => buildGovConfirmTool({
  backend,
  projectRoot: () => root,
  getHumanIdentity: exec => exec?.host?.auth?.actor,
})

// ── 治理签字：看 ──

await check('preview 列出待确认的几条，且说人话（不出现 high/medium）', async () => {
  const b = fakeBackend({ issues: twoIssues })
  const r = await tool(b).execute({ mode: 'preview' })
  const text = r.report
  assert.match(text, /有 2 条等你确认/)
  assert.match(text, /G-001/)
  assert.match(text, /同一段代码抄了两份/)
  assert.doesNotMatch(text, /high|medium/, '不该把严重度原样丢给用户')
})

await check('preview 不写任何东西（看了不等于签了）', async () => {
  const b = fakeBackend({ issues: twoIssues })
  await tool(b).execute({ mode: 'preview' })
  const wrote = b.calls.filter(c => c.name === 'coderef_gov_transition')
  assert.equal(wrote.length, 0)
})

await check('还没建档（全零）时说「先建档」，不说「没有待确认」', async () => {
  const b = fakeBackend({
    issues: [],
    counts: { Detected: 0, Confirmed: 0, Fixing: 0, Verified: 0, Archived: 0, Rejected: 0 },
  })
  const r = await tool(b).execute({ mode: 'preview' })
  assert.match(r.report, /还没建过治理档案/)
  assert.match(r.report, /gov_start/)
})

await check('没有待确认但库里有历史 → 如实说「没有待确认」，不冒充没建档', async () => {
  const b = fakeBackend({
    issues: [],
    counts: { Detected: 0, Confirmed: 3, Fixing: 0, Verified: 0, Archived: 0, Rejected: 0 },
  })
  const r = await tool(b).execute({ mode: 'preview' })
  assert.match(r.report, /没有待确认的/)
})

// ── 治理签字：签 ──

await check('没有宿主认证身份一律拒（AI 不能用 confirmedBy 代签）', async () => {
  const b = fakeBackend({ issues: twoIssues })
  const r = await tool(b).execute({ mode: 'sign', issue_id: 'G-001', confirmedBy: 'AI 自报张三' })
  assert.match(r.report, /宿主确认|认证身份/)
  assert.equal(b.calls.filter(c => c.name === 'coderef_gov_transition').length, 0)
})

await check('不填 issue_id 时问「要签哪一条」', async () => {
  const b = fakeBackend({ issues: twoIssues })
  const r = await tool(b).execute({ mode: 'sign', confirmedBy: '张三' })
  assert.match(r.report, /要签哪一条/)
})

await check('id 不在待确认清单里 → 拒（防止签到一个看不见的项上）', async () => {
  const b = fakeBackend({ issues: twoIssues })
  const r = await tool(b).execute({ mode: 'sign', issue_id: 'G-999', confirmedBy: '张三' }, HOST_EXEC)
  assert.match(r.report, /没有 G-999/)
})

await check('填对名字和 id 才真的签，并把名字写进 actor', async () => {
  const b = fakeBackend({ issues: twoIssues })
  const r = await tool(b).execute({ mode: 'sign', issue_id: 'G-001', confirmedBy: '张三' }, HOST_EXEC)
  const moved = b.calls.filter(c => c.name === 'coderef_gov_transition')
  assert.equal(moved.length, 1)
  assert.equal(moved[0].args.to_state, 'Confirmed')
  assert.equal(moved[0].args.actor, '张三')
  assert.match(r.report, /已签 G-001/)
  assert.match(r.report, /还剩 1 条/)
})

await check('内核拒绝时如实报原因，不说签成了', async () => {
  const b = fakeBackend({ issues: twoIssues, transitionOk: false, transitionMessage: '非法流转' })
  const r = await tool(b).execute({ mode: 'sign', issue_id: 'G-001', confirmedBy: '张三' }, HOST_EXEC)
  assert.match(r.report, /非法流转/)
})

await check('默认模式是 preview，不会误签', async () => {
  const b = fakeBackend({ issues: twoIssues })
  const r = await tool(b).execute({ confirmedBy: '张三', issue_id: 'G-001' })
  assert.match(r.report, /等你确认/)
  assert.equal(b.calls.filter(c => c.name === 'coderef_gov_transition').length, 0)
})

// ── 报告页 ──

const tmp = mkdtempSync(join(tmpdir(), 'plains-'))

await check('没有审计数据时不生成空报告（不冒充结论）', async () => {
  const w = createPlainReportWriter({
    projectRoot: () => tmp,
    probe: { status: () => ({ available: false, reason: '未找到审计产物' }), allFindings: () => [] },
    log: { warn() {}, info() {} },
  })
  const r = w.regenerate()
  assert.equal(r.ok, false)
  assert.match(r.reason, /审计/)
  assert.equal(existsSync(join(tmp, '.coderef', 'report', 'plain', 'index.html')), false)
})

await check('有数据时真的写出页面，且页面带新鲜度标记', async () => {
  const findings = [
    { severity: 'medium', kind: 'quality', title: '同一段代码抄了两份', suggestion: '抽公共函数' },
    { severity: 'low', kind: 'style', title: '命名不一致', suggestion: '统一命名' },
  ]
  const w = createPlainReportWriter({
    projectRoot: () => tmp,
    probe: {
      status: () => ({ available: true, totalFiles: 10, scanTs: '2026-12-07 10:00:00', high: 0, medium: 1, low: 1 }),
      allFindings: () => findings,
    },
    chains: () => ({}),
    log: { warn() {}, info() {} },
  })
  const r = w.regenerate()
  assert.equal(r.ok, true, r.reason ?? '')
  assert.ok(existsSync(r.path))
  const html = readFileSync(r.path, 'utf8')
  // 这里原来期望「这份报告生成于 <现在>」——那一条恰恰编码了要修掉的错误做法：
  // 把墙钟时间写进页面，同一份数据每轮都产出不同字节，幂等就没了。
  // 现在页面只写「数据来自哪次检查」，页面本身新旧交给文件 mtime（probe 据此判过期）。
  assert.match(html, /数据来自/, '必须写明这份结论基于哪次检查')
  assert.match(html, /coderef-plain-report:[0-9a-f]+/, '必须带内容指纹，换进程也能判断要不要重写')
})

await check('数据没变就不重写（不每轮写盘）', async () => {
  const path = join(tmp, '.coderef', 'report', 'plain', 'index.html')
  const before = readFileSync(path, 'utf8')
  const w = createPlainReportWriter({
    projectRoot: () => tmp,
    probe: {
      status: () => ({ available: true, totalFiles: 10, scanTs: '2026-12-07 10:00:00', high: 0, medium: 1, low: 1 }),
      allFindings: () => [{ severity: 'medium', title: 'x', suggestion: 'y' }],
    },
    log: { warn() {}, info() {} },
  })
  // 第一次会写（对象是新的），第二次应跳过
  w.regenerate()
  const afterFirst = readFileSync(path, 'utf8')
  const r2 = w.regenerate()
  assert.equal(r2.skipped, true, '第二次应跳过')
  assert.equal(readFileSync(path, 'utf8'), afterFirst, '跳过的意思是连字节都不动')
  assert.notEqual(before, afterFirst, '换了数据就该重写')
})

await check('plainReportExists 只看文件真的在不在（不在就不给路径）', async () => {
  assert.equal(plainReportExists(tmp), true)
  const empty = mkdtempSync(join(tmpdir(), 'plains-empty-'))
  assert.equal(plainReportExists(empty), false, '空目录不能被当成「有报告」')
  rmSync(empty, { recursive: true, force: true })
})

await check('页面存在但内容为 0 字节时不算有报告', async () => {
  const zero = mkdtempSync(join(tmpdir(), 'plains-zero-'))
  mkdirSync(join(zero, '.coderef', 'report', 'plain'), { recursive: true })
  writeFileSync(join(zero, '.coderef', 'report', 'plain', 'index.html'), '')
  assert.equal(plainReportExists(zero), false)
  rmSync(zero, { recursive: true, force: true })
})

rmSync(tmp, { recursive: true, force: true })

console.log(`\n  ${passed} checks passed`)
