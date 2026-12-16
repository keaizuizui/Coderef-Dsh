/**
 * 业务画布的工具结果卡（`coderef_canvas_board`）。
 *
 * 侧栏/对话里不做内嵌画布（12b §一.7：不做侧栏内嵌），这里只做三件事：
 *   1. 把人话摘要翻成一行结论（板/卡/箭头/冲突/回放）；
 *   2. 明示口径：人写的 target_arch 还是启发式；
 *   3. 给一个「打开画布」按钮，走 openPath（由入口注入，Client 不直接碰文件系统）。
 *
 * 纪律：
 *   - 打不开就把错误写回卡片，不静默；
 *   - 没有回放就写「未跑路径」，不写「正常」；
 *   - 文案走 t()，未翻译时回退到内置中文。
 */
import { h, readResult } from './cards.js'

/** 内置文案（dsh 未加载 coderefUi namespace 时 t() 会返回 key）。 */
const COPY = {
  'canvas.title': '这次的业务画布',
  'canvas.ok': '画布已生成，点开看数据边界；要看得用系统浏览器打开文件。',
  'canvas.heuristic': '这个项目还没有业务定义（target_arch）：板来自启发式，不是业务方确认。',
  'canvas.noReplay': '这次没跑路径：卡片都标「未跑路径」，不是「正常」。',
  'canvas.failed': '这次画布没生成，先看原因再重试。',
  'canvas.pending': '正在生成画布…',
  'canvas.noText': '这次没有拿到画布结果，先不下结论。',
  'canvas.open': '打开画布',
  'canvas.openFailed': '打开失败：',
  'canvas.expand': '点开看数据边界',
}

const makeT = (rawT) => (key, values) => {
  const fromPlatform = typeof rawT === 'function' ? rawT(key, values) : key
  const text = fromPlatform === undefined || fromPlatform === null || fromPlatform === key
    ? COPY[key] ?? key
    : String(fromPlatform)
  if (values === undefined || typeof values !== 'object') return text
  return text.replace(/\{(\w+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match
  ))
}

/**
 * 从工具渲染文本里取结构化事实。取不到就返回 null（摘要退回原文第一行），不猜。
 * @param {string} text
 */
export function parseCanvasReport(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const path = text.match(/业务画布已生成：(.+)/)
  const counts = text.match(/板 (\d+) 块 · 卡 (\d+) 张 · 板间方向 (\d+) 个 · 冲突 (\d+) 条/)
  const replay = text.match(/回放：(\d+) 步/)
  const heuristic = /业务口径：启发式/.test(text)
  const noReplay = /回放：本次没跑路径/.test(text)
  if (!path && !counts) return null
  return {
    path: path ? path[1].trim() : '',
    boards: counts ? Number(counts[1]) : null,
    cards: counts ? Number(counts[2]) : null,
    arrows: counts ? Number(counts[3]) : null,
    conflicts: counts ? Number(counts[4]) : null,
    replaySteps: replay ? Number(replay[1]) : null,
    heuristic,
    noReplay,
  }
}

/**
 * 结果卡。
 * @param {any} props tool.call.toolview 的 owner props（content / isError / error / inspect / t / openPath）
 */
export function CanvasCard(props) {
  const t = makeT(props?.t)
  const { text, isError, error, settled } = readResult(props)
  const parsed = isError ? null : parseCanvasReport(text)

  let state = 'ok'
  const summaryBits = []
  if (!settled) {
    state = 'pending'
    summaryBits.push(t('canvas.pending'))
  } else if (isError) {
    state = 'failed'
    summaryBits.push(t('canvas.failed'))
  } else if (text.length === 0) {
    state = 'unknown'
    summaryBits.push(t('canvas.noText'))
  } else if (parsed === null) {
    summaryBits.push(t('canvas.ok'))
  } else {
    if (parsed.boards !== null) {
      summaryBits.push(`板 ${parsed.boards} 块 · 卡 ${parsed.cards} 张 · 板间方向 ${parsed.arrows} 个 · 冲突 ${parsed.conflicts} 条`)
    }
    if (parsed.heuristic) summaryBits.push(t('canvas.heuristic'))
    if (parsed.noReplay) summaryBits.push(t('canvas.noReplay'))
    if (parsed.replaySteps !== null) summaryBits.push(`回放 ${parsed.replaySteps} 步`)
  }

  const children = [
    h('div', { className: 'coderef-card__title' }, t('canvas.title')),
    h('div', { className: 'coderef-card__summary' }, summaryBits.join(' ')),
    h('details', { className: 'coderef-card__detail' },
      h('summary', null, t('canvas.expand')),
      h('pre', { className: 'coderef-card__raw' }, text || (isError ? String(error ?? '') : t('canvas.noText')))),
  ]

  // dsh 0.3 的 toolview owner 直接提供 openFile（宿主文件打开器，Web 下会开 blob 页）；
  // 旧版/独立注入路径仍保留 openPath（走 remote.openWorkspacePath）。优先用宿主给的，
  // 因为它才是当前宿主真正实现的那条接缝。
  const open = typeof props?.openFile === 'function'
    ? props.openFile
    : (typeof props?.openPath === 'function' ? props.openPath : null)

  if (parsed !== null && parsed.path.length > 0 && open !== null) {
    children.push(h('button', {
      type: 'button',
      className: 'coderef-card__inspect coderef-canvas__open',
      onClick: async (event) => {
        const result = await open(parsed.path)
        if (result !== null && typeof result === 'object' && result.ok === false) {
          const target = event?.currentTarget
          if (target) target.textContent = `${t('canvas.openFailed')}${String(result.error ?? '未知原因')}`
        }
      },
    }, t('canvas.open')))
  }

  if (typeof props?.inspect === 'function') {
    children.push(h('button', {
      type: 'button',
      className: 'coderef-card__inspect',
      onClick: props.inspect,
    }, t('card.inspect')))
  }

  return h('div', { className: 'coderef-card coderef-card--canvas', 'data-state': state }, ...children)
}
