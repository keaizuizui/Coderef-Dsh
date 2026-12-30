/**
 * 工作区上下文表（index.js workspaceContexts）的资源边界回归：
 *   - 有界：会话工作区再多也最多缓存 MAX_WORKSPACE_CONTEXTS(12) 套，最久未用的先淘汰；
 *   - 命中会刷新最近使用次序（LRU），不会把刚要用的上下文挤掉；
 *   - 键按 workspaceKey 归一：Windows 下仅大小写不同的 cwd 与配置根共用同一套上下文；
 *   - 卸载清理函数（ctx.effect 收集的 disposer）可安全调用，清空上下文表且不抛错。
 *
 * 运行：node test/workspace-contexts.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'
import { workspaceKey } from '../src/workspace-root.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NO_KERNEL = join(ROOT, 'test-no-kernel')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const base = mkdtempSync(join(tmpdir(), 'coderef-workspace-contexts-'))
const cleanup = []
process.on('exit', () => {
  for (const dispose of cleanup.reverse()) {
    try { dispose() } catch { /* 清理失败不掩盖断言 */ }
  }
  rmSync(base, { recursive: true, force: true })
})

const configRoot = join(base, 'config-root')
mkdirSync(configRoot, { recursive: true })
const workspaceDirs = {}
for (let i = 1; i <= 15; i += 1) {
  const dir = join(base, `ws-${i}`)
  mkdirSync(dir, { recursive: true })
  workspaceDirs[`s-${i}`] = dir
}

const sessionCwd = { ...workspaceDirs }
if (process.platform === 'win32') {
  // 同一目录的另一种大小写（盘符小写 + 路径大写混合）：Windows 上是同一个工作区。
  sessionCwd['s-case-config'] = configRoot.replace(/^([A-Za-z]):/, (m, drive) => `${drive.toLowerCase()}:`).toUpperCase()
  sessionCwd['s-case-ws3'] = workspaceKey(workspaceDirs['s-3']).toUpperCase()
}

function fakeHost() {
  const listeners = []
  const disposers = []
  const registered = []
  const ctx = {
    tools: { guard() {}, register: def => { registered.push(def); return () => {} } },
    on: (event, handler) => { listeners.push({ event, handler }) },
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    sessions: {
      get(id) {
        return typeof sessionCwd[id] === 'string' ? { header: { cwd: sessionCwd[id] } } : undefined
      },
    },
  }
  cleanup.push(() => { for (const dispose of [...disposers].reverse()) dispose() })
  return { ctx, listeners, disposers, registered }
}

const host = fakeHost()
const api = await apply(host.ctx, {
  projectRoot: configRoot,
  intentDir: join(ROOT, 'intent'),
  kernelCwd: NO_KERNEL,
  graph: false,
  resident: false,
  governance: false,
  autoBaseline: false,
  memory: false,
})

const preStep = host.listeners.find(entry => entry.event === 'agent/pre-step').handler
let turn = 0
const runTurn = async sessionId => {
  turn += 1
  const payload = { agent: { session: { id: sessionId } }, turn, step: 1, signal: { aborted: false } }
  return preStep(payload, async () => ({ kind: 'continue', messages: [] }))
}

await check('有界 LRU：14 个不同工作区只保留最近使用的 12 套，最旧的被淘汰', async () => {
  assert.ok(api?.workspaceContexts instanceof Map, '测试环境应暴露 workspaceContexts 供断言')
  const contexts = api.workspaceContexts
  for (let i = 1; i <= 12; i += 1) await runTurn(`s-${i}`)
  assert.equal(contexts.size, 12, '12 个工作区上下文都在上限内')
  for (let i = 1; i <= 12; i += 1) assert.ok(contexts.has(workspaceKey(workspaceDirs[`s-${i}`])), `s-${i} 的上下文应存在`)

  await runTurn('s-13')
  assert.equal(contexts.size, 12, '第 13 个不得把表撑到 13')
  assert.equal(contexts.has(workspaceKey(workspaceDirs['s-1'])), false, '最久未用的 s-1 被淘汰')
  assert.equal(contexts.has(workspaceKey(workspaceDirs['s-13'])), true)

  await runTurn('s-14')
  assert.equal(contexts.size, 12)
  assert.equal(contexts.has(workspaceKey(workspaceDirs['s-2'])), false, '接着淘汰 s-2')
  assert.equal(contexts.has(workspaceKey(workspaceDirs['s-14'])), true)

  // 命中会刷新最近使用次序：s-3 再用一次后，下一次新增应该淘汰 s-4 而不是 s-3。
  await runTurn('s-3')
  assert.equal(contexts.size, 12)
  await runTurn('s-15')
  assert.equal(contexts.size, 12)
  assert.equal(contexts.has(workspaceKey(workspaceDirs['s-3'])), true, '刚用过的 s-3 不应被淘汰（LRU 命中刷新）')
  assert.equal(contexts.has(workspaceKey(workspaceDirs['s-4'])), false, '应淘汰最久未用的 s-4')
  assert.equal(contexts.has(workspaceKey(workspaceDirs['s-15'])), true)
})

if (process.platform === 'win32') {
  await check('Windows 键归一：仅大小写不同的会话 cwd 与配置根共用同一套上下文', async () => {
    const contexts = api.workspaceContexts
    const sizeBefore = contexts.size
    const configKey = workspaceKey(configRoot)
    if (!contexts.has(configKey)) {
      await runTurn('s-case-config')
      assert.equal(contexts.has(configKey), true, '大小写不同的配置根应落到配置根那一套（而非另建一套键）')
      assert.equal(contexts.size, sizeBefore, '新建配置根那套会按 LRU 淘汰最旧的一套，表大小不超上限')
    }
    const sizeAfterFirst = contexts.size
    await runTurn('s-case-config')
    assert.equal(contexts.size, sizeAfterFirst, '同一配置根的大小写变体不再新建上下文')

    // 已存在的工作区用大写路径访问：命中同一套上下文，不新增也不淘汰
    await runTurn('s-3')
    const sizeWs = contexts.size
    await runTurn('s-case-ws3')
    assert.equal(contexts.size, sizeWs, '同一工作区的不同大小写写法必须命中同一个 key')
    assert.ok(contexts.has(workspaceKey(workspaceDirs['s-3'])))
  })
}

await check('卸载清理：ctx.effect 收集的 disposer 可安全调用，清空上下文表且不抛错', async () => {
  const contexts = api.workspaceContexts
  assert.ok(contexts.size > 0)
  assert.ok(host.disposers.length > 0, '应注册了生命周期清理函数')
  for (const dispose of [...host.disposers].reverse()) {
    assert.doesNotThrow(() => dispose())
  }
  assert.equal(contexts.size, 0, '卸载后上下文表被清空（探针 close 后不再残留）')
  // 重复调用清理函数也不应抛错（宿主可能重入 dispose）
  for (const dispose of host.disposers) assert.doesNotThrow(() => dispose())
})

// disposers 已在上面手动调用；exit 钩子再调一遍幂等。
console.log(`\n${passed} checks passed`)
