/**
 * 拒绝日志的 role 字段：四条行为断言。
 *
 * role 只能来自 index.js 的 roles 配置映射，不能来自工具参数或 agent 自述。
 * 这里不检查注释、不打印结论：每条都触发一次真实 guard 调用，再读回
 * .coderef/audit_log/dsh-guard.jsonl 里刚落盘的那条记录做 assert。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const root = mkdtempSync(join(tmpdir(), 'coderef-denial-role-'))
const guardLog = join(root, '.coderef', 'audit_log', 'dsh-guard.jsonl')

function fakeContext() {
  const guards = []
  const logs = []
  return {
    tools: { guard: fn => { guards.push(fn) }, register: () => {} },
    on: () => {},
    effect: () => {},
    logger: {
      info: () => {},
      warn: m => logs.push(`warn ${m}`),
      debug: () => {},
      error: m => logs.push(`error ${m}`),
    },
    guards,
    logs,
  }
}

const ctx = fakeContext()
await apply(ctx, {
  projectRoot: root,
  intentDir: join(repoRoot, 'intent'),
  kernel: false,
  dream: false,
  roles: { 's-main': 'main_ai', 's-auditor': 'auditor' },
  roleGuards: true,
})

// guard 注册顺序：0 intent-asset / 1 intent / 2 import / 3 change / 4 shell
//                5 auditor（roleGuarded）/ 6 subagent 前置（roleGuarded）
const intentGuard = ctx.guards[1]
const auditorGuard = ctx.guards[5]

const records = () => readFileSync(guardLog, 'utf8')
  .split('\n')
  .filter(line => line.trim().length > 0)
  .map(line => JSON.parse(line))
const last = () => records().at(-1)

const sourceExec = (sessionId, extra = {}) => ({
  name: 'write',
  arguments: { file_path: join(root, 'src', 'mcp_server.js'), content: 'export const x = 1\n', ...extra },
  agent: { session: { id: sessionId }, turn: 1 },
})

let passed = 0
const check = (label, fn) => { fn(); passed += 1; console.log(`  ok  ${label}`) }

console.log('\n# 映射角色写进拒绝日志')

check('main_ai 会话写源码 → 落盘 role=main_ai', () => {
  assert.equal(typeof intentGuard(sourceExec('s-main')), 'string', '应当被意图守卫拒绝')
  const entry = last()
  assert.equal(entry.kind, 'guard_denial')
  assert.equal(entry.role, 'main_ai')
  assert.equal(entry.session, 's-main')
})

check('auditor 会话写源码 → role=auditor 且理由点名源码', () => {
  const exec = sourceExec('s-auditor')
  exec.arguments.file_path = join(root, 'src', 'x.js')
  const reason = auditorGuard(exec)
  assert.equal(typeof reason, 'string', '审计者写源码应当被拒')
  assert.match(reason, /源码/, '拒绝理由必须点名被写的资源类别')
  const entry = last()
  assert.equal(entry.role, 'auditor')
  assert.match(entry.reason, /源码/)
})

console.log('\n# 未映射与伪造都不能变成角色')

check('未映射会话 → role=unmapped，并 warn 出 session id', () => {
  const sid = 's-unmapped'
  const before = ctx.logs.length
  assert.equal(typeof intentGuard(sourceExec(sid)), 'string')
  assert.equal(last().role, 'unmapped')
  assert.ok(
    ctx.logs.slice(before).some(line => line.includes(sid)),
    `未映射警告必须带 session id ${sid}；实际 ${ctx.logs.slice(before).join(' | ')}`,
  )
})

check('工具参数/agent 伪造 role → 日志仍是映射角色，不是伪造值', () => {
  const exec = sourceExec('s-main', { role: 'auditor' })
  exec.agent.role = 'auditor'
  assert.equal(typeof intentGuard(exec), 'string')
  const entry = last()
  assert.equal(entry.role, 'main_ai', '伪造的 auditor 不得进入日志')
  assert.notEqual(entry.role, 'auditor')
})

console.log(`\n${passed} checks passed\n`)
