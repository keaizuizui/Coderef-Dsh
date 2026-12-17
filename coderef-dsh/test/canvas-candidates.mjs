/**
 * P0 候选层（来源 D）：从知识图谱调用链聚合「业务动作候选」。
 *
 * 验收口径：
 *   - 锚点有效率 100%（每条候选都有 文件#L行号）；
 *   - 候选零「确证」（徽标固定「待确认」，不带四态 status）；
 *   - 同一输入两次生成指纹一致；
 *   - 无 L1（没有 target_arch）时不创建也不改这份文件；
 *   - 无图谱 / 无入口时候选为空，且 notes 写明原因。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { collectCandidates } from '../src/canvas/candidates.js'
import { gridLayout } from '../src/canvas/layout.js'
import { assembleModel } from '../src/canvas/merge.js'
import { checkModel, makeCandidate } from '../src/canvas/model.js'
import { generateBoard } from '../src/canvas/pipeline.js'
import { renderBoardPage } from '../src/canvas/render.js'
import { makeFakeBackend, makeFakeGraphQuery } from './helpers/canvas-fixture.mjs'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const leftovers = []
process.on('exit', () => {
  for (const dir of leftovers) rmSync(dir, { recursive: true, force: true })
})
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'coderef-candidates-'))
  leftovers.push(root)
  return root
}

console.log('\n# P0 candidates：调用链候选 / 锚点 / 零确证 / 确定性')

await check('1. 有图谱：候选来自真实符号，锚点 100%，两次结果完全一致', async () => {
  const backend = makeFakeBackend({ query: makeFakeGraphQuery() })
  const first = await collectCandidates({ projectRoot: '/tmp/fixture', backend })
  assert.equal(first.ok, true, first.reason)
  assert.equal(first.candidates.length, 4)
  assert.equal(first.stats.anchored, first.candidates.length)
  for (const candidate of first.candidates) {
    assert.match(candidate.anchor, /^.+\.py#L\d+$/)
    assert.ok(candidate.line > 0)
    assert.equal(candidate.symbol.length > 0, true)
  }
  assert.deepEqual(
    first.candidates.map(candidate => candidate.anchor),
    ['app/main.py#L3', 'app/main.py#L15', 'app/main.py#L22', 'app/main.py#L27'],
  )
  const second = await collectCandidates({ projectRoot: '/tmp/fixture', backend: makeFakeBackend({ query: makeFakeGraphQuery() }) })
  assert.deepEqual(second, first, '同一份图谱必须给出同一份候选（可复现）')
  assert.ok(first.notes.some(note => note.includes('没有写入 target_arch')))
})

await check('2. 没图谱：候选为空，reason 说明「知识图谱不可用」', async () => {
  const backend = makeFakeBackend({ query: () => ({ error: '知识图谱不存在，请先运行 coderef_audit' }) })
  const result = await collectCandidates({ projectRoot: '/tmp/fixture', backend })
  assert.equal(result.ok, false)
  assert.match(result.reason, /知识图谱不可用/)
  assert.deepEqual(result.candidates, [])
})

await check('3. 有图谱但没有入口名：候选为空并写原因（不是「没有业务动作」）', async () => {
  const query = makeFakeGraphQuery({
    nodes: [
      { id: 'func:core/util:helper', type: 'function', name: 'helper', file_path: '/tmp/fixture/core/util.py', start_line: 3, props: { doc: 'Normalize a value.' } },
    ],
    edges: [],
  })
  const result = await collectCandidates({ projectRoot: '/tmp/fixture', backend: makeFakeBackend({ query }) })
  assert.equal(result.ok, true)
  assert.deepEqual(result.candidates, [])
  assert.match(result.reason, /没有找到名称像入口/)
  assert.ok(result.notes.some(note => note.includes('不等于项目没有业务动作')))
})

await check('4. 无 L1：两次生成指纹一致，且不创建 target_arch', async () => {
  const root = tempRoot()
  const fs = await import('node:fs')
  fs.mkdirSync(join(root, '.coderef'), { recursive: true })
  // 只写语义文件（L2），不写 target_arch（L1）。
  fs.writeFileSync(join(root, '.coderef', 'business_semantics.json'), `${JSON.stringify({
    nodes: [{ module: 'app/main', title: 'main', actor: 'run', stage: 'execute', anchor: 'main.py#L3' }],
    actors: [{ id: 'run', name: '执行' }],
    stages: [{ id: 'execute', name: '执行' }],
    edges: [],
    summary: {},
  })}\n`, 'utf8')
  const makeBackend = () => makeFakeBackend({ query: makeFakeGraphQuery() })
  const first = await generateBoard({ projectRoot: root, backend: makeBackend(), args: {} })
  assert.equal(first.ok, true, first.error)
  assert.equal(first.mode, 'heuristic')
  assert.equal(first.candidates.count, 4)
  assert.equal(existsSync(join(root, '.coderef', 'target_arch.json')), false, '候选层不得创建 target_arch')
  const second = await generateBoard({ projectRoot: root, backend: makeBackend(), args: {} })
  assert.equal(second.fingerprint, first.fingerprint, '同一输入两次生成指纹必须一致')
  assert.equal(second.written, false)
  const model = JSON.parse(readFileSync(first.json_path, 'utf8'))
  const cards = model.cards.filter(card => card.kind === 'candidate')
  assert.equal(cards.length, 4)
  assert.equal(cards.every(card => card.badge.text === '待确认' && card.status === null), true)
  const verdict = checkModel(model)
  assert.deepEqual(verdict.errors, [])
  const html = readFileSync(first.result_path, 'utf8')
  assert.match(html, /条来自知识图谱调用链/)
  assert.match(html, /待确认/)
})

await check('5. 候选卡不得带确证 / 四态 / 空锚点（不变量判否）', () => {
  const good = makeCandidate({
    id: 'candidate:x', board: 'board:candidates', symbol: 'run_job', action: 'run_job',
    sub: '', anchor: 'app/main.py#L15',
  })
  assert.equal(good.badge.text, '待确认')
  const baseModel = cards => ({ boards: [{ id: 'board:candidates', title: '候选' }], cards, arrows: [], conflicts: [] })
  assert.equal(checkModel(baseModel([good])).ok, true)
  assert.match(checkModel(baseModel([{ ...good, confirmed: true }])).errors.join('\n'), /已确证\/已声明/)
  assert.match(checkModel(baseModel([{ ...good, status: 'ordered' }])).errors.join('\n'), /不参与确证/)
  assert.match(checkModel(baseModel([{ ...good, anchor: '', anchorLine: 0 }])).errors.join('\n'), /没有代码锚点/)
  assert.match(checkModel(baseModel([{ ...good, badge: { tone: 'ordered', text: '路径内 · 确证' } }])).errors.join('\n'), /不得标成确证/)
})

await check('6. 渲染：候选独立成板、徽标「待确认」、首屏横幅说明不是业务口径', () => {
  const model = gridLayout(assembleModel({
    mode: 'heuristic',
    arch: null,
    semantics: { nodes: [{ module: 'app/main', title: 'main', actor: 'run', stage: 'execute', anchor: 'main.py#L3' }], actors: [{ id: 'run', name: '执行' }], stages: [], edges: [], summary: {} },
    flowVerify: null,
    replayInput: null,
    projectRoot: '/tmp/fixture',
    candidates: [{
      id: 'candidate:func:app/main:run_job', nodeId: 'func:app/main:run_job', symbol: 'run_job',
      action: 'run_job', module: 'app/main', anchor: 'app/main.py#L15', file: 'app/main.py', line: 15,
      doc: 'Execute one job end to end.', entry: 'main', depth: 1, order: 2,
    }],
    candidateMeta: { ok: true, entries: [{ name: 'main' }], reason: '', stats: { skipped: 0 } },
  }))
  const html = renderBoardPage(model, 'fp', { flowText: '' })
  assert.match(html, /业务动作候选（待确认）/)
  assert.match(html, /data-tone="candidate"/)
  assert.match(html, /card\[data-kind="candidate"\]/)
  assert.match(html, /不是业务方确认的动作名，也没有写入 target_arch/)
  assert.match(html, /来自入口/)
})

console.log(`\n${passed} checks passed`)
