/**
 * R5：自包含单文件 HTML 渲染（多画板并排 / 单板聚焦 / 板间箭头 / 路径回放 / 分支流）。
 *
 * 验收基准是原型四张截图（research/prototype/shots/*.png），不是"能打开就行"：
 *   - 一张大画布上并排 ≥3 块板，板有彩色标题条 + 2px 深色描边；
 *   - 板内是卡片（业务动作名 + 一句话），不是表格；
 *   - 板间箭头带业务文字（交证据 / 交结论 / 请拍板 / 确认后继续 …）；
 *   - 左栏是画板目录，点一下单板放大、其余淡出；
 *   - 底部一条操作条：走一遍 / 停 / 看分支流 / 导出布局 / 导入布局 + 指纹；
 *   - 分支流是 `<pre>` 纯文本，不是图元拼出来的。
 *
 * 诚实性：
 *   - 没有布局/没有回放/没有标注都在页面上写明，不写成"正常"；
 *   - 板若来自启发式，首屏一条横幅明写「不是业务方确认」；
 *   - 冲突（人说要交接但代码里没有）并列展示，不自动消解。
 *
 * 无外链、无 CDN、无墙钟字段：同一份模型 → 同一份字节。
 */

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/** 把 JSON 嵌进 `<script>`：`<`/`>`/`&` 一律转义，避免提前闭合标签。 */
function embedJson(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
}

/**
 * 数据 → 页面。
 * @param {any} model 画布模型（已排布、已应用布局）
 * @param {string} fingerprint 内容指纹
 * @param {{ flowText?: string|null, layoutApplied?: {applied:number,skipped:number,skippedIds:string[]}, title?: string }} [extra]
 * @returns {string} HTML 全文
 */
export function renderBoardPage(model, fingerprint, extra = {}) {
  const extraData = isObject(extra) ? extra : {}
  const boards = Array.isArray(model?.boards) ? model.boards : []
  const cards = Array.isArray(model?.cards) ? model.cards : []
  const payload = {
    version: model?.version ?? 1,
    mode: model?.mode ?? 'heuristic',
    title: nonEmpty(model?.title) ? model.title : 'CodeRef · 业务画布',
    source: isObject(model?.source) ? model.source : {},
    boards,
    cards,
    arrows: Array.isArray(model?.arrows) ? model.arrows : [],
    conflicts: Array.isArray(model?.conflicts) ? model.conflicts : [],
    intraBoardEdges: model?.intraBoardEdges ?? 0,
    unannotated: isObject(model?.unannotated) ? model.unannotated : { count: 0, byActor: {}, total: 0 },
    notes: Array.isArray(model?.notes) ? model.notes : [],
    flow: model?.flow ?? null,
    replay: model?.replay ?? null,
    stageNames: isObject(model?.stageNames) ? model.stageNames : {},
    layout: model?.layout ?? null,
    layoutApplied: isObject(extraData.layoutApplied) ? extraData.layoutApplied : null,
    flowText: typeof extraData.flowText === 'string' ? extraData.flowText : '',
    draft: model?.draft === true,
    usable: model?.usable !== false,
    draftReason: nonEmpty(model?.draftReason) ? model.draftReason : '',
  }
  const title = nonEmpty(extraData.title) ? extraData.title : payload.title

  return HTML_TEMPLATE
    .replace('__TITLE__', escapeHtml(title))
    .replace('__DATA__', embedJson(payload))
    .replaceAll('__FINGERPRINT__', fingerprint)
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ))
}

const HTML_TEMPLATE = String.raw`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>__TITLE__</title>
<!-- coderef-canvas:__FINGERPRINT__ -->
<style>
*{box-sizing:border-box;margin:0;padding:0}
:root{
  --ink:#111827; --line:#111827; --muted:#6B7280; --bg:#EEF1F6; --paper:#FFFFFF;
  --blue:#BFDBFE; --yellow:#FDE68A; --green:#BBF7D0; --purple:#DDD6FE; --gray:#E5E7EB;
  --orange:#F59E0B; --amber-ink:#B45309;
}
html,body{height:100%}
body{background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,"Segoe UI","PingFang SC","Noto Sans CJK SC","Microsoft YaHei",sans-serif;overflow:hidden}
.app{display:flex;flex-direction:column;height:100vh}
.titlebar{display:flex;align-items:center;gap:12px;padding:10px 16px;background:#F8FAFC;border-bottom:1px solid #DDE3EC;flex:none}
.dots{display:flex;gap:6px}
.dot{width:11px;height:11px;border-radius:50%;border:1px solid rgba(0,0,0,.25)}
.dot.r{background:#EF4444}.dot.y{background:#F59E0B}.dot.g{background:#22C55E}
.titlebar h1{font-size:15px;font-weight:600;letter-spacing:.01em;white-space:nowrap}
.mode{font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid currentColor;color:#4C1D95;opacity:.85;white-space:nowrap}
.mode[data-mode="heuristic"]{color:#B45309}
.titlebar .file{flex:1;text-align:center;font-size:12px;color:var(--muted);font-family:ui-monospace,Menlo,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.titlebar .stamp{font-size:11px;color:var(--muted);font-family:ui-monospace,Menlo,Consolas,monospace;white-space:nowrap}
.banner{flex:none;padding:6px 16px;background:#FEF3C7;border-bottom:1px solid #FCD34D;font-size:12px;color:#78350F}
.banner[hidden]{display:none}
.workspace{display:flex;flex:1;min-height:0}
.rail{width:88px;flex:none;background:#F1F3F8;border-right:1px solid #DDE3EC;padding:10px 8px;display:flex;flex-direction:column;gap:8px;overflow-y:auto}
.rail button{border:1.5px solid #9CA3AF;background:#fff;border-radius:10px;padding:7px 4px;font:inherit;font-size:11.5px;line-height:1.25;cursor:pointer;color:#374151}
.rail button[aria-pressed="true"]{border-color:var(--ink);background:#E0E7FF;font-weight:600}
.rail .rail-title{font-size:10px;color:var(--muted);text-align:center;letter-spacing:.08em;margin:2px 0 4px}
.stage{position:relative;flex:1;min-width:0;overflow:hidden;background:
  radial-gradient(circle at 1px 1px, #DCE3EE 1px, transparent 0) 0 0/22px 22px, #F7F8FB}
#world{position:absolute;left:0;top:0;width:1720px;height:860px;transform-origin:0 0}
#edges{position:absolute;left:0;top:0;width:1720px;height:860px;overflow:visible;pointer-events:none}
#edges path{fill:none;stroke:var(--orange);stroke-width:2.2}
#edges path.dashed{stroke-dasharray:7 6;stroke:#9CA3AF}
#edges .arrow-label{font-size:12px;fill:var(--amber-ink);font-weight:600;paint-order:stroke;stroke:#F7F8FB;stroke-width:4px;stroke-linejoin:round}
#edges .arrow-count{font-size:10.5px;fill:#9CA3AF;paint-order:stroke;stroke:#F7F8FB;stroke-width:4px}
.board{position:absolute;background:var(--paper);border:2px solid var(--line);border-radius:14px;box-shadow:0 12px 28px rgba(15,23,42,.08);display:flex;flex-direction:column;overflow:hidden}
.board.is-dragging{box-shadow:0 18px 40px rgba(15,23,42,.22)}
.board__title{height:34px;flex:none;border-bottom:2px solid var(--line);display:flex;align-items:center;justify-content:center;font-weight:600;font-size:13.5px;cursor:grab;user-select:none}
.board[data-color="blue"] .board__title{background:var(--blue)}
.board[data-color="yellow"] .board__title{background:var(--yellow)}
.board[data-color="green"] .board__title{background:var(--green)}
.board[data-color="purple"] .board__title{background:var(--purple)}
.board[data-color="gray"] .board__title{background:var(--gray)}
.board[data-color="gray"]{border-style:dashed}
.board__body{position:relative;padding:9px 11px 11px;display:flex;flex-direction:column;gap:6px;flex:1}
.board__note{font-size:10.5px;color:var(--muted);padding:0 0 2px}
.card{position:relative;background:#F3F4F6;border:1.5px solid var(--line);border-radius:8px;padding:5px 8px 6px;cursor:grab;user-select:none}
.card:hover{background:#EDEFF3}
.card.is-active{outline:3px solid var(--orange);outline-offset:1px;background:#FFF7ED}
.card.is-dragging{position:absolute;z-index:5;box-shadow:0 8px 18px rgba(15,23,42,.18);cursor:grabbing}
.card__action{font-size:12.5px;font-weight:600;line-height:1.35;display:flex;align-items:center;gap:6px}
.card__sub{font-size:10.5px;color:var(--muted);line-height:1.35;margin-top:1px}
.card__badge{flex:none;font-size:9.5px;padding:0 5px;border-radius:999px;border:1px solid currentColor;opacity:.85;white-space:nowrap}
.card__badge[data-tone="ordered"]{color:#15803D}
.card__badge[data-tone="in_pipeline"]{color:#B45309}
.card__badge[data-tone="outside"]{color:#B91C1C}
.card__badge[data-tone="missing"]{color:#B91C1C}
.card__badge[data-tone="anchorless"]{color:#6B7280;border-style:dashed}
.card__badge[data-tone="none"]{color:#9CA3AF;border-color:#D1D5DB;opacity:.7}
.card__badge[data-tone="conclusion"]{color:#4C1D95}
.card__badge[data-tone="judgment"]{color:#7C2D12}
.card__badge[data-tone="candidate"]{color:#7C3AED;border-style:dashed}
.card[data-kind="judgment"]{background:#FFF7ED;border-style:dashed}
.card[data-kind="conclusion"]{background:#F5F3FF;border-style:dashed}
.card[data-kind="summary"]{background:#F9FAFB;border-style:dashed}
.card[data-kind="module"]{background:#F9FAFB}
.card[data-kind="candidate"]{background:#FAF5FF;border-style:dashed}
#candBanner{background:#EDE9FE;border-bottom-color:#C4B5FD;color:#4C1D95}
.focusing .board{opacity:.16;filter:saturate(.35)}
.focusing .board.is-focus{opacity:1;filter:none}
.focusing #edges{opacity:0}
.hud{position:absolute;right:14px;bottom:14px;display:flex;gap:8px;z-index:6}
.hud button{border:1.5px solid #9CA3AF;background:#fff;border-radius:8px;padding:5px 10px;font:inherit;font-size:12px;cursor:pointer}
.detail{position:absolute;left:94px;bottom:14px;max-width:56%;background:rgba(255,255,255,.95);border:1.5px solid var(--line);border-radius:10px;padding:8px 12px;font-size:12px;line-height:1.5;z-index:6;box-shadow:0 8px 20px rgba(15,23,42,.08)}
.detail b{font-weight:600}
.detail .mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;color:#374151}
.bottom{flex:none;border-top:1px solid #C7C3E8;background:#EDE9FE;padding:9px 14px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.bottom .lead{font-weight:600;font-size:13px;display:flex;align-items:center;gap:8px}
.bottom .topic{font-size:12px;color:#4C1D95}
.bottom button{border:1.5px solid #7C6BC7;background:#fff;border-radius:8px;padding:5px 12px;font:inherit;font-size:12px;cursor:pointer;color:#312E81}
.bottom button.primary{background:#7C3AED;color:#fff;border-color:#7C3AED}
.bottom button:disabled{opacity:.45;cursor:default}
.bottom .step{font-size:12px;color:#4C1D95;font-family:ui-monospace,Menlo,Consolas,monospace}
.flowpanel{flex:none;max-height:0;overflow:hidden;background:#fff;border-top:1px solid #DDE3EC;transition:max-height .18s}
.flowpanel.open{max-height:46vh;overflow:auto}
.flowpanel pre{margin:0;padding:14px 18px;font:12.5px/1.65 ui-monospace,Menlo,Consolas,"Noto Sans CJK SC",monospace;color:#1F2937;white-space:pre;overflow-x:auto}
.flowpanel .head{display:flex;gap:10px;align-items:center;padding:8px 14px;border-bottom:1px solid #EEF1F6;font-size:12px;color:#4B5563}
.flowpanel .head b{color:#111827}
.foot{flex:none;background:#F8FAFC;border-top:1px solid #DDE3EC;padding:8px 14px;font-size:11.5px;color:#4B5563;display:flex;gap:16px;flex-wrap:wrap;align-items:baseline}
.foot .k{font-weight:600;color:#111827}
.foot .mono{font-family:ui-monospace,Menlo,Consolas,monospace}
.foot .warn{color:#B45309}
</style>
</head>
<body>
<div class="app">
  <div class="titlebar">
    <div class="dots"><i class="dot r"></i><i class="dot y"></i><i class="dot g"></i></div>
    <h1 id="pageTitle">业务画布 · 一张大画布，并排看几块画板</h1>
    <span class="mode" id="modeChip"></span>
    <div class="file">boards.json · 画布数据</div>
    <div class="stamp">指纹 __FINGERPRINT__</div>
  </div>
  <div class="banner" id="banner" hidden></div>
  <div class="banner" id="candBanner" hidden></div>
  <div class="workspace">
    <div class="rail" id="rail"><div class="rail-title">画板</div></div>
    <div class="stage" id="stage">
      <div id="world">
        <svg id="edges"></svg>
      </div>
      <div class="detail" id="detail">点一张卡看它的真实出处；空白处拖动可平移，滚轮缩放。</div>
      <div class="hud">
        <button id="zoomOut" title="缩小">−</button>
        <button id="zoomIn" title="放大">＋</button>
        <button id="fit" title="适应窗口">适应</button>
      </div>
    </div>
  </div>
  <div class="bottom">
    <div class="lead"><span id="pathLead">沿一条路径走一遍</span>
      <span class="topic" id="pathTopic"></span>
    </div>
    <button class="primary" id="play" disabled>走一遍</button>
    <button id="stop" disabled>停</button>
    <span class="step" id="stepInfo"></span>
    <span style="flex:1"></span>
    <button id="toggleFlow" disabled>看分支流</button>
    <button id="exportLayout">导出布局 JSON</button>
    <button id="importLayout">导入布局</button>
    <input id="layoutFile" type="file" accept="application/json" hidden>
  </div>
  <div class="flowpanel" id="flowpanel">
    <div class="head"><b id="flowTitle"></b><span id="flowCounts"></span></div>
    <pre id="flowText"></pre>
  </div>
  <div class="foot" id="foot"></div>
</div>
<script>
const DATA = __DATA__;
const boardById = new Map(DATA.boards.map(b => [b.id, b]));
const cardById = new Map(DATA.cards.map(c => [c.id, c]));
const boardEl = new Map();
let scale = 1, tx = 0, ty = 0, focus = null, playing = null, stepIndex = -1;

const world = document.getElementById('world');
const stage = document.getElementById('stage');
const svg = document.getElementById('edges');
const detail = document.getElementById('detail');
const stepInfo = document.getElementById('stepInfo');

/* ── 画板 ─────────────────────────────────────────────── */
function buildBoards() {
  for (const board of DATA.boards) {
    const el = document.createElement('div');
    el.className = 'board';
    el.dataset.color = board.color;
    el.dataset.board = board.id;
    el.style.left = board.x + 'px';
    el.style.top = board.y + 'px';
    el.style.width = board.w + 'px';
    const title = document.createElement('div');
    title.className = 'board__title';
    title.textContent = board.title;
    title.title = board.note;
    el.appendChild(title);
    const body = document.createElement('div');
    body.className = 'board__body';
    const note = document.createElement('div');
    note.className = 'board__note';
    note.textContent = '卡片 ' + board.cards + ' · ' + board.note;
    body.appendChild(note);
    for (const id of board.cardIds) body.appendChild(cardEl(cardById.get(id)));
    el.appendChild(body);
    world.appendChild(el);
    boardEl.set(board.id, el);
    makeBoardDraggable(el, board);
  }
}

function cardEl(card) {
  const el = document.createElement('div');
  el.className = 'card';
  el.dataset.card = card.id;
  el.dataset.kind = card.kind || 'action';
  const head = document.createElement('div');
  head.className = 'card__action';
  const text = document.createElement('span');
  text.textContent = card.action;
  head.appendChild(text);
  if (card.badge) {
    const badge = document.createElement('span');
    badge.className = 'card__badge';
    badge.dataset.tone = card.badge.tone;
    badge.textContent = card.badge.text;
    head.appendChild(badge);
  }
  el.appendChild(head);
  const sub = document.createElement('div');
  sub.className = 'card__sub';
  sub.textContent = card.sub || '';
  el.appendChild(sub);
  // 布局导入过的卡：按人给的位置绝对定位。
  if (typeof card.x === 'number' && typeof card.y === 'number') {
    el.classList.add('is-dragging');
    el.style.left = card.x + 'px';
    el.style.top = card.y + 'px';
    el.classList.remove('is-dragging');
  }
  el.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.stopPropagation();
    makeCardDraggable(el, card, event);
  });
  el.addEventListener('click', event => { event.stopPropagation(); showCard(card); });
  return el;
}

function showCard(card) {
  for (const node of document.querySelectorAll('.card.is-active')) node.classList.remove('is-active');
  const target = document.querySelector('[data-card="' + CSS.escape(card.id) + '"]');
  if (target) target.classList.add('is-active');
  const rows = [];
  rows.push('<b>' + esc(card.action) + '</b>');
  if (card.kind === 'judgment') {
    rows.push('条件（来自 ' + esc(card.conditionSource === 'target_arch' ? '目标架构（人写）' : '内核事实') + '）：<span class="mono">' + esc(card.condition) + '</span>');
    rows.push('出口：' + esc((card.outs || []).map(o => o.conclusion + ' · ' + o.grade).join('；')));
    rows.push('依据：<span class="mono">' + esc(card.evidence || '（未给依据）') + '</span>');
  } else if (card.kind === 'conclusion') {
    rows.push('分级：<b>' + esc(card.grade) + '</b>');
    rows.push('依据：<span class="mono">' + esc(card.evidence) + '</span>');
    if (card.coveredSteps !== undefined) rows.push('覆盖步骤：' + esc(String(card.coveredSteps)));
  } else if (card.kind === 'summary') {
    rows.push(esc(card.detail || card.sub || ''));
  } else if (card.kind === 'candidate') {
    rows.push('候选（待确认）：来自知识图谱调用链，不是业务方写的业务动作，也没有写入 target_arch。');
    rows.push('符号：<span class="mono">' + esc(card.symbol || card.action) + '</span>');
    rows.push('真实出处：<span class="mono">' + esc(card.anchor) + '</span>');
    if (card.doc) rows.push('docstring：' + esc(card.doc));
    if (card.entry) rows.push('来自入口：<span class="mono">' + esc(card.entry) + '</span> · 第 ' + esc(String(card.order || 0)) + ' 跳');
  } else if (card.module) {
    rows.push('<span class="mono">' + esc(card.module) + '</span>');
    rows.push('真实出处：<span class="mono">' + esc(card.anchor || '（无 anchor：只能当无代码落点）') + '</span>');
    rows.push('业务阶段：' + esc(stageName(card.stage)) + ' · 状态：' + esc(statusText(card.status)));
    const hit = DATA.replay ? DATA.replay.steps.find(s => s.module === card.module) : null;
    if (hit) rows.push('在真实路径上出现过：第 ' + hit.index + ' 步 · ' + esc(statusText(hit.status)));
    else rows.push('这条路径上没有它：未跑路径，不是"正常"。');
  } else {
    rows.push(esc(card.sub || ''));
  }
  detail.innerHTML = rows.join('<br>');
}

function stageName(id) {
  const stage = (DATA.stageNames || {})[id];
  return stage || id || '未判定';
}
function statusText(status) {
  return ({ ordered: '确证', in_pipeline: '在链上但顺序未确证', outside: '管线外需复核', missing: '缺失' })[status] || '未跑路径';
}
function esc(text) {
  return String(text == null ? '' : text).replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}

/* ── 拖动：板与卡 ───────────────────────────────────────── */
function makeBoardDraggable(el, board) {
  const title = el.querySelector('.board__title');
  title.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    const start = { x: event.clientX, y: event.clientY, left: el.offsetLeft, top: el.offsetTop };
    el.classList.add('is-dragging');
    const move = e => {
      board.x = start.left + (e.clientX - start.x) / scale;
      board.y = start.top + (e.clientY - start.y) / scale;
      el.style.left = board.x + 'px';
      el.style.top = board.y + 'px';
      drawArrows();
    };
    const up = () => {
      el.classList.remove('is-dragging');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}

function makeCardDraggable(el, card, downEvent) {
  const body = el.parentElement;
  const rectBody = body.getBoundingClientRect();
  const start = { x: downEvent.clientX, y: downEvent.clientY };
  const origin = { left: el.offsetLeft, top: el.offsetTop };
  let moved = false;
  el.classList.add('is-dragging');
  el.style.width = el.offsetWidth + 'px';
  el.style.left = (el.offsetLeft - rectBody.paddingLeft) + 'px';
  el.style.top = el.offsetTop + 'px';
  const move = e => {
    if (Math.abs(e.clientX - start.x) > 3 || Math.abs(e.clientY - start.y) > 3) moved = true;
    card.x = (origin.left + (e.clientX - start.x) / scale);
    card.y = (origin.top + (e.clientY - start.y) / scale);
    el.style.left = card.x + 'px';
    el.style.top = card.y + 'px';
  };
  const up = () => {
    el.classList.remove('is-dragging');
    if (!moved) { el.style.position = ''; el.style.left = ''; el.style.top = ''; el.style.width = ''; }
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}

/* ── 板间箭头 ───────────────────────────────────────────── */
function boardRect(id) {
  const board = boardById.get(id);
  const el = boardEl.get(id);
  return { x: board.x, y: board.y, w: board.w, h: el ? el.offsetHeight : 320 };
}
function drawArrows() {
  svg.innerHTML = '';
  const used = new Map();
  let bandTop = 0, bandBottom = 0;
  for (const arrow of DATA.arrows) {
    if (!boardEl.has(arrow.from) || !boardEl.has(arrow.to)) continue;
    const a = boardRect(arrow.from), b = boardRect(arrow.to);
    const key = [arrow.from, arrow.to].sort().join('|');
    const slot = used.get(key) ?? 0;
    used.set(key, slot + 1);
    const forward = b.x > a.x + 20;
    const adjacent = forward && Math.abs(b.x - (a.x + a.w)) < 180;
    let p1, p2, c1, c2, labelDy;
    if (adjacent) {
      const ratio = slot === 0 ? 0.42 : 0.66;
      p1 = { x: a.x + a.w, y: a.y + a.h * ratio };
      p2 = { x: b.x, y: b.y + b.h * ratio };
      const dx = Math.max(38, Math.abs(p2.x - p1.x) * 0.45);
      c1 = { x: p1.x + dx, y: p1.y };
      c2 = { x: p2.x - dx, y: p2.y };
      labelDy = -8;
    } else if (!forward) {
      const lift = 56 + bandTop * 22;
      bandTop += 1;
      p1 = { x: a.x + a.w * (slot === 0 ? 0.34 : 0.58), y: a.y };
      p2 = { x: b.x + b.w * (slot === 0 ? 0.34 : 0.58), y: b.y };
      c1 = { x: p1.x, y: p1.y - lift };
      c2 = { x: p2.x, y: p2.y - lift };
      labelDy = -lift * 0.62;
    } else {
      const drop = 48 + bandBottom * 22;
      bandBottom += 1;
      p1 = { x: a.x + a.w * 0.44, y: a.y + a.h };
      p2 = { x: b.x + b.w * 0.44, y: b.y + b.h };
      c1 = { x: p1.x, y: p1.y + drop };
      c2 = { x: p2.x, y: p2.y + drop };
      labelDy = drop * 0.62;
    }
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M' + p1.x + ',' + p1.y + ' C' + c1.x + ',' + c1.y + ' ' + c2.x + ',' + c2.y + ' ' + p2.x + ',' + p2.y);
    if (arrow.kind === 'call') path.setAttribute('class', 'dashed');
    const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
    title.textContent = boardById.get(arrow.from).title + ' → ' + boardById.get(arrow.to).title
      + '\n' + arrow.count + ' 处真实调用（内核 handoff ' + arrow.kernelHandoff + ' 条）'
      + '\n例：' + (arrow.sample[0] || '');
    path.appendChild(title);
    svg.appendChild(path);
    const mx = (p1.x + p2.x) / 2, my = (p1.y + p2.y) / 2 + labelDy;
    const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    label.setAttribute('class', 'arrow-label');
    label.setAttribute('x', mx);
    label.setAttribute('y', my);
    label.setAttribute('text-anchor', 'middle');
    label.textContent = arrow.label;
    svg.appendChild(label);
    const count = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    count.setAttribute('class', 'arrow-count');
    count.setAttribute('x', mx);
    count.setAttribute('y', my + 13);
    count.setAttribute('text-anchor', 'middle');
    count.textContent = arrow.count + ' 处调用';
    svg.appendChild(count);
  }
}

/* ── 视图缩放/平移 ─────────────────────────────────────── */
function applyTransform() {
  world.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
  drawArrows();
}
function contentBox() {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const board of DATA.boards) {
    const el = boardEl.get(board.id);
    if (!el) continue;
    minX = Math.min(minX, board.x);
    minY = Math.min(minY, board.y);
    maxX = Math.max(maxX, board.x + board.w);
    maxY = Math.max(maxY, board.y + el.offsetHeight);
  }
  return { minX, minY, maxX, maxY };
}
function fitView() {
  const box = contentBox();
  const pad = 26;
  const w = Math.max(1, box.maxX - box.minX + pad * 2);
  const h = Math.max(1, box.maxY - box.minY + pad * 2);
  scale = Math.min(1.2, Math.min(stage.clientWidth / w, stage.clientHeight / h) * 0.98);
  tx = (stage.clientWidth - w * scale) / 2 - (box.minX - pad) * scale;
  ty = (stage.clientHeight - h * scale) / 2 - (box.minY - pad) * scale;
  applyTransform();
}
function focusBoard(id) {
  focus = id;
  document.body.classList.toggle('focusing', id !== null);
  for (const [bid, el] of boardEl) el.classList.toggle('is-focus', bid === id);
  for (const button of document.querySelectorAll('.rail button')) {
    button.setAttribute('aria-pressed', String(button.dataset.board === (id === null ? 'all' : id)));
  }
  if (id === null) { fitView(); return; }
  const board = boardById.get(id);
  const el = boardEl.get(id);
  scale = 1;
  tx = stage.clientWidth / 2 - (board.x + board.w / 2) * scale;
  ty = stage.clientHeight / 2 - (board.y + (el ? el.offsetHeight : 300) / 2) * scale;
  applyTransform();
}
stage.addEventListener('pointerdown', event => {
  if (event.target !== stage && event.target !== world) return;
  const start = { x: event.clientX, y: event.clientY, tx, ty };
  const move = e => { tx = start.tx + (e.clientX - start.x); ty = start.ty + (e.clientY - start.y); applyTransform(); };
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
});
stage.addEventListener('wheel', event => {
  event.preventDefault();
  const next = Math.min(1.6, Math.max(0.35, scale * (event.deltaY < 0 ? 1.08 : 0.93)));
  tx = event.clientX - (event.clientX - tx) * (next / scale);
  ty = event.clientY - (event.clientY - ty) * (next / scale);
  scale = next; applyTransform();
}, { passive: false });

/* ── 回放 ───────────────────────────────────────────────── */
const hasReplay = DATA.replay !== null && Array.isArray(DATA.replay.steps) && DATA.replay.steps.length > 0;
function clearActive() {
  for (const node of document.querySelectorAll('.card.is-active')) node.classList.remove('is-active');
}
function play() {
  stop();
  if (!hasReplay) { stepInfo.textContent = '这次没有跑路径：回放不可用'; return; }
  const steps = DATA.replay.steps;
  stepIndex = -1;
  playing = setInterval(() => {
    stepIndex += 1;
    if (stepIndex >= steps.length) { stop(); stepInfo.textContent = '走完 ' + steps.length + ' 步'; return; }
    const step = steps[stepIndex];
    clearActive();
    const card = step.card ? document.querySelector('[data-card="' + CSS.escape(step.card) + '"]') : null;
    if (card) {
      card.classList.add('is-active');
      const board = cardById.get(step.card).board;
      if (focus !== board) focusBoard(board);
      card.scrollIntoView({ block: 'nearest' });
    } else if (focus !== null) {
      focusBoard(null);
    }
    stepInfo.textContent = '第 ' + step.index + '/' + steps.length + ' 步 · ' + step.keyword
      + ' · ' + statusText(step.status) + (step.card ? '' : ' · 未落点（本模块没标注）');
  }, 850);
}
function playOnce(step) {
  clearActive();
  const card = step.card ? document.querySelector('[data-card="' + CSS.escape(step.card) + '"]') : null;
  if (card) {
    card.classList.add('is-active');
    focusBoard(cardById.get(step.card).board);
  }
  stepInfo.textContent = '第 ' + step.index + '/' + DATA.replay.steps.length + ' 步 · ' + step.keyword
    + ' · ' + statusText(step.status) + (step.card ? '' : ' · 未落点（本模块没标注）');
}
function stop() {
  if (playing !== null) { clearInterval(playing); playing = null; }
}

/* ── 布局导入导出 ───────────────────────────────────────── */
function exportLayout() {
  const boards = {};
  for (const board of DATA.boards) {
    boards[board.id] = { x: Math.round(board.x), y: Math.round(board.y) };
    if (typeof board.w === 'number') boards[board.id].w = Math.round(board.w);
  }
  const cards = {};
  for (const card of DATA.cards) {
    if (typeof card.x === 'number' && typeof card.y === 'number') {
      cards[card.id] = { x: Math.round(card.x), y: Math.round(card.y) };
    }
  }
  const payload = { version: 1, savedBy: 'human', boards, cards };
  const blob = new Blob([JSON.stringify(payload, null, 1) + '\n'], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'layout.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  detail.textContent = '已导出布局：只含位置，savedBy=human。放回 .coderef/canvas/layout.json 即可还原。';
}
function applyLayout(layout) {
  if (!layout || layout.savedBy !== 'human') {
    detail.textContent = '布局文件不是人给的（savedBy != human）：拒绝应用——布局只是视图，改了它也不改结论。';
    return;
  }
  let applied = 0, skipped = 0;
  for (const [id, pos] of Object.entries(layout.boards || {})) {
    const board = boardById.get(id), el = boardEl.get(id);
    if (!board || !el) { skipped += 1; continue; }
    board.x = pos.x; board.y = pos.y;
    el.style.left = pos.x + 'px'; el.style.top = pos.y + 'px';
    if (typeof pos.w === 'number') { board.w = pos.w; el.style.width = pos.w + 'px'; }
    applied += 1;
  }
  for (const [id, pos] of Object.entries(layout.cards || {})) {
    const card = cardById.get(id), el = document.querySelector('[data-card="' + CSS.escape(id) + '"]');
    if (!card || !el) { skipped += 1; continue; }
    card.x = pos.x; card.y = pos.y;
    el.classList.add('is-dragging');
    el.style.position = 'absolute'; el.style.left = pos.x + 'px'; el.style.top = pos.y + 'px';
    el.classList.remove('is-dragging');
    applied += 1;
  }
  drawArrows();
  detail.textContent = '布局已应用 ' + applied + ' 项' + (skipped > 0 ? '，忽略 ' + skipped + ' 项（数据里已不存在）' : '') + '。布局只改位置，不改结论。';
}

/* ── 装配 ───────────────────────────────────────────────── */
function buildRail() {
  const rail = document.getElementById('rail');
  const all = document.createElement('button');
  all.textContent = '总览'; all.dataset.board = 'all'; all.setAttribute('aria-pressed', 'true');
  all.addEventListener('click', () => focusBoard(null));
  rail.appendChild(all);
  for (const board of DATA.boards) {
    const button = document.createElement('button');
    button.textContent = board.short || board.title;
    button.dataset.board = board.id;
    button.title = board.note + '（' + board.cards + ' 张卡）';
    button.addEventListener('click', () => focusBoard(board.id));
    rail.appendChild(button);
  }
}

function buildBanner() {
  if (DATA.mode === 'declared') return;
  const banner = document.getElementById('banner');
  banner.hidden = false;
  banner.textContent = '【草稿 · 不可用】本页只是启发式诊断草稿，不是正式业务画布。这个项目还没有业务定义（.coderef/target_arch.json）：板与卡片来自启发式（business_semantics 的 actor / 模块名），不是业务方确认；业务动作名、判断与结论需要人写。';
}

function buildCandidateBanner() {
  const cand = DATA.source && DATA.source.candidates ? DATA.source.candidates : null;
  if (!cand) return;
  const banner = document.getElementById('candBanner');
  banner.hidden = false;
  if (cand.cards > 0) {
    banner.textContent = '业务动作候选：' + cand.cards + ' 条来自知识图谱调用链（' + cand.entries
      + ' 个入口），全部标「待确认」——不是业务方确认的动作名，也没有写入 target_arch。';
  } else {
    banner.textContent = '业务动作候选：本次为空（' + (cand.reason || '知识图谱里没有可用的调用链候选')
      + '）。空的地方就是没证据，不是「没有业务动作」的结论。';
  }
}

function buildFoot() {
  const src = DATA.source || {};
  const sem = src.semantics || {};
  const kg = src.kg;
  const ta = src.targetArch || {};
  const conflicts = DATA.conflicts || [];
  const parts = [];
  parts.push('<span class="k">被分析对象</span> ' + esc(src.project || '（项目根未回显）'));
  parts.push('<span class="k">业务口径</span> ' + (DATA.mode === 'declared'
    ? '人写的 target_arch（' + (ta.roles || 0) + ' 角色 / ' + (ta.flows || 0) + ' 条业务流）'
    : '<span class="warn">启发式（没有 target_arch，不是业务方确认）</span>'));
  parts.push('<span class="k">图谱</span> ' + (kg ? (kg.nodes + ' 节点 / ' + kg.calls + ' 条 CALLS 边') : '这次没跑 flow_verify，图谱规模未知'));
  parts.push('<span class="k">语义</span> ' + (sem.modules || 0) + ' 模块（已判角色 ' + (sem.actorLabeled || 0) + '，来源 ' + esc(sem.source === 'file' ? '内核落盘文件' : '内核实时') + '）');
  parts.push('<span class="k">标注</span> ' + (src.annotation && src.annotation.by === 'human'
    ? '人写 ' + src.annotation.cards + ' 条' : '没有人工标注') + '（未标注 ' + DATA.unannotated.count + ' 个模块，见灰板）');
  if (src.candidates) {
    const cand = src.candidates;
    const extra = (cand.skipped > 0 ? '；跳过 ' + cand.skipped + ' 个无行号节点' : '')
      + (cand.truncated ? '；已按上限截断' : '');
    parts.push('<span class="k">动作候选</span> ' + (cand.cards > 0
      ? cand.cards + ' 条（调用链 · 待确认；锚点 ' + cand.anchors + '/' + cand.cards + extra + '）'
      : '<span class="warn">0 条（' + esc(cand.reason || '图谱里没有可用调用链') + '）</span>'));
  }
  parts.push('<span class="k">流程</span> ' + (DATA.replay
    ? esc(DATA.replay?.entry?.node || DATA.replay?.entry?.spec || '（回放未注明入口）')
    : '本次未跑路径'));
  if (conflicts.length > 0) {
    parts.push('<span class="k warn">冲突</span> ' + conflicts.length + ' 条（并列展示，未自动消解）：'
      + esc(conflicts.map(item => item.detail).join('；')));
  }
  parts.push('<span class="k">没有假数据</span> 空的地方就是没证据');
  document.getElementById('foot').innerHTML = parts.join('<span class="mono"> · </span>');
}

function boot() {
  document.getElementById('modeChip').dataset.mode = DATA.mode;
  document.getElementById('modeChip').textContent = DATA.mode === 'declared' ? '业务口径：人写' : '业务口径：启发式';
  buildBanner();
  buildCandidateBanner();
  buildBoards();
  buildRail();
  buildFoot();
  document.getElementById('pathTopic').textContent = hasReplay
    ? ((DATA.replay?.entry?.node || DATA.replay?.entry?.spec || '（回放未注明入口）') + ' · ' + DATA.replay.steps.length + ' 步')
    : '（这次没有跑路径）';
  document.getElementById('flowTitle').textContent = DATA.flow && DATA.flow.name
    ? '业务流：' + DATA.flow.name : '分支流';
  document.getElementById('flowCounts').textContent = hasReplay
    ? Object.entries(DATA.replay.counts || {}).map(([k, v]) => statusText(k) + ' ' + v + ' 步').join(' / ')
    : '这次没有跑路径，没有可展开的分支流';
  document.getElementById('flowText').textContent = DATA.flowText || '这次没有跑路径：分支流要看一次真实的 flow_verify 结果。\n没有数据的地方是空白，不是"没问题"。';
  if (DATA.layout) applyLayout(DATA.layout);

  document.getElementById('play').disabled = !hasReplay;
  document.getElementById('play').addEventListener('click', play);
  document.getElementById('stop').disabled = !hasReplay;
  document.getElementById('stop').addEventListener('click', () => { stop(); stepInfo.textContent = '已停在第 ' + (stepIndex + 1) + ' 步'; });
  const toggleFlow = document.getElementById('toggleFlow');
  toggleFlow.disabled = !hasReplay;
  toggleFlow.title = hasReplay ? '' : '这次没有跑路径：分支流不可用';
  if (!hasReplay) document.getElementById('pathLead').textContent = '路径回放（不可用）';
  toggleFlow.addEventListener('click', () => {
    document.getElementById('flowpanel').classList.toggle('open');
    fitView();
  });
  document.getElementById('exportLayout').addEventListener('click', exportLayout);
  document.getElementById('importLayout').addEventListener('click', () => document.getElementById('layoutFile').click());
  document.getElementById('layoutFile').addEventListener('change', event => {
    const file = event.target.files[0];
    if (!file) return;
    file.text().then(text => {
      try { applyLayout(JSON.parse(text)); } catch (error) { detail.textContent = '布局文件读不了：' + error.message; }
    });
  });
  document.getElementById('zoomIn').addEventListener('click', () => { scale = Math.min(1.6, scale * 1.12); applyTransform(); });
  document.getElementById('zoomOut').addEventListener('click', () => { scale = Math.max(0.35, scale / 1.12); applyTransform(); });
  document.getElementById('fit').addEventListener('click', () => { focusBoard(null); });

  fitView();
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get('focus')) focusBoard(hash.get('focus'));
  if (hash.get('flow')) { document.getElementById('flowpanel').classList.add('open'); fitView(); }
  if (hash.get('step') && hasReplay) {
    const step = DATA.replay.steps[Number(hash.get('step')) - 1];
    if (step) playOnce(step);
  }
  window.addEventListener('resize', () => { if (focus === null) fitView(); else focusBoard(focus); });
}
boot();
</script>
</body>
</html>`
