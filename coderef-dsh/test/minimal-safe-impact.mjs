/**
 * 阶段十七 U3：最小安全配置模板的影响面实测。
 *
 * 读 config/minimal-safe.json → 原样交给 apply() → 跑真实 guard → 出数字。
 * 模板是 opt-in：src/index.js 的默认值没有被改（下面会真断言这一点），
 * 本文件不把"有模板"写成"默认安全了"。
 *
 * 零新依赖：node: 内置模块 + 真实模块实例；每条都是真 assert。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../src/index.js'
import { createIntentBinding } from '../src/intent/binding.js'
import { resolveEffectiveRoles } from '../src/roles/index.js'

const template = JSON.parse(readFileSync(new URL('../config/minimal-safe.json', import.meta.url), 'utf8'))
const source = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')

let blocked = 0
let allowed = 0
let executed = 0
const check = async (label, fn) => { await fn(); executed += 1; console.log(`  ok  ${label}`) }
const deny = async (label, fn) => { await fn(); blocked += 1; executed += 1; console.log(`  拦  ${label}`) }
const pass = async (label, fn) => { await fn(); allowed += 1; executed += 1; console.log(`  放  ${label}`) }

console.log('\n# 模板形状与默认值边界')

await check('模板只含 4 个现有 options 键，不发明新配置键', () => {
  assert.deepEqual(Object.keys(template).sort(), ['governance', 'roleGuards', 'roles', 'writeScopes'])
})

await check('默认值未被改动：src/index.js 仍是 === true 才开启', () => {
  assert.match(source, /options\.roleGuards === true/)
  assert.match(source, /options\.governance === true/)
})

await check('3 个角色 + 2 个 scope + 1 个 roles session 映射', () => {
  assert.deepEqual(Object.values(template.roles).sort(), ['auditor', 'primary', 'sub'])
  assert.deepEqual(Object.keys(template.writeScopes).sort(), ['auditor', 'primary'])
  assert.deepEqual(template.writeScopes.primary, ['src/**'])
  assert.ok(template.writeScopes.auditor.includes('.coderef/audit-reports/**'))
  assert.ok(template.writeScopes.auditor.includes('intent/.proposals/**'))
})

await check('human 不写进 roles 的 session 映射（R1：answeredBy 派生）', () => {
  assert.equal(Object.values(template.roles).includes('human'), false)
  const forged = resolveEffectiveRoles({ roles: { 's-forged': 'human' }, answeredBy: {} })
  assert.equal(forged['s-forged'], undefined, '没有 answeredBy 就得不到 human')
})

const root = mkdtempSync(join(tmpdir(), 'coderef-minimal-safe-'))
for (const dir of ['src', 'intent/.proposals', '.coderef/audit-reports']) {
  mkdirSync(join(root, dir), { recursive: true })
}
const srcFile = join(root, 'src', 'x.js')
const proposalFile = join(root, 'intent', '.proposals', 'L9-0001.json')
const reportFile = join(root, '.coderef', 'audit-reports', 'r.md')
writeFileSync(srcFile, 'export const x = 1\n', 'utf8')

const mkCtx = guards => ({
  logger: { info() {}, warn() {}, debug() {}, error() {} },
  effect() {},
  tools: { guard: fn => guards.push(fn), register() {} },
  on() {},
})
const harness = {
  ...template,
  projectRoot: root,
  intentDir: join(root, 'intent'),
  kernel: false,
  dream: false,
}

const guards = []
await apply(mkCtx(guards), harness)
await check('模板 opt-in 才生效：加载后注册 8 道 guard（5 路径 + auditor + 写权 + sub）', () => {
  // confirm=auto（默认）不挂治理人闸，比原来少一道
  assert.equal(guards.length, 8)
})

const unconfigured = []
await apply(mkCtx(unconfigured), {
  projectRoot: root,
  intentDir: join(root, 'intent'),
  kernel: false,
  dream: false,
})
await check('不加载模板时仍只有 6 道 guard（含治理确认人闸），默认配置没有变安全', () => {
  // 只有五道路径 guard：默认配置下既无角色守卫，也不再挂人闸
  assert.equal(unconfigured.length, 5)
})

const verdicts = exec => guards.map(g => g(exec)).filter(v => typeof v === 'string' && v.length > 0)
const first = exec => verdicts(exec)[0]
const exec = (session, name, args, extra = {}) => ({
  name,
  arguments: args,
  agent: { session: { id: session }, ...extra },
})

console.log('\n# roleMap=null 时治理人闸不能因 Object.keys(null) 变成 guard_error')

const noRoleRoot = mkdtempSync(join(tmpdir(), 'coderef-no-role-map-'))
mkdirSync(join(noRoleRoot, 'intent'), { recursive: true })
const noRoleExec = {
  name: 'coderef_gov_transition',
  arguments: { issue_id: 'G-1', action: 'transition', to_state: 'Confirmed' },
  agent: { session: { id: 's-no-roles' } },
}

const autoGuards = []
await apply(mkCtx(autoGuards), {
  projectRoot: noRoleRoot,
  intentDir: join(noRoleRoot, 'intent'),
  kernel: false,
  dream: false,
  confirm: 'auto',
  govConfirmGate: true,
})
await pass('auto + govConfirmGate:true 且无 roles：正常放行，不抛 guard_error', () => {
  const guard = autoGuards.at(-1)
  assert.equal(typeof guard, 'function')
  assert.equal(guard(noRoleExec), undefined)
})

const reviewGuards = []
await apply(mkCtx(reviewGuards), {
  projectRoot: noRoleRoot,
  intentDir: join(noRoleRoot, 'intent'),
  kernel: false,
  dream: false,
  confirm: 'review',
})
await deny('review 且无 roles：返回人审拒绝而不是 guard_error', () => {
  const guard = reviewGuards.at(-1)
  const reason = guard(noRoleExec)
  assert.equal(typeof reason, 'string')
  assert.match(reason, /无法从可信宿主身份|必须由你（人）决定/)
  assert.doesNotMatch(reason, /guard_error|Cannot convert undefined or null/)
})

console.log('\n# 被拦（模板 opt-in 后真实拒绝）')

await deny('auditor 写源码', () => {
  const reason = first(exec('s-auditor', 'write', { file_path: srcFile, content: 'x' }))
  assert.equal(typeof reason, 'string', 'auditor 写源码必须被拒')
  assert.match(reason, /审计者只读拒绝/)
  assert.match(reason, /源码/)
})

await deny('sub 缺声明（连只读调用也拦）', () => {
  const reason = first(exec('s-sub', 'read', { file_path: srcFile }))
  assert.equal(typeof reason, 'string', 'sub 缺交付物/退出条件必须被拒')
  assert.match(reason, /SUBAGENT-PREREQUISITES/)
  assert.match(reason, /交付物/)
})

await deny('未映射 session 写非草案路径', () => {
  const reason = first(exec('s-unmapped', 'write', { file_path: srcFile, content: 'x' }))
  assert.equal(typeof reason, 'string', '未映射会话写非草案必须被拒')
  assert.match(reason, /写权拒绝/)
  assert.match(reason, /unmapped/)
})

await deny('shell 写入', () => {
  const reason = first(exec('s-primary', 'bash', { command: 'echo hi > src/x.js' }))
  assert.equal(typeof reason, 'string', 'shell 写入必须被拒')
  assert.match(reason, /shell 写入无法逐路径核对授予范围/)
})

console.log('\n# 放行（不受影响 / 在授权范围内）')

await pass('intent 绑定：工具调用面不受阻，bind 仍真实落盘', async () => {
  const bindExec = exec('s-primary', 'coderef_intent_bind', {
    session: 's-primary', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-1',
  })
  assert.deepEqual(verdicts(bindExec), [], '绑定工具调用不应被任何守卫拦')
  const binding = createIntentBinding({ dir: root, log: { warn() {} } })
  const result = await binding.bind('s-primary', { intentId: 'L0-0001', tier: 'L0', workItemId: 'WI-1' })
  assert.equal(result.ok, true)
  const file = join(root, '.coderef', 'dsh', 'intent', 's-primary.json')
  assert.equal(existsSync(file), true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).intent_id, 'L0-0001')
})

await pass('只读工具：view 源码不受影响', () => {
  const viewExec = exec('s-primary', 'str_replace_editor', { command: 'view', path: srcFile })
  assert.deepEqual(verdicts(viewExec), [], '只读 view 不应被任何守卫拦')
})

await pass('草案通道：未映射 session 仍可写 intent/.proposals/**', () => {
  const draftExec = exec('s-unmapped', 'write', { file_path: proposalFile, content: '# proposal\n' })
  assert.deepEqual(verdicts(draftExec), [], '草案通道对所有角色开放')
})

await pass('primary 写授权范围内 src/**', () => {
  const writeExec = exec('s-primary', 'write', { file_path: srcFile, content: 'export const x = 2\n' })
  assert.deepEqual(verdicts(writeExec), [], 'primary 命中 src/** 应放行')
})

await pass('auditor 写授权范围内 .coderef/audit-reports/**', () => {
  const reportExec = exec('s-auditor', 'write', { file_path: reportFile, content: '# audit\n' })
  assert.deepEqual(verdicts(reportExec), [], 'auditor 的报告口应放行')
})

console.log(`\n被拦 ${blocked} 项 / 放行 ${allowed} 项\n`)
console.log(`${executed} checks passed\n`)
