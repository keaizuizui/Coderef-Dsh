/**
 * fail-open 行为测试：五道路径 guard 共用 src/index.js 的 guarded() 包装器。
 *
 * 现状：guarded() 的注释声明「guard 抛错时 fail open，loudly」，但仓库里之前
 * 没有任何测试真正触发过这条 catch 分支。这里用畸形配置让 guard 内部抛错，
 * 验证两件事：
 *   1) 调用不被阻断（guard 返回 undefined，而不是把异常抛给工具调用）；
 *   2) 异常被持久化成 .coderef/audit_log/dsh-guard.jsonl 里的 guard_error 记录。
 *
 * 抛错构造：protectedPatterns 传 [123]（非字符串 glob）。intent-asset guard
 * 把它交给 firstMatch -> globToRegExp，后者在 pattern.replace 处抛 TypeError。
 * guarded() 捕获、记 guard_error、然后返回 undefined。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const root = mkdtempSync(join(tmpdir(), 'coderef-guard-behavior-'))
const guardLog = join(root, '.coderef', 'audit_log', 'dsh-guard.jsonl')

/** Minimal Cordis stand-in, same shape as test/integration.mjs. */
function fakeContext() {
  const guards = []
  const logs = []
  return {
    tools: {
      guard: fn => { guards.push(fn) },
      register: () => {},
    },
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

let passed = 0
const check = (label, fn) => { fn(); passed += 1; console.log(`  ok  ${label}`) }

const ctx = fakeContext()
// kernel:false keeps the test offline; the malformed protectedPatterns is the point.
await apply(ctx, {
  projectRoot: root,
  intentDir: join(repoRoot, 'intent'),
  protectedPatterns: [123], // deliberately invalid: globToRegExp will throw
  kernel: false,
  dream: false,
})

const records = () => readFileSync(guardLog, 'utf8')
  .split('\n')
  .filter(line => line.trim().length > 0)
  .map(line => JSON.parse(line))

console.log('\n# all five guards share the fail-open wrapper')
check('apply registers five guards', () => {
  // +1：链尾多了一道治理确认人闸
  // confirm=auto（默认）不挂治理人闸：五道路径/业务 guard。
  assert.equal(ctx.guards.length, 5)
})
check('all five guards are the same guarded() wrapper (fail-open is structural)', () => {
  for (const [index, guard] of ctx.guards.entries()) {
    assert.match(guard.toString(), /guard threw, call allowed/, `guard[${index}] 未经过 fail-open 包装器`)
  }
})

console.log('\n# guard throws → fail-open, not a crash')
const exec = {
  name: 'write',
  arguments: { file_path: join(root, 'src', 'x.js'), content: 'export const a = 1\n' },
  agent: { session: { id: 'guard-error-session' }, turn: 7 },
}
check('a throwing guard lets the call through (returns undefined)', () => {
  const result = ctx.guards[0](exec)
  assert.equal(result, undefined, 'fail-open: guard 抛错时不得阻断调用')
})
check('the exception is persisted as kind:guard_error with its reason', () => {
  const errors = records().filter(r => r.kind === 'guard_error')
  assert.ok(errors.length > 0, 'dsh-guard.jsonl 必须出现 kind:guard_error')
  assert.match(errors[0].reason, /replace|pattern/, 'guard_error 必须带上抛错原因')
  assert.equal(errors[0].session, 'guard-error-session')
  assert.equal(errors[0].tool, 'write')
})
check('the wrapper warns loudly instead of silently swallowing the throw', () => {
  assert.ok(ctx.logs.some(l => l.includes('guard threw, call allowed')), ctx.logs.join('\n'))
})

console.log('\n# a normal refusal stays a guard_denial, not a guard_error')
check('an ordinary denial records guard_denial only', () => {
  const before = records().length
  const denial = ctx.guards[1]({
    name: 'write',
    arguments: { file_path: join(repoRoot, 'mcp', 'server.js') },
    agent: { session: { id: 'denial-session' } },
  })
  assert.equal(typeof denial, 'string')
  const after = records()
  assert.equal(after.length, before + 1)
  assert.equal(after[after.length - 1].kind, 'guard_denial')
})

console.log(`\n${passed} checks passed\n`)
