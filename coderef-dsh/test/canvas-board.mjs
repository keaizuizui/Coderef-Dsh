/**
 * R7：工具声明 + 四道闸（`coderef_canvas_board`）。
 *
 * 覆盖：
 *   1. 真产物落到 `.coderef/canvas/`，render 只回路径/摘要（不含 HTML 正文）；
 *   2. 无数据（没有 semantics、内核不可用）→ 判否且**不写文件**；
 *   3. 目标架构不合法 → 判否并逐条给原因；
 *   4. 输出路径越界在触达内核前就被拒；
 *   5. 无 L1 时也出图，但明示启发式；回放没给入口时标「未跑路径」。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createKernelTool } from '../src/tools/factory.js'
import {
  assertCanvasBoard, canvasBoardToolSpec, renderCanvasBoard,
} from '../src/tools/declarations/canvas-board.js'
import {
  makeFakeBackend, makeFakeGraphQuery, makeFixtureProject,
} from './helpers/canvas-fixture.mjs'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const makeTool = (root, backend, deps = {}) => createKernelTool(canvasBoardToolSpec({
  backend, projectRoot: root, deps,
}))

const leftovers = []
process.on('exit', () => {
  for (const dir of leftovers) rmSync(dir, { recursive: true, force: true })
})
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'coderef-canvas-tool-'))
  leftovers.push(root)
  return root
}

console.log('\n# R7 canvas-board：四道闸 / 真产物 / 无假数据')

await check('1. declared：产物落盘，render 只回路径 + 计数 + 边界（不含 HTML）', async () => {
  const root = makeFixtureProject({ declared: true, semantics: true })
  const backend = makeFakeBackend()
  const { call } = makeTool(root, backend)
  const outcome = await call({
    entry: 'flow_verify.FlowVerifier.verify',
    steps: ['analyze_project', 'verify_flow', 'render_console'],
  })
  assert.equal(outcome.isError, false, outcome.content?.[0]?.text)
  const text = outcome.content[0].text
  const htmlPath = join(root, '.coderef', 'canvas', 'boards.html')
  const jsonPath = join(root, '.coderef', 'canvas', 'boards.json')
  assert.equal(existsSync(htmlPath), true)
  assert.equal(existsSync(jsonPath), true)
  assert.match(text, /boards\.html/)
  assert.match(text, /业务口径：人写/)
  assert.match(text, /回放：3 步/)
  assert.doesNotMatch(text, /<!DOCTYPE html>/i)
  assert.ok(text.length < 1600, `渲染长度 ${text.length} 过大，疑似夹带 HTML`)
  // 落盘的 boards.json 里，板是角色、卡是业务动作
  const model = JSON.parse(readFileSync(jsonPath, 'utf8'))
  assert.equal(model.mode, 'declared')
  assert.equal(model.cards.find(card => card.action === '验流程在不在链上').module, 'core/flow_verify')
  // 内核被真实调用：先语义（若文件不在）或 flow_verify；此处语义文件在场，只应有 flow_verify
  // 候选层还会打 coderef_query（本假内核不提供 → 候选为空并写原因），不影响回放调用。
  const names = backend.calls.map(item => item.name)
  assert.equal(names.filter(name => name === 'coderef_flow_verify').length, 1)
})

await check('2. 不传 entry/steps：不跑内核回放，卡片标「未跑路径」', async () => {
  const root = makeFixtureProject({ declared: true, semantics: true })
  const backend = makeFakeBackend()
  const { call } = makeTool(root, backend)
  const outcome = await call({})
  assert.equal(outcome.isError, false, outcome.content?.[0]?.text)
  assert.equal(
    backend.calls.some(item => item.name === 'coderef_flow_verify'), false,
    '没有回放入口就不该调用 flow_verify',
  )
  assert.match(outcome.content[0].text, /本次没跑路径/)
  const model = JSON.parse(readFileSync(join(root, '.coderef', 'canvas', 'boards.json'), 'utf8'))
  assert.equal(model.replay, null)
  assert.equal(model.cards.find(card => card.kind === 'action').badge.text, '未跑路径')
})

await check('3. 没有 semantics 文件 → 实时问内核（format=data，不调 LLM）', async () => {
  const root = makeFixtureProject({ declared: true, semantics: false })
  const backend = makeFakeBackend()
  const { call } = makeTool(root, backend)
  const outcome = await call({})
  assert.equal(outcome.isError, false, outcome.content?.[0]?.text)
  const semanticCall = backend.calls.find(item => item.name === 'coderef_arch_canvas')
  assert.ok(semanticCall, '语义文件缺失时必须实时问内核，不能造假数据')
  assert.equal(semanticCall.args.format, 'data')
  assert.equal(semanticCall.args.flow_use_llm, false)
})

await check('4. 内核不可用 + 没有 semantics → 判否，且不写任何文件', async () => {
  const root = makeFixtureProject({ declared: true, semantics: false })
  const { call } = makeTool(root, { available: false, call: async () => { throw new Error('dead') } })
  const outcome = await call({})
  assert.equal(outcome.isError, true)
  assert.match(outcome.content[0].text, /语义/)
  assert.equal(existsSync(join(root, '.coderef', 'canvas', 'boards.html')), false)
})

await check('5. 目标架构不合法 → 判否并逐条给原因（不静默降级）', async () => {
  const root = makeFixtureProject({ declared: false, semantics: true })
  const fs = await import('node:fs')
  fs.mkdirSync(join(root, '.coderef'), { recursive: true })
  fs.writeFileSync(join(root, '.coderef', 'target_arch.json'), JSON.stringify({ tech_roles: [{ id: 'x' }] }))
  const { call } = makeTool(root, makeFakeBackend())
  const outcome = await call({})
  assert.equal(outcome.isError, true)
  assert.match(outcome.content[0].text, /目标架构不合法/)
  assert.match(outcome.content[0].text, /缺少必填键/)
  assert.equal(existsSync(join(root, '.coderef', 'canvas', 'boards.html')), false)
})

await check('6. 输出路径越界：在触达内核之前就拒绝', async () => {
  const root = makeFixtureProject()
  const backend = makeFakeBackend()
  const { call } = makeTool(root, backend)
  const outcome = await call({ output: '../evil.html' })
  assert.equal(outcome.isError, true)
  assert.match(outcome.content[0].text, /越界/)
  assert.equal(backend.calls.length, 0)
})

await check('7. 只给 steps 不给 entry → 拒绝（回放不知道从哪开始）', async () => {
  const root = makeFixtureProject()
  const { call } = makeTool(root, makeFakeBackend())
  const outcome = await call({ steps: ['a', 'b'] })
  assert.equal(outcome.isError, true)
  assert.match(outcome.content[0].text, /传了 steps 就必须给 entry/)
})

await check('8. 无 L1：仍出图但模式是 heuristic，render 明示「不是业务方确认」并指路侧栏', async () => {
  const root = makeFixtureProject({ declared: false, semantics: true })
  const { call } = makeTool(root, makeFakeBackend())
  const outcome = await call({})
  assert.equal(outcome.isError, false, outcome.content?.[0]?.text)
  assert.match(outcome.content[0].text, /启发式/)
  assert.match(outcome.content[0].text, /不是业务方确认/)
  assert.match(outcome.content[0].text, /项目审计官 → 画布/)
  assert.match(outcome.content[0].text, /打开画布/)
  const html = readFileSync(join(root, '.coderef', 'canvas', 'boards.html'), 'utf8')
  assert.match(html, /这个项目还没有业务定义/)
})

await check('9. 断言层：错误信封 / 缺路径 / 越界路径 / 夹带 HTML 一律判否', async () => {
  const canvasDir = join(tempRoot(), '.coderef', 'canvas')
  assert.equal(assertCanvasBoard(null, canvasDir).ok, false)
  assert.equal(assertCanvasBoard({ status: 'failed', error: 'x' }, canvasDir).ok, false)
  const base = {
    status: 'completed', mode: 'declared', result_path: join(canvasDir, 'boards.html'),
    boards: 3, cards: 10, arrows: 2, conflicts: 0, fingerprint: 'abc', notes: ['n'],
    replay: { ran: false },
    candidates: { count: 0, anchored: 0, confirmed: 0, reason: '没有图谱' },
    message: 'ok',
  }
  assert.equal(assertCanvasBoard(base, canvasDir).ok, true)
  assert.equal(assertCanvasBoard({ ...base, result_path: '/tmp/boards.html' }, canvasDir).ok, false)
  assert.equal(assertCanvasBoard({ ...base, mode: 'guess' }, canvasDir).ok, false)
  assert.equal(assertCanvasBoard({ ...base, html: '<html>' }, canvasDir).ok, false)
  assert.equal(assertCanvasBoard({ ...base, boards: 0 }, canvasDir).ok, false)
  assert.equal(assertCanvasBoard({ ...base, conflicts: undefined }, canvasDir).ok, false)
  // 候选层：锚点必须 100%，零确证，空结果必须写原因。
  assert.equal(assertCanvasBoard({ ...base, candidates: undefined }, canvasDir).ok, false)
  assert.equal(assertCanvasBoard({ ...base, candidates: { count: 2, anchored: 1, confirmed: 0 } }, canvasDir).ok, false)
  assert.equal(assertCanvasBoard({ ...base, candidates: { count: 1, anchored: 1, confirmed: 1 } }, canvasDir).ok, false)
  assert.equal(assertCanvasBoard({ ...base, candidates: { count: 0, anchored: 0, confirmed: 0 } }, canvasDir).ok, false)
  assert.equal(assertCanvasBoard({ ...base, candidates: { count: 1, anchored: 1, confirmed: 0 } }, canvasDir).ok, true)
})

await check('10. render 遇到空结果不崩，也不输出 undefined / [object Object]', () => {
  assert.doesNotMatch(renderCanvasBoard({})[0].text, /undefined|\[object Object\]/)
  assert.equal(renderCanvasBoard(null)[0].text, '画布未返回结果。')
})

await check('11. 内容没变（written=false）时文案说「本次未重写」，不冒充重新生成', () => {
  const text = renderCanvasBoard({
    result_path: '/p/.coderef/canvas/boards.html',
    mode: 'declared',
    boards: 1,
    cards: 2,
    arrows: 1,
    conflicts: 0,
    fingerprint: 'abcd1234',
    written: false,
    notes: ['示例'],
    replay: { ran: false },
  })[0].text
  assert.match(text, /未重写/)
  assert.doesNotMatch(text, /已生成/)
})

await check('12. 有图谱：候选进独立板、全部「待确认」、零确证，渲染摘要写明', async () => {
  const root = makeFixtureProject({ declared: true, semantics: true })
  const backend = makeFakeBackend({ query: makeFakeGraphQuery() })
  const { call } = makeTool(root, backend)
  const outcome = await call({})
  assert.equal(outcome.isError, false, outcome.content?.[0]?.text)
  const text = outcome.content[0].text
  assert.match(text, /业务动作候选：4 条/)
  assert.match(text, /待确认/)
  const model = JSON.parse(readFileSync(join(root, '.coderef', 'canvas', 'boards.json'), 'utf8'))
  const board = model.boards.find(item => item.id === 'board:candidates')
  assert.ok(board, '候选必须有独立板块')
  const cards = model.cards.filter(card => card.kind === 'candidate')
  assert.equal(cards.length, 4)
  for (const card of cards) {
    assert.equal(card.badge.text, '待确认')
    assert.equal(card.confirmed, false)
    assert.equal(card.declared, false)
    assert.equal(card.status, null)
    assert.match(card.anchor, /\.py#L\d+$/)
  }
  assert.deepEqual(model.source.candidates, {
    source: 'kg-call-graph', entries: 2, cards: 4, anchors: 4, skipped: 0, truncated: false, reason: '',
  })
  // 候选不写进 target_arch：文件内容保持人写的样子。
  const target = JSON.parse(readFileSync(join(root, '.coderef', 'target_arch.json'), 'utf8'))
  assert.equal(target.savedBy, 'human')
  assert.equal(Object.keys(target).includes('candidates'), false)
})

console.log(`\n${passed} checks passed`)
