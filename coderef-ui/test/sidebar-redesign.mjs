/**
 * 侧栏「项目审计官」展示升级（P1）回归：
 *   - 顶部页签（总览 / 报告 / 成果 / 观察 / 画布）可切换，且原有区块一个不少；
 *   - 空态带可点的行动按钮：点击真的调用 askAssistant 并发出对应中文提示语；
 *     没有 askAssistant 回调时安全降级为纯文案（不画点不动的按钮）；
 *   - 指标渲染成体检单式 tile（数值 / 进度条 / 分子分母 / 不可算态），不再是纯文本行；
 *   - 来源区是紧凑卡片，保留 #22 的四态来源、注入时间、统计范围，并补四态摘要；
 *   - 报告页签聚合四态报告卡、条目、报告页入口、治理签字入口与体检结果原文；
 *   - 浅色响应式样式规则存在（tile 网格、页签不溢出、空态按钮可换行）。
 *
 * 用 jsdom + react-dom 真挂载 AssistantBody（与 sidebar-empty-states.mjs 同一套办法）。
 * 运行：node test/sidebar-redesign.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.Node = dom.window.Node
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// CanvasList / ArtifactsTab 挂载即发请求：给一个可控的 fetch（按 URL 分流），避免真实网络与 EventSource 噪声。
let canvasPayload = { ok: true, project: 'p', files: [] }
let artifactsPayload = {
  ok: true, project: 'p', rootSource: 'session', generatedAt: 0,
  counts: { ready: 0, partial: 0, draft: 0, missing: 0, total: 0 }, artifacts: [],
}
let canvasRequests = 0
const originalFetch = globalThis.fetch
const originalEventSource = globalThis.EventSource
globalThis.fetch = async (url) => {
  const target = String(url)
  if (target.includes('/plugin/coderef/artifacts')) {
    return { ok: true, status: 200, json: async () => artifactsPayload }
  }
  canvasRequests += 1
  return { ok: true, status: 200, json: async () => canvasPayload }
}
globalThis.EventSource = undefined

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { setElementFactory } = await import('../src/client/cards.js')
const { AssistantBody, EVAL_CONSOLE_REL, isEvalConsolePath, findEvalConsolePath } = await import('../src/client/sidebar.js')
const store = await import('../src/client/store.js')
const { ASSISTANT_CSS } = await import('../src/client/index.js')

setElementFactory(React.createElement)

after(() => {
  globalThis.fetch = originalFetch
  globalThis.EventSource = originalEventSource
  dom.window.close()
})

/** 与 observer.parseInjection 落库后的真实形状一致（前缀「常驻审计｜」已被剥掉）。 */
const INJECTED = {
  audit: '注意：40 条里 22 条要处理',
  report: '注意：看了 12 个文件，12 个地方能改进',
  governance: '不适用：还没查过代码里的老问题',
  innovation: '正常：这项目整体挺整齐',
}
const INJECTED_WITH_DETAIL = {
  ...INJECTED,
  stateDetail: JSON.stringify({
    audit: { at: '2026-12-06 10:22', scope: '深检 · 覆盖 113 文件' },
  }),
}

const REPORT_PAGE = 'D:\\.coderef\\report\\plain\\index.html'
const REPORT_STATES = {
  audit: '正常：深检通过，未发现退化',
  report: '注意：审计 113 文件，高危 2 / 中危 0 / 低危 0',
  governance: '注意：有 1 件事等你拿主意，你还没回复',
  innovation: '无法判断：尚未分析设计传播',
  probe: '未闭环（3/7 步）；当前停在「probe-verify」',
  asset: '当前「asset-review」；已登记 2 项',
  intentGuard: '2 条意图中 1 条缺证据',
  reportTop: '命令注入（collector.js）；硬编码凭据（index.js）',
  reportPage: REPORT_PAGE,
  stateDetail: JSON.stringify({
    audit: { at: '2026-12-06 10:22', scope: '深检 · 覆盖 113 文件' },
    governance: { scope: '待确认 1 条', signable: [{ id: 'GOV-0001', title: '同构重复' }] },
  }),
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 挂载 AssistantBody 并等异步 effect 落定；返回容器、askAssistant 记录、openFile 记录。
 * @param {{ setup?: (sessionId: string) => void, ask?: boolean, open?: boolean }} [options]
 */
async function mountPanel(options = {}) {
  store.__reset()
  dom.window.localStorage.clear()
  const sessionId = `redesign-${Math.random().toString(36).slice(2)}`
  if (typeof options.setup === 'function') options.setup(sessionId)
  const asked = []
  const opened = []
  const useAssistant = selector => selector(
    React.useSyncExternalStore(store.subscribe, () => store.snapshotFor(sessionId)),
  )
  const props = {
    sessionId,
    useAssistant,
    t: key => key,
  }
  if (options.ask !== false) {
    props.askAssistant = async text => { asked.push(text); return { ok: true } }
  }
  if (options.open !== false) {
    props.openFile = async path => { opened.push(path); return { ok: true } }
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await React.act(async () => {
    root.render(React.createElement(AssistantBody, props))
  })
  await React.act(async () => { await sleep(25) })
  const unmount = async () => {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
  return { container, asked, opened, sessionId, unmount }
}

const panelOf = (container, key) => container.querySelector(`.coderef-assistant__panel[data-panel="${key}"]`)
const tabOf = (container, key) => container.querySelector(`.coderef-assistant__tab[data-tab="${key}"]`)
const sectionByTitle = (scope, title) => [...scope.querySelectorAll('.coderef-assistant__section')]
  .find(node => node.querySelector('.coderef-assistant__section-title')?.textContent === title) ?? null
const buttonByText = (scope, text) => [...scope.querySelectorAll('button')]
  .find(node => node.textContent.trim() === text) ?? null

async function click(node) {
  assert.ok(node, '要点击的按钮不存在')
  await React.act(async () => {
    node.click()
    await sleep(10)
  })
}

// ── 1. 页签导航 ──────────────────────────────────────────────────────────────

test('页签：总览 / 报告 / 成果 / 观察 / 画布 五个页签，默认总览，点击切换可见面板', async () => {
  const { container, unmount } = await mountPanel()
  try {
    const tabs = [...container.querySelectorAll('.coderef-assistant__tab')]
    assert.deepEqual(tabs.map(node => node.textContent), ['总览', '报告', '成果', '观察', '画布'])
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true')
    assert.equal(tabs[0].className.includes('is-active'), true)

    // 默认：总览可见，其它四个隐藏
    assert.equal(panelOf(container, 'overview').hidden, false)
    assert.equal(panelOf(container, 'report').hidden, true)
    assert.equal(panelOf(container, 'artifacts').hidden, true)
    assert.equal(panelOf(container, 'observations').hidden, true)
    assert.equal(panelOf(container, 'canvas').hidden, true)

    // 点「报告」→ 报告可见，其余隐藏，aria-selected 同步
    await click(tabOf(container, 'report'))
    assert.equal(panelOf(container, 'report').hidden, false)
    assert.equal(panelOf(container, 'overview').hidden, true)
    assert.equal(tabOf(container, 'report').getAttribute('aria-selected'), 'true')
    assert.equal(tabOf(container, 'overview').getAttribute('aria-selected'), 'false')

    // 点「成果」→ 成果页签可见，成果区块与边界说明在其中
    await click(tabOf(container, 'artifacts'))
    assert.equal(panelOf(container, 'artifacts').hidden, false)
    assert.equal(panelOf(container, 'report').hidden, true)
    const artifactsSection = sectionByTitle(panelOf(container, 'artifacts'), '项目成果')
    assert.ok(artifactsSection && artifactsSection.querySelector('.coderef-artifacts'), '成果页签里应有成果清单')
    assert.ok(artifactsSection.querySelector('.coderef-artifacts__boundary'), '成果页签底部应有边界说明卡')
    assert.ok(artifactsSection.querySelector('.coderef-artifacts__legend'), '成果页签应有徽章图例')

    // 点「画布」→ 画布页签可见，画布区块在其中
    await click(tabOf(container, 'canvas'))
    assert.equal(panelOf(container, 'canvas').hidden, false)
    assert.equal(panelOf(container, 'artifacts').hidden, true)
    assert.equal(panelOf(container, 'report').hidden, true)
    const canvasSection = sectionByTitle(panelOf(container, 'canvas'), '画布')
    assert.ok(canvasSection && canvasSection.querySelector('.coderef-canvas-list'), '画布页签里应有画布列表')
    // 面板都在 DOM 里（hidden 切换而非卸载），切回来状态不丢。
    assert.equal(tabOf(container, 'observations') !== null, true)
    await click(tabOf(container, 'overview'))
    assert.equal(panelOf(container, 'overview').hidden, false)
  } finally {
    await unmount()
  }
})

test('原有区块在各自页签里都在：项目状态 / 这个项目现在怎么样 / 梦注意到了什么 / 这些数字从哪来', async () => {
  const { container, unmount } = await mountPanel({
    setup: sessionId => { store.publishStates(sessionId, INJECTED) },
  })
  try {
    assert.ok(sectionByTitle(panelOf(container, 'overview'), '项目状态'))
    assert.ok(sectionByTitle(panelOf(container, 'overview'), '这个项目现在怎么样'))
    assert.ok(sectionByTitle(panelOf(container, 'overview'), '这些数字从哪来'))
    assert.ok(sectionByTitle(panelOf(container, 'observations'), '梦注意到了什么'))
    assert.ok(sectionByTitle(panelOf(container, 'report'), '报告与入口'))
    assert.ok(sectionByTitle(panelOf(container, 'artifacts'), '项目成果'))
    assert.ok(sectionByTitle(panelOf(container, 'canvas'), '画布'))
  } finally {
    await unmount()
  }
})

// ── 2. 空态行动按钮 ──────────────────────────────────────────────────────────

test('空态行动按钮：体检 / 梦 / 记忆 / 画布 四个按钮点击后发对应中文提示语', async () => {
  canvasPayload = { ok: true, project: 'p', files: [] }
  const { container, asked, unmount } = await mountPanel()
  try {
    const overview = sectionByTitle(panelOf(container, 'overview'), '这个项目现在怎么样')
    const checkup = buttonByText(overview, '让助理跑一次体检')
    assert.ok(checkup, '没有指标时应有「让助理跑一次体检」按钮')
    await click(checkup)
    assert.equal(asked.length, 1)
    assert.ok(asked[0].includes('coderef_metrics_report'), `体检提示语没提度量工具：${asked[0]}`)
    assert.ok(asked[0].includes('coderef_gov_report'), `体检提示语没提体检工具：${asked[0]}`)

    const observations = panelOf(container, 'observations')
    const dream = buttonByText(observations, '让助理手动跑一次 coderef_dream')
    const memory = buttonByText(observations, '取回项目记忆')
    assert.ok(dream, '观察空态应有手动跑 coderef_dream 的按钮')
    assert.ok(memory, '观察空态应有取回项目记忆的按钮')
    await click(dream)
    assert.equal(asked.length, 2)
    assert.ok(asked[1].includes('coderef_dream'))
    await click(memory)
    assert.equal(asked.length, 3)
    assert.ok(asked[2].includes('coderef_operation_memory'))

    const canvasAction = container.querySelector('.coderef-canvas-list__action')
    assert.ok(canvasAction, '没有画布时应有「画一张业务画布」按钮')
    assert.equal(canvasAction.textContent, '画一张业务画布')
    await click(canvasAction)
    assert.equal(asked.length, 4)
    assert.ok(asked[3].includes('画一张业务画布'), `画布提示语不对：${asked[3]}`)
    assert.ok(asked[3].includes('coderef_canvas_board'), `画布提示语没提画布工具：${asked[3]}`)

    // 发出后给反馈提示（与底部 composer 共用同一条 notice）
    assert.ok(container.textContent.includes('已发出'), '点击后应有「已发出」反馈')
  } finally {
    await unmount()
  }
})

test('没有 askAssistant 回调时安全降级：空态只剩文案，不画行动按钮', async () => {
  canvasPayload = { ok: true, project: 'p', files: [] }
  const { container, unmount } = await mountPanel({ ask: false })
  try {
    const overview = sectionByTitle(panelOf(container, 'overview'), '这个项目现在怎么样')
    assert.equal(overview.querySelectorAll('.coderef-assistant__empty').length, 1)
    assert.ok(overview.textContent.includes('这个项目还没跑过度量。让我跑一次，这里就有数了。'))
    assert.equal(overview.querySelectorAll('.coderef-assistant__action').length, 0, '没有回调时不应画体检按钮')

    const observations = panelOf(container, 'observations')
    assert.ok(observations.textContent.includes('dreamAutoRun'))
    assert.equal(observations.querySelectorAll('.coderef-assistant__action').length, 0, '没有回调时不应画观察按钮')
    assert.equal(container.querySelectorAll('.coderef-canvas-list__action').length, 0, '没有回调时不应画画布按钮')
  } finally {
    await unmount()
  }
})

test('画布页签读不到接口/没有接口时不画画布行动按钮（只真「没有画布」才给）', async () => {
  canvasPayload = { ok: false, error: 'route missing' }
  const { container, unmount } = await mountPanel()
  try {
    const canvasPanel = panelOf(container, 'canvas')
    assert.match(canvasPanel.textContent, /读不到|没有画布列表接口/, '读失败应如实说读不到')
    assert.ok(!canvasPanel.textContent.includes('还没有画布'), '读失败不能写成没有画布')
    assert.equal(canvasPanel.querySelectorAll('.coderef-canvas-list__action').length, 0)
  } finally {
    await unmount()
  }
})

test('指标为空串 / 没有可解析行：仍给空态与行动按钮', async () => {
  const { container, unmount } = await mountPanel({
    setup: sessionId => {
      store.publish(sessionId, 'metrics', { text: '这次没有能读的指标行', isError: false, state: 'ok' })
    },
  })
  try {
    const overview = sectionByTitle(panelOf(container, 'overview'), '这个项目现在怎么样')
    assert.equal(overview.querySelectorAll('.coderef-assistant__tile').length, 0)
    assert.ok(overview.textContent.includes('这次的结果里没有能读的指标，先不下结论。'))
    assert.equal(overview.querySelectorAll('.coderef-assistant__action').length, 1)
  } finally {
    await unmount()
  }
})

// ── 3. 指标 tile ─────────────────────────────────────────────────────────────

test('指标块：四个本名指标渲染成 tile（数值 / 进度条 / 分子分母 / 不可算态）', async () => {
  const metricsText = [
    '【四个本名指标】',
    '- 规范遵守率：20%（分子 3 / 分母 15）',
    '- 跑偏率：不可算：窗口内没有已绑定任务范围的会话（分子 0 / 分母 0）',
    '- 返工率：不可算：git 历史里没有可归因的文件改动（分子 0 / 分母 0）',
    '- 验一次通过率：80%（分子 4 / 分母 5）',
  ].join('\n')
  const { container, unmount } = await mountPanel({
    setup: sessionId => {
      store.publishStates(sessionId, INJECTED)
      store.publish(sessionId, 'metrics', { text: metricsText, isError: false, state: 'ok' })
    },
  })
  try {
    const overview = sectionByTitle(panelOf(container, 'overview'), '这个项目现在怎么样')
    const tiles = [...overview.querySelectorAll('.coderef-assistant__tile')]
    assert.equal(tiles.length, 4, '四个本名指标应各有一块 tile')
    assert.deepEqual(tiles.map(node => node.getAttribute('data-metric')),
      ['规范遵守率', '跑偏率', '返工率', '验一次通过率'])

    const compliance = tiles[0]
    assert.equal(compliance.getAttribute('data-tone'), 'measured')
    assert.equal(compliance.querySelector('.coderef-assistant__tile-value').textContent, '20%')
    assert.equal(compliance.querySelector('.coderef-assistant__tile-meta').textContent, '分子 3 · 分母 15')
    assert.equal(compliance.querySelector('.coderef-assistant__tile-fill').style.width, '20%')

    const drift = tiles[1]
    assert.equal(drift.getAttribute('data-tone'), 'unknown')
    assert.equal(drift.querySelector('.coderef-assistant__tile-value').textContent, '不可算')
    assert.equal(drift.querySelector('.coderef-assistant__tile-meta').textContent, '分子 0 · 分母 0')
    assert.equal(drift.querySelector('.coderef-assistant__tile-fill').style.width, '0%')

    const firstPass = tiles[3]
    assert.equal(firstPass.querySelector('.coderef-assistant__tile-value').textContent, '80%')
    assert.equal(firstPass.querySelector('.coderef-assistant__tile-fill').style.width, '80%')

    // 不可算的说明仍在，不把「不可算」当 0% 或健康结论。
    assert.ok(overview.textContent.includes('「不可算」是分母为 0 的未测量状态，不等于 0%，也不等于没问题。'))
    assert.ok(!overview.textContent.includes('这个项目还没跑过度量。让我跑一次，这里就有数了。'))
    // 原文折叠可看，不把长文平铺。
    const fold = overview.querySelector('.coderef-assistant__fold')
    assert.ok(fold, '应提供可折叠的度量原文')
    assert.equal(fold.querySelector('summary').textContent, '看度量原文')
    assert.ok(fold.querySelector('pre').textContent.includes('规范遵守率：20%（分子 3 / 分母 15）'))
  } finally {
    await unmount()
  }
})

// ── 4. 来源与四态注入 ────────────────────────────────────────────────────────

test('来源卡片：四态来源 / 注入时间 / 统计范围 / 四态摘要 / 最近更新 集中在紧凑卡片里', async () => {
  const { container, unmount } = await mountPanel({
    setup: sessionId => { store.publishStates(sessionId, INJECTED_WITH_DETAIL) },
  })
  try {
    const provenance = sectionByTitle(panelOf(container, 'overview'), '这些数字从哪来')
    const card = provenance.querySelector('.coderef-assistant__card')
    assert.ok(card, '来源区应是卡片')
    const evidence = [...provenance.querySelectorAll('.coderef-assistant__evidence')].map(node => node.textContent)
    assert.deepEqual(evidence, ['从系统每轮注入的四态来的（Host 注入，不是工具结果）'])
    const text = provenance.textContent
    assert.match(text, /四态收到时间：今天 \d{2}:\d{2}/)
    assert.ok(text.includes('四态统计范围：深检 · 覆盖 113 文件'))
    assert.ok(text.includes('四态摘要：'))
    assert.ok(text.includes('最近更新：'))
    assert.ok(!text.includes('还没有可以追溯的记录。'))

    const chips = [...provenance.querySelectorAll('.coderef-assistant__chip')]
    assert.equal(chips.length, 4)
    const tones = Object.fromEntries(chips.map(node => [node.getAttribute('data-state'), node.getAttribute('data-tone')]))
    assert.deepEqual(tones, { audit: 'attention', report: 'attention', governance: 'na', innovation: 'ok' })
    assert.ok(chips[0].textContent.includes('常驻审计 · 注意'))
    assert.ok(chips[3].textContent.includes('创新传播 · 正常'))
  } finally {
    await unmount()
  }
})

test('来源卡片：没有 stateDetail 时不编造统计范围；全空时保留原空态文案', async () => {
  const withoutDetail = await mountPanel({
    setup: sessionId => { store.publishStates(sessionId, INJECTED) },
  })
  try {
    const text = sectionByTitle(panelOf(withoutDetail.container, 'overview'), '这些数字从哪来').textContent
    assert.ok(text.includes('从系统每轮注入的四态来的（Host 注入，不是工具结果）'))
    assert.ok(!text.includes('四态统计范围：'), '没有 scope 字段时不应画统计范围')
    assert.equal(withoutDetail.container.querySelectorAll('.coderef-assistant__chip').length, 4)
  } finally {
    await withoutDetail.unmount()
  }

  const empty = await mountPanel()
  try {
    const provenance = sectionByTitle(panelOf(empty.container, 'overview'), '这些数字从哪来')
    assert.equal(provenance.querySelectorAll('.coderef-assistant__empty').length, 1)
    assert.ok(provenance.textContent.includes('还没有可以追溯的记录。'))
    assert.ok(!provenance.textContent.includes('从系统每轮注入的四态来的'))
  } finally {
    await empty.unmount()
  }
})

// ── 5. 报告页签 ──────────────────────────────────────────────────────────────

test('报告页签：四态报告卡 + 条目 + 报告页入口 + 治理签字入口 + 流程与体检原文', async () => {
  const { container, asked, opened, unmount } = await mountPanel({
    setup: sessionId => {
      store.publishStates(sessionId, REPORT_STATES)
      store.publish(sessionId, 'gov', { text: '【项目体检】示例原文', isError: false, state: 'ok' })
    },
  })
  try {
    await click(tabOf(container, 'report'))
    const reportPanel = panelOf(container, 'report')
    assert.equal(reportPanel.hidden, false)

    const cards = [...reportPanel.querySelectorAll('.coderef-assistant__report-card')]
    const keys = cards.map(node => node.getAttribute('data-key'))
    assert.deepEqual(keys, ['audit', 'report', 'governance', 'innovation', 'gov'])

    const reportCard = cards.find(node => node.getAttribute('data-key') === 'report')
    assert.equal(reportCard.getAttribute('data-tone'), 'attention')
    assert.ok(reportCard.textContent.includes('审计 113 文件'))
    const entries = [...reportCard.querySelectorAll('.coderef-assistant__report-entry')].map(node => node.textContent)
    assert.deepEqual(entries, ['命令注入（collector.js）', '硬编码凭据（index.js）'])

    const openPage = buttonByText(reportCard, '打开完整报告')
    assert.ok(openPage, '有报告页且宿主支持打开文件时应给入口')
    await click(openPage)
    assert.deepEqual(opened, [REPORT_PAGE])

    const govCard = cards.find(node => node.getAttribute('data-key') === 'governance')
    assert.ok(govCard.textContent.includes('有 1 件事等你拿主意'))
    const confirm = govCard.querySelector('.coderef-states__confirm')
    assert.ok(confirm, 'review 模式 + 真实 signable 时应给签字入口')
    assert.ok(confirm.textContent.includes('同构重复'))
    await click(confirm)
    assert.equal(asked.length, 1)
    assert.match(asked[0], /同构重复/)
    assert.match(asked[0], /确认人/)

    // 流程与进度：复用同一份 flow 行（含 probe / asset / intentGuard）
    assert.ok(reportPanel.textContent.includes('流程与进度'))
    assert.ok(reportPanel.textContent.includes('七步检查：未闭环（3/7 步）；当前停在「probe-verify」'))
    assert.ok(reportPanel.textContent.includes('资产沉淀：当前「asset-review」；已登记 2 项'))
    assert.ok(reportPanel.textContent.includes('2 条意图中 1 条缺证据'))

    // 体检结果原文默认折叠在 <details> 里
    const govFold = cards.find(node => node.getAttribute('data-key') === 'gov').querySelector('details')
    assert.ok(govFold)
    assert.equal(govFold.querySelector('summary').textContent, '看结果原文')
    assert.ok(govFold.querySelector('pre').textContent.includes('【项目体检】示例原文'))
  } finally {
    await unmount()
  }
})

test('报告页签空态：没有四态也没有体检结果时给「刷新人话报告」按钮', async () => {
  const { container, asked, unmount } = await mountPanel()
  try {
    const reportPanel = panelOf(container, 'report')
    assert.equal(reportPanel.querySelectorAll('.coderef-assistant__report-card').length, 0)
    const empty = reportPanel.querySelector('.coderef-assistant__empty')
    assert.ok(empty)
    assert.ok(empty.textContent.includes('还没收到系统的四态注入，这里暂时没有可汇总的报告。'))
    const refresh = buttonByText(empty, '让助理刷新一次人话报告')
    assert.ok(refresh)
    await click(refresh)
    assert.equal(asked.length, 1)
    assert.ok(asked[0].includes('coderef_gov_report'))
  } finally {
    await unmount()
  }
})

test('报告页签：没有 openFile 回调时不画点不动的「打开完整报告」', async () => {
  const { container, unmount } = await mountPanel({
    open: false,
    setup: sessionId => { store.publishStates(sessionId, REPORT_STATES) },
  })
  try {
    const reportCard = container.querySelector('.coderef-assistant__report-card[data-key="report"]')
    assert.ok(reportCard)
    assert.equal(buttonByText(reportCard, '打开完整报告'), null)
    // 条目本身照常展示
    assert.equal(reportCard.querySelectorAll('.coderef-assistant__report-entry').length, 2)
  } finally {
    await unmount()
  }
})

test('报告页签：innovation 明细是对象数组（name/module）时展示具体缺口，不出现 [object Object]', async () => {
  const states = {
    audit: '正常：无退化',
    report: '正常：没发现问题',
    governance: '不适用：还没启动',
    innovation: '注意：2 个模块缺设计资产',
    stateDetail: JSON.stringify({
      innovation: {
        items: [
          { name: '未登记设计资产', module: 'coderef-ui' },
          { name: '缺少接口边界', module: 'coderef-dsh' },
        ],
      },
    }),
  }
  const { container, unmount } = await mountPanel({
    setup: sessionId => { store.publishStates(sessionId, states) },
  })
  try {
    await click(tabOf(container, 'report'))
    const card = container.querySelector('.coderef-assistant__report-card[data-key="innovation"]')
    assert.ok(card)
    const entries = [...card.querySelectorAll('.coderef-assistant__report-entry')].map(node => node.textContent)
    assert.deepEqual(entries, ['未登记设计资产（coderef-ui）', '缺少接口边界（coderef-dsh）'])
    assert.ok(!container.textContent.includes('[object Object]'), '侧栏任何位置都不应渲染 [object Object]')
  } finally {
    await unmount()
  }
})

// ── 5b. 项目评估台入口（报告页签）────────────────────────────────────────────

/** 把成果清单 mock 成「带评估台入口」的形状。 */
function artifactsWithEvalConsole(path) {
  return {
    ok: true, project: 'p', rootSource: 'session', generatedAt: 0,
    counts: { ready: 1, partial: 0, draft: 0, missing: 0, total: 1 },
    artifacts: [{
      id: 'report-plain', title: '人话报告', summary: '已生成', status: 'ready',
      source: 'deterministic', coverage: 'full', updatedAt: 0, relativePath: '.coderef/report/plain/index.html',
      actions: [{ label: '打开完整报告', type: 'open', path: path.replace(/report\/html\/index\.html$/, 'report/plain/index.html') },
        { label: '打开评估台', type: 'open', path }],
    }],
  }
}

test('评估台入口：成果清单确认文件存在时（报告页签）点「打开评估台」真的走 openFile', async () => {
  const evalPath = 'D:/proj/.coderef/report/html/index.html'
  artifactsPayload = artifactsWithEvalConsole(evalPath)
  const { container, opened, unmount } = await mountPanel({
    setup: sessionId => { store.publishStates(sessionId, REPORT_STATES) },
  })
  try {
    await click(tabOf(container, 'report'))
    const card = panelOf(container, 'report').querySelector('.coderef-assistant__eval')
    assert.ok(card, '报告页签应有项目评估台入口卡')
    assert.equal(card.getAttribute('data-eval'), 'ready')
    assert.ok(card.textContent.includes('项目评估台'))
    assert.ok(card.textContent.includes(EVAL_CONSOLE_REL))
    const open = buttonByText(card, '打开评估台')
    assert.ok(open, '确认存在时应给「打开评估台」按钮')
    await click(open)
    assert.deepEqual(opened, [evalPath], '应把成果清单里的真实绝对路径交给宿主 openFile')
  } finally {
    await unmount()
    artifactsPayload = {
      ok: true, project: 'p', rootSource: 'session', generatedAt: 0,
      counts: { ready: 0, partial: 0, draft: 0, missing: 0, total: 0 }, artifacts: [],
    }
  }
})

test('评估台入口：未生成时不画打开按钮，如实提示并可让助理生成一次', async () => {
  artifactsPayload = {
    ok: true, project: 'p', rootSource: 'session', generatedAt: 0,
    counts: { ready: 0, partial: 0, draft: 0, missing: 0, total: 0 }, artifacts: [],
  }
  const { container, asked, opened, unmount } = await mountPanel({
    setup: sessionId => { store.publishStates(sessionId, REPORT_STATES) },
  })
  try {
    await click(tabOf(container, 'report'))
    const card = panelOf(container, 'report').querySelector('.coderef-assistant__eval')
    assert.ok(card)
    assert.equal(card.getAttribute('data-eval'), 'missing')
    assert.equal(buttonByText(card, '打开评估台'), null, '文件不存在时不应画点不到的打开按钮')
    assert.match(card.textContent, /评估台还没生成/)
    const ask = buttonByText(card, '生成一次评估台')
    assert.ok(ask, '有 askAssistant 时应给生成入口')
    await click(ask)
    assert.equal(asked.length, 1)
    assert.match(asked[0], /coderef_report/)
    assert.deepEqual(opened, [])
  } finally {
    await unmount()
  }
})

test('评估台入口：宿主没有 openFile 时不画「打开评估台」按钮', async () => {
  artifactsPayload = artifactsWithEvalConsole('D:/proj/.coderef/report/html/index.html')
  const { container, unmount } = await mountPanel({
    open: false,
    setup: sessionId => { store.publishStates(sessionId, REPORT_STATES) },
  })
  try {
    await click(tabOf(container, 'report'))
    const card = panelOf(container, 'report').querySelector('.coderef-assistant__eval')
    assert.ok(card)
    assert.equal(card.getAttribute('data-eval'), 'ready')
    assert.equal(buttonByText(card, '打开评估台'), null)
    assert.match(card.textContent, /当前宿主不支持打开文件/)
  } finally {
    await unmount()
    artifactsPayload = {
      ok: true, project: 'p', rootSource: 'session', generatedAt: 0,
      counts: { ready: 0, partial: 0, draft: 0, missing: 0, total: 0 }, artifacts: [],
    }
  }
})

test('评估台路径判定：只认 .coderef/report/html/index.html（正反斜杠/相对绝对均可）', () => {
  assert.equal(isEvalConsolePath(EVAL_CONSOLE_REL), true)
  assert.equal(isEvalConsolePath('D:\\proj\\.coderef\\report\\html\\index.html'), true)
  assert.equal(isEvalConsolePath('./.coderef/report/html/index.html'), true)
  assert.equal(isEvalConsolePath('.coderef/report/plain/index.html'), false)
  assert.equal(isEvalConsolePath('D:/proj/.coderef/report/html/index.htm'), false)
  assert.equal(findEvalConsolePath(artifactsWithEvalConsole('D:/proj/.coderef/report/html/index.html').artifacts),
    'D:/proj/.coderef/report/html/index.html')
  assert.equal(findEvalConsolePath([]), '')
})

// ── 6. 样式与响应式规则 ──────────────────────────────────────────────────────

test('浅色响应式样式：页签分段、tile 网格、面板隐藏、空态按钮可换行、窄栏不设死宽度', () => {
  const ruleOf = selector => {
    const line = ASSISTANT_CSS.split('\n').find(text => text.startsWith(`${selector}{`))
    assert.ok(line, `缺少样式规则 ${selector}`)
    return line
  }
  assert.ok(ruleOf('.coderef-assistant').includes('overflow-y:auto'))
  assert.ok(ruleOf('.coderef-assistant').includes('min-height:0'))
  assert.ok(ruleOf('.coderef-assistant__tabs').includes('display:flex'))
  assert.ok(ruleOf('.coderef-assistant__tab').includes('min-width:0'), '页签要能压缩，窄栏不溢出')
  assert.ok(ruleOf('.coderef-assistant__panel[hidden]').includes('display:none'))
  assert.ok(ruleOf('.coderef-assistant__tiles').includes('repeat(auto-fit,minmax(132px,1fr))'), 'tile 应自适应成网格')
  assert.ok(ruleOf('.coderef-assistant__empty-actions').includes('flex-wrap:wrap'))
  assert.ok(ruleOf('.coderef-assistant__action').includes('white-space:normal'), '行动按钮文字可换行，不截断')
  // 评估台入口卡：保持现有浅色卡片风格，按钮可换行
  assert.ok(ruleOf('.coderef-assistant__eval').includes('var(--cr-surface)'), '评估台入口应是浅色卡片')
  assert.ok(ruleOf('.coderef-assistant__eval-actions').includes('flex-wrap:wrap'), '评估台入口按钮可换行')
  assert.ok(ruleOf('.coderef-canvas-list__action').includes('cursor:pointer'))
  assert.ok(ASSISTANT_CSS.includes('.coderef-states__word.is-attention{'), '状态词应有注意色')
  assert.ok(ASSISTANT_CSS.includes('.coderef-states__word.is-ok{'), '状态词应有正常色')
  // 成果页签：浅色语义徽章（ok/warn/info/muted）、边界说明卡、按钮可换行、未生成卡片不隐藏
  assert.ok(ruleOf('.coderef-artifacts__badge').includes('white-space:nowrap'))
  assert.ok(ASSISTANT_CSS.includes('.coderef-artifacts__badge[data-tone="ok"]{'), '成果徽章应有 ok 色')
  assert.ok(ASSISTANT_CSS.includes('.coderef-artifacts__badge[data-tone="warn"]{'), '成果徽章应有 warn 色')
  assert.ok(ASSISTANT_CSS.includes('.coderef-artifacts__badge[data-tone="info"]{'), '成果徽章应有 info 色')
  assert.ok(ASSISTANT_CSS.includes('.coderef-artifacts__badge[data-tone="muted"]{'), '成果徽章应有 muted 色')
  assert.ok(ruleOf('.coderef-artifacts__actions').includes('flex-wrap:wrap'), '成果卡片按钮应可换行')
  assert.ok(ruleOf('.coderef-artifacts__boundary').includes('background:var(--cr-soft)'), '边界说明卡应是浅色卡片')
  assert.ok(ruleOf('.coderef-artifacts__card[data-status="missing"]').includes('var(--cr-soft)'), '未生成卡片保留展示、用柔底区分')
  assert.ok(!ruleOf('.coderef-artifacts__card[data-status="missing"]').includes('display:none'), '未生成卡片不能隐藏')
  assert.ok(!ASSISTANT_CSS.includes('prefers-color-scheme'), '本次不做深色主题')
})
