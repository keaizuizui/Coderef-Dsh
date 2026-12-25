/**
 * 业务画布卡（`coderef_canvas_board`）的形态与两个入口。
 *
 * 侧栏里不内嵌画布（12b §一.7）。卡片负责：摘要 + 口径披露 + 打开画布
 * （宿主 openFile）+ 指路「项目审计官 → 画布」；侧栏列表保留为第二入口。
 * 另外锁定两条纪律：文案缺 key 时不回退 key 原文；没有 openFile 就不画按钮。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { setElementFactory } from '../src/client/cards.js'
import { CanvasCard, makeCanvasT, parseCanvasReport } from '../src/client/canvas-tab.js'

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

await check('1b. 「内容未变化」也解析出沿用产物的路径，不丢入口', () => {
  const unchanged = TEXT.replace(
    '业务画布已生成：/proj/.coderef/canvas/boards.html',
    '业务画布内容未变化，本次未重写（沿用已有产物）：/proj/.coderef/canvas/boards.html',
  )
  assert.equal(parseCanvasReport(unchanged).path, '/proj/.coderef/canvas/boards.html')
  assert.equal(parseCanvasReport(unchanged).boards, 3)
})

await check('1c. 占位符不是路径：按「没有路径」处理，不把占位符当文件打开', () => {
  const noPath = TEXT.replace(
    '业务画布已生成：/proj/.coderef/canvas/boards.html',
    '业务画布内容未变化，本次未重写（沿用已有产物）：（内核未回产物路径）',
  )
  assert.equal(parseCanvasReport(noPath).path, '')
})

await check('2. 正常结果：摘要带计数，并给出卡片 + 侧栏两个入口', () => {
  const element = CanvasCard({
    content: [{ type: 'text', text: TEXT }], isError: false, t: key => key,
    openFile: async () => ({ ok: true }),
  })
  assert.equal(element.props['data-state'], 'ok')
  const summary = textOf(element)
  assert.match(summary, /板 3 块 · 卡 9 张/)
  assert.match(summary, /项目审计官 → 画布/)
  const buttons = findAll(element, node => node?.type === 'button')
  assert.equal(buttons.some(node => /打开画布/.test(textOf(node))), true,
    '有路径且宿主给了 openFile 时必须画出「打开画布」')
  assert.equal(buttons.some(node => /canvas\.open/.test(textOf(node))), false,
    '按钮文案不能是 COPY key 原文')
})

await check('2b. 第二次生成「内容未变化」：仍有「打开画布」，正文承诺与实际一致', () => {
  const unchanged = TEXT.replace(
    '业务画布已生成：/proj/.coderef/canvas/boards.html',
    '业务画布内容未变化，本次未重写（沿用已有产物）：/proj/.coderef/canvas/boards.html',
  )
  const element = CanvasCard({
    phase: 'result',
    block: { content: [{ type: 'text', text: unchanged }], isError: false },
    t: key => key,
    openFile: async () => ({ ok: true }),
  })
  const text = textOf(element)
  assert.match(text, /内容未变化/)
  assert.match(text, /板 3 块 · 卡 9 张/)
  assert.match(text, /项目审计官 → 画布/)
  assert.match(text, /点下方「打开画布」/, '有路径时正文可以指向卡片按钮')
  const buttons = findAll(element, node => node?.type === 'button')
  assert.equal(buttons.some(node => textOf(node) === '打开画布'), true,
    '「内容未变化」也必须保留「打开画布」')
})

await check('2c. 真没有路径：隐藏按钮，并删掉「点下方打开画布」那句正文', () => {
  const noPath = TEXT.replace(
    '业务画布已生成：/proj/.coderef/canvas/boards.html',
    '业务画布内容未变化，本次未重写（沿用已有产物）：（内核未回产物路径）',
  )
  const element = CanvasCard({
    phase: 'result',
    block: { content: [{ type: 'text', text: noPath }], isError: false },
    t: key => key,
    openFile: async () => ({ ok: true }),
  })
  const text = textOf(element)
  assert.equal(findAll(element, node => node?.type === 'button').length, 0, '没有路径就不画按钮')
  assert.doesNotMatch(text, /点下方「打开画布」/, '没有按钮却还叫人点下方按钮')
  assert.match(text, /项目审计官 → 画布/, '侧栏常驻入口必须仍然写明')
})

await check('3. 卡片不依赖 openFile：没注入就不画打开入口（不画点不到的按钮）', () => {
  const element = CanvasCard({
    content: [{ type: 'text', text: TEXT }], isError: false, t: key => key,
  })
  assert.equal(findAll(element, node => node?.type === 'button').length, 0)
})

await check('4. 「看依据」走 COPY 文案，绝不显示 card.inspect 原文', () => {
  const element = CanvasCard({
    content: [{ type: 'text', text: TEXT }], isError: false, t: key => key,
    inspect: () => {},
  })
  const buttons = findAll(element, node => node?.type === 'button')
  assert.equal(buttons.length, 1)
  assert.equal(textOf(buttons[0]), '看依据')
  assert.doesNotMatch(textOf(buttons[0]), /card\.inspect/)
})

await check('4b. 缺 COPY key 不得回退显示原文；label 为空就隐藏按钮', () => {
  // 直接锁回退逻辑：COPY 里没有的 key 返回空串，不是 key 原文。
  assert.equal(makeCanvasT(key => key)('card.not-in-copy'), '')
  assert.equal(makeCanvasT(undefined)('card.not-in-copy'), '')
  assert.equal(makeCanvasT(key => key)('card.inspect'), '看依据')
  // 平台返回空串（而不是 key）时也按「没有文案」处理：按钮隐藏。
  const element = CanvasCard({
    content: [{ type: 'text', text: TEXT }], isError: false, t: () => '',
    inspect: () => {},
  })
  assert.equal(findAll(element, node => node?.type === 'button').length, 0)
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

await check('7. 画布卡在聊天内注入 openFile；侧栏列表仍保留第二入口', () => {
  const source = readFileSync(join(PKG, 'src', 'client', 'index.js'), 'utf8')
  assert.match(source, /coderef_canvas_board/)
  assert.match(source, /CanvasCard/)
  // 侧栏用 openFile（列表行点击）。
  assert.match(source, /openFile: openFileFor\(sessionId\)/)
  // 聊天 toolview 也只对画布卡注入 openFile，其它卡不拿这个入口。
  assert.match(source, /wireName === 'coderef_canvas_board'/)
  assert.match(source, /\{ sessionId, openFile: openFileFor\(sessionId\) \}/)
})

await check('8. 打包产物包含画布卡（提交的 lib/client.js 不是旧版）', () => {
  const bundle = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')
  assert.match(bundle, /coderef_canvas_board/)
  assert.match(bundle, /coderef-card--canvas/)
})

await check('9. 真实 dsh 0.3 形状：block.content + 「打开画布」按钮在', () => {
  const element = CanvasCard({
    phase: 'result',
    block: { content: [{ type: 'text', text: TEXT }], isError: false },
    t: key => key,
    openFile: async () => ({ ok: true }),
  })
  assert.equal(element.props['data-state'], 'ok')
  const text = textOf(element)
  assert.match(text, /板 3 块 · 卡 9 张/)
  assert.match(text, /项目审计官 → 画布/)
  const buttons = findAll(element, node => node?.type === 'button')
  assert.equal(buttons.some(node => textOf(node) === '打开画布'), true)
})

console.log(`\n${passed} checks passed`)
