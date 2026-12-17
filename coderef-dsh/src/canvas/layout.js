/**
 * R4：板/卡布局。
 *
 * 两条纪律：
 *   1. 确定性：同样的模型永远得到同样的坐标（不读墙钟、不用随机数、不依赖 DOM 尺寸）；
 *   2. 布局只是视图：`layout.json` 只能改位置/尺寸，不能新增或删除任何板与边。
 *
 * 卡片上限 40：超出时不丢事实，板头仍写真实卡数，板内多一张「还有 N 个」的汇总卡。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 单板最多画多少张卡（12 设计 §3.3 B 的硬规则）。 */
export const CARD_LIMIT = 40

/** 布局文件相对项目根的位置。 */
export const LAYOUT_SEGMENTS = ['.coderef', 'canvas', 'layout.json']

const BOARD_GAP_X = 42
const BOARD_GAP_Y = 46
const ORIGIN_X = 40
const ORIGIN_Y = 74
const BOARD_W = 292
const NARROW_W = 280
const CARD_H = 34

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 板宽：未标注板略窄（与原型一致）。 */
function widthOf(board) {
  return board.kind === 'unlabeled' ? NARROW_W : BOARD_W
}

/**
 * 单板卡片上限：保留前 N 张，追加一张汇总卡（计数仍在 `boards[].cards`）。
 * @param {any} model
 * @param {number} [limit]
 * @returns {any} 新模型（不修改入参）
 */
export function applyCardCap(model, limit = CARD_LIMIT) {
  const cards = Array.isArray(model?.cards) ? model.cards.slice() : []
  const boards = (Array.isArray(model?.boards) ? model.boards : []).map(board => {
    const ids = Array.isArray(board.cardIds) ? board.cardIds : []
    if (ids.length <= limit) return { ...board, cardIds: ids }
    const kept = ids.slice(0, limit)
    const rest = ids.length - limit
    const moreId = `card:more:${board.id}`
    cards.push({
      id: moreId,
      board: board.id,
      kind: 'summary',
      action: `还有 ${rest} 个`,
      sub: `这里只画前 ${limit} 张；计数不丢，完整清单在 boards.json`,
      badge: { tone: 'none', text: '还有' },
    })
    return { ...board, cardIds: [...kept, moreId] }
  })
  return { ...model, boards, cards }
}

/**
 * 确定性网格：同一份模型 → 同一组坐标。
 * @param {any} model
 * @returns {any} 新模型（板带 x/y/w）
 */
export function gridLayout(model) {
  const boards = (Array.isArray(model?.boards) ? model.boards : []).map(board => ({ ...board }))
  const cardCount = new Map()
  for (const card of Array.isArray(model?.cards) ? model.cards : []) {
    cardCount.set(card.board, (cardCount.get(card.board) ?? 0) + 1)
  }
  const perRow = 4
  let row = 0
  let col = 0
  /** 每一行的高度（按可见卡数估，不读 DOM）：下一行的 y 必须累加所有前序行。 */
  const rowHeights = []
  for (const board of boards) {
    if (col === perRow) {
      row += 1
      col = 0
    }
    const w = widthOf(board)
    const visible = board.cardIds?.length ?? cardCount.get(board.id) ?? 0
    board.w = w
    board.x = ORIGIN_X + col * (BOARD_W + BOARD_GAP_X)
    const above = rowHeights.slice(0, row).reduce((sum, height) => sum + height + BOARD_GAP_Y, 0)
    board.y = ORIGIN_Y + above
    const h = 34 + 30 + Math.max(visible, 1) * CARD_H
    rowHeights[row] = Math.max(rowHeights[row] ?? 0, h)
    col += 1
  }
  return { ...model, boards }
}

/**
 * 读/校验布局文件。
 *
 * 只接受 `savedBy:'human'`；AI 写的布局整份拒绝并说明原因（布局是视图，
 * 但"谁摆的"决定了它能不能当作人的归置结果被信任）。
 *
 * @param {object} options
 * @param {string} [options.projectRoot]
 * @param {string} [options.text] 直接给文本（测试/导入用）
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string) => string} [options.readFile]
 * @returns {{ ok: boolean, layout: any, path: string, reason?: string }}
 */
export function readLayout({ projectRoot, text, exists = existsSync, readFile = path => readFileSync(path, 'utf8') }) {
  const path = typeof projectRoot === 'string' && projectRoot.length > 0
    ? join(projectRoot, ...LAYOUT_SEGMENTS)
    : ''
  let raw = text
  if (raw === undefined) {
    if (path === '' || !exists(path)) return { ok: true, layout: null, path, reason: '没有布局文件' }
    try {
      raw = readFile(path)
    } catch (error) {
      return { ok: false, layout: null, path, reason: `布局文件读不了：${String(error?.message ?? error)}` }
    }
  }
  let parsed
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch (error) {
    return { ok: false, layout: null, path, reason: `布局文件不是合法 JSON：${String(error?.message ?? error)}` }
  }
  if (!isObject(parsed)) return { ok: false, layout: null, path, reason: '布局文件必须是 JSON 对象' }
  if (parsed.savedBy !== 'human') {
    return {
      ok: false,
      layout: null,
      path,
      reason: `布局文件不是人给的（savedBy=${JSON.stringify(parsed.savedBy)}）：整份拒绝，布局不会改任何结论`,
    }
  }
  const boards = sanitizePositions(parsed.boards)
  const cards = sanitizePositions(parsed.cards)
  return {
    ok: true,
    layout: { version: 1, savedBy: 'human', boards, cards },
    path,
  }
}

/** 只保留 x/y/w/h/collapsed，非法整条丢掉（返回丢弃计数由 applyLayout 统一报）。 */
function sanitizePositions(input) {
  const out = {}
  if (!isObject(input)) return out
  for (const [id, value] of Object.entries(input)) {
    if (!isObject(value)) continue
    const entry = {}
    for (const key of ['x', 'y', 'w', 'h']) {
      if (Number.isFinite(value[key])) entry[key] = Math.round(value[key])
    }
    if (typeof value.collapsed === 'boolean') entry.collapsed = value.collapsed
    if (Object.keys(entry).length > 0) out[id] = entry
  }
  return out
}

/**
 * 应用布局：只改位置/尺寸，不新增也不删除。
 * 数据里已不存在的 id 忽略并计数（页面脚注要写出来）。
 * @param {any} model
 * @param {any} layout
 * @returns {{ model: any, applied: number, skipped: number, skippedIds: string[] }}
 */
export function applyLayout(model, layout) {
  if (!isObject(layout) || layout.savedBy !== 'human') {
    return { model, applied: 0, skipped: 0, skippedIds: [] }
  }
  const boards = (model.boards ?? []).map(board => {
    const pos = board?.id ? layout.boards?.[board.id] : undefined
    if (!isObject(pos)) return board
    const next = { ...board }
    if (Number.isFinite(pos.x)) next.x = pos.x
    if (Number.isFinite(pos.y)) next.y = pos.y
    if (Number.isFinite(pos.w) && pos.w >= 160) next.w = pos.w
    if (typeof pos.collapsed === 'boolean') next.collapsed = pos.collapsed
    return next
  })
  const boardIds = new Set(boards.map(board => board.id))
  const cards = (model.cards ?? []).map(card => {
    const pos = card?.id ? layout.cards?.[card.id] : undefined
    if (!isObject(pos)) return card
    const next = { ...card }
    if (Number.isFinite(pos.x)) next.x = pos.x
    if (Number.isFinite(pos.y)) next.y = pos.y
    return next
  })
  const cardIds = new Set(cards.map(card => card.id))
  const skippedIds = []
  for (const id of Object.keys(layout.boards ?? {})) if (!boardIds.has(id)) skippedIds.push(id)
  for (const id of Object.keys(layout.cards ?? {})) if (!cardIds.has(id)) skippedIds.push(id)
  const applied = Object.keys(layout.boards ?? {}).length + Object.keys(layout.cards ?? {}).length - skippedIds.length
  return { model: { ...model, boards, cards, layout }, applied, skipped: skippedIds.length, skippedIds }
}

/**
 * 导出的布局（只存位置；savedBy 恒为 human，因为导出动作是人点的）。
 * @param {any} model
 */
export function exportLayout(model) {
  const boards = {}
  for (const board of Array.isArray(model?.boards) ? model.boards : []) {
    boards[board.id] = { x: Math.round(board.x ?? 0), y: Math.round(board.y ?? 0) }
    if (Number.isFinite(board.w)) boards[board.id].w = Math.round(board.w)
  }
  const cards = {}
  for (const card of Array.isArray(model?.cards) ? model.cards : []) {
    if (Number.isFinite(card.x) && Number.isFinite(card.y)) {
      cards[card.id] = { x: Math.round(card.x), y: Math.round(card.y) }
    }
  }
  return { version: 1, savedBy: 'human', boards, cards }
}
