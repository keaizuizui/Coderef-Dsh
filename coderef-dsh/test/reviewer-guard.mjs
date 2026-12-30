/**
 * 评审角色工具面隔离（P1）：让「做的人不判自己」落成机制。
 *
 * 评审角色只读 + 只能写自己的评审报告目录；写/改类工具直接拒；未知工具默认拒。
 * 非评审角色的会话不被本守卫命中（日常调用不被冻结）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createReviewerGuard, REVIEWER_ROLE, REVIEW_ALLOWED, REVIEW_DENIED } from '../src/roles/reviewer-guard.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-reviewer-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, 'src'), { recursive: true })
mkdirSync(join(root, '.coderef', 'review-reports'), { recursive: true })
writeFileSync(join(root, 'src', 'a.js'), 'export const x = 1\n')

const guard = createReviewerGuard({ projectRoot: () => root, log: { warn() {} } })

/** 构造一次评审角色发起的工具调用。 */
const asReviewer = (name, args = {}) => ({ name, arguments: args, agent: { role: REVIEWER_ROLE } })
/** 普通（非评审）角色的调用。 */
const asOther = (name, args = {}) => ({ name, arguments: args, agent: { role: 'main_ai' } })

console.log('\n# 评审角色：只读工具放行')

check('允许清单里的只读工具 → 放行', () => {
  for (const name of ['coderef_scope', 'coderef_report', 'coderef_verify_findings', 'coderef_arch_audit']) {
    assert.equal(guard(asReviewer(name)), undefined, `${name} 应该放行`)
  }
})

console.log('\n# 评审角色：写/改类工具直接拒')

check('写/改类工具 → 拒绝，并说明「不归评审做」', () => {
  for (const name of ['coderef_execute', 'coderef_change_guard', 'coderef_gov_transition']) {
    const out = guard(asReviewer(name))
    assert.ok(typeof out === 'string' && out.length > 0, `${name} 应被拒`)
    assert.match(out, /评审/)
  }
})

console.log('\n# 评审角色：兜底——只能写自己的评审报告目录')

check('写报告目录内的文件 → 放行', () => {
  const out = guard(asReviewer('write', { file_path: '.coderef/review-reports/r1.md', content: 'ok' }))
  assert.equal(out, undefined, out ?? '')
})

check('写源码 → 拒绝，并说清「报告目录之外」', () => {
  const out = guard(asReviewer('write', { file_path: 'src/a.js', content: 'hacked' }))
  assert.ok(typeof out === 'string')
  assert.match(out, /报告目录之外/)
})

check('写配置/意图 → 拒绝', () => {
  assert.ok(typeof guard(asReviewer('write', { file_path: '.coderef/scope.json', content: '{}' })) === 'string')
  assert.ok(typeof guard(asReviewer('edit', { file_path: 'intent/L0-0001.json', old_string: 'a', new_string: 'b' })) === 'string')
})

check('路径用 .. 逃出报告目录 → 拒绝（按规范化后的真实路径判）', () => {
  const out = guard(asReviewer('write', { file_path: '.coderef/review-reports/../../src/a.js', content: 'x' }))
  assert.ok(typeof out === 'string')
  assert.match(out, /报告目录之外/)
})

check('未知工具（不在允许清单、也没有可判定写目标）→ 默认拒', () => {
  const out = guard(asReviewer('some_unknown_tool', { whatever: 1 }))
  assert.ok(typeof out === 'string')
  assert.match(out, /不在评审角色的只读清单里/)
})

check('shell 里的写操作（重定向到源码）→ 拒绝', () => {
  const out = guard(asReviewer('bash', { command: 'echo x > src/a.js' }))
  assert.ok(typeof out === 'string')
})

check('shell 的写全部落在报告目录内 → 放行', () => {
  const out = guard(asReviewer('bash', { command: 'echo x > .coderef/review-reports/r2.md' }))
  assert.equal(out, undefined, out ?? '')
})

check('coderef_whitelist 只读动作放行，但 action=add 写入被拒绝（评审只判、不改标尺）', () => {
  assert.equal(guard(asReviewer('coderef_whitelist', { action: 'list' })), undefined)
  assert.equal(guard(asReviewer('coderef_whitelist', { action: 'core_rules_get' })), undefined)
  const out = guard(asReviewer('coderef_whitelist', { action: 'add', rule_id: 'MAT-DOC-01', file: 'src/a.js', line: 1, reason: '用户确认误报，测试用', user_authorization: '用户说登记这条误报' }))
  assert.ok(typeof out === 'string', '评审角色不得调用白名单登记')
  assert.match(out, /评审角色只读/)
})

check('coderef_whitelist 的 arguments 是 JSON 字符串时，仍识别 action=add 并拒绝；坏 JSON 按 fail-closed 拒绝', () => {
  const addJson = JSON.stringify({
    action: 'add', rule_id: 'MAT-DOC-01', file: 'src/a.js', line: 1,
    reason: '用户确认误报，测试用', user_authorization: '用户说登记这条误报',
  })
  const addOut = guard({ name: 'coderef_whitelist', arguments: addJson, agent: { role: REVIEWER_ROLE } })
  assert.ok(typeof addOut === 'string', '字符串 JSON 的 action=add 也必须被拒')
  assert.match(addOut, /评审角色只读/)
  assert.equal(
    guard({ name: 'coderef_whitelist', arguments: JSON.stringify({ action: 'list' }), agent: { role: REVIEWER_ROLE } }),
    undefined,
    '字符串 JSON 的只读动作仍应放行',
  )
  const badOut = guard({ name: 'coderef_whitelist', arguments: '{"action":"add"', agent: { role: REVIEWER_ROLE } })
  assert.ok(typeof badOut === 'string', '坏 JSON 参数不能当成只读放行')
  assert.match(badOut, /无法解析/)
})

console.log('\n# 非评审角色：不被命中（不冻死日常调用）')

check('非评审角色工具 → 放行（包括写源码、execute 等）', () => {
  assert.equal(guard(asOther('coderef_execute')), undefined)
  assert.equal(guard(asOther('write', { file_path: 'src/a.js', content: 'x' })), undefined)
})

console.log('\n# 清单形态：允许/拒绝清单不重叠且非空')

check('REVIEW_ALLOWED 非空、REVIEW_DENIED 非空，且两者无交集', () => {
  assert.ok(REVIEW_ALLOWED.length > 0)
  assert.ok(REVIEW_DENIED.length > 0)
  const overlap = REVIEW_ALLOWED.filter(n => REVIEW_DENIED.includes(n))
  assert.deepEqual(overlap, [])
})

console.log(`\n${passed} checks passed`)
