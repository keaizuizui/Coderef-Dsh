/**
 * 工具按需暴露策略（toolPolicy，6.6.38）：
 *
 * 钉住的契约：
 *   - 取值 full（默认，全部工具，行为不变）/ core（固定 14 条核心）/ auto（开治理或配角色 → full，否则 core）；
 *     非法值回退 full 并带 warning；
 *   - `core` 清单固定可读（测试逐条锁定，改了要同步）；
 *   - 网关 setToolFilter：策略未选中的工具只入表、不注册到宿主（返回值 false）；
 *     放宽策略会补挂被隐藏的工具；收紧会注销已挂的；守卫不受策略影响；
 *     策略函数抛错 → fail-open（照常暴露）；
 *   - 与 workDirection 组合：writing 下 0 工具；切回 coding 时只恢复策略允许的工具；
 *   - 真实 apply()：默认 toolPolicy 不传 → 与之前一致（66 条全量）；core → 只注册核心清单内的工具
 *     且数量更少、守卫数不变；auto + 治理开 → 全量；auto + 未开治理 → 核心；writing + core → 0。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  CORE_TOOL_NAMES,
  TOOL_POLICIES,
  normalizeToolPolicy,
  resolveToolPolicy,
} from '../src/tools/tool-policy.js'
import { createWorkDirectionGate, WORK_DIRECTION_SERVICE } from '../src/work-direction.js'
import { apply } from '../src/index.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NO_KERNEL = join(ROOT, 'test-no-kernel')
const quietLog = { info() {}, warn() {}, debug() {}, error() {} }

console.log('\n# 1. 策略解析（tool-policy）')

await check('取值表与 core 清单固定：14 条、无重复、都以 coderef_ 开头', () => {
  assert.deepEqual([...TOOL_POLICIES], ['full', 'core', 'auto'])
  assert.equal(CORE_TOOL_NAMES.length, 14)
  assert.equal(new Set(CORE_TOOL_NAMES).size, 14, '清单不得有重复')
  assert.ok(CORE_TOOL_NAMES.every(name => /^coderef_[a-z_]+$/.test(name)))
  for (const required of ['coderef_audit', 'coderef_report', 'coderef_interpret', 'coderef_whitelist']) {
    assert.ok(CORE_TOOL_NAMES.includes(required), `核心清单应含 ${required}`)
  }
})

await check('normalize：空/未设 → full；合法值归一；非法值回退 full 并带 warning', () => {
  assert.deepEqual(normalizeToolPolicy(undefined), { value: 'full', warning: '' })
  assert.deepEqual(normalizeToolPolicy(''), { value: 'full', warning: '' })
  assert.deepEqual(normalizeToolPolicy('CORE '), { value: 'core', warning: '' })
  assert.deepEqual(normalizeToolPolicy('auto'), { value: 'auto', warning: '' })
  const bad = normalizeToolPolicy('smart')
  assert.equal(bad.value, 'full')
  assert.match(bad.warning, /toolPolicy 只能是/)
})

await check('resolve：full 放行一切；core 只放行清单内；非法值等同 full', () => {
  const full = resolveToolPolicy({})
  assert.equal(full.effective, 'full')
  assert.equal(full.allows('coderef_audit'), true)
  assert.equal(full.allows('coderef_stage'), true)
  assert.equal(full.allows('anything'), true)

  const core = resolveToolPolicy({ policy: 'core' })
  assert.equal(core.effective, 'core')
  assert.equal(core.allows('coderef_audit'), true)
  assert.equal(core.allows('coderef_stage'), false)
  assert.equal(core.allows(''), false)
  assert.match(core.reason, /核心 14 条/)

  assert.equal(resolveToolPolicy({ policy: 'nope' }).effective, 'full')
})

await check('resolve auto：开治理或配角色 → full；两者都没有 → core', () => {
  assert.equal(resolveToolPolicy({ policy: 'auto', governance: true, hasRoles: false }).effective, 'full')
  assert.equal(resolveToolPolicy({ policy: 'auto', governance: false, hasRoles: true }).effective, 'full')
  assert.equal(resolveToolPolicy({ policy: 'auto', governance: true, hasRoles: true }).effective, 'full')
  const plain = resolveToolPolicy({ policy: 'auto', governance: false, hasRoles: false })
  assert.equal(plain.effective, 'core')
  assert.equal(plain.allows('coderef_audit'), true)
  assert.equal(plain.allows('coderef_stage'), false)
  assert.match(plain.reason, /未开启治理闭环/)
})

console.log('\n# 2. 网关 setToolFilter（只裁剪工具，不动守卫）')

function makeGateHost(initialDirection = 'coding') {
  const state = { tools: new Map(), guards: [], logs: { info: [], warn: [], debug: [] } }
  let direction = initialDirection
  const listeners = new Set()
  const service = {
    get: () => direction,
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    set(next) { direction = next; for (const listener of [...listeners]) listener() },
  }
  const ctx = {
    tools: {
      register(def) {
        state.tools.set(def.name, def)
        return () => { if (state.tools.get(def.name) === def) state.tools.delete(def.name) }
      },
      guard(fn) {
        state.guards.push(fn)
        return () => { const at = state.guards.indexOf(fn); if (at >= 0) state.guards.splice(at, 1) }
      },
    },
    get: name => (name === WORK_DIRECTION_SERVICE ? service : undefined),
  }
  const log = {
    info: m => state.logs.info.push(String(m)),
    warn: m => state.logs.warn.push(String(m)),
    debug: m => state.logs.debug.push(String(m)),
  }
  return { ctx, state, log, service }
}

const toolDef = name => ({ name, description: name })

await check('策略未选中：registerTool 返回 false、不落宿主；守卫照常注册；status 记 hidden', () => {
  const host = makeGateHost()
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: host.log })
  gate.setToolFilter(name => name === 'coderef_audit')
  assert.equal(gate.registerTool(toolDef('coderef_audit')), true)
  assert.equal(gate.registerTool(toolDef('coderef_stage')), false)
  assert.deepEqual([...host.state.tools.keys()], ['coderef_audit'])
  assert.equal(gate.status().tools.total, 2)
  assert.equal(gate.status().tools.registered, 1)
  assert.equal(gate.status().tools.hidden, 1)
  assert.equal(gate.registerGuard(() => undefined), true, '守卫不受工具策略影响')
  assert.equal(host.state.guards.length, 1)
})

await check('放宽策略 → 被隐藏的工具补挂；收紧 → 已挂的被注销（disposer 生效）', () => {
  const host = makeGateHost()
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: host.log })
  gate.setToolFilter(name => name === 'coderef_audit')
  gate.registerTool(toolDef('coderef_audit'))
  gate.registerTool(toolDef('coderef_stage'))
  gate.setToolFilter(() => true)
  assert.deepEqual([...host.state.tools.keys()].sort(), ['coderef_audit', 'coderef_stage'])
  assert.equal(gate.status().tools.hidden, 0)
  gate.setToolFilter(name => name === 'coderef_audit')
  assert.deepEqual([...host.state.tools.keys()], ['coderef_audit'])
  assert.equal(gate.status().tools.registered, 1)
  assert.equal(gate.status().tools.hidden, 1)
  gate.setToolFilter(null)
  assert.equal(host.state.tools.size, 2, '传 null 取消策略 → 恢复全部暴露')
})

await check('策略函数抛错 → fail-open（照常暴露，不掉工具）；隐藏的工具不报错', () => {
  const host = makeGateHost()
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: host.log })
  gate.setToolFilter(() => { throw new Error('policy boom') })
  assert.equal(gate.registerTool(toolDef('coderef_stage')), true)
  assert.ok(host.state.tools.has('coderef_stage'))
})

await check('与工作方向组合：writing 下 0 工具；切回 coding 只恢复策略允许的工具（隐藏的不回来）', () => {
  const host = makeGateHost('coding')
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: host.log })
  gate.setToolFilter(name => name === 'coderef_audit')
  gate.registerTool(toolDef('coderef_audit'))
  gate.registerTool(toolDef('coderef_stage'))
  assert.deepEqual([...host.state.tools.keys()], ['coderef_audit'])

  host.service.set('writing')
  assert.equal(host.state.tools.size, 0, 'writing 下全部注销')
  assert.equal(gate.status().active, false)

  host.service.set('coding')
  assert.deepEqual([...host.state.tools.keys()], ['coderef_audit'], '恢复时仍受策略约束：隐藏的 stage 不回来')
  assert.equal(gate.status().tools.registered, 1)
  assert.equal(gate.status().tools.hidden, 1)

  gate.setToolFilter(() => true)
  assert.deepEqual([...host.state.tools.keys()].sort(), ['coderef_audit', 'coderef_stage'], '放宽后补齐')
})

console.log('\n# 3. 真实 apply() 级 smoke')

function makeApplyHost(services = {}) {
  const state = { tools: new Map(), guards: [], logs: { info: [], warn: [], debug: [], error: [] }, disposers: [], listeners: [] }
  const ctx = {
    tools: {
      register(def) {
        state.tools.set(def.name, def)
        return () => { if (state.tools.get(def.name) === def) state.tools.delete(def.name) }
      },
      guard(fn) {
        state.guards.push(fn)
        return () => { const at = state.guards.indexOf(fn); if (at >= 0) state.guards.splice(at, 1) }
      },
    },
    on(event, handler) {
      state.listeners.push({ event, handler })
      return () => { const at = state.listeners.findIndex(e => e.event === event && e.handler === handler); if (at >= 0) state.listeners.splice(at, 1) }
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') state.disposers.push(dispose) },
    logger: {
      info: m => state.logs.info.push(String(m)),
      warn: m => state.logs.warn.push(String(m)),
      debug: m => state.logs.debug.push(String(m)),
      error: m => state.logs.error.push(String(m)),
    },
    get: name => services[name],
  }
  return { ctx, state }
}
const cleanup = host => { for (const dispose of [...host.state.disposers].reverse()) { try { dispose() } catch { /* 清理失败不掩盖断言 */ } } }

const projectRoot = mkdtempSync(join(tmpdir(), 'coderef-tool-policy-'))
const baseOptions = {
  projectRoot,
  intentDir: join(ROOT, 'intent'),
  kernelCwd: NO_KERNEL,
  dream: false,
  graph: false,
  governance: false,
  resident: false,
  memory: false,
  autoBaseline: false,
  injectMode: 'always',
}

async function appliedNames(extra = {}) {
  const host = makeApplyHost()
  await apply(host.ctx, { ...baseOptions, ...extra })
  const names = [...host.state.tools.keys()].sort()
  const guards = host.state.guards.length
  const logs = host.state.logs
  cleanup(host)
  return { names, guards, logs }
}

await check('apply 默认（不传 toolPolicy）→ 与 core 相比是全集；core 只注册清单内工具且更少、守卫数不变', async () => {
  const full = await appliedNames()
  const core = await appliedNames({ toolPolicy: 'core' })
  assert.ok(full.names.length > 0, '默认 apply 必须注册了工具')
  assert.ok(core.names.length > 0, 'core 至少要注册到部分核心工具（mock 下按可用交集）')
  assert.ok(core.names.length < full.names.length, `core(${core.names.length}) 应少于默认(${full.names.length})`)
  for (const name of core.names) assert.ok(CORE_TOOL_NAMES.includes(name), `core 暴露了清单外的工具：${name}`)
  const expectedCore = full.names.filter(n => CORE_TOOL_NAMES.includes(n)).sort()
  assert.deepEqual(core.names, expectedCore, 'core 恰好等于「默认工具 ∩ 核心清单」')
  assert.equal(core.guards, full.guards, '工具策略不改守卫数量')
  assert.ok(core.logs.info.some(line => line.includes('toolPolicy=core')), '应记一条策略日志')
})

await check('apply auto：未开治理且没配角色 → core；开治理（governance: true）→ 与默认全量一致', async () => {
  const plainAuto = await appliedNames({ toolPolicy: 'auto' })
  const core = await appliedNames({ toolPolicy: 'core' })
  assert.deepEqual(plainAuto.names, core.names, 'auto 未开治理 → 等同 core')
  assert.ok(plainAuto.logs.info.some(line => line.includes('toolPolicy=auto')))

  const governedDefault = await appliedNames({ governance: true })
  const governedAuto = await appliedNames({ governance: true, toolPolicy: 'auto' })
  assert.deepEqual(governedAuto.names, governedDefault.names, 'auto + 开治理 → 等同全量')
  assert.ok(governedAuto.names.length > plainAuto.names.length, '开治理后工具面恢复全量')
})

await check('apply 非法 toolPolicy → 回退 full（等同默认）并记一条 warn', async () => {
  const full = await appliedNames()
  const bad = await appliedNames({ toolPolicy: 'smart' })
  assert.deepEqual(bad.names, full.names)
  assert.ok(bad.logs.warn.some(line => line.includes('toolPolicy 只能是')), `应有 warning：${bad.logs.warn.join(' | ')}`)
})

await check('apply writing + core → 0 工具 0 守卫（方向门优先于工具策略）', async () => {
  const host = makeApplyHost({ [WORK_DIRECTION_SERVICE]: { get: () => 'writing' } })
  await apply(host.ctx, { ...baseOptions, toolPolicy: 'core' })
  assert.equal(host.state.tools.size, 0)
  assert.equal(host.state.guards.length, 0)
  cleanup(host)
})

console.log('\n# 4. review 修复回归（服务实例替换 / 宿主无 disposer）')

class SwitchSvc {
  constructor(dir) { this.dir = dir; this.listeners = new Set() }
  get() { return this.dir }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  set(next) { this.dir = next; for (const fn of [...this.listeners]) fn() }
}

await check('同类新实例替换旧服务：退旧订新（旧实例切换不再影响，新实例切换生效）', () => {
  const state = { tools: new Map(), guards: [] }
  let current = new SwitchSvc('coding')
  const old = current
  const ctx = {
    tools: {
      register(def) { state.tools.set(def.name, def); return () => { if (state.tools.get(def.name) === def) state.tools.delete(def.name) } },
      guard(fn) { state.guards.push(fn); return () => { const i = state.guards.indexOf(fn); if (i >= 0) state.guards.splice(i, 1) } },
    },
    get: name => (name === WORK_DIRECTION_SERVICE ? current : undefined),
  }
  const gate = createWorkDirectionGate({ ctx, options: {}, log: quietLog })
  gate.sync()
  gate.registerTool(toolDef('coderef_audit'))
  assert.equal(old.listeners.size, 1)
  current = new SwitchSvc('coding') // 同一类的新实例：方法引用相同
  gate.sync()
  assert.equal(old.listeners.size, 0, '旧实例的订阅必须退掉')
  assert.equal(current.listeners.size, 1, '新实例必须被重新订阅')
  old.set('writing')
  assert.equal(state.tools.size, 1, '旧实例的改变不再影响本 gate')
  current.set('writing')
  assert.equal(state.tools.size, 0, '新实例的 onChange 生效')
  current.set('coding')
  assert.equal(state.tools.size, 1)
})

await check('宿主 register 不返回 disposer：停用时不谎报「已注销」、status 仍如实显示已注册', () => {
  const state = { tools: new Map(), logs: [] }
  const svc = new SwitchSvc('coding')
  const ctx = {
    tools: {
      register(def) { state.tools.set(def.name, def) }, // 不返回 disposer
      guard() { /* 同样不返回 */ },
    },
    get: name => (name === WORK_DIRECTION_SERVICE ? svc : undefined),
  }
  const log = { info: m => state.logs.push(String(m)), warn() {}, debug() {} }
  const gate = createWorkDirectionGate({ ctx, options: {}, log })
  assert.equal(gate.registerTool(toolDef('coderef_stage')), true)
  assert.equal(gate.status().tools.registered, 1)
  svc.set('writing')
  assert.equal(gate.status().tools.registered, 1, '无 disposer 时仍登记在宿主上，状态不能谎报 0')
  assert.equal(state.tools.size, 1)
  assert.ok(state.logs.some(line => line.includes('无 disposer')), `日志应如实说明：${state.logs.join(' | ')}`)
  gate.close()
})

/** 活监听集合：通知时直接遍历 Set（若回调里退订+重订，新监听会被继续访问 → 死循环）。 */
class LiveSvc {
  constructor(dir) { this.dir = dir; this.listeners = new Set() }
  get() { return this.dir }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  set(next) {
    this.dir = next
    let guard = 0
    for (const fn of this.listeners) {
      if (++guard > 50) throw new Error('onChange dispatch loop：通知期间被反复重订')
      fn()
    }
  }
}

await check('代理对象 + 活监听集合：每次 ctx.get 新代理时切换方向，不会无限重订/卡死', () => {
  const state = { tools: new Map(), guards: [] }
  const backing = new LiveSvc('coding')
  const ctx = {
    tools: {
      register(def) { state.tools.set(def.name, def); return () => { if (state.tools.get(def.name) === def) state.tools.delete(def.name) } },
      guard(fn) { state.guards.push(fn); return () => { const i = state.guards.indexOf(fn); if (i >= 0) state.guards.splice(i, 1) } },
    },
    get: name => (name === WORK_DIRECTION_SERVICE ? new Proxy(backing, {}) : undefined),
  }
  const gate = createWorkDirectionGate({ ctx, options: {}, log: quietLog })
  gate.sync()
  gate.registerTool(toolDef('coderef_audit'))
  assert.equal(backing.listeners.size, 1)
  backing.set('writing')
  assert.equal(state.tools.size, 0, '方向切到 writing 生效（且通知没有死循环）')
  assert.equal(backing.listeners.size, 1, '通知期间不产生重复订阅')
  backing.set('coding')
  assert.equal(state.tools.size, 1)
  gate.sync()
  assert.equal(backing.listeners.size, 1, '正常 sync 后也仍只有一份订阅')
})

console.log(`\n${passed} checks passed`)
