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
/** Host 的变更事件路由（SSE）：新画布落盘即时刷新；失败时退回轮询。 */
export const CANVAS_EVENTS_ROUTE = '/plugin/coderef/canvases/events'

/** 兜底轮询：SSE 不可用、断线、或宿主没有 webServer 时，30 秒仍会重读。 */
const POLL_MS = 30_000

/** 把会话 id 拼进请求：Host 按它解析当前工作区，解析不到再退回配置根。 */
function withSession(path, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  return id.length === 0 ? path : `${path}?session=${encodeURIComponent(id)}`
}

const COPY = {
  'canvasList.title': '画布',
  'canvasList.refresh': '刷新',
  'canvasList.count': '{count} 份',
  'canvasList.loading': '正在读画布列表…',
  'canvasList.empty': '还没有画布',
  'canvasList.emptyHint': '对我说「画一张业务画布」，我会生成到 .coderef/canvas/ 并列在这里。',
  'canvasList.actionLabel': '画一张业务画布',
  'canvasList.actionPrompt': '请为这个项目画一张业务画布（调用 coderef_canvas_board），生成到 .coderef/canvas/ 并告诉我结果。',
  'canvasList.unreadable': '读不到画布列表：{reason}',
  'canvasList.unreadableNote': '这是「读不到」，不是「没有画布」。',
  'canvasList.missing': '当前宿主没有画布列表接口（不是没有画布）。',
  'canvasList.sourceSession': '来源：当前会话工作区',
  'canvasList.sourceConfig': '来源：插件配置根（会话未解析）',
  'canvasList.parseFailed': '计数读不出来',
  'canvasList.modeDeclared': '人写口径',
  'canvasList.modeHeuristic': '启发式',
  'canvasList.modeUnknown': '口径未知',
  'canvasList.openFailed': '打开失败：',
  // 三种画布格式各说各的计数：业务画布数板，流程图数泳道，架构视图数角色。
  // 混用一套标签会把「这张图没有板」画成「板 0」——那不是事实。
  'canvasList.countsBoard': '板 {boards} · 卡 {cards} · 方向 {arrows}',
  'canvasList.countsFlow': '泳道 {lanes} · 节点 {nodes} · 连线 {edges}',
  'canvasList.countsArch': '角色 {roles} · 模块 {modules} · 违规 {violations}',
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
 * @param {string} [sessionId] 当前会话；Host 按它解析工作区
 * @returns {Promise<{ok: boolean, project?: string, files?: any[], missing?: boolean, reason?: string, source?: 'session'|'config', fallbackReason?: string, revision?: number}>}
 *   missing=true 表示路由本身不存在（404），调用方应说「没有接口」而不是「没有画布」。
 */
export async function fetchCanvases(fetchImpl = globalThis.fetch, sessionId = '') {
  if (typeof fetchImpl !== 'function') return { ok: false, reason: '当前环境不能发请求' }
  let response
  try {
    response = await fetchImpl(withSession(CANVAS_ROUTE, sessionId), { credentials: 'same-origin', headers: { accept: 'application/json' } })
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
    source: body.source === 'session' ? 'session' : 'config',
    fallbackReason: nonEmpty(body.fallbackReason) ? body.fallbackReason : '',
    revision: Number.isFinite(body.revision) ? body.revision : 0,
  }
}

/**
 * 规范化清单：只保留真实文件条目，按 mtime 倒序（同时间按文件名）。
 * 解析失败的条目（parseOk:false）保留——文件真的在，只是计数读不出来。
 *
 * `format` 缺省时按字段推断（有 boards 就是业务画布）：老版本 Host 不带这个
 * 字段，不能因此把整行的计数丢掉。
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
    const format = item.format === 'flow' || item.format === 'arch' || item.format === 'board'
      ? item.format
      : (Number.isFinite(item.boards) ? 'board' : 'unknown')
    files.push({
      file: item.file.trim(),
      path: item.path.trim(),
      mtime: item.mtime,
      size: Number.isFinite(item.size) ? item.size : 0,
      parseOk: item.parseOk === true,
      format,
      fingerprint: nonEmpty(item.fingerprint) ? item.fingerprint : '',
      title: nonEmpty(item.title) ? item.title : '',
      mode: item.mode === 'declared' || item.mode === 'heuristic' ? item.mode : 'unknown',
      boards: Number.isFinite(item.boards) ? item.boards : null,
      cards: Number.isFinite(item.cards) ? item.cards : null,
      arrows: Number.isFinite(item.arrows) ? item.arrows : null,
      conflicts: Number.isFinite(item.conflicts) ? item.conflicts : null,
      lanes: Number.isFinite(item.lanes) ? item.lanes : null,
      nodes: Number.isFinite(item.nodes) ? item.nodes : null,
      edges: Number.isFinite(item.edges) ? item.edges : null,
      roles: Number.isFinite(item.roles) ? item.roles : null,
      modules: Number.isFinite(item.modules) ? item.modules : null,
      violations: Number.isFinite(item.violations) ? item.violations : null,
      reason: nonEmpty(item.reason) ? item.reason : '',
    })
  }
  files.sort((a, b) => (b.mtime - a.mtime) || a.file.localeCompare(b.file))
  return files
}

/**
 * 一行里那串计数：按格式换标签，缺的字段显示 0（Host 只在能数出来时给数字）。
 * @param {(key: string, values?: any) => string} t
 * @param {any} file
 * @returns {string}
 */
function countsText(t, file) {
  if (file.format === 'flow') {
    return t('canvasList.countsFlow', {
      lanes: file.lanes ?? 0, nodes: file.nodes ?? 0, edges: file.edges ?? 0,
    })
  }
  if (file.format === 'arch') {
    return t('canvasList.countsArch', {
      roles: file.roles ?? 0, modules: file.modules ?? 0, violations: file.violations ?? 0,
    })
  }
  return t('canvasList.countsBoard', {
    boards: file.boards ?? 0, cards: file.cards ?? 0, arrows: file.arrows ?? 0,
  })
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
 * @param {{ kind: 'loading'|'ok'|'empty'|'error'|'missing', files?: any[], reason?: string, project?: string, source?: 'session'|'config', fallbackReason?: string }} input.state
 * @param {(key: string, values?: any) => string} input.t
 * @param {() => void} [input.onRefresh]
 * @param {(path: string) => void} [input.onOpen]
 * @param {string} [input.notice]
 * @param {(prompt: string) => void} [input.onAsk] 空态行动按钮：没有回调时只保留文案，不画按钮
 * @returns {any} React 元素
 */
export function renderCanvasList({ state, t, onRefresh, onOpen, notice = '', onAsk }) {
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
  // 来源必须显式：按会话工作区列，和"会话解析不到、退回配置根"是两件事，
  // 不写清楚用户会把旧根下的画布当成当前工作区的。
  if (state?.source === 'session' || state?.source === 'config') {
    children.push(h('div', {
      className: 'coderef-canvas-list__source',
      'data-source': state.source,
      title: nonEmpty(state?.fallbackReason) ? state.fallbackReason : '',
    }, state.source === 'session' ? t('canvasList.sourceSession') : t('canvasList.sourceConfig')))
  }
  if (kind === 'loading') {
    children.push(h('div', { className: 'coderef-canvas-list__hint' }, t('canvasList.loading')))
  } else if (kind === 'empty') {
    children.push(h('div', { className: 'coderef-canvas-list__empty' }, t('canvasList.empty')))
    children.push(h('div', { className: 'coderef-canvas-list__hint' }, t('canvasList.emptyHint')))
    // 空态不只说「还没有」，还让这句提示可以点：真的发一条「画一张业务画布」。
    if (typeof onAsk === 'function') {
      children.push(h('button', {
        type: 'button',
        className: 'coderef-canvas-list__action',
        onClick: () => { onAsk(t('canvasList.actionPrompt')) },
      }, t('canvasList.actionLabel')))
    }
  } else if (kind === 'missing') {
    children.push(h('div', { className: 'coderef-canvas-list__hint is-warn' }, t('canvasList.missing')))
  } else if (kind === 'error') {
    children.push(h('div', { className: 'coderef-canvas-list__hint is-error' },
      t('canvasList.unreadable', { reason: state?.reason ?? '未知原因' })))
    children.push(h('div', { className: 'coderef-canvas-list__note' }, t('canvasList.unreadableNote')))
  } else {
    for (const file of files) {
      // 口径（人写/启发式）只有业务画布有：另两种格式不画「口径未知」的假标签。
      const mode = file.format === 'flow' || file.format === 'arch' ? null : modeOf(t, file.mode)
      const meta = file.parseOk
        ? [
            formatWhen(file.mtime),
            countsText(t, file),
            Number.isFinite(file.conflicts) && file.conflicts > 0 ? `冲突 ${file.conflicts}` : '',
          ].filter(Boolean).join(' · ')
        : `${formatWhen(file.mtime)} · ${t('canvasList.parseFailed')}`
      children.push(h('button', {
        type: 'button',
        className: 'coderef-canvas-list__row',
        ...(mode === null ? {} : { 'data-mode': mode.tone }),
        'data-format': file.format ?? 'unknown',
        'data-parse-ok': file.parseOk ? 'true' : 'false',
        title: file.path,
        onClick: () => { if (typeof onOpen === 'function') onOpen(file.path) },
      },
      h('span', { className: 'coderef-canvas-list__name' }, file.file),
      mode === null ? null : h('span', { className: 'coderef-canvas-list__mode' }, mode.text),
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
      const result = await fetchCanvases(undefined, sessionId)
      if (cancelled) return
      if (result.ok) {
        setState({
          kind: result.files.length > 0 ? 'ok' : 'empty',
          files: result.files,
          project: result.project,
          source: result.source,
          fallbackReason: result.fallbackReason,
        })
      } else if (result.missing === true) {
        setState({ kind: 'missing', files: [], reason: result.reason })
      } else {
        setState({ kind: 'error', files: [], reason: result.reason })
      }
    }
    void load()
    const timer = setInterval(() => { void load() }, POLL_MS)
    // 文件系统监听 → SSE：新画布落盘即时重读；EventSource 不存在或连不上时
    // 不影响 30 秒轮询兜底。
    let events = null
    if (typeof globalThis.EventSource === 'function') {
      try {
        events = new globalThis.EventSource(withSession(CANVAS_EVENTS_ROUTE, sessionId))
        events.addEventListener('canvas', () => { void load() })
      } catch {
        events = null
      }
    }
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') void load()
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisible)
    }
    return () => {
      cancelled = true
      clearInterval(timer)
      try { events?.close?.() } catch { /* 已关闭 */ }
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
    // 侧栏把会话发送函数递进来；未提供时自动隐藏按钮。
    onAsk: typeof props?.onAsk === 'function' ? props.onAsk : undefined,
  })
}
