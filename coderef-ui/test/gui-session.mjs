/**
 * 可复现的会话夹具（6.4.3 的 5 个 UI 失败模式）。
 *
 * 不调模型、不启动宿主：按 dsh 0.3 的真实接缝把 Client 插件挂一次——
 * `apply(ctx)` 注册 toolview、注入 openFile，宿主侧用 `[data-step-process]`
 * 复刻工具组（含 `button[aria-expanded]`），右侧栏用 iframe 复刻 openResource。
 *
 * 断言的失败模式都是确定性的：
 *   1. 缺 COPY key 时按钮文案不能是 `card.inspect`；
 *   2. 卡片必须有「打开画布」，点开真的落到右栏 iframe；
 *   3. 切到「轨迹」再回来（卸载重挂）工具组要重新展开、卡片还在；
 *   4. 画布结果落地后侧栏列表自动重读，不需要手点「刷新」；
 *   5. 右栏 tab 的最小宽度规则真的注入了。
 *
 * 运行：node test/gui-session.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

// jsdom 必须先于 react-dom 就位：react-dom/client 在 import 期就会摸 window/document。
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div><div id="right"></div></body></html>', {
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
const { apply, ASSISTANT_CSS } = await import('../src/client/index.js')
const store = await import('../src/client/store.js')
const { CanvasList } = await import('../src/client/canvas-list.js')

after(() => {
  dom.window.close()
})

/** 与 coderef_canvas_board 的 render 同形状：路径 + 口径 + 计数 + 回放。 */
const TEXT = [
  '业务画布已生成：/proj/.coderef/canvas/boards.html',
  '打开方式：点这张卡片的「打开画布」，或在右侧「项目助理 → 画布」列表里点文件名打开。',
  '业务口径：人写的 .coderef/target_arch.json（板 = 角色，卡 = 业务动作）',
  '板 3 块 · 卡 9 张 · 板间方向 2 个 · 冲突 1 条',
  '内容指纹：abc123',
  '回放：3 步，3 步在标注卡上有落点，0 步未落点',
].join('\n')

const FILE = {
  file: 'boards.html',
  path: '/proj/.coderef/canvas/boards.html',
  mtime: Date.now(),
  size: 1024,
  parseOk: true,
  mode: 'declared',
  boards: 3,
  cards: 9,
  arrows: 2,
  conflicts: 1,
  fingerprint: 'abc123',
}

/** 把 apply(ctx) 需要的宿主面拼出来，并记录每次注册与打开。 */
function makeHost() {
  const slots = []
  const rightCalls = []
  const tabTypes = []
  const rightPane = document.getElementById('right')
  const ctx = {
    effect(fn) { fn() },
    slots: {
      inject(name, factory) {
        const registration = factory()
        if (registration !== undefined && registration !== null) slots.push({ name, ...registration })
      },
      register(registration, component) {
        return { ...registration, component }
      },
    },
    sidebarRightTabs: {
      register(spec) { tabTypes.push(spec); return () => {} },
    },
    sidebarRight: {
      openResource(url) {
        rightCalls.push(url)
        for (const old of rightPane.querySelectorAll('iframe')) old.remove()
        const frame = document.createElement('iframe')
        frame.src = url
        rightPane.appendChild(frame)
        return frame
      },
      openTab() {},
    },
    sessions: { binding() { return undefined } },
    logger: { warn() {} },
    get() { return undefined },
    remote: {},
  }
  apply(ctx)
  return { ctx, slots, rightCalls, tabTypes, rightPane }
}

/** 宿主工具组：默认折叠，点 header 才展开。 */
function Group({ collapsed, children }) {
  const [open, setOpen] = React.useState(!collapsed)
  return React.createElement('div', { 'data-step-process': '' },
    React.createElement('button', {
      type: 'button',
      'aria-expanded': open ? 'true' : 'false',
      onClick: () => setOpen(value => !value),
    }, '已调用工具'),
    React.createElement('div', null, children))
}

/** 挂载一次会话；返回 root 与状态读取口。 */
async function mount({ container, inject, card, collapsed = true }) {
  let inspected = 0
  let view = 'conversation'
  const props = {
    phase: 'result',
    block: { content: [{ type: 'text', text: TEXT }], isError: false },
    t: key => key,
    callId: 'call-canvas',
    inspect: () => { inspected += 1; view = 'trajectory' },
    ...inject,
  }
  const root = createRoot(container)
  await React.act(async () => {
    root.render(React.createElement(Group, { collapsed }, React.createElement(card, props)))
  })
  await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  return { root, stats: () => ({ inspected, view }) }
}

const canvasRegistration = slots => slots.find(item => item.key === 'coderef_canvas_board')

/** 文本匹配的按钮。 */
function buttonByText(scope, text) {
  return [...scope.querySelectorAll('button')].find(node => node.textContent.trim() === text)
}

/** 点击并让 React 跑完一次提交。 */
async function click(element) {
  await React.act(async () => {
    element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

/** 卸载也必须在 act 里：否则 React 会把测试期间的状态更新记成未包裹。 */
async function unmount(root) {
  await React.act(async () => { root.unmount() })
}

test('卡片可见、文案是「看依据」、两个入口都在', async () => {
  store.__reset()
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  assert.ok(registration, 'Client 没有注册 coderef_canvas_board 的 toolview')
  const inject = registration.inject('sess-gui')
  assert.equal(typeof inject.openFile, 'function', '画布卡必须拿到宿主 openFile')

  const container = document.createElement('div')
  document.body.appendChild(container)
  const { root, stats } = await mount({ container, inject, card: registration.component, collapsed: true })

  const group = container.querySelector('[data-step-process]')
  const header = group.querySelector('button[aria-expanded]')
  assert.equal(header.getAttribute('aria-expanded'), 'true', '含画布结果的工具组没有被展开，卡片看不见')

  const card = container.querySelector('[data-call-id="call-canvas"]')
  assert.ok(card, '画布卡不在 DOM 里（默认可见性失败）')
  const text = card.textContent
  assert.match(text, /这次的业务画布/)
  assert.match(text, /板 3 块 · 卡 9 张/)
  assert.doesNotMatch(text, /card\.inspect/, 'key 原文泄露到界面')
  assert.equal(buttonByText(card, '看依据')?.textContent, '看依据')
  assert.ok(buttonByText(card, '打开画布'), '缺少「打开画布」按钮')

  await click(buttonByText(card, '看依据'))
  assert.deepEqual(stats(), { inspected: 1, view: 'trajectory' })
  await unmount(root)
  container.remove()
})

test('「打开画布」走宿主 openFile，文件在右栏 iframe 打开', async () => {
  store.__reset()
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  const inject = registration.inject('sess-open')
  const container = document.createElement('div')
  document.body.appendChild(container)
  const { root } = await mount({ container, inject, card: registration.component })
  const card = container.querySelector('[data-call-id="call-canvas"]')

  await click(buttonByText(card, '打开画布'))
  await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })

  assert.equal(host.rightCalls.length, 1, '点「打开画布」没有调用宿主 openFile/openResource')
  // 会话地址的 id 段后接绝对路径：`/proj/...` 编码成 `//proj/...`，
  // dsh 的 parseFileAddress 会把它还原成绝对路径（单斜杠会变成工作区相对路径）。
  const expected = 'dsh-resource://file/session/sess-open//proj/.coderef/canvas/boards.html'
  assert.equal(host.rightCalls[0], expected)
  const frame = host.rightPane.querySelector('iframe')
  assert.ok(frame, '右栏没有出现 iframe')
  assert.equal(frame.getAttribute('src'), expected, 'iframe 打开的不是画布文件')
  await unmount(root)
  container.remove()
})

test('切到「轨迹」再回「对话」（卸载重挂）：工具组重新展开，卡片还在', async () => {
  store.__reset()
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  const inject = registration.inject('sess-switch')

  const first = document.createElement('div')
  document.body.appendChild(first)
  const mounted = await mount({ container: first, inject, card: registration.component, collapsed: true })
  const before = store.snapshotFor('sess-switch').at
  assert.ok(before > 0, '画布结果没有写 store，侧栏拿不到刷新信号')
  await unmount(mounted.root)
  first.remove()

  const second = document.createElement('div')
  document.body.appendChild(second)
  const again = await mount({ container: second, inject, card: registration.component, collapsed: true })
  const group = second.querySelector('[data-step-process]')
  assert.equal(group.querySelector('button[aria-expanded]').getAttribute('aria-expanded'), 'true',
    '切回对话后工具组又折叠了，画布卡消失')
  assert.ok(second.querySelector('[data-call-id="call-canvas"]'), '切回对话后画布卡不在 DOM 里')
  assert.ok(store.snapshotFor('sess-switch').at >= before, '快照时间戳回退')
  await unmount(again.root)
  second.remove()
})

test('画布结果落地后侧栏列表自动刷新，无需手点「刷新」', async () => {
  store.__reset()
  let generated = false
  let fetches = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    fetches += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, project: 'p', files: generated ? [FILE] : [] }),
    }
  }

  const sessionId = 'sess-list'
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  const inject = registration.inject(sessionId)

  /** 与 AssistantBody 相同的取数方式：快照变了就把新的 at 交给 CanvasList。 */
  function ListHost() {
    const snapshot = React.useSyncExternalStore(store.subscribe, () => store.snapshotFor(sessionId))
    return React.createElement(CanvasList, {
      sessionId,
      openFile: async () => ({ ok: true }),
      t: key => key,
      refreshToken: snapshot.at,
    })
  }

  const listContainer = document.createElement('div')
  document.body.appendChild(listContainer)
  const listRoot = createRoot(listContainer)
  await React.act(async () => { listRoot.render(React.createElement(ListHost)) })
  await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
  assert.match(listContainer.textContent, /还没有画布/, '首屏应先如实显示空列表')
  const afterMount = fetches
  assert.ok(afterMount >= 1)

  // 文件生成后，画布卡落地 → store 写一次 → 列表 effect 重跑。
  generated = true
  const cardContainer = document.createElement('div')
  document.body.appendChild(cardContainer)
  const mounted = await mount({ container: cardContainer, inject, card: registration.component })
  await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 40)) })

  assert.ok(fetches > afterMount, '画布结果落地后没有重新读列表（只靠 30 秒轮询）')
  assert.match(listContainer.textContent, /boards\.html/, '列表没有出现新生成的画布')
  assert.doesNotMatch(listContainer.textContent, /还没有画布/, '列表仍停在首屏旧态')

  await unmount(mounted.root)
  cardContainer.remove()
  await unmount(listRoot)
  listContainer.remove()
  globalThis.fetch = originalFetch
})

test('右栏 tab 最小宽度规则已注入，534px 下文件名不再被截成 boards.h…', () => {
  assert.match(ASSISTANT_CSS, /\[data-dockkit-strip\]\s*\[data-dockkit-tab\]\s*\{\s*min-width:128px\s*\}/)
})
