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

// ── 就地看条目 vs 打开完整报告：两个入口必须各自成立 ──────────────────────────
//
// 原来的行为是「看具体条目」点下去只冒出「打开完整人话报告」，名字与动作不符，
// 而且要点三层才看到文件。下面把新约定钉住：有条目就地列前 5 条（超出说还剩几条），
// 报告页是并列入口，两者互不替代。

/** 记录 count 插值的 t：测试既要看键，也要看「还有几条」。 */
const tRec = (key, values) => (values && values.count !== undefined ? `${key}|${values.count}` : key)
/** 取某一行的第二层。 */
const layer2Of = (rows, key) => rows.find(row => row.props['data-key'] === key).props.children[1]
/** 第二层里非空子节点。 */
const kids = node => node.props.children.filter(child => child !== null && child !== undefined)
/** 按类名找第二层里的某个节点（支持复合类名，按空格分词匹配）。 */
const byClass = (node, className) => kids(node)
  .find(child => child.props && String(child.props.className ?? '').split(' ').includes(className))

/** 7 条明细 + 报告页：条目数超过就地展示上限。 */
const DETAILS = {
  audit: '注意：4 条高危都是误报，另有 15 条可商量',
  report: '注意：审计 113 文件，高危 7 / 中危 0 / 低危 0',
  governance: '不适用：治理还没启动过',
  innovation: '无法判断：尚未分析',
  stateDetail: JSON.stringify({
    report: {
      items: ['一', '二', '三', '四', '五', '六', '七'],
      page: 'D:\\.coderef\\report\\plain\\index.html',
    },
  }),
  at: Date.now(),
}

check('就地展开：条目只在卡片里列前 5 条，超出如实说还有几条', () => {
  const { items, detailError } = buildFourStateItems(DETAILS)
  const rows = rowsOf(FourStatesCard({
    t: tRec, items, detailError, hidden: [], open: ['report'], deep: [],
  }))
  const layer2 = layer2Of(rows, 'report')
  // 没点「看具体条目」之前，条目一条都不出现。
  assert.equal(byClass(layer2, 'coderef-states__layer3'), undefined)

  const deepRows = rowsOf(FourStatesCard({
    t: tRec, items, detailError, hidden: [], open: ['report'], deep: ['report'],
  }))
  const deepLayer2 = layer2Of(deepRows, 'report')
  const layer3 = byClass(deepLayer2, 'coderef-states__layer3')
  assert.ok(layer3, '点下去要真的在卡片里看到条目')
  assert.equal(layer3.props.children.length, 5, '就地最多 5 条')
  assert.equal(layer3.props.children[0].props.children, '一')
  const more = byClass(deepLayer2, 'coderef-states__entries-more')
  assert.ok(more, '超出上限要有「还有几条」')
  assert.equal(more.props.children, 'states.entriesMore|2')
})

check('报告页入口与条目按钮并列，不藏在「看具体条目」后面', () => {
  const { items, detailError } = buildFourStateItems(DETAILS)
  const rows = rowsOf(FourStatesCard({
    t: tRec, items, detailError, hidden: [], open: ['report'], deep: [],
  }))
  const layer2 = layer2Of(rows, 'report')
  // 还未展开条目，报告页按钮就已经在第二层。
  assert.ok(byClass(layer2, 'coderef-states__open-page'))
  assert.ok(byClass(layer2, 'coderef-states__more'))
})

check('两种入口互不替代：展开条目不打开文件，打开文件不展开条目', () => {
  const { items, detailError } = buildFourStateItems(DETAILS)
  const openedPages = []
  const toggledKeys = []
  const rows = rowsOf(FourStatesCard({
    t: tRec,
    items,
    detailError,
    hidden: [],
    open: ['report'],
    deep: [],
    onToggleDeep: key => toggledKeys.push(key),
    onOpenPage: path => openedPages.push(path),
  }))
  const layer2 = layer2Of(rows, 'report')
  const stop = { stopPropagation() {} }

  byClass(layer2, 'coderef-states__more').props.onClick(stop)
  assert.deepEqual(toggledKeys, ['report'], '点条目按钮只切条目')
  assert.deepEqual(openedPages, [], '点条目按钮不得顺手打开文件')

  byClass(layer2, 'coderef-states__open-page').props.onClick(stop)
  assert.deepEqual(openedPages, ['D:\\.coderef\\report\\plain\\index.html'])
  assert.deepEqual(toggledKeys, ['report'], '打开文件不得顺手切条目')
})

check('只有计数没有条目的行：不画「看具体条目」，第二层说明明细在报告里', () => {
  // 真实环境常见形状：只有报告页与统计行，没有 reportTop / items。
  const { items, detailError } = buildFourStateItems({
    ...STATES,
    reportTop: '',
  })
  const rows = rowsOf(FourStatesCard({
    t: tRec, items, detailError, hidden: [], open: ['report'], deep: [],
  }))
  const layer2 = layer2Of(rows, 'report')
  assert.equal(byClass(layer2, 'coderef-states__more'), undefined, '没有条目就不得有「看具体条目」')
  assert.ok(byClass(layer2, 'coderef-states__open-page'), '报告页入口照常存在')
  const note = byClass(layer2, 'coderef-states__count-only')
  assert.equal(note.props.children, 'states.countOnlyPage')
})

check('既无条目也无报告页的行：不画两个入口里的任何一个，并如实说明', () => {
  const { items, detailError } = buildFourStateItems(STATES)
  const rows = rowsOf(FourStatesCard({
    t: tRec, items, detailError, hidden: [], open: ['governance'], deep: [],
  }))
  const layer2 = layer2Of(rows, 'governance')
  assert.equal(byClass(layer2, 'coderef-states__more'), undefined)
  assert.equal(byClass(layer2, 'coderef-states__open-page'), undefined)
  assert.equal(byClass(layer2, 'coderef-states__count-only').props.children, 'states.countOnlyNone')
})

check('判据一致：四行用同一把尺子量「有没有条目」', () => {
  // 同一份数据里，条目来自 stateDetail.items 与来自 reportTop 的行表现相同；
  // 没有条目的行无论哪一态都不画按钮。这里把四行的「有无条目」与按钮是否出现一一对齐。
  const { items, detailError } = buildFourStateItems({
    ...STATES,
    stateDetail: JSON.stringify({ audit: { items: ['误报一', '误报二'] } }),
  })
  for (const item of items) {
    const rows = rowsOf(FourStatesCard({
      t: tRec, items, detailError, hidden: [], open: [item.key], deep: [],
    }))
    const layer2 = layer2Of(rows, item.key)
    const button = byClass(layer2, 'coderef-states__more')
    assert.equal(button !== undefined, item.entries.length > 0, `${item.key} 的按钮要与条目数据一致`)
  }
})

check('innovation 明细为对象数组：取 name/title + module 拼成可读条目，不丢也不出 [object Object]', () => {
  const { items } = buildFourStateItems({
    ...STATES,
    innovation: '注意：2 个模块缺设计资产',
    stateDetail: JSON.stringify({
      innovation: {
        items: [
          { name: '未登记设计资产', module: 'coderef-ui' },
          { title: '缺少接口边界', module: 'coderef-dsh' },
          // 空串 / 纯空白的 name 不能把有效 title 顶掉（?? 只挡 null/undefined）
          { name: '', title: '空串 name 不丢 title', module: 'coderef-ui' },
          { name: '   ', title: '纯空白 name 不丢 title' },
          { name: '只有标题的缺口' },
          { module: '只有模块的缺口' },
          { name: '', module: '' },
          null,
          '纯字符串条目',
        ],
      },
    }),
  })
  const innovation = items.find(item => item.key === 'innovation')
  assert.deepEqual(innovation.entries, [
    '未登记设计资产（coderef-ui）',
    '缺少接口边界（coderef-dsh）',
    '空串 name 不丢 title（coderef-ui）',
    '纯空白 name 不丢 title',
    '只有标题的缺口',
    '只有模块的缺口',
    '纯字符串条目',
  ])
  // 卡片第三层真的画出这些条目（对象没有被过滤掉，也没有变成 [object Object]）。
  const rows = rowsOf(FourStatesCard({
    t: tRec, items, detailError: null, hidden: [], open: ['innovation'], deep: ['innovation'],
  }))
  const layer2 = rows.find(row => row.props['data-key'] === 'innovation').props.children[1]
  const layer3 = byClass(layer2, 'coderef-states__layer3')
  assert.ok(layer3, 'innovation 应有就地条目层')
  // 就地层最多列 FOUR_STATE_ENTRY_LIMIT(5) 条，超出部分另说「还有几条」。
  const limit = 5
  assert.deepEqual(layer3.props.children.map(node => node.props.children), innovation.entries.slice(0, limit))
  assert.ok(innovation.entries.includes('空串 name 不丢 title（coderef-ui）'), '空串 name 的条目不能丢')
  assert.ok(!JSON.stringify(layer3).includes('[object Object]'))
})

check('新老注入并存时条目去重：同一件事不说两遍', () => {
  // Host 过渡期可能同时发 `四态明细.items` 和旧的 `报告高危` 行，内容会重叠。
  const { items } = buildFourStateItems({
    ...STATES,
    stateDetail: JSON.stringify({
      report: { items: ['命令注入（collector.js）', '硬编码凭据（index.js）'] },
    }),
  })
  const report = items.find(item => item.key === 'report')
  assert.equal(report.entries.length, 2)
  assert.equal(report.entries[0], '命令注入（collector.js）')
})

console.log(`\n  ${passed} checks passed`)
