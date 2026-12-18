/**
 * 业务画布的工具结果卡（`coderef_canvas_board`）。
 *
 * 卡片承担两个入口，任选其一都能打开：
 *   1. 卡片自己的「打开画布」按钮（走宿主 `openFile`，右侧栏 iframe 打开）；
 *   2. 右侧「项目助理 → 画布」列表（常驻、可刷新，作为第二入口保留）。
 *
 * dsh 0.3 的紧凑工具视图会把这张卡盖在助手消息下面：DOM 在、`data-state=ok`，
 * 但所在工具组默认折叠，用户看不到也点不到。卡片因此在挂载时把所在工具组
 * 展开一次（含切到「轨迹」再切回「对话」后的重挂），让卡片本身可见。
 *
 * 纪律：
 *   - 打不开的入口不画：没有 openFile 或没有路径就不画「打开画布」；
 *   - 缺文案不回退 key 原文：COPY 里没有的 key 一律当空串，按钮随之隐藏；
 *   - 没有回放就写「未跑路径」，不写「正常」；
 *   - 文案走 t()，未翻译时回退到内置中文。
 */
import { h, readResult, useCardEffect, useCardRef, useCardState } from './cards.js'
import { publish } from './store.js'

/** 内置文案（dsh 未加载 coderefUi namespace 时 t() 会返回 key）。 */
const COPY = {
  'card.inspect': '看依据',
  'canvas.title': '这次的业务画布',
  'canvas.ok': '画布已生成。',
  'canvas.open': '打开画布',
  'canvas.openFailed': '没能打开画布：',
  'canvas.whereToOpen': '也可以点下方「打开画布」，或在右侧「项目助理 → 画布」列表里按文件名打开。',
  'canvas.heuristic': '这个项目还没有业务定义（target_arch）：板来自启发式，不是业务方确认。',
  'canvas.noReplay': '这次没跑路径：卡片都标「未跑路径」，不是「正常」。',
  'canvas.failed': '这次画布没生成，先看原因再重试。',
  'canvas.pending': '正在生成画布…',
  'canvas.noText': '这次没有拿到画布结果，先不下结论。',
  'canvas.expand': '点开看数据边界',
}

/**
 * 文案取值：平台未翻译（返回 key）时只认内置 COPY；
 * COPY 也没有这个 key 就返回空串——绝不把 key 原文（如 `card.inspect`）显示给用户。
 * 导出供用例锁定「缺 key 不回退显示原文」。
 */
export const makeCanvasT = (rawT) => (key, values) => {
  const fromPlatform = typeof rawT === 'function' ? rawT(key, values) : key
  const text = fromPlatform === undefined || fromPlatform === null || fromPlatform === key
    ? (Object.prototype.hasOwnProperty.call(COPY, key) ? COPY[key] : '')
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
 * @param {any} props tool.call.toolview 的 owner props（content / isError / error / inspect / t / openFile）
 */
export function CanvasCard(props) {
  const t = makeCanvasT(props?.t)
  const { text, isError, error, settled } = readResult(props)
  const parsed = isError ? null : parseCanvasReport(text)
  const path = parsed?.path ?? ''
  const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
  const [openError, setOpenError] = useCardState('')
  const rootRef = useCardRef(null)

  // dsh 的工具组用组件内 useDisclosure（ChatGroupSeat），切到「轨迹」再切回
  // 「对话」会整棵重挂、回到折叠态，这张卡就被压到滚动区下面。画布结果卡
  // 一挂载就把所在工具组展开一次；用户随后手动折叠不会触发重跑（依赖是路径）。
  useCardEffect(() => {
    const node = rootRef.current
    if (node === null || typeof node.closest !== 'function') return
    const group = node.closest('[data-step-process]')
    if (group === null) return
    const header = group.querySelector('button[aria-expanded]')
    if (header !== null && header.getAttribute('aria-expanded') === 'false') {
      try { header.click() } catch { /* 宿主结构变了也不能让这张卡崩 */ }
    }
  }, [path])

  // 结果落地就写一次 store：侧栏画布列表的 refreshToken 取 snapshot.at，
  // 不写 store 就只能等 30 秒轮询或用户手点「刷新」。
  // 只发一个信号，不复制画布正文（列表只读目录与 HTML 里的嵌入数据）。
  useCardEffect(() => {
    if (sessionId.length === 0 || !settled || isError || text.length === 0) return
    publish(sessionId, 'canvas', { text: '', isError: false, state: 'ok' })
  }, [sessionId, settled, isError, text])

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
    summaryBits.push(t('canvas.ok'), t('canvas.whereToOpen'))
  } else {
    if (parsed.boards !== null) {
      summaryBits.push(`板 ${parsed.boards} 块 · 卡 ${parsed.cards} 张 · 板间方向 ${parsed.arrows} 个 · 冲突 ${parsed.conflicts} 条`)
    }
    if (parsed.heuristic) summaryBits.push(t('canvas.heuristic'))
    if (parsed.noReplay) summaryBits.push(t('canvas.noReplay'))
    if (parsed.replaySteps !== null) summaryBits.push(`回放 ${parsed.replaySteps} 步`)
    // 两个入口都指路：卡片按钮是第一入口，右栏列表是常驻的第二入口。
    summaryBits.push(t('canvas.whereToOpen'))
  }

  const children = [
    h('div', { className: 'coderef-card__title' }, t('canvas.title')),
    h('div', { className: 'coderef-card__summary' }, summaryBits.join(' ')),
    h('details', { className: 'coderef-card__detail' },
      h('summary', null, t('canvas.expand')),
      h('pre', { className: 'coderef-card__raw' }, text || (isError ? String(error ?? '') : t('canvas.noText')))),
  ]

  // 卡片自己的打开入口：宿主 openFile（右侧栏 openResource → iframe）。
  // 没有路径或宿主没给 openFile 就不画，避免「点不到的按钮」。
  const openLabel = t('canvas.open')
  if (path.length > 0 && typeof props?.openFile === 'function' && openLabel.length > 0) {
    children.push(h('button', {
      type: 'button',
      className: 'coderef-card__open',
      onClick: async () => {
        setOpenError('')
        try {
          const result = await props.openFile(path)
          if (result !== undefined && result !== null && result.ok === false) {
            setOpenError(`${t('canvas.openFailed')}${String(result.error ?? '未知原因')}`)
          }
        } catch (error) {
          setOpenError(`${t('canvas.openFailed')}${String(error?.message ?? error)}`)
        }
      },
    }, openLabel))
  }

  // 缺 COPY key 时 label 为空串：隐藏按钮，绝不把 `card.inspect` 原文画出来。
  const inspectLabel = t('card.inspect')
  if (typeof props?.inspect === 'function' && inspectLabel.length > 0) {
    children.push(h('button', {
      type: 'button',
      className: 'coderef-card__inspect',
      onClick: props.inspect,
    }, inspectLabel))
  }
  if (openError.length > 0) {
    children.push(h('div', { className: 'coderef-card__notice' }, openError))
  }

  return h('div', {
    ref: rootRef,
    className: 'coderef-card coderef-card--canvas',
    'data-state': state,
    'data-call-id': typeof props?.callId === 'string' ? props.callId : undefined,
  }, ...children)
}
