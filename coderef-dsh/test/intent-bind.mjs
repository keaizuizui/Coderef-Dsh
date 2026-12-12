/**
 * 阶段六 M3（含 M1 的确定性证明）：bind 工具面 + 配置角色映射。
 *
 * 零新依赖；全部是真 assert。绑定语义（幂等 / 冲突不覆盖 / 无默认 L0）
 * 来自 src/intent/binding.js，这里证明工具面没有把它们吞掉。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../src/index.js'
import { createIntentBinding } from '../src/intent/binding.js'
import { createKernelTool } from '../src/tools/factory.js'
import { createIntentBindToolDefinition, intentBindToolSpec } from '../src/tools/declarations/intent-bind.js'
import { createKernelToolDefinitions } from '../src/tools/registry.js'
import { loadIntents } from '../src/intent/load.js'

const root = mkdtempSync(join(tmpdir(), 'coderef-intent-bind-'))
const roleRoot = mkdtempSync(join(tmpdir(), 'coderef-role-map-'))
let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const binding = createIntentBinding({ dir: root, log: { warn() {} } })
mkdirSync(join(root, 'intent'), { recursive: true })
function writeIntent(id, tier, status = 'confirmed') {
  const record = tier === 'L2'
    ? { id, tier, status, title: id, statement: 'fixture', skill_hint: 'hint', open_questions: [] }
    : { id, tier, status, title: id, statement: 'fixture', compiles_to: { kind: 'forbid_paths', patterns: ['never/**'] } }
  writeFileSync(join(root, 'intent', `${id}.json`), JSON.stringify(record))
}
writeIntent('L0-0001', 'L0')
writeIntent('L1-0002', 'L1')
writeIntent('L0-X', 'L0', 'proposed')
const intentSet = await loadIntents(join(root, 'intent'))
const bindingFile = join(root, '.coderef', 'dsh', 'intent', 's1.json')
const backendCalls = []
const backend = {
  available: true,
  async call(name, args, options) {
    backendCalls.push({ name, args, options })
    return { kernel: '不该被调用' }
  },
}

const hostCtx = { intentBinding: binding, intentSet, trustedHost: true }
const spec = intentBindToolSpec({ projectRoot: root, intentBinding: binding, intentSet, backend, trustedHost: true })
const tool = createKernelTool(spec)
const definition = createIntentBindToolDefinition({ projectRoot: root, intentBinding: binding, intentSet, trustedHost: true })
const callTool = (args, exec = { agent: { session: { id: 's1' } } }) => tool.call(args, exec)

try {
  console.log('\n# schema：人是发起者，tier 显式且无默认 L0')
  await check('声明了 coderef_intent_bind，description 写明 AI 不得替代人发起绑定', () => {
    assert.equal(spec.name, 'coderef_intent_bind')
    assert.match(spec.description, /绑定是人的意图决策声明，AI 不得替代人发起绑定/)
    assert.equal(definition.name, 'coderef_intent_bind')
    assert.match(definition.description, /AI 不得替代人发起绑定/)
  })
  await check('tier 枚举恰为 L0/L1/L2，没有 default 字段', () => {
    assert.deepEqual(spec.parameters.properties.tier.enum, ['L0', 'L1', 'L2'])
    assert.equal('default' in spec.parameters.properties.tier, false)
    assert.equal('default' in definition.parameters.properties.tier, false)
    for (const key of ['session', 'intent_id', 'tier']) {
      assert.ok(definition.parameters.required.includes(key))
    }
  })

  console.log('\n# buildArgs 走 ctx.intentBinding.bind()，不经内核')
  await check('bind 成功：真实落盘，内核未被调用', async () => {
    const raw = await spec.buildArgs(
      { session: 's1', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-1' },
      hostCtx,
    )
    assert.equal(raw.ok, true)
    assert.equal(raw.idempotent, false)
    assert.equal(raw.binding.intent_id, 'L0-0001')
    assert.equal(existsSync(bindingFile), true)
    assert.deepEqual(JSON.parse(readFileSync(bindingFile, 'utf8')).tier, 'L0')
    assert.equal(backendCalls.length, 0)

    const outcome = await callTool({ session: 's1', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-1' })
    assert.equal(outcome.isError, false)
    assert.match(outcome.summary, /L0-0001/)
    const value = await definition.execute({ session: 's1', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-1' })
    assert.match(value.report, /已绑定 session s1 → L0-0001/)
    assert.equal(backendCalls.length, 0)
  })

  await check('同一绑定重复调用：幂等，bound_at 不变', async () => {
    const before = JSON.parse(readFileSync(bindingFile, 'utf8'))
    const raw = await spec.buildArgs(
      { session: 's1', intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-1' },
      hostCtx,
    )
    assert.equal(raw.ok, true)
    assert.equal(raw.idempotent, true)
    const after = JSON.parse(readFileSync(bindingFile, 'utf8'))
    assert.equal(after.bound_at, before.bound_at)
  })

  await check('冲突返回 B 的 {ok:false, conflict:true, reason}，不覆盖已有绑定', async () => {
    const raw = await spec.buildArgs(
      { session: 's1', intent_id: 'L1-0002', tier: 'L1', work_item_id: 'WI-2' },
      hostCtx,
    )
    assert.equal(raw.ok, false)
    assert.equal(raw.conflict, true)
    assert.match(raw.reason, /L0-0001/)
    assert.equal(JSON.parse(readFileSync(bindingFile, 'utf8')).intent_id, 'L0-0001')

    await assert.rejects(
      () => definition.execute({ session: 's1', intent_id: 'L1-0002', tier: 'L1', work_item_id: 'WI-2' }),
      /绑定冲突.*L0-0001.*未被覆盖/,
    )
    assert.equal(JSON.parse(readFileSync(bindingFile, 'utf8')).intent_id, 'L0-0001')
  })

  await check('非法 tier 显式拒绝，不默认 L0，也没有落盘', async () => {
    await assert.rejects(
      () => spec.buildArgs({ session: 'bad', intent_id: 'L0-X', tier: 'l0' }, hostCtx),
      /tier 必须显式给出 L0\/L1\/L2 之一（不默认 L0）/,
    )
    await assert.rejects(
      () => definition.execute({ session: 'bad2', intent_id: 'L0-X' }),
      /不默认 L0/,
    )
    assert.equal(existsSync(join(root, '.coderef', 'dsh', 'intent', 'bad.json')), false)
    assert.equal(existsSync(join(root, '.coderef', 'dsh', 'intent', 'bad2.json')), false)
    assert.equal(await binding.current('never-bound'), null, '未绑定语义不变：current() 仍是 null')
  })

  console.log('\n# registry 路径')
  await check('registry 暴露 bind 声明，不靠另一套 schema', () => {
    const definitions = createKernelToolDefinitions({ backend, projectRoot: root, intentBinding: binding, intentSet })
    const registered = definitions.find(d => d.name === 'coderef_intent_bind')
    assert.ok(registered, 'coderef_intent_bind 未注册')
    assert.match(registered.description, /AI 不得替代人发起绑定/)
    assert.deepEqual(registered.parameters.properties.tier.enum, ['L0', 'L1', 'L2'])
  })

  console.log('\n# M1：角色只来自配置映射，模型自述无效')
  mkdirSync(join(roleRoot, 'src'), { recursive: true })
  const srcFile = join(roleRoot, 'src', 'index.js')
  writeFileSync(srcFile, 'export const x = 1\n', 'utf8')
  const warns = []
  const guards = []
  const ctx = {
    effect: () => {},
    logger: { info() {}, warn: message => warns.push(String(message)), debug() {}, error() {} },
    tools: { guard: fn => guards.push(fn), register() {} },
    on() {},
  }
  await apply(ctx, {
    projectRoot: roleRoot,
    kernel: false,
    dream: false,
    roleGuards: true,
    // 要验完整守卫栈（含治理人闸）的叠加关系，所以显式要 review；
    // 默认 confirm=auto 下不挂人闸，那样数出来只有 7 道。
    confirm: 'review',
    roles: { 'auditor-x': 'auditor', 'main-x': 'main_ai' },
  })
  assert.equal(guards.length, 8, '角色守卫必须叠加在路径守卫与治理人闸之上')
  const dispatch = exec => {
    for (const guard of guards) {
      const verdict = guard(exec)
      if (typeof verdict === 'string' && verdict.length > 0) return verdict
    }
    return undefined
  }
  const execFor = (session, name, args, agentExtra = {}) => ({
    name,
    arguments: args,
    agent: { session: { id: session }, ...agentExtra },
  })

  await check('映射 auditor 写源码 → 拒绝且点名资源类别', () => {
    const reason = dispatch(execFor('auditor-x', 'write', { file_path: srcFile, content: 'x' }))
    assert.match(reason, /源码/)
    assert.match(reason, /auditor/)
  })
  await check('映射 main_ai 写源码 → 不被审计者守卫拒绝', () => {
    const reason = dispatch(execFor('main-x', 'write', { file_path: srcFile, content: 'x' }))
    assert.equal(reason, undefined)
  })
  await check('工具参数里塞 role:"auditor" 无效', () => {
    const spoof = dispatch(execFor('main-x', 'confirm', { role: 'auditor', action: 'advance' }))
    assert.equal(spoof, undefined, '工具参数里的 role 自述不得生效')
  })
  await check('伪造 agent.role:"main_ai" 也盖不过配置映射', () => {
    const reason = dispatch(execFor('auditor-x', 'confirm', {}, { role: 'main_ai' }))
    assert.match(reason, /批准权唯一属于人/)
  })
  await check('未映射 session 不设角色、跳过角色守卫，但 warn 出 session id', () => {
    const reason = dispatch(execFor('unmapped-x', 'write', { file_path: srcFile, content: 'x' }))
    assert.equal(reason, undefined)
    assert.ok(warns.some(w => w.includes('unmapped-x')), JSON.stringify(warns))
  })
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(roleRoot, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
