/**
 * 真宿主加载回归（P0）：Cordis 0.3 的 ctx 是 inject 门控代理。
 *
 * 未在 `inject` 声明的服务，直接读属性会抛
 * `cannot get property 'version' without inject`，插件在 apply() 阶段就死，
 * 66 条工具一条都注册不上。这里用一个"严格代理"模拟该行为：除显式提供的
 * 宿主服务外，任何属性读取都抛同样的错。
 *
 * 同时锁住两件事：
 *   1. 没有 version 服务时 apply() 不抛、66 条工具照常注册；
 *   2. 宿主版本读不到只在该会话首次 pre-step 提示一次，不再每轮刷。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NO_KERNEL = join(ROOT, 'test-no-kernel')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/**
 * Cordis 0.3 风格的严格上下文。
 *
 * - `get(name)` / `reflect.get(name, false)` 是官方允许的无 inject 读取；
 * - 其余属性读取一律抛 "cannot get property ... without inject"。
 *
 * @param {{ services?: Record<string, any> }} [options]
 */
function strictContext({ services = {} } = {}) {
  const registered = []
  const guards = []
  const listeners = []
  const disposers = []
  const base = {
    tools: {
      guard: fn => { guards.push(fn) },
      register: def => { registered.push(def); return () => {} },
    },
    on: (event, handler) => { listeners.push({ event, handler }) },
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    get: name => services[name],
    reflect: {
      // required=true 时 Cordis 会抛；这里保留该语义，确保插件传 false。
      get: (name, required = true) => {
        if (Object.prototype.hasOwnProperty.call(services, name)) return services[name]
        if (required) throw new Error(`cannot get property '${name}' without inject`)
        return undefined
      },
    },
  }
  const ctx = new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol' || prop === 'then' || prop === 'toJSON'
        || prop === 'constructor' || prop === 'inspect') return undefined
      throw new Error(`cannot get property '${String(prop)}' without inject`)
    },
  })
  return { ctx, registered, guards, listeners, disposers }
}

function disposeAll(bag) {
  for (const dispose of [...bag.disposers].reverse()) {
    try { dispose() } catch { /* 清理失败不能掩盖断言 */ }
  }
}

const projectRoot = mkdtempSync(join(tmpdir(), 'coderef-activation-'))

console.log('\n# 严格 ctx：未 inject 的服务一律抛错')

await check('没有 version 服务时 apply() 不抛，插件成功激活', async () => {
  const bag = strictContext()
  await assert.doesNotReject(() => apply(bag.ctx, {
    projectRoot,
    intentDir: join(ROOT, 'intent'),
    kernelCwd: NO_KERNEL,
    dream: false,
    graph: false,
    governance: false,
    resident: false,
  }))
  assert.equal(bag.guards.length, 6, '五道路径/角色 guard + 链尾参数判据必须全部注册')
  // 60 条内核声明 + 5 条宿主侧工具（metrics×2 / retrofit_sign / gov_confirm / canvas_annotate）
  assert.equal(bag.registered.length, 66, `应有 66 条工具，实际 ${bag.registered.length}`)
  assert.ok(bag.registered.some(t => t.name === 'coderef_audit'), 'coderef_audit 必须恢复')
  assert.ok(bag.listeners.some(l => l.event === 'agent/pre-step'), 'pre-step 必须挂上')
  disposeAll(bag)
})

await check('读不到的宿主版本只在同一会话首次 pre-step 提示', async () => {
  const bag = strictContext()
  await apply(bag.ctx, {
    projectRoot,
    intentDir: join(ROOT, 'intent'),
    kernelCwd: NO_KERNEL,
    dream: false,
    graph: false,
    governance: false,
    resident: false,
  })
  const hook = bag.listeners.find(l => l.event === 'agent/pre-step').handler
  const run = turn => hook(
    { agent: { session: { id: 's1' } }, turn, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  const textOf = decision => (decision.messages ?? [])
    .map(m => (m.content ?? []).map(c => c.text ?? '').join(''))
    .join('\n')
  const first = textOf(await run(1))
  const second = textOf(await run(2))
  assert.match(first, /\[宿主\] 读不到宿主的版本/, '首次应提示')
  assert.doesNotMatch(second, /\[宿主\] 读不到宿主的版本/, '同会话第二轮不得重复')
  disposeAll(bag)
})

await check('宿主通过 version 服务注入版本时，不产生「读不到」提示', async () => {
  const bag = strictContext({ services: { version: '0.3.0-rc.1' } })
  await apply(bag.ctx, {
    projectRoot,
    intentDir: join(ROOT, 'intent'),
    kernelCwd: NO_KERNEL,
    dream: false,
    graph: false,
    governance: false,
    resident: false,
  })
  const hook = bag.listeners.find(l => l.event === 'agent/pre-step').handler
  const decision = await hook(
    { agent: { session: { id: 's2' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  const text = (decision.messages ?? [])
    .map(m => (m.content ?? []).map(c => c.text ?? '').join(''))
    .join('\n')
  assert.doesNotMatch(text, /\[宿主\]/)
  assert.equal(bag.registered.length, 66)
  disposeAll(bag)
})

await check('pre-step 的 readResident 接收 payload 并把 turn 传给 resident.summary', () => {
  // 真实宿主把 pre-step payload 传进来；readResident 漏掉参数会在运行时抛
  // ReferenceError，被 context 的 try/catch 吞成空串，常驻行永远不出现。
  const source = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8')
  assert.match(source, /readResident:\s*async\s*\(payload\)/)
  assert.match(source, /resident\?\.summary\?\.\(payload\?\.turn\)/)
})

console.log(`\n${passed} checks passed\n`)
