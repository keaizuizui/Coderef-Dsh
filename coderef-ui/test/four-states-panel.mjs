/**
 * 四态侧栏面板（项目状态卡片）的验证。
 *
 * 重点同样不是「能渲染」，而是「有几层画几层、缺的那层不编」：
 * 第一层来自注入那四行；第二层只有收到时间与真实下发的明细字段；
 * 第三层只有 Host 真的给了条目/报告页才画入口。开关只改看不看，不改数据。
 *
 * 运行：node test/four-states-panel.mjs
 */
import assert from 'node:assert/strict'

import { buildFourStateItems, splitStateLine, FourStatesCard } from '../src/client/cards.js'
import { setStateHidden, publishStates, snapshotFor, __reset } from '../src/client/store.js'

/** 实测的真实注入形状（与 observer.parseInjection 的产物一致）。 */
const STATES = {
  audit: '注意：4 条高危都是误报，另有 15 条可商量',
  report: '注意：审计 113 文件，高危 4 / 中危 15 / 低危 1',
  governance: '不适用：治理还没启动过',
  innovation: '无法判断：尚未分析',
  reportTop: '命令注入（collector.js）；硬编码凭据（index.js）',
  reportPage: 'D:\\.coderef\\report\\plain\\index.html',
  at: Date.now(),
}

/** 极简 t：原样返回 key，测试只关心结构不关心文案。 */
const t = key => key

/** 从卡片元素（coderef-states 的 div）里取四行。 */
const rowsOf = element => element.props.children
  .filter(node => node !== null && node.props)
  .filter(node => String(node.props.className ?? '').startsWith('coderef-states__row'))

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

check('第一层：四行齐全，状态词与结论分开', () => {
  const { items } = buildFourStateItems(STATES)
  assert.equal(items.length, 4)
  assert.deepEqual(items.map(item => item.label), ['常驻审计', '人话报告', '屎山治理', '创新传播'])
  assert.equal(items[1].statusWord, '注意')
  assert.equal(items[1].summary, '审计 113 文件，高危 4 / 中危 15 / 低危 1')
  assert.equal(items[3].statusWord, '无法判断')
  assert.equal(items[3].summary, '尚未分析')
})

check('拆不出的状态词不当状态词，整行留在结论里', () => {
  const line = splitStateLine('深检通过：未发现变更退化')
  assert.equal(line.statusWord, '')
  assert.equal(line.summary, '深检通过：未发现变更退化')
})

check('过期标记被识别并从那句话里剥掉', () => {
  const line = splitStateLine('正常：扫描完成（数据可能过期）')
  assert.equal(line.stale, true)
  assert.equal(line.summary, '扫描完成')
})

check('没被注入的态如实说「没有」，不写「无问题」', () => {
  const { items } = buildFourStateItems({ audit: '正常：无退化', at: Date.now() })
  const report = items.find(item => item.key === 'report')
  assert.equal(report.injected, false)
  assert.equal(report.statusWord, '')
  assert.doesNotMatch(report.summary, /无问题|正常/)
})

check('第二层：来源与收到时间是真实拿到的', () => {
  const { items } = buildFourStateItems(STATES)
  const labels = items[0].facts.map(fact => fact.label)
  assert.ok(labels.includes('来源'))
  assert.ok(labels.includes('收到时间'))
  // 没有明细时不能凭空多出「数据时间 / 统计范围」
  assert.ok(!labels.includes('数据时间'))
  assert.ok(!labels.includes('统计范围'))
  assert.ok(items[0].factsNote.length > 0)
})

check('第二层：有明细才补数据时间与统计范围', () => {
  const { items, detailError } = buildFourStateItems({
    ...STATES,
    stateDetail: JSON.stringify({
      audit: { at: '2026-12-06 10:22', scope: '深检 · 覆盖 113 文件' },
    }),
  })
  assert.equal(detailError, null)
  const labels = items[0].facts.map(fact => fact.label)
  assert.ok(labels.includes('数据时间'))
  assert.ok(labels.includes('统计范围'))
  assert.equal(items[0].factsNote, '')
})

check('明细坏了要能看见：detailError 有值，第一层照常', () => {
  const { items, detailError } = buildFourStateItems({ ...STATES, stateDetail: '{不是 JSON' })
  assert.equal(typeof detailError, 'string')
  assert.ok(detailError.length > 0)
  assert.equal(items[0].summary, STATES.audit.slice(3))
})

check('第三层：人话报告有高危条目与报告页', () => {
  const { items } = buildFourStateItems(STATES)
  const report = items.find(item => item.key === 'report')
  assert.equal(report.entries.length, 2)
  assert.match(report.entries[0], /命令注入/)
  assert.match(report.page, /index\.html$/)
})

check('第三层：没数据的态不给空入口', () => {
  const { items } = buildFourStateItems(STATES)
  for (const key of ['audit', 'governance', 'innovation']) {
    const item = items.find(entry => entry.key === key)
    assert.equal(item.entries.length, 0)
    assert.equal(item.page, '')
  }
})

check('卡片：四行都在，关掉的那行灰显且带「已关闭」', () => {
  const { items, detailError } = buildFourStateItems(STATES)
  const element = FourStatesCard({ t, items, detailError, hidden: ['report'], open: [], deep: [] })
  const rows = rowsOf(element)
  assert.equal(rows.length, 4)
  const report = rows.find(row => row.props['data-key'] === 'report')
  assert.match(report.props.className, /is-off/)
  const head = report.props.children[0]
  const summary = head.props.children.find(node => node !== null && node.props.className === 'coderef-states__summary')
  assert.equal(summary.props.children, 'states.off')
})

check('卡片：关掉的行点不开，其它行点得开', () => {
  const { items, detailError } = buildFourStateItems(STATES)
  const element = FourStatesCard({ t, items, detailError, hidden: ['report'], open: [], deep: [] })
  const rows = rowsOf(element)
  const reportHead = rows.find(row => row.props['data-key'] === 'report').props.children[0]
  const auditHead = rows.find(row => row.props['data-key'] === 'audit').props.children[0]
  assert.equal(reportHead.props.onClick, undefined)
  assert.equal(typeof auditHead.props.onClick, 'function')
})

check('卡片：展开的行带第二层，再展开才有第三层', () => {
  const { items, detailError } = buildFourStateItems(STATES)
  const collapsed = rowsOf(FourStatesCard({ t, items, detailError, hidden: [], open: [], deep: [] }))
  assert.ok(collapsed.every(row => row.props.children[1] === null))

  const opened = rowsOf(FourStatesCard({ t, items, detailError, hidden: [], open: ['report'], deep: [] }))
  const report = opened.find(row => row.props['data-key'] === 'report')
  const layer2 = report.props.children[1]
  assert.ok(layer2 !== null)
  const more = layer2.props.children.filter(node => node !== null)
    .find(node => node.props.className === 'coderef-states__more')
  assert.ok(more, '有第三层数据时才有「看具体条目」')
  assert.equal(layer2.props.children.filter(node => node !== null)
    .some(node => node.props.className === 'coderef-states__layer3'), false)

  const deep = rowsOf(FourStatesCard({ t, items, detailError, hidden: [], open: ['report'], deep: ['report'] }))
  const deepRow = deep.find(row => row.props['data-key'] === 'report')
  const layer3 = deepRow.props.children[1].props.children.filter(node => node !== null)
    .find(node => node.props.className === 'coderef-states__layer3')
  assert.ok(layer3)
  assert.equal(layer3.props.children.length, 2)
})

check('卡片：没有第三层数据的态不画「看具体条目」', () => {
  const { items, detailError } = buildFourStateItems(STATES)
  const rows = rowsOf(FourStatesCard({ t, items, detailError, hidden: [], open: ['audit'], deep: [] }))
  const audit = rows.find(row => row.props['data-key'] === 'audit')
  const layer2 = audit.props.children[1]
  assert.equal(layer2.props.children.filter(node => node !== null)
    .some(node => node.props.className === 'coderef-states__more'), false)
})

check('开关持久化：关掉后快照里记着，水合后仍在', () => {
  const map = new Map()
  globalThis.localStorage = {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)) },
    removeItem: k => { map.delete(k) },
  }
  try {
    __reset()
    publishStates('s-panel', STATES)
    setStateHidden('s-panel', 'report', true)
    assert.deepEqual(snapshotFor('s-panel').statePrefs.hidden, ['report'])

    __reset()
    const hydrated = snapshotFor('s-panel')
    assert.deepEqual(hydrated.statePrefs.hidden, ['report'])
    // 关掉不等于数据消失：四态原文还在
    assert.equal(hydrated.states.report, STATES.report)

    setStateHidden('s-panel', 'report', false)
    assert.deepEqual(snapshotFor('s-panel').statePrefs.hidden, [])
    assert.equal(snapshotFor('s-panel').states.report, STATES.report)
  } finally {
    delete globalThis.localStorage
    __reset()
  }
})

check('开关跨会话沿用：新会话读全局默认', () => {
  const map = new Map()
  globalThis.localStorage = {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)) },
    removeItem: k => { map.delete(k) },
  }
  try {
    __reset()
    publishStates('s-a', STATES)
    setStateHidden('s-a', 'innovation', true)
    publishStates('s-b', STATES)
    assert.deepEqual(snapshotFor('s-b').statePrefs.hidden, ['innovation'])
  } finally {
    delete globalThis.localStorage
    __reset()
  }
})

check('非法 key 不写进开关表', () => {
  __reset()
  publishStates('s-bad', STATES)
  setStateHidden('s-bad', 'toString', true)
  assert.deepEqual(snapshotFor('s-bad').statePrefs.hidden, [])
})

console.log(`\n  ${passed} checks passed`)
