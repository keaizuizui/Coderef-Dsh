/**
 * 可复现的会话夹具（dsh 0.3 折叠行为下的画布卡可发现性）。
 *
 * 不调模型、不启动宿主：按 dsh 0.3 的真实接缝把 Client 插件挂一次——
 * `apply(ctx)` 注册 toolview、注入 openFile；宿主侧按 `ChatGroupSeat` /
 * `ChatNodeSeat` / `TurnProcessNodeView` 的形状复刻折叠：
 *   - 回合头：`[data-chat-flow-kind="turn-process"] > button[data-turn-process]`
 *     （「已完成，用时 N 秒」，回合结束后才渲染）；
 *   - 回合/节点行：`hidden="until-found"` + 元素上的 `beforematch` reveal；
 *   - 工具组：`button[aria-expanded]` + 组体自己的 `hidden`。
 * 只点 header 不会解除第一层，这正是旧版 `header.click()` 在真 GUI 上
 * 「看起来点了、卡片仍不可见」的原因。
 *
 * 另有两条不依赖 React 的确定性用例：`revealCard` 必须派发完整
 * pointerdown/mousedown/mouseup/click 序列，并在每层后重新检查可见性；
 * 宿主拒绝 reveal 时必须有限次退出，不无限重试。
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
const { CanvasCard, isCardVisible, revealCard, mountTurnBadge } = await import('../src/client/canvas-tab.js')

after(() => {
  dom.window.close()
})

/** 与 coderef_canvas_board 的 render 同形状：路径 + 口径 + 计数 + 回放。 */
const TEXT = [
  '业务画布已生成：/proj/.coderef/canvas/boards.html',
  '打开方式：点这张卡片的「打开画布」，或在右侧「项目审计官 → 画布」列表里点文件名打开。',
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

/**
 * dsh 0.3 的可折叠行：`hidden="until-found"`，元素自己监听 beforematch 展开。
 * `reveal` 由调用方给（回合行给外层展开，组体给 setOpen(true)）。
 */
function FoldRow({ folded, reveal, attrs = {}, children }) {
  const ref = React.useRef(null)
  const revealRef = React.useRef(reveal)
  revealRef.current = reveal
  React.useEffect(() => {
    const node = ref.current
    if (node === null) return undefined
    if (folded) node.setAttribute('hidden', 'until-found')
    else node.removeAttribute('hidden')
    return undefined
  }, [folded])
  React.useEffect(() => {
    const node = ref.current
    if (node === null) return undefined
    const onReveal = () => { if (typeof revealRef.current === 'function') revealRef.current() }
    node.addEventListener('beforematch', onReveal)
    return () => node.removeEventListener('beforematch', onReveal)
  }, [])
  return React.createElement('div', { ref, ...attrs }, children)
}

/**
 * 宿主两层折叠的最小复刻（按 0.3 真实 DOM 形状）：
 *
 *   [data-slot="conversation.chat.flow"]
 *     └─ div[data-chat-turn][data-chat-flow-kind="turn-process"]   回合头
 *          └─ button[data-turn-process][aria-expanded]「已完成，用时 2 秒」
 *     └─ div[data-chat-turn][data-turn-process-member][hidden=until-found]  节点行
 *          └─ div[data-step-process]  工具组
 *               ├─ button[aria-expanded]「已调用工具」
 *               └─ div[data-step-process-body][hidden=until-found]
 *                    └─ [data-step-process-content] → 卡片
 *
 * 回合头只在回合结束后出现（宿主 status !== 'closed' 时它不渲染），
 * 所以夹具用 `showHeader` 控制它出现时机，锁定「卡片先挂上、头部后到」。
 */
function Turn({ folded, showHeader = true, turnId = 'turn-1', children }) {
  const [open, setOpen] = React.useState(!folded)
  return React.createElement(React.Fragment, null,
    showHeader
      ? React.createElement('div', {
        'data-chat-turn': turnId,
        'data-chat-flow-kind': 'turn-process',
      }, React.createElement('button', {
        type: 'button',
        'data-turn-process': '',
        'aria-expanded': open ? 'true' : 'false',
        onClick: () => setOpen(value => !value),
      }, '已完成，用时 2 秒'))
      : null,
    React.createElement(FoldRow, {
      folded: !open,
      reveal: () => setOpen(true),
      attrs: {
        'data-chat-turn': turnId,
        'data-chat-flow-kind': 'tool',
        'data-turn-process-member': '',
        'data-turn-process-hidden': !open ? '' : undefined,
      },
    }, React.createElement(Group, { collapsed: true }, children)))
}

function Group({ collapsed, children }) {
  const [open, setOpen] = React.useState(!collapsed)
  return React.createElement('div', { 'data-step-process': '' },
    React.createElement('button', {
      type: 'button',
      'aria-expanded': open ? 'true' : 'false',
      'aria-controls': 'group-body',
      onClick: () => setOpen(value => !value),
    }, '已调用工具'),
    React.createElement(FoldRow, {
      folded: !open,
      reveal: () => setOpen(true),
      attrs: { id: 'group-body', 'data-step-process-body': '' },
    }, React.createElement('div', { 'data-step-process-content': '' }, children)))
}

/**
 * 条件等待：反复让 React 跑一次提交，直到断言条件成立或超时。
 * 不用「固定 sleep + 加重试」：条件本身就是 DOM/状态事实，超时即失败。
 */
async function waitFor(predicate, { timeout = 3000, step = 5 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    if (predicate()) return true
    if (Date.now() >= deadline) return false
    await React.act(async () => { await new Promise(resolve => setTimeout(resolve, step)) })
  }
}

/** 挂载一次会话；等到画布卡真正可见（而不是等固定 400ms）。 */
async function mount({ container, inject, card, collapsed = true, folded = true, text = TEXT, showHeader = true }) {
  let inspected = 0
  let view = 'conversation'
  const props = {
    phase: 'result',
    block: { content: [{ type: 'text', text }], isError: false },
    t: key => key,
    callId: 'call-canvas',
    inspect: () => { inspected += 1; view = 'trajectory' },
    ...inject,
  }
  const root = createRoot(container)
  const render = (headerVisible = showHeader) => React.createElement('div', { 'data-slot': 'conversation.chat.flow' },
    React.createElement(Turn, { collapsed, folded, showHeader: headerVisible },
      React.createElement(card, props)))
  await React.act(async () => {
    root.render(render())
  })
  // 逐层展开是异步的：等卡片真的脱离所有 hidden 层，而不是猜一个时长。
  // 卸载重挂/二次内容未变化以前偶发 6~7/8，就是固定 400ms 偶尔跑输提交。
  const visible = await waitFor(() => {
    const node = container.querySelector('[data-call-id="call-canvas"]')
    return node !== null && isCardVisible(node)
  })
  assert.ok(visible, '画布卡在超时前没有变为可见（逐层展开未完成）')
  return { root, stats: () => ({ inspected, view }), rerender: (headerVisible = showHeader) => { root.render(render(headerVisible)) } }
}

const canvasRegistration = slots => slots.find(item => item.key === 'coderef_canvas_board')

/** 文本匹配的按钮。 */
function buttonByText(scope, text) {
  return [...scope.querySelectorAll('button')].find(node => node.textContent.trim() === text)
}

/** 点击并让 React 跑完一次提交；随后等调用方给出的 DOM/状态条件成立。 */
async function click(element, settled = () => true) {
  await React.act(async () => {
    element.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  if (settled()) return true
  return waitFor(settled)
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
  assert.equal(group.hasAttribute('hidden'), false, '回合行仍然 hidden=until-found，卡片被盖住')
  assert.equal(container.querySelector('[data-turn-process-member]').hasAttribute('hidden'), false,
    '节点行仍然 hidden=until-found，卡片被盖住')

  const card = container.querySelector('[data-call-id="call-canvas"]')
  assert.ok(card, '画布卡不在 DOM 里（默认可见性失败）')
  assert.equal(isCardVisible(card), true, '逐层展开后卡片仍然不可见')
  const text = card.textContent
  assert.match(text, /这次的业务画布/)
  assert.match(text, /板 3 块 · 卡 9 张/)
  assert.doesNotMatch(text, /card\.inspect/, 'key 原文泄露到界面')
  assert.equal(buttonByText(card, '看依据')?.textContent, '看依据')
  assert.ok(buttonByText(card, '打开画布'), '缺少「打开画布」按钮')

  await click(buttonByText(card, '看依据'), () => stats().inspected === 1)
  assert.deepEqual(stats(), { inspected: 1, view: 'trajectory' })
  await unmount(root)
  container.remove()
})

test('第二次「内容未变化」：卡片仍可见、仍有「打开画布」', async () => {
  store.__reset()
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  const inject = registration.inject('sess-unchanged')
  const unchanged = TEXT.replace(
    '业务画布已生成：/proj/.coderef/canvas/boards.html',
    '业务画布内容未变化，本次未重写（沿用已有产物）：/proj/.coderef/canvas/boards.html',
  )
  const container = document.createElement('div')
  document.body.appendChild(container)
  const { root } = await mount({ container, inject, card: registration.component, text: unchanged })
  const card = container.querySelector('[data-call-id="call-canvas"]')
  assert.equal(isCardVisible(card), true)
  assert.match(card.textContent, /内容未变化/)
  assert.ok(buttonByText(card, '打开画布'), '「内容未变化」丢了「打开画布」')
  await unmount(root)
  container.remove()
})

test('真没有路径：不画「打开画布」，也不写「点下方打开画布」', async () => {
  store.__reset()
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  const inject = registration.inject('sess-nopath')
  const noPath = TEXT.replace(
    '业务画布已生成：/proj/.coderef/canvas/boards.html',
    '业务画布内容未变化，本次未重写（沿用已有产物）：（内核未回产物路径）',
  )
  const container = document.createElement('div')
  document.body.appendChild(container)
  const { root } = await mount({ container, inject, card: registration.component, text: noPath })
  const card = container.querySelector('[data-call-id="call-canvas"]')
  assert.equal(buttonByText(card, '打开画布'), undefined, '没有路径却画了「打开画布」')
  assert.doesNotMatch(card.textContent, /点下方「打开画布」/, '正文指向一个不存在的按钮')
  assert.match(card.textContent, /项目审计官 → 画布/, '侧栏常驻入口必须写明')
  await unmount(root)
  container.remove()
})

test('revealCard 派发完整指针序列，每层后重新检查可见性', async () => {
  // 三层折叠：两个 hidden=until-found + 一个只认 pointerdown 的 aria-expanded 控件。
  // 旧实现用 header.click()：pointerdown-only 控件不动，且 hidden 层也不会解除。
  const host = document.createElement('div')
  host.innerHTML = `
    <div data-step-process hidden="until-found">
      <button type="button" aria-expanded="false" aria-controls="b1" id="cta">展开</button>
      <div id="b1" hidden="until-found">
        <div data-turn-process-member hidden="until-found">
          <div id="card">canvas</div>
        </div>
      </div>
    </div>`
  document.body.appendChild(host)
  const steps = []
  let expanded = false
  const cta = host.querySelector('#cta')
  const body = host.querySelector('#b1')
  const card = host.querySelector('#card')
  const turn = host.querySelector('[data-turn-process-member]')
  const outer = host.querySelector('[data-step-process]')
  for (const [element, name] of [[outer, 'outer'], [turn, 'turn']]) {
    element.addEventListener('beforematch', () => {
      steps.push(`${name}:beforematch`)
      element.removeAttribute('hidden')
    })
  }
  cta.addEventListener('pointerdown', () => {
    steps.push('cta:pointerdown')
    expanded = true
    cta.setAttribute('aria-expanded', 'true')
    body.removeAttribute('hidden')
  })
  const visible = await revealCard(card, { wait: async () => {} })
  assert.equal(visible, true)
  assert.equal(isCardVisible(card), true)
  assert.deepEqual(steps, ['turn:beforematch', 'outer:beforematch', 'cta:pointerdown'],
    '必须从卡片往上逐层处理：先解 hidden 层，再用完整指针序列点展开控件')
  assert.equal(expanded, true)

  // 宿主拒绝 reveal（没有 beforematch 监听、点击也不动）：有限次退出，不无限重试。
  const stuck = document.createElement('div')
  stuck.innerHTML = '<div data-step-process hidden="until-found"><div id="x">x</div></div>'
  document.body.appendChild(stuck)
  let dispatches = 0
  stuck.querySelector('[data-step-process]').addEventListener('beforematch', () => { dispatches += 1 })
  const visibleStuck = await revealCard(stuck.querySelector('#x'), {
    wait: async () => {}, maxLayers: 4,
  })
  assert.equal(visibleStuck, false)
  assert.equal(dispatches, 1, '同一层只尝试一次，不无限抢')
  host.remove()
  stuck.remove()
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

  await click(buttonByText(card, '打开画布'),
    () => host.rightPane.querySelector('iframe') !== null)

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

test('回合头出现「画布」入口：点击展开该回合并在右栏打开', async () => {
  store.__reset()
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  const inject = registration.inject('sess-badge')
  const container = document.createElement('div')
  document.body.appendChild(container)
  const { root } = await mount({ container, inject, card: registration.component, folded: true })

  const headerRow = container.querySelector('[data-chat-flow-kind="turn-process"]')
  const header = headerRow.querySelector('button[data-turn-process]')
  const badge = header.querySelector('[data-canvas-badge]')
  assert.ok(badge, '有画布路径的回合头没有「画布」徽标')
  assert.equal(badge.textContent, '画布')
  assert.equal(badge.getAttribute('data-canvas-path'), '/proj/.coderef/canvas/boards.html',
    '徽标路径必须与卡片同一数据源')
  assert.equal(header.textContent.includes('已完成，用时'), true, '徽标应在回合头那一行')

  // 回合结束宿主又把这一层折叠回去：徽标仍在头部可见，卡片被盖住。
  await click(header, () => header.getAttribute('aria-expanded') === 'false')
  assert.equal(isCardVisible(container.querySelector('[data-call-id="call-canvas"]')), false,
    '回合折叠后卡片应不可见，此时才有必要用徽标')

  // 点徽标：展开该回合 + 右栏打开画布，一次完成。
  await click(badge, () => header.getAttribute('aria-expanded') === 'true'
    && host.rightPane.querySelector('iframe') !== null)
  assert.equal(header.getAttribute('aria-expanded'), 'true', '点徽标没有展开该回合')
  assert.equal(isCardVisible(container.querySelector('[data-call-id="call-canvas"]')), true,
    '点徽标展开回合后卡片应恢复可见')
  assert.equal(host.rightCalls.length, 1, '点徽标没有调用宿主 openFile/openResource')
  assert.equal(host.rightCalls[0],
    'dsh-resource://file/session/sess-badge//proj/.coderef/canvas/boards.html')
  assert.equal(host.rightPane.querySelector('iframe')?.getAttribute('src'), host.rightCalls[0],
    '右栏打开的不是画布文件')

  await unmount(root)
  container.remove()
})

test('没有画布路径：回合头不出现徽标（不伪造入口）', async () => {
  store.__reset()
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  const inject = registration.inject('sess-nobadge')
  const noPath = TEXT.replace(
    '业务画布已生成：/proj/.coderef/canvas/boards.html',
    '业务画布内容未变化，本次未重写（沿用已有产物）：（内核未回产物路径）',
  )
  const container = document.createElement('div')
  document.body.appendChild(container)
  const { root } = await mount({ container, inject, card: registration.component, text: noPath })
  assert.equal(container.querySelector('[data-canvas-badge]'), null, '没有路径却挂了「画布」徽标')
  assert.ok(container.querySelector('button[data-turn-process]'), '夹具里回合头本身应在')
  await unmount(root)
  container.remove()
})

test('只有含画布结果的回合有徽标，相邻回合头部干净', async () => {
  store.__reset()
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  const inject = registration.inject('sess-two-turns')
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const props = {
    phase: 'result',
    block: { content: [{ type: 'text', text: TEXT }], isError: false },
    t: key => key,
    callId: 'call-canvas',
    ...inject,
  }
  await React.act(async () => {
    root.render(React.createElement('div', { 'data-slot': 'conversation.chat.flow' },
      React.createElement(Turn, { folded: true, turnId: 'turn-a' }, React.createElement(CanvasCard, props)),
      React.createElement(Turn, { folded: true, turnId: 'turn-b' },
        React.createElement('div', { className: 'plain-tool' }, '普通工具'))))
  })
  assert.ok(await waitFor(() => container.querySelector('[data-canvas-badge]') !== null),
    '含画布结果的回合没有出现徽标')
  const rows = [...container.querySelectorAll('[data-chat-flow-kind="turn-process"]')]
  assert.equal(rows.length, 2)
  const withBadge = rows.filter(row => row.querySelector('[data-canvas-badge]') !== null)
  assert.equal(withBadge.length, 1, '徽标串到了没有画布的回合')
  assert.equal(withBadge[0].getAttribute('data-chat-turn'), 'turn-a')
  await unmount(root)
  container.remove()
})

test('回合头比卡片晚出现：头部渲染后徽标自动挂上', async () => {
  store.__reset()
  const host = makeHost()
  const registration = canvasRegistration(host.slots)
  const inject = registration.inject('sess-late-header')
  const container = document.createElement('div')
  document.body.appendChild(container)
  const { root, rerender } = await mount({
    container, inject, card: registration.component, folded: true, showHeader: false,
  })
  assert.equal(container.querySelector('[data-canvas-badge]'), null, '回合头还没出现就挂了徽标')
  await React.act(async () => { rerender(true) })
  const badge = await waitFor(() => {
    const found = container.querySelector('[data-canvas-badge]')
    return found !== null
  })
  assert.equal(badge, true, '回合头出现后徽标没有挂上')
  await unmount(root)
  container.remove()
})

test('宿主结构不认识时降级：不挂徽标、不抛错', () => {
  const container = document.createElement('div')
  container.innerHTML = '<div id="card">canvas</div>'
  document.body.appendChild(container)
  const cleanup = mountTurnBadge(container.querySelector('#card'), {
    path: '/proj/.coderef/canvas/boards.html',
    openFile: async () => ({ ok: true }),
    label: '画布',
  })
  assert.equal(typeof cleanup, 'function')
  assert.equal(container.querySelector('[data-canvas-badge]'), null)
  cleanup()
  // 没有路径时同样什么都不做。
  const noop = mountTurnBadge(container.querySelector('#card'), { path: '', openFile: async () => ({ ok: true }), label: '画布' })
  assert.equal(typeof noop, 'function')
  container.remove()
})

test('同一回合两张画布卡共用一个徽标，最后一张卸载才摘掉', () => {
  const host = document.createElement('div')
  host.innerHTML = `
    <div data-slot="conversation.chat.flow">
      <div data-chat-turn="turn-1" data-chat-flow-kind="turn-process">
        <button type="button" data-turn-process aria-expanded="false">已完成，用时 2 秒</button>
      </div>
      <div data-chat-turn="turn-1" data-turn-process-member>
        <div id="card-a">canvas a</div>
        <div id="card-b">canvas b</div>
      </div>
    </div>`
  document.body.appendChild(host)
  const options = {
    path: '/proj/.coderef/canvas/boards.html',
    openFile: async () => ({ ok: true }),
    label: '画布',
  }
  const releaseA = mountTurnBadge(host.querySelector('#card-a'), options)
  const releaseB = mountTurnBadge(host.querySelector('#card-b'), options)
  assert.equal(host.querySelectorAll('[data-canvas-badge]').length, 1, '同一回合挂了多枚徽标')
  releaseA()
  assert.equal(host.querySelectorAll('[data-canvas-badge]').length, 1, '还有一张卡在，徽标不应提前消失')
  releaseB()
  assert.equal(host.querySelectorAll('[data-canvas-badge]').length, 0, '卡片都卸载了徽标还在')
  host.remove()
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
  assert.equal(isCardVisible(second.querySelector('[data-call-id="call-canvas"]')), true,
    '切回对话后卡片仍被 hidden 层盖住')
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
  assert.ok(await waitFor(() => /还没有画布/.test(listContainer.textContent), { timeout: 1500 }),
    '首屏应先如实显示空列表')
  const afterMount = fetches
  assert.ok(afterMount >= 1)

  // 文件生成后，画布卡落地 → store 写一次 → 列表 effect 重跑。
  generated = true
  const cardContainer = document.createElement('div')
  document.body.appendChild(cardContainer)
  const mounted = await mount({ container: cardContainer, inject, card: registration.component })
  assert.ok(await waitFor(() => fetches > afterMount
    && /boards\.html/.test(listContainer.textContent)), '画布结果落地后没有重新读列表（只靠 30 秒轮询）')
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
