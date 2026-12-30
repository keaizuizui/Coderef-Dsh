/**
 * 侧栏「成果」页签回归：真实产物入口 + 口径/状态/覆盖徽章 + 边界说明卡。
 *
 * 纪律（与 canvas-list 一致）：
 *   - 界面只展示接口真实返回的条目/数量/路径，不编造；
 *   - 读失败 / 404 / ok:false / 网络错误 → 说「读不到成果清单（不是没有成果）」并给重试；
 *   - 未生成（missing）卡片仍保留标题、状态与 action，不隐藏、不显示不存在路径；
 *   - 三类 action 分别调用 openFile / askAssistant / onSwitchTab；无回调安全降级；
 *   - 边界说明四段文案始终在页签底部。
 *
 * 用 jsdom + react-dom 真挂载 ArtifactsTab 与 AssistantBody。
 * 运行：node test/artifacts-tab.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

// pretendToBeVisual：jsdom 默认 visibilityState='prerender'（document.hidden=true），
// 真实浏览器可见页签是 visible，组件在隐藏时不轮询，所以测试环境要按「页面可见」起。
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.Node = dom.window.Node
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const originalFetch = globalThis.fetch
const originalEventSource = globalThis.EventSource
globalThis.EventSource = undefined

// 所有 fetch 都走这个可控分发器：默认按 URL 区分成果/画布路由。
let artifactsResponse = null
let fetchCalls = []
const jsonResponse = body => ({ ok: true, status: 200, json: async () => body })
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), init })
  const target = String(url)
  if (target.includes('/plugin/coderef/artifacts')) {
    if (typeof artifactsResponse === 'function') return artifactsResponse(url, init)
    return artifactsResponse
  }
  if (target.includes('/plugin/coderef/canvases')) {
    return jsonResponse({ ok: true, project: 'p', files: [] })
  }
  return { ok: false, status: 404, json: async () => ({ ok: false, error: 'not found' }) }
}

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { setElementFactory, formatWhen } = await import('../src/client/cards.js')
const {
  ARTIFACTS_ROUTE, ArtifactsTab, fetchArtifacts, normalizeArtifacts, renderArtifacts,
} = await import('../src/client/artifacts-tab.js')
const { AssistantBody } = await import('../src/client/sidebar.js')
const store = await import('../src/client/store.js')

setElementFactory(React.createElement)

after(() => {
  globalThis.fetch = originalFetch
  globalThis.EventSource = originalEventSource
  dom.window.close()
})

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const NOW = Date.now()
const T = key => key

const FIXTURES = [
  {
    id: 'plain-report',
    title: '人话报告',
    summary: '四类人话报告已生成，结论可复查',
    status: 'ready',
    source: 'deterministic',
    coverage: 'full',
    updatedAt: NOW - 60_000,
    path: 'D:/proj/.coderef/report/plain/index.html',
    relativePath: '.coderef/report/plain/index.html',
    meta: [{ label: '格式', value: 'HTML' }, { label: '页数', value: '4' }],
    items: [
      { label: '架构', value: 'arch.html', path: 'D:/proj/.coderef/report/plain/arch.html', status: '已生成' },
      { label: '流程', value: '见报告正文' },
    ],
    actions: [{ label: '打开人话报告', type: 'open', path: 'D:/proj/.coderef/report/plain/index.html' }],
  },
  {
    id: 'wiki',
    title: '项目 Wiki',
    summary: '部分页面还是草稿',
    status: 'partial',
    source: 'model',
    coverage: 'partial',
    updatedAt: null,
    relativePath: 'docs/wiki/WIKI_INDEX.md',
    actions: [{ label: '更新 Wiki', type: 'ask', prompt: '请为这个项目更新 Wiki（coderef_docs）' }],
  },
  {
    id: 'intent',
    title: '意图规则',
    summary: '人写规则待确认',
    status: 'draft',
    source: 'human',
    coverage: 'none',
    updatedAt: NOW - 1000,
    actions: [],
  },
  {
    id: 'canvas',
    title: '业务画布',
    summary: '还没生成过画布',
    status: 'missing',
    source: 'injected',
    coverage: 'none',
    updatedAt: null,
    actions: [
      { label: '去画布页签', type: 'tab', target: 'canvas' },
      { label: '让助理画一张业务画布', type: 'ask', prompt: '请为这个项目画一张业务画布（coderef_canvas_board）' },
    ],
  },
]

const FULL = {
  ok: true,
  project: 'p',
  rootSource: 'session',
  generatedAt: NOW,
  counts: { ready: 1, partial: 1, draft: 1, missing: 1, total: 4 },
  artifacts: FIXTURES,
}

/** 挂载 ArtifactsTab（真实组件），等异步 effect 落定。 */
async function mountTab(props = {}, options = {}) {
  const wrapper = document.createElement('div')
  if (options.panel === true) wrapper.className = 'coderef-assistant__panel'
  if (options.panel === true && options.hidden !== false) wrapper.setAttribute('hidden', '')
  else if (options.hidden === true) wrapper.setAttribute('hidden', '')
  document.body.appendChild(wrapper)
  const container = document.createElement('div')
  wrapper.appendChild(container)
  const root = createRoot(container)
  const merged = { sessionId: 's-art-1', t: T, ...props }
  await React.act(async () => {
    root.render(React.createElement(ArtifactsTab, merged))
  })
  if (options.wait !== false) await React.act(async () => { await sleep(25) })
  return {
    container,
    wrapper,
    unmount: async () => {
      await React.act(async () => { root.unmount() })
      wrapper.remove()
    },
  }
}

async function click(node) {
  assert.ok(node, '要点击的元素不存在')
  await React.act(async () => {
    node.click()
    await sleep(10)
  })
}

const cardsOf = container => [...container.querySelectorAll('.coderef-artifacts__card')]
const cardOf = (container, id) => container.querySelector(`.coderef-artifacts__card[data-artifact-id="${id}"]`)
const badgeOf = (card, kind) => card.querySelector(`.coderef-artifacts__badge[data-kind="${kind}"]`)

// ── 1. 纯函数：fetch / normalize ─────────────────────────────────────────────

test('fetchArtifacts：URL 带 ?session=；成功返回真实清单与 counts', async () => {
  let seen = ''
  const result = await fetchArtifacts(async (url) => {
    seen = String(url)
    return jsonResponse(FULL)
  }, 's-42')
  assert.equal(seen, `${ARTIFACTS_ROUTE}?session=s-42`)
  assert.equal(result.ok, true)
  assert.equal(result.project, 'p')
  assert.equal(result.rootSource, 'session')
  assert.equal(result.artifacts.length, 4)
  assert.deepEqual(result.counts, { ready: 1, partial: 1, draft: 1, missing: 1, total: 4 })
  assert.equal(result.artifacts[0].meta.length, 2)
  assert.equal(result.artifacts[0].items[0].path, 'D:/proj/.coderef/report/plain/arch.html')

  // 没有会话 id 时不拼查询串
  let bare = ''
  await fetchArtifacts(async (url) => {
    bare = String(url)
    return jsonResponse({ ...FULL, artifacts: [] })
  }, '')
  assert.equal(bare, ARTIFACTS_ROUTE)
})

test('fetchArtifacts：404 → missing；ok:false / HTTP 失败 / 网络异常 → 都是「读不到」', async () => {
  const notFound = await fetchArtifacts(async () => ({ ok: false, status: 404, json: async () => ({}) }), 's')
  assert.equal(notFound.ok, false)
  assert.equal(notFound.missing, true)

  const body = await fetchArtifacts(async () => jsonResponse({ ok: false, error: '根目录读不了' }), 's')
  assert.equal(body.ok, false)
  assert.match(body.reason, /根目录读不了/)

  const http = await fetchArtifacts(async () => ({ ok: false, status: 500 }), 's')
  assert.equal(http.ok, false)
  assert.match(http.reason, /500/)

  // Host 真实的 500 响应正文带 error（与画布路由同约定）：要把原因原文带给用户。
  const host500 = await fetchArtifacts(async () => ({
    ok: false, status: 500, json: async () => ({ ok: false, error: '项目根缺失，读不到成果清单', artifacts: [] }),
  }), 's')
  assert.equal(host500.ok, false)
  assert.match(host500.reason, /HTTP 500/)
  assert.match(host500.reason, /项目根缺失，读不到成果清单/)

  const network = await fetchArtifacts(async () => { throw new Error('offline') }, 's')
  assert.equal(network.ok, false)
  assert.match(network.reason, /offline/)
})

test('normalizeArtifacts：丢弃空条目、不补路径、未知状态不冒充「未生成」', () => {
  const list = normalizeArtifacts([
    null,
    { title: '只有标题' },
    { id: 'x', title: '未知状态', status: 'weird', source: 'weird' },
    { id: 'y', title: '缺时间', status: 'ready', source: 'deterministic', updatedAt: 'oops' },
  ])
  assert.equal(list.length, 3)
  assert.deepEqual(list.map(item => item.id), ['只有标题', 'x', 'y'])
  assert.equal(list[1].status, 'unknown')
  assert.equal(list[1].source, 'unknown')
  assert.equal(list[2].updatedAt, null)
  assert.equal(list[2].path, '')
})

test('renderArtifacts：loading 只显示加载文案与边界说明，不画任何假卡片', () => {
  // 纯结构断言：临时退回描述符模式，不依赖 React 元素内部形状。
  setElementFactory(null)
  try {
    const element = renderArtifacts({ state: { kind: 'loading' }, t: T })
    const text = JSON.stringify(element)
    assert.match(text, /artifacts\.loading/)
    assert.match(text, /artifacts\.boundaryTitle/)
    assert.doesNotMatch(text, /"coderef-artifacts__card"/)
  } finally {
    setElementFactory(React.createElement)
  }
})

// ── 2. 加载 → 渲染 ───────────────────────────────────────────────────────────

test('loading → ready：卡片/状态徽章/口径徽章/覆盖徽章/时间/meta/items 都来自接口真实数据', async () => {
  let resolveFetch
  artifactsResponse = () => new Promise(resolve => { resolveFetch = resolve })
  const { container, unmount } = await mountTab({ openFile: async () => ({ ok: true }) })
  try {
    assert.ok(container.textContent.includes('正在读成果清单…'), '首帧应是 loading 状态')
    assert.equal(cardsOf(container).length, 0, 'loading 时不能画卡片')

    await React.act(async () => {
      resolveFetch(jsonResponse(FULL))
      await sleep(30)
    })

    const cards = cardsOf(container)
    assert.equal(cards.length, 4)
    assert.deepEqual(cards.map(node => node.getAttribute('data-artifact-id')),
      ['plain-report', 'wiki', 'intent', 'canvas'], '卡片顺序应与接口返回一致')

    // 覆盖概览
    const summary = container.querySelector('.coderef-artifacts__summary').textContent
    assert.equal(summary, '已生成 1 类 · 部分可用 1 类 · 草稿 1 类 · 未生成 1 类')
    assert.ok(container.textContent.includes('未生成 ≠ 没有问题；这里只列真实存在的产物'))

    // 第一张卡：状态 / 口径 / 覆盖徽章
    const ready = cards[0]
    assert.equal(ready.getAttribute('data-status'), 'ready')
    assert.equal(ready.querySelector('.coderef-artifacts__name').textContent, '人话报告')
    assert.equal(badgeOf(ready, 'status').textContent, '已生成')
    assert.equal(badgeOf(ready, 'status').getAttribute('data-tone'), 'ok')
    assert.equal(badgeOf(ready, 'source').textContent, '确定性扫描')
    assert.equal(badgeOf(ready, 'coverage').textContent, '已覆盖')
    assert.ok(ready.textContent.includes('四类人话报告已生成，结论可复查'))
    assert.equal(ready.querySelector('.coderef-artifacts__time').textContent,
      `更新时间：${formatWhen(NOW - 60_000)}`)
    assert.ok(ready.querySelector('.coderef-artifacts__path').textContent.includes('.coderef/report/plain/index.html'))

    const metaTexts = [...ready.querySelectorAll('.coderef-artifacts__meta-item')].map(node => node.textContent)
    assert.deepEqual(metaTexts, ['格式HTML', '页数4'])

    const items = [...ready.querySelectorAll('.coderef-artifacts__item')]
    assert.equal(items.length, 2)
    assert.ok(items[0].textContent.includes('架构：arch.html'))
    assert.ok(items[0].textContent.includes('已生成'))
    assert.ok(items[0].querySelector('.coderef-artifacts__open'), '有 path 且 openFile 可用时应给「打开」')
    assert.ok(items[1].textContent.includes('流程：见报告正文'))
    assert.equal(items[1].querySelector('.coderef-artifacts__open'), null, '无 path 的条目不画打开按钮')

    // 第二张卡：partial + 模型合成·未核实 + 无时间不编
    const wiki = cards[1]
    assert.equal(badgeOf(wiki, 'status').textContent, '部分可用')
    assert.equal(badgeOf(wiki, 'source').textContent, '模型合成·未核实')
    assert.equal(badgeOf(wiki, 'source').getAttribute('data-tone'), 'warn')
    assert.equal(badgeOf(wiki, 'coverage').textContent, '部分覆盖')
    const wikiTime = wiki.querySelector('.coderef-artifacts__time')
    assert.equal(wikiTime.textContent, '还没有时间')
    assert.equal(wikiTime.getAttribute('data-has-time'), 'false')

    // 第三、四张：draft(人写规则) / missing(系统注入)
    assert.equal(badgeOf(cards[2], 'status').textContent, '草稿·待确认')
    assert.equal(badgeOf(cards[2], 'source').textContent, '人写规则')
    assert.equal(badgeOf(cards[3], 'status').textContent, '未生成')
    assert.equal(badgeOf(cards[3], 'source').textContent, '系统注入')

    // 来源行：按会话工作区 + 清单时间
    const sourceLine = container.querySelector('.coderef-artifacts__source')
    assert.equal(sourceLine.getAttribute('data-source'), 'session')
    assert.ok(sourceLine.textContent.includes('来源：当前会话工作区'))
    assert.ok(sourceLine.textContent.includes(formatWhen(NOW)))
  } finally {
    await unmount()
  }
})

test('三类 actions：open → openFile、ask → askAssistant、tab → onSwitchTab', async () => {
  artifactsResponse = jsonResponse(FULL)
  const opened = []
  const asked = []
  const switched = []
  const { container, unmount } = await mountTab({
    openFile: async path => { opened.push(path); return { ok: true } },
    askAssistant: async prompt => { asked.push(prompt); return { ok: true } },
    onSwitchTab: target => { switched.push(target) },
  })
  try {
    const ready = cardOf(container, 'plain-report')
    // 卡片 action: open
    await click(ready.querySelector('.coderef-artifacts__action[data-action="open"]'))
    assert.deepEqual(opened, ['D:/proj/.coderef/report/plain/index.html'])
    // 条目里的「打开」
    await click(ready.querySelector('.coderef-artifacts__items .coderef-artifacts__open'))
    assert.deepEqual(opened, [
      'D:/proj/.coderef/report/plain/index.html',
      'D:/proj/.coderef/report/plain/arch.html',
    ])
    // 卡片 action: ask
    const wiki = cardOf(container, 'wiki')
    await click(wiki.querySelector('.coderef-artifacts__action[data-action="ask"]'))
    assert.deepEqual(asked, ['请为这个项目更新 Wiki（coderef_docs）'])
    // 卡片 action: tab
    const missing = cardOf(container, 'canvas')
    await click(missing.querySelector('.coderef-artifacts__action[data-action="tab"]'))
    assert.deepEqual(switched, ['canvas'])
    // missing 卡片的 ask action 也可用
    await click(missing.querySelector('.coderef-artifacts__action[data-action="ask"]'))
    assert.equal(asked.length, 2)
    assert.match(asked[1], /coderef_canvas_board/)
  } finally {
    await unmount()
  }
})

test('无回调时安全降级：不画可点按钮，action 降级为不可点文本', async () => {
  artifactsResponse = jsonResponse(FULL)
  const { container, unmount } = await mountTab({})
  try {
    assert.equal(container.querySelectorAll('button.coderef-artifacts__action').length, 0, '没有回调时不应画 action 按钮')
    assert.equal(container.querySelectorAll('button.coderef-artifacts__open').length, 0, '没有 openFile 时不应画条目打开按钮')
    const disabled = [...container.querySelectorAll('.coderef-artifacts__action.is-disabled')]
    assert.equal(disabled.length, 4, '接口给的 4 个 action 应全部降级为不可点文本')
    assert.ok(disabled.every(node => node.tagName === 'SPAN' && node.getAttribute('aria-disabled') === 'true'))
    assert.ok(disabled.some(node => node.textContent === '打开人话报告'))
    assert.ok(disabled.some(node => node.textContent === '去画布页签'))
  } finally {
    await unmount()
  }
})

test('missing 卡片：仍显示标题/未生成/action，不显示任何不存在的路径', async () => {
  artifactsResponse = jsonResponse(FULL)
  const { container, unmount } = await mountTab({
    openFile: async () => ({ ok: true }),
    askAssistant: async () => ({ ok: true }),
    onSwitchTab: () => {},
  })
  try {
    const missing = cardOf(container, 'canvas')
    assert.ok(missing, '未生成卡片不能被隐藏')
    assert.equal(missing.querySelector('.coderef-artifacts__name').textContent, '业务画布')
    assert.equal(badgeOf(missing, 'status').textContent, '未生成')
    assert.ok(missing.textContent.includes('还没生成过画布'))
    assert.ok(missing.querySelector('.coderef-artifacts__action[data-action="tab"]'), 'missing 卡片要保留 action')
    assert.ok(missing.querySelector('.coderef-artifacts__action[data-action="ask"]'))
    // 接口没给路径 → 不编造路径：无 path 行、无打开按钮、无 data-path
    assert.equal(missing.querySelector('.coderef-artifacts__path'), null)
    assert.equal(missing.querySelector('.coderef-artifacts__open'), null)
    assert.equal(missing.querySelector('[data-path]'), null)
    assert.doesNotMatch(missing.textContent, /\.coderef|docs\/wiki|[A-Za-z]:\//)
  } finally {
    await unmount()
  }
})

test('不编造数据：接口只给 1 条 artifact 时只出现 1 张卡，概览按真实条目计数', async () => {
  artifactsResponse = jsonResponse({
    ok: true,
    project: 'p',
    rootSource: 'config',
    rootReason: '会话没有记录工作目录',
    generatedAt: NOW,
    artifacts: [FIXTURES[0]],
  })
  const { container, unmount } = await mountTab()
  try {
    assert.equal(cardsOf(container).length, 1)
    assert.equal(cardOf(container, 'plain-report') === null, false)
    assert.equal(container.querySelector('.coderef-artifacts__summary').textContent,
      '已生成 1 类 · 部分可用 0 类 · 未生成 0 类')
    const sourceLine = container.querySelector('.coderef-artifacts__source')
    assert.equal(sourceLine.getAttribute('data-source'), 'config')
    assert.ok(sourceLine.textContent.includes('来源：插件配置根'))
    assert.equal(sourceLine.getAttribute('title'), '会话没有记录工作目录')
    // 接口没给的类目（Wiki/画布/意图）不得凭空出现
    for (const ghost of ['项目 Wiki', '业务画布', '意图规则']) {
      assert.ok(!container.textContent.includes(ghost), `不应编造条目：${ghost}`)
    }
  } finally {
    await unmount()
  }
})

test('边界说明四段文案 + 图例存在，且在任何状态下都在底部', async () => {
  artifactsResponse = jsonResponse(FULL)
  const { container, unmount } = await mountTab()
  try {
    const boundary = container.querySelector('.coderef-artifacts__boundary')
    assert.ok(boundary, '应有边界说明卡')
    const title = boundary.querySelector('.coderef-artifacts__boundary-title').textContent
    assert.equal(title, '边界说明')
    const rows = [...boundary.querySelectorAll('.coderef-artifacts__boundary-row')].map(node => node.textContent)
    assert.equal(rows.length, 4)
    assert.ok(rows[0].includes('会做') && rows[0].includes('静态审计') && rows[0].includes('结论可复查'))
    assert.ok(rows[1].includes('不会做') && rows[1].includes('不改你的业务源码') && rows[1].includes('不读取项目凭据'))
    assert.ok(rows[2].includes('数据在哪') && rows[2].includes('.coderef/') && rows[2].includes('docs/wiki/') && rows[2].includes('本机'))
    assert.ok(rows[3].includes('需要你确认') && rows[3].includes('确认门') && rows[3].includes('AI 不能代签'))

    const legend = container.querySelector('.coderef-artifacts__legend').textContent
    assert.ok(legend.includes('口径：') && legend.includes('确定性扫描') && legend.includes('模型合成·未核实') && legend.includes('人写规则'))
    assert.ok(legend.includes('状态：') && legend.includes('已生成') && legend.includes('部分可用') && legend.includes('草稿') && legend.includes('未生成'))

    // 边界说明卡在根容器里排在卡片之后（底部）
    const root = container.querySelector('.coderef-artifacts')
    const children = [...root.children]
    assert.equal(children[children.length - 1].className, 'coderef-artifacts__boundary')
  } finally {
    await unmount()
  }
})

// ── 3. 失败 / 重试 ───────────────────────────────────────────────────────────

test('ok:false：显示「读不到成果清单（不是没有成果）」+ 原因 + 重试；重试成功恢复卡片', async () => {
  artifactsResponse = () => jsonResponse({ ok: false, error: '项目根目录不可读' })
  const { container, unmount } = await mountTab()
  try {
    const text = container.textContent
    assert.ok(text.includes('读不到成果清单（不是没有成果）：项目根目录不可读'), text)
    assert.equal(cardsOf(container).length, 0)
    assert.ok(!text.includes('还没有画布'), '读不到不能说成没有成果')
    assert.ok(container.querySelector('.coderef-artifacts__state.is-error'), '错误态应有独立样式')
    assert.ok(!text.includes('接口返回的成果清单是空的'), '读失败不能伪装成空清单')
    // 失败时边界说明也不能消失
    assert.ok(container.querySelector('.coderef-artifacts__boundary'))
    const retry = container.querySelector('.coderef-artifacts__retry')
    assert.ok(retry, '错误态应有重试按钮')
    assert.equal(retry.textContent, '重试')

    // 点重试：接口恢复 → 卡片出现
    artifactsResponse = jsonResponse(FULL)
    await click(retry)
    await React.act(async () => { await sleep(25) })
    assert.equal(cardsOf(container).length, 4)
    assert.ok(!container.textContent.includes('读不到成果清单'))
  } finally {
    await unmount()
  }
})

test('网络错误 / HTTP 500：同样显示读不到 + 重试，不画假卡片', async () => {
  artifactsResponse = async () => { throw new Error('offline') }
  const offline = await mountTab()
  try {
    assert.ok(offline.container.textContent.includes('读不到成果清单（不是没有成果）'))
    assert.ok(offline.container.textContent.includes('offline'))
    assert.ok(offline.container.querySelector('.coderef-artifacts__retry'))
    assert.equal(cardsOf(offline.container).length, 0)
  } finally {
    await offline.unmount()
  }

  artifactsResponse = async () => ({ ok: false, status: 500 })
  const http = await mountTab()
  try {
    assert.ok(http.container.textContent.includes('读不到成果清单（不是没有成果）'))
    assert.ok(http.container.textContent.includes('HTTP 500'))
    assert.equal(cardsOf(http.container).length, 0)
  } finally {
    await http.unmount()
  }
})

test('接口 404（宿主没有成果接口）：单独如实说没有接口，不伪装成空清单', async () => {
  artifactsResponse = async () => ({ ok: false, status: 404, json: async () => ({}) })
  const { container, unmount } = await mountTab()
  try {
    assert.ok(container.textContent.includes('读不到成果清单（不是没有成果）'))
    assert.ok(container.textContent.includes('当前宿主没有提供成果清单接口'))
    assert.equal(cardsOf(container).length, 0)
    assert.ok(container.querySelector('.coderef-artifacts__retry'))
  } finally {
    await unmount()
  }
})

test('ok:true 但 artifacts 为空：清晰的空态 + 重试 + 边界说明，不编造卡片', async () => {
  artifactsResponse = jsonResponse({
    ok: true, project: 'p', rootSource: 'session', generatedAt: NOW,
    counts: { ready: 0, partial: 0, draft: 0, missing: 0, total: 0 }, artifacts: [],
  })
  const { container, unmount } = await mountTab()
  try {
    const text = container.textContent
    assert.ok(text.includes('接口返回的成果清单是空的'))
    assert.ok(text.includes('未生成 ≠ 没有问题'))
    assert.equal(cardsOf(container).length, 0)
    assert.ok(container.querySelector('.coderef-artifacts__retry'))
    assert.ok(container.querySelector('.coderef-artifacts__boundary'))
    assert.equal(container.querySelector('.coderef-artifacts__summary').textContent,
      '已生成 0 类 · 部分可用 0 类 · 未生成 0 类')
  } finally {
    await unmount()
  }
})

// ── 4. 与侧栏整合：五个页签 + 切页签回调 ─────────────────────────────────────

async function mountSidebar() {
  store.__reset()
  dom.window.localStorage.clear()
  const sessionId = `artifacts-ns-${Math.random().toString(36).slice(2)}`
  const asked = []
  const opened = []
  const useAssistant = selector => selector(
    React.useSyncExternalStore(store.subscribe, () => store.snapshotFor(sessionId)),
  )
  const props = {
    sessionId,
    useAssistant,
    askAssistant: async text => { asked.push(text); return { ok: true } },
    openFile: async path => { opened.push(path); return { ok: true } },
    t: key => key,
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await React.act(async () => {
    root.render(React.createElement(AssistantBody, props))
  })
  await React.act(async () => { await sleep(25) })
  return {
    container,
    asked,
    opened,
    sessionId,
    unmount: async () => {
      await React.act(async () => { root.unmount() })
      container.remove()
    },
  }
}

test('侧栏：五个页签（总览/报告/成果/观察/画布），成果页签可切换并展示真实卡片与边界说明', async () => {
  artifactsResponse = jsonResponse(FULL)
  fetchCalls = []
  const { container, sessionId, unmount } = await mountSidebar()
  try {
    const tabs = [...container.querySelectorAll('.coderef-assistant__tab')]
    assert.deepEqual(tabs.map(node => node.textContent), ['总览', '报告', '成果', '观察', '画布'])
    const panelOf = key => container.querySelector(`.coderef-assistant__panel[data-panel="${key}"]`)
    const tabOf = key => container.querySelector(`.coderef-assistant__tab[data-tab="${key}"]`)
    assert.equal(panelOf('artifacts').hidden, true, '默认停在总览')
    assert.equal(panelOf('overview').hidden, false)

    await click(tabOf('artifacts'))
    assert.equal(panelOf('artifacts').hidden, false)
    assert.equal(panelOf('overview').hidden, true)
    assert.equal(tabOf('artifacts').getAttribute('aria-selected'), 'true')
    assert.equal(tabOf('artifacts').getAttribute('aria-controls'), 'coderef-assistant-panel-artifacts')

    const panel = panelOf('artifacts')
    const sectionTitle = panel.querySelector('.coderef-assistant__section-title').textContent
    assert.equal(sectionTitle, '项目成果')
    assert.equal(panel.querySelectorAll('.coderef-artifacts__card').length, 4)
    assert.ok(panel.querySelector('.coderef-artifacts__boundary'))

    // fetch URL 带 session
    const artifactCalls = fetchCalls.filter(item => item.url.includes('/plugin/coderef/artifacts'))
    assert.ok(artifactCalls.length >= 1, '应请求过成果接口')
    assert.ok(artifactCalls.every(item => item.url === `${ARTIFACTS_ROUTE}?session=${encodeURIComponent(sessionId)}`),
      `成果请求 URL 不对：${JSON.stringify(artifactCalls.map(item => item.url))}`)

    // 原有四页签行为不回退
    await click(tabOf('report'))
    assert.equal(panelOf('report').hidden, false)
    await click(tabOf('canvas'))
    assert.equal(panelOf('canvas').hidden, false)
    assert.ok(panelOf('canvas').querySelector('.coderef-canvas-list'))
    await click(tabOf('overview'))
    assert.equal(panelOf('overview').hidden, false)
  } finally {
    await unmount()
  }
})

test('侧栏：成果卡片 action 的 tab 类型真的切到画布页签；ask/open 走侧栏注入的回调', async () => {
  artifactsResponse = jsonResponse(FULL)
  const { container, asked, opened, unmount } = await mountSidebar()
  try {
    const panelOf = key => container.querySelector(`.coderef-assistant__panel[data-panel="${key}"]`)
    const tabOf = key => container.querySelector(`.coderef-assistant__tab[data-tab="${key}"]`)
    await click(tabOf('artifacts'))

    const ready = panelOf('artifacts').querySelector('.coderef-artifacts__card[data-artifact-id="plain-report"]')
    await click(ready.querySelector('.coderef-artifacts__action[data-action="open"]'))
    assert.deepEqual(opened, ['D:/proj/.coderef/report/plain/index.html'])

    const wiki = panelOf('artifacts').querySelector('.coderef-artifacts__card[data-artifact-id="wiki"]')
    await click(wiki.querySelector('.coderef-artifacts__action[data-action="ask"]'))
    assert.deepEqual(asked, ['请为这个项目更新 Wiki（coderef_docs）'])

    const missing = panelOf('artifacts').querySelector('.coderef-artifacts__card[data-artifact-id="canvas"]')
    await click(missing.querySelector('.coderef-artifacts__action[data-action="tab"]'))
    assert.equal(panelOf('artifacts').hidden, true, '切走后成果面板隐藏')
    assert.equal(panelOf('canvas').hidden, false, 'tab→canvas 应切到画布页签')
    assert.equal(tabOf('canvas').getAttribute('aria-selected'), 'true')
  } finally {
    await unmount()
  }
})

test('侧栏：没有 askAssistant 回调时成果卡片的 ask action 降级为不可点文本', async () => {
  artifactsResponse = jsonResponse(FULL)
  store.__reset()
  dom.window.localStorage.clear()
  const sessionId = `artifacts-noask-${Math.random().toString(36).slice(2)}`
  const useAssistant = selector => selector(
    React.useSyncExternalStore(store.subscribe, () => store.snapshotFor(sessionId)),
  )
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await React.act(async () => {
    root.render(React.createElement(AssistantBody, {
      sessionId, useAssistant, t: key => key, openFile: async () => ({ ok: true }),
    }))
  })
  await React.act(async () => { await sleep(25) })
  try {
    // 隐藏面板不预读/不更新（见轮询节流用例）：切到成果页签后才有清单可渲染。
    await click(container.querySelector('.coderef-assistant__tab[data-tab="artifacts"]'))
    await React.act(async () => { await sleep(25) })
    const panel = container.querySelector('.coderef-assistant__panel[data-panel="artifacts"]')
    assert.equal(panel.querySelectorAll('button.coderef-artifacts__action[data-action="ask"]').length, 0,
      '没有 askAssistant 时不应有可点的 ask 按钮')
    assert.ok(panel.querySelector('.coderef-artifacts__action[data-action="ask"].is-disabled'))
    // tab action 仍可用（页签切换不依赖 askAssistant）
    assert.ok(panel.querySelector('button.coderef-artifacts__action[data-action="tab"]'))
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

// ── 5. 轮询节流 / 隐藏不轮询 / a11y（第二轮 review LOW-11）─────────────────────

test('轮询：清单数据未变（仅清单时间 generatedAt 变）不 setState 重渲染；数据变化后才重渲染', async () => {
  let seq = 0
  artifactsResponse = () => {
    seq += 1
    return jsonResponse({ ...FULL, generatedAt: NOW + seq * 1000 })
  }
  fetchCalls = []
  let renders = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(
        React.Profiler,
        { id: 'artifacts-poll', onRender: () => { renders += 1 } },
        React.createElement(ArtifactsTab, { sessionId: 's-poll', t: T, pollMs: 15 }),
      ))
    })
    await React.act(async () => { await sleep(45) })
    const settledRenders = renders
    const callsAtSettle = fetchCalls.length
    assert.ok(callsAtSettle >= 2, `轮询应至少重读一次（实际 ${callsAtSettle} 次）`)
    assert.equal(cardsOf(container).length, 4, '首轮数据应已渲染')
    await React.act(async () => { await sleep(75) })
    assert.ok(fetchCalls.length >= callsAtSettle + 2, '定时器应继续轮询')
    assert.equal(renders, settledRenders, '数据未变时不得因轮询重渲染')

    // 数据真的变了 → 必须更新
    artifactsResponse = () => jsonResponse({
      ...FULL,
      generatedAt: NOW + 999_999,
      artifacts: FIXTURES.slice(0, 2),
      counts: { ready: 1, partial: 1, draft: 0, missing: 0, total: 2 },
    })
    await React.act(async () => { await sleep(60) })
    assert.equal(cardsOf(container).length, 2, '数据变化后应更新为新清单')
    assert.ok(renders > settledRenders, '数据变化时必须重渲染')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('隐藏页签不轮询：所在 panel hidden 期间不发请求、不更新；切回可见后补读并渲染', async () => {
  artifactsResponse = jsonResponse(FULL)
  fetchCalls = []
  const { container, wrapper, unmount } = await mountTab(
    { sessionId: 's-hidden-panel', pollMs: 15 },
    { panel: true, hidden: true, wait: false },
  )
  try {
    await React.act(async () => { await sleep(70) })
    const callsWhileHidden = fetchCalls.filter(item => item.url.includes('/plugin/coderef/artifacts')).length
    assert.equal(callsWhileHidden, 1, `隐藏面板期间定时器不得轮询（只有挂载时那一次，实际 ${callsWhileHidden} 次）`)
    assert.equal(cardsOf(container).length, 0, '隐藏期间不得更新状态/渲染卡片')

    await React.act(async () => {
      wrapper.removeAttribute('hidden')
      await sleep(35)
    })
    const callsAfterReveal = fetchCalls.filter(item => item.url.includes('/plugin/coderef/artifacts')).length
    assert.ok(callsAfterReveal >= 2, '切回可见后应补读一次')
    assert.equal(cardsOf(container).length, 4, '切回可见后应渲染真实清单')
  } finally {
    await unmount()
  }
})

test('页面不可见（document.hidden）时不发请求；恢复可见后补读', async () => {
  const doc = dom.window.document
  let overrideHidden = false
  let overrideState = false
  try {
    try {
      Object.defineProperty(doc, 'hidden', { configurable: true, get: () => true })
      overrideHidden = true
      Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => 'hidden' })
      overrideState = true
    } catch { /* 定义不了就跳过这个用例，不假通过 */ }
    if (!overrideHidden) {
      console.log('    (skip: 当前 jsdom 不允许覆盖 document.hidden)')
      return
    }
    artifactsResponse = jsonResponse(FULL)
    fetchCalls = []
    const { container, unmount } = await mountTab({ sessionId: 's-hidden-page', pollMs: 15 }, { wait: false })
    try {
      await React.act(async () => { await sleep(70) })
      assert.equal(fetchCalls.filter(item => item.url.includes('/plugin/coderef/artifacts')).length, 0, '页面不可见时不得发请求')
      assert.equal(cardsOf(container).length, 0)
      await React.act(async () => {
        Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false })
        if (overrideState) Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => 'visible' })
        doc.dispatchEvent(new dom.window.Event('visibilitychange'))
        await sleep(35)
      })
      assert.ok(fetchCalls.filter(item => item.url.includes('/plugin/coderef/artifacts')).length >= 1, '恢复可见后应补读')
      assert.equal(cardsOf(container).length, 4)
    } finally {
      await unmount()
    }
  } finally {
    if (overrideHidden) delete doc.hidden
    if (overrideState) delete doc.visibilityState
  }
})

test('a11y：错误态 role=alert、missing 态 aria-live=polite、notice 区 role=alert', async () => {
  // 错误态
  artifactsResponse = () => jsonResponse({ ok: false, error: '根目录读不了' })
  const err = await mountTab({ sessionId: 's-a11y-err' })
  try {
    const stateNode = err.container.querySelector('.coderef-artifacts__state.is-error')
    assert.ok(stateNode)
    assert.equal(stateNode.getAttribute('role'), 'alert')
    assert.ok(['polite', 'assertive'].includes(stateNode.getAttribute('aria-live')))
  } finally {
    await err.unmount()
  }
  // missing 态
  artifactsResponse = async () => ({ ok: false, status: 404, json: async () => ({}) })
  const miss = await mountTab({ sessionId: 's-a11y-miss' })
  try {
    const stateNode = miss.container.querySelector('.coderef-artifacts__state.is-warn')
    assert.ok(stateNode)
    assert.equal(stateNode.getAttribute('aria-live'), 'polite')
  } finally {
    await miss.unmount()
  }
  // notice 区（打开失败）
  artifactsResponse = jsonResponse(FULL)
  const note = await mountTab({ sessionId: 's-a11y-note', openFile: async () => ({ ok: false, error: '打不开' }) })
  try {
    const openBtn = cardOf(note.container, 'plain-report').querySelector('.coderef-artifacts__action[data-action="open"]')
    await click(openBtn)
    const noticeNode = note.container.querySelector('.coderef-artifacts__notice')
    assert.ok(noticeNode, '打开失败应出现 notice')
    assert.equal(noticeNode.getAttribute('role'), 'alert')
    assert.ok(noticeNode.textContent.includes('打不开'))
  } finally {
    await note.unmount()
  }
})
