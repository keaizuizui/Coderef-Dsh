/**
 * 业务画布的工具结果卡（`coderef_canvas_board`）。
 *
 * 卡片承担两个入口，任选其一都能打开：
 *   1. 卡片自己的「打开画布」按钮（走宿主 `openFile`，右侧栏 iframe 打开）；
 *   2. 右侧「项目审计官 → 画布」列表（常驻、可刷新，作为第二入口保留）。
 *
 * 第三个入口是回合头部的「画布」徽标（见 `mountTurnBadge`）：卡片把同一份
 * 解析出的路径挂到「已完成，用时 N 秒」那一行旁边，点一下即展开该回合并在
 * 右栏打开画布。卡片被宿主折叠时徽标仍然可见，这是「画布已生成」本身的第一入口。
 *
 * dsh 0.3 的紧凑工具视图会把这张卡盖在助手消息下面：DOM 在、`data-state=ok`，
 * 但所在工具组与回合行默认折叠，用户看不到也点不到。卡片因此在挂载后从自己
 * 向上逐层展开（含切到「轨迹」再切回「对话」后的重挂），每展开一层重新检查
 * 可见性，直到卡片真的可见或层数用尽。
 *
 * dsh 0.3 的折叠分两层，事件也分两种（读宿主 ChatGroupSeat / ChatNodeSeat 得到）：
 *   1. 回合/节点行用 `hidden="until-found"`，宿主在元素上监听 `beforematch`
 *      （浏览器的「页内查找可命中隐藏内容」通路）来调用 reveal，把这一层展开；
 *      只点工具组 header 不会解除这一层，这就是旧版 header.click() 最终仍不可见的原因。
 *   2. 工具组自己的 `button[aria-expanded]` 只负责组内展开/收起。
 * 所以这里先对含本卡的 process 祖先派发 `beforematch`，再按需点开 header。
 *
 * 纪律：
 *   - 不硬抢宿主的回合折叠：展开只做有限几层；宿主回合结束后仍折叠时，
 *     侧栏「项目审计官 → 画布」是常驻可见入口（卡片摘要与工具结果正文都写明）；
 *   - 打不开的入口不画：没有 openFile 或没有路径就不画「打开画布」；
 *   - 没有路径时也不写「点下方打开画布」——不指向一个不存在的按钮；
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
  'canvas.openHere': '也可以点下方「打开画布」。',
  'canvas.whereToOpen': '右侧「项目审计官 → 画布」列表是常驻入口：这张卡随回合折叠后，仍可从那里按文件名打开。',
  'canvas.heuristic': '这个项目还没有业务定义（target_arch）：板来自启发式，不是业务方确认。',
  'canvas.noReplay': '这次没跑路径：卡片都标「未跑路径」，不是「正常」。',
  'canvas.failed': '这次画布没生成，先看原因再重试。',
  'canvas.pending': '正在生成画布…',
  'canvas.noText': '这次没有拿到画布结果，先不下结论。',
  'canvas.expand': '点开看数据边界',
  'canvas.badge': '画布',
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
 * 工具文本里的产物路径。两种正文都要认：
 *   第一次生成     `业务画布已生成：/…/boards.html`
 *   内容未变化     `业务画布内容未变化，本次未重写（沿用已有产物）：/…/boards.html`
 * 只回一个路径不带「已生成」，内容没变时仍要能打开沿用下来的文件。
 * @param {string} text
 * @returns {string}
 */
export function canvasPathFromText(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const generated = /业务画布已生成[：:]\s*([^\n]+)/.exec(text)
  const unchanged = /业务画布内容未变化[^\n]*?[：:]\s*([^\n]+)/.exec(text)
  const raw = (generated?.[1] ?? unchanged?.[1] ?? '').trim()
  // 内核可能回占位符而不是路径：那不是可打开的文件，按「没有路径」处理。
  if (raw.length === 0 || raw.startsWith('（内核未回产物路径）')) return ''
  return raw
}

/**
 * 从工具渲染文本里取结构化事实。取不到就返回 null（摘要退回原文第一行），不猜。
 * @param {string} text
 */
export function parseCanvasReport(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const path = canvasPathFromText(text)
  const counts = text.match(/板 (\d+) 块 · 卡 (\d+) 张 · 板间方向 (\d+) 个 · 冲突 (\d+) 条/)
  const replay = text.match(/回放：(\d+) 步/)
  const heuristic = /业务口径：启发式/.test(text)
  const noReplay = /回放：本次没跑路径/.test(text)
  if (path.length === 0 && !counts) return null
  return {
    path,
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
 * 卡片是否真的能被用户看到。
 *
 * 宿主折叠用 `hidden="until-found"`（不是 display:none），所以以属性为主判据；
 * 再兜底计算样式。jsdom 没有布局，不拿 getBoundingClientRect 当判据。
 * @param {any} node
 * @returns {boolean}
 */
export function isCardVisible(node) {
  if (node === null || node === undefined || node.isConnected === false) return false
  let element = node
  while (element !== null && element !== undefined && element.nodeType === 1) {
    if (element.hasAttribute?.('hidden')) return false
    if (element.getAttribute?.('aria-hidden') === 'true') return false
    const view = element.ownerDocument?.defaultView
    if (view !== null && view !== undefined && typeof view.getComputedStyle === 'function') {
      let style = null
      try { style = view.getComputedStyle(element) } catch { style = null }
      if (style !== null && (style.display === 'none' || style.visibility === 'hidden')) return false
    }
    element = element.parentElement
  }
  return true
}

/** 最近的 `hidden` 祖先（含自身）。 */
function nearestHiddenAncestor(node) {
  let element = node
  while (element !== null && element !== undefined && element.nodeType === 1) {
    if (element.hasAttribute?.('hidden')) return element
    element = element.parentElement
  }
  return null
}

/**
 * dsh 的 process 层：回合行 `data-turn-process-member`、工具组 `data-step-process`。
 * 这两层都通过 `hidden="until-found"` + `beforematch` 提供「显示这一层」的通路。
 * @param {any} node
 * @returns {Element[]} 由内到外
 */
function hostProcessLayers(node) {
  const layers = []
  let element = node?.parentElement ?? null
  while (element !== null && element !== undefined && element.nodeType === 1) {
    if (element.hasAttribute?.('data-step-process') || element.hasAttribute?.('data-turn-process-member')) {
      layers.push(element)
    }
    element = element.parentElement
  }
  return layers
}

/**
 * 从卡片往上找最近的、控制本卡所在子树的折叠控件。
 * 认两种：`button[aria-expanded="false"]`（宿主工具组 header）与未展开的 `details > summary`。
 * @param {any} node
 * @returns {Element|null}
 */
function nearestCollapsedControl(node) {
  let element = node?.parentElement ?? null
  while (element !== null && element !== undefined && element.nodeType === 1) {
    const candidates = element.querySelectorAll?.('button[aria-expanded="false"], [role="button"][aria-expanded="false"]') ?? []
    for (const candidate of candidates) {
      if (node.contains(candidate)) continue
      const controls = candidate.getAttribute('aria-controls')
      if (controls !== null && controls.length > 0) {
        const target = candidate.ownerDocument?.getElementById?.(controls)
        if (target !== null && target !== undefined && target.contains(node)) return candidate
        continue
      }
      // 没有 aria-controls 的宿主只可能是本层的组头：限定在工具组容器里。
      if (element.hasAttribute('data-step-process')) return candidate
    }
    const details = element.querySelectorAll?.('details:not([open])') ?? []
    for (const item of details) {
      if (!item.contains(node)) continue
      const summary = item.querySelector('summary')
      if (summary !== null) return summary
    }
    element = element.parentElement
  }
  return null
}

/**
 * 完整的指针/鼠标事件序列。宿主有的控件只监听 pointerdown，`element.click()`
 * 不会经过那条路径；序列带 bubbles / cancelable / composed，且逐类派发。
 * @param {any} element
 */
function pressSequence(element) {
  const view = element.ownerDocument?.defaultView
  const MouseEventCtor = view?.MouseEvent ?? (typeof MouseEvent === 'function' ? MouseEvent : null)
  if (MouseEventCtor === null) return
  const init = { bubbles: true, cancelable: true, composed: true, view, button: 0 }
  let pointer = null
  if (typeof view?.PointerEvent === 'function') {
    try {
      pointer = new view.PointerEvent('pointerdown', {
        ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1,
      })
    } catch { pointer = null }
  }
  element.dispatchEvent(pointer ?? new MouseEventCtor('pointerdown', { ...init, buttons: 1 }))
  element.dispatchEvent(new MouseEventCtor('mousedown', { ...init, buttons: 1, detail: 1 }))
  element.dispatchEvent(new MouseEventCtor('mouseup', { ...init, buttons: 0, detail: 1 }))
  element.dispatchEvent(new MouseEventCtor('click', { ...init, buttons: 0, detail: 1 }))
}

/**
 * 派发 beforematch。事件必须用元素所在窗口的构造器：jsdom/多 realm 下
 * 全局 Event 与 element.ownerDocument 的 Event 不是同一个类，构造出来的
 * 事件会被 dispatchEvent 拒绝（宿主监听器永远收不到）。
 * @param {any} element
 */
function dispatchBeforeMatch(element) {
  const view = element?.ownerDocument?.defaultView
  const EventCtor = view?.Event ?? (typeof Event === 'function' ? Event : null)
  if (EventCtor === null) return
  element.dispatchEvent(new EventCtor('beforematch', { bubbles: false, cancelable: true }))
}

/**
 * 画布卡所在 flow item 的回合标识。dsh 0.3 给每个 flow item 写 `data-chat-turn`，
 * 回合头（`turn-process`）与工具结果同属一个回合，用这个值对齐。
 * @param {any} node
 * @returns {string|null}
 */
function turnIdOf(node) {
  let element = node
  while (element !== null && element !== undefined && element.nodeType === 1) {
    if (element.hasAttribute?.('data-chat-turn')) return element.getAttribute('data-chat-turn')
    element = element.parentElement
  }
  return null
}

/**
 * 找画布卡所在回合的头部挂载点：dsh 0.3 的「已完成，用时 N 秒」是
 * `[data-chat-flow-kind="turn-process"]` 里的 `button[data-turn-process]`
 * （见宿主 TurnProcessNodeView）。
 *
 * 只认同一个 `data-chat-turn`：找不到匹配就不挂，宁可没有入口，也不把徽标
 * 挂到别的回合头上。宿主没有 `data-chat-turn` 时，只在「最近的、且只含一个
 * 回合头」的祖先里挂，避免歧义。结构再变（没有回合头）就返回 null。
 *
 * @param {any} node 画布卡根节点
 * @returns {{ row: Element, button: Element }|null}
 */
export function turnHeaderFor(node) {
  const turn = turnIdOf(node)
  let scope = node?.parentElement ?? null
  while (scope !== null && scope !== undefined && scope.nodeType === 1) {
    const rows = scope.querySelectorAll?.('[data-chat-flow-kind="turn-process"]') ?? []
    if (turn !== null) {
      for (const row of rows) {
        if (row.getAttribute('data-chat-turn') !== turn) continue
        const button = row.querySelector?.('button[data-turn-process]')
        if (button !== null && button !== undefined) return { row, button }
      }
    } else {
      const buttons = scope.querySelectorAll?.('button[data-turn-process]') ?? []
      if (buttons.length === 1) return { row: buttons[0].parentElement, button: buttons[0] }
      if (buttons.length > 1) return null
    }
    scope = scope.parentElement
  }
  return null
}

/** 徽标类名与去重表：只作用于插件自己插入的节点，不碰宿主类名。 */
const BADGE_CLASS = 'coderef-canvas-badge'
const BADGES = new WeakMap()

/**
 * 在回合头挂「画布」入口。这是画布卡之外的第三个入口，与卡片、侧栏列表
 * 指向同一份文件（路径来自 `parseCanvasReport`，与卡片同一数据源）。
 *
 * 纪律：
 *   - 没有路径 / 没有 openFile / 没有文案：不画（打不开的入口不画）；
 *   - 找不到回合头：返回空清理函数，不报错（宿主 DOM 变了就降级为无徽标）；
 *   - 回合还没结束时宿主不渲染回合头：用 MutationObserver 等它出现，
 *     卡片卸载时一并断开，不常驻观察；
 *   - 点击只展开这一层（宿主自己的 aria-expanded=false 才按），不反复抢折叠。
 *
 * @param {any} root 画布卡根节点
 * @param {{ path?: string, openFile?: Function, label?: string, failedPrefix?: string }} options
 * @returns {() => void} 清理函数
 */
export function mountTurnBadge(root, options = {}) {
  const path = typeof options.path === 'string' ? options.path.trim() : ''
  const openFile = typeof options.openFile === 'function' ? options.openFile : null
  const label = typeof options.label === 'string' ? options.label : ''
  const failedPrefix = typeof options.failedPrefix === 'string' ? options.failedPrefix : ''
  if (root === null || root === undefined || path.length === 0 || openFile === null || label.length === 0) {
    return () => {}
  }
  const doc = root.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  if (doc === null || doc === undefined) return () => {}

  let disposed = false
  let record = null
  let observing = false
  let pending = false
  let observer = null

  const recordFor = (header) => {
    const existing = BADGES.get(header.row)
    if (existing !== undefined && existing.badge.isConnected === true) {
      existing.count += 1
      existing.path = path
      existing.openFile = openFile
      existing.failedPrefix = failedPrefix
      existing.badge.setAttribute('data-canvas-path', path)
      return existing
    }
    const badge = doc.createElement('span')
    badge.className = BADGE_CLASS
    badge.setAttribute('role', 'button')
    badge.setAttribute('tabindex', '0')
    badge.setAttribute('data-canvas-badge', 'true')
    badge.setAttribute('data-canvas-path', path)
    badge.setAttribute('title', label)
    badge.textContent = label
    const created = { badge, count: 1, row: header.row, path, openFile, failedPrefix }
    const activate = async (event) => {
      if (event !== undefined && event !== null) {
        event.preventDefault?.()
        // 徽标挂在回合头 button 内部：不把点击冒泡成宿主的折叠切换。
        event.stopPropagation?.()
      }
      try {
        const button = badge.closest?.('button[data-turn-process]') ?? null
        if (button !== null && button.getAttribute?.('aria-expanded') === 'false') {
          pressSequence(button)
          await nextTick()
        }
        const result = await created.openFile(created.path)
        if (result !== undefined && result !== null && result.ok === false) {
          created.badge.setAttribute('data-state', 'failed')
          created.badge.setAttribute('title', `${created.failedPrefix}${String(result.error ?? '')}`)
        }
      } catch (error) {
        // 打不开不是崩溃：卡片仍在，侧栏列表仍是常驻入口。
        try {
          created.badge.setAttribute('data-state', 'failed')
          created.badge.setAttribute('title', `${created.failedPrefix}${String(error?.message ?? error)}`)
        } catch { /* 徽标已被宿主移除 */ }
      }
      // 回合展开后把这张卡所在的工具组也展开：不然「回合开了、卡片还在组里折着」，
      // 用户以为入口没生效。有限层，不反复抢折叠。
      try { await revealCard(root) } catch { /* 宿主结构变了也不影响已经打开的画布 */ }
    }
    const onKeyDown = (event) => {
      if (event?.key !== 'Enter' && event?.key !== ' ') return
      void activate(event)
    }
    badge.addEventListener('click', activate)
    badge.addEventListener('keydown', onKeyDown)
    // 与宿主头部现有控件同层：插在 label / chevron 之间；没有 chevron 就追加。
    const chevron = header.button.querySelector?.('svg') ?? null
    try {
      header.button.insertBefore(badge, chevron)
    } catch {
      header.button.appendChild(badge)
    }
    BADGES.set(header.row, created)
    return created
  }

  const tryMount = () => {
    if (disposed || record !== null) return
    let header = null
    try { header = turnHeaderFor(root) } catch { header = null }
    if (header === null) return
    try {
      record = recordFor(header)
    } catch {
      record = null
      return
    }
    stopObserving()
  }

  const stopObserving = () => {
    if (observing && observer !== null) {
      try { observer.disconnect() } catch { /* 已断开 */ }
    }
    observing = false
    observer = null
  }

  const scheduleTry = () => {
    if (disposed || record !== null || pending) return
    pending = true
    const view = doc.defaultView
    const raf = view?.requestAnimationFrame
    const run = () => { pending = false; tryMount() }
    if (typeof raf === 'function') raf(run)
    else setTimeout(run, 0)
  }

  tryMount()
  // 回合未结束时宿主不渲染回合头（status !== 'closed' 直接 return null）：
  // 卡片已经挂上但头部稍后才出现，这里等它，不重启、不轮询。
  if (record === null) {
    const view = doc.defaultView
    const ObserverCtor = view?.MutationObserver ?? (typeof MutationObserver === 'function' ? MutationObserver : null)
    if (ObserverCtor !== null && doc.body !== null && doc.body !== undefined) {
      try {
        observer = new ObserverCtor(scheduleTry)
        observer.observe(doc.body, { childList: true, subtree: true })
        observing = true
      } catch {
        observer = null
        observing = false
      }
    }
  }

  return () => {
    disposed = true
    stopObserving()
    if (record === null) return
    record.count -= 1
    if (record.count > 0) return
    // 最后一个引用卸载时才摘徽标并清去重表：同一回合多张画布卡共用一个入口。
    BADGES.delete(record.row)
    try { record.badge.remove() } catch { /* 宿主已移除 */ }
  }
}

/** 等 React 提交：优先等一帧；无 rAF（jsdom）时退化为一个宏任务。 */
function nextTick() {
  return new Promise((resolve) => {
    const view = typeof document !== 'undefined' ? document.defaultView : null
    const raf = view?.requestAnimationFrame
    if (typeof raf === 'function') {
      raf(() => resolve())
      return
    }
    setTimeout(resolve, 0)
  })
}

/**
 * 条件等待：直到 DOM 达到预期状态或超时，而不是盲等固定 tick。
 *
 * 宿主事件（beforematch/pointerdown）触发的 React 提交可能晚于 `setTimeout 0`；
 * 固定等待会让下一步抢在提交前执行（如 beforematch 的 setOpen(true) 还没落地
 * 就点 header，`setOpen(v => !v)` 把刚展开的组又收起来）。这里等「这一层已解锁
 * 或卡片已可见」再继续，从根上避免重复切换。
 */
async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return true
    if (Date.now() >= deadline) return false
    await nextTick()
  }
}

/**
 * 从卡片向上逐层展开，直到可见或层数用尽。
 *
 * 顺序：先让宿主的 process 层走自己的 reveal（beforematch），再处理任何
 * `hidden` 祖先，最后点展开控件；每步之后都重新检查可见性。
 * 只做有限层、只做一次：宿主回合结束后若仍折叠，不回抢（常驻入口在侧栏）。
 *
 * @param {any} root 卡片根节点
 * @param {{ maxLayers?: number, wait?: () => Promise<void>, alive?: () => boolean, waitTimeoutMs?: number }} [options]
 * @returns {Promise<boolean>} 结束时卡片是否可见
 */
export async function revealCard(root, options = {}) {
  if (root === null || root === undefined) return false
  const maxLayers = Number.isFinite(options.maxLayers) ? options.maxLayers : 8
  const wait = typeof options.wait === 'function' ? options.wait : null
  const waitTimeoutMs = Number.isFinite(options.waitTimeoutMs) ? options.waitTimeoutMs : 500
  const alive = typeof options.alive === 'function' ? options.alive : () => true
  /** 每步之后等「该层已解锁」这个 DOM 事实；注入 wait 的确定性用例保持旧语义。 */
  const settle = async predicate => {
    if (wait !== null) {
      await wait()
      return
    }
    await waitUntil(predicate, waitTimeoutMs)
  }
  const attempted = new Set()
  let hostRevealed = false
  for (let layer = 0; layer < maxLayers; layer += 1) {
    if (!alive()) return false
    if (!hostRevealed) {
      hostRevealed = true
      const layers = hostProcessLayers(root)
      for (const element of layers) {
        if (!attempted.has(element)) {
          attempted.add(element)
          try {
            // 宿主在元素上直接监听 beforematch（页内查找可命中隐藏内容）。
            dispatchBeforeMatch(element)
          } catch { /* 宿主结构变了也不能让这张卡崩 */ }
        }
      }
      if (layers.length > 0) {
        await settle(() => isCardVisible(root)
          || layers.every(element => !element.hasAttribute('hidden')))
        continue
      }
    }
    if (isCardVisible(root)) return true
    const hidden = nearestHiddenAncestor(root)
    if (hidden !== null && !attempted.has(hidden)) {
      attempted.add(hidden)
      try { dispatchBeforeMatch(hidden) } catch { /* 同上 */ }
      await settle(() => isCardVisible(root) || !hidden.hasAttribute('hidden'))
      continue
    }
    const control = nearestCollapsedControl(root)
    if (control !== null && !attempted.has(control)) {
      attempted.add(control)
      try { pressSequence(control) } catch { /* 同上 */ }
      await settle(() => isCardVisible(root)
        || control.getAttribute('aria-expanded') !== 'false'
        || control.parentElement?.hasAttribute('open') === true)
      continue
    }
    break
  }
  return isCardVisible(root)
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

  // dsh 0.3 的折叠有两层：回合/节点行的 `hidden=until-found`（beforematch 才展开）
  // 与工具组自己的 `button[aria-expanded]`。mount 后从卡片向上逐层展开；
  // 切到「轨迹」再回「对话」整棵重挂时同样生效。用户随后手动折叠不会触发重跑
  // （依赖是路径），回合结束后宿主仍折叠也不回抢——侧栏是常驻入口。
  useCardEffect(() => {
    const node = rootRef.current
    if (node === null || node === undefined) return undefined
    let alive = true
    // 推到宏任务：宿主的 hidden 属性与 beforematch 监听都还没在这次提交里落好。
    const timer = setTimeout(() => {
      void revealCard(node, { alive: () => alive })
    }, 0)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [path])

  // 第三个入口：回合头「画布」徽标。路径与卡片同一份（parseCanvasReport），
  // 没有路径就不挂；宿主回合头还没出现（回合未结束）时等它出现再挂。
  useCardEffect(() => {
    const node = rootRef.current
    if (node === null || node === undefined || path.length === 0) return undefined
    return mountTurnBadge(node, {
      path,
      openFile: props?.openFile,
      label: t('canvas.badge'),
      failedPrefix: t('canvas.openFailed'),
    })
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
    // 有路径才有「点下方打开画布」；没路径不指向一个不存在（也不画）的按钮。
    // 侧栏「项目审计官 → 画布」是常驻入口，无论有没有路径都写。
    if (path.length > 0) summaryBits.push(t('canvas.openHere'))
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
