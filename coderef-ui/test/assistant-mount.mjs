/**
 * 侧栏助理面板挂载回归：面板一打开就把 Chromium 撑爆（OOM）的那个闭环。
 *
 * 真 GUI 上的现象：点「项目助理」后进程被内核杀掉，dmesg 里 anon-rss 7.6GB。
 * 根因不是渲染慢，是**渲染期做副作用**：
 *
 *   AssistantBody 渲染 → props.observe() → startObserving → 异步读配对表
 *   → publishTestEnv 写 store → 通知所有 listener → useSyncExternalStore 重渲染
 *   → 又调 props.observe() → 又读表 → 又写 store → …
 *
 * 这条链在微任务里转，每圈都新建快照、JSON.stringify 落 localStorage、重建整棵
 * 元素树，浏览器堆就一路涨到被 cgroup 杀掉。
 *
 * 本文件用 jsdom + react-dom 真挂载面板（不是把组件当纯函数调），把这条链量出来：
 *  - 渲染次数、observe 调用次数有上限（无上限就是 OOM 的那个循环）；
 *  - getSnapshot 返回的快照引用在两次写入之间是同一个（uSES 的硬要求）；
 *  - 订阅只有一份，重渲染不新增订阅。
 *
 * 运行：node test/assistant-mount.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

// jsdom 必须先于 react-dom 就位：react-dom/client 在 import 期就会摸 window/document。
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
})
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.Node = dom.window.Node
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { setElementFactory } = await import('../src/client/cards.js')
const { AssistantBody } = await import('../src/client/sidebar.js')
const store = await import('../src/client/store.js')

// 与 client 入口同一步：把宿主那一版 createElement 递给卡片层。
// 不递的话卡片层会退回 React 18 形状的描述符，React 19 直接判「老版本元素」。
setElementFactory(React.createElement)

after(() => {
  dom.window.close()
})

/**
 * 造一个与宿主等价的 assistant hook。
 *
 * 宿主（dsh-client-ui-renderer 的 bindSnapshotSelector）把 subscribe/getSnapshot
 * 各捕获一次成稳定闭包，再交给 useSyncExternalStoreWithSelector；这里用同样的形状，
 * 只是把每次调用记下来，便于断言「引用稳定 / 订阅不重复」。
 *
 * @param {string} sessionId
 * @param {object} stats 计数器
 */
function makeAssistantHook(sessionId, stats) {
  const subscribe = (listener) => {
    stats.subscribeCalls += 1
    stats.activeSubscriptions += 1
    const off = store.subscribe(listener)
    return () => {
      stats.activeSubscriptions -= 1
      off()
    }
  }
  const getSnapshot = () => {
    stats.getSnapshotCalls += 1
    const snapshot = store.snapshotFor(sessionId)
    stats.snapshots.add(snapshot)
    return snapshot
  }
  return function useAssistant(selector) {
    // 这个 hook 每次渲染恰好被调用一次 —— 用它数 AssistantBody 的渲染次数。
    stats.renders += 1
    return selector(React.useSyncExternalStore(subscribe, getSnapshot))
  }
}

/**
 * 挂载面板并等它安静下来。
 *
 * observe 复刻真实 startObserving 的关键形状：异步读一次配对表，然后写 store。
 * 观察次数设上限并在超限时熔断——否则复现用例会在微任务里转死，测试进程自己先挂。
 *
 * @param {{ unstableObserve?: boolean }} [options]
 */
async function mountPanel(options = {}) {
  const sessionId = `mount-${Math.random().toString(36).slice(2)}`
  store.__reset()
  const stats = {
    renders: 0,
    observeCalls: 0,
    subscribeCalls: 0,
    activeSubscriptions: 0,
    getSnapshotCalls: 0,
    snapshots: new Set(),
    runaway: false,
  }
  const useAssistant = makeAssistantHook(sessionId, stats)
  const makeObserve = () => () => {
    stats.observeCalls += 1
    if (stats.observeCalls > 20) {
      // 超过 20 次就停手：说明已经在「渲染→写 store→再渲染」的环里了。
      stats.runaway = true
      return
    }
    queueMicrotask(() => {
      store.publishTestEnv(sessionId, { ok: false, marks: {} })
    })
  }
  const props = {
    sessionId,
    useAssistant,
    askAssistant: async () => ({ ok: true }),
    t: key => key,
    observe: makeObserve(),
  }
  // 每个用例一个新容器：复用同一个容器会在 createRoot 处告警，也测不准挂载/卸载。
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await React.act(async () => {
    root.render(React.createElement(AssistantBody, props))
  })
  // 让 observe 里那次异步写库连同引发的重渲染跑完。
  await React.act(async () => {
    await new Promise(resolve => setTimeout(resolve, 30))
  })
  return { root, props, stats, sessionId, rerender: async next => {
    await React.act(async () => {
      root.render(React.createElement(AssistantBody, next))
    })
  } }
}

test('面板挂载：渲染与观察次数有上限，不会自己转成死循环', async () => {
  const { root, stats } = await mountPanel()
  root.unmount()

  // 熔断说明渲染期还在反复触发 observe —— 正是真 GUI 上把进程撑爆的闭环。
  assert.equal(stats.runaway, false, `observe 被调了 ${stats.observeCalls} 次，渲染期副作用没有收敛`)
  assert.ok(stats.observeCalls <= 1, `observe 应当只在挂载时启动一次，实际 ${stats.observeCalls} 次`)
  // 首渲染 + 配对表落库后的一次更新（含 React 的 entry/cleanup），给到 4 已经很宽松。
  assert.ok(stats.renders <= 4, `面板挂载渲染次数 ${stats.renders} 超出上限 4`)
})

test('快照引用稳定：没有新写入时 getSnapshot 返回同一个对象', async () => {
  const { root, stats, sessionId } = await mountPanel()
  const settled = store.snapshotFor(sessionId)
  const before = stats.getSnapshotCalls
  // 手动多读几次：引用必须不变，否则 uSES 会判定「一直在变」而无休止重渲染。
  const a = store.snapshotFor(sessionId)
  const b = store.snapshotFor(sessionId)
  assert.equal(a, settled)
  assert.equal(b, settled)
  assert.equal(store.snapshotFor(sessionId), settled)
  assert.equal(stats.getSnapshotCalls, before, '挂载稳定后不应再有额外渲染触发 getSnapshot')
  // EMPTY 兜底之外，一次写入只会产生一个新引用。
  assert.ok(stats.snapshots.size <= 2, `getSnapshot 返回了 ${stats.snapshots.size} 种引用，快照没有缓存`)
  root.unmount()
})

test('订阅不重复：重渲染不会新增订阅', async () => {
  const { root, stats, props, rerender } = await mountPanel()
  const afterMount = stats.subscribeCalls
  assert.equal(stats.activeSubscriptions, 1, `挂载后活跃订阅 ${stats.activeSubscriptions} 份，应当只有 1 份`)

  // 换一份 props（observe 换成新函数，模拟宿主没有缓存 inject 的最坏情况）再渲染两次。
  await rerender({ ...props, observe: () => {} })
  await rerender({ ...props, observe: () => {} })

  assert.equal(stats.subscribeCalls, afterMount, '重渲染重新订阅了 store')
  assert.equal(stats.activeSubscriptions, 1, `重渲染后活跃订阅 ${stats.activeSubscriptions} 份，应当仍是 1 份`)
  root.unmount()
})

test('同样的配对表重复写入不产生新快照、不通知订阅者', () => {
  store.__reset()
  const sessionId = 'repeat-marks'
  store.publishTestEnv(sessionId, { ok: false, marks: {} })
  const settled = store.snapshotFor(sessionId)
  let notified = 0
  const off = store.subscribe(() => { notified += 1 })
  store.publishTestEnv(sessionId, { ok: false, marks: {} })
  off()

  assert.equal(notified, 0, '内容没变的写入仍然通知了订阅者，会引发无意义的重渲染')
  assert.equal(store.snapshotFor(sessionId), settled, '内容没变的写入换掉了快照引用')
})

test('同样的四态注入重复写入不产生新快照、不通知订阅者', () => {
  store.__reset()
  const sessionId = 'repeat-states'
  const states = {
    audit: '常驻审计｜注意：40 条里 22 条要处理',
    report: '人话报告｜注意：看了 2 个文件，40 个地方能改进',
    governance: '屎山治理｜不适用：还没查过代码里的老问题',
    innovation: '创新传播｜正常：这项目整体挺整齐',
  }
  store.publishStates(sessionId, states)
  const settled = store.snapshotFor(sessionId)
  let notified = 0
  const off = store.subscribe(() => { notified += 1 })

  // 同一份注入再解析一次（store 自己补的 at 每次不同，也必须算「没变」）。
  store.publishStates(sessionId, { ...states })
  assert.equal(notified, 0, '四态没变仍然通知了订阅者')
  assert.equal(store.snapshotFor(sessionId), settled, '四态没变却换掉了快照引用')

  // 真变了要照常写、照常通知。
  store.publishStates(sessionId, { ...states, report: '人话报告｜正常：看了 2 个文件，没发现问题' })
  off()
  assert.equal(notified, 1, '四态变化没有通知订阅者')
  assert.notEqual(store.snapshotFor(sessionId), settled, '四态变化没有换快照引用')
  assert.equal(store.snapshotFor(sessionId).states.report, '人话报告｜正常：看了 2 个文件，没发现问题')
})
