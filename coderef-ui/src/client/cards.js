/**
 * coderef-ui 的三张工具结果卡（M0）。
 *
 * 纪律：
 *  - 不 import 任何上游包；上游 API 只经 ../harness-api.js 收敛（本文件无需再用）。
 *  - 只从 tool.call.toolview 的 owner props 派生：phase / block / content /
 *    isError / error / inspect / t。M0 的 meta 为空，不读 meta、不建新桥。
 *  - 所有可见文案走 t()（注册时的 locale: 'coderefUi'）。dsh 当前只加载已知
 *    namespace，coderefUi 未加载时 t() 会原样返回 key；故本文件内置 FALLBACK
 *    文案表作唯一真源：t() 正常翻译时优先，未翻译时回退这里。locale/*.json 仅作对照。
 *  - M0 拿不到结构化字段；只展示结果原文，并逐字保留原文里的「不可算」等限定。
 */

// React 元素工厂：默认用宿主注入的真 createElement，拿不到时才退回描述符。
//
// 为什么不能只写死描述符：React 19 的 isValidElement 认的是
// Symbol.for('react.transitional.element')，而 18 认的是 react.element。
// 手搓一个 18 形状的对象喂给 19，就是 React #525「Objects are not valid as a
// React child」——真 GUI 上工具卡整块消失，控制台只留一句 slot entry crashed。
//
// 为什么不能直接 import react：node 侧的单元测试直接 import 本文件，而本包
// 不自带 react（它是宿主注入的）。所以由入口在挂载时把 createElement 递进来，
// 测试环境不递，退回描述符即可（测试只断言结构，不渲染）。
const ELEMENT = Symbol.for('react.element')

import { publish } from './store.js'

let createElementImpl = null
let useEffectImpl = null
let useRefImpl = null
let useStateImpl = null

/** 由 client 入口在注册 slot 之前调用；传 null 恢复描述符模式（测试用）。 */
export function setElementFactory(factory) {
  createElementImpl = typeof factory === 'function' ? factory : null
}

/**
 * 由 client 入口注入 React hooks；不注入时卡片只渲染、不写 store（测试用）。
 * 注入的必须是宿主那一版 React 的 hooks：卡片与宿主共用同一棵 React 树，
 * 另起一份 React 会直接违反 hooks 规则。
 */
export function setCardHooks(hooks) {
  useEffectImpl = typeof hooks?.useEffect === 'function' ? hooks.useEffect : null
  useRefImpl = typeof hooks?.useRef === 'function' ? hooks.useRef : null
  useStateImpl = typeof hooks?.useState === 'function' ? hooks.useState : null
}

/** 卡片层的 useEffect：未注入时是空操作（纯渲染测试不需要副作用）。 */
export function useCardEffect(effect, deps) {
  if (useEffectImpl === null) return
  useEffectImpl(effect, deps)
}

/** 卡片层的 useRef：未注入时返回 null（调用方必须容忍拿不到 DOM 节点）。 */
export function useCardRef(initial = null) {
  return useRefImpl === null ? null : useRefImpl(initial)
}

/** 卡片层的 useState：未注入时退化为一次性初始值 + 空 setter（只读渲染）。 */
export function useCardState(initial) {
  if (useStateImpl !== null) return useStateImpl(initial)
  const value = typeof initial === 'function' ? initial() : initial
  return [value, () => {}]
}

export function h(type, props, ...children) {
  if (createElementImpl !== null) {
    // 真 createElement 自己处理 key/ref/children，不用我们猜 React 版本的形状。
    return children.length === 0
      ? createElementImpl(type, props ?? null)
      : createElementImpl(type, props ?? null, ...children)
  }
  const { key = null, ref = null, ...rest } = props || {}
  const merged = children.length === 0
    ? rest
    : { ...rest, children: children.length === 1 ? children[0] : children }
  return { $$typeof: ELEMENT, type, key, ref, props: merged, _owner: null, _store: {} }
}

/**
 * 内置文案表（唯一真源，与 locale/zh.json 的 coderefUi 段逐条一致）。
 * dsh 的 i18n 只加载 conversation 等已知 namespace；我们注册的 coderefUi 未被加载时
 * t(key) 会原样返回 key。此时用这里的人话回退，绝不把 key 原文显示给用户。
 * locale/*.json 保留作对照；将来 dsh 支持 namespace 后 t() 正常翻译仍优先。
 */
const FALLBACK = {
  'card.expand': '点开看原文',
  'card.inspect': '看依据',
  'card.technical': '这是技术细节，不用看也能理解上面的话：',
  'card.noText': '这次没有拿到能展示的结果文本，先不下结论。',

  'metrics.title': '这次的度量结果',
  'metrics.ok': '这次度量拿到了结果，点开看每一项的口径。',
  'metrics.uncomputable': '这次这些数还算不出来——分母是 0 我不能写成 0%，也没有健康结论。',
  'metrics.failed': '这次度量没能跑完，先不下结论。',
  'metrics.pending': '这次的度量还在算，结果出来再说。',

  'gov.title': '这次的项目体检结果',
  'gov.ok': '这次的项目体检结果出来了，文件已经生成；数字点开看。',
  'gov.unreadable': '这次的载荷读不回来，本次不可评——别把原始文件当结论。',
  'gov.notFiled': '这个项目还没建过档，这次没有能给的体检结果——不是『这一期没做完』。',
  'gov.failed': '这次的项目体检没能出结果，先不下结论。',
  'gov.pending': '这次的体检还在做，结果出来再说。',

  'mem.title': '把这个项目之前记下的东西取回来看看',
  'mem.ok': '我去把这个项目以前记下的东西取回来看看——找到了 {count} 项确实的事，点开看。',
  'mem.okNoCount': '我去把这个项目以前记下的东西取回来看看——点开看结果。',
  'mem.failed': '这次没能把项目记录取回来，所以我先不下结论。我只能说『这次没查到』，不能说『没有坑』或『没有约定』。',
  'mem.pending': '正在把这个项目之前记下的东西取回来，结果出来再说。',
  'mem.env': '确实的事（项目里扫到的工具）',
  'mem.factTag': '确实的事',
  'dream.title': '梦攒下的观察',
  'dream.ok': '梦整理出了一段观察，点开看它注意到了什么。',
  'dream.failed': '这次梦没能整理完，先不下结论。',
  'dream.pending': '梦还在整理，出来再说。',
  'mem.observeTag': '助理观察 · 待核实',
  'mem.decisions': '这个项目定过的做法',
  'mem.conventions': '大家约好的规矩',
  'mem.pitfalls': '踩过的坑',
  'mem.notes': '我记下的观察',

  // 签字入口：只在 review/strict 且明细真给了条目 id 时出现。措辞是陈述句，
  // 不写「等你拍板」——那类措辞曾让 auto 模式下也去问人（见 dsh/test/confirm-wording.mjs）。
  'states.confirmItem': '确认这一条：{title}',
  'states.confirmNoId': '这一行只有计数，没有具体条目；这里不画签字入口，免得点了也签不到哪一条。',
  'states.confirmNoTool': '当前会话没有签字通路，这里不画签字入口。',
  'assistant.confirmPrompt': '先把「{title}」的原文给我看。我看过后再告诉你我的称呼，你把确认人写成我本人，不要替我写。',
  'assistant.retrofitConfirm': '确认这一步：{title}',
  'assistant.retrofitConfirmPrompt': '先把这一步「{title}」要我确认的内容原文念给我听。我看过后再告诉你我的称呼，你把确认人写成我本人，不要替我写。',
  'assistant.confirmFailed': '没能发出这条请求，可能是会话没连上。刷新试试。',
  'assistant.retrofitConfirmFailed': '没能发出这条请求，可能是会话没连上。刷新试试。'
}

/** 回退文案里形如 {count} 的占位符，用调用方给的值替换。 */
function interpolate(text, values) {
  if (!values || typeof values !== 'object') return text
  let out = text
  for (const [name, value] of Object.entries(values)) {
    out = out.split(`{${name}}`).join(String(value))
  }
  return out
}

/**
 * 包一层 props.t：dsh 的 t() 未翻译（原样返回 key）时改返回内置中文；
 * 翻译正常时原样透传，保留 t() 接口（含第二个插值参数）。
 */
function makeT(propsT) {
  return (key, values) => {
    const v = typeof propsT === 'function' ? propsT(key, values) : key
    if (v === key && Object.prototype.hasOwnProperty.call(FALLBACK, key)) {
      return interpolate(FALLBACK[key], values)
    }
    return v
  }
}

/**
 * 把这次渲染的结果写进侧栏快照。
 *
 * 必须走 effect：卡片是在 React 渲染中调用的，渲染期同步写 store 会形成
 * 「写 → 通知 → 渲染」的闭环（真 GUI 上表现为 OOM / cannot update during
 * render）。effect 只在提交后跑，依赖变化才重发，侧栏晚一帧没有体验代价。
 *
 * hooks 由入口注入（与 createElement 同样的理由：本文件不直接依赖 react，
 * node 侧测试可以直接 import）。没注入时只渲染、不发布。
 *
 * @param {any} props 卡片 props（含 inject 注入的 sessionId）
 * @param {'metrics'|'gov'|'memory'|'dream'} kind 结果种类
 * @param {{ text: string, isError: boolean, state: string }} payload 快照内容
 */
function usePublish(props, kind, payload) {
  const { text, isError, state } = payload
  const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
  if (useEffectImpl === null) return
  useEffectImpl(() => {
    if (sessionId.length === 0) return
    publish(sessionId, kind, { text, isError, state })
  }, [sessionId, kind, text, isError, state])
}

/** ToolResultNode.content 的 text 块逐字拼接；非文本块忽略。 */
export function flattenText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
    } else if (block && typeof block === 'object'
      && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** 从 owner props 取本次结果；preparing/start 阶段还没有结果文本。 */
export function readResult(props) {
  const block = props && props.block
  const phase = props && props.phase
  // dsh 0.3 的 toolview props 是 { phase, block:{content,isError} }；旧/单测形状
  // 直接给 { content,isError } 且没有 phase。两种都认：只要拿到了结果载体就算 settled，
  // 不能因为宿主换了取值位置就把已有结果读成「还没拿到」。
  const hasResultShape = props !== undefined && props !== null
    && (props.content !== undefined || block !== undefined)
  const settled = phase === 'result' || (phase === undefined && hasResultShape)
  const content = props && props.content !== undefined ? props.content : (block && block.content)
  return {
    settled,
    text: settled ? flattenText(content) : '',
    isError: props?.isError === true || !!(block && block.isError),
    error: props?.error ?? (block && block.error),
  }
}

/** 失败身份只在展开层露出，且必须带「这是技术细节」标签。 */
function technicalLine(error, t) {
  if (!error) return null
  const name = typeof error.name === 'string' ? error.name : ''
  const code = typeof error.code === 'string' ? error.code : ''
  if (!name && !code) return null
  return h('div', { className: 'coderef-card__technical' },
    t('card.technical'), h('code', null, `${name}: ${code}`))
}

/** 卡片外壳：人话标题 + 人话摘要 + 原生折叠全文 + 可选「看依据」入口。 */
function Card({ title, summary, state, t, inspect, body }) {
  const children = [
    h('div', { className: 'coderef-card__title' }, title),
    h('div', { className: 'coderef-card__summary' }, summary),
    h('details', { className: 'coderef-card__detail' },
      h('summary', null, t('card.expand')), body),
  ]
  // inspect? 只做跳转，不把日志字段搬进结果卡正文。
  if (typeof inspect === 'function') {
    children.push(h('button', {
      type: 'button',
      className: 'coderef-card__inspect',
      onClick: inspect,
    }, t('card.inspect')))
  }
  return h('div', { className: 'coderef-card', 'data-state': state }, ...children)
}

/** 默认全文区：逐字展示结果文本；没有文本时给人话降级，绝不空白。 */
function rawBody(text, error, t) {
  const nodes = [h('pre', { className: 'coderef-card__raw' }, text || t('card.noText'))]
  const tech = technicalLine(error, t)
  if (tech) nodes.push(tech)
  return h('div', { className: 'coderef-card__body' }, ...nodes)
}

// ── coderef_metrics_report ────────────────────────────────────────────────────

/** 所有指标行都是「不可算」时才换特殊摘要；部分不可算仍按有数处理，原文逐字保留。 */
function allUncomputable(text) {
  const lines = text.split('\n').filter(line => /^-\s/.test(line))
  return lines.length > 0 && lines.every(line => line.includes('不可算'))
}

export function MetricsCard(props) {
  const { text, isError, error, settled } = readResult(props)
  usePublish(props, 'metrics', { text, isError, state: isError ? 'failed' : 'ok' })
  const t = makeT(props.t)
  let state = 'ok'
  let summary
  if (isError) {
    state = 'failed'
    summary = t('metrics.failed')
  } else if (!settled) {
    state = 'pending'
    summary = t('metrics.pending')
  } else if (!text) {
    state = 'unknown'
    summary = t('card.noText')
  } else if (allUncomputable(text)) {
    // 全不可算也是「没有结论」，不落到 ok 态，更不换算成 0% 或健康结论。
    state = 'unknown'
    summary = t('metrics.uncomputable')
  } else {
    summary = t('metrics.ok')
  }
  return Card({
    title: t('metrics.title'), summary, state, t,
    inspect: props.inspect, body: rawBody(text, error, t),
  })
}

// ── coderef_gov_report ────────────────────────────────────────────────────────

export function GovCard(props) {
  const { text, isError, error, settled } = readResult(props)
  usePublish(props, 'gov', { text, isError, state: isError ? 'failed' : 'ok' })
  const t = makeT(props.t)
  let state = 'ok'
  let summary
  if (isError) {
    state = 'failed'
    if (/尚未建档|没建过档/.test(text)) summary = t('gov.notFiled')
    else if (/读不回|不可评/.test(text)) summary = t('gov.unreadable')
    else summary = t('gov.failed')
  } else if (!settled) {
    state = 'pending'
    summary = t('gov.pending')
  } else if (!text) {
    state = 'unknown'
    summary = t('card.noText')
  } else if (/读不回|不可评/.test(text)) {
    state = 'failed'
    summary = t('gov.unreadable')
  } else {
    summary = t('gov.ok')
  }
  return Card({
    title: t('gov.title'), summary, state, t,
    inspect: props.inspect, body: rawBody(text, error, t),
  })
}

// ── coderef_operation_memory ──────────────────────────────────────────────────

/** 梦笔记四段 → 展示层人话标签；原文内容行保持逐字不变。 */
const MEMORY_SECTIONS = [
  { raw: '项目决策', key: 'mem.decisions' },
  { raw: '约定', key: 'mem.conventions' },
  { raw: '已知陷阱', key: 'mem.pitfalls' },
  { raw: '笔记', key: 'mem.notes' },
]

/** 项数只沿用文本里已有的真实数字，不自行计算、不写占位示例。 */
function envFactCount(text) {
  const match = /环境事实（(\d+)\s*项/.exec(text)
  return match ? Number(match[1]) : null
}

function memoryBody(text, error, t) {
  const nodes = []
  for (const line of text.split('\n')) {
    if (/^\[操作记忆\]\s*环境事实（/.test(line)) {
      nodes.push(h('div', { className: 'coderef-card__section' },
        t('mem.env'), h('span', { className: 'coderef-card__tag' }, t('mem.factTag'))))
      continue
    }
    const section = MEMORY_SECTIONS.find(item => line.startsWith(`- ${item.raw}（`))
    if (section) {
      nodes.push(h('div', { className: 'coderef-card__section' },
        t(section.key), h('span', { className: 'coderef-card__tag' }, t('mem.observeTag'))))
      continue
    }
    // 包含「提示：」在内的其余行按原文保留，不升级成事实结论。
    nodes.push(h('div', { className: 'coderef-card__line' }, line))
  }
  const tech = technicalLine(error, t)
  if (tech) nodes.push(tech)
  return h('div', { className: 'coderef-card__body' }, ...nodes)
}

/**
 * 梦的卡片：梦是常驻观察者，这里只展示它攒下的东西，不催人「去取」。
 * 结构与操作记忆卡同源（都是分段行），因此共用渲染分支。
 */
export function DreamCard(props) {
  const { text, isError, error, settled } = readResult(props)
  usePublish(props, 'dream', { text, isError, state: isError ? 'failed' : 'ok' })
  const t = makeT(props.t)
  let state = 'ok'
  let summary
  if (isError) { state = 'failed'; summary = t('dream.failed') }
  else if (!settled) { state = 'pending'; summary = t('dream.pending') }
  else if (text.length === 0) { state = 'empty'; summary = t('card.noText') }
  else summary = t('dream.ok')
  const body = text.length > 0 ? memoryBody(text, error, t) : h('pre', { className: 'coderef-card__raw' }, t('card.noText'))
  return h('div', { className: `coderef-card coderef-card--dream`, 'data-state': state },
    h('div', { className: 'coderef-card__title' }, t('dream.title')),
    h('div', { className: 'coderef-card__summary' }, summary),
    h('details', { className: 'coderef-card__detail' },
      h('summary', null, t('card.expand')), body),
    technicalLine(error, t))
}

export function OperationMemoryCard(props) {
  const { text, isError, error, settled } = readResult(props)
  usePublish(props, 'memory', { text, isError, state: isError ? 'failed' : 'ok' })
  const t = makeT(props.t)
  let state = 'ok'
  let summary
  if (isError) {
    state = 'failed'
    summary = t('mem.failed')
  } else if (!settled) {
    state = 'pending'
    summary = t('mem.pending')
  } else if (!text) {
    state = 'unknown'
    summary = t('card.noText')
  } else {
    const count = envFactCount(text)
    if (count === 0) {
      // 断言明确拒绝 0 项环境事实当作正面结论。
      state = 'failed'
      summary = t('mem.failed')
    } else if (count === null) {
      summary = t('mem.okNoCount')
    } else {
      summary = t('mem.ok', { count })
    }
  }
  return Card({
    title: t('mem.title'), summary, state, t,
    inspect: props.inspect, body: memoryBody(text, error, t),
  })
}

// ── 四态常驻：项目状态卡片 ───────────────────────────────────────────────────
//
// 数据只有两个来源，都在 Host 侧算好后经注入送进来（Client 读不到本地文件、调不了
// 内核，所以这里不查任何东西）：
//   states.<key>      一行文本 `注意：审计 113 文件，高危 4 / 中危 15 / 低危 1`
//   states.reportTop  人话报告的高危清单（`；` 分隔）
//   states.reportPage 人话报告页路径
//   states.stateDetail 可选的 `四态明细：<JSON>`（Host 还没注入就是空）
//
// 分层纪律：有几层画几层，缺的那层连入口都不画。
//   第一层（必有）  态名 + 状态词 + 一句话结论
//   第二层（点开）  这句结论从哪来：收到时间 / 数据时间 / 统计范围 / 时效，
//                   外加两个**互不替代**的入口：就地看条目 / 打开完整报告
//   第三层（再点开）就地条目的前 N 条 ← 只有 Host 真的给了条目才有
// 宁可少一层，不可编一层。
//
// 为什么把报告页入口从第三层提到第二层：原来「看具体条目」点下去只冒出
// 「打开完整人话报告」，等于名字说的是看条目、做的是再去开文件，要点三层。
// 现在条目就地展开（名实相符），报告页仍是独立入口，各点各的、谁也不藏在谁后面。

/** 四态顺序与名字：与 coderef-dsh/src/context/four-states.js 的 STATE_LABELS 逐字一致。 */
export const FOUR_STATE_ROWS = [
  { key: 'audit', label: '常驻审计' },
  { key: 'report', label: '人话报告' },
  { key: 'governance', label: '屎山治理' },
  { key: 'innovation', label: '创新传播' },
]

/** Host 的状态词白名单：只有这四个词当状态词，其余整行都算结论（不猜）。 */
const STATUS_WORDS = ['正常', '注意', '无法判断', '不适用']
/** 状态词 → 稳定的样式类名（中文类名在样式表里难读，也容易被压缩器改写）。 */
const STATUS_CLASS = {
  '正常': 'is-ok',
  '注意': 'is-attention',
  '无法判断': 'is-unknown',
  '不适用': 'is-na',
}
/** Host 在数据过期时追加的行尾标记（见 renderFourStates 的 STALE_MARK）。 */
const STALE_MARK = '（数据可能过期）'
/**
 * 就地展开时最多列出的条目数。
 * 侧栏高度有限，列全清单会把它撑成第二个报告页；超出的部分如实说「还有几条」，
 * 想看全部再走独立的「打开完整人话报告」入口。
 */
export const FOUR_STATE_ENTRY_LIMIT = 5
/** 与 Host 的 EMPTY_SUMMARY 同文：没结论时也说「没结论」，不写「无问题」。 */
const NO_CONCLUSION = '暂无可展示结论'
/** 这一态压根没被注入时的说明（缺数据＝缺数据，不是「没问题」）。 */
const NOT_INJECTED = '这次注入里没有这一态'

/**
 * 时间戳 → 人话（今天/昨天/日期）。非法值返回空串，调用方据此不画这一行。
 * @param {number} at
 * @returns {string}
 */
export function formatWhen(at) {
  if (typeof at !== 'number' || at <= 0) return ''
  const then = new Date(at)
  if (Number.isNaN(then.getTime())) return ''
  const hh = String(then.getHours()).padStart(2, '0')
  const mm = String(then.getMinutes()).padStart(2, '0')
  if (then.toDateString() === new Date().toDateString()) return `今天 ${hh}:${mm}`
  const yesterday = new Date(Date.now() - 86400000)
  if (then.toDateString() === yesterday.toDateString()) return `昨天 ${hh}:${mm}`
  return `${then.getMonth() + 1} 月 ${then.getDate()} 日 ${hh}:${mm}`
}

/**
 * 把注入的一行拆成「状态词 + 结论 + 是否过期」。
 * 拆不出来就把整行当结论——不硬套状态词，避免把「深检通过：未发现退化」读成状态词。
 * @param {unknown} raw
 * @returns {{ statusWord: string, summary: string, stale: boolean }}
 */
export function splitStateLine(raw) {
  let text = typeof raw === 'string' ? raw.trim() : ''
  let stale = false
  if (text.endsWith(STALE_MARK)) {
    stale = true
    text = text.slice(0, -STALE_MARK.length).trim()
  }
  const head = /^([^：:]{1,6})[：:]/.exec(text)
  const word = head !== null && STATUS_WORDS.includes(head[1]) ? head[1] : ''
  const summary = word.length > 0 ? text.slice(word.length + 1).trim() : text
  return { statusWord: word, summary: summary.length > 0 ? summary : NO_CONCLUSION, stale }
}

/**
 * 解析可选的 `四态明细：<JSON>` 载荷。
 * 坏了返回 { value: null, error }，由界面画一条可见的错误项——不静默降级成「没有明细」。
 * @param {unknown} raw
 * @returns {{ value: Record<string, any> | null, error: string | null }}
 */
function parseStateDetail(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return { value: null, error: null }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { value: null, error: '四态明细读不回来（不是合法 JSON），本次只看第一层' }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { value: null, error: '四态明细读不回来（结构不对），本次只看第一层' }
  }
  return { value: /** @type {Record<string, any>} */ (parsed), error: null }
}

/** 明细里的字符串字段：非字符串或空串一律当「没有」。 */
function asField(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : ''
}

/**
 * 明细里的条目数组：字符串与结构化对象都认，其余忽略。
 *
 * Host 的 `stateDetail.innovation.items` 是对象数组 `[{ name, module }]`（缺口名 + 所属模块），
 * 旧版只留字符串会把 innovation 的明细整段丢掉，卡片看不到具体缺口。现在：
 *   - 字符串：原样保留（旧行为不变）；
 *   - 对象：取 name/title 作为标题，有 module 时拼成「名称（模块）」；缺标题就退回模块名；
 *   - 拼不出可读文本的对象直接忽略，绝不把 `[object Object]` 画到界面上。
 */
function asEntries(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item === 'string') {
      const text = item.trim()
      if (text.length > 0) out.push(text)
      continue
    }
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    // 空串 / 纯空白的 name 不能把有效的 title 顶掉：归一化后取第一个非空字段。
    const name = asField(item.name) || asField(item.title)
    const moduleName = asField(item.module)
    if (name.length > 0 && moduleName.length > 0) out.push(`${name}（${moduleName}）`)
    else if (name.length > 0) out.push(name)
    else if (moduleName.length > 0) out.push(moduleName)
  }
  return out
}

/**
 * 明细里可签字的条目：只认带 id 的对象（或纯 id 字符串）。
 * 为什么坚持要 id：治理签字要 issue_id，专项改造签字要阶段 id；
 * 没有 id 的「标题」签不到具体对象；拿不到就宁可不画按钮。
 */
function asSignable(value) {
  if (!Array.isArray(value)) return []
  /** @type {{ id: string, title: string }[]} */
  const out = []
  for (const item of value) {
    let id = ''
    let title = ''
    if (typeof item === 'string') {
      id = asField(item)
    } else if (item !== null && typeof item === 'object') {
      id = asField(item.id) || asField(item.issue_id)
      title = asField(item.title) || asField(item.name)
    }
    if (id.length === 0) continue
    if (out.some(entry => entry.id === id)) continue // 新老注入并存时同一条不说两遍
    out.push({ id, title })
  }
  return out
}

/**
 * confirm 模式判定。
 *
 * 首选 Host 注入的显式字段：`stateDetail.confirmMode`（四态明细里带
 * auto/review/strict）。旧注入没有这个字段时退回读文本信号：治理行带
 * `confirm=auto`；review/strict 行写「等你拿主意」并显式带 `confirm=...`。
 * 两者都读不到就返回 unknown，按「不画按钮」处理——宁可少画，不可在 auto
 * 下诱导签字。
 *
 * 注意：本函数只决定「画不画签字按钮」。review 未配 roles 时 Host 的实际
 * 行为等同 auto（认不出谁是人），这一点由 [治理] 行如实写出，界面不再替它
 * 假装「一定等你」。
 */
function modeFromLine(line) {
  if (/confirm=auto/.test(line)) return 'auto'
  if (/confirm=strict/.test(line)) return 'strict'
  if (/confirm=review|等你拿主意|非要你拿主意/.test(line)) return 'review'
  return 'unknown'
}

/** @param {unknown} explicit @param {string} line */
function asConfirmMode(explicit, line) {
  const raw = asField(explicit)
  if (raw === 'auto' || raw === 'review' || raw === 'strict') return raw
  return modeFromLine(line)
}

/**
 * 专项改造的签字入口数据。
 *
 * 和治理签字分开：治理签的是具体 issue id，专项改造签的是当前阶段（一个 id 对应
 * 一份待确认草稿）。两条链、两个工具、两种 prompt 都不能混着用。
 * 只取第一条：签字工具一次只推进一个阶段。
 *
 * 关键：**不看 confirm=auto/review/strict**。那个配置只决定治理状态机要不要等人；
 * 专项改造链的 derive/conclude 阶段天生要求 confirmedBy，AI 不能代签。
 * 把两者混为一谈会让 auto 模式下「有 6 件待签」却没有任何签的入口。
 */
export function buildRetrofitSignState(states) {
  const source = states !== null && typeof states === 'object' ? states : {}
  const detail = parseStateDetail(source.stateDetail).value ?? {}
  const targets = asSignable(detail.retrofitSignable).slice(0, 1)
    .map(item => ({ ...item, kind: 'retrofit' }))
  return { targets }
}

/**
 * 四态 → 卡片数据。只读真实存在的东西，任何一层算不出来就留空。
 *
 * @param {any} states store 里的 states（parseInjection 的结果 + at）
 * @returns {{ items: any[], detailError: string | null }}
 */
export function buildFourStateItems(states) {
  const source = states !== null && typeof states === 'object' ? states : {}
  const seen = typeof source.at === 'number' ? source.at : 0
  const detail = parseStateDetail(source.stateDetail)
  const payload = detail.value ?? {}
  const reportTop = asField(source.reportTop)
  const reportPage = asField(source.reportPage)

  const items = FOUR_STATE_ROWS.map((row) => {
    const raw = source[row.key]
    const injected = typeof raw === 'string' && raw.trim().length > 0
    const line = splitStateLine(injected ? raw : '')
    const rawLine = injected && typeof raw === 'string' ? raw : ''
    const extra = payload[row.key] !== null && typeof payload[row.key] === 'object' && !Array.isArray(payload[row.key])
      ? payload[row.key]
      : {}
    // 签字闸门的数据：模式 + 具体 id。当前 Host 的 stateDetail 只带 pending/scope，
    // 没有 signable；所以这段现在读出来恒为空，按钮也就恒不出现，不是画个假入口。
    const confirmMode = asConfirmMode(extra.confirmMode ?? extra.mode, rawLine)
    const signable = row.key === 'governance'
      ? asSignable(extra.signable ?? extra.confirmTargets)
      : []

    // 第二层：来源。只写真的拿到了的字段。
    const facts = []
    facts.push({ label: '来源', value: '系统每轮注入（Host 侧四态投影）' })
    const seenText = formatWhen(seen)
    if (seenText.length > 0) facts.push({ label: '收到时间', value: seenText })
    const dataAt = asField(extra.at)
    if (dataAt.length > 0) facts.push({ label: '数据时间', value: dataAt })
    const scope = asField(extra.scope)
    if (scope.length > 0) facts.push({ label: '统计范围', value: scope })
    const coverage = asField(extra.coverage)
    if (coverage.length > 0) facts.push({ label: '覆盖', value: coverage })
    if (line.stale) facts.push({ label: '时效', value: 'Host 标记为可能过期' })

    // 条目：`四态明细.items` 与旧的 `报告高危` 行两条来源，只有 Host 给了才有。
    const entries = asEntries(extra.items)
    // 人话报告：高危清单与报告页走两条独立注入行（reportTop / reportPage）。
    if (row.key === 'report' && reportTop.length > 0) {
      for (const piece of reportTop.split('；')) {
        const text = piece.trim()
        if (text.length > 0) entries.push(text)
      }
    }
    const page = row.key === 'report' && reportPage.length > 0
      ? reportPage
      : asField(extra.page)

    // 同一件事可能同时出现在 `四态明细.items` 与旧注入行 `报告高危` 里（新老注入并存）。
    // 就地展开时去重，否则同一行会重复列两遍，看起来像数据出了错。
    const uniqueEntries = entries.filter((text, index) => entries.indexOf(text) === index)

    return {
      key: row.key,
      label: row.label,
      injected,
      statusWord: injected ? line.statusWord : '',
      summary: injected ? line.summary : NOT_INJECTED,
      stale: line.stale,
      facts,
      // 第二层的底注：没拿到明细时如实说明，而不是把「只有时间」说成「来源很全」。
      factsNote: injected && Object.keys(extra).length === 0
        ? '更细的来源（数据时间 / 扫描范围）还没随注入下发，这一层只能给到收到时间。'
        : '',
      entries: uniqueEntries,
      page,
      confirmMode,
      signable,
    }
  })

  return { items, detailError: detail.error }
}

/**
 * 一行四态。纯展示：展开/开关都由调用方给状态与回调（sidebar 用 useState 持有）。
 * @param {any} item buildFourStateItems 的一项
 * @param {any} ctx 渲染上下文 { hidden: string[], open: string[], deep: string[], onToggleOpen, onToggleHidden, onToggleDeep, onOpenPage, onConfirm, t }
 */
function fourStateRow(item, ctx) {
  const { t } = ctx
  const isHidden = ctx.hidden.includes(item.key)
  const isOpen = !isHidden && ctx.open.includes(item.key)
  const isDeep = isOpen && ctx.deep.includes(item.key)
  // 判据只有一条：有没有条目数据。与数据来自 `四态明细.items` 还是 `报告高危` 无关，
  // 四行用同一把尺子量，用户才不会觉得「凭什么这行能点那行不能」。
  const hasEntries = item.entries.length > 0
  // 报告页是独立入口，可用性与条目无关：只有条目、没有页的行也能开条目。
  const hasPage = item.page.length > 0
  const canExpand = item.injected
  // 签字入口的闸门：只在治理行、人闸模式、且明细真给了 id、且会话能发消息时为真。
  // 为什么查 onConfirm：Client 不能直接调 Host 工具，通路不在就没按钮，不画装饰品。
  const needsHuman = item.confirmMode === 'review' || item.confirmMode === 'strict'
  const canConfirm = item.key === 'governance' && needsHuman
    && item.signable.length > 0 && typeof ctx.onConfirm === 'function'

  // 就地只列前 N 条；超出部分由调用方在下面如实说「还有几条」。
  const visibleEntries = isDeep ? item.entries.slice(0, FOUR_STATE_ENTRY_LIMIT) : []
  const restEntries = item.entries.length - visibleEntries.length

  const toggle = () => { if (canExpand && !isHidden) ctx.onToggleOpen(item.key) }
  const head = h('div', {
    className: 'coderef-states__head',
    role: canExpand ? 'button' : undefined,
    tabIndex: canExpand ? 0 : undefined,
    'aria-expanded': canExpand ? isOpen : undefined,
    onClick: canExpand && !isHidden ? toggle : undefined,
    onKeyDown: (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      if (typeof event.preventDefault === 'function') event.preventDefault()
      toggle()
    },
  },
  h('span', { className: 'coderef-states__caret' }, canExpand && !isHidden ? (isOpen ? '▾' : '▸') : '·'),
  h('span', { className: 'coderef-states__name' }, item.label),
  item.statusWord.length > 0
    ? h('span', { className: `coderef-states__word ${STATUS_CLASS[item.statusWord] ?? 'is-unknown'}` }, item.statusWord)
    : null,
  h('span', { className: 'coderef-states__summary' },
    isHidden ? t('states.off') : item.summary),
  // 开关统一搬到左侧「CodeRef 配置」页管理；只有明确给了回调时才画。
  typeof ctx.onToggleHidden === 'function'
    ? h('button', {
        type: 'button',
        className: isHidden ? 'coderef-states__switch is-off' : 'coderef-states__switch',
        'aria-pressed': !isHidden,
        title: isHidden ? t('states.turnOn') : t('states.turnOff'),
        onClick: (event) => {
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          ctx.onToggleHidden(item.key)
        },
      }, isHidden ? t('states.offTag') : t('states.onTag'))
    : null)

  const layer2 = isOpen
    ? h('div', { className: 'coderef-states__layer2' },
        ...item.facts.map(fact => h('div', { className: 'coderef-states__fact' },
          h('span', { className: 'coderef-states__fact-label' }, fact.label),
          h('span', { className: 'coderef-states__fact-value' }, fact.value))),
        item.factsNote.length > 0
          ? h('div', { className: 'coderef-states__note' }, item.factsNote)
          : null,
        // 报告页入口放在第二层、且与条目按钮并列：两条路互不替代。
        // 只有页没有条目的行，也不用先点「看具体条目」才找得到报告。
        hasPage
          ? h('button', {
              type: 'button',
              className: 'coderef-states__open-page',
              onClick: (event) => {
                if (typeof event.stopPropagation === 'function') event.stopPropagation()
                ctx.onOpenPage(item.page)
              },
            }, t('states.openPage'))
          : null,
        // 只有真有条目才画这个按钮：点了就地出条目，按钮名字才对得起动作。
        hasEntries
          ? h('button', {
              type: 'button',
              className: 'coderef-states__more',
              onClick: (event) => {
                if (typeof event.stopPropagation === 'function') event.stopPropagation()
                ctx.onToggleDeep(item.key)
              },
            }, isDeep ? t('states.collapseItems') : t('states.expandItems'))
          : null,
        // 签字入口与上面两个入口并列在第二层，形状一致，不给治理行另做一套 UI。
        // 只画第一条：签字工具一次只签一条；多条由工具的 preview 列出来逐条签。
        canConfirm
          ? h('button', {
              type: 'button',
              className: 'coderef-states__confirm',
              title: t('states.confirmItem', { title: item.signable[0].title || item.signable[0].id }),
              onClick: (event) => {
                if (typeof event.stopPropagation === 'function') event.stopPropagation()
                // 返回 promise 只为测试可等待；React 不消费返回值。
                return ctx.onConfirm(item.signable[0])
              },
            }, t('states.confirmItem', { title: item.signable[0].title || item.signable[0].id }))
          : null,
        visibleEntries.length > 0
          ? h('div', { className: 'coderef-states__layer3' },
              ...visibleEntries.map(text => h('div', { className: 'coderef-states__entry' }, text)))
          : null,
        // 超出 N 条必须说清还剩多少，不能让人以为条目就这几条。
        isDeep && restEntries > 0
          ? h('div', { className: 'coderef-states__entries-more' },
              t('states.entriesMore', { count: restEntries }))
          : null,
        // 没有条目数据的行不画按钮（现状是对的），但第二层必须讲清为什么，
        // 别让人以为「点了没反应」或者「明细丢了」。有报告页就说去报告里看。
        hasEntries
          ? null
          : h('div', { className: 'coderef-states__note coderef-states__count-only' },
              t(hasPage ? 'states.countOnlyPage' : 'states.countOnlyNone')),
        // 人闸模式下没画按钮要说明原因；auto/unknown 不写这段，避免暗示「本来该签」。
        item.key === 'governance' && needsHuman && !canConfirm
          ? h('div', { className: 'coderef-states__note coderef-states__confirm-none' },
              item.signable.length === 0
                ? t('states.confirmNoId')
                : t('states.confirmNoTool'))
          : null)
    : null

  return h('div', {
    className: isHidden ? 'coderef-states__row is-off' : 'coderef-states__row',
    'data-key': item.key,
    'data-status': item.statusWord.length > 0 ? (STATUS_CLASS[item.statusWord] ?? 'is-unknown').slice(3) : 'none',
    'data-open': isOpen ? 'true' : 'false',
  }, head, layer2)
}

/**
 * 项目状态卡片：四行四态，每行可逐层展开、可单独关掉。
 *
 * 关掉后**灰显而不是整行删掉**：关掉只是「我现在不想看」，数据还在快照里
 * （store 的 states 没动），灰显保留行位置与开关入口，用户一眼能看到自己关过
 * 哪一态、也能一下点回来。整行隐藏会让人以为这一态本来就不存在或没数据，
 * 也找不到恢复入口——那才是「关掉等于数据消失」的错觉。
 *
 * @param {any} props { t, items, detailError, hidden, open, deep, onToggleOpen, onToggleHidden, onToggleDeep, onOpenPage, onConfirm }
 */
export function FourStatesCard(props) {
  const { t, items, detailError } = props
  const ctx = {
    t,
    hidden: Array.isArray(props.hidden) ? props.hidden : [],
    open: Array.isArray(props.open) ? props.open : [],
    deep: Array.isArray(props.deep) ? props.deep : [],
    onToggleOpen: props.onToggleOpen,
    onToggleHidden: props.onToggleHidden,
    onToggleDeep: props.onToggleDeep,
    onOpenPage: props.onOpenPage,
    onConfirm: props.onConfirm,
  }
  const rows = Array.isArray(items) ? items.map(item => fourStateRow(item, ctx)) : []
  return h('div', { className: 'coderef-states' },
    h('div', { className: 'coderef-states__title' }, t('states.title')),
    // 明细读不回来要看得见：卡片照常画第一层，但明确说「这层没有」。
    detailError !== null && detailError !== undefined
      ? h('div', { className: 'coderef-states__error' }, detailError)
      : null,
    ...rows,
    h('div', { className: 'coderef-states__foot' }, t('states.foot')))
}

/**
 * 把签字按钮的点击翻译成会话消息。
 * 为什么不是直接调工具：Client 侧没有 Host 工具调用桥（见 client/index.js 的
 * askAssistant 注释），只能发一条明确的 prompt 让模型去调。工具名与 id 写进提示，
 * 不给模型「自由发挥成问问用户想怎么办」的空间；签字人必须本人给，不能代填。
 * @param {(text: string) => Promise<any>} askAssistant 会话发送函数
 * @param {{ id: string, title?: string }} target 具体条目
 * @param {(key: string, values?: any) => string} t 文案函数
 */
export async function invokeGovConfirm(askAssistant, target, t) {
  if (typeof askAssistant !== 'function') return { ok: false, error: t('assistant.confirmFailed') }
  const prompt = t('assistant.confirmPrompt', {
    id: String(target?.id ?? ''),
    title: String(target?.title ?? ''),
  })
  return await askAssistant(prompt)
}

/**
 * 专项改造签字：和治理签字分开，走 coderef_retrofit_sign。
 * 工具没有 issue_id 参数，签的是当前待签阶段；确认人仍必须由本人给出。
 */
export async function invokeRetrofitSign(askAssistant, target, t) {
  if (typeof askAssistant !== 'function') return { ok: false, error: t('assistant.retrofitConfirmFailed') }
  const id = String(target?.id ?? '')
  const prompt = t('assistant.retrofitConfirmPrompt', {
    id,
    title: String(target?.title ?? '') || id,
  })
  return await askAssistant(prompt)
}

/**
 * 侧栏「流程与意图」里的专项改造行（含签字按钮）的纯渲染。
 *
 * 从 AssistantBody 抽出来，只因为 React hooks 让整块组件难以在 Node 里直接渲染；
 * 生产侧仍调用同一个函数，行为逐字不变。这样按钮的出现条件与点击路径都能用
 * 确定性脚本测试：有真实待签阶段、且会话能发消息才画；不看治理 confirm 配置
 * （专项改造链自带 confirmedBy 确认门，auto 也要给入口）。
 *
 * @param {any} states 侧栏快照里的 states（含 stateDetail 字符串）
 * @param {{ askAssistant?: Function, t: Function, setNotice?: Function }} deps
 * @returns {any|null} 元素描述符；没有专项改造行时返回 null
 */
export function buildRetrofitFlow(states, { askAssistant, t, setNotice } = {}) {
  const source = states !== null && typeof states === 'object' ? states : {}
  if (!source.retrofit) return null
  const { targets } = buildRetrofitSignState(source)
  // 不看治理的 confirm 配置：有真实 pending 阶段、且会话能发消息，就给入口。
  const canSign = targets.length > 0 && typeof askAssistant === 'function'
  const target = targets[0]
  const label = canSign ? t('assistant.retrofitConfirm', { title: target.title }) : ''
  return h('div', { className: 'coderef-assistant__flow' },
    h('span', null, `专项改造：${source.retrofit}`),
    canSign
      ? h('button', {
          type: 'button',
          className: 'coderef-states__confirm',
          title: label,
          onClick: async (event) => {
            if (typeof event?.stopPropagation === 'function') event.stopPropagation()
            const result = await invokeRetrofitSign(askAssistant, target, t)
            if (result !== undefined && result.ok === false) {
              if (typeof setNotice === 'function') {
                setNotice(result.error ?? t('assistant.retrofitConfirmFailed'))
              }
            }
          },
        }, label)
      : null)
}
