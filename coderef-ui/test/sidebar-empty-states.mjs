/**
 * 侧栏助理三处「空态 / 来源」口径回归（issues #20 / #21 / #22）：
 *
 *  #20 四态已注入、但没跑过度量且没有流程行时，「这个项目现在怎么样」不能只剩一个标题；
 *      要么给空态，要么不画这一块。states===null 的旧空态行为保持不变。
 *  #21 「梦注意到了什么」的空态文案必须如实：宿主 dream 后台默认关闭（要开 dreamAutoRun），
 *      后台写的 DREAM.md 也没有通向侧栏的通路——不能再写「梦在后台自己醒着、每 2 小时」。
 *  #22 「这些数字从哪来」要把 Host 每轮注入的四态算作一类来源：
 *      四态非空而 metrics/gov/memory 全空时，不能输出「还没有可以追溯的记录」。
 *
 * 用 jsdom + react-dom 真挂载 AssistantBody（与 assistant-mount.mjs 同一套办法），
 * 直接按渲染出来的 DOM 文本断言，不靠读源码正则。
 *
 * 运行：node test/sidebar-empty-states.mjs
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

// jsdom 必须先于 react-dom 就位：react-dom/client 在 import 期就会摸 window/document。
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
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

setElementFactory(React.createElement)

after(() => {
  dom.window.close()
})

/** 与宿主每轮注入解析出来的形状一致（observer.parseInjection 的产物）。 */
const INJECTED = {
  audit: '常驻审计｜注意：40 条里 22 条要处理',
  report: '人话报告｜注意：看了 12 个文件，12 个地方能改进',
  governance: '屎山治理｜不适用：还没查过代码里的老问题',
  innovation: '创新传播｜正常：这项目整体挺整齐',
}
/** 带「四态明细」的注入：audit 行有 scope，来源区应能复用卡片第二层同一份统计范围。 */
const INJECTED_WITH_DETAIL = {
  ...INJECTED,
  stateDetail: JSON.stringify({
    audit: { at: '2026-12-06 10:22', scope: '深检 · 覆盖 113 文件' },
  }),
}

/** 与 sidebar.js 内置文案逐字一致的几段（平台 t 返回 key 时走 COPIES）。 */
const COPY = {
  overview: '这个项目现在怎么样',
  observations: '梦注意到了什么',
  provenance: '这些数字从哪来',
  noMetrics: '这个项目还没跑过度量。让我跑一次，这里就有数了。',
  noEvidence: '还没有可以追溯的记录。',
  evidenceStates: '从系统每轮注入的四态来的（Host 注入，不是工具结果）',
  evidenceMetrics: '从最近一次度量结果来的',
  lastUpdate: '最近更新：',
  statesSeenAt: '四态收到时间：',
  statesScope: '四态统计范围：',
  dreamOff: '默认关闭',
}

/**
 * 造一个会话快照并挂载 AssistantBody，返回容器与卸载函数。
 * @param {(sessionId: string) => void} [setup] 挂载前写入 store 的数据
 */
async function mountPanel(setup) {
  store.__reset()
  dom.window.localStorage.clear()
  // 每个用例独立会话 id：避免 localStorage 水合串味，也避免 store 的 bySession 复用。
  const sessionId = `empty-states-${Math.random().toString(36).slice(2)}`
  if (typeof setup === 'function') setup(sessionId)
  const useAssistant = selector => selector(
    React.useSyncExternalStore(store.subscribe, () => store.snapshotFor(sessionId)),
  )
  const props = {
    sessionId,
    useAssistant,
    askAssistant: async () => ({ ok: true }),
    t: key => key,
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await React.act(async () => {
    root.render(React.createElement(AssistantBody, props))
  })
  const unmount = async () => {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
  return { container, sessionId, unmount }
}

/** 按区块标题找 section（标题文本来自 sidebar.js 的 COPIES）。 */
function sectionByTitle(container, title) {
  const sections = [...container.querySelectorAll('.coderef-assistant__section')]
  return sections.find(node => node.querySelector('.coderef-assistant__section-title')?.textContent === title) ?? null
}

test('#20 四态已注入 + 没跑过度量（metrics=null）：概览显示空态，不是只有标题', async () => {
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publishStates(sessionId, INJECTED)
  })
  const overview = sectionByTitle(container, COPY.overview)
  assert.ok(overview, '概览区块应当渲染')
  assert.equal(overview.querySelectorAll('.coderef-assistant__empty').length, 1, '概览必须显式画出空态提示')
  assert.ok(overview.textContent.includes(COPY.noMetrics), `概览空态文案不对：${overview.textContent}`)
  // 不能只剩标题：正文（去掉标题后）必须有内容。
  const title = overview.querySelector('.coderef-assistant__section-title').textContent
  assert.ok(overview.textContent.replace(title, '').trim().length > 0, '概览只剩标题和空白')
  // 四态卡片本身照常显示（修复不能把上面的状态卡弄没）。
  assert.ok(sectionByTitle(container, '项目状态').textContent.includes('常驻审计'))
  await unmount()
})

test('#20 四态已注入 + metrics.text 为空串：同样显示空态', async () => {
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publishStates(sessionId, INJECTED)
    store.publish(sessionId, 'metrics', { text: '', isError: false, state: '' })
  })
  const overview = sectionByTitle(container, COPY.overview)
  assert.equal(overview.querySelectorAll('.coderef-assistant__empty').length, 1)
  assert.ok(overview.textContent.includes(COPY.noMetrics))
  await unmount()
})

test('#20 旧行为保留：states===null 且没度量时仍显示「还没跑过」空态', async () => {
  const { container, unmount } = await mountPanel(() => {})
  const states = sectionByTitle(container, '项目状态')
  assert.ok(states.textContent.includes('还没收到系统的四态注入'))
  const overview = sectionByTitle(container, COPY.overview)
  assert.equal(overview.querySelectorAll('.coderef-assistant__empty').length, 1)
  assert.ok(overview.textContent.includes(COPY.noMetrics))
  await unmount()
})

test('#20 有流程行时不误画空态：四态带 probe 且没度量 → 只显示流程行', async () => {
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publishStates(sessionId, { ...INJECTED, probe: '七步检查｜正常：3/7 步通过' })
  })
  const overview = sectionByTitle(container, COPY.overview)
  assert.ok(overview.textContent.includes('七步检查：七步检查｜正常：3/7 步通过'))
  assert.equal(overview.querySelectorAll('.coderef-assistant__empty').length, 0, '有流程行时不应再补空态')
  assert.ok(!overview.textContent.includes(COPY.noMetrics))
  await unmount()
})

test('#22 四态非空、metrics/gov/memory 全空：来源区不再说「还没有可以追溯的记录」', async () => {
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publishStates(sessionId, INJECTED_WITH_DETAIL)
  })
  const provenance = sectionByTitle(container, COPY.provenance)
  assert.ok(provenance, '来源区块应当渲染')
  const text = provenance.textContent
  assert.ok(!text.includes(COPY.noEvidence), `有注入四态时仍输出空态：${text}`)
  assert.equal(provenance.querySelectorAll('.coderef-assistant__empty').length, 0, '有来源时不应画空态')
  // 四态作为一类来源被列出。
  assert.ok(text.includes(COPY.evidenceStates), `来源区没有列出四态注入：${text}`)
  const evidence = [...provenance.querySelectorAll('.coderef-assistant__evidence')].map(node => node.textContent)
  assert.ok(evidence.includes(COPY.evidenceStates), `evidence 行缺少四态：${JSON.stringify(evidence)}`)
  // 注入时间（store 写 states 时落的 at）与统计范围（来自 stateDetail.scope，与卡片第二层同源）。
  assert.match(text, new RegExp(`${COPY.statesSeenAt}今天 \\d{2}:\\d{2}`))
  assert.ok(text.includes(`${COPY.statesScope}深检 · 覆盖 113 文件`), `缺统计范围：${text}`)
  // 最近更新仍照常显示。
  assert.ok(text.includes(COPY.lastUpdate))
  await unmount()
})

test('#22 四态没带 stateDetail：来源区只写注入来源与收到时间，不编造统计范围', async () => {
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publishStates(sessionId, INJECTED)
  })
  const text = sectionByTitle(container, COPY.provenance).textContent
  assert.ok(text.includes(COPY.evidenceStates))
  assert.ok(text.includes(COPY.statesSeenAt))
  assert.ok(!text.includes(COPY.statesScope), '没有 scope 字段时不应画统计范围')
  assert.ok(!text.includes(COPY.noEvidence))
  await unmount()
})

test('#22 四态与工具结果并存：四类来源都列出，互不替代', async () => {
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publishStates(sessionId, INJECTED)
    store.publish(sessionId, 'metrics', {
      text: '- 规范遵守率：不可算（分母为 0）\n- 跑偏率：20%',
      isError: false,
      state: '',
    })
  })
  const provenance = sectionByTitle(container, COPY.provenance)
  const text = provenance.textContent
  assert.ok(text.includes(COPY.evidenceStates), '缺四态来源')
  assert.ok(text.includes(COPY.evidenceMetrics), '缺度量来源')
  const overview = sectionByTitle(container, COPY.overview)
  assert.ok(overview.textContent.includes('规范遵守率'), '度量指标行应照常显示')
  assert.ok(!overview.textContent.includes(COPY.noMetrics), '有度量指标时不应画空态')
  await unmount()
})

test('#22 全空时仍用原空态文案', async () => {
  const { container, unmount } = await mountPanel(() => {})
  const provenance = sectionByTitle(container, COPY.provenance)
  assert.equal(provenance.querySelectorAll('.coderef-assistant__empty').length, 1)
  assert.ok(provenance.textContent.includes(COPY.noEvidence))
  assert.ok(!provenance.textContent.includes(COPY.evidenceStates))
  await unmount()
})

test('#21 梦空态文案如实：默认关闭、要开 dreamAutoRun、需手动触发，不声称后台定时运行', async () => {
  const { container, unmount } = await mountPanel(() => {})
  const observations = sectionByTitle(container, COPY.observations)
  assert.ok(observations, '观察区块应当渲染')
  assert.equal(observations.querySelectorAll('.coderef-assistant__empty').length, 1, '空态应走空提示')
  const text = observations.textContent
  assert.ok(text.includes(COPY.dreamOff), `空态没有说明自动梦默认关闭：${text}`)
  assert.ok(text.includes('dreamAutoRun'), `空态没有说明需要开启 dreamAutoRun：${text}`)
  assert.ok(text.includes('coderef_dream'), `空态没有说明要手动触发 coderef_dream：${text}`)
  assert.ok(text.includes('coderef_operation_memory'), `空态没有提到 coderef_operation_memory：${text}`)
  // 旧文案里与实现不符的说法一条都不能留。
  for (const claim of ['后台自己醒着', '每 2 小时', '每 6 小时', '就会出现在这里', 'dreamAutoIntervalMs']) {
    assert.ok(!text.includes(claim), `梦空态仍在声称「${claim}」：${text}`)
  }
  await unmount()
})

test('#21 有工具卡结果时现有展示不回归：梦/记忆分段照常标「还没核实」', async () => {
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publish(sessionId, 'memory', {
      text: '- 踩过的坑（1 项）\n  - 异步写 store 会自转\n',
      isError: false,
      state: '',
    })
  })
  const observations = sectionByTitle(container, COPY.observations)
  const text = observations.textContent
  assert.ok(text.includes('踩过的坑'), `记忆分段应照常显示：${text}`)
  assert.ok(text.includes('还没核实'), '观察条目应标「还没核实」')
  assert.ok(!text.includes('dreamAutoRun'), '有记忆结果时不应再画梦的空态文案')
  await unmount()
})
