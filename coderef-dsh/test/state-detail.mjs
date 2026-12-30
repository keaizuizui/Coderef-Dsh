/**
 * 四态明细投影。
 *
 * 这个模块最容易犯的错是「把状态说成结论」：明明还没跑，却给出一串数字；
 * 或者四行说 A、明细说 B。所以测试重点不在字段齐全，而在**不许造**。
 */
import assert from 'node:assert/strict'

import { buildStateDetail } from '../src/context/state-detail.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const parse = json => JSON.parse(json)

/** 按本机本地时区把时间戳格式化成与 state-detail 的 when() 同形的 `YYYY-MM-DD HH:MM`。 */
function localStamp(ts) {
  const d = new Date(ts)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

check('什么都拿不到时返回 null（不注入空行）', () => {
  assert.equal(buildStateDetail({}), null)
  assert.equal(buildStateDetail({ resident: null, report: null, governance: null, innovation: null }), null)
})

check('审计没有本轮深检时，回落到审计产物的文件数', () => {
  const detail = parse(buildStateDetail({
    report: { available: true, totalFiles: 113, high: 4, medium: 15, low: 1, scanTs: '2026-12-06 10:22' },
  }))
  assert.match(detail.audit.scope, /审计 113 文件/)
  assert.equal(detail.report.scope.includes('113'), true)
})

check('审计明细不造条目：top 为空时不给 levels 键', () => {
  const detail = parse(buildStateDetail({
    report: { available: true, totalFiles: 10, high: 2, top: [] },
  }))
  assert.equal('levels' in detail.report, false)
  assert.equal('items' in detail.report, false)
})

check('有 top 条目时只给类别，不给标题与件数', () => {
  const top = [
    { title: 'SQL注入风险', file: 'app.py', severity: 'high' },
    { title: '硬编码密码', file: 'src/config.js', severity: 'critical' },
    { title: '弱随机', file: 'b.js', severity: 'medium' },
  ]
  const json = buildStateDetail({
    report: { available: true, totalFiles: 10, high: 5, top },
  })
  const detail = parse(json)
  assert.deepEqual(detail.report.levels, ['高危', '中危'])
  assert.equal('items' in detail.report, false)
  assert.doesNotMatch(json, /SQL注入风险|硬编码密码|app\.py|config\.js/)
  assert.doesNotMatch(json, /高危 \d|中危 \d|低危 \d/)
})

check('blocker 也要算高危（与 audit.js 的 SEVERITY_ORDER 同口径）', () => {
  const detail = parse(buildStateDetail({
    report: {
      available: true,
      totalFiles: 3,
      top: [{ title: '密钥明文落盘', file: 'core/a.py', severity: 'blocker' }],
    },
  }))
  assert.deepEqual(detail.report.levels, ['高危'])
})

check('明细不下发报告页路径：页面入口由单独的注入行给', () => {
  const withPage = parse(buildStateDetail({
    report: { available: true, totalFiles: 1, high: 0, htmlPath: 'D:/x/index.html' },
  }))
  assert.equal('page' in withPage.report, false)
  assert.equal('page' in withPage.audit, false)
  assert.doesNotMatch(JSON.stringify(withPage), /index\.html/)
})

check('治理只报实数；没有 issues 就不造条目', () => {
  const detail = parse(buildStateDetail({
    governance: { open: 2, confirmed: 0, summary: '2 条待你确认' },
  }))
  assert.equal(detail.governance.scope, '待确认 2 条 · 已确认 0 条')
  assert.equal('items' in detail.governance, false)
})

check('治理完全没有数字时，转述 summary 而不是编 0', () => {
  const detail = parse(buildStateDetail({
    governance: { summary: '治理还没启动过' },
  }))
  assert.equal(detail.governance.scope, '治理还没启动过')
  assert.equal('scope' in detail.governance, true)
})

check('创新 idle 时不给假数字，只转述状态', () => {
  const detail = parse(buildStateDetail({
    innovation: { kind: 'idle', summary: '尚未分析', total: 0, gaps: 0 },
  }))
  // 这一条最要紧：total/gaps 有值（都是 0）也不能写成「识别 0 项」，
  // 那会被读成「分析过且没有」，而事实是「还没分析」。
  assert.equal(detail.innovation.scope, '尚未分析')
})

check('创新 ok 时才给设计数与缺口数', () => {
  const detail = parse(buildStateDetail({
    innovation: { kind: 'ok', total: 4, gaps: 30, summary: '识别 4 项设计' },
  }))
  assert.match(detail.innovation.scope, /识别 4 项设计/)
  assert.match(detail.innovation.scope, /传播缺口 30 处/)
})

check('输出必须是单行（注入按行解析）', () => {
  const json = buildStateDetail({
    report: { available: true, totalFiles: 113, high: 4, top: [{ title: '含\n换行的标题' }] },
    governance: { open: 2, confirmed: 0 },
  })
  assert.equal(json.includes('\n'), false)
})

check('时间戳能转成可读时间，拿不到就不写 at', () => {
  const ts = Date.UTC(2026, 11, 6, 2, 0)
  const detail = parse(buildStateDetail({
    resident: { at: ts, high: 3 },
  }))
  // 按本机本地时区换算出的完整时刻（不写死 UTC 日期，换时区也不假失败）。
  assert.equal(detail.audit.at, localStamp(ts))
  assert.match(detail.audit.at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  const noAt = parse(buildStateDetail({
    resident: { high: 3 },
  }))
  assert.equal('at' in noAt.audit, false)
})

check('专项改造待签阶段下发为独立字段，策略下发到根', () => {
  const detail = parse(buildStateDetail({
    report: { available: true, totalFiles: 3, high: 0 },
    confirmMode: 'strict',
    retrofitSignable: [
      { id: 'derive', title: '持续推导' },
      { id: '', title: '没有阶段 id' },
    ],
  }))
  assert.equal(detail.confirmMode, 'strict')
  assert.deepEqual(detail.retrofitSignable, [{ id: 'derive', title: '持续推导' }])
  const auto = parse(buildStateDetail({
    report: { available: true, totalFiles: 3, high: 0 },
    confirmMode: 'auto',
  }))
  assert.equal(auto.confirmMode, 'auto')
  assert.equal('retrofitSignable' in auto, false)
})

check('畸形输入不抛', () => {
  assert.doesNotThrow(() => buildStateDetail({ report: 'not-an-object' }))
  assert.doesNotThrow(() => buildStateDetail({ innovation: 42 }))
  assert.doesNotThrow(() => buildStateDetail({ resident: undefined, report: { top: 'x' } }))
})

check('创新传播（inn 真实形状）：at/scope/缺口数/明细都投影出来', () => {
  const detail = parse(buildStateDetail({
    innovation: {
      kind: 'attention',
      status: 'attention',
      at: Date.UTC(2026, 11, 30, 2, 0),
      scope: '扫描 17 文件 / 11301 行 · 传播缺口 3 处',
      gaps: 3,
      items: [
        { name: 'generate 缺少 输入校验链 模式', module: 'generate' },
        { name: 'fetch 缺少 重试/回退逻辑 模式', module: 'fetch' },
        { name: 'routing 缺少 LLM 调用能力 模式', module: 'routing' },
        { name: '第 4 条不进明细', module: 'extra' },
      ],
      summary: '发现 3 处传播缺口：generate 缺少 输入校验链 模式 等',
    },
  }))
  assert.match(detail.innovation.at, new RegExp(`^${localStamp(Date.UTC(2026, 11, 30, 2, 0)).slice(0, 10)}`))
  assert.match(detail.innovation.scope, /扫描 17 文件 \/ 11301 行 · 传播缺口 3 处/)
  assert.equal(detail.innovation.gaps, 3)
  assert.deepEqual(detail.innovation.items, [
    { name: 'generate 缺少 输入校验链 模式', module: 'generate' },
    { name: 'fetch 缺少 重试/回退逻辑 模式', module: 'fetch' },
    { name: 'routing 缺少 LLM 调用能力 模式', module: 'routing' },
  ])
  // 下钻工具名与真实数据源一致：内核 inn 检测器是 coderef_scan(tool="inn")
  assert.equal(detail.innovation.tool, 'coderef_scan')
  assert.deepEqual(detail.innovation.toolArgs, { tool: 'inn' })
})

check('创新传播：0 缺口给 0 处、不给 items；未运行/失败不给假数字', () => {
  const ok = parse(buildStateDetail({
    innovation: {
      kind: 'ok', status: 'ok', at: Date.UTC(2026, 11, 30, 2, 0),
      scope: '扫描 17 文件 / 11301 行 · 传播缺口 0 处', gaps: 0,
      items: [], summary: '扫描了 17 个文件，没发现传播缺口（0 处）',
    },
  }))
  assert.equal(ok.innovation.gaps, 0)
  assert.equal('items' in ok.innovation, false)
  assert.match(ok.innovation.scope, /传播缺口 0 处/)

  const failed = parse(buildStateDetail({
    innovation: {
      kind: 'failed', status: 'unknown', at: 0, gaps: null, items: [],
      scope: '未运行/无法判断：内核超时',
      summary: '创新传播扫描失败，无法判断有没有缺口：内核超时',
    },
  }))
  assert.match(failed.innovation.scope, /无法判断/)
  assert.equal('items' in failed.innovation, false)
  assert.equal('gaps' in failed.innovation, false)
  assert.equal('at' in failed.innovation, false)
})

console.log(`\n  ${passed} checks passed`)
