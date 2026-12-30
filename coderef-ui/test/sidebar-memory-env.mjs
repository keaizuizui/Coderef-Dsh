/**
 * 侧栏「梦注意到了什么」解析 coderef_operation_memory 环境事实（issue #29）。
 *
 * 背景：OperationMemoryCard 能显示 `[操作记忆] 环境事实（N 项…）`，但侧栏旧
 * parseMemorySections 只认梦笔记 5 个标签（确实的事/做法/规矩/坑/还没弄完的事），
 * 导致真实的 recover 输出被整段丢掉，侧栏只剩「我还没记下什么值得说的事」。
 * 这里用真实 recover 文本样本 + 原 5 种标签做 DOM 断言。
 *
 * 运行：node test/sidebar-memory-env.mjs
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

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { setElementFactory } = await import('../src/client/cards.js')
const { AssistantBody } = await import('../src/client/sidebar.js')
const store = await import('../src/client/store.js')

setElementFactory(React.createElement)
after(() => { dom.window.close() })

const OBS_TITLE = '梦注意到了什么'
const NO_OBS = '我还没记下什么值得说的事。'

/** 与内核 coderef_operation_memory(action="recover") 一致的分段文本样本。 */
const RECOVER_SAMPLE = [
  '[操作记忆] 环境事实（6 项，确定性扫描）',
  '- git：D:/Tools/Git/cmd/git.exe（env） 版本控制（可执行文件位置）',
  '- python：D:/Tools/python/python.exe（env） Python 解释器（可执行文件位置）',
  '- node：D:/Tools/node/node.exe（env） Node.js 运行时（可执行文件位置）',
  '- pnpm：D:/Tools/node/pnpm.cmd（env） 包管理器（可执行文件位置）',
  '- docker：D:/Program Files/Docker/docker.exe（env） 容器运行时（可执行文件位置）',
  '- gh：D:/Tools/gh/bin/gh.exe（env） GitHub CLI（可执行文件位置）',
  '提示：梦笔记是假设，引用前先核验 evidence；环境事实由确定性扫描得出。',
].join('\n')

const FIVE_LABELS_SAMPLE = [
  '- 确实的事（2 项）',
  '- 项目用 Node 24 + Python 3.10',
  '- 侧栏由 coderef-ui 渲染',
  '- 这个项目定下的做法（1 项）',
  '- 改动前先跑 doctor',
  '- 大家约好的规矩（1 项）',
  '- 不直接推送 main',
  '- 踩过的坑（1 项）',
  '- 插件版本号有 6 处要同步',
  '- 还没弄完的事（1 项）',
  '- 等市场审核合并',
].join('\n')

async function mountPanel(setup) {
  store.__reset()
  dom.window.localStorage.clear()
  const sessionId = `memory-env-${Math.random().toString(36).slice(2)}`
  if (typeof setup === 'function') setup(sessionId)
  const useAssistant = selector => selector(
    React.useSyncExternalStore(store.subscribe, () => store.snapshotFor(sessionId)),
  )
  const props = { sessionId, useAssistant, askAssistant: async () => ({ ok: true }), t: key => key }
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
  return { container, unmount }
}

function observationsSection(container) {
  return [...container.querySelectorAll('.coderef-assistant__section')]
    .find(node => node.querySelector('.coderef-assistant__section-title')?.textContent === OBS_TITLE) ?? null
}

test('#29 recover 的环境事实：侧栏显示「环境事实」分组与 6 条事实，不再空态', async () => {
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publish(sessionId, 'memory', { text: RECOVER_SAMPLE, isError: false, state: 'ok' })
  })
  const section = observationsSection(container)
  assert.ok(section, '「梦注意到了什么」区块应渲染')
  assert.ok(!section.textContent.includes(NO_OBS), `不应再显示空态：${section.textContent}`)
  const group = section.querySelector('.coderef-assistant__group')
  assert.ok(group, '应渲染出环境事实分组')
  assert.ok(group.querySelector('.coderef-assistant__group-title').textContent.includes('环境事实'))
  // 环境事实是确定性扫描：标签必须是「确定性扫描」，不能统一写成「还没核实」。
  const tag = group.querySelector('.coderef-assistant__tag')
  assert.ok(tag, '环境事实分组应有口径标签')
  assert.equal(tag.textContent, '确定性扫描')
  assert.equal(tag.getAttribute('data-tag'), 'deterministic')
  assert.ok(!group.textContent.includes('还没核实'))
  const items = [...group.querySelectorAll('.coderef-assistant__item')].map(node => node.textContent)
  assert.equal(items.length, 6, `应展示 6 条环境事实，实际 ${items.length}：${JSON.stringify(items)}`)
  assert.ok(items.some(text => text.startsWith('git：')))
  assert.ok(items.some(text => text.startsWith('node：')))
  assert.ok(!items.some(text => text.startsWith('提示：')), '提示行不是环境事实条目')
  await unmount()
})

test('#29 原有 5 种梦笔记标签继续按分组解析与展示', async () => {
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publish(sessionId, 'memory', { text: FIVE_LABELS_SAMPLE, isError: false, state: 'ok' })
  })
  const section = observationsSection(container)
  const groups = [...section.querySelectorAll('.coderef-assistant__group')]
  const titles = groups.map(g => g.querySelector('.coderef-assistant__group-title').textContent)
  for (const label of ['确实的事', '这个项目定下的做法', '大家约好的规矩', '踩过的坑', '还没弄完的事']) {
    assert.ok(titles.some(title => title.includes(label)), `缺少原有分组：${label}（实际 ${JSON.stringify(titles)}）`)
  }
  assert.ok(section.textContent.includes('项目用 Node 24 + Python 3.10'))
  assert.ok(section.textContent.includes('不直接推送 main'))
  // 梦笔记 / 人工观察分组继续标「还没核实」，不因环境事实的标签调整被改掉。
  const tags = groups.map(g => g.querySelector('.coderef-assistant__tag')?.textContent)
  assert.deepEqual(tags, ['还没核实', '还没核实', '还没核实', '还没核实', '还没核实'])
  await unmount()
})

test('#29 环境事实与 5 种标签并存时全部保留', async () => {
  const mixed = `${RECOVER_SAMPLE}\n${FIVE_LABELS_SAMPLE}`
  const { container, unmount } = await mountPanel((sessionId) => {
    store.publish(sessionId, 'memory', { text: mixed, isError: false, state: 'ok' })
  })
  const section = observationsSection(container)
  const titles = [...section.querySelectorAll('.coderef-assistant__group-title')].map(n => n.textContent)
  assert.equal(titles.length, 6, `应有 6 个分组：${JSON.stringify(titles)}`)
  const envGroup = [...section.querySelectorAll('.coderef-assistant__group')]
    .find(g => g.querySelector('.coderef-assistant__group-title').textContent.includes('环境事实'))
  assert.equal(envGroup.querySelectorAll('.coderef-assistant__item').length, 6)
  // 并存时按分组区分口径：环境事实=确定性扫描，其余 5 个梦笔记分组=还没核实。
  assert.equal(envGroup.querySelector('.coderef-assistant__tag').textContent, '确定性扫描')
  const otherTags = [...section.querySelectorAll('.coderef-assistant__group')]
    .filter(g => g !== envGroup)
    .map(g => g.querySelector('.coderef-assistant__tag').textContent)
  assert.equal(otherTags.length, 5)
  assert.ok(otherTags.every(text => text === '还没核实'), `梦笔记分组应保持「还没核实」：${JSON.stringify(otherTags)}`)
  await unmount()
})
