/**
 * 阶段十一 AF：写权逐角色差异验证——4 条真断言。
 *
 * 只验证判定，不验证"看起来配了什么"。scopes = { primary: ['src/**'], auditor: [] }：
 * 同一个 src/x.js 在 primary 下放行、在 auditor 下拒绝，这才叫差异化授权；
 * 两个角色都拦或都放都不算。
 *
 * 关于"草案/报告通道对所有角色开放"：createWriteScopeGuard 里真正对所有
 * 角色（含未映射会话）开放的是 DRAFT_CHANNEL = intent/.proposals/**。
 * .coderef/audit-reports/** 是 createAuditorGuard 给 auditor 的报告口，
 * 不在 write-scope 的全角色通道里；在 { auditor: [] } 下它同样按只读拒绝。
 * 本文件如实记录这一边界，不把"报告通道放行"写成假断言。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWriteScopeGuard } from '../src/roles/index.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-write-scope-roles-'))
for (const dir of ['src', 'intent/.proposals', '.coderef/audit-reports']) {
  mkdirSync(join(root, dir), { recursive: true })
}
const srcFile = join(root, 'src', 'x.js')
const proposalFile = join(root, 'intent', '.proposals', 'x.md')
const reportFile = join(root, '.coderef', 'audit-reports', 'x.md')
writeFileSync(srcFile, 'export const x = 1\n', 'utf8')
writeFileSync(proposalFile, '# proposal\n', 'utf8')
writeFileSync(reportFile, '# audit report\n', 'utf8')

// 角色唯一来源是 roles 映射：自述 agent.role 不参与判定。
const roles = { 's-primary': 'primary', 's-auditor': 'auditor' }
const guard = createWriteScopeGuard({
  projectRoot: root,
  roles,
  scopes: { primary: ['src/**'], auditor: [] },
})

const write = (filePath, sessionId) => ({
  agent: { session: { id: sessionId } },
  name: 'write',
  arguments: { file_path: filePath },
})

console.log('\n# 写权逐角色差异：scopes = { primary: ["src/**"], auditor: [] }')

check('1. primary 写 src/x.js → 放行（返回 undefined）', () => {
  assert.equal(
    guard(write(srcFile, 's-primary')),
    undefined,
    'primary 命中 src/**，必须放行',
  )
})

check('2. auditor 写 src/x.js → 拒绝，理由点名角色与"默认只读/未授予"', () => {
  const reason = guard(write(srcFile, 's-auditor'))
  assert.equal(typeof reason, 'string', 'auditor 未命中任何模式，必须返回拒绝理由')
  assert.match(reason, /auditor/, '理由必须点名角色')
  assert.match(reason, /未被授予|默认只读/, '理由必须说明默认只读/未授予')
})

check('3. 草案通道对所有角色开放；报告通道不在此列', () => {
  // write-scope 的全角色例外是 intent/.proposals/**。
  assert.equal(
    guard(write(proposalFile, 's-auditor')),
    undefined,
    'auditor 写草案通道必须放行',
  )
  assert.equal(
    guard(write(proposalFile, 's-unmapped')),
    undefined,
    '未映射会话也走草案通道，证明"对所有角色开放"',
  )
  // 任务原文点名的报告路径在 write-scope 下并不开放：它归 createAuditorGuard 管。
  assert.match(
    guard(write(reportFile, 's-auditor')),
    /写权拒绝/,
    'auditor: [] 下 .coderef/audit-reports/** 仍按只读拒绝',
  )
})

check('4. auditor 显式授予报告目录后放行（AG 的正确 scopes 配置）', () => {
  // The report口 belongs to createAuditorGuard, NOT to write-scope's
  // all-role draft channel. When writeScopes is registered, auditor must be
  // granted that path explicitly or the two guards (AND) would refuse it.
  const scoped = createWriteScopeGuard({
    projectRoot: root,
    roles: { 's-a': 'auditor' },
    scopes: { auditor: ['.coderef/audit-reports/**'] },
  })
  const report = join(root, '.coderef', 'audit-reports', 'r.md')
  const verdict = scoped({
    name: 'write',
    arguments: { file_path: report, content: 'x' },
    agent: { session: { id: 's-a' } },
  })
  assert.equal(verdict, undefined, '显式授予后 auditor 应能写报告目录')
  const srcVerdict = scoped({
    name: 'write',
    arguments: { file_path: join(root, 'src', 'x.js'), content: 'x' },
    agent: { session: { id: 's-a' } },
  })
  assert.equal(typeof srcVerdict, 'string', '同一配置下源码仍只读')
})

check('5. 同一路径 src/x.js，两个角色结果不同', () => {
  const primary = guard(write(srcFile, 's-primary'))
  const auditor = guard(write(srcFile, 's-auditor'))
  assert.equal(primary, undefined, 'primary 放行')
  assert.equal(typeof auditor, 'string', 'auditor 拒绝')
  assert.notEqual(primary, auditor, '同一路径两角色必须得到不同判定')
})

console.log(`\n${passed} passed\n`)
