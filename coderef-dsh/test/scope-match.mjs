/**
 * 适用范围匹配（P1，吸收 ClearAI 的 scope 四态思路）。
 *
 * 一条登记/结论只在某个范围内成立。没有「适用边界」的登记拿去判新范围，
 * 要么把旧范围的豁免套到新范围头上（漏报真问题），要么拿旧范围结论误杀新
 * 情况。scope-match 用五态说清楚「管不管当前对象」，且「不知道」不等于「适用」：
 *
 *   applies / out_of_scope / out_of_range / undeclared / unscoped
 *
 * 同时验证 fp-store 把带 scope 的登记限定在适用范围内（范围外不命中）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SCOPE_STATES, compareScope, normalizePatternPath, pathMatches, scopeApplies } from '../src/report/scope-match.js'
import { createFpMatcher } from '../src/report/fp-store.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# pathMatches：路径段边界，不误命中前缀')

check('src/foo 命中 src/foo 与 src/foo/x.js，不命中 src/foobar', () => {
  assert.equal(pathMatches('src/foo', 'src/foo'), true)
  assert.equal(pathMatches('src/foo/x.js', 'src/foo'), true)
  assert.equal(pathMatches('src/foobar', 'src/foo'), false)
})

check('通配 ** 命中整棵子树，* 只配单段', () => {
  assert.equal(pathMatches('src/a/b.js', 'src/**'), true)
  assert.equal(pathMatches('src/a/b.js', 'src/*'), false)
  assert.equal(pathMatches('src/a.js', 'src/*'), true)
})

check('反斜杠与大小写统一（Windows 路径也能比）', () => {
  assert.equal(normalizePatternPath('SRC\\App\\Index.js'), 'SRC/App/Index.js')
  assert.equal(pathMatches('SRC\\App\\Index.js', 'src/app'), true)
})

console.log('\n# compareScope：五态')

check('scope 是字符串 → 等价 paths=[scope]，路径命中 applies', () => {
  const v = compareScope('src/core/**', { path: 'src/core/a.js' })
  assert.equal(v.state, 'applies')
})

check('对象：paths 命中 → applies', () => {
  const v = compareScope({ paths: ['src/core/**'] }, { path: 'src/core/a.js' })
  assert.equal(v.state, 'applies')
  assert.equal(scopeApplies(v), true)
})

check('对象：modules 命中 → applies', () => {
  assert.equal(compareScope({ modules: ['arch'] }, { module: 'arch' }).state, 'applies')
})

check('对象：versions 命中 → applies', () => {
  assert.equal(compareScope({ versions: ['6.6.7'] }, { version: '6.6.7' }).state, 'applies')
})

check('有范围但路径不在其中 → out_of_scope（不能拿它去过滤）', () => {
  const v = compareScope({ paths: ['src/core/**'] }, { path: 'src/web/a.js' })
  assert.equal(v.state, 'out_of_scope')
  assert.equal(scopeApplies(v), false)
  assert.match(v.reason, /不在其中/)
})

check('对象声明自己所属模块与登记不同 → undeclared', () => {
  const v = compareScope({ modules: ['arch'] }, { module: 'web' })
  assert.equal(v.state, 'undeclared')
  assert.equal(scopeApplies(v), false)
})

check('版本对不上 → undeclared', () => {
  assert.equal(compareScope({ versions: ['6.6.7'] }, { version: '6.7.0' }).state, 'undeclared')
})

check('project 对不上 → out_of_range', () => {
  assert.equal(compareScope({ project: 'proj-a', paths: ['src/**'] }, { project: 'proj-b', path: 'src/a.js' }).state, 'out_of_range')
})

check('没写 scope（旧条目）→ unscoped，不当作「适用」', () => {
  const v = compareScope(undefined, { path: 'src/a.js' })
  assert.equal(v.state, 'unscoped')
  assert.equal(scopeApplies(v), false)
  assert.match(v.reason, /没有声明适用范围/)
})

check('scope 对象里没有任何约束键 → unscoped', () => {
  assert.equal(compareScope({}, { path: 'src/a.js' }).state, 'unscoped')
})

check('目标没有任何位置/模块/版本信息 → out_of_range（判不出来不说适用）', () => {
  const v = compareScope({ paths: ['src/**'] }, {})
  assert.equal(v.state, 'out_of_range')
  assert.equal(scopeApplies(v), false)
})

check('五个状态都在 SCOPE_STATES 里', () => {
  for (const s of ['applies', 'out_of_scope', 'out_of_range', 'undeclared', 'unscoped']) {
    assert.ok(SCOPE_STATES.includes(s), `缺少状态 ${s}`)
  }
})

console.log('\n# fp-store：带 scope 的登记只在适用范围内生效')

const root = mkdtempSync(join(tmpdir(), 'coderef-scope-fp-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
mkdirSync(join(root, '.coderef', 'dsh'), { recursive: true })

const entry = {
  id: 'fp-scope-1',
  kind: 'rule',
  rule_id: 'SEC-001',
  reason: '核心目录里这条规则是设计允许的写法（已有评审记录）',
  status: 'active',
  scope: { paths: ['src/core/**'] },
  expires_at: '2099-01-01T00:00:00.000Z',
}
writeFileSync(join(root, '.coderef', 'dsh', 'false-positives.json'),
  JSON.stringify({ version: 1, entries: [entry] }, null, 2))

const matcher = createFpMatcher({ root })

check('finding 在适用路径内 → 命中（被登记豁免）', () => {
  assert.ok(matcher.match({ rule: 'SEC-001', title: 't', file: 'src/core/a.js' }))
})

check('finding 在适用路径外 → 不命中（不把旧范围的豁免套到新范围）', () => {
  assert.equal(matcher.match({ rule: 'SEC-001', title: 't', file: 'src/web/a.js' }), null)
})

console.log(`\n${passed} checks passed`)
