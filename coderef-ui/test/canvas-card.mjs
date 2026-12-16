/**
 * 业务画布卡（`coderef_canvas_board`）的形态与「打开画布」通路。
 *
 * 侧栏里不内嵌画布（12b §一.7），卡片只负责：摘要 + 口径披露 + 打开文件。
 * 这三件事错了，用户会以为"画布已经有了"而没有可看的文件。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { setElementFactory } from '../src/client/cards.js'
import { CanvasCard, parseCanvasReport } from '../src/client/canvas-tab.js'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
setElementFactory(null)

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const TEXT = [
  '业务画布已生成：/proj/.coderef/canvas/boards.html',
  '业务口径：人写的 .coderef/target_arch.json（板 = 角色，卡 = 业务动作）',
  '业务口径来自人写的 target_arch：3 块板、9 张卡、2 个板间方向、1 条冲突并列展示；回放 3 步（3 步有落点）',
  '板 3 块 · 卡 9 张 · 板间方向 2 个 · 冲突 1 条',
  '内容指纹：abc123',
  '回放：3 步，3 步在标注卡上有落点，0 步未落点',
  '数据边界：',
  '- 2 个真实模块没有业务标注',
  'HTML 正文未载入上下文；请打开上面的文件查看，原件不会随本回复返回。',
].join('\n')

const children = element => {
  const raw = element?.props?.children
  if (raw === undefined) return []
  return Array.isArray(raw) ? raw : [raw]
}
const findAll = (element, predicate, out = []) => {
  if (element === null || typeof element !== 'object') return out
  if (predicate(element)) out.push(element)
  for (const child of children(element)) findAll(child, predicate, out)
  return out
}
const textOf = element => {
  if (typeof element === 'string') return element
  if (element === null || typeof element !== 'object') return ''
  return children(element).map(textOf).filter(Boolean).join(' ')
}

console.log('\n# 业务画布卡')

await check('1. 从工具文本里取路径 / 计数 / 回放 / 口径，取不到不猜', () => {
  const parsed = parseCanvasReport(TEXT)
  assert.equal(parsed.path, '/proj/.coderef/canvas/boards.html')
  assert.equal(parsed.boards, 3)
  assert.equal(parsed.cards, 9)
  assert.equal(parsed.arrows, 2)
  assert.equal(parsed.conflicts, 1)
  assert.equal(parsed.replaySteps, 3)
  assert.equal(parsed.heuristic, false)
  assert.equal(parseCanvasReport('别的东西'), null)
})

await check('2. 正常结果：摘要带计数，并给「打开画布」按钮', () => {
  const element = CanvasCard({ content: [{ type: 'text', text: TEXT }], isError: false, t: key => key, openPath: async () => ({ ok: true }) })
  assert.equal(element.props['data-state'], 'ok')
  const summary = textOf(element)
  assert.match(summary, /板 3 块 · 卡 9 张/)
  const buttons = findAll(element, node => node?.type === 'button')
  assert.equal(buttons.length >= 1, true)
  assert.match(textOf(buttons[0]), /打开画布/)
})

await check('3. 点「打开画布」→ openPath 被调用一次且参数是画布路径', async () => {
  const calls = []
  const element = CanvasCard({
    content: [{ type: 'text', text: TEXT }], isError: false, t: key => key,
    openPath: async (path) => { calls.push(path); return { ok: true } },
  })
  const button = findAll(element, node => node?.type === 'button')[0]
  await button.props.onClick({ currentTarget: { textContent: '' } })
  assert.deepEqual(calls, ['/proj/.coderef/canvas/boards.html'])
})

await check('4. 打开失败：错误写回按钮文字，不静默', async () => {
  const element = CanvasCard({
    content: [{ type: 'text', text: TEXT }], isError: false, t: key => key,
    openPath: async () => ({ ok: false, error: '当前宿主不支持打开文件' }),
  })
  const button = findAll(element, node => node?.type === 'button')[0]
  const target = { textContent: '' }
  await button.props.onClick({ currentTarget: target })
  assert.match(target.textContent, /打开失败/)
  assert.match(target.textContent, /不支持/)
})

await check('5. 启发式口径 + 未跑路径：摘要必须明说，不许写成「正常」', () => {
  const text = TEXT
    .replace('业务口径：人写的 .coderef/target_arch.json（板 = 角色，卡 = 业务动作）', '业务口径：启发式（没有 target_arch：板来自 business_semantics 的 actor，不是业务方确认）')
    .replace('回放：3 步，3 步在标注卡上有落点，0 步未落点', '回放：本次没跑路径（卡片一律标「未跑路径」，不是「正常」）')
  const element = CanvasCard({ content: [{ type: 'text', text }], isError: false, t: key => key })
  const summary = textOf(element)
  assert.match(summary, /启发式/)
  assert.match(summary, /未跑路径/)
})

await check('6. 失败 / 空结果各有状态，不混成 ok', () => {
  const failed = CanvasCard({ content: [{ type: 'text', text: '画布未生成：缺少语义' }], isError: true, error: 'x', t: key => key })
  assert.equal(failed.props['data-state'], 'failed')
  const empty = CanvasCard({ content: [], isError: false, t: key => key })
  assert.equal(empty.props['data-state'], 'unknown')
})

await check('7. 侧栏入口注册了画布卡与 openPath 注入（源码级）', () => {
  const source = readFileSync(join(PKG, 'src', 'client', 'index.js'), 'utf8')
  assert.match(source, /coderef_canvas_board/)
  assert.match(source, /CanvasCard/)
  assert.match(source, /openPath: openWorkspacePath/)
  assert.match(source, /wireName === 'coderef_canvas_board'/)
})

await check('8. 打包产物包含画布卡（提交的 lib/client.js 不是旧版）', () => {
  const bundle = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
  assert.match(bundle, /coderef_canvas_board/)
  assert.match(bundle, /coderef-canvas__open/)
})

await check('9. 真实 dsh 0.3 形状：block.content + 宿主 openFile 优先', async () => {
  const calls = []
  const element = CanvasCard({
    phase: 'result',
    block: { content: [{ type: 'text', text: TEXT }], isError: false },
    openFile: path => { calls.push(path) },
    t: key => key,
  })
  assert.equal(element.props['data-state'], 'ok')
  assert.match(textOf(element), /板 3 块 · 卡 9 张/)
  const buttons = findAll(element, node => node?.type === 'button')
  const open = buttons.find(button => textOf(button).includes('打开画布'))
  assert.ok(open, '必须渲染「打开画布」按钮')
  await open.props.onClick({ currentTarget: { textContent: '' } })
  assert.deepEqual(calls, ['/proj/.coderef/canvas/boards.html'])
})

console.log(`\n${passed} checks passed`)
