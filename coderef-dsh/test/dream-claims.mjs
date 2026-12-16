/**
 * 梦的声明级引用 + 生命周期五态 + 先 diff 后写可回滚（Synthadoc 三条落地建议）。
 *
 * 钉住：
 *   1. 每条论断要么带 `^[path:Lx-Ly]`，要么记「未溯源」；引用可定位才算 grounded；
 *   2. 只核「行区间存在且非空」，不冒充语义忠实度；
 *   3. 生命周期 append-only，draft → active 必须人签字，archived 是终态；
 *   4. 没有 --confirm 就绝不写盘；写前快照、回滚前再快照，回滚本身可撤销。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyDreamPlan, planDreamApply, rollbackDreamApply } from '../src/dream/apply.js'
import {
  auditClaims,
  claimId,
  citationOf,
  parseClaims,
  partitionClaims,
  renderClaimSummary,
  verifyCitation,
} from '../src/dream/claims.js'
import { createNoteLifecycle } from '../src/dream/lifecycle.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const DREAM = [
  '---',
  'generated: 2026-12-01',
  '---',
  '# 梦',
  '## 坑',
  '- [假设] 改完先跑 change_guard ^[src/a.js:L10-L12]',
  '- [假设] 这条没有引用，只是感觉',
  '- [假设] 引用已经失效 ^[src/gone.js:L3-L4]',
  '```',
  '这是示例，不是论断 ^[src/a.js:L1-L1]',
  '```',
  '## 结论',
  '- 结论行写在这里 ^[src/a.js:L20]',
].join('\n')

const root = mkdtempSync(join(tmpdir(), 'coderef-dream-claims-'))
mkdirSync(join(root, 'src'), { recursive: true })
writeFileSync(join(root, 'src', 'a.js'), Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n'))

console.log('\n# 解析：引用与断言')

check('citationOf 认 `^[path:Lx-Ly]` 与单行 `^[path:Lx]`', () => {
  assert.deepEqual(
    (() => { const c = citationOf('x ^[src/a.js:L10-L12]'); return [c.file, c.startLine, c.endLine] })(),
    ['src/a.js', 10, 12],
  )
  const single = citationOf('y ^[src/a.js:L7]')
  assert.deepEqual([single.file, single.startLine, single.endLine], ['src/a.js', 7, 7])
  assert.equal(citationOf('没有引用'), null)
})

check('frontmatter / 标题 / 围栏内容不算论断', () => {
  const claims = parseClaims(DREAM)
  const texts = claims.map(claim => claim.text)
  assert.ok(texts.some(text => text.includes('改完先跑')), '列表项是论断')
  assert.ok(texts.some(text => text.includes('结论行')), '普通段落是论断')
  assert.ok(!texts.some(text => text.includes('generated')), 'frontmatter 不是论断')
  assert.ok(!texts.some(text => text.includes('示例，不是论断')), '围栏内容不是论断')
})

check('论断 id 去掉引用后计算：改正文换 id，改引用不换 id', () => {
  const a = claimId('改完先跑 change_guard ^[src/a.js:L10-L12]')
  const b = claimId('改完先跑 change_guard ^[src/a.js:L99-L99]')
  const c = claimId('改完先跑 change_guard 再说')
  assert.equal(a, b, '只改引用不算改了论断')
  assert.notEqual(a, c, '改了正文就是另一条论断')
})

console.log('\n# 确定性核验：只核行区间')

check('文件在、行区间非空 → ok；文件不在 / 行越界 → 各有原因', () => {
  assert.equal(verifyCitation({ file: 'src/a.js', startLine: 1, endLine: 3 }, { projectRoot: root }).ok, true)
  const missing = verifyCitation({ file: 'src/none.js', startLine: 1, endLine: 1 }, { projectRoot: root })
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /文件不存在/)
  const beyond = verifyCitation({ file: 'src/a.js', startLine: 999, endLine: 1000 }, { projectRoot: root })
  assert.equal(beyond.ok, false)
  assert.match(beyond.reason, /行号越界/)
})

check('绝对路径与越界路径被拒（不可移植 / 不安全）', () => {
  assert.match(verifyCitation({ file: '/etc/passwd', startLine: 1, endLine: 1 }, { projectRoot: root }).reason, /相对路径/)
  assert.match(verifyCitation({ file: '../x', startLine: 1, endLine: 1 }, { projectRoot: root }).reason, /越界/)
})

check('整篇审计：可定位 / 未溯源 / 引用失效 三类分开计数', () => {
  const audit = auditClaims(DREAM, { projectRoot: root })
  assert.equal(audit.total, 4)
  assert.equal(audit.cited, 2)
  assert.equal(audit.uncited, 1)
  assert.equal(audit.broken, 1)
  assert.equal(audit.groundedRate, 0.5)
})

check('没有项目根时只解析不核验：不假装核过，也不误记失效', () => {
  const audit = auditClaims(DREAM)
  assert.equal(audit.verified, false)
  assert.equal(audit.broken, 0)
  assert.equal(audit.groundedRate, null)
  const summary = renderClaimSummary(audit)
  assert.match(summary, /未核验定位/)
  assert.doesNotMatch(summary, /可定位率 \d/)
})

check('小结如实说「未溯源只能当假设」', () => {
  const summary = renderClaimSummary(auditClaims(DREAM, { projectRoot: root }))
  assert.match(summary, /未溯源 1/)
  assert.match(summary, /只能当假设/)
})

console.log('\n# 生命周期五态')

const lifecycle = createNoteLifecycle({ file: '' })
const id = claimId('一条将被确认的论断')

check('draft → active 必须人签字', () => {
  lifecycle.register({ id, text: '一条将被确认的论断', state: 'draft' })
  const unsigned = lifecycle.transition({ id, to: 'active', reason: 'AI 自己说可以' })
  assert.equal(unsigned.ok, false)
  assert.match(unsigned.reason, /人签字/)
  const signed = lifecycle.transition({ id, to: 'active', by: 'alice', confirm: true, reason: '人工核过' })
  assert.equal(signed.ok, true)
  assert.equal(lifecycle.stateOf(id), 'active')
})

check('非法迁移被拒（archived 是终态）', () => {
  assert.equal(lifecycle.transition({ id, to: 'draft', by: 'alice', confirm: true, reason: 'x' }).ok, false)
  assert.equal(lifecycle.transition({ id, to: 'archived', by: 'alice', reason: '过期' }).ok, true)
  assert.equal(lifecycle.transition({ id, to: 'active', by: 'alice', confirm: true, reason: '复活' }).ok, false)
})

check('回滚是追加一条 transition，不改历史', () => {
  const before = lifecycle.history(id).length
  const rolled = lifecycle.rollback({ id, by: 'alice', reason: '误归档' })
  assert.equal(rolled.ok, true)
  assert.equal(lifecycle.stateOf(id), 'active')
  assert.equal(lifecycle.history(id).length, before + 1)
})

check('只有 active / stale 进信任范围，其余被压住并计数', () => {
  const claims = [
    { id: claimId('已归档的'), text: '已归档的' },
    { id: claimId('正常的'), text: '正常的' },
  ]
  lifecycle.register({ id: claimId('已归档的'), text: '已归档的' })
  lifecycle.transition({ id: claimId('已归档的'), to: 'archived', reason: '过期' })
  const { kept, withheld } = partitionClaims(claims, lifecycle)
  assert.deepEqual(kept.map(claim => claim.text), ['正常的'])
  assert.deepEqual(withheld.map(item => item.state), ['archived'])
})

console.log('\n# 先 diff 后写、可回滚')

const target = join(root, '.coderef', 'dream', 'DREAM.md')
mkdirSync(join(root, '.coderef', 'dream'), { recursive: true })
writeFileSync(target, '# 梦\n- 旧的一条\n', 'utf8')
const nextText = '# 梦\n- 旧的一条\n- 新的一条 ^[src/a.js:L1-L2]\n'

const plan = planDreamApply({ current: readFileSync(target, 'utf8'), next: nextText, file: target })

check('plan 只出 diff，不碰磁盘', () => {
  assert.equal(readFileSync(target, 'utf8'), '# 梦\n- 旧的一条\n', '规划阶段不得写盘')
  assert.equal(plan.diff.addedCount, 1)
  assert.equal(plan.diff.removedCount, 0)
  assert.match(plan.preview, /\+ - 新的一条/)
})

check('没有 confirm 就绝不写盘（并回显预览）', () => {
  const result = applyDreamPlan({ file: target, plan, next: nextText })
  assert.equal(result.ok, false)
  assert.equal(result.applied, false)
  assert.match(result.reason, /未确认/)
  assert.match(result.preview, /\+ - 新的一条/)
  assert.doesNotMatch(readFileSync(target, 'utf8'), /新的一条/)
})

check('confirm 后写盘，并留下写前快照与审计', () => {
  const snapshotDir = join(root, '.coderef', 'dream', 'snapshots')
  const auditFile = join(root, '.coderef', 'dsh', 'dream-audit.jsonl')
  const result = applyDreamPlan({
    file: target, plan, next: nextText, confirm: true, snapshotDir, auditFile, by: 'alice', reason: '应用草稿',
  })
  assert.equal(result.ok, true)
  assert.equal(result.applied, true)
  assert.ok(existsSync(result.backup), '写前必须留快照')
  assert.match(readFileSync(result.backup, 'utf8'), /旧的一条/)
  assert.match(readFileSync(auditFile, 'utf8'), /dream_apply/)
  assert.match(readFileSync(target, 'utf8'), /新的一条/)
})

check('回滚恢复旧正文，且回滚前的正文也被快照（回滚可撤销）', () => {
  const snapshotDir = join(root, '.coderef', 'dream', 'snapshots')
  const auditFile = join(root, '.coderef', 'dsh', 'dream-audit.jsonl')
  const backup = readdirSync(snapshotDir)
    .filter(name => name.startsWith('pre-apply.'))
    .map(name => join(snapshotDir, name))[0]
  const result = rollbackDreamApply({ file: target, backup, snapshotDir, auditFile, by: 'alice' })
  assert.equal(result.ok, true)
  assert.ok(existsSync(result.undoBackup), '回滚前要再快照当前正文')
  assert.doesNotMatch(readFileSync(target, 'utf8'), /新的一条/)
  assert.match(readFileSync(auditFile, 'utf8'), /dream_rollback/)
})

check('没有差异时不写盘（也不产生空快照）', () => {
  const same = readFileSync(target, 'utf8')
  const noop = planDreamApply({ current: same, next: same, file: target })
  assert.equal(noop.empty, true)
  const result = applyDreamPlan({ file: target, plan: noop, next: same, confirm: true })
  assert.equal(result.ok, true)
  assert.equal(result.applied, false)
  assert.match(result.reason, /没有差异/)
})

console.log('\n# 注入接线：溯源小结 + 不在信任范围的论断')

{
  const { createPreStepHandler } = await import('../src/context/index.js')
  const handler = createPreStepHandler({
    intentSet: () => ({ dir: 'intent', missing: false, records: [], active: [], proposals: 0 }),
    maxBytes: 8000,
    oncePerTurn: false,
    projectRoot: () => root,
    readDream: async () => DREAM,
  })
  const injected = await handler(
    { agent: { session: { id: 'dream-1' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  const text = injected.messages[0].content[0].text

  check('梦的注入段带溯源小结（可定位 / 未溯源 / 失效 分开写）', () => {
    assert.match(text, /\[梦·溯源\] 4 条论断/)
    assert.match(text, /未溯源 1/)
    assert.match(text, /引用失效 1/)
  })

  const archivedText = '[假设] 这条没有引用，只是感觉'
  const archivedId = claimId(archivedText)
  const ledger = join(root, '.coderef', 'dsh', 'dream-lifecycle.jsonl')
  mkdirSync(join(root, '.coderef', 'dsh'), { recursive: true })
  writeFileSync(ledger, `${JSON.stringify({ type: 'register', ts: '2026-12-01T00:00:00.000Z', id: archivedId, text: archivedText, state: 'draft' })}\n`)

  const handler2 = createPreStepHandler({
    intentSet: () => ({ dir: 'intent', missing: false, records: [], active: [], proposals: 0 }),
    maxBytes: 8000,
    oncePerTurn: false,
    projectRoot: () => root,
    readDream: async () => DREAM,
  })
  const second = await handler2(
    { agent: { session: { id: 'dream-2' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  const body = second.messages[0].content[0].text

  check('被压住的论断只在生命周期提示里计数，正文仍是原样引用', () => {
    assert.match(body, /\[梦·生命周期\] 1 条论断不在信任范围（draft 1）/)
    assert.ok(body.includes('这条没有引用，只是感觉'), '正文照旧引用，不删行')
  })
}

console.log(`\n${passed} checks passed`)
