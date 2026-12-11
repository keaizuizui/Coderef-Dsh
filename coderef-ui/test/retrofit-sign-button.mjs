/**
 * 侧栏专项改造签字按钮：DOM 元素树 + 点击路径的确定性脚本测试。
 *
 * 浏览器端到端点击不稳定时，这里用同一份生产渲染函数给出确定性证据：
 *   - 真有待签阶段时，侧栏流程行里画出 coderef-states__confirm 按钮；
 *   - 没有 pending / 没有签字通路时不画（流程行本身仍在）；
 *   - auto 模式也画：专项改造链自带 confirmedBy 确认门，不受治理 confirm 配置影响；
 *   - 点击只发一条 prompt，包含 coderef_retrofit_sign、阶段 id/title、本人 confirmedBy，
 *     绝不误调 coderef_gov_confirm；失败时把原因写回侧栏提示。
 *
 * AssistantBody 用了 React hooks，Node 里没法直接渲染；生产侧已把这一行的渲染
 * 抽成 cards.js 的 buildRetrofitFlow，本测试断言的就是侧栏实际使用的那个节点。
 *
 * 运行：node test/retrofit-sign-button.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { buildRetrofitFlow } from '../src/client/cards.js'

/** 用真实中文文案，断言里看到的就是用户会看到的 prompt。 */
const zh = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))
const localeT = (key, values) => {
  let text = zh.coderefUi[key] ?? key
  if (values) {
    for (const [name, value] of Object.entries(values)) text = text.split(`{${name}}`).join(String(value))
  }
  return text
}

/** 造一份带四态与专项改造行的 states 快照（形状与 store 注入一致）。 */
function states({ confirmMode, retrofitSignable, retrofit = '查到「该不该这样」，等你点头。要看清单吗？' } = {}) {
  const detail = {}
  if (retrofitSignable !== undefined) detail.retrofitSignable = retrofitSignable
  if (confirmMode !== undefined) detail.confirmMode = confirmMode
  return {
    audit: '正常：无退化',
    report: '正常：审计 113 文件，没发现问题',
    governance: '注意：有 1 件事等你拿主意，你还没回复',
    innovation: '无法判断：尚未分析',
    retrofit,
    stateDetail: JSON.stringify(detail),
    at: Date.now(),
  }
}

const RETROFIT_STAGE = [{ id: 'derive', title: '持续推导' }]

/** 侧栏这一行里的签字按钮（没有则返回 undefined）。 */
const buttonOf = node => node.props.children
  .filter(child => child !== null && child !== undefined && child.props)
  .find(child => child.props.className === 'coderef-states__confirm')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

await check('有待签阶段时，侧栏流程行画出专项改造签字按钮', () => {
  const node = buildRetrofitFlow(states({
    confirmMode: 'review',
    retrofitSignable: RETROFIT_STAGE,
  }), { askAssistant: async () => ({ ok: true }), t: localeT })
  assert.ok(node, '专项改造行必须在侧栏流程里')
  assert.equal(node.props.className, 'coderef-assistant__flow')
  assert.match(node.props.children[0].props.children, /^专项改造：/)

  const button = buttonOf(node)
  assert.ok(button, '真有待签阶段必须有签字入口')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props.className, 'coderef-states__confirm')
  assert.match(button.props.children, /持续推导/)
  assert.equal(button.props.title, button.props.children)
})

await check('没有 pending 时不画按钮，但专项改造行照常显示', () => {
  const node = buildRetrofitFlow(states(), {
    askAssistant: async () => ({ ok: true }),
    t: localeT,
  })
  assert.ok(node)
  assert.match(node.props.children[0].props.children, /^专项改造：/)
  assert.equal(buttonOf(node), undefined, '没有真实待签阶段不能画装饰按钮')
})

await check('auto 模式也画：专项改造的确认门不受治理 confirm 配置影响', () => {
  for (const confirmMode of ['auto', 'review', 'strict', undefined]) {
    const node = buildRetrofitFlow(states({
      confirmMode,
      retrofitSignable: RETROFIT_STAGE,
    }), { askAssistant: async () => ({ ok: true }), t: localeT })
    assert.ok(buttonOf(node), `${String(confirmMode)} 下也必须有入口`)
  }
})

await check('没有 askAssistant 通路时不画按钮', () => {
  const node = buildRetrofitFlow(states({ retrofitSignable: RETROFIT_STAGE }), { t: localeT })
  assert.ok(node)
  assert.equal(buttonOf(node), undefined)
})

await check('没有专项改造行时不产出流程节点', () => {
  const node = buildRetrofitFlow(states({
    retrofit: '',
    retrofitSignable: RETROFIT_STAGE,
  }), { askAssistant: async () => ({ ok: true }), t: localeT })
  assert.equal(node, null)
})

await check('点击按钮发出 coderef_retrofit_sign prompt，带阶段 id/title 与 confirmedBy 要求', async () => {
  const prompts = []
  const notices = []
  const askAssistant = async (text) => { prompts.push(text); return { ok: true } }
  const node = buildRetrofitFlow(states({
    confirmMode: 'auto',
    retrofitSignable: RETROFIT_STAGE,
  }), { askAssistant, t: localeT, setNotice: message => notices.push(message) })
  const button = buttonOf(node)
  assert.ok(button)

  let stopped = false
  await button.props.onClick({ stopPropagation: () => { stopped = true } })

  assert.ok(stopped, '点击不能冒泡误触整行展开')
  assert.equal(prompts.length, 1, '点击必须真的发一条消息，不是只改 DOM')
  assert.match(prompts[0], /coderef_retrofit_sign/)
  assert.match(prompts[0], /derive/)
  assert.match(prompts[0], /持续推导/)
  assert.match(prompts[0], /confirmedBy/)
  assert.doesNotMatch(prompts[0], /coderef_gov_confirm/, '专项改造不能误走治理签字工具')
  assert.deepEqual(notices, [])
})

await check('发送失败时把原因写回侧栏提示', async () => {
  const notices = []
  const node = buildRetrofitFlow(states({ retrofitSignable: RETROFIT_STAGE }), {
    askAssistant: async () => ({ ok: false, error: '会话没连上' }),
    t: localeT,
    setNotice: message => notices.push(message),
  })
  await buttonOf(node).props.onClick({})
  assert.deepEqual(notices, ['会话没连上'])
})

await check('生产侧栏仍从同一函数取这一行（没有第二套按钮）', () => {
  const source = readFileSync(new URL('../src/client/sidebar.js', import.meta.url), 'utf8')
  assert.match(source, /buildRetrofitFlow\(states, \{ askAssistant, t, setNotice \}\)/)
})

console.log(`\n${passed} checks passed`)
