/**
 * R4：布局（确定性网格 / 40 卡上限 / layout.json 只接受人写）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CARD_LIMIT, applyCardCap, applyLayout, exportLayout, gridLayout, readLayout,
} from '../src/canvas/layout.js'
import { assembleModel } from '../src/canvas/merge.js'
import { fixtureFlowVerify, fixtureSemantics, fixtureTargetArch } from './helpers/canvas-fixture.mjs'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const model = assembleModel({
  mode: 'declared',
  arch: fixtureTargetArch(),
  semantics: fixtureSemantics(),
  flowVerify: fixtureFlowVerify(),
  replayInput: { entry: 'e', steps: ['a'] },
  projectRoot: '/tmp/fixture',
})

console.log('\n# R4 layout：网格 / 上限 / 只认人写的布局')

check('1. 确定性网格：同一份模型连排两次坐标一致', () => {
  const a = gridLayout(model)
  const b = gridLayout(model)
  assert.deepEqual(a.boards.map(board => [board.x, board.y, board.w]), b.boards.map(board => [board.x, board.y, board.w]))
  assert.equal(a.boards[0].x, 40)
  assert.equal(a.boards[0].y, 74)
  assert.ok(a.boards[1].x > a.boards[0].x, '并排板必须横向错开')
})

check(`2. 单板超过 ${CARD_LIMIT} 张 → 保留前 ${CARD_LIMIT} 张 + 「还有 N 个」，计数不丢`, () => {
  const cards = Array.from({ length: 45 }, (_, i) => ({ id: `c${i}`, board: 'b1', kind: 'action', action: `动作${i}` }))
  const capped = applyCardCap({ boards: [{ id: 'b1', cardIds: cards.map(card => card.id), cards: 45 }], cards })
  const board = capped.boards[0]
  assert.equal(board.cards, 45, '真实计数必须保留')
  assert.equal(board.cardIds.length, CARD_LIMIT + 1)
  assert.equal(board.cardIds.at(-1), 'card:more:b1')
  const more = capped.cards.find(card => card.id === 'card:more:b1')
  assert.equal(more.action, '还有 5 个')
})

check('3. layout.json：savedBy 不是 human → 整份拒绝并说明原因', () => {
  const read = readLayout({ text: JSON.stringify({ version: 1, savedBy: 'ai', boards: {}, cards: {} }) })
  assert.equal(read.ok, false)
  assert.match(read.reason, /savedBy/)
  assert.match(read.reason, /拒绝/)
})

check('4. layout.json：坏 JSON / 非对象 → 拒绝（不静默当没有布局）', () => {
  assert.equal(readLayout({ text: '{oops' }).ok, false)
  assert.equal(readLayout({ text: '[]' }).ok, false)
  assert.match(readLayout({ text: '[]' }).reason, /JSON 对象/)
})

check('5. layout.json：只接受 x/y/w/h/collapsed，非法值丢弃', () => {
  const read = readLayout({
    text: JSON.stringify({
      version: 1,
      savedBy: 'human',
      boards: { 'role:memory': { x: 10, y: 20, w: 300, evil: 1 } },
      cards: { 'action:x': { x: '纳尼', y: 5 } },
    }),
  })
  assert.equal(read.ok, true)
  assert.deepEqual(read.layout.boards['role:memory'], { x: 10, y: 20, w: 300 })
  assert.deepEqual(read.layout.cards['action:x'], { y: 5 })
})

check('6. 应用布局：未知 id 忽略并计数，布局不能新增板或卡', () => {
  const laid = gridLayout(model)
  const applied = applyLayout(laid, {
    version: 1,
    savedBy: 'human',
    boards: { 'role:memory': { x: 999, y: 111 }, 'role:ghost': { x: 1, y: 1 } },
    cards: { 'action:judge-flow:s1': { x: 12, y: 34 } },
  })
  assert.equal(applied.applied, 2)
  assert.equal(applied.skipped, 1)
  assert.deepEqual(applied.skippedIds, ['role:ghost'])
  assert.equal(applied.model.boards.find(board => board.id === 'role:memory').x, 999)
  assert.equal(applied.model.boards.some(board => board.id === 'role:ghost'), false)
  assert.equal(applied.model.cards.find(card => card.id === 'action:judge-flow:s1').x, 12)
})

check('7. 从磁盘读布局：不存在 → ok 且 layout=null（不是"布局坏了"）', () => {
  const root = mkdtempSync(join(tmpdir(), 'coderef-canvas-layout-'))
  process.on('exit', () => rmSync(root, { recursive: true, force: true }))
  const read = readLayout({ projectRoot: root })
  assert.equal(read.ok, true)
  assert.equal(read.layout, null)
  assert.match(read.reason, /没有布局文件/)
  mkdirSync(join(root, '.coderef', 'canvas'), { recursive: true })
  writeFileSync(join(root, '.coderef', 'canvas', 'layout.json'), JSON.stringify({ savedBy: 'human', boards: {}, cards: {} }))
  assert.equal(readLayout({ projectRoot: root }).ok, true)
  rmSync(root, { recursive: true, force: true })
})

check('8. 导出布局：savedBy 恒为 human，只存位置', () => {
  const layout = exportLayout(gridLayout(model))
  assert.equal(layout.savedBy, 'human')
  assert.equal(layout.version, 1)
  assert.equal(typeof layout.boards['role:memory'].x, 'number')
  assert.equal('cards' in layout.boards['role:memory'], false)
})

check('9. 第二行不能压在第一行上（GUI 上会挡住卡片点击）', () => {
  const boards = ['b1', 'b2', 'b3', 'b4', 'b5'].map(id => ({ id, title: id, cardIds: Array.from({ length: 8 }, (_, i) => `${id}-c${i}`), cards: 8 }))
  const cards = boards.flatMap(board => board.cardIds.map(id => ({ id, board: board.id })))
  const laid = gridLayout({ boards, cards })
  const firstRow = laid.boards.slice(0, 4)
  const secondRow = laid.boards[4]
  const firstRowBottom = Math.max(...firstRow.map(board => board.y + 34 + 30 + 8 * 34))
  assert.ok(secondRow.y >= firstRowBottom + 46, `第二行 y=${secondRow.y} 压在第一行底部 ${firstRowBottom} 上`)
  assert.equal(secondRow.x, 40)
})

console.log(`\n${passed} checks passed`)
