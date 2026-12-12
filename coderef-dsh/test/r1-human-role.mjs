/**
 * 阶段十四 R1：角色体系补齐的三条真断言。
 *
 * 1. human 只由确认门记录里的 answeredBy 命中 roles 里声明的人侧身份派生，且
 *    gov_schedule 的人会话判据成立；stage 镜像必须带 answered_by。
 * 2. 工具参数 role:"human" 与 exec.agent.role:"human" 自述一律无效。
 * 3. sub 角色越界写被拒时，guard 日志带 role:'sub'（不是自述的角色）。
 *
 * 零新依赖：node: 内置模块 + 真实模块实例，不用假断言。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../src/index.js'
import { currentActionFromExec, resolveEffectiveRoles } from '../src/roles/index.js'
import { createConfirmationGate, createPersistentConfirmation } from '../src/skill/confirmation.js'
import {
  buildScheduleArgs, resolveCallerRole, resolveScheduleCallerRole,
} from '../src/tools/declarations/gov-schedule.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const HUMAN = 'human-operator'
const SESSION = 's-r1-human'
const SUB_SESSION = 's-r1-sub'
// roles 里的 human 值声明的是人侧身份（answeredBy 取值），不是会话 id。
const ROLES = { [SESSION]: 'main_ai', [SUB_SESSION]: 'sub', [HUMAN]: 'human' }
const indexSource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
const log = { info() {}, warn() {}, debug() {}, error() {} }

const root = mkdtempSync(join(tmpdir(), 'coderef-r1-role-'))
const stageDir = join(root, '.coderef', 'dsh', 'stage')
mkdirSync(join(root, 'intent'), { recursive: true })
const srcFile = join(root, 'src', 'x.js')
mkdirSync(join(root, 'src'), { recursive: true })
writeFileSync(srcFile, 'export const x = 1\n', 'utf8')

/** 真提问通道：askTimed 返回的人侧来源就是 answeredBy。 */
const ctx = {
  logger: log,
  effect() {},
  userQuestions: {
    async askTimed(payload) {
      const question = payload?.questions?.[0]
      return {
        answers: [{ id: question?.id, selected: ['确认继续'] }],
        answeredBy: HUMAN,
      }
    },
  },
}

console.log('\n# 阶段十四 R1：角色体系补齐')

await check('1. answeredBy + 配置映射 → human 生效、gov_schedule 人会话判据成立、answered_by 落盘', async () => {
  const gate = createConfirmationGate({ ctx, log, roles: ROLES })
  const persistent = createPersistentConfirmation({ confirmation: gate, dir: stageDir, log })
  const asked = await persistent.request({
    sessionId: SESSION,
    stage: 'define-target',
    title: '定标',
    summary: '目标架构 v2 已落盘',
    agent: { session: { id: SESSION } },
    timeoutMs: 1000,
  })
  assert.equal(asked.confirmed, true)
  assert.equal(asked.answeredBy, HUMAN, '人侧回答来源必须来自 askTimed')

  // stage 镜像写的是 answered_by，值与记录里的 answeredBy 相同，不是新凭据字段。
  const mirror = readFileSync(join(stageDir, `${encodeURIComponent(SESSION)}.jsonl`), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line)).at(-1)
  assert.equal(mirror.answered_by, HUMAN)
  assert.equal(mirror.confirmed, true)

  const withoutAction = resolveEffectiveRoles({
    roles: ROLES,
    answeredBy: persistent.confirmationCredentials(),
  })
  assert.equal(withoutAction[SESSION], 'main_ai', '没有当前动作/阶段时不得整会话提升 human')

  const effective = resolveEffectiveRoles({
    roles: ROLES,
    answeredBy: persistent.confirmationCredentials(),
    currentAction: { stage: 'define-target' },
  })
  assert.equal(effective[SESSION], 'human')
  const exec = { agent: { session: { id: SESSION } } }
  assert.equal(resolveCallerRole(exec, { roles: effective }), 'human', 'stage 角色仅用于对应 stage 工具')
  assert.equal(currentActionFromExec({
    name: 'coderef_gov_schedule', arguments: { action: 'create', issue_id: 'G-1' },
  }), undefined, 'schedule 不得被伪造出 issue/action 凭据范围')
  assert.match(indexSource, /roleResolver:\s*exec\s*=>\s*resolveScheduleCallerRole\(exec/,
    '生产 registry 必须接入 schedule 专用 resolver，不能传 effectiveRoles')

  assert.equal(
    resolveScheduleCallerRole(exec, { roles: ROLES, answeredBy: persistent.confirmationCredentials() }),
    'main_ai',
    'define-target 的短期凭据不能用于 gov_schedule',
  )
  assert.throws(() => buildScheduleArgs(
    { cron_expr: '0 6 * * 1' },
    { callerRole: 'main_ai', projectRoot: root },
  ), /人配置调度/)

  const explicitHuman = { [SESSION]: 'human', [HUMAN]: 'human' }
  assert.equal(resolveScheduleCallerRole(exec, { roles: explicitHuman }), 'human')
  assert.equal(resolveScheduleCallerRole({
    ...exec, host: { auth: { actor: HUMAN } },
  }, {
    roles: ROLES,
    getHumanIdentity: hostExec => hostExec?.host?.auth?.actor,
  }), 'human')
  assert.equal(resolveScheduleCallerRole({
    ...exec,
    agent: { session: { id: SESSION }, role: 'human' },
    arguments: { confirmedBy: HUMAN, actor: HUMAN },
  }, { roles: ROLES }), 'main_ai', 'agent.role/模型参数均不能成为 schedule 身份')

  const mapped = buildScheduleArgs(
    { cron_expr: '0 6 * * 1', role: 'human' },
    { callerRole: 'human', projectRoot: root },
  )
  assert.equal(mapped.project_path, root)
  assert.equal(mapped.cron_expr, '0 6 * * 1')
  assert.equal('role' in mapped, false, 'role 自述不得透传给内核')
})

// 同一份真实 apply() 产物给断言 2、3 共用：write_scope 在 index 6，sub 守卫在 index 7。
const guards = []
await apply({
  logger: log,
  effect() {},
  tools: { guard(fn) { guards.push(fn) }, register() {} },
  on() {},
}, {
  projectRoot: root,
  intentDir: join(root, 'intent'),
  kernel: false,
  roleGuards: true,
  roles: ROLES,
  writeScopes: { main_ai: ['docs/**'] },
})

await check('2. 工具参数 role:"human" 与 exec.agent.role:"human" 自述无效', () => {
  const forged = {
    agent: { session: { id: SESSION }, role: 'human' },
    name: 'write',
    arguments: { file_path: srcFile, role: 'human' },
    tools: {},
  }
  // 真实写权 guard：自述 human 盖不过 roles 映射，仍按 main_ai 判定。
  const reason = guards[6](forged)
  assert.equal(typeof reason, 'string')
  assert.match(reason, /写权拒绝/)

  const denials = readFileSync(join(root, '.coderef', 'audit_log', 'dsh-guard.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line))
  const denial = denials.find(entry => entry.session === SESSION && /写权拒绝/.test(entry.reason ?? ''))
  assert.ok(denial, '拒绝必须落盘成可审计证据')
  assert.equal(denial.role, 'main_ai', 'guard 日志角色只来自映射，不能是自述 human')

  // 没有 answeredBy 时 human 不成立；roles 里直接写 human 也不算人会话。
  const noAnswer = resolveEffectiveRoles({ roles: ROLES, answeredBy: {} })
  assert.equal(noAnswer[SESSION], 'main_ai')
  const injected = resolveEffectiveRoles({ roles: { 's-forged': 'human' }, answeredBy: {} })
  assert.equal(injected['s-forged'], undefined)
  const caller = resolveCallerRole(forged, { roles: noAnswer })
  assert.equal(caller, 'main_ai')
  assert.throws(
    () => buildScheduleArgs(forged.arguments, { callerRole: caller, projectRoot: root }),
    /人配置调度，AI 不得自行创建\/修改调度/,
  )
})

await check('3. sub 越界写被拒，guard 日志带 role:"sub"', () => {
  const subExec = {
    agent: { session: { id: SUB_SESSION }, role: 'human' },
    name: 'write',
    arguments: { file_path: srcFile, role: 'human' },
    tools: {},
  }
  const reason = guards[7](subExec)
  assert.equal(typeof reason, 'string')
  assert.match(reason, /SUBAGENT-PREREQUISITES/)
  assert.match(reason, /交付物/)

  const denials = readFileSync(join(root, '.coderef', 'audit_log', 'dsh-guard.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line))
  const denial = denials.find(entry => entry.session === SUB_SESSION && /SUBAGENT-PREREQUISITES/.test(entry.reason ?? ''))
  assert.ok(denial, 'sub 拒绝必须落盘')
  assert.equal(denial.role, 'sub', 'sub 是显式映射值，不是自述 human')
})

console.log(`\n${passed} checks passed\n`)
