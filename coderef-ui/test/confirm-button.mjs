/**
 * 治理签字入口的闸门与真实调用路径。
 *
 * 这不是「按钮在不在」的 DOM 测试：还要证明
 *   - auto 下不画（auto 的意思是 AI 自己推进，不向人要决定）；
 *   - review/strict 且明细真给了 issue id 才画；
 *   - 没 id / 没通路时不画，并说清原因；
 *   - 点击会把带工具名和 id 的消息发出去（Client 不能直调 Host 工具，只能发显式 prompt）。
 *
 * 运行：node test/confirm-button.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  buildFourStateItems, buildRetrofitSignState, FourStatesCard,
  invokeGovConfirm, invokeRetrofitSign,
} from '../src/client/cards.js'

/** 真实中文文案来自 locale，不用测试里自造的句子冒充。 */
const zh = JSON.parse(readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8'))
const localeT = (key, values) => {
  let text = zh.coderefUi[key] ?? key
  if (values) {
    for (const [name, value] of Object.entries(values)) text = text.split(`{${name}}`).join(String(value))
  }
  return text
}

/** 保留 key 并拼上插值值，便于断言渲染到了哪一个 id / 原因。 */
const t = (key, values) => {
  if (!values) return key
  return `${key}|${Object.values(values).join(',')}`
}

const REVIEW_LINE = '注意：有 1 件事等你拿主意，你还没回复'
const AUTO_LINE = '注意：有 1 个老问题在手上（confirm=auto，不用你点头，我按判定往下走）'

/** 造一份注入：治理行 + 可选的四态明细。id 只来自 stateDetail 的真实字段。 */
function states({ governance = REVIEW_LINE, signable, pending = 0, confirmMode, retrofitSignable, retrofit } = {}) {
  const entry = { scope: `待确认 ${pending} 条 · 已确认 0 条`, pending }
  if (signable !== undefined) entry.signable = signable
  if (confirmMode !== undefined) entry.confirmMode = confirmMode
  const detail = { governance: entry }
  if (retrofitSignable !== undefined) detail.retrofitSignable = retrofitSignable
  if (confirmMode !== undefined) detail.confirmMode = confirmMode
  return {
    audit: '正常：无退化',
    report: '正常：审计 113 文件，没发现问题',
    governance,
    innovation: '无法判断：尚未分析',
    retrofit,
    stateDetail: JSON.stringify(detail),
    at: Date.now(),
  }
}

const rowsOf = element => element.props.children
  .filter(node => node !== null && node !== undefined && node.props)
  .filter(node => String(node.props.className ?? '').startsWith('coderef-states__row'))

const layer2Of = (rows, key) => rows.find(row => row.props['data-key'] === key).props.children[1]

const kids = node => node.props.children.filter(child => child !== null && child !== undefined)

const byClass = (node, className) => kids(node)
  .find(child => child.props && String(child.props.className ?? '').split(' ').includes(className))

const SIGNED = [{ id: 'GOV-0001', title: '同构重复（context,resident）' }]

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

await check('auto 模式：明细里就算有 id 也不画签字按钮', () => {
  const { items, detailError } = buildFourStateItems(states({ governance: AUTO_LINE, signable: SIGNED }))
  const gov = items.find(item => item.key === 'governance')
  assert.equal(gov.confirmMode, 'auto')
  assert.equal(gov.signable.length, 1)
  const rows = rowsOf(FourStatesCard({
    t, items, detailError, hidden: [], open: ['governance'], deep: [], onConfirm: () => {},
  }))
  const layer2 = layer2Of(rows, 'governance')
  assert.equal(byClass(layer2, 'coderef-states__confirm'), undefined)
  // auto 下也不写「本该签」的说明，免得又变成一种诱导。
  assert.equal(byClass(layer2, 'coderef-states__confirm-none'), undefined)
})

await check('review 模式：有明确 id 时画按钮，且只有治理行有', () => {
  const { items, detailError } = buildFourStateItems(states({ signable: SIGNED, pending: 1 }))
  assert.equal(items.find(item => item.key === 'governance').confirmMode, 'review')
  const rows = rowsOf(FourStatesCard({
    t, items, detailError, hidden: [], open: items.map(item => item.key), deep: [], onConfirm: () => {},
  }))
  const button = byClass(layer2Of(rows, 'governance'), 'coderef-states__confirm')
  assert.ok(button, 'review + id 时必须有签字入口')
  assert.equal(button.props.children, 'states.confirmItem|同构重复（context,resident）')
  for (const key of ['audit', 'report', 'innovation']) {
    assert.equal(byClass(layer2Of(rows, key), 'coderef-states__confirm'), undefined)
  }
})

await check('strict 模式：显式字段也认，按钮同样出现', () => {
  const { items, detailError } = buildFourStateItems(states({ signable: SIGNED, confirmMode: 'strict' }))
  assert.equal(items.find(item => item.key === 'governance').confirmMode, 'strict')
  const rows = rowsOf(FourStatesCard({
    t, items, detailError, hidden: [], open: ['governance'], deep: [], onConfirm: () => {},
  }))
  assert.ok(byClass(layer2Of(rows, 'governance'), 'coderef-states__confirm'))
})

await check('review 与 strict 前端形状一致：多出的自签闸在 Host 侧，不在按钮上', () => {
  const render = mode => {
    const { items, detailError } = buildFourStateItems(states({ signable: SIGNED, confirmMode: mode }))
    const rows = rowsOf(FourStatesCard({
      t, items, detailError, hidden: [], open: ['governance'], deep: [], onConfirm: () => {},
    }))
    const button = byClass(layer2Of(rows, 'governance'), 'coderef-states__confirm')
    return { mode: items.find(item => item.key === 'governance').confirmMode, label: button.props.children }
  }
  assert.deepEqual(render('review'), { mode: 'review', label: 'states.confirmItem|同构重复（context,resident）' })
  assert.deepEqual(render('strict'), { mode: 'strict', label: 'states.confirmItem|同构重复（context,resident）' })
})

await check('没有条目 id：不画按钮，写明原因', () => {
  // 这正是当前 Host 注入的真实形状：只有 pending + 标题，没有 id。
  const { items, detailError } = buildFourStateItems(states({ pending: 1 }))
  assert.equal(items.find(item => item.key === 'governance').signable.length, 0)
  const rows = rowsOf(FourStatesCard({
    t, items, detailError, hidden: [], open: ['governance'], deep: [], onConfirm: () => {},
  }))
  const layer2 = layer2Of(rows, 'governance')
  assert.equal(byClass(layer2, 'coderef-states__confirm'), undefined)
  assert.equal(byClass(layer2, 'coderef-states__confirm-none').props.children, 'states.confirmNoId')
})

await check('会话没有签字通路：有 id 也不画装饰按钮', () => {
  const { items, detailError } = buildFourStateItems(states({ signable: SIGNED }))
  const rows = rowsOf(FourStatesCard({
    t, items, detailError, hidden: [], open: ['governance'], deep: [],
  }))
  const layer2 = layer2Of(rows, 'governance')
  assert.equal(byClass(layer2, 'coderef-states__confirm'), undefined)
  assert.equal(byClass(layer2, 'coderef-states__confirm-none').props.children, 'states.confirmNoTool')
})

await check('点击按钮发出人话请求：先给原文，再由本人说确认人', async () => {
  const prompts = []
  const askAssistant = async (text) => { prompts.push(text); return { ok: true } }
  const onConfirm = target => invokeGovConfirm(askAssistant, target, localeT)
  const { items, detailError } = buildFourStateItems(states({ signable: SIGNED }))
  const rows = rowsOf(FourStatesCard({
    t, items, detailError, hidden: [], open: ['governance'], deep: [], onConfirm,
  }))
  const button = byClass(layer2Of(rows, 'governance'), 'coderef-states__confirm')
  await button.props.onClick({ stopPropagation() {} })

  assert.equal(prompts.length, 1, '点击必须真的发一条消息，不是只改 DOM')
  assert.match(prompts[0], /原文/, '人要先看到内容')
  assert.match(prompts[0], /确认人/, '确认人必须说人话，不暴露字段名')
  assert.match(prompts[0], /不要替我写/, 'AI 不能代填')
  assert.doesNotMatch(prompts[0], /confirmedBy|coderef_gov_confirm/, '人话入口不暴露工具名和字段名')
})

console.log('\n# 专项改造签字入口（与治理签字分开）')

const RETROFIT_STAGE = [{ id: 'derive', title: '持续推导' }]

await check('auto 模式：专项改造待签仍给入口（这是链自带的确认门）', () => {
  const got = buildRetrofitSignState(states({
    confirmMode: 'auto',
    retrofitSignable: RETROFIT_STAGE,
    retrofit: '"初衷 vs 实际"查到「该不该这样」，等你点头。要看清单吗？',
  }))
  assert.deepEqual(got.targets, [{ id: 'derive', title: '持续推导', kind: 'retrofit' }])
})

await check('专项改造签字目标只认真实 pending，和 confirm 配置无关', () => {
  for (const confirmMode of ['auto', 'review', 'strict', undefined]) {
    const got = buildRetrofitSignState(states({
      confirmMode,
      retrofitSignable: RETROFIT_STAGE,
    }))
    assert.deepEqual(got.targets, [{ id: 'derive', title: '持续推导', kind: 'retrofit' }])
  }
  const none = buildRetrofitSignState(states({ confirmMode: 'strict' }))
  assert.deepEqual(none.targets, [])
})

await check('专项改造签字也用人话：先念原文，再由本人说确认人', async () => {
  const prompts = []
  const askAssistant = async (text) => { prompts.push(text); return { ok: true } }
  const { targets } = buildRetrofitSignState(states({
    confirmMode: 'strict',
    retrofitSignable: RETROFIT_STAGE,
  }))
  await invokeRetrofitSign(askAssistant, targets[0], localeT)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /原文/)
  assert.match(prompts[0], /持续推导/)
  assert.match(prompts[0], /确认人/)
  assert.match(prompts[0], /不要替我写/)
  assert.doesNotMatch(prompts[0], /confirmedBy|coderef_retrofit_sign|coderef_gov_confirm/)
})

console.log(`\n${passed} checks passed`)
