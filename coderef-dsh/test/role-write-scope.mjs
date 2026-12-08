/**
 * 写权默认只读 + 草案通道（F §5 ⑥）——4 条真断言。
 *
 * 不测"看起来配了什么"，只测判定：同一路径在没授予 / 授予两种 scope 下的
 * 放行差异，草案通道对所有角色开放，未映射会话按只读处理。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWriteScopeGuard, EMPTY_SCOPE } from '../src/roles/index.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-write-scope-'))
mkdirSync(join(root, 'src'), { recursive: true })
mkdirSync(join(root, 'intent', '.proposals'), { recursive: true })
mkdirSync(join(root, '.coderef'), { recursive: true })
const srcFile = join(root, 'src', 'x.js')
const proposalFile = join(root, 'intent', '.proposals', 'L9-0001.json')
writeFileSync(srcFile, 'export const x = 1\n', 'utf8')
writeFileSync(join(root, '.coderef', 'scope.json'), '{}', 'utf8')

const roles = { 's-1': 'auditor' }
const exec = (filePath, sessionId = 's-1') => ({
  agent: { session: { id: sessionId } },
  name: 'write',
  arguments: { file_path: filePath },
})

/** 没授予任何写权：默认只读。 */
const readOnly = createWriteScopeGuard({ projectRoot: root, roles, scopes: EMPTY_SCOPE })
/** 只授予 src/** 一项：其余路径仍只读。 */
const withGrant = createWriteScopeGuard({ projectRoot: root, roles, scopes: { auditor: ['src/**'] } })

console.log('\n# 写权 scope：默认只读 + 逐项授予')

check('1. 未授予写权的路径 → 拒绝', () => {
  const reason = readOnly(exec(srcFile))
  assert.equal(typeof reason, 'string', '默认只读必须返回拒绝理由')
  assert.match(reason, /写权拒绝/)
  assert.match(reason, /src\/x\.js/)
  // 授予了 auditor 的 src/**，但没授予 .coderef/**，同一 guard 仍须拒绝配置写入。
  assert.match(withGrant(exec(join(root, '.coderef', 'scope.json'))), /写权拒绝/)
})

check('2. 授予后同一路径 → 放行', () => {
  const before = readOnly(exec(srcFile))
  const after = withGrant(exec(srcFile))
  assert.equal(typeof before, 'string', '授予前必须拒绝')
  assert.equal(after, undefined, '授予同一路径后必须放行')
})

check('3. 草案通道不受写权限制', () => {
  // 连角色都没映射的会话也能提草案：这是"提修订"而非"改现状"。
  assert.equal(readOnly(exec(proposalFile, 's-unmapped')), undefined)
  assert.equal(withGrant(exec(proposalFile, 's-1')), undefined)
  // 草案通道不是绕过口：同目录下的 intent 资产仍只读。
  assert.match(readOnly(exec(join(root, 'intent', 'L0-0001.json'))), /写权拒绝/)
})

check('4. 未映射 session → 默认只读', () => {
  const reason = withGrant(exec(srcFile, 's-unknown'))
  assert.equal(typeof reason, 'string', '未映射会话不能因为没配置而放开')
  assert.match(reason, /unmapped/)
  // 完全没配置 roles 映射时，任何会话都按未映射处理。
  const noMap = createWriteScopeGuard({ projectRoot: root, roles: null, scopes: { auditor: ['src/**'] } })
  assert.match(noMap(exec(srcFile)), /unmapped/)
})

// The module must be registered by apply(), not merely importable: otherwise
// the tests pass while production keeps every role read-only-by-omission.
{
  const { apply } = await import('../src/index.js')
  const registered = []
  const disposers = []
  const mkCtx = () => ({
    // Capture the disposer so the watcher apply() mounts is unloaded with the test.
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    tools: { guard: fn => registered.push(fn), register: () => {} },
    on: () => {},
  })
  try {
  await apply(mkCtx(), {
    projectRoot: root,
    intentDir: join(root, 'intent'),
    auditTool: false,
    dreamAutoRun: false,
    roleGuards: true,
    kernel: false,
    roles: { 's-1': 'auditor' },
  })
  check('5. 默认（无 writeScopes）不注册写权 guard：日常写不被冻结', () => {
    const verdicts = registered.map(g => g(exec(srcFile))).filter(v => typeof v === 'string')
    assert.ok(!verdicts.some(v => /写权拒绝/.test(v)))
  })

  registered.length = 0
  await apply(mkCtx(), {
    projectRoot: root,
    intentDir: join(root, 'intent'),
    auditTool: false,
    dreamAutoRun: false,
    roleGuards: true,
    kernel: false,
    roles: { 's-1': 'auditor' },
    writeScopes: { auditor: ['src/**'] },
  })
  check('6. 显式 writeScopes 后生产路径注册写权 guard 并生效', () => {
    // src/** is granted, so use a path outside every grant to prove registration.
    const denied = registered.map(g => g(exec(join(root, 'gov', 'state.json')))).filter(v => typeof v === 'string')
    assert.ok(denied.some(v => /写权拒绝/.test(v)), '生产路径未注册写权 guard')
    const granted = registered.map(g => g(exec(srcFile))).filter(v => typeof v === 'string')
    assert.ok(!granted.some(v => /写权拒绝/.test(v)), '授予范围内不应被拒')
  })
  } finally {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* keep unwinding */ }
    }
  }
}


console.log(`\n${passed} passed\n`)
