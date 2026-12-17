/**
 * 侧栏「画布」区块：列这个项目里真实存在过的画布文件。
 *
 * 为什么放在侧栏：真实对话里，画布工具卡会被折叠的「已调用工具…」盖住，
 * DOM 在但用户看不到也点不到。文件本身一直在 `.coderef/canvas/`，所以入口
 * 应该是一个常驻、可刷新、按生成时间排序的列表。
 *
 * 数据来源：Host 的只读路由 `GET /plugin/coderef/canvases`（见 coderef-dsh
 * 的 `canvas/route.js`）。它只读真实目录项与 HTML 里的嵌入数据：
 *   - 文件不存在 → 不列；
 *   - 文件存在但数据读不出 → 列出来并写「计数读不出来」，不伪造 0；
 *   - 接口不存在/读失败 → 说「读不到」，绝不说「还没有画布」。
 *
 * 打开文件复用宿主已验证的通路：`openFile(path)` 由入口注入（内部就是
 * `sidebarRight.openResource(dsh-resource://file/…)`，与聊天里的 openFile 同一接缝）。
 */
import { h } from './cards.js'
import { formatWhen } from './cards.js'
// 业务源码不出现上游包名字面量：hooks 一律经 harness-api 二次导出。
import { useEffect, useState } from '../harness-api.js'

/** Host 注册的清单路由（与 coderef-dsh/src/canvas/route.js 保持一致）。 */
export const CANVAS_ROUTE = '/plugin/coderef/canvases'

/** 面板可见时的自动刷新间隔：文件可能被别的会话生成，30 秒足够且不吵。 */
const POLL_MS = 30_000

const COPY = {
  'canvasList.title': '画布',
  'canvasList.refresh': '刷新',
  'canvasList.count': '{count} 份',
  'canvasList.loading': '正在读画布列表…',
  'canvasList.empty': '还没有画布',
  'canvasList.emptyHint': '对我说「画一张业务画布」，我会生成到 .coderef/canvas/ 并列在这里。',
  'canvasList.unreadable': '读不到画布列表：{reason}',
  'canvasList.unreadableNote': '这是「读不到」，不是「没有画布」。',
  'canvasList.missing': '当前宿主没有画布列表接口（不是没有画布）。',
  'canvasList.parseFailed': '计数读不出来',
  'canvasList.modeDeclared': '人写口径',
  'canvasList.modeHeuristic': '启发式',
  'canvasList.modeUnknown': '口径未知',
  'canvasList.openFailed': '打开失败：',
  'canvasList.counts': '板 {boards} · 卡 {cards} · 方向 {arrows}',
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

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * 读画布清单。
 *
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<{ok: boolean, project?: string, files?: any[], missing?: boolean, reason?: string}>}
 *   missing=true 表示路由本身不存在（404），调用方应说「没有接口」而不是「没有画布」。
 */
export async function fetchCanvases(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') return { ok: false, reason: '当前环境不能发请求' }
  let response
  try {
    response = await fetchImpl(CANVAS_ROUTE, { credentials: 'same-origin', headers: { accept: 'application/json' } })
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
  if (response?.status === 404) return { ok: false, missing: true, reason: '404' }
  if (!response || response.ok !== true) {
    return { ok: false, reason: `HTTP ${response?.status ?? '?'}` }
  }
  let body
  try {
    body = await response.json()
  } catch (error) {
    return { ok: false, reason: `返回不是 JSON：${String(error?.message ?? error)}` }
  }
  if (!isObject(body) || body.ok !== true) {
    return { ok: false, reason: nonEmpty(body?.error) ? body.error : '返回体没有 ok:true' }
  }
  const files = normalizeFiles(body.files)
  return {
    ok: true,
    project: nonEmpty(body.project) ? body.project : '',
    files,
  }
}

/**
 * 规范化清单：只保留真实文件条目，按 mtime 倒序（同时间按文件名）。
 * 解析失败的条目（parseOk:false）保留——文件真的在，只是计数读不出来。
 * @param {unknown} raw
 * @returns {any[]}
 */
export function normalizeFiles(raw) {
  if (!Array.isArray(raw)) return []
  const files = []
  for (const item of raw) {
    if (!isObject(item)) continue
    if (!nonEmpty(item.file) || !nonEmpty(item.path)) continue
    if (typeof item.mtime !== 'number' || !Number.isFinite(item.mtime)) continue
    files.push({
      file: item.file.trim(),
      path: item.path.trim(),
      mtime: item.mtime,
      size: Number.isFinite(item.size) ? item.size : 0,
      parseOk: item.parseOk === true,
      fingerprint: nonEmpty(item.fingerprint) ? item.fingerprint : '',
      title: nonEmpty(item.title) ? item.title : '',
      mode: item.mode === 'declared' || item.mode === 'heuristic' ? item.mode : 'unknown',
      boards: Number.isFinite(item.boards) ? item.boards : null,
      cards: Number.isFinite(item.cards) ? item.cards : null,
      arrows: Number.isFinite(item.arrows) ? item.arrows : null,
      conflicts: Number.isFinite(item.conflicts) ? item.conflicts : null,
      reason: nonEmpty(item.reason) ? item.reason : '',
    })
  }
  files.sort((a, b) => (b.mtime - a.mtime) || a.file.localeCompare(b.file))
  return files
}

/** 口径 → 文案 + data-mode（样式钩子）。 */
function modeOf(t, mode) {
  if (mode === 'declared') return { text: t('canvasList.modeDeclared'), tone: 'declared' }
  if (mode === 'heuristic') return { text: t('canvasList.modeHeuristic'), tone: 'heuristic' }
  return { text: t('canvasList.modeUnknown'), tone: 'unknown' }
}

/**
 * 纯渲染：数据状态由调用方给，便于在 node 里断言（不需要 DOM/React 运行时）。
 *
 * @param {object} input
 * @param {{ kind: 'loading'|'ok'|'empty'|'error'|'missing', files?: any[], reason?: string, project?: string }} input.state
 * @param {(key: string, values?: any) => string} input.t
 * @param {() => void} [input.onRefresh]
 * @param {(path: string) => void} [input.onOpen]
 * @param {string} [input.notice]
 * @returns {any} React 元素
 */
export function renderCanvasList({ state, t, onRefresh, onOpen, notice = '' }) {
  const kind = state?.kind ?? 'loading'
  const files = Array.isArray(state?.files) ? state.files : []
  const head = h('div', { className: 'coderef-canvas-list__head' },
    kind === 'ok' ? h('span', { className: 'coderef-canvas-list__count' }, t('canvasList.count', { count: files.length })) : null,
    h('button', {
      type: 'button',
      className: 'coderef-canvas-list__refresh',
      title: t('canvasList.refresh'),
      onClick: () => { if (typeof onRefresh === 'function') onRefresh() },
    }, t('canvasList.refresh')))

  const children = [head]
  if (kind === 'loading') {
    children.push(h('div', { className: 'coderef-canvas-list__hint' }, t('canvasList.loading')))
  } else if (kind === 'empty') {
    children.push(h('div', { className: 'coderef-canvas-list__empty' }, t('canvasList.empty')))
    children.push(h('div', { className: 'coderef-canvas-list__hint' }, t('canvasList.emptyHint')))
  } else if (kind === 'missing') {
    children.push(h('div', { className: 'coderef-canvas-list__hint is-warn' }, t('canvasList.missing')))
  } else if (kind === 'error') {
    children.push(h('div', { className: 'coderef-canvas-list__hint is-error' },
      t('canvasList.unreadable', { reason: state?.reason ?? '未知原因' })))
    children.push(h('div', { className: 'coderef-canvas-list__note' }, t('canvasList.unreadableNote')))
  } else {
    for (const file of files) {
      const mode = modeOf(t, file.mode)
      const meta = file.parseOk
        ? [
            formatWhen(file.mtime),
            t('canvasList.counts', { boards: file.boards, cards: file.cards, arrows: file.arrows }),
            Number.isFinite(file.conflicts) && file.conflicts > 0 ? `冲突 ${file.conflicts}` : '',
          ].filter(Boolean).join(' · ')
        : `${formatWhen(file.mtime)} · ${t('canvasList.parseFailed')}`
      children.push(h('button', {
        type: 'button',
        className: 'coderef-canvas-list__row',
        'data-mode': mode.tone,
        'data-parse-ok': file.parseOk ? 'true' : 'false',
        title: file.path,
        onClick: () => { if (typeof onOpen === 'function') onOpen(file.path) },
      },
      h('span', { className: 'coderef-canvas-list__name' }, file.file),
      h('span', { className: 'coderef-canvas-list__mode' }, mode.text),
      h('span', { className: 'coderef-canvas-list__meta' }, meta)))
    }
  }
  if (notice.length > 0) children.push(h('div', { className: 'coderef-canvas-list__hint is-error' }, notice))
  return h('div', { className: 'coderef-canvas-list' }, ...children)
}

/**
 * 面板组件：挂载即读一次，之后在
 *   ① 快照变化（工具调用结束会写 store，refreshToken 随之变化）
 *   ② 面板重新可见（visibilitychange）
 *   ③ 每 30 秒
 * 时刷新；另有手动「刷新」。
 *
 * @param {any} props 侧栏注入（sessionId / openFile / t / refreshToken）
 */
export function CanvasList(props) {
  const t = makeT(props?.t)
  const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
  const refreshToken = props?.refreshToken
  const [nonce, setNonce] = useState(0)
  const [state, setState] = useState({ kind: 'loading', files: [] })
  const [notice, setNotice] = useState('')

  useEffect(() => {
    if (sessionId.length === 0) {
      setState({ kind: 'empty', files: [] })
      return undefined
    }
    let cancelled = false
    const load = async () => {
      const result = await fetchCanvases()
      if (cancelled) return
      if (result.ok) {
        setState({ kind: result.files.length > 0 ? 'ok' : 'empty', files: result.files, project: result.project })
      } else if (result.missing === true) {
        setState({ kind: 'missing', files: [], reason: result.reason })
      } else {
        setState({ kind: 'error', files: [], reason: result.reason })
      }
    }
    void load()
    const timer = setInterval(() => { void load() }, POLL_MS)
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') void load()
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisible)
    }
    return () => {
      cancelled = true
      clearInterval(timer)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisible)
      }
    }
  }, [sessionId, refreshToken, nonce])

  const open = async (path) => {
    setNotice('')
    if (typeof props?.openFile !== 'function') {
      setNotice(`${t('canvasList.openFailed')}当前宿主不支持打开文件`)
      return
    }
    const result = await props.openFile(path)
    if (result !== undefined && result !== null && result.ok === false) {
      setNotice(`${t('canvasList.openFailed')}${String(result.error ?? '未知原因')}`)
    }
  }

  return renderCanvasList({
    state,
    t,
    onRefresh: () => setNonce(value => value + 1),
    onOpen: path => { void open(path) },
    notice,
  })
}
