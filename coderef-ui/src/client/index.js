/**
 * coderef-ui 的 Client 半（M0：三个 wire 名各挂一张专用结果卡）。
 *
 * 硬纪律：本文件不出现任何上游包名字面量；所需的上游 API 一律经
 * ../harness-api.js 二次导出取得。卡片实现见 ./cards.js。
 */
import { slots, SLOT, SIDEBAR, sidebar, sendPrompt, createElement, useEffect, useRef, useState } from '../harness-api.js'
import { MetricsCard, GovCard, OperationMemoryCard, DreamCard, setElementFactory, setCardHooks } from './cards.js'
import { CanvasCard } from './canvas-tab.js'
import { AssistantBody, AssistantTitle, AssistantGuide } from './sidebar.js'
import { snapshotFor, subscribe, recordObservation, publishStates, publishTestEnv } from './store.js'
import { observe } from './observer.js'
import { fetchMarks } from './testenv-bridge.js'

/** 业务侧使用的 Context 类型别名（类型-only，不产生运行时 import）。 */
/** @typedef {import('../harness-api.js').PlugContext} PlugContext */

/** dsh.client.inject：平台按服务名注入，与上游包名无关。 */
export const inject = ['slots', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'remote']

/** wire 名 → 卡片组件 + effect key。三个名字都是真调用名，占用即替换 generic row。 */
const TOOL_CARDS = [
  ['coderef_metrics_report', MetricsCard, 'coderef-ui.metrics-toolview'],
  ['coderef_gov_report', GovCard, 'coderef-ui.gov-toolview'],
  ['coderef_operation_memory', OperationMemoryCard, 'coderef-ui.operation-memory-toolview'],
  ['coderef_dream', DreamCard, 'coderef-ui.dream-toolview'],
  // 业务画布：不做侧栏内嵌（12b §一.7），卡片只给摘要 + 「项目助理 → 画布」入口指引。
  ['coderef_canvas_board', CanvasCard, 'coderef-ui.canvas-toolview'],
]

/**
 * @param {PlugContext} ctx - 平台注入的 Client Context。
 */

// 先把宿主的 createElement 递给卡片层：React 18 与 19 的元素形状不同，
// 手搓描述符在 19 上会被当成普通对象（真 GUI 上工具卡整块消失）。
setElementFactory(createElement)
// 快照写入与画布组展开都放在 effect：渲染期写 store 会形成「写 → 通知 → 渲染」的闭环。
setCardHooks({ useEffect, useRef, useState })

/** 侧栏助理的样式：一次注入，不依赖构建期的 CSS modules。导出供用例断言规则存在。 */
export const ASSISTANT_CSS = `
.coderef-assistant{padding:12px 14px;font-size:13px;line-height:1.6;color:inherit;display:flex;flex-direction:column;gap:18px}
.coderef-assistant__section-title{font-weight:600;font-size:12px;opacity:.62;letter-spacing:.02em;margin-bottom:8px}
.coderef-assistant__metrics{display:flex;flex-direction:column;gap:6px}
.coderef-assistant__env{font-size:12px;opacity:.62;padding:0 0 8px;border-bottom:1px solid rgba(0,0,0,.06);margin-bottom:10px}
.coderef-assistant__flow{font-size:12px;opacity:.75;padding:2px 0}
.coderef-assistant__metric{display:flex;justify-content:space-between;gap:12px;align-items:baseline}
.coderef-assistant__metric-name{opacity:.78}
.coderef-assistant__metric-value{font-variant-numeric:tabular-nums;font-weight:600}
.coderef-assistant__metric-value.is-unknown{font-weight:500;opacity:.55}
.coderef-assistant__note{margin:8px 0 0;font-size:12px;opacity:.6}
.coderef-assistant__empty{font-size:12px;opacity:.55;padding:10px 0}
.coderef-assistant__empty.is-error{border-left:2px solid #c0392b;padding-left:8px;opacity:.85}
.coderef-states{display:flex;flex-direction:column;gap:6px}
.coderef-states__title{font-weight:600;font-size:12px;opacity:.62;letter-spacing:.02em}
.coderef-states__row{border:1px solid rgba(128,128,128,.24);border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;gap:4px}
.coderef-states__row[data-open="true"]{border-color:rgba(128,128,128,.45);background:rgba(128,128,128,.03)}
.coderef-states__row.is-off{opacity:.45;border-style:dashed}
.coderef-states__head{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;cursor:default}
.coderef-states__row:not(.is-off) .coderef-states__head{cursor:pointer}
.coderef-states__caret{font-size:10px;opacity:.5;width:10px;flex:none}
.coderef-states__name{font-size:12px;font-weight:600;flex:none}
.coderef-states__word{font-size:11px;padding:0 6px;border-radius:999px;border:1px solid currentColor;opacity:.7;flex:none}
.coderef-states__word.is-attention{color:#b45309;opacity:.95}
.coderef-states__word.is-ok{color:#15803d;opacity:.85}
.coderef-states__word.is-unknown,.coderef-states__word.is-na{opacity:.5}
.coderef-states__summary{font-size:12.5px;line-height:1.5;flex:1 1 100%}
.coderef-states__switch{flex:none;margin-left:auto;font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid rgba(128,128,128,.45);background:transparent;color:inherit;cursor:pointer}
.coderef-states__switch.is-off{border-style:dashed;opacity:.7}
.coderef-states__layer2{margin-top:2px;padding-top:6px;border-top:1px dashed rgba(128,128,128,.25);display:flex;flex-direction:column;gap:3px}
.coderef-states__fact{display:flex;gap:8px;font-size:11.5px;line-height:1.5}
.coderef-states__fact-label{flex:none;width:56px;opacity:.55}
.coderef-states__fact-value{opacity:.8;word-break:break-all}
.coderef-states__note{font-size:11px;opacity:.5;line-height:1.45}
.coderef-states__more,.coderef-states__open-page,.coderef-states__confirm{align-self:flex-start;margin-top:2px;padding:2px 8px;font-size:11px;border:1px solid rgba(128,128,128,.35);border-radius:5px;background:transparent;color:inherit;cursor:pointer}
.coderef-states__more:hover,.coderef-states__open-page:hover,.coderef-states__confirm:hover{border-color:rgba(128,128,128,.6)}
.coderef-states__layer3{display:flex;flex-direction:column;gap:2px;padding:4px 0 0 8px;border-left:2px solid rgba(128,128,128,.22)}
.coderef-states__entry{font-size:11.5px;line-height:1.5;opacity:.82}
/* 「还有 M 条」：说明不是清单本身，淡一档，但必须看得见 */
.coderef-states__entries-more{font-size:11px;line-height:1.45;opacity:.55;padding-left:8px}
/* 只有计数、没有明细的说明：这是「为什么没按钮」的解释，不能淡到看不见 */
.coderef-states__note.coderef-states__count-only{opacity:.62}
.coderef-states__error{font-size:11.5px;padding:4px 6px;border-left:2px solid #c0392b;opacity:.8}
.coderef-states__foot{font-size:10.5px;opacity:.45;line-height:1.5}
.coderef-assistant__group{margin-bottom:10px}
.coderef-assistant__group-title{font-size:12px;font-weight:600;display:flex;gap:8px;align-items:center;margin-bottom:4px}
.coderef-assistant__tag{font-size:11px;font-weight:400;padding:1px 6px;border-radius:999px;border:1px solid currentColor;opacity:.55}
.coderef-assistant__item{padding:3px 0 3px 10px;border-left:2px solid rgba(128,128,128,.28);margin-left:2px}
.coderef-assistant__evidence{font-size:12px;opacity:.7;padding:2px 0}
.coderef-assistant__stamp{font-size:11px;opacity:.5;margin-top:6px}
.coderef-assistant__tab-title{font-size:13px}
.coderef-assistant__guide{display:block;width:100%;text-align:left;padding:12px;border:1px solid rgba(128,128,128,.3);border-radius:8px;background:transparent;color:inherit;cursor:pointer;font:inherit}
.coderef-canvas-list{display:flex;flex-direction:column;gap:6px}
.coderef-canvas-list__head{display:flex;align-items:center;gap:6px}
.coderef-canvas-list__title{font-weight:600;font-size:12px;opacity:.62;letter-spacing:.02em}
.coderef-canvas-list__count{font-size:11px;opacity:.5}
.coderef-canvas-list__source{font-size:10.5px;opacity:.55;line-height:1.4}
.coderef-canvas-list__source[data-source="config"]{color:#b45309}
.coderef-canvas-list__refresh{margin-left:auto;font-size:11px;padding:1px 8px;border:1px solid rgba(128,128,128,.4);border-radius:999px;background:transparent;color:inherit;cursor:pointer}
.coderef-canvas-list__refresh:hover{border-color:rgba(128,128,128,.65)}
.coderef-canvas-list__row{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;width:100%;text-align:left;padding:5px 8px;border:1px solid rgba(128,128,128,.24);border-radius:8px;background:transparent;color:inherit;cursor:pointer;font:inherit}
.coderef-canvas-list__row:hover{border-color:rgba(128,128,128,.55)}
.coderef-canvas-list__name{font-size:12px;font-weight:600;word-break:break-all}
.coderef-canvas-list__mode{font-size:10.5px;padding:0 6px;border-radius:999px;border:1px solid currentColor;opacity:.7;white-space:nowrap}
.coderef-canvas-list__row[data-mode="declared"] .coderef-canvas-list__mode{color:#15803d}
.coderef-canvas-list__row[data-mode="heuristic"] .coderef-canvas-list__mode{color:#b45309}
.coderef-canvas-list__row[data-parse-ok="false"] .coderef-canvas-list__name{opacity:.75}
.coderef-canvas-list__meta{flex-basis:100%;font-size:11px;opacity:.55;line-height:1.45}
.coderef-canvas-list__hint{font-size:11.5px;opacity:.6;line-height:1.5}
.coderef-canvas-list__hint.is-error{opacity:.8;border-left:2px solid #c0392b;padding-left:8px}
.coderef-canvas-list__hint.is-warn{opacity:.75}
.coderef-canvas-list__note{font-size:10.5px;opacity:.5;line-height:1.45}
.coderef-assistant__guide:hover{border-color:rgba(128,128,128,.55)}
.coderef-assistant__guide-title{font-weight:600;font-size:13px;margin-bottom:4px}
.coderef-assistant__guide-desc{font-size:12px;opacity:.65}
.coderef-assistant__cta{margin-top:8px;padding:5px 12px;border-radius:6px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.coderef-assistant__cta:hover:not(:disabled){border-color:rgba(128,128,128,.7)}
.coderef-assistant__cta:disabled{opacity:.5;cursor:default}
.coderef-assistant__composer{display:flex;gap:6px;align-items:center;padding-top:14px;border-top:1px solid rgba(128,128,128,.18);flex-wrap:wrap}
.coderef-assistant__input{flex:1;min-width:0;padding:7px 10px;border-radius:6px;border:1px solid rgba(128,128,128,.32);background:transparent;color:inherit;font:inherit;font-size:12px}
.coderef-assistant__input:focus{outline:none;border-color:rgba(128,128,128,.62)}
.coderef-assistant__send{padding:7px 12px;border-radius:6px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.coderef-assistant__send:disabled{opacity:.45;cursor:default}
.coderef-assistant__notice{flex-basis:100%;font-size:11px;opacity:.6;padding-top:2px}
.coderef-assistant__badge{display:inline-block;font-size:10px;padding:0 5px;border-radius:3px;border:1px solid rgba(128,128,128,.4);opacity:.7;margin-right:6px;vertical-align:1px}
.coderef-assistant__who{font-size:11px;opacity:.5;margin-right:6px}
.coderef-assistant__text{display:block;margin-top:2px;font-size:12px}
/* 工具结果卡：真 GUI 里这些类名原先一条样式都没有，卡片只剩裸文本。
   状态用左边框颜色区分，且 failed/unknown 不给绿色，避免把「算不出来」看成健康。 */
.coderef-card{border:1px solid rgba(128,128,128,.28);border-radius:8px;padding:8px 10px;margin:2px 0;display:flex;flex-direction:column;gap:4px}
.coderef-card[data-state="failed"]{border-left:3px solid #c0392b}
.coderef-card[data-state="unknown"]{border-left:3px solid #b45309}
.coderef-card[data-state="pending"]{border-left:3px dashed rgba(128,128,128,.5)}
.coderef-card[data-state="ok"]{border-left:3px solid #15803d}
.coderef-card__title{font-weight:600;font-size:12.5px}
.coderef-card__summary{font-size:12.5px;opacity:.85;line-height:1.5}
.coderef-card__detail summary{cursor:pointer;font-size:11.5px;opacity:.6;margin-top:2px}
.coderef-card__raw{white-space:pre-wrap;font-size:11.5px;opacity:.8;margin:6px 0 0;max-height:240px;overflow:auto}
.coderef-card__inspect,.coderef-card__open{align-self:flex-start;margin-top:4px;padding:2px 8px;font-size:11px;border:1px solid rgba(128,128,128,.35);border-radius:5px;background:transparent;color:inherit;cursor:pointer}
.coderef-card__open{border-color:rgba(128,128,128,.6);font-weight:600}
.coderef-card__notice{font-size:11px;line-height:1.45;opacity:.85;border-left:2px solid #c0392b;padding-left:6px}
/* 右栏 tab 标签：534px 宽下 boards.html 被截成 boards.h…（dockkit 的 min-width
   只有 80px，活动 tab 还要给关闭按钮让出 24px）。给文件名留出可辨认宽度；
   再窄时由 dockkit 自己的横向滚动接管，不压掉文件名。 */
[data-dockkit-strip] [data-dockkit-tab]{min-width:128px}
.coderef-card__section{font-size:11.5px;font-weight:600;margin-top:4px}
.coderef-card__tag{font-size:10.5px;opacity:.6;margin-left:6px}
.coderef-card__technical{font-size:11px;opacity:.6}
/* 回合头「画布」入口：挂在宿主回合头 button 内部、与 label / chevron 同层。
   只用自己的类名，不改宿主类名与全局标签样式。 */
.coderef-canvas-badge{margin-left:auto;flex:none;font-size:11px;line-height:18px;padding:0 8px;border-radius:999px;border:1px solid rgba(128,128,128,.45);color:inherit;opacity:.9;cursor:pointer;white-space:nowrap}
.coderef-canvas-badge:hover,.coderef-canvas-badge:focus-visible{border-color:rgba(128,128,128,.8);opacity:1;outline:none}
.coderef-canvas-badge[data-state="failed"]{border-color:#c0392b;color:#c0392b}
`

/** 注入一次样式；已存在就不重复加。 */
function ensureAssistantStyle() {
  if (typeof document === 'undefined') return
  if (document.getElementById('coderef-assistant-style') !== null) return
  const style = document.createElement('style')
  style.id = 'coderef-assistant-style'
  style.textContent = ASSISTANT_CSS
  document.head.appendChild(style)
}

export function apply(ctx) {
  ensureAssistantStyle()

  /**
   * 启动对话观察（幂等）。侧栏一打开就在看，不依赖工具被调用。
   * 观察失败只记日志，绝不影响主对话。
   */
  /** 每个会话一个测试环境轮询定时器；重复渲染时清旧的。 */
  const testEnvTimers = new Map()
  /** 已经启动过观察的会话：重复挂载/重渲染都不再触发一次读表与写库。 */
  const observing = new Set()

  const startObserving = (sessionId) => {
    // 幂等必须在这里兜住：下面既开事件流、又立刻读一次配对表并写 store，
    // 重复调用会在「渲染 → 写 store → 通知 → 渲染」里自转（真 GUI 上直接 OOM）。
    if (observing.has(sessionId)) return
    observing.add(sessionId)
    // 观察器自身的故障要能被看见，而不是静默什么都不发生。
    const fail = (error) => {
      const message = String(error?.message ?? error)
      recordObservation(sessionId, {
        kind: 'observer-error', label: '观察器', role: 'tool',
        text: `观察没能启动：${message}`, at: Date.now(),
      })
    }
    // `remote.session` 是 API 网关按命名空间提供的服务；有些 assembly（本仓实测的
    // web profile）没有选它。inject 里声明它会永久等一个不存在的服务、整个插件
    // 都不激活，所以这里用 unchecked 读取：拿不到就如实说观察器不可用，侧栏照常。
    const remoteSession = () => {
      try {
        if (typeof ctx.get === 'function') {
          const found = ctx.get('remote.session')
          if (found !== undefined && found !== null) return found
        }
      } catch { /* 未选该 namespace */ }
      try { return ctx.remote?.session } catch { return undefined }
    }
    try {
      observe(
      {
        async follow(request, signal) {
          const namespace = remoteSession()
          if (namespace === undefined || typeof namespace.follow !== 'function') {
            throw new Error('宿主没有提供 remote.session（观察器不可用，侧栏其它内容不受影响）')
          }
          return ctx.remote.$stream({
            name: 'coderef observer',
            open: inner => namespace.follow(request, inner),
            ended: () => new Error('coderef observer: session stream ended'),
            carrierFailed: () => {},
          })
        },
      },
      sessionId,
      entry => recordObservation(sessionId, entry),
        error => {
          try { ctx.logger?.warn?.('coderef observer unavailable: %s', String(error?.message ?? error)) } catch { /* 日志失败忽略 */ }
          fail(error)
        },
        states => publishStates(sessionId, states),
      )
    } catch (error) {
      fail(error)
    }

    // 测试环境配对表：问 env 插件 node 半的权威路由，写进同一个 store。
    // 失败也要落一条（ok:false），界面说「读不到」而不是「没配对」。
    const syncTestEnv = () => {
      void fetchMarks()
        .then(result => {
          publishTestEnv(sessionId, result)
          // 路由不存在（0.3 默认不带 ui-test-env 的 node 半）就停掉轮询：
          // 每 60 秒撞一次 404 只会在 console 里堆噪音，界面结论并不会变。
          if (result.missing === true) {
            const timer = testEnvTimers.get(sessionId)
            if (timer !== undefined) {
              clearInterval(timer)
              testEnvTimers.delete(sessionId)
            }
          }
        })
        .catch(() => publishTestEnv(sessionId, { ok: false, marks: {} }))
    }
    syncTestEnv()
    // 同一会话只保留一个轮询：侧栏重复渲染会多次进来，旧的要清掉。
    const previous = testEnvTimers.get(sessionId)
    if (previous !== undefined) clearInterval(previous)
    const timer = setInterval(syncTestEnv, 60_000)
    testEnvTimers.set(sessionId, timer)
  }

  // ── 常驻侧边助理（M1）：右侧栏一个标签，跨对话不消失 ──────────────────────
  // 数据来自 ./store.js（卡片渲染时写入），不新建 Remote 桥。
  /**
   * hooks.assistant 每个会话只建一份。
   * 宿主按对象身份缓存 hook（bindSnapshotSelector 捕获 subscribe/getSnapshot），
   * 每次渲染新建一份会让 uSES 反复重绑；getSnapshot 又必须返回缓存对象（store 已按会话缓存）。
   * @param {string} sessionId
   */
  const assistantHooks = new Map()
  const hooksFor = (sessionId) => {
    let hooks = assistantHooks.get(sessionId)
    if (hooks === undefined) {
      hooks = {
        getSnapshot: () => snapshotFor(sessionId),
        subscribe: (listener) => subscribe(() => { listener() }),
      }
      assistantHooks.set(sessionId, hooks)
    }
    return hooks
  }

  // 打开工作区文件：复用宿主已验证的通路。
  //
  // dsh 0.2.3 起 `session/openWorkspacePath` 已被移除（原生文件操作搬到
  // desktopFiles），0.3 里对侧栏真正可用的是 `sidebarRight.openResource`——
  // 聊天里的 `openFile` 就是它：把文件地址交给右侧栏的资源标签打开
  // （Web 下渲染在侧栏/iframe 里）。这里不碰文件系统，只构造同一个地址。
  const encodeSegment = segment => encodeURIComponent(segment).replace(/%3A/gi, ':')
  const fileAddress = (sessionId, path) => {
    const normalized = String(path ?? '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
    const encoded = normalized.split('/').map(encodeSegment).join('/')
    return `dsh-resource://file/session/${encodeSegment(sessionId)}/${encoded}`
  }
  const openFileFor = (sessionId) => async (path) => {
    try {
      if (typeof path !== 'string' || path.trim().length === 0) {
        return { ok: false, error: '没有可打开的文件路径' }
      }
      if (typeof ctx.sidebarRight?.openResource !== 'function') {
        return { ok: false, error: '当前宿主不支持打开文件' }
      }
      ctx.sidebarRight.openResource(fileAddress(sessionId, path.trim()))
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  const injectAssistant = (sessionId) => ({
    sessionId,
    // 面板挂载后由 useEffect 调一次（渲染期调用会形成写→通知→渲染的闭环）。
    observe: () => { startObserving(sessionId) },
    openTab: (kind, options) => ctx.sidebarRight.openTab(kind, options),
    // 侧栏自己不能调工具：发一条消息，让模型去调。结果经卡片写回 store。
    askAssistant: (text) => {
      const binding = ctx.sessions.binding(sessionId)
      const session = binding?.session
      if (session === undefined) return Promise.resolve({ ok: false, error: '这个会话没连上，先刷新试试' })
      return sendPrompt(session, text)
    },
    openFile: openFileFor(sessionId),
    hooks: {
      assistant: hooksFor(sessionId),
    },
  })

  sidebar.registerType(ctx, {
    id: SIDEBAR.TAB_KIND,
    kind: SIDEBAR.TAB_KIND,
    multiple: false,
    priority: 'extension',
    title: () => '项目助理',
    guide: [{
      id: 'open-assistant',
      order: 30,
      title: () => '项目助理',
      description: () => '这个项目的情况、我注意到的事、以及数字从哪来。',
    }],
  })

  sidebar.injectSlot(ctx, SIDEBAR.GUIDE_SLOT, () => sidebar.registerSlot(ctx, {
    name: SIDEBAR.GUIDE_SLOT, key: SIDEBAR.TAB_KIND, locale: 'coderefUi', inject: injectAssistant,
  }, AssistantGuide), 'coderef-ui.guide')

  sidebar.injectSlot(ctx, SIDEBAR.PANE_SLOT, () => sidebar.registerSlot(ctx, {
    name: SIDEBAR.PANE_SLOT, key: SIDEBAR.TAB_KIND, locale: 'coderefUi', inject: injectAssistant,
  }, AssistantBody), 'coderef-ui.pane')

  sidebar.injectSlot(ctx, SIDEBAR.TITLE_SLOT, () => sidebar.registerSlot(ctx, {
    name: SIDEBAR.TITLE_SLOT, key: SIDEBAR.TAB_KIND, locale: 'coderefUi', inject: injectAssistant,
  }, AssistantTitle), 'coderef-ui.title')

  for (const [wireName, Card, effectKey] of TOOL_CARDS) {
    slots.inject(
      ctx,
      SLOT.TOOL_CALL_TOOLVIEW,
      () => slots.register(ctx, {
        name: SLOT.TOOL_CALL_TOOLVIEW,
        key: wireName,
        locale: 'coderefUi',
        // 卡片要把结果写进按会话分桶的快照，侧栏助理才能读到。
        // 画布卡额外注入 openFile：卡片自己的「打开画布」走宿主 openResource
        // （右侧栏 iframe），侧栏「项目助理 → 画布」列表保留为第二入口。
        inject: (sessionId) => (wireName === 'coderef_canvas_board'
          ? { sessionId, openFile: openFileFor(sessionId) }
          : { sessionId }),
      }, Card),
      effectKey,
    )
  }
}
