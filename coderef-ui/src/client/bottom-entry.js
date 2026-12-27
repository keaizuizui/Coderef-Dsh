/**
 * 底部状态栏的「项目审计官」快捷入口。
 *
 * 挂载在宿主的 conversation.composer.dock（就是输入框下方那行 tok/s、缓存命中状态栏），
 * 与右侧「开始」页的入口卡片并存：用户既可以从右侧栏打开，也可以从底部一键打开/收起。
 * 点击只调宿主 sidebarRight 的公开方法，不碰 DOM，也不读写项目文件。
 */
import { createElement, slots, SIDEBAR } from '../harness-api.js'

export const BOTTOM_ENTRY_ID = 'coderef-assistant-bottom'
export const BOTTOM_ENTRY_CSS = `
.coderef-bottom-entry{padding:1px 8px;border-radius:999px;border:1px solid rgba(128,128,128,.45);background:transparent;color:inherit;font:inherit;font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap}
.coderef-bottom-entry:hover,.coderef-bottom-entry:focus-visible{border-color:rgba(128,128,128,.85)}
.coderef-bottom-entry[data-active="true"]{border-color:rgba(21,128,61,.65);color:#15803d}
`

function ensureStyle() {
  if (typeof document === 'undefined') return
  if (document.getElementById('coderef-bottom-entry-style') !== null) return
  const style = document.createElement('style')
  style.id = 'coderef-bottom-entry-style'
  style.textContent = BOTTOM_ENTRY_CSS
  document.head.appendChild(style)
}

/** 打开或收起右侧「项目审计官」面板。 */
export function toggleAssistantPanel(ctx) {
  const right = ctx?.sidebarRight
  if (!right) return false
  const expanded = typeof right.isExpanded === 'function' ? right.isExpanded() : false
  if (!expanded) {
    if (typeof right.toggleExpanded === 'function') right.toggleExpanded()
    if (typeof right.openTab === 'function') right.openTab(SIDEBAR.TAB_KIND)
    return true
  }
  const sessionId = ctx.sessionId
  const tabs = typeof right.tabsIn === 'function' && sessionId ? right.tabsIn(sessionId) : []
  const mine = tabs.find(tab => tab?.kind === SIDEBAR.TAB_KIND)
  if (mine !== undefined && typeof right.closeIn === 'function') {
    right.closeIn(sessionId, mine.id)
    return false
  }
  if (typeof right.openTab === 'function') right.openTab(SIDEBAR.TAB_KIND)
  return true
}

/** 底部状态栏按钮组件；active 反映当前会话是否已打开「项目审计官」。 */
export function BottomAssistantEntry(props) {
  const sessionId = props?.sessionId
  const right = props?.sidebarRight
  const tabs = typeof right?.tabsIn === 'function' && sessionId ? right.tabsIn(sessionId) : []
  const active = tabs.some(tab => tab?.kind === SIDEBAR.TAB_KIND)
  return createElement('button', {
    type: 'button',
    className: 'coderef-bottom-entry',
    'data-active': active ? 'true' : 'false',
    title: '打开或收起右侧「项目审计官」面板',
    onClick: () => toggleAssistantPanel(props),
  }, '项目审计官')
}

/** 注册到底部状态栏（conversation.composer.dock 是 list slot，不与宿主 UsagePill 冲突）。 */
export function registerBottomEntry(ctx) {
  ensureStyle()
  slots.inject(ctx, 'conversation.composer.dock', () => slots.register(ctx, {
    name: 'conversation.composer.dock',
    id: BOTTOM_ENTRY_ID,
    order: 20,
    inject: (sessionId) => ({ sessionId, sidebarRight: ctx.sidebarRight }),
  }, BottomAssistantEntry), 'coderef-ui.bottom-entry')
}
