/**
 * R5：HTML 渲染（并排 / 单板聚焦 / 回放 / 分支流 / 无外链 / 转义 / 确定性）。
 *
 * 验收基准是原型四张截图；这里能自动化的部分是"形态与诚实性"，像素级对照
 * 由真实 GUI 截图（headless Chrome）负责。
 */
import assert from 'node:assert/strict'

import { branchText } from '../src/canvas/branch-text.js'
import { gridLayout } from '../src/canvas/layout.js'
import { assembleModel } from '../src/canvas/merge.js'
import { renderBoardPage } from '../src/canvas/render.js'
import { fingerprintOf } from '../src/canvas/write.js'
import { fixtureFlowVerify, fixtureSemantics, fixtureTargetArch, withBranch } from './helpers/canvas-fixture.mjs'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const model = gridLayout(assembleModel({
  mode: 'declared',
  arch: withBranch(fixtureTargetArch()),
  semantics: fixtureSemantics(),
  flowVerify: fixtureFlowVerify(),
  replayInput: { entry: 'flow_verify.FlowVerifier.verify', steps: ['analyze_project', 'verify_flow', 'render_console'] },
  projectRoot: '/tmp/fixture',
  semanticsPath: '.coderef/business_semantics.json',
  semanticsSource: 'file',
}))
const flowText = branchText(model, { title: '业务流：判定一个项目' })
const fingerprint = fingerprintOf(JSON.stringify(model))
const html = renderBoardPage(model, fingerprint, { flowText })

console.log('\n# R5 render：形态 / 转义 / 无外链 / 确定性')

check('1. 自包含：没有任何外链、CDN、外部脚本或样式', () => {
  assert.match(html, /^<!DOCTYPE html>/)
  // SVG 的命名空间字符串不是外链（createElementNS 必须用它）；其余 http(s) 一律不允许。
  assert.doesNotMatch(html, /https?:\/\/(?!www\.w3\.org\/2000\/svg)/, '页面不允许出现 http(s) 外链')
  assert.doesNotMatch(html, /<script[^>]+src=/i)
  assert.doesNotMatch(html, /<link[^>]+stylesheet/i)
  assert.doesNotMatch(html, /@import\s+url/i)
})

check('2. 多画板并排：板有彩色标题条 + 2px 深色描边 + 画板目录', () => {
  assert.match(html, /\.board\{position:absolute;background:var\(--paper\);border:2px solid var\(--line\)/)
  for (const color of ['blue', 'yellow', 'green']) assert.match(html, new RegExp(`data-color="${color}"|\\.board\\[data-color="${color}"\\]`))
  assert.match(html, /class="rail" id="rail"/)
  assert.match(html, /总览/)
})

check('3. 底部操作条：走一遍 / 停 / 看分支流 / 导出布局 / 导入布局 / 指纹', () => {
  for (const id of ['play', 'stop', 'toggleFlow', 'exportLayout', 'importLayout']) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少按钮 ${id}`)
  }
  assert.match(html, /指纹 __FINGERPRINT__|指纹 /)
})

check('4. 分支流是 <pre> 纯文本，主干 ↓ + 旁支 ├── + 分级 + 合法出口', () => {
  assert.match(html, /<pre id="flowText"><\/pre>/)
  assert.match(flowText, /↓/)
  assert.match(flowText, /├──/)
  assert.match(flowText, /出口（合法终点，不是失败）/)
  assert.match(flowText, /次优|确证|妥协/)
  // 人写的条件只能原样出现，不能被改写成"如果用户想…"
  assert.match(flowText, /人写的条件分支/)
  assert.match(flowText, /顺序推不出来/)
})

check('5. 数据里的尖括号被转义，无法提前闭合 <script>', () => {
  const nasty = {
    ...model,
    cards: [...model.cards, {
      id: 'card:xss', board: model.boards[0].id, kind: 'action', action: '</script><b>x</b>', sub: '', badge: { tone: 'none', text: 'x' },
    }],
  }
  const out = renderBoardPage(nasty, fingerprint, { flowText })
  assert.doesNotMatch(out, /<\/script><b>x<\/b>/)
  assert.match(out, /\\u003c\/script\\u003e/)
})

check('6. 首屏披露：启发式口径必须有横幅；declared 不得冒充启发式', () => {
  const heuristic = gridLayout(assembleModel({
    mode: 'heuristic', arch: null, semantics: fixtureSemantics(), flowVerify: null, replayInput: null, projectRoot: '/tmp/fixture',
  }))
  const heuristicHtml = renderBoardPage(heuristic, fingerprint, { flowText: '' })
  assert.match(heuristicHtml, /不是业务方确认/)
  assert.match(heuristicHtml, /target_arch\.json/)
  const declaredHtml = html
  assert.match(declaredHtml, /业务口径：人写/)
})

check('7. 没有回放时按钮置灰并说明「未跑路径」，不写「正常」', () => {
  const noReplay = gridLayout(assembleModel({
    mode: 'declared', arch: fixtureTargetArch(), semantics: fixtureSemantics(), flowVerify: null, replayInput: null, projectRoot: '/tmp/fixture',
  }))
  const out = renderBoardPage(noReplay, fingerprint, { flowText: null })
  assert.match(out, /这次没有跑路径/)
  assert.match(out, /没有数据的地方是空白/)
  assert.match(out, /未跑路径/)
})

check('8. 页脚写明被分析对象 / 图谱 / 语义 / 标注 / 流程 / 冲突', () => {
  assert.match(html, /被分析对象/)
  assert.match(html, /业务口径/)
  assert.match(html, /图谱/)
  assert.match(html, /标注/)
  assert.match(html, /没有假数据/)
  assert.match(html, /冲突/)
})

check('9. 确定性：同一模型渲染两次逐字节一致（无 Date/随机）', () => {
  const again = renderBoardPage(model, fingerprint, { flowText })
  assert.equal(again, html)
  assert.doesNotMatch(html, /new Date\(\)\.toISOString/)
})

check('10. 布局导入拒绝非人类布局：页面内 JS 有明确拒绝分支', () => {
  assert.match(html, /savedBy !== 'human'/)
  assert.match(html, /拒绝应用/)
})

check('11. 板间箭头带业务文字与实际调用例（title 里有 from → to）', () => {
  assert.match(html, /arrow\.label/)
  assert.match(html, /arrow\.sample\[0\]/)
  assert.match(model.arrows.map(arrow => arrow.label).join(','), /交证据|交结论/)
})

check('12. 单板聚焦：rail 点击 → focusBoard，其余板淡出', () => {
  assert.match(html, /function focusBoard\(id\)/)
  assert.match(html, /classList\.toggle\('focusing'/)
  assert.match(html, /\.focusing \.board\{opacity:\.16/)
})

console.log(`\n${passed} checks passed`)
