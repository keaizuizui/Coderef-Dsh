/**
 * 角色 trace 断言：role 只能来自 createTrace({ roles }) 的 session→角色映射。
 *
 * 工具参数、exec.agent.role 自述都不是角色来源；映射未覆盖的 session 写
 * unmapped，绝不编造 auditor/main_ai。这里不读注释、不打印结论，直接调
 * trace 的真实 API 再读回输出做 assert。
 */
import assert from 'node:assert/strict'

import { createTrace, renderTurnChanges } from '../src/observation/trace.js'

let passed = 0
/** @param {string} label @param {() => any} fn */
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# 映射角色进入 trace')

check('s1 映射 auditor → denialEntries 带 role=auditor', () => {
  const trace = createTrace({ roles: { s1: 'auditor' } })
  trace.recordDenial('s1', 'RULE-X')
  const [entry] = trace.denialEntries('s1')
  assert.equal(entry.role, 'auditor')
  assert.equal(entry.ruleId, 'RULE-X')
  assert.equal(entry.count, 1)
})

console.log('\n# 伪造角色无效')

check('工具参数/exec/字符串自述 role=main_ai → trace 里仍是 auditor', () => {
  const trace = createTrace({ roles: { s1: 'auditor' } })
  // 工具参数 + agent 自述一起伪造
  trace.recordDenial('s1', 'RULE-X', {
    arguments: { role: 'main_ai' },
    agent: { role: 'main_ai' },
  })
  // 直接塞字符串候选角色也不采信
  trace.recordDenial('s1', 'RULE-Y', 'main_ai')
  assert.deepEqual(
    trace.denialEntries('s1').map(entry => entry.role),
    ['auditor', 'auditor'],
    '伪造值不得进入 trace',
  )
})

console.log('\n# 未映射写 unmapped')

check('recordWrite 未映射 s2 → takeTurnChanges 带 role=unmapped', () => {
  const trace = createTrace({ roles: { s1: 'auditor' } })
  // 自述 auditor 也无法把一个未映射 session 抬成 auditor
  trace.recordWrite('s2', 'src/a.js', { agent: { role: 'auditor' }, arguments: { role: 'auditor' } })
  const changes = trace.takeTurnChanges('s2')
  assert.equal(changes.role, 'unmapped')
  assert.notEqual(changes.role, 'auditor')
  assert.deepEqual(changes.files, [{ path: 'src/a.js', count: 1 }])
  assert.equal(changes.total, 1)
})

console.log('\n# 惰性 roles getter（human 派生与守卫同源）')

check('getter 返回 human 有效映射 → trace 记 human，不退回 unmapped', () => {
  // index.js passes () => effectiveRoles(); human comes from answeredBy,
  // never from the raw roles config. Trace must see the same effective map.
  const trace = createTrace({ roles: () => ({ s1: 'auditor', s2: 'human' }) })
  trace.recordWrite('s2', 'src/intent.md')
  trace.recordDenial('s2', 'RULE-H')
  assert.equal(trace.takeTurnChanges('s2').role, 'human')
  assert.equal(trace.denialEntries('s2')[0].role, 'human')
  // self-claimed role still cannot override
  trace.recordWrite('s3', 'src/x.js', { agent: { role: 'human' } })
  assert.equal(trace.takeTurnChanges('s3').role, 'unmapped')
})

console.log('\n# 角色中途变化：记录保留创建时的角色')

check('先 sub 写、后变 human 拒绝：takeTurnChanges 仍报 sub，拒绝记 human', () => {
  // 合成输入（非内核返回）：惰性 getter 模拟 answeredBy 在会话中途派生出 human。
  let current = { s1: 'sub' }
  const trace = createTrace({ roles: () => current })
  trace.recordWrite('s1', 'src/early.js') // 当时是 sub
  current = { s1: 'human' }
  trace.recordDenial('s1', 'RULE-H') // 后来变 human，不能倒灌到早先那次写
  const changes = trace.takeTurnChanges('s1')
  assert.equal(changes.role, 'sub', '早先的写不能被后来的拒绝覆盖成 human')
  assert.deepEqual(changes.files, [{ path: 'src/early.js', count: 1 }])
  assert.equal(changes.total, 1)
  assert.equal(trace.denialEntries('s1')[0].role, 'human', '拒绝仍按发生时的角色记')
})

check('反向：先 sub 拒绝、后变 human 写：拒绝记 sub，takeTurnChanges 报 human', () => {
  // 合成输入（非内核返回）：同一个 getter 在中途改了派生结果。
  let current = { s1: 'sub' }
  const trace = createTrace({ roles: () => current })
  trace.recordDenial('s1', 'RULE-EARLY')
  current = { s1: 'human' }
  trace.recordWrite('s1', 'src/late.js')
  assert.equal(trace.denialEntries('s1')[0].role, 'sub', '早先的拒绝不能被后来的写覆盖')
  assert.equal(trace.takeTurnChanges('s1').role, 'human')
})

console.log('\n# 旧 API 形态不回归')

check('无 roles 配置 → 全部 unmapped，不编造角色', () => {
  const trace = createTrace()
  trace.recordWrite('s3', 'src/c.js')
  trace.recordDenial('s3', 'RULE-Z')
  assert.equal(trace.takeTurnChanges('s3').role, 'unmapped')
  assert.equal(trace.denialEntries('s3')[0].role, 'unmapped')
})

check('denialCount/writeCount 仍返回数字，renderTurnChanges 照常工作', () => {
  const trace = createTrace({ roles: { s1: 'main_ai' } })
  trace.recordDenial('s1', 'RULE-X')
  trace.recordWrite('s1', 'src/d.js')
  assert.equal(trace.denialCount('s1', 'RULE-X'), 1)
  assert.equal(trace.writeCount('s1', 'src/d.js'), 1)
  const changes = trace.takeTurnChanges('s1')
  assert.equal(changes.role, 'main_ai')
  assert.match(renderTurnChanges(changes), /src\/d\.js/)
})

console.log('\n# apply() 生产路径也拿到了 roles 映射')
{
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { apply } = await import('../src/index.js')
  const root = mkdtempSync(join(tmpdir(), 'coderef-trace-apply-'))
  const guards = []
  const ctx = {
    effect: () => {},
    logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    tools: { guard: fn => guards.push(fn), register: () => {} },
    on: () => {},
  }
  await apply(ctx, {
    projectRoot: root,
    intentDir: join(root, 'intent'),
    auditTool: false,
    dreamAutoRun: false,
    kernel: false,
    // 假 ctx 的 effect() 是空实现，resident 的定时器不会被 close()；
    // 本用例只验证 guard 链与 trace 共用 roles 映射，不需要常驻线。
    resident: false,
    roles: { 'audit-session': 'auditor' },
  })
  // Drive a real guard refusal through the registered guard chain so the
  // shared trace instance records a denial with the mapped role.
  const verdict = guards[0]({
    name: 'write',
    arguments: { file_path: join(root, 'intent', 'L0-0001.json'), content: 'tamper' },
    agent: { session: { id: 'audit-session' } },
  })
  const { readFileSync } = await import('node:fs')
  check('apply() 注册的守卫链与 trace 共用同一份 roles 映射', () => {
    assert.equal(typeof verdict, 'string', '应触发 INTENT-ASSET 拒绝')
    const log = JSON.parse(
      readFileSync(join(root, '.coderef', 'audit_log', 'dsh-guard.jsonl'), 'utf8')
        .trim().split('\n').filter(Boolean).at(-1),
    )
    assert.equal(log.role, 'auditor', '生产路径的 guard 日志角色应来自映射')
  })
}


console.log(`\n${passed} checks passed\n`)
