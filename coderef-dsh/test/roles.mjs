/**
 * Role guard tests — zero dependencies, only `node:` builtins.
 *
 * The point of this file is the boundary between the two fail modes:
 * the five path guards stay fail-open (untouched), the new role guards are
 * fail-closed. And an unreadable role is skipped, not denied — otherwise the
 * plugin would freeze every ordinary call, since `exec.agent.role` is not
 * wired up in this round.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertSubagentPrerequisites, createAuditorGuard, createRoleGuard } from '../src/roles/index.js'
import { apply } from '../src/index.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** A logger that keeps warnings so "skipped" can be asserted, not assumed. */
function makeLog() {
  const warns = []
  return {
    warns,
    info() {},
    error() {},
    warn(...args) { warns.push(args.map(String).join(' ')) },
  }
}

const root = mkdtempSync(join(tmpdir(), 'coderef-roles-'))
const srcDir = join(root, 'src')
const reportDir = join(root, '.coderef', 'audit-reports')
const dreamDir = join(root, '.coderef', 'dream')
mkdirSync(srcDir, { recursive: true })
mkdirSync(reportDir, { recursive: true })
mkdirSync(dreamDir, { recursive: true })
mkdirSync(join(root, 'intent', '.proposals'), { recursive: true })
writeFileSync(join(srcDir, 'x.js'), 'export const x = 1\n', 'utf8')
writeFileSync(join(root, '.coderef', 'scope.json'), '{}', 'utf8')
writeFileSync(join(dreamDir, 'DREAM.md'), '# dream\n', 'utf8')

const auditor = { agent: { role: 'auditor', session: { id: 'audit-1' } } }
const write = filePath => ({ ...auditor, name: 'write', arguments: { file_path: filePath } })

console.log('\n# 规则 1：fail-closed 的角色 guard 包装')
check('decide() 抛错 → 拒绝，理由含角色名与规则名', () => {
  const guard = createRoleGuard({
    role: 'auditor',
    rule: 'R1-TEST',
    log: makeLog(),
    decide() { throw new Error('判定器炸了') },
  })
  const reason = guard({ agent: { role: 'auditor' }, name: 'write' })
  assert.equal(typeof reason, 'string')
  assert.match(reason, /fail-closed/)
  assert.match(reason, /auditor/)
  assert.match(reason, /R1-TEST/)
  assert.match(reason, /判定器炸了/)
})
check('decide() 正常放行返回 undefined', () => {
  const guard = createRoleGuard({ role: 'auditor', rule: 'R1-TEST', decide: () => undefined })
  assert.equal(guard({ agent: { role: 'auditor' }, name: 'write' }), undefined)
  // 其他角色不归这道 guard 管，同样放行。
  assert.equal(guard({ agent: { role: 'primary' }, name: 'write' }), undefined)
})

console.log('\n# 规则 2：审计者只读 + 独立报告写口')
const auditorGuard = createAuditorGuard({ projectRoot: root, log: makeLog() })
check('审计者写源码 → 拒绝', () => {
  const reason = auditorGuard(write(join(srcDir, 'x.js')))
  assert.match(reason, /源码/)
  assert.match(reason, /auditor/)
})
check('审计者写配置 → 拒绝', () => {
  assert.match(auditorGuard(write(join(root, '.coderef', 'scope.json'))), /配置/)
})
check('审计者写梦 → 拒绝', () => {
  assert.match(auditorGuard(write(join(dreamDir, 'DREAM.md'))), /梦/)
})
check('审计者写报告目录 → 放行', () => {
  assert.equal(auditorGuard(write(join(reportDir, 'report-2026.md'))), undefined)
  // 草案通道对所有角色开放，审计者也能提草案。
  assert.equal(auditorGuard(write(join(root, 'intent', '.proposals', 'L9-0001.json'))), undefined)
})
check('审计者读源码 → 放行', () => {
  assert.equal(auditorGuard({ ...auditor, name: 'read', arguments: { file_path: join(srcDir, 'x.js') } }), undefined)
  assert.equal(auditorGuard({ ...auditor, name: 'coderef_stage', arguments: { action: 'state' } }), undefined)
  assert.match(
    auditorGuard({ ...auditor, name: 'coderef_stage', arguments: { action: 'advance' } }),
    /批准权唯一属于人/,
  )
})
check('路径绕过（..、符号链接）→ 拒绝', () => {
  assert.match(auditorGuard(write(join(reportDir, '..', '..', 'src', 'x.js'))), /源码/)
  const escape = join(reportDir, 'escape-to-src')
  let linked = false
  try {
    // Windows 的 junction 不需要管理员权限；POSIX 用普通目录符号链接。
    symlinkSync(srcDir, escape, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch (error) {
    console.log(`    （符号链接不可创建，跳过该子项：${String(error?.message ?? error)}）`)
  }
  if (linked) {
    assert.match(auditorGuard(write(join(escape, 'x.js'))), /源码/)
  }
})

console.log('\n# 规则 3：子 agent 三条硬先决条件')
check('缺独立 session → 拒绝且列出缺失项', () => {
  assert.throws(
    () => assertSubagentPrerequisites({
      agent: { deliverable: 'out/report.md', exitCondition: '交付即退出' },
      confirmation: { primarySessionId: 'primary-1' },
    }),
    error => /独立上下文/.test(error.message) && /agent\.session\.id/.test(error.message),
  )
  assert.throws(
    () => assertSubagentPrerequisites({
      agent: { session: { id: 'primary-1' }, deliverable: 'out/report.md', exitCondition: '交付即退出' },
      confirmation: { primarySessionId: 'primary-1' },
    }),
    /与主 AI 共用/,
  )
})
check('缺交付物 / 退出条件 → 拒绝且分别列出', () => {
  assert.throws(
    () => assertSubagentPrerequisites({ agent: { session: { id: 's-2' }, exitCondition: '交付即退出' } }),
    /交付物/,
  )
  assert.throws(
    () => assertSubagentPrerequisites({ agent: { session: { id: 's-3' }, deliverable: 'out/report.md' } }),
    /退出条件/,
  )
})
check('三条齐全 → 通过', () => {
  const accepted = assertSubagentPrerequisites({
    agent: {
      session: { id: 'sub-1' },
      deliverable: 'out/report.md',
      exitCondition: '交付后由主 AI 回收',
    },
    confirmation: { primarySessionId: 'primary-1' },
    trace: { recordDenial() { throw new Error('不应记录拒绝') } },
  })
  assert.equal(accepted.sessionId, 'sub-1')
  assert.equal(accepted.deliverable, 'out/report.md')
})

console.log('\n# 角色未知与显式开关')
check('角色未知 → 跳过 guard + warn，不是全拦', () => {
  let decided = false
  const log = makeLog()
  const guard = createRoleGuard({
    role: 'auditor',
    rule: 'R1-TEST',
    log,
    decide() { decided = true; return 'deny' },
  })
  const result = guard({ name: 'write', arguments: { file_path: join(srcDir, 'x.js') }, agent: { session: { id: 'x' } } })
  assert.equal(result, undefined)
  assert.equal(decided, false)
  assert.ok(log.warns.some(line => line.includes('角色未知，跳过角色 guard')), JSON.stringify(log.warns))

  // 审计者 guard 自己也必须遵守同一条：无角色不能触发全局写入拦截。
  const quiet = makeLog()
  const auditorWithoutRole = createAuditorGuard({ projectRoot: root, log: quiet })
  assert.equal(auditorWithoutRole({ name: 'write', arguments: { file_path: join(srcDir, 'x.js') } }), undefined)
  assert.ok(quiet.warns.some(line => line.includes('角色未知，跳过角色 guard')))
})
const boot = async (enabled, extra = {}) => {
  const guards = []
  const cleanups = []
  const ctx = {
    logger: makeLog(),
    tools: {
      guard(guard) { guards.push(guard) },
      register() {},
      getAll() { return [] },
    },
    on() {},
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
  }
  await apply(ctx, {
    projectRoot: root,
    intentDir: join(root, 'intent'),
    kernel: false,
    roleGuards: enabled,
    ...extra,
  })
  for (const cleanup of cleanups) cleanup()
  return guards
}
const off = await boot(false)
const missing = await boot(undefined)
const on = await boot(true)

check('默认（confirm=auto）不挂治理人闸', () => {
  // 这条曾经断言 6（五道路径 + 一道人闸）。加了 confirm 策略之后，
  // 默认 auto = 「不用你点头」，人闸**不该**注册——否则它拦的是没人要拦的东西。
  // 现在再多一道链尾参数判据（判据即数据，src/guards/rules/），所以是 5 + 1。
  assert.equal(off.length, 6, 'confirm=auto：五道路径 guard + 链尾参数判据')
  assert.equal(missing.length, 6, '未显式开启角色守卫时同样只有五道路径 + 参数判据')
})

check('显式开启角色守卫：在路径守卫、auditor/sub 之外还注册 reviewer-guard', () => {
  // 五道路径 + auditor + sub + reviewer（reviewer-guard 已接入 index.js 角色守卫开关分支）
  // + 链尾参数判据（auto 下无人闸）。
  assert.equal(on.length, 9, '五道路径 + 三道角色 guard（auditor/sub/reviewer）+ 链尾参数判据（auto 下无人闸）')
  // 按行为找 role guard，不按索引：人闸的有无会让索引整体前移一位，
  // 用固定下标会让这条断言在策略变化时莫名其妙地失败。
  const reasons = on
    .map(g => g({
      agent: { role: 'sub', session: { id: 'sub-x' } },
      name: 'write',
      arguments: { file_path: join(srcDir, 'x.js') },
      tools: {},
    }))
    .filter(Boolean)
  assert.ok(
    reasons.some(r => /SUBAGENT-PREREQUISITES/.test(r)),
    '角色守卫应拦下子 agent 直接写源码',
  )
})

check('index.js 注册的 reviewer-guard：reviewer 角色的 coderef_whitelist(action=add) 被拒，只读动作放行', () => {
  const reviewerAdd = {
    agent: { role: 'reviewer', session: { id: 'rev-x' } },
    name: 'coderef_whitelist',
    arguments: {
      action: 'add', rule_id: 'MAT-DOC-01', file: 'src/a.js', line: 1,
      reason: '用户确认误报，测试用', user_authorization: '用户说登记这条误报',
    },
  }
  const blocked = on.map(g => g(reviewerAdd)).filter(Boolean)
  assert.ok(
    blocked.some(r => /REVIEWER-TOOL-SURFACE/.test(r) && /评审角色只读/.test(r)),
    `reviewer-guard 应在 roleGuards 开启时拒绝评审角色调用 action=add：${JSON.stringify(blocked)}`,
  )
  const listed = on.map(g => g({
    agent: { role: 'reviewer', session: { id: 'rev-x' } },
    name: 'coderef_whitelist',
    arguments: { action: 'list' },
  })).filter(Boolean)
  assert.equal(listed.length, 0, `评审角色只读动作不应被拒：${JSON.stringify(listed)}`)
})

const mapped = await boot(true, { roles: { 'rev-mapped': 'reviewer' } })
check('roles 映射把会话映射为 reviewer 时，仅该会话被 reviewer-guard 命中；未映射会话不受影响', () => {
  const addExec = sessionId => ({
    // 不自述 role：角色只能来自 roles 映射（withMappedRole 覆写）。
    agent: { session: { id: sessionId } },
    name: 'coderef_whitelist',
    arguments: {
      action: 'add', rule_id: 'MAT-DOC-01', file: 'src/a.js', line: 1,
      reason: '用户确认误报，测试用', user_authorization: '用户说登记这条误报',
    },
  })
  const mappedVerdicts = mapped.map(g => g(addExec('rev-mapped'))).filter(Boolean)
  assert.ok(
    mappedVerdicts.some(r => /REVIEWER-TOOL-SURFACE/.test(r) && /评审角色只读/.test(r)),
    `映射为 reviewer 的会话调用 action=add 应被拒：${JSON.stringify(mappedVerdicts)}`,
  )
  const mappedList = mapped.map(g => g({
    agent: { session: { id: 'rev-mapped' } },
    name: 'coderef_whitelist',
    arguments: { action: 'list' },
  })).filter(Boolean)
  assert.equal(mappedList.length, 0, `映射为 reviewer 的会话只读动作应放行：${JSON.stringify(mappedList)}`)
  const otherVerdicts = mapped.map(g => g(addExec('someone-else'))).filter(Boolean)
  assert.ok(
    !otherVerdicts.some(r => /REVIEWER-TOOL-SURFACE|评审角色只读/.test(r)),
    `未映射为 reviewer 的会话不应被评审守卫命中：${JSON.stringify(otherVerdicts)}`,
  )
})

check('roleGuards 默认关闭时不注册 reviewer-guard：评审角色自述不被拦（行为只随显式开关变化）', () => {
  const reviewerAdd = {
    agent: { role: 'reviewer', session: { id: 'rev-off' } },
    name: 'coderef_whitelist',
    arguments: { action: 'add', rule_id: 'MAT-DOC-01', file: 'src/a.js', line: 1, reason: 'x', user_authorization: 'y' },
  }
  for (const guard of [...off, ...missing]) {
    const verdict = guard(reviewerAdd)
    assert.ok(!verdict || !/评审角色只读|REVIEWER-TOOL-SURFACE/.test(String(verdict)), `未开 roleGuards 不应有评审角色守卫：${verdict}`)
  }
})

console.log(`\n${passed} passed`)
