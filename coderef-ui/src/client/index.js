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
import { registerConfigPage } from './config-page.js'
import { registerBottomEntry } from './bottom-entry.js'
import { snapshotFor, subscribe, recordObservation, publishStates } from './store.js'
import { observe } from './observer.js'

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
  // 业务画布：不做侧栏内嵌（12b §一.7），卡片只给摘要 + 「项目审计官 → 画布」入口指引。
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
/* ── 项目审计官 · 浅色展示层 ──────────────────────────────────────────────
   颜色变量收在 .coderef-assistant 作用域里，不影响宿主其它区域；
   整体保持浅色，不引入深色模式。 */
.coderef-assistant{--cr-surface:#ffffff;--cr-soft:#f8fafc;--cr-line:#e2e8f0;--cr-line-strong:#cbd5e1;--cr-ink:#0f172a;--cr-text:#334155;--cr-muted:#64748b;--cr-faint:#94a3b8;--cr-accent:#2563eb;--cr-accent-soft:#eff6ff;--cr-accent-line:#93c5fd;--cr-ok:#15803d;--cr-ok-soft:#f0fdf4;--cr-warn:#b45309;--cr-warn-soft:#fffbeb;--cr-danger:#b91c1c;--cr-danger-soft:#fef2f2;box-sizing:border-box;padding:12px 12px 14px;font-size:13px;line-height:1.6;color:inherit;display:flex;flex-direction:column;gap:12px;min-height:0;flex:1 1 auto;overflow-y:auto;overscroll-behavior:contain}
.coderef-assistant *{box-sizing:border-box}
/* 顶部页签：分段控件；窄栏（360-420px）五个页签均分、不溢出 */
.coderef-assistant__tabs{display:flex;gap:3px;padding:3px;border-radius:10px;background:#f1f5f9;border:1px solid var(--cr-line);flex:none}
.coderef-assistant__tab{flex:1 1 0;min-width:0;padding:6px 4px;border:0;border-radius:8px;background:transparent;color:var(--cr-muted);font:inherit;font-size:12px;font-weight:600;line-height:1.3;cursor:pointer;white-space:nowrap;text-align:center}
.coderef-assistant__tab:hover{color:var(--cr-text)}
.coderef-assistant__tab.is-active{background:#ffffff;color:var(--cr-ink);box-shadow:0 1px 2px rgba(15,23,42,.12)}
.coderef-assistant__tab:focus-visible{outline:2px solid var(--cr-accent);outline-offset:1px}
.coderef-assistant__panels{display:flex;flex-direction:column;gap:14px;flex:0 0 auto;min-height:0}
.coderef-assistant__panel{display:flex;flex-direction:column;gap:14px;min-width:0}
.coderef-assistant__panel[hidden]{display:none}
.coderef-assistant__section{display:flex;flex-direction:column;gap:8px;min-width:0}
.coderef-assistant__section-title{font-weight:700;font-size:12px;color:var(--cr-muted);letter-spacing:.03em;display:flex;align-items:center;gap:6px}
.coderef-assistant__section-title::before{content:"";flex:none;width:3px;height:11px;border-radius:2px;background:var(--cr-accent);opacity:.8}
.coderef-assistant__sub-title{font-size:11.5px;font-weight:700;color:var(--cr-muted);letter-spacing:.02em}
.coderef-assistant__env{font-size:12px;color:var(--cr-muted);padding:0 0 8px;border-bottom:1px solid var(--cr-line);margin-bottom:10px}
.coderef-assistant__card{border:1px solid var(--cr-line);border-radius:10px;background:var(--cr-surface);padding:9px 10px;display:flex;flex-direction:column;gap:6px;min-width:0}
/* 项目评估台入口卡（报告页签）：浅色同风格卡片，按钮复用 __action */
.coderef-assistant__eval{border:1px solid var(--cr-line);border-radius:10px;background:var(--cr-surface);padding:9px 10px;display:flex;flex-direction:column;gap:6px;min-width:0}
.coderef-assistant__eval-title{font-size:12.5px;font-weight:700;line-height:1.4;color:var(--cr-ink)}
.coderef-assistant__eval-note{font-size:11.5px;line-height:1.5;color:var(--cr-muted);word-break:break-word}
.coderef-assistant__eval-path{font-size:11px;line-height:1.45;color:var(--cr-faint);word-break:break-all}
.coderef-assistant__eval-actions{display:flex;flex-wrap:wrap;gap:6px}
/* 指标块：体检单式 tile 网格（窄栏自动折成两列；数值与分子分母都来自原文） */
.coderef-assistant__tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(132px,1fr));gap:8px}
.coderef-assistant__tile{display:flex;flex-direction:column;gap:4px;padding:9px 10px;border:1px solid var(--cr-line);border-radius:10px;background:var(--cr-surface);min-width:0}
.coderef-assistant__tile[data-tone="unknown"]{border-style:dashed;background:var(--cr-soft)}
.coderef-assistant__tile-name{font-size:11.5px;line-height:1.35;color:var(--cr-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.coderef-assistant__tile-value{font-size:20px;font-weight:700;line-height:1.2;color:var(--cr-ink);font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.coderef-assistant__tile[data-tone="unknown"] .coderef-assistant__tile-value{font-size:14px;font-weight:600;color:var(--cr-muted);padding:3px 0}
.coderef-assistant__tile-track{height:4px;border-radius:999px;background:#e2e8f0;overflow:hidden}
.coderef-assistant__tile[data-tone="unknown"] .coderef-assistant__tile-track{background:repeating-linear-gradient(90deg,#cbd5e1 0 4px,transparent 4px 8px)}
.coderef-assistant__tile-fill{display:block;height:100%;border-radius:999px;background:var(--cr-accent)}
.coderef-assistant__tile[data-tone="unknown"] .coderef-assistant__tile-fill{background:transparent}
.coderef-assistant__tile-meta{font-size:10.5px;line-height:1.4;color:var(--cr-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.coderef-assistant__note{margin:0;font-size:11.5px;line-height:1.5;color:var(--cr-muted)}
.coderef-assistant__fold{margin-top:2px;font-size:11.5px}
.coderef-assistant__fold summary{cursor:pointer;font-size:11.5px;line-height:1.5;color:var(--cr-muted)}
.coderef-assistant__fold summary:hover{color:var(--cr-text)}
.coderef-assistant__pre{margin:6px 0 0;padding:8px;border:1px solid var(--cr-line);border-radius:8px;background:var(--cr-soft);white-space:pre-wrap;word-break:break-word;font-size:11px;line-height:1.5;color:#475569;max-height:200px;overflow:auto}
/* 空态：提示 + 可点行动按钮；按钮点下去发一句固定中文提示 */
.coderef-assistant__empty{display:flex;flex-direction:column;gap:8px;padding:10px;border:1px dashed var(--cr-line-strong);border-radius:10px;background:var(--cr-soft);font-size:12px;line-height:1.55;color:var(--cr-muted)}
.coderef-assistant__empty.is-error{border-style:solid;border-left:3px solid var(--cr-danger);background:var(--cr-danger-soft);color:#7f1d1d}
.coderef-assistant__empty-text{word-break:break-word}
.coderef-assistant__empty-actions{display:flex;flex-wrap:wrap;gap:6px}
.coderef-assistant__action{padding:5px 10px;border-radius:7px;border:1px solid var(--cr-accent-line);background:var(--cr-accent-soft);color:#1d4ed8;font:inherit;font-size:11.5px;font-weight:600;line-height:1.45;cursor:pointer;text-align:left;white-space:normal;word-break:break-word}
.coderef-assistant__action:hover:not(:disabled){border-color:var(--cr-accent);background:#dbeafe}
.coderef-assistant__action:disabled{opacity:.5;cursor:default}
.coderef-assistant__action.is-secondary{border-color:var(--cr-line-strong);background:var(--cr-surface);color:var(--cr-text)}
.coderef-assistant__action.is-secondary:hover:not(:disabled){border-color:var(--cr-faint);background:var(--cr-soft)}
/* 流程与意图行 */
.coderef-assistant__flow-list{display:flex;flex-direction:column;gap:6px}
.coderef-assistant__flow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 9px;border:1px solid var(--cr-line);border-radius:8px;background:var(--cr-soft);font-size:12px;line-height:1.5;color:var(--cr-text);min-width:0}
.coderef-assistant__flow>span{min-width:0;word-break:break-word}
.coderef-assistant__flow .coderef-states__confirm{margin-top:0}
/* 四态状态卡（cards.js 的 FourStatesCard，语义色：正常/注意/未知） */
.coderef-states{display:flex;flex-direction:column;gap:6px}
.coderef-states__title{font-weight:600;font-size:11.5px;color:var(--cr-muted);letter-spacing:.02em}
.coderef-states__row{border:1px solid var(--cr-line);border-left:3px solid var(--cr-line);border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:4px;background:var(--cr-surface);min-width:0}
.coderef-states__row:hover{border-color:var(--cr-line-strong)}
.coderef-states__row[data-status="ok"]{border-left-color:#22c55e}
.coderef-states__row[data-status="attention"]{border-left-color:#f59e0b}
.coderef-states__row[data-status="unknown"],.coderef-states__row[data-status="na"]{border-left-color:var(--cr-line-strong)}
.coderef-states__row[data-open="true"]{border-color:var(--cr-line-strong);background:var(--cr-soft)}
.coderef-states__row.is-off{opacity:.5;border-style:dashed;background:transparent}
.coderef-states__head{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;cursor:default;min-width:0}
.coderef-states__row:not(.is-off) .coderef-states__head{cursor:pointer}
.coderef-states__caret{font-size:10px;color:var(--cr-faint);width:10px;flex:none}
.coderef-states__name{font-size:12px;font-weight:700;flex:none;color:var(--cr-ink)}
.coderef-states__word{font-size:11px;font-weight:600;line-height:1.45;padding:1px 7px;border-radius:999px;border:1px solid currentColor;flex:none;white-space:nowrap}
.coderef-states__word.is-attention{color:var(--cr-warn);background:var(--cr-warn-soft);border-color:#fde68a}
.coderef-states__word.is-ok{color:var(--cr-ok);background:var(--cr-ok-soft);border-color:#bbf7d0}
.coderef-states__word.is-unknown,.coderef-states__word.is-na{color:var(--cr-muted);background:#f1f5f9;border-color:var(--cr-line)}
.coderef-states__summary{font-size:12.5px;line-height:1.5;flex:1 1 100%;color:var(--cr-text);word-break:break-word}
.coderef-states__switch{flex:none;margin-left:auto;font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid var(--cr-line-strong);background:transparent;color:inherit;cursor:pointer}
.coderef-states__switch.is-off{border-style:dashed;opacity:.7}
.coderef-states__layer2{margin-top:4px;padding-top:8px;border-top:1px dashed var(--cr-line);display:flex;flex-direction:column;gap:4px}
.coderef-states__fact{display:flex;gap:8px;font-size:11.5px;line-height:1.5}
.coderef-states__fact-label{flex:none;width:56px;color:var(--cr-muted)}
.coderef-states__fact-value{color:var(--cr-text);word-break:break-word;min-width:0}
.coderef-states__note{font-size:11px;color:var(--cr-faint);line-height:1.45}
.coderef-states__more,.coderef-states__open-page,.coderef-states__confirm{align-self:flex-start;margin-top:4px;padding:4px 10px;font:inherit;font-size:11.5px;font-weight:600;line-height:1.45;border:1px solid var(--cr-line-strong);border-radius:7px;background:var(--cr-surface);color:var(--cr-text);cursor:pointer;text-align:left;white-space:normal}
.coderef-states__more:hover,.coderef-states__open-page:hover{border-color:var(--cr-faint);background:var(--cr-soft)}
.coderef-states__confirm{border-color:var(--cr-accent-line);background:var(--cr-accent-soft);color:#1d4ed8}
.coderef-states__confirm:hover{border-color:var(--cr-accent)}
.coderef-states__layer3{display:flex;flex-direction:column;gap:2px;padding:4px 0 0 8px;border-left:2px solid var(--cr-line)}
.coderef-states__entry{font-size:11.5px;line-height:1.5;color:var(--cr-text);word-break:break-word}
/* 「还有 M 条」：说明不是清单本身，淡一档，但必须看得见 */
.coderef-states__entries-more{font-size:11px;line-height:1.45;color:var(--cr-muted);padding-left:8px}
/* 只有计数、没有明细的说明：这是「为什么没按钮」的解释，不能淡到看不见 */
.coderef-states__note.coderef-states__count-only{color:var(--cr-muted)}
.coderef-states__error{font-size:11.5px;padding:4px 8px;border-left:3px solid var(--cr-danger);border-radius:4px;background:var(--cr-danger-soft);color:#7f1d1d}
.coderef-states__foot{font-size:10.5px;color:var(--cr-faint);line-height:1.5}
/* 观察 / 梦 */
.coderef-assistant__group{border:1px solid var(--cr-line);border-radius:10px;background:var(--cr-surface);padding:8px 10px;display:flex;flex-direction:column;gap:4px;min-width:0}
.coderef-assistant__group-title{font-size:12px;font-weight:700;color:var(--cr-ink);display:flex;gap:8px;align-items:center;margin-bottom:2px;flex-wrap:wrap}
.coderef-assistant__tag{font-size:10.5px;font-weight:500;padding:1px 7px;border-radius:999px;border:1px solid var(--cr-line-strong);color:var(--cr-muted);background:var(--cr-soft);white-space:nowrap}
.coderef-assistant__item{padding:4px 0 4px 10px;border-left:2px solid var(--cr-line-strong);margin-left:1px;font-size:12px;line-height:1.55;color:var(--cr-text);word-break:break-word}
.coderef-assistant__item .coderef-assistant__text{margin-top:2px}
.coderef-assistant__badge{display:inline-block;font-size:10px;padding:0 6px;border-radius:999px;border:1px solid var(--cr-line-strong);color:var(--cr-muted);background:var(--cr-soft);margin-right:6px;vertical-align:1px}
.coderef-assistant__who{font-size:11px;color:var(--cr-faint);margin-right:6px}
.coderef-assistant__text{display:block;font-size:12px;line-height:1.55}
/* 来源与四态注入：紧凑卡片 + 可读的 label/value 行 */
.coderef-assistant__prov{gap:0}
.coderef-assistant__prov-item{display:flex;flex-direction:column;gap:2px;padding:7px 0;border-bottom:1px dashed var(--cr-line)}
.coderef-assistant__prov-item:first-child{padding-top:2px}
.coderef-assistant__prov-item:last-of-type{border-bottom:0}
.coderef-assistant__evidence{font-size:12px;line-height:1.5;color:var(--cr-text);display:flex;align-items:baseline;gap:6px;word-break:break-word}
.coderef-assistant__evidence::before{content:"";flex:none;width:6px;height:6px;border-radius:999px;background:var(--cr-accent);margin-top:5px}
.coderef-assistant__stamp{font-size:11px;line-height:1.55;color:var(--cr-muted);margin-top:2px;padding-left:12px;word-break:break-word}
.coderef-assistant__stamp-label{color:var(--cr-muted)}
.coderef-assistant__prov-updated{border-top:1px dashed var(--cr-line);margin-top:0;padding:7px 0 2px;padding-left:0}
.coderef-assistant__state-chips{display:inline-flex;flex-wrap:wrap;gap:4px;vertical-align:middle}
.coderef-assistant__chip{display:inline-flex;align-items:center;font-size:10.5px;line-height:1.5;padding:1px 6px;border-radius:999px;border:1px solid var(--cr-line);background:var(--cr-soft);color:var(--cr-muted);white-space:nowrap}
.coderef-assistant__chip[data-tone="ok"]{color:var(--cr-ok);background:var(--cr-ok-soft);border-color:#bbf7d0}
.coderef-assistant__chip[data-tone="attention"]{color:var(--cr-warn);background:var(--cr-warn-soft);border-color:#fde68a}
.coderef-assistant__chip[data-tone="unknown"],.coderef-assistant__chip[data-tone="na"]{color:var(--cr-muted);background:#f1f5f9}
/* 报告页签：四态报告卡 + 流程 + 体检原文 */
.coderef-assistant__report-card{border:1px solid var(--cr-line);border-left:3px solid var(--cr-line);border-radius:10px;background:var(--cr-surface);padding:9px 10px;display:flex;flex-direction:column;gap:6px;min-width:0}
.coderef-assistant__report-card[data-tone="ok"]{border-left-color:#22c55e}
.coderef-assistant__report-card[data-tone="attention"]{border-left-color:#f59e0b}
.coderef-assistant__report-card[data-tone="unknown"],.coderef-assistant__report-card[data-tone="na"]{border-left-color:var(--cr-line-strong)}
.coderef-assistant__report-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.coderef-assistant__report-name{font-size:12.5px;font-weight:700;color:var(--cr-ink)}
.coderef-assistant__report-summary{font-size:12px;line-height:1.55;color:var(--cr-text);word-break:break-word}
.coderef-assistant__report-facts{display:flex;flex-wrap:wrap;gap:4px}
.coderef-assistant__fact-chip{font-size:10.5px;line-height:1.5;padding:1px 6px;border-radius:6px;background:var(--cr-soft);border:1px solid var(--cr-line);color:#475569;word-break:break-word}
.coderef-assistant__fact-chip b{font-weight:600;color:var(--cr-muted);margin-right:4px}
.coderef-assistant__report-subtitle{font-size:11px;font-weight:600;color:var(--cr-muted)}
.coderef-assistant__report-entries{display:flex;flex-direction:column;gap:3px;padding:6px 8px;border-left:2px solid var(--cr-line-strong);border-radius:0 8px 8px 0;background:var(--cr-soft)}
.coderef-assistant__report-entry{font-size:11.5px;line-height:1.5;color:var(--cr-text);word-break:break-word}
.coderef-assistant__report-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px}
.coderef-assistant__report-actions .coderef-states__confirm{margin-top:0}
/* 底部提问栏 */
.coderef-assistant__composer{display:flex;gap:6px;align-items:center;padding-top:12px;border-top:1px solid var(--cr-line);flex-wrap:wrap;margin-top:auto;flex:none}
.coderef-assistant__input{flex:1;min-width:0;padding:7px 10px;border-radius:8px;border:1px solid var(--cr-line-strong);background:#ffffff;color:var(--cr-ink);font:inherit;font-size:12px}
.coderef-assistant__input:focus{outline:none;border-color:var(--cr-accent);box-shadow:0 0 0 2px rgba(37,99,235,.12)}
.coderef-assistant__send{padding:7px 12px;border-radius:8px;border:1px solid var(--cr-accent);background:var(--cr-accent);color:#ffffff;font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;flex:none}
.coderef-assistant__send:hover:not(:disabled){background:#1d4ed8;border-color:#1d4ed8}
.coderef-assistant__send:disabled{opacity:.45;cursor:default}
.coderef-assistant__notice{flex-basis:100%;font-size:11px;color:var(--cr-muted);padding-top:2px}
/* 侧栏标签标题 / 开始页入口 */
.coderef-assistant__tab-title{font-size:13px}
.coderef-assistant__guide{display:block;width:100%;text-align:left;padding:12px;border:1px solid var(--cr-line);border-radius:10px;background:#ffffff;color:inherit;cursor:pointer;font:inherit}
.coderef-assistant__guide:hover{border-color:var(--cr-line-strong)}
.coderef-assistant__guide-title{font-weight:700;font-size:13px;margin-bottom:4px}
.coderef-assistant__guide-desc{font-size:12px;color:var(--cr-muted)}
.coderef-assistant__cta{margin-top:8px;padding:5px 12px;border-radius:6px;border:1px solid var(--cr-line-strong);background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.coderef-assistant__cta:hover:not(:disabled){border-color:var(--cr-faint)}
.coderef-assistant__cta:disabled{opacity:.5;cursor:default}
/* 画布列表 */
.coderef-canvas-list{display:flex;flex-direction:column;gap:6px}
.coderef-canvas-list__head{display:flex;align-items:center;gap:6px}
.coderef-canvas-list__title{font-weight:600;font-size:12px;opacity:.62;letter-spacing:.02em}
.coderef-canvas-list__count{font-size:11px;opacity:.55}
.coderef-canvas-list__source{font-size:10.5px;opacity:.6;line-height:1.4}
.coderef-canvas-list__source[data-source="config"]{color:#b45309;opacity:.9}
.coderef-canvas-list__refresh{margin-left:auto;font-size:11px;padding:2px 9px;border:1px solid rgba(128,128,128,.4);border-radius:999px;background:transparent;color:inherit;cursor:pointer}
.coderef-canvas-list__refresh:hover{border-color:rgba(128,128,128,.65)}
.coderef-canvas-list__row{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;width:100%;text-align:left;padding:7px 9px;border:1px solid rgba(128,128,128,.24);border-radius:8px;background:transparent;color:inherit;cursor:pointer;font:inherit}
.coderef-canvas-list__row:hover{border-color:rgba(128,128,128,.55)}
.coderef-canvas-list__name{font-size:12px;font-weight:600;word-break:break-all}
.coderef-canvas-list__mode{font-size:10.5px;padding:0 6px;border-radius:999px;border:1px solid currentColor;opacity:.7;white-space:nowrap}
.coderef-canvas-list__row[data-mode="declared"] .coderef-canvas-list__mode{color:#15803d}
.coderef-canvas-list__row[data-mode="heuristic"] .coderef-canvas-list__mode{color:#b45309}
.coderef-canvas-list__row[data-parse-ok="false"] .coderef-canvas-list__name{opacity:.75}
.coderef-canvas-list__meta{flex-basis:100%;font-size:11px;opacity:.55;line-height:1.45}
.coderef-canvas-list__hint{font-size:11.5px;opacity:.65;line-height:1.5}
.coderef-canvas-list__empty{font-size:12.5px;font-weight:600}
.coderef-canvas-list__hint.is-error{opacity:.85;border-left:2px solid #c0392b;padding-left:8px}
.coderef-canvas-list__hint.is-warn{opacity:.75}
.coderef-canvas-list__note{font-size:10.5px;opacity:.5;line-height:1.45}
.coderef-canvas-list__action{align-self:flex-start;padding:5px 10px;border-radius:7px;border:1px solid #93c5fd;background:#eff6ff;color:#1d4ed8;font:inherit;font-size:11.5px;font-weight:600;line-height:1.45;cursor:pointer}
.coderef-canvas-list__action:hover{border-color:#2563eb;background:#dbeafe}
/* 成果页签：真实产物清单 + 状态/口径/覆盖徽章 + 边界说明卡（浅色，不引入深色主题） */
.coderef-artifacts{display:flex;flex-direction:column;gap:8px;min-width:0}
.coderef-artifacts__head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.coderef-artifacts__summary{font-size:11.5px;font-weight:600;line-height:1.5;color:var(--cr-text);min-width:0;word-break:break-word}
.coderef-artifacts__refresh{margin-left:auto;flex:none;font-size:11px;padding:2px 9px;border:1px solid var(--cr-line-strong);border-radius:999px;background:var(--cr-surface);color:var(--cr-text);cursor:pointer}
.coderef-artifacts__refresh:hover{border-color:var(--cr-faint);background:var(--cr-soft)}
.coderef-artifacts__hint{font-size:11px;line-height:1.5;color:var(--cr-muted);word-break:break-word}
.coderef-artifacts__source{font-size:10.5px;line-height:1.45;color:var(--cr-faint);word-break:break-word}
.coderef-artifacts__source[data-source="config"]{color:var(--cr-warn)}
.coderef-artifacts__state{display:flex;flex-direction:column;gap:6px;align-items:flex-start;padding:9px 10px;border:1px dashed var(--cr-line-strong);border-radius:10px;background:var(--cr-soft);font-size:12px;line-height:1.55;color:var(--cr-text);min-width:0}
.coderef-artifacts__state.is-error{border-style:solid;border-left:3px solid var(--cr-danger);background:var(--cr-danger-soft);color:#7f1d1d}
.coderef-artifacts__state.is-warn{border-left:3px solid var(--cr-warn);background:var(--cr-warn-soft);color:#78350f}
.coderef-artifacts__state-text{word-break:break-word}
.coderef-artifacts__state-note{font-size:11px;line-height:1.5;color:var(--cr-muted)}
.coderef-artifacts__retry{align-self:flex-start;padding:4px 10px;border-radius:7px;border:1px solid var(--cr-accent-line);background:var(--cr-accent-soft);color:#1d4ed8;font:inherit;font-size:11.5px;font-weight:600;line-height:1.45;cursor:pointer}
.coderef-artifacts__retry:hover{border-color:var(--cr-accent);background:#dbeafe}
.coderef-artifacts__card{display:flex;flex-direction:column;gap:6px;padding:9px 10px;border:1px solid var(--cr-line);border-left:3px solid var(--cr-line);border-radius:10px;background:var(--cr-surface);min-width:0}
.coderef-artifacts__card[data-status="ready"]{border-left-color:#22c55e}
.coderef-artifacts__card[data-status="partial"]{border-left-color:#f59e0b}
.coderef-artifacts__card[data-status="draft"]{border-left-color:#3b82f6}
/* 未生成卡片照常展示（虚线边框、柔底），不隐藏也不淡到看不见：用户要知道去哪生成 */
.coderef-artifacts__card[data-status="missing"]{border-left-color:var(--cr-line-strong);border-style:dashed;border-left-style:solid;background:var(--cr-soft)}
.coderef-artifacts__card-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.coderef-artifacts__name{font-size:12.5px;font-weight:700;line-height:1.4;color:var(--cr-ink);word-break:break-word;min-width:0}
.coderef-artifacts__badges{display:inline-flex;flex-wrap:wrap;gap:4px;min-width:0}
.coderef-artifacts__badge{display:inline-flex;align-items:center;font-size:10.5px;font-weight:600;line-height:1.5;padding:1px 7px;border-radius:999px;border:1px solid var(--cr-line-strong);background:var(--cr-soft);color:var(--cr-muted);white-space:nowrap;max-width:100%}
.coderef-artifacts__badge[data-tone="ok"]{color:var(--cr-ok);background:var(--cr-ok-soft);border-color:#bbf7d0}
.coderef-artifacts__badge[data-tone="warn"]{color:var(--cr-warn);background:var(--cr-warn-soft);border-color:#fde68a}
.coderef-artifacts__badge[data-tone="info"]{color:#1d4ed8;background:var(--cr-accent-soft);border-color:var(--cr-accent-line)}
.coderef-artifacts__badge[data-tone="muted"]{color:var(--cr-muted);background:#f1f5f9;border-color:var(--cr-line)}
.coderef-artifacts__badge[data-kind="coverage"]{background:transparent;border-style:dashed;font-weight:500}
.coderef-artifacts__time{font-size:10.5px;line-height:1.45;color:var(--cr-faint)}
.coderef-artifacts__time[data-has-time="false"]{font-style:italic}
.coderef-artifacts__card-summary{font-size:12px;line-height:1.55;color:var(--cr-text);word-break:break-word}
.coderef-artifacts__path{font-size:10.5px;line-height:1.45;color:var(--cr-faint);word-break:break-all}
.coderef-artifacts__provenance{font-size:10.5px;line-height:1.55;color:#64748b;border-left:2px solid var(--cr-line);padding-left:8px;display:flex;flex-direction:column;gap:1px;min-width:0;word-break:break-word}
.coderef-artifacts__provenance[data-stale="true"]{border-left-color:#d97706;color:#92400e}
.coderef-artifacts__meta{display:flex;flex-wrap:wrap;gap:4px;min-width:0}
.coderef-artifacts__meta-item{font-size:10.5px;line-height:1.5;padding:1px 6px;border-radius:6px;background:var(--cr-soft);border:1px solid var(--cr-line);color:#475569;word-break:break-word;max-width:100%}
.coderef-artifacts__meta-item b{font-weight:600;color:var(--cr-muted);margin-right:4px}
.coderef-artifacts__items{list-style:none;margin:0;padding:6px 8px;display:flex;flex-direction:column;gap:4px;border-left:2px solid var(--cr-line-strong);border-radius:0 8px 8px 0;background:var(--cr-soft);min-width:0}
.coderef-artifacts__item{display:flex;align-items:baseline;gap:4px 6px;flex-wrap:wrap;font-size:11.5px;line-height:1.5;color:var(--cr-text);min-width:0}
.coderef-artifacts__item-text{min-width:0;word-break:break-word}
.coderef-artifacts__item-status{font-size:10px;line-height:1.45;padding:0 6px;border-radius:999px;border:1px solid var(--cr-line-strong);background:var(--cr-surface);color:var(--cr-muted);white-space:nowrap}
.coderef-artifacts__open{flex:none;padding:1px 8px;border-radius:6px;border:1px solid var(--cr-line-strong);background:var(--cr-surface);color:var(--cr-text);font:inherit;font-size:10.5px;font-weight:600;line-height:1.45;cursor:pointer}
.coderef-artifacts__open:hover{border-color:var(--cr-faint);background:var(--cr-soft)}
.coderef-artifacts__actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px;min-width:0}
.coderef-artifacts__action{padding:4px 10px;border-radius:7px;border:1px solid var(--cr-accent-line);background:var(--cr-accent-soft);color:#1d4ed8;font:inherit;font-size:11.5px;font-weight:600;line-height:1.45;cursor:pointer;text-align:left;white-space:normal;word-break:break-word;max-width:100%}
.coderef-artifacts__action:hover:not(:disabled):not(.is-disabled){border-color:var(--cr-accent);background:#dbeafe}
.coderef-artifacts__action.is-disabled{border-style:dashed;border-color:var(--cr-line-strong);background:var(--cr-soft);color:var(--cr-muted);font-weight:500;cursor:default}
.coderef-artifacts__notice{font-size:11px;line-height:1.5;color:var(--cr-danger);border-left:2px solid var(--cr-danger);padding-left:8px;word-break:break-word}
.coderef-artifacts__legend{font-size:10.5px;line-height:1.6;color:var(--cr-faint);word-break:break-word}
.coderef-artifacts__boundary{display:flex;flex-direction:column;gap:5px;padding:9px 10px;border:1px solid var(--cr-line);border-radius:10px;background:var(--cr-soft);min-width:0}
.coderef-artifacts__boundary-title{font-size:11.5px;font-weight:700;color:var(--cr-ink);letter-spacing:.02em}
.coderef-artifacts__boundary-row{display:flex;align-items:baseline;gap:6px;font-size:11px;line-height:1.55;color:var(--cr-text);min-width:0}
.coderef-artifacts__boundary-row b{flex:none;font-weight:600;color:var(--cr-muted);white-space:nowrap}
.coderef-artifacts__boundary-row span{flex:1 1 auto;min-width:0;word-break:break-word}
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
    const normalized = normalizeFileAddressPath(path)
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
    title: () => '项目审计官',
    guide: [{
      id: 'open-assistant',
      order: 30,
      title: () => '项目审计官',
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
        // （右侧栏 iframe），侧栏「项目审计官 → 画布」列表保留为第二入口。
        inject: (sessionId) => (wireName === 'coderef_canvas_board'
          ? { sessionId, openFile: openFileFor(sessionId) }
          : { sessionId }),
      }, Card),
      effectKey,
    )
  }

  // 左侧主导航「CodeRef 配置」页：四态显示开关与两个策略开关统一管理。
  registerConfigPage(ctx)
  // 底部状态栏快捷入口：一键打开/收起右侧「项目审计官」面板。
  registerBottomEntry(ctx)
}

/**
 * 归一化交给 sidebarRight.openResource 的文件路径。
 * 模型常按 Markdown 绝对路径习惯写出 `/D:/...`，桌面版只认 `D:/...` 盘符开头；
 * 多了前导斜杠会拼出 `dsh-resource://file/session/<id>/D:/...`，预览报「文件不存在」。
 */
export function normalizeFileAddressPath(path) {
  return String(path ?? '').trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/(?=[A-Za-z]:\/)/, '')
}
