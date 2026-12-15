/**
 * 注入卫生：结论粒度只能到「类别」，不能把标题 / 文件名 / 路径 / 件数带进模型上下文。
 *
 * 背景：第二轮真模型 E2E 里，注入还带着
 *   `报告高危：根目录（e2e-fixture）；SQL注入风险（app.py）；SQL注入风险（app.py）`
 * 模型于是把「2 个高危」当成已有证据复述，工具都懒得调。
 *
 * 三条判据：
 *   1. report-detail 只留类别与指路，不带标题、文件名、路径、件数；
 *   2. 四态明细只下发类别（levels），不下发 items 标题与 page 路径；
 *   3. 整段注入里不出现 fixture 文件名/路径——哪怕用户自己的消息里提到了，
 *      插件也不把它抄回注入（用户原文本身不动）。
 */
import assert from 'node:assert/strict'

import { createPreStepHandler } from '../src/context/index.js'
import { buildStateDetail } from '../src/context/state-detail.js'
import { renderReportDetail } from '../src/context/report-detail.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 一份带「标题 + 文件名 + 路径」的报告产物，正是要剥掉的那种。 */
const STATUS = {
  available: true,
  totalFiles: 2,
  high: 3,
  medium: 0,
  low: 0,
  scanTs: '2026-12-15 11:40:27',
  fresh: true,
  htmlPath: '/tmp/e2e-fixture/.coderef/report/plain/index.html',
  top: [
    { title: 'SQL注入风险', file: 'app.py', severity: 'high' },
    { title: '硬编码密码', file: 'src/config.js', severity: 'critical' },
  ],
}

const LEAK = /SQL注入风险|硬编码密码|app\.py|config\.js|e2e-fixture|\.coderef|index\.html/

await check('report-detail 只留类别与指路：无标题、文件名、路径、件数', async () => {
  const line = renderReportDetail(STATUS)
  assert.match(line, /^报告高危：/, '前缀要保留，侧栏靠它接入口')
  assert.match(line, /coderef_audit/, '要指回工具取当次证据')
  assert.doesNotMatch(line, LEAK)
  assert.doesNotMatch(line, /\d/, '件数口径无法与工具报告对齐时，一个数字都不写')
})

await check('四态明细只给类别：无 items / page / 标题 / 路径 / 严重级件数', async () => {
  const json = buildStateDetail({ report: STATUS })
  assert.ok(json !== null)
  const detail = JSON.parse(json)
  assert.deepEqual(detail.report.levels, ['高危'])
  assert.equal('items' in detail.report, false)
  assert.equal('page' in detail.report, false)
  assert.equal('page' in detail.audit, false)
  assert.doesNotMatch(json, LEAK)
  assert.doesNotMatch(json, /高危 \d|中危 \d|低危 \d/)
  assert.doesNotMatch(renderReportDetail(STATUS), /3\s*条/)
})

await check('整段注入不抄回文件名/路径；用户自己的消息保持原样', async () => {
  const extra = [
    renderReportDetail(STATUS),
    `四态明细：${buildStateDetail({ report: STATUS })}`,
  ].join('\n')

  const handler = createPreStepHandler({
    intentSet: () => ({ dir: 'intent', missing: true, active: [], records: [] }),
    maxBytes: 8000,
    oncePerTurn: true,
    readExtra: async () => extra,
  })
  const userText = '帮我看看 app.py 里的 SQL 注入，给出 config.js 里的同类问题'
  const decision = await handler(
    {
      agent: { session: { id: 'hygiene' } },
      turn: 1,
      step: 1,
      signal: { aborted: false },
      messages: [{ role: 'user', content: [{ type: 'text', text: userText }], source: { kind: 'user' } }],
    },
    async () => ({ kind: 'continue', messages: [] }),
  )

  const injected = decision.messages.at(-1).content[0].text
  assert.ok(injected.includes('报告高危：'), '报告下钻行要在注入里')
  assert.doesNotMatch(injected, /app\.py|config\.js|e2e-fixture|\.coderef|SQL注入风险/)
  // 用户自己的消息不在我们产出的上下文消息里，也不该被改写
  assert.equal(injected.includes(userText), false, '注入不该复述用户原话')
  assert.match(injected, /建议先 `coderef_audit`/, '用户提到注入类问题仍然要指路')
})

console.log(`\n  ${passed} checks passed`)
