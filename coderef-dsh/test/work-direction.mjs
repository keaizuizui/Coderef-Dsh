/**
 * 工作方向开关适配（issue #38）测试。
 *
 * 覆盖三层：
 *   1. 模块级 createWorkDirectionGate：无服务/各方向/isProgramming 优先/onChange/事件/
 *      静态兜底/非法值/服务迟到/注册与注销错误隔离/ctx.effect 清理/往返幂等；
 *   2. createPreStepHandler 的 isActive 门：inactive 时 0 字节、reader 全不调用、
 *      trace 不被消费、用户消息照常记录（授权硬门）；active 时照常注入；
 *   3. 真实 apply() 级 smoke：mock ctx.get('workDirection')=writing 时注册工具/守卫为 0，
 *      切回 coding 恢复原数量，再次 writing→coding 仍一致。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'
import { createPreStepHandler } from '../src/context/index.js'
import { peekUserNotices, clearUserNotices } from '../src/context/user-notice.js'
import {
  createWorkDirectionGate,
  normalizeWorkDirectionOption,
  WORK_DIRECTION_EVENT,
  WORK_DIRECTION_SERVICE,
} from '../src/work-direction.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NO_KERNEL = join(ROOT, 'test-no-kernel')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# 1. 工作方向网关（模块级）')

/**
 * 轻量 mock 宿主的 tools.register / tools.guard：
 * 返回精确注销 disposer，并维护 active 列表（与 DSH 0.4 的语义一致）。
 */
function makeHost() {
  const state = {
    tools: new Map(),
    guards: [],
    registerCalls: [],
    guardCalls: [],
    listeners: new Map(),
    disposers: [],
    logs: { info: [], warn: [], debug: [], error: [] },
    services: {},
    /** @type {((name: string) => boolean) | null} */
    failTool: null,
    /** @type {((fn: Function, index: number) => boolean) | null} */
    failGuard: null,
    /** @type {((name: string) => boolean) | null} */
    disposeThrows: null,
  }
  const ctx = {
    tools: {
      register(def) {
        const name = String(def?.name ?? '')
        if (state.failTool !== null && state.failTool(name)) throw new Error(`register failed: ${name}`)
        state.tools.set(name, def)
        state.registerCalls.push(name)
        return () => {
          if (state.disposeThrows !== null && state.disposeThrows(name)) throw new Error(`dispose failed: ${name}`)
          if (state.tools.get(name) === def) state.tools.delete(name)
        }
      },
      guard(fn) {
        const index = state.guardCalls.length
        if (state.failGuard !== null && state.failGuard(fn, index)) throw new Error(`guard failed: ${index}`)
        state.guards.push(fn)
        state.guardCalls.push(fn)
        return () => {
          const at = state.guards.indexOf(fn)
          if (at >= 0) state.guards.splice(at, 1)
        }
      },
    },
    on(event, handler) {
      const list = state.listeners.get(event) ?? []
      list.push(handler)
      state.listeners.set(event, list)
      return () => {
        const current = state.listeners.get(event) ?? []
        const at = current.indexOf(handler)
        if (at >= 0) current.splice(at, 1)
      }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') state.disposers.push(dispose)
    },
    logger: {
      info: message => state.logs.info.push(String(message)),
      warn: message => state.logs.warn.push(String(message)),
      debug: message => state.logs.debug.push(String(message)),
      error: message => state.logs.error.push(String(message)),
    },
    get: name => state.services[name],
  }
  const emit = (event, ...args) => {
    for (const handler of [...(state.listeners.get(event) ?? [])]) handler(...args)
  }
  const listenerCount = event => (state.listeners.get(event) ?? []).length
  return { ctx, state, emit, listenerCount }
}

/** 可切换方向、支持 onChange 的服务实现。 */
function makeService(initial) {
  let direction = initial
  const listeners = new Set()
  const notify = () => { for (const listener of [...listeners]) listener() }
  return {
    get: () => direction,
    onChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) { direction = next; notify() },
    /** 改值但不通知（验证 active()/sync() 能自己跟上）。 */
    silentSet(next) { direction = next },
    notify,
    listenerCount: () => listeners.size,
  }
}

const tool = name => ({ name, description: name, execute() {} })
const guardFn = tag => {
  const fn = () => undefined
  fn.tag = tag
  return fn
}
const quietLog = { info() {}, warn() {}, debug() {}, error() {} }

await check('无 workDirection 服务：active，工具/守卫照常注册，无告警', () => {
  const host = makeHost()
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  assert.equal(gate.active(), true)
  assert.equal(gate.direction(), 'coding')
  assert.equal(gate.registerTool(tool('t1')), true)
  assert.equal(gate.registerTool(tool('t2')), true)
  assert.equal(gate.registerGuard(guardFn('g1')), true)
  assert.deepEqual([...host.state.tools.keys()], ['t1', 't2'])
  assert.equal(host.state.guards.length, 1)
  assert.equal(gate.status().tools.registered, 2)
  assert.equal(gate.status().guards.registered, 1)
  assert.equal(host.state.logs.warn.length, 0)
  gate.close()
  assert.equal(host.state.tools.size, 0)
  assert.equal(host.state.guards.length, 0)
})

await check('服务 get()=coding / all → active', () => {
  for (const direction of ['coding', 'all']) {
    const host = makeHost()
    host.state.services[WORK_DIRECTION_SERVICE] = makeService(direction)
    const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
    assert.equal(gate.active(), true, direction)
    assert.equal(gate.direction(), direction)
    assert.equal(gate.registerTool(tool('t1')), true)
    assert.equal(gate.registerGuard(guardFn('g1')), true)
    assert.equal(host.state.tools.size, 1)
    assert.equal(host.state.guards.length, 1)
    gate.close()
  }
})

await check('服务 get()=writing：suspend，已注册工具/守卫全部注销；停用期新注册只缓存', () => {
  const host = makeHost()
  const service = makeService('writing')
  host.state.services[WORK_DIRECTION_SERVICE] = service
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })

  assert.equal(gate.active(), false)
  assert.equal(gate.direction(), 'writing')
  // 停用期间新发起的注册：不落到宿主，只缓存。
  assert.equal(gate.registerTool(tool('t1')), false)
  assert.equal(gate.registerTool(tool('t2')), false)
  assert.equal(gate.registerTool(tool('t3')), false)
  assert.equal(gate.registerGuard(guardFn('g1')), false)
  assert.equal(gate.registerGuard(guardFn('g2')), false)
  assert.equal(host.state.tools.size, 0, 'writing 下不得注册任何工具')
  assert.equal(host.state.guards.length, 0, 'writing 下不得注册任何守卫')
  assert.equal(host.state.registerCalls.length, 0)
  assert.equal(host.state.guardCalls.length, 0)
  assert.equal(gate.status().active, false)
  assert.equal(gate.status().tools.total, 3)
  assert.equal(gate.status().guards.total, 2)
  assert.equal(gate.status().tools.registered, 0)

  // 切回 coding：按原注册顺序恢复，数量与原先一致。
  service.set('coding')
  assert.equal(gate.active(), true)
  assert.deepEqual([...host.state.tools.keys()], ['t1', 't2', 't3'], '工具按原注册顺序恢复')
  assert.equal(host.state.guards.length, 2, '守卫全部恢复')
  assert.deepEqual(host.state.guardCalls.map(fn => fn.tag), ['g1', 'g2'], '守卫按原注册顺序恢复')
  assert.deepEqual([...host.state.tools.keys()], host.state.registerCalls.slice(), '没有重复注册')
  assert.equal(gate.status().tools.registered, 3)
  assert.equal(gate.status().guards.registered, 2)
  gate.close()
})

await check('coding→writing→coding 往返幂等：已注册的全部注销，再切回不重复不丢失', () => {
  const host = makeHost()
  const service = makeService('coding')
  host.state.services[WORK_DIRECTION_SERVICE] = service
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  gate.registerTool(tool('t1'))
  gate.registerTool(tool('t2'))
  gate.registerGuard(guardFn('g1'))
  gate.registerGuard(guardFn('g2'))
  gate.registerGuard(guardFn('g3'))
  assert.equal(host.state.tools.size, 2)
  assert.equal(host.state.guards.length, 3)

  for (let round = 1; round <= 2; round += 1) {
    const beforeRegister = host.state.registerCalls.length
    const beforeGuard = host.state.guardCalls.length
    service.set('writing')
    assert.equal(host.state.tools.size, 0, `第 ${round} 轮 writing：工具必须全部注销`)
    assert.equal(host.state.guards.length, 0, `第 ${round} 轮 writing：守卫必须全部注销`)
    assert.equal(host.state.registerCalls.length, beforeRegister, `第 ${round} 轮停用只注销不新注册`)
    assert.equal(host.state.guardCalls.length, beforeGuard, `第 ${round} 轮停用只注销不新注册`)

    // writing 期间新增一条注册：只缓存，恢复时一起挂上。
    if (round === 1) {
      assert.equal(gate.registerTool(tool('t3')), false)
      assert.equal(host.state.tools.size, 0)
    }

    service.set('coding')
    assert.deepEqual([...host.state.tools.keys()], ['t1', 't2', 't3'], `第 ${round} 轮恢复：工具按原顺序、无重复无丢失`)
    assert.equal(host.state.registerCalls.length, beforeRegister + 3, `第 ${round} 轮恢复：每件工具恰好重注册一次`)
    assert.equal(host.state.guards.length, 3)
    assert.equal(host.state.guardCalls.length, beforeGuard + 3, `第 ${round} 轮恢复：每条守卫恰好重注册一次`)
    assert.deepEqual(host.state.guardCalls.slice(-3).map(fn => fn.tag), ['g1', 'g2', 'g3'])
    assert.equal(gate.status().tools.total, 3)
    assert.equal(gate.status().tools.registered, 3)
    assert.equal(gate.status().guards.total, 3)
    assert.equal(gate.status().guards.registered, 3)
  }
  gate.close()
})

await check('isProgramming() 优先于 get()：get=custom + isProgramming=false → suspend', () => {
  const host = makeHost()
  let flag = false
  let direction = 'custom'
  const listeners = new Set()
  host.state.services[WORK_DIRECTION_SERVICE] = {
    get: () => direction,
    isProgramming: () => flag,
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  assert.equal(gate.active(), false, 'isProgramming()=false 时必须停用（即使方向名不是 writing）')
  assert.equal(gate.registerTool(tool('t1')), false)
  assert.equal(host.state.tools.size, 0)

  // 只翻 isProgramming（方向名不变）→ 恢复。
  flag = true
  for (const listener of listeners) listener()
  assert.equal(gate.active(), true)
  assert.equal(host.state.tools.size, 1)
  gate.close()
})

await check('isProgramming() 优先于 get()：get=writing + isProgramming=true → active', () => {
  const host = makeHost()
  host.state.services[WORK_DIRECTION_SERVICE] = {
    get: () => 'writing',
    isProgramming: () => true,
  }
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  assert.equal(gate.active(), true, 'isProgramming()=true 时以它为准')
  assert.equal(gate.direction(), 'writing')
  assert.equal(gate.registerTool(tool('t1')), true)
  assert.equal(host.state.tools.size, 1)
  gate.close()
})

await check('onChange 订阅触发 sync，close() 后退订', () => {
  const host = makeHost()
  const service = makeService('coding')
  host.state.services[WORK_DIRECTION_SERVICE] = service
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  assert.equal(service.listenerCount(), 1, 'apply 后应订阅服务的 onChange')
  gate.registerTool(tool('t1'))
  assert.equal(host.state.tools.size, 1)
  service.set('writing')
  assert.equal(host.state.tools.size, 0)
  service.set('all')
  assert.equal(host.state.tools.size, 1)
  const seen = []
  const off = gate.onChange(info => seen.push(info.active))
  service.set('writing')
  service.set('coding')
  off()
  service.set('writing')
  assert.deepEqual(seen, [false, true])
  assert.equal(host.state.tools.size, 0)
  service.set('coding')
  gate.close()
  assert.equal(service.listenerCount(), 0, 'close() 必须退订 onChange')
})

await check('事件 work-direction/change 触发 sync（服务未提供 onChange 时也能切）', () => {
  const host = makeHost()
  let direction = 'coding'
  host.state.services[WORK_DIRECTION_SERVICE] = { get: () => direction }
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  gate.registerTool(tool('t1'))
  gate.registerGuard(guardFn('g1'))
  assert.equal(host.state.tools.size, 1)
  assert.equal(host.state.guards.length, 1)
  assert.equal(host.listenerCount(WORK_DIRECTION_EVENT), 1, '应监听 work-direction/change 事件')

  direction = 'writing'
  host.emit(WORK_DIRECTION_EVENT, 'writing')
  assert.equal(host.state.tools.size, 0, '事件触发后必须注销工具')
  assert.equal(host.state.guards.length, 0, '事件触发后必须注销守卫')

  direction = 'coding'
  host.emit(WORK_DIRECTION_EVENT, 'coding')
  assert.equal(host.state.tools.size, 1)
  assert.equal(host.state.guards.length, 1)
  gate.close()
  assert.equal(host.listenerCount(WORK_DIRECTION_EVENT), 0, 'close() 必须移除事件监听')
})

await check('服务缺失时静态兜底：options.workDirection=writing 生效', () => {
  const host = makeHost()
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: { workDirection: 'writing' }, log: quietLog })
  assert.equal(gate.active(), false)
  assert.equal(gate.direction(), 'writing')
  assert.equal(gate.status().source, 'config')
  assert.equal(gate.registerTool(tool('t1')), false)
  assert.equal(gate.registerGuard(guardFn('g1')), false)
  assert.equal(host.state.tools.size, 0)
  assert.equal(host.state.guards.length, 0)
  // 服务始终没出现：sync 保持停用。
  gate.sync()
  assert.equal(gate.active(), false)
  gate.close()

  // writing 期间注册的条目，在服务出现并报 coding 后恢复。
  const host2 = makeHost()
  const gate2 = createWorkDirectionGate({ ctx: host2.ctx, options: { workDirection: 'writing' }, log: quietLog })
  gate2.registerTool(tool('t1'))
  host2.state.services[WORK_DIRECTION_SERVICE] = makeService('coding')
  assert.equal(gate2.active(), true)
  assert.equal(host2.state.tools.size, 1)
  gate2.close()
})

await check('服务存在时服务优先于静态配置；非法静态值回退 coding 并 warn', () => {
  // 服务说 coding，配置写 writing：服务优先 → active。
  const host = makeHost()
  host.state.services[WORK_DIRECTION_SERVICE] = makeService('coding')
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: { workDirection: 'writing' }, log: quietLog })
  assert.equal(gate.active(), true, '服务存在时服务优先')
  gate.close()

  // 非法静态值：回退 coding（active）并 warn。
  const host2 = makeHost()
  const warns = []
  const gate2 = createWorkDirectionGate({
    ctx: host2.ctx,
    options: { workDirection: '文案' },
    log: { info() {}, warn: message => warns.push(String(message)), debug() {}, error() {} },
  })
  assert.equal(gate2.active(), true)
  assert.equal(gate2.direction(), 'coding')
  assert.ok(warns.some(line => line.includes('workDirection 只能是')), `应有非法配置警告：${JSON.stringify(warns)}`)
  assert.equal(host2.state.logs.warn.length, 0)
  gate2.close()

  assert.deepEqual(normalizeWorkDirectionOption(undefined), { value: 'coding', warning: '' })
  assert.equal(normalizeWorkDirectionOption(' ALL ').value, 'all')
  assert.equal(normalizeWorkDirectionOption('writing').value, 'writing')
  assert.match(normalizeWorkDirectionOption('nope').warning, /workDirection 只能是/)
})

await check('未知方向字符串 / get() 抛错 → 保持 active，只 warn 一次，不抛错', () => {
  const host = makeHost()
  const warns = []
  const log = { info() {}, warn: message => warns.push(String(message)), debug() {}, error() {} }
  host.state.services[WORK_DIRECTION_SERVICE] = { get: () => '文案方向' }
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log })
  assert.equal(gate.active(), true)
  gate.sync()
  gate.sync()
  assert.equal(gate.registerTool(tool('t1')), true)
  assert.equal(host.state.tools.size, 1)
  assert.equal(warns.filter(line => line.includes('未知方向')).length, 1, '未知方向只提醒一次')
  gate.close()

  const host2 = makeHost()
  host2.state.services[WORK_DIRECTION_SERVICE] = { get() { throw new Error('boom') } }
  const gate2 = createWorkDirectionGate({ ctx: host2.ctx, options: {}, log })
  assert.equal(gate2.active(), true)
  assert.equal(gate2.registerTool(tool('t1')), true)
  assert.equal(host2.state.tools.size, 1)
  gate2.close()

  // 服务是坏的（get 非函数、无 isProgramming）：同样保持 active。
  const host3 = makeHost()
  host3.state.services[WORK_DIRECTION_SERVICE] = {}
  const gate3 = createWorkDirectionGate({ ctx: host3.ctx, options: {}, log: quietLog })
  assert.equal(gate3.active(), true)
  gate3.close()
})

await check('宿主每次 ctx.get 返回新代理对象（方法身份相同）：不反复退订/重订 onChange', () => {
  const host = makeHost()
  const service = makeService('coding')
  host.state.services[WORK_DIRECTION_SERVICE] = new Proxy(service, {})
  // 模拟「每次读到的新代理」：get/onChange/isProgramming 方法身份不变，但对象不是同一个。
  const getter = host.ctx.get
  host.ctx.get = name => {
    if (name !== WORK_DIRECTION_SERVICE) return getter(name)
    return new Proxy(service, {})
  }
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  gate.sync()
  gate.sync()
  gate.active()
  assert.equal(service.listenerCount(), 1, '代理对象每次都新建时也只能保留一份订阅')
  gate.registerTool(tool('t1'))
  service.set('writing')
  assert.equal(host.state.tools.size, 0, '代理对象的 onChange 仍然生效')
  service.set('coding')
  assert.equal(host.state.tools.size, 1)
  gate.close()
  assert.equal(service.listenerCount(), 0)
})

await check('服务在 apply 之后才出现：sync()/active() 能跟上，并补订 onChange', () => {
  const host = makeHost()
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  gate.registerTool(tool('t1'))
  gate.registerGuard(guardFn('g1'))
  assert.equal(host.state.tools.size, 1)
  assert.equal(host.state.guards.length, 1)

  const service = makeService('writing')
  host.state.services[WORK_DIRECTION_SERVICE] = service
  gate.sync()
  assert.equal(gate.active(), false)
  assert.equal(host.state.tools.size, 0)
  assert.equal(host.state.guards.length, 0)
  assert.equal(service.listenerCount(), 1, '服务迟到时 sync() 也要补订 onChange')

  service.set('coding')
  assert.equal(gate.active(), true)
  assert.equal(host.state.tools.size, 1)
  assert.equal(host.state.guards.length, 1)
  gate.close()
  assert.equal(service.listenerCount(), 0)
})

await check('active()/direction() 读取时轻量重算：服务改值但没发通知也能跟上', () => {
  const host = makeHost()
  const service = makeService('coding')
  host.state.services[WORK_DIRECTION_SERVICE] = service
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  gate.registerTool(tool('t1'))
  assert.equal(gate.active(), true)
  service.silentSet('writing')
  assert.equal(gate.active(), false, 'active() 必须反映服务最新值')
  assert.equal(gate.direction(), 'writing')
  assert.equal(host.state.tools.size, 0, '重算发现翻转时必须真的注销工具')
  service.silentSet('coding')
  assert.equal(gate.active(), true)
  assert.equal(host.state.tools.size, 1)
  gate.close()
})

await check('注销/注册/守卫抛错彼此隔离：单个失败不影响其它条目', () => {
  // ① 首次工具注册失败：原样上抛（调用方记 degradations），不留残条目。
  const host = makeHost()
  host.state.failTool = name => name === 'bad'
  const capture = { info() {}, warn: message => host.state.logs.warn.push(String(message)), debug() {}, error() {} }
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: capture })
  assert.throws(() => gate.registerTool(tool('bad')), /register failed: bad/)
  assert.equal(gate.registerTool(tool('good1')), true)
  assert.equal(gate.registerTool(tool('good2')), true)
  assert.equal(host.state.tools.size, 2)
  assert.equal(gate.status().tools.total, 2, '失败的首次注册不留在表里')
  host.state.failTool = null

  // ② 守卫注册失败隔离：不抛，其它守卫照常注册；下次恢复时重试。
  let failedOnce = false
  let guardAttempts = 0
  host.state.failGuard = () => {
    guardAttempts += 1
    return guardAttempts === 2 && !failedOnce
  }
  assert.equal(gate.registerGuard(guardFn('g1')), true)
  assert.equal(gate.registerGuard(guardFn('g2')), false, '失败的守卫注册只返回 false，不抛')
  assert.equal(gate.registerGuard(guardFn('g3')), true)
  assert.equal(host.state.guards.length, 2, 'g1/g3 已注册，g2 失败不影响它们')
  assert.ok(host.state.logs.warn.some(line => line.includes('注册失败（已隔离')), '失败要留 warn')
  failedOnce = true

  // ③ 注销时的 disposer 抛错隔离：后面的条目照常注销。
  host.state.disposeThrows = name => name === 'good1'
  const service = makeService('coding')
  host.state.services[WORK_DIRECTION_SERVICE] = service
  gate.sync()
  assert.doesNotThrow(() => service.set('writing'))
  assert.equal(host.state.tools.has('good2'), false, 'good1 的 disposer 抛错不能阻断 good2 注销')
  assert.equal(host.state.tools.has('good1'), true, '抛错的那个 disposer 没完成移除（mock 行为）')
  assert.ok(host.state.logs.warn.some(line => line.includes('注销失败（已忽略）')), '注销失败要留 warn')
  host.state.disposeThrows = null

  // ④ 恢复：g2 重试成功；所有条目重新登记。
  service.set('coding')
  assert.equal(host.state.guards.length, 3, '恢复后三条守卫都在（含上次失败的 g2）')
  assert.equal(host.state.tools.has('good1'), true)
  assert.equal(host.state.tools.has('good2'), true)
  assert.equal(gate.status().tools.registered, 2)
  assert.equal(gate.status().guards.registered, 3)
  gate.close()
})

await check('ctx.effect 清理：close() 注销全部条目、退订并停止接受新注册', () => {
  const host = makeHost()
  const service = makeService('coding')
  host.state.services[WORK_DIRECTION_SERVICE] = service
  const gate = createWorkDirectionGate({ ctx: host.ctx, options: {}, log: quietLog })
  gate.registerTool(tool('t1'))
  gate.registerGuard(guardFn('g1'))
  assert.equal(host.state.tools.size, 1)
  assert.equal(host.state.guards.length, 1)
  assert.equal(host.listenerCount(WORK_DIRECTION_EVENT), 1)
  assert.equal(host.state.disposers.length, 1, '网关必须经 ctx.effect 注册清理')
  assert.equal(service.listenerCount(), 1)

  for (const dispose of [...host.state.disposers].reverse()) dispose()
  assert.equal(gate.status().closed, true)
  assert.equal(host.state.tools.size, 0)
  assert.equal(host.state.guards.length, 0)
  assert.equal(service.listenerCount(), 0)
  assert.equal(host.listenerCount(WORK_DIRECTION_EVENT), 0)
  assert.equal(gate.registerTool(tool('late')), false, 'close 之后不再注册')
  assert.equal(host.state.tools.size, 0)
  // 关闭后的事件/服务变化都不再改动注册面。
  service.set('writing')
  service.set('coding')
  assert.equal(host.state.tools.size, 0)
})

console.log('\n# 2. pre-step 工作方向门（isActive）')

const fakeSet = { dir: 'intent', missing: true, proposals: 0, byId: new Map(), active: [], records: [] }

await check('inactive：返回原 decision 不加消息，reader 全不调用、trace 不消费，用户消息照常记录', async () => {
  clearUserNotices()
  const calls = []
  const reader = label => async () => { calls.push(label); return `${label} line` }
  let active = false
  const handler = createPreStepHandler({
    intentSet: () => fakeSet,
    maxBytes: 4000,
    oncePerTurn: true,
    trace: { takeTurnChanges: () => { calls.push('trace'); return { files: [], total: 0, role: 'unmapped' } } },
    readDream: reader('dream'),
    readMemory: reader('memory'),
    readResident: reader('resident'),
    readHealth: reader('health'),
    readSkill: reader('skill'),
    readExtra: reader('extra'),
    readArchitecture: () => { calls.push('architecture'); return [] },
    isActive: () => active,
  })
  const base = { kind: 'continue', messages: [] }
  const payload = {
    agent: { session: { id: 'wd-inactive-session' } },
    turn: 1,
    step: 1,
    signal: { aborted: false },
    messages: [{ role: 'user', content: '帮我写一篇产品发布文案' }],
  }
  const decision = await handler(payload, async () => base)
  assert.equal(decision, base, 'inactive 时原样返回 decision（不新增消息）')
  assert.equal((decision.messages ?? []).length, 0)
  assert.equal(JSON.stringify(decision.messages ?? []).length, 2, '注入 0 字节（只有空数组）')
  assert.deepEqual(calls, [], 'inactive 时任何 reader / trace 都不得被调用')
  assert.deepEqual(peekUserNotices('wd-inactive-session'), ['帮我写一篇产品发布文案'], '用户消息照常记录（授权硬门用）')

  // 切回 active：同一会话下一轮恢复注入，reader 全部参与。
  active = true
  const injected = await handler({ ...payload, turn: 2 }, async () => ({ kind: 'continue', messages: [] }))
  const text = (injected.messages ?? []).map(m => (m.content ?? []).map(c => c.text ?? '').join('')).join('\n')
  assert.ok(text.includes('[引用规则]'), 'active 时必须恢复注入')
  assert.ok(calls.includes('resident') && calls.includes('dream') && calls.includes('memory'), `active 时 reader 应被调用：${calls}`)
  assert.ok(calls.includes('skills') || calls.includes('skill'), `readSkill 应被调用：${calls}`)
  assert.ok(calls.includes('trace'), 'active 时 trace 变更照常消费')
  clearUserNotices()
})

await check('不传 isActive 时行为与旧版一致（默认 active）；isActive 抛错时按 active 处理', async () => {
  const legacy = createPreStepHandler({
    intentSet: () => fakeSet,
    maxBytes: 4000,
    oncePerTurn: true,
    readResident: async () => '常驻行',
  })
  const payload = { agent: { session: { id: 'wd-legacy' } }, turn: 1, step: 1, signal: { aborted: false } }
  const legacyDecision = await legacy(payload, async () => ({ kind: 'continue', messages: [] }))
  assert.equal((legacyDecision.messages ?? []).length, 1, '未传 isActive 时照旧注入')

  const throwing = createPreStepHandler({
    intentSet: () => fakeSet,
    maxBytes: 4000,
    oncePerTurn: true,
    readResident: async () => '常驻行',
    isActive: () => { throw new Error('host broken') },
  })
  const decision = await throwing(
    { agent: { session: { id: 'wd-throw' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  assert.equal((decision.messages ?? []).length, 1, 'isActive 抛错时保持旧行为（照常注入），不静默停用')
})

console.log('\n# 3. 真实 apply() 级 smoke')

/** apply 级 mock ctx：register/guard 返回精确注销 disposer，维护 active 列表；ctx.get 读服务。 */
function makeApplyHost(services) {
  const state = { tools: new Map(), guards: [], logs: { info: [], warn: [], debug: [], error: [] }, disposers: [], listeners: [] }
  const ctx = {
    tools: {
      register(def) {
        state.tools.set(def.name, def)
        return () => { if (state.tools.get(def.name) === def) state.tools.delete(def.name) }
      },
      guard(fn) {
        state.guards.push(fn)
        return () => {
          const at = state.guards.indexOf(fn)
          if (at >= 0) state.guards.splice(at, 1)
        }
      },
    },
    on(event, handler) {
      state.listeners.push({ event, handler })
      return () => {
        const at = state.listeners.findIndex(entry => entry.event === event && entry.handler === handler)
        if (at >= 0) state.listeners.splice(at, 1)
      }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') state.disposers.push(dispose)
    },
    logger: {
      info: message => state.logs.info.push(String(message)),
      warn: message => state.logs.warn.push(String(message)),
      debug: message => state.logs.debug.push(String(message)),
      error: message => state.logs.error.push(String(message)),
    },
    get: name => services[name],
  }
  return { ctx, state, services }
}

const cleanupApply = host => {
  for (const dispose of [...host.state.disposers].reverse()) {
    try { dispose() } catch { /* 清理失败不能掩盖断言 */ }
  }
}

const decisionText = decision => (decision.messages ?? [])
  .map(message => (message.content ?? []).map(part => part.text ?? '').join(''))
  .join('\n')

const projectRoot = mkdtempSync(join(tmpdir(), 'coderef-work-direction-'))
const applyOptions = {
  projectRoot,
  intentDir: join(ROOT, 'intent'),
  kernelCwd: NO_KERNEL,
  dream: false,
  graph: false,
  governance: false,
  resident: false,
  memory: false,
  autoBaseline: false,
  // 注入相关性门（injectMode）与工作方向门是两件事：这里固定 always，
  // 让 pre-step 断言只反映工作方向门本身。
  injectMode: 'always',
}

await check('apply：方向 writing → 注册工具 0、守卫 0；切 coding 恢复到原数量；再往返仍一致', async () => {
  const service = makeService('writing')
  const host = makeApplyHost({ [WORK_DIRECTION_SERVICE]: service })
  const returned = await apply(host.ctx, { ...applyOptions, workDirection: 'coding' })
  assert.equal(returned, undefined, '有 ctx.get 的真实 Cordis 形状：apply 返回 void')

  assert.equal(host.state.tools.size, 0, 'writing 下 apply 后注册工具数必须为 0')
  assert.equal(host.state.guards.length, 0, 'writing 下 apply 后注册守卫数必须为 0')
  assert.equal(host.state.tools.size, 0, '没有任何代码路径绕过网关直接注册工具')
  assert.ok(host.state.logs.info.some(line => line.includes('CodeRef 已停用')), `停用应留 info 日志：${host.state.logs.info.join(' | ')}`)

  // writing 下 pre-step 注入 0 字节。
  const hookOf = () => host.state.listeners.find(entry => entry.event === 'agent/pre-step').handler
  const payload = {
    agent: { session: { id: 'wd-apply-session' } },
    turn: 1,
    step: 1,
    signal: { aborted: false },
    messages: [{ role: 'user', content: '写一段产品文案' }],
  }
  const silent = await hookOf()(payload, async () => ({ kind: 'continue', messages: [] }))
  assert.equal((silent.messages ?? []).length, 0, 'writing 下 pre-step 不得新增注入消息')
  assert.equal(decisionText(silent), '')

  // 切回 coding：工具与守卫恢复到与「无方向服务」时相同的数量。
  service.set('coding')
  const activeTools = [...host.state.tools.keys()]
  const activeGuards = host.state.guards.length
  assert.equal(activeGuards, 6, '默认配置：五道路径 guard + 链尾参数判据')
  for (const name of ['coderef_audit', 'coderef_metrics_report', 'coderef_metrics_snapshot', 'coderef_retrofit_sign', 'coderef_gov_confirm', 'coderef_canvas_annotate', 'coderef_asset_chain']) {
    assert.ok(host.state.tools.has(name), `恢复后应有工具 ${name}`)
  }
  assert.equal(activeTools.length, new Set(activeTools).size, '工具名不得重复')

  // 恢复后 pre-step 重新注入。
  const loud = await hookOf()({ ...payload, turn: 2 }, async () => ({ kind: 'continue', messages: [] }))
  assert.ok(decisionText(loud).includes('[引用规则]'), 'coding 下 pre-step 必须恢复注入')

  // 再写一次、再恢复：数量与名称集合都与首次一致（幂等）。
  service.set('writing')
  assert.equal(host.state.tools.size, 0)
  assert.equal(host.state.guards.length, 0)
  service.set('writing')
  assert.equal(host.state.tools.size, 0)
  service.set('coding')
  assert.deepEqual([...host.state.tools.keys()], activeTools, '第二次恢复的工具集合与顺序必须一致')
  assert.equal(host.state.guards.length, activeGuards, '第二次恢复的守卫数量必须一致')
  const silentAgain = await hookOf()({ ...payload, turn: 3 }, async () => ({ kind: 'continue', messages: [] }))
  assert.ok(decisionText(silentAgain).includes('[引用规则]'))

  cleanupApply(host)
  assert.equal(host.state.tools.size, 0, 'effect 清理后工具全部注销')
  assert.equal(host.state.guards.length, 0, 'effect 清理后守卫全部注销')
  assert.equal(service.listenerCount(), 0, 'effect 清理后退订 onChange')
})

await check('apply：无方向服务 + options.workDirection=writing 静态兜底 → 0 工具 0 守卫；无服务默认不打折', async () => {
  const staticHost = makeApplyHost({})
  await apply(staticHost.ctx, { ...applyOptions, workDirection: 'writing' })
  assert.equal(staticHost.state.tools.size, 0, '静态 writing 下不得注册工具')
  assert.equal(staticHost.state.guards.length, 0, '静态 writing 下不得注册守卫')
  cleanupApply(staticHost)

  const legacyHost = makeApplyHost({})
  await apply(legacyHost.ctx, applyOptions)
  const legacyToolCount = legacyHost.state.tools.size
  const legacyGuardCount = legacyHost.state.guards.length
  assert.ok(legacyToolCount > 0, '无服务且未配 workDirection 时必须与现行为一致（照常注册）')
  assert.equal(legacyGuardCount, 6)
  cleanupApply(legacyHost)

  // 与「服务报 coding」的数量完全一致：没有方向服务时行为零变化。
  const codingService = makeService('coding')
  const serviceHost = makeApplyHost({ [WORK_DIRECTION_SERVICE]: codingService })
  await apply(serviceHost.ctx, applyOptions)
  assert.equal(serviceHost.state.tools.size, legacyToolCount)
  assert.equal(serviceHost.state.guards.length, legacyGuardCount)
  cleanupApply(serviceHost)
})

await check('apply：服务在 apply 之后才出现（迟到的 writing 服务）→ 下一轮 pre-step 入口同步即停用', async () => {
  const host = makeApplyHost({})
  await apply(host.ctx, applyOptions)
  assert.ok(host.state.tools.size > 0, 'apply 时无服务：照常注册')
  const toolsBefore = host.state.tools.size
  const guardsBefore = host.state.guards.length

  // 宿主随后提供 writing 服务（apply 时它还不存在，onChange 也没订上）。
  const late = makeService('writing')
  host.services[WORK_DIRECTION_SERVICE] = late
  const hook = host.state.listeners.find(entry => entry.event === 'agent/pre-step').handler
  const silent = await hook(
    { agent: { session: { id: 'wd-late' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  assert.equal((silent.messages ?? []).length, 0, '迟到的 writing 服务：本轮 pre-step 即不得注入')
  assert.equal(host.state.tools.size, 0, '迟到的 writing 服务：本轮入口同步即注销全部工具')

  // 服务切回 coding：pre-step 入口同步恢复。
  late.silentSet('coding')
  const loud = await hook(
    { agent: { session: { id: 'wd-late' } }, turn: 2, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  assert.ok(decisionText(loud).includes('[引用规则]'))
  assert.equal(host.state.tools.size, toolsBefore, '恢复后的工具数量与 apply 时一致')
  assert.equal(host.state.guards.length, guardsBefore, '恢复后的守卫数量与 apply 时一致')
  cleanupApply(host)
})

await check('apply：方向停用时 autoAudit 关闭（自动审计不跑）', async () => {
  // 直接验证 index.js 里的接线：autoAuditOn 被工作方向门控。
  const source = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8')
  assert.match(source, /directionGate === null \|\| directionGate\.active\(\)/, 'autoAuditOn 必须受工作方向门控')
  // 6.7.1：isActive 改读 state（entry 已先 sync 过一次，避免每轮 sync 两次）。
  assert.match(source, /isActive: \(\) => directionGate\.status\(\)\.active/, 'pre-step handler 必须传入 isActive')
})

console.log(`\n${passed} checks passed\n`)
