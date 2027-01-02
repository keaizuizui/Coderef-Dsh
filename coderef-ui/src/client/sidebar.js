/**
 * 常驻侧边助理（M1）：右侧栏一个标签页，跨对话常驻。
 *
 * 信息架构（展示升级）：
 *   顶部五个页签 —— 总览 / 报告 / 成果 / 观察 / 画布
 *   1. 总览  —— 四态状态卡（项目状态）+ 体检单式指标块（这个项目现在怎么样）
 *               + 这些数字从哪来（来源与四态注入，紧凑卡片）
 *   2. 报告  —— 把四态展开成报告卡（结论、口径、条目、真实存在的入口）+ 流程状态
 *               + 最近一次项目体检结果原文（折叠）+ 项目评估台入口（打开 .coderef/report/html/index.html）
 *   3. 成果  —— 这个项目真实存在的产物清单（沿用 artifacts-tab.js）：状态 / 口径 / 覆盖徽章
 *               + 边界说明卡；只列接口真实返回的条目，未生成 ≠ 没有问题
 *   4. 观察  —— 我注意到的（对话观察 / 梦与操作记忆标「还没核实」；环境事实是确定性扫描）
 *   5. 画布  —— 这个项目生成过的画布列表（沿用 canvas-list.js）
 *
 * 数据来自 ./store.js（卡片渲染时写入），不新建 Remote 桥。
 * 纪律：没有数据就说「还没跑过」，不编、不补默认值、不把观察写成事实。
 * 空态给可点的行动按钮：点击只发一条中文提示语（askAssistant），
 * 没有 askAssistant 回调时只留文案，不画点不动的假按钮。
 */
import {
  h, FourStatesCard, buildFourStateItems, buildRetrofitFlow,
  formatWhen, invokeGovConfirm, FOUR_STATE_ENTRY_LIMIT,
} from './cards.js'
import { SIDEBAR, useEffect, useRef, useState } from '../harness-api.js'
import { CanvasList } from './canvas-list.js'
import { ArtifactsTab, fetchArtifacts } from './artifacts-tab.js'

/** 项目评估台产物（五 Tab 技术深挖页）相对项目根的位置。 */
export const EVAL_CONSOLE_REL = '.coderef/report/html/index.html'

/**
 * 路径是否指向评估台产物（.coderef/report/html/index.html）。
 * 接受相对路径与绝对路径（正反斜杠都归一），但必须落在 .coderef/report/html 下。
 * @param {unknown} value
 */
export function isEvalConsolePath(value) {
  const text = String(value ?? '').trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  return /(?:^|\/)\.coderef\/report\/html\/index\.html$/i.test(text)
}

/**
 * 从成果清单里找评估台的真实绝对路径；找不到返回空串（不编造路径）。
 * @param {unknown} artifacts
 */
export function findEvalConsolePath(artifacts) {
  for (const item of Array.isArray(artifacts) ? artifacts : []) {
    if (item === null || typeof item !== 'object') continue
    for (const action of Array.isArray(item.actions) ? item.actions : []) {
      if (action !== null && typeof action === 'object' && action.type === 'open' && isEvalConsolePath(action.path)) {
        return String(action.path).trim()
      }
    }
    if (isEvalConsolePath(item.relativePath) && typeof item.path === 'string' && item.path.trim().length > 0) {
      return item.path.trim()
    }
  }
  return ''
}


/** 内置文案：dsh 只加载 conversation namespace，自定义 locale 不加载时 t() 会返回 key。 */
const COPIES = {
  'assistant.title': '项目审计官',
  'canvasList.title': '画布',
  'assistant.guideDesc': '这个项目的情况、我注意到的事、以及数字从哪来。',
  'assistant.states': '项目状态',
  'assistant.overview': '这个项目现在怎么样',
  'assistant.observations': '梦注意到了什么',
  'assistant.provenance': '这些数字从哪来',
  'assistant.noMetrics': '这个项目还没跑过度量。让我跑一次，这里就有数了。',
  'assistant.metricsUnparsed': '这次的结果里没有能读的指标，先不下结论。',
  'assistant.unknownNote': '「不可算」是分母为 0 的未测量状态，不等于 0%，也不等于没问题。',
  'assistant.noObservations': '我还没记下什么值得说的事。',
  'assistant.noMemory': '梦还没攒到值得说的事。',
  'assistant.noEvidence': '还没有可以追溯的记录。',
  'assistant.observeTag': '还没核实',
  // 环境事实由确定性扫描得出（[操作记忆] 环境事实），不是模型猜测，不能标「还没核实」。
  'assistant.envFactTag': '确定性扫描',
  'assistant.tabArtifacts': '成果',
  'artifacts.title': '项目成果',
  'assistant.evidenceMetrics': '从最近一次度量结果来的',
  'assistant.evidenceGov': '从最近一次项目体检结果来的',
  'assistant.evidenceMemory': '从项目记忆里取回来的',
  // 四态是 Host 每轮注入的，不是本会话的工具结果；来源区也要单列这一类。
  'assistant.evidenceStates': '从系统每轮注入的四态来的（Host 注入，不是工具结果）',
  'assistant.statesSeenAt': '四态收到时间：{at}',
  'assistant.statesScope': '四态统计范围：{scope}',
  'assistant.statesSummary': '四态摘要：',
  'assistant.stateNotInjected': '未注入',
  'assistant.stateInjected': '已注入 · 无状态词',
  'assistant.lastUpdate': '最近更新：{at}',
  'assistant.placeholder': '问一句，或让我看看现在什么情况…',
  'assistant.send': '发送',
  'assistant.sending': '正在问…',
  'assistant.sent': '已发出，助理回来后会更新这里。',
  'assistant.sendFailed': '没发出去，可能这个会话没连上。',
  // 文案必须和实现一致：宿主的 dream 后台 runner 只在 dreamAutoRun === true 时启动
  // （coderef-dsh/src/index.js），默认是关的；即使开了，后台写出的 DREAM.md 目前
  // 也没有通向本侧栏的数据通路。这一栏只展示当前会话的对话观察，以及本会话里
  // 触发 coderef_dream / coderef_operation_memory 工具后返回的结果——所以空态要
  // 如实说「默认关闭、需手动触发」，不能再写「梦在后台自己醒着、每 2 小时整理」。
  'assistant.dreamStandingBy': '梦的自动整理默认关闭（要在宿主配置里开启 dreamAutoRun 才会启动），后台写出的梦笔记目前也不会自动出现在这里。这一栏只展示当前会话的对话观察，以及手动触发 coderef_dream 或 coderef_operation_memory 后返回的结果；想看看梦记下了什么，可以让我手动跑一次 coderef_dream。',
  'assistant.fetchMemoryPrompt': '请调用 coderef_operation_memory 取回这个项目的记忆，然后用人话说你注意到什么。不要读文件、不要跑命令。',
  'assistant.fetchMemoryBusy': '正在取…',
  'assistant.confirmPrompt': '先把「{title}」的原文给我看。我看过后再告诉你我的称呼，你把确认人写成我本人，不要替我写。',
  'assistant.retrofitConfirm': '确认这一步：{title}',
  'assistant.retrofitConfirmPrompt': '先把这一步「{title}」要我确认的内容原文念给我听。我看过后再告诉你我的称呼，你把确认人写成我本人，不要替我写。',
  'assistant.confirmFailed': '没能发出这条请求，可能是会话没连上。刷新试试。',
  'assistant.retrofitConfirmFailed': '没能发出这条请求，可能是会话没连上。刷新试试。',
  'assistant.noStates': '还没收到系统的四态注入。对话一开始跑，每轮都会带上，这里就会出现四个状态。',
  'assistant.statesBroken': '四态卡片没能画出来：{reason}（其它内容照常，下面不受影响）',
  // 页签
  'assistant.tabList': '项目审计官视图切换',
  'assistant.tabOverview': '总览',
  'assistant.tabReport': '报告',
  'assistant.tabObservations': '观察',
  // 指标块与报告区
  'assistant.metricsRaw': '看度量原文',
  'assistant.reportTitle': '报告与入口',
  'assistant.reportEmpty': '还没收到系统的四态注入，这里暂时没有可汇总的报告。',
  'assistant.reportNotInjected': '这次注入里没有这一态，先不下结论。',
  'assistant.reportEntries': '具体条目（共 {count} 条）',
  'assistant.reportOpenPage': '打开完整报告',
  'assistant.reportFlowTitle': '流程与进度',
  'assistant.reportGovTitle': '最近一次项目体检结果',
  'assistant.reportRaw': '看结果原文',
  // 项目评估台入口（报告页签）：文件在才给「打开评估台」；不在/读不到都如实说。
  'assistant.evalTitle': '项目评估台',
  'assistant.evalDesc': '五 Tab 技术深挖页（概览 / 架构 / 产品 / UX / 技术）：产品 F 轨、UX U 轨结论与健康记分卡都在这里。',
  'assistant.evalOpen': '打开评估台',
  'assistant.evalChecking': '正在确认评估台是否已生成…',
  'assistant.evalMissing': '评估台还没生成（.coderef/report/html/index.html 不存在）；可以让助理跑一次 coderef_report 生成。',
  'assistant.evalUnknown': '暂时确认不了评估台是否已生成：{reason}（读不到成果清单 ≠ 没有生成）。',
  'assistant.evalNoHost': '当前宿主不支持打开文件，这里先不可点。',
  'assistant.evalAsk': '生成一次评估台',
  'assistant.evalAskPrompt': '请为这个项目生成一次项目评估台（调用 coderef_report），然后用人话告诉我结果。',
  'assistant.tagResult': '已有结果',
  'assistant.tagFailed': '这次没成',
  // 空态行动按钮：点击只发一句明确的中文提示，让模型去调对应工具。
  'assistant.actionCheckup': '让助理跑一次体检',
  'assistant.actionCheckupPrompt': '请对这个项目跑一次体检：调用 coderef_metrics_report 和 coderef_gov_report，再用人话告诉我现在怎么样。',
  'assistant.actionReport': '让助理刷新一次人话报告',
  'assistant.actionReportPrompt': '请重新跑一次人话报告（coderef_gov_report），用人话告诉我结论和要看的地方。',
  'assistant.actionDream': '让助理手动跑一次 coderef_dream',
  'assistant.actionDreamPrompt': '请手动调用 coderef_dream 整理一次这个项目的观察，然后用人话说你注意到了什么。不要读文件、不要跑命令。',
  'assistant.actionMemory': '取回项目记忆',
  // 四态卡片内的文案（cards.js 的 FourStatesCard 统一走这里给的 t）
  'states.title': '四态',
  'states.foot': '每一行都是系统每轮注入的结论。点开看它从哪来；有条目就就地看前 5 条，完整报告是另一个入口。关掉只是不看，数据没删。',
  'states.off': '已关闭 · 数据还在，点右边开关恢复',
  'states.onTag': '开',
  'states.offTag': '关',
  'states.turnOn': '打开这一态（数据一直没删，打开就能看到当前状态）',
  'states.turnOff': '关掉这一态（只是不看，数据不删）',
  'states.expandItems': '看具体条目',
  'states.collapseItems': '收起条目',
  'states.entriesMore': '还有 {count} 条，完整清单在报告里',
  'states.countOnlyPage': '这一行只有计数，明细在报告里——点「打开完整人话报告」看全文。',
  'states.countOnlyNone': '这一行只有计数，这次注入没有附明细，也没有对应的报告页。',
  'states.openPage': '打开完整人话报告',
  'states.confirmItem': '确认这一条：{title}',
  'states.confirmNoId': '这一行只有计数，没有具体条目；这里不画签字入口，免得点了也签不到哪一条。',
  'states.confirmNoTool': '当前会话没有签字通路，这里不画签字入口。',
}

/**
 * 文案取值：优先用 dsh 的 t()，拿不到翻译时退回内置中文。
 * @param {any} rawT 平台注入的 t
 */
function makeCopy(rawT) {
  return (key, values) => {
    const fromPlatform = typeof rawT === 'function' ? rawT(key, values) : key
    const text = fromPlatform === key ? (COPIES[key] ?? key) : fromPlatform
    if (values === undefined) return text
    return text.replace(/\{(\w+)\}/g, (whole, name) => (values[name] === undefined ? whole : String(values[name])))
  }
}

/** 四个本名指标的展示顺序（与内核报告逐字一致）。 */
const METRIC_ORDER = ['规范遵守率', '跑偏率', '返工率', '验一次通过率']

/** 状态词 → 语义色调（与 cards.js 的四态状态词白名单一致，只用于样式钩子）。 */
const STATUS_TONE = {
  '正常': 'ok',
  '注意': 'attention',
  '无法判断': 'unknown',
  '不适用': 'na',
}

/** @param {string} word */
function statusTone(word) {
  return STATUS_TONE[word] ?? 'none'
}

/** 记忆分段 → 人话标签（与 cards.js 的 MEMORY_SECTIONS 同源，这里只取标题）。 */
const MEMORY_LABELS = [
  ['确实的事', '确实的事'],
  ['这个项目定下的做法', '这个项目定下的做法'],
  ['大家约好的规矩', '大家约好的规矩'],
  ['踩过的坑', '踩过的坑'],
  ['还没弄完的事', '还没弄完的事'],
]

/**
 * 从度量原文里取「- 名称：值」行。
 * @param {string} text 工具返回原文
 * @returns {{ name: string, value: string }[]}
 */
function parseMetricRows(text) {
  const rows = []
  for (const line of String(text ?? '').split('\n')) {
    const match = /^-\s*([^：:]+)[：:]\s*(.+)$/.exec(line.trim())
    if (match === null) continue
    const name = match[1].trim()
    const value = match[2].trim()
    const known = METRIC_ORDER.find(item => name.startsWith(item))
    if (known !== undefined) rows.push({ name: known, value })
  }
  // 按固定顺序排，内核顺序变了也不会乱
  return METRIC_ORDER
    .map(name => rows.find(row => row.name === name))
    .filter(row => row !== undefined)
}

/**
 * 指标值压成一眼能读的短句：「不可算」/「20%」。
 * @param {string} raw 原始值文本
 */
function shortValue(raw) {
  if (raw.startsWith('不可算')) return '不可算'
  const percent = /^(\d+(?:\.\d+)?%)/.exec(raw)
  if (percent !== null) return percent[1]
  return raw.length > 24 ? `${raw.slice(0, 24)}…` : raw
}

/**
 * 一行指标 → 体检单 tile 的数据。
 *
 * 只从原文提取（百分比、分子/分母、不可算），不做阈值判断：这里不把某个百分比
 * 说成「好」或「差」，也不把「不可算」画成 0%。进度条只映射原文里的百分比本身。
 * @param {{ name: string, value: string }} row parseMetricRows 的一行
 */
export function buildMetricTile(row) {
  const raw = String(row?.value ?? '')
  const unknown = raw.startsWith('不可算')
  const percentMatch = /^(\d+(?:\.\d+)?)%/.exec(raw)
  const parsedPercent = percentMatch !== null ? Number(percentMatch[1]) : NaN
  const percent = !unknown && Number.isFinite(parsedPercent)
    ? Math.max(0, Math.min(100, parsedPercent))
    : null
  const fraction = /分子\s*([^\s/／）)]+)\s*[/／]\s*分母\s*([^\s）)]+)/.exec(raw)
  const paren = /[（(]([^（）()]+)[）)]\s*$/.exec(raw)
  let note = ''
  if (fraction !== null) note = `分子 ${fraction[1]} · 分母 ${fraction[2]}`
  else if (unknown && paren !== null) note = paren[1].trim()
  return {
    name: row?.name ?? '',
    raw,
    unknown,
    display: unknown ? '不可算' : (percentMatch !== null ? percentMatch[0] : shortValue(raw)),
    percent,
    note,
  }
}

/**
 * 从记忆原文里取「- 标题（N 项）」分段下的条目。
 *
 * 除梦笔记的 5 种标签外，还要识别 coderef_operation_memory 的恢复输出
 * `[操作记忆] 环境事实（N 项，确定性扫描）`（issue #29）：卡片那边一直能显示，
 * 侧栏旧解析只认 5 个标签，整段环境事实被丢掉后只剩空态。
 * @param {string} text 工具返回原文
 */
function parseMemorySections(text) {
  const lines = String(text ?? '').split('\n')
  const sections = []
  let current = null
  for (const line of lines) {
    if (/^\[操作记忆\]\s*环境事实（/.test(line.trim())) {
      current = { label: '环境事实', items: [] }
      sections.push(current)
      continue
    }
    const section = MEMORY_LABELS.find(([raw]) => line.startsWith(`- ${raw}（`))
    if (section !== undefined) {
      current = { label: section[1], items: [] }
      sections.push(current)
      continue
    }
    if (current === null) continue
    if (!line.trim().startsWith('-')) continue
    const item = line.replace(/^\s*-\s*/, '').trim()
    if (item.length > 0) current.items.push(item)
  }
  return sections.filter(section => section.items.length > 0)
}

/** 时间戳 → 人话（今天/昨天/日期）。四态卡片与溯源共用同一个（cards.js 的 formatWhen）。 */
const humanTime = formatWhen

/** 一块的标题 + 内容。 */
function section(title, ...children) {
  return h('section', { className: 'coderef-assistant__section' },
    h('div', { className: 'coderef-assistant__section-title' }, title),
    ...children)
}

/**
 * 空态：说明「还没跑过」，而不是显示 0。
 * @param {string} text 说明文案
 * @param {any[]} [actions] 可选的行动按钮（null 会被过滤；一个都没有就只显示文案）
 */
function emptyHint(text, actions = []) {
  const buttons = Array.isArray(actions) ? actions.filter(Boolean) : []
  return h('div', { className: 'coderef-assistant__empty' },
    h('div', { className: 'coderef-assistant__empty-text' }, text),
    buttons.length > 0
      ? h('div', { className: 'coderef-assistant__empty-actions' }, ...buttons)
      : null)
}

/**
 * 项目评估台入口卡（报告页签）：
 * 经成果清单（/plugin/coderef/artifacts）确认 `.coderef/report/html/index.html` 是否真实存在，
 * 存在才给「打开评估台」（走宿主 openFile）；不存在说「还没生成」并可让助理生成；
 * 清单读不到时如实说确认不了（不把读不到说成没生成）。
 * @param {any} props
 */
function EvalConsoleCard({ sessionId, refreshToken, t, onOpen, onAsk }) {
  const [status, setStatus] = useState({ kind: 'loading', path: '', reason: '' })
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      let result
      try {
        result = await fetchArtifacts(undefined, sessionId)
      } catch (error) {
        result = { ok: false, reason: String(error?.message ?? error) }
      }
      if (cancelled) return
      if (result?.ok === true) {
        const path = findEvalConsolePath(result.artifacts)
        setStatus(path.length > 0
          ? { kind: 'ready', path, reason: '' }
          : { kind: 'missing', path: '', reason: '' })
      } else {
        setStatus({ kind: 'unknown', path: '', reason: String(result?.reason ?? '未知原因') })
      }
    }
    void load()
    return () => { cancelled = true }
  }, [sessionId, refreshToken])

  const canOpen = typeof onOpen === 'function'
  const children = [
    h('div', { className: 'coderef-assistant__eval-title' }, t('assistant.evalTitle')),
    h('div', { className: 'coderef-assistant__note' }, t('assistant.evalDesc')),
  ]
  if (status.kind === 'loading') {
    children.push(h('div', { className: 'coderef-assistant__eval-note' }, t('assistant.evalChecking')))
  } else if (status.kind === 'ready') {
    children.push(h('div', { className: 'coderef-assistant__eval-path' }, EVAL_CONSOLE_REL))
    if (canOpen) {
      children.push(h('div', { className: 'coderef-assistant__eval-actions' },
        h('button', {
          type: 'button',
          className: 'coderef-assistant__action',
          'data-action': 'open-eval',
          title: status.path,
          onClick: () => { onOpen(status.path) },
        }, t('assistant.evalOpen'))))
    } else {
      children.push(h('div', { className: 'coderef-assistant__eval-note' }, t('assistant.evalNoHost')))
    }
  } else if (status.kind === 'missing') {
    children.push(h('div', { className: 'coderef-assistant__eval-note' }, t('assistant.evalMissing')))
    if (typeof onAsk === 'function') {
      children.push(h('div', { className: 'coderef-assistant__eval-actions' },
        h('button', {
          type: 'button',
          className: 'coderef-assistant__action',
          'data-action': 'ask-eval',
          onClick: () => { onAsk(t('assistant.evalAskPrompt')) },
        }, t('assistant.evalAsk'))))
    }
  } else {
    children.push(h('div', { className: 'coderef-assistant__eval-note' },
      t('assistant.evalUnknown', { reason: status.reason || '未知原因' })))
    if (canOpen) {
      children.push(h('div', { className: 'coderef-assistant__eval-actions' },
        h('button', {
          type: 'button',
          className: 'coderef-assistant__action',
          'data-action': 'open-eval',
          title: EVAL_CONSOLE_REL,
          onClick: () => { onOpen(EVAL_CONSOLE_REL) },
        }, t('assistant.evalOpen'))))
    }
  }
  return h('div', {
    className: 'coderef-assistant__card coderef-assistant__eval',
    'data-eval': status.kind,
  }, ...children)
}

/**
 * 侧栏正文。
 * @param {any} props slot 注入的 props（含 useAssistant hook、t、sessionId）
 */
export function AssistantBody(props) {
  const { useAssistant, askAssistant } = props
  const t = makeCopy(props.t)
  const snapshot = useAssistant(value => value)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [notice, setNotice] = useState('')
  /** 当前页签：overview / report / artifacts / observations / canvas。 */
  const [activeTab, setActiveTab] = useState('overview')
  /** 四态里哪几行展开了第二层（来源）。 */
  const [openStates, setOpenStates] = useState([])
  /** 第二层里哪几行又展开了第三层（具体条目 / 报告页）。 */
  const [deepStates, setDeepStates] = useState([])

  // 观察只能在挂载后启动一次，绝不能放在渲染期：
  // 启动观察会读写 store（读配对表、落观察），store 一通知就重渲染，
  // 于是「渲染 → 写 store → 通知 → 再渲染」在微任务里自转，内存一路涨到
  // 浏览器被 cgroup 杀掉（真 GUI 实测 anon-rss 7.6GB）。
  // 用 ref 按 sessionId 记忆：宿主即使每次渲染都换一个新的 observe 函数，也只启动一次。
  const observedSession = useRef(null)
  useEffect(() => {
    if (observedSession.current === props.sessionId) return
    observedSession.current = props.sessionId
    if (typeof props.observe === 'function') props.observe()
  }, [props.observe, props.sessionId])
  const observationsFromStream = snapshot?.observations ?? []

  /** 发一条消息给会话；模型调完工具，结果会经卡片写回快照。 */
  async function send(text) {
    const trimmed = String(text ?? '').trim()
    if (trimmed.length === 0 || sending) return
    setSending(true)
    setNotice('')
    let result
    try {
      result = await askAssistant(trimmed)
    } catch (error) {
      result = { ok: false, error: String(error?.message ?? error) }
    }
    setSending(false)
    if (result?.ok) {
      setDraft('')
      setNotice(t('assistant.sent'))
    } else {
      setNotice(t('assistant.sendFailed'))
    }
  }

  /** 没有 askAssistant 回调时不画按钮（安全降级为纯文案）。 */
  const canAsk = typeof askAssistant === 'function'
  /** 空态行动按钮：点击发一句固定中文提示，由模型去调对应工具。 */
  const makeAction = (label, prompt) => (canAsk
    ? h('button', {
        type: 'button',
        className: 'coderef-assistant__action',
        disabled: sending,
        onClick: () => { void send(prompt) },
      }, label)
    : null)

  /** 面板容器：页签切换只改 hidden，不移除 DOM（画布列表的订阅/轮询不必重来）。 */
  const panel = (key, ...children) => h('div', {
    className: 'coderef-assistant__panel',
    role: 'tabpanel',
    id: `coderef-assistant-panel-${key}`,
    'aria-labelledby': `coderef-assistant-tab-${key}`,
    'data-panel': key,
    hidden: activeTab !== key,
  }, ...children)

  const metrics = snapshot?.metrics ?? null
  const gov = snapshot?.gov ?? null
  // 梦优先于操作记忆（与内核 memory_digest 的优先级一致）。
  const memory = snapshot?.dream ?? snapshot?.memory ?? null

  // ── 项目状态（四态卡片）────────────────────────────────────────────────
  // 每态一行：态名 + 状态词 + 一句话结论（= 注入那四行），点开看这句从哪来，
  // 再点开看具体条目。开关状态存在 store（statePrefs）里，刷新/换会话都还在。
  const states = snapshot?.states ?? null
  const hiddenStates = snapshot?.statePrefs?.hidden ?? []
  /** 在数组里加/去一个 key（展开集合都是纯 UI 状态，不进 store）。 */
  const flip = (list, set, key) => {
    set(list.includes(key) ? list.filter(item => item !== key) : [...list, key])
  }
  /** 打开报告页（复用宿主 openResource 通路；失败写进提示，不静默）。 */
  async function openReportPage(path) {
    if (typeof props.openFile !== 'function') {
      setNotice(`打开失败：当前宿主不支持打开文件`)
      return
    }
    try {
      const result = await props.openFile(path)
      if (result !== undefined && result !== null && result.ok === false) {
        setNotice(`打开失败：${result.error ?? '未知原因'}`)
      }
    } catch (error) {
      setNotice(`打开失败：${String(error?.message ?? error)}`)
    }
  }
  let stateSection = null
  /** 四态卡片的解析结果；下面来源区与报告区复用它（与卡片第二层同源，不另解析一遍）。 */
  let stateItems = []
  let stateDetailError = null
  try {
    if (states === null) {
      stateSection = section(t('assistant.states'), emptyHint(t('assistant.noStates')))
    } else {
      const { items, detailError } = buildFourStateItems(states)
      stateItems = items
      stateDetailError = detailError ?? null
      stateSection = section(t('assistant.states'), FourStatesCard({
        t,
        items,
        detailError,
        hidden: hiddenStates,
        open: openStates,
        deep: deepStates,
        onToggleOpen: key => flip(openStates, setOpenStates, key),
        onToggleDeep: key => flip(deepStates, setDeepStates, key),
        // 四态显示开关统一在左侧「CodeRef 配置」页管理，这里不再画开关按钮。
        onOpenPage: openReportPage,
        // 签字入口只由卡片按「模式 + 具体 id」闸门画出；这里只接住点击并翻译成
        // 一次明确的会话请求。原来那个独立按钮读的是 states.governance.pending，
        // 但 governance 是字符串、pending 恒 undefined，等于从来没有按钮。
        onConfirm: async (target) => {
          const result = await invokeGovConfirm(props.askAssistant, target, t)
          if (result !== undefined && result.ok === false) {
            setNotice(result.error ?? t('assistant.confirmFailed'))
          }
        },
      }))
    }
  } catch (error) {
    // 不静默失败：卡片画不出来就画一条看得见的错误，其它 section 照常。
    stateSection = section(t('assistant.states'),
      h('div', { className: 'coderef-assistant__empty is-error' },
        t('assistant.statesBroken', { reason: String(error?.message ?? error) })))
  }

  // 「总览」面板：四态状态卡置顶，其余区块（指标与流程、来源）在下面按序追加。
  const overviewPanel = (...blocks) => panel('overview', stateSection, ...blocks)

  // ── 这个项目现在怎么样：体检单式指标块 + 流程与意图 ───────────────────────
  const metricRows = metrics !== null && metrics.text ? parseMetricRows(metrics.text) : []
  const metricTiles = metricRows.map(row => buildMetricTile(row))
  const checkupActions = [makeAction(t('assistant.actionCheckup'), t('assistant.actionCheckupPrompt'))]

  const flowNodes = []
  if (states !== null) {
    // 流程与意图：一行一条，避免侧栏被撑长。四态本体已上移到「项目状态」卡片，
    // 这里只留不属于四态的链状态（探查链/资产链/专项改造/意图守卫）。
    // 专项改造行（含签字按钮）走 cards.js 的纯渲染函数：不看治理 confirm 配置，
    // 真有待签阶段、且会话能发消息才画；点击只发明确 prompt，Client 不直连工具。
    if (states.probe) flowNodes.push(h('div', { className: 'coderef-assistant__flow' }, `七步检查：${states.probe}`))
    const retrofitRow = buildRetrofitFlow(states, { askAssistant, t, setNotice })
    if (retrofitRow) flowNodes.push(retrofitRow)
    if (states.asset) flowNodes.push(h('div', { className: 'coderef-assistant__flow' }, `资产沉淀：${states.asset}`))
    if (states.intentGuard) flowNodes.push(h('div', { className: 'coderef-assistant__flow' }, states.intentGuard))
  }

  const overview = []
  if (metricTiles.length > 0) {
    overview.push(h('div', { className: 'coderef-assistant__tiles' },
      ...metricTiles.map(tile => h('div', {
        className: 'coderef-assistant__tile',
        'data-tone': tile.unknown ? 'unknown' : 'measured',
        'data-metric': tile.name,
        title: tile.raw,
      },
      h('div', { className: 'coderef-assistant__tile-name' }, tile.name),
      h('div', { className: 'coderef-assistant__tile-value' }, tile.display),
      h('div', { className: 'coderef-assistant__tile-track', 'aria-hidden': 'true' },
        h('span', {
          className: 'coderef-assistant__tile-fill',
          style: { width: `${tile.percent ?? 0}%` },
        })),
      tile.note.length > 0 ? h('div', { className: 'coderef-assistant__tile-meta' }, tile.note) : null))))
    const unknownTiles = metricTiles.filter(tile => tile.unknown)
    if (unknownTiles.length > 0) {
      overview.push(h('p', { className: 'coderef-assistant__note' }, t('assistant.unknownNote')))
    }
    // 原始度量文本可折叠查看，不把长文平铺在总览里。
    overview.push(h('details', { className: 'coderef-assistant__fold' },
      h('summary', null, t('assistant.metricsRaw')),
      h('pre', { className: 'coderef-assistant__pre' }, metrics.text)))
  } else if (metrics !== null && metrics.text) {
    overview.push(emptyHint(t('assistant.metricsUnparsed'), checkupActions))
  }
  if (flowNodes.length > 0) {
    overview.push(h('div', { className: 'coderef-assistant__flow-list' }, ...flowNodes))
  }
  // 兜底空态：前面的流程行与度量结果都没产出内容时（包括四态已注入、但既没有
  // 流程行也没跑过度量这一支），必须显式说「还没跑过」。以前只补了 states===null
  // 那一支，导致 states!==null 时 section 只剩一个标题和空白正文。
  if (overview.length === 0) overview.push(emptyHint(t('assistant.noMetrics'), checkupActions))

  // ── 梦注意到了什么（观察）────────────────────────────────────────────────
  const observationActions = [
    makeAction(t('assistant.actionDream'), t('assistant.actionDreamPrompt')),
    makeAction(t('assistant.actionMemory'), t('assistant.fetchMemoryPrompt')),
  ]
  const observations = []
  if (observationsFromStream.length > 0) {
    // 自然积累的观察：按时间倒序，最新的在最上面。
    const ordered = [...observationsFromStream].reverse()
    for (const item of ordered) {
      observations.push(h('div', { className: 'coderef-assistant__item' },
        h('span', { className: 'coderef-assistant__badge' }, item.label),
        h('span', { className: 'coderef-assistant__who' }, item.role === 'you' ? '你' : item.role === 'assistant' ? '助理' : '工具'),
        h('span', { className: 'coderef-assistant__text' }, item.text)))
    }
  } else if (memory !== null && memory.text) {
    const sections = parseMemorySections(memory.text)
    if (sections.length === 0) {
      observations.push(emptyHint(t('assistant.noObservations'), observationActions))
    } else {
      for (const item of sections) {
        // 环境事实是确定性扫描的短清单（如 git/python/node 各一条），完整展示；
        // 梦笔记仍按原密度最多列 4 条（issue #29 要求 recover 的 6 条事实都能看到）。
        const isEnvFact = item.label === '环境事实'
        const shown = isEnvFact ? item.items : item.items.slice(0, 4)
        observations.push(h('div', { className: 'coderef-assistant__group' },
          h('div', { className: 'coderef-assistant__group-title' },
            item.label,
            // 环境事实是确定性扫描，标「确定性扫描」；梦/他人观察才标「还没核实」。
            h('span', {
              className: 'coderef-assistant__tag',
              'data-tag': isEnvFact ? 'deterministic' : 'unverified',
            }, isEnvFact ? t('assistant.envFactTag') : t('assistant.observeTag'))),
          ...shown.map(text => h('div', { className: 'coderef-assistant__item' }, text))))
      }
    }
  } else {
    // 没有对话观察、也没有梦/记忆工具结果：如实说自动梦默认关闭、要手动触发，
    // 不假装后台正在定时整理（详见 COPIES 里 assistant.dreamStandingBy 的说明）。
    observations.push(emptyHint(t('assistant.dreamStandingBy'), observationActions))
  }

  // ── 这些数字从哪来（来源与四态注入）──────────────────────────────────────
  const provenance = []
  const stamps = [metrics, gov, memory].filter(Boolean)
  // 来源不只三类工具结果：Host 每轮注入的四态（snapshot.states）同样是上方数字的来源。
  // 漏算它就会出现「上面四态明明有数，下面却说还没有可以追溯的记录」。
  if (states === null && stamps.length === 0) {
    provenance.push(emptyHint(t('assistant.noEvidence')))
  } else {
    const evidenceItems = []
    if (states !== null) {
      // 注入时间：store 写 states 时落的 at，与四态卡片第二层的「收到时间」同一个值；拿不到就不画。
      const seenAt = humanTime(states.at)
      // 统计范围：只取 stateDetail 里真正带了的 scope（与四态卡片第二层同源），缺字段就不写。
      const scopes = stateItems
        .map(item => item.facts.find(fact => fact.label === '统计范围')?.value ?? '')
        .filter(value => value.length > 0)
      // 四态摘要：直接来自注入解析出来的四行，不另编结论。
      const summaryChips = stateItems.length > 0
        ? h('div', { className: 'coderef-assistant__state-chips' },
            ...stateItems.map(item => h('span', {
              className: 'coderef-assistant__chip',
              'data-tone': item.injected ? statusTone(item.statusWord) : 'unknown',
              'data-state': item.key,
            }, `${item.label} · ${item.injected ? (item.statusWord || t('assistant.stateInjected')) : t('assistant.stateNotInjected')}`)))
        : null
      evidenceItems.push(h('div', { className: 'coderef-assistant__prov-item' },
        h('div', { className: 'coderef-assistant__evidence' }, t('assistant.evidenceStates')),
        seenAt.length > 0
          ? h('div', { className: 'coderef-assistant__stamp' }, t('assistant.statesSeenAt', { at: seenAt }))
          : null,
        scopes.length > 0
          ? h('div', { className: 'coderef-assistant__stamp' }, t('assistant.statesScope', { scope: scopes.join('；') }))
          : null,
        summaryChips !== null
          ? h('div', { className: 'coderef-assistant__stamp' },
              h('span', { className: 'coderef-assistant__stamp-label' }, t('assistant.statesSummary')),
              summaryChips)
          : null))
    }
    if (metrics !== null) {
      evidenceItems.push(h('div', { className: 'coderef-assistant__prov-item' },
        h('div', { className: 'coderef-assistant__evidence' }, t('assistant.evidenceMetrics'))))
    }
    if (gov !== null) {
      evidenceItems.push(h('div', { className: 'coderef-assistant__prov-item' },
        h('div', { className: 'coderef-assistant__evidence' }, t('assistant.evidenceGov'))))
    }
    if (memory !== null) {
      evidenceItems.push(h('div', { className: 'coderef-assistant__prov-item' },
        h('div', { className: 'coderef-assistant__evidence' }, t('assistant.evidenceMemory'))))
    }
    provenance.push(h('div', { className: 'coderef-assistant__card coderef-assistant__prov' },
      ...evidenceItems,
      h('div', { className: 'coderef-assistant__stamp coderef-assistant__prov-updated' },
        t('assistant.lastUpdate', { at: humanTime(snapshot.at) }))))
  }

  // ── 画布页签 ─────────────────────────────────────────────────────────────
  // 画布列表放在独立页签：四态与指标不被挤掉，画布仍是「这个项目生成过什么」的
  // 常驻入口，不依赖对话里那张可能被折叠的工具卡。空态按钮复用 askAssistant。
  const canvasSection = section(t('canvasList.title'), CanvasList({
    sessionId: props.sessionId,
    openFile: props.openFile,
    t: props.t,
    // 快照变了就重读一次：工具调用结束会写 store，列表因此不需要手动刷新也能更新。
    refreshToken: snapshot?.at ?? 0,
    onAsk: canAsk ? (prompt) => { void send(prompt) } : undefined,
  }))

  // ── 成果页签 ─────────────────────────────────────────────────────────────
  // 真实产物清单（人话报告 / 审计 findings / Wiki / 画布 / 知识图谱 / 操作记忆 / 意图规则 /
  // 治理台账）：只列 Host 只读接口真实返回的条目，不编造；页底带「边界说明」卡。
  // openFile / askAssistant / onSwitchTab 都在 AssistantBody 这一层接通：
  // 切页签回调只认已知页签（合同里主要是切到画布）。
  const artifactsSection = section(t('artifacts.title'), ArtifactsTab({
    sessionId: props.sessionId,
    openFile: props.openFile,
    askAssistant: canAsk ? askAssistant : undefined,
    onSwitchTab: (target) => {
      if (['overview', 'report', 'artifacts', 'observations', 'canvas'].includes(target)) {
        setActiveTab(target)
      }
    },
    refreshToken: snapshot?.at ?? 0,
  }))

  // 「这个项目现在怎么样」区块与流程行（必须放在画布接线之后，页签只是外层容器）。
  const overviewSection = section(t('assistant.overview'), ...overview)
  const observationsSection = section(t('assistant.observations'), ...observations)
  const provenanceSection = section(t('assistant.provenance'), ...provenance)

  // ── 报告页签：四态报告卡 + 流程状态与入口 + 体检结果原文 ─────────────────
  function reportCard(item) {
    const tone = item.injected ? statusTone(item.statusWord) : 'empty'
    // 「来源」每张卡都一样，卡头已经说明了是系统注入；只留更具体的口径字段。
    const facts = item.facts.filter(fact => fact.label !== '来源')
    const needsHuman = item.confirmMode === 'review' || item.confirmMode === 'strict'
    const canConfirm = item.key === 'governance' && needsHuman
      && item.signable.length > 0 && canAsk && item.injected
    const canOpenPage = item.page.length > 0 && typeof props.openFile === 'function'
    const shownEntries = item.entries.slice(0, FOUR_STATE_ENTRY_LIMIT)
    const restEntries = item.entries.length - shownEntries.length
    const actions = []
    if (canOpenPage) {
      actions.push(h('button', {
        type: 'button',
        key: 'page',
        className: 'coderef-assistant__action is-secondary',
        onClick: () => { void openReportPage(item.page) },
      }, t('assistant.reportOpenPage')))
    }
    if (canConfirm) {
      actions.push(h('button', {
        type: 'button',
        key: 'confirm',
        className: 'coderef-states__confirm',
        title: t('states.confirmItem', { title: item.signable[0].title || item.signable[0].id }),
        onClick: async () => {
          const result = await invokeGovConfirm(props.askAssistant, item.signable[0], t)
          if (result !== undefined && result !== null && result.ok === false) {
            setNotice(result.error ?? t('assistant.confirmFailed'))
          }
        },
      }, t('states.confirmItem', { title: item.signable[0].title || item.signable[0].id })))
    }
    return h('div', {
      className: 'coderef-assistant__report-card',
      key: item.key,
      'data-key': item.key,
      'data-tone': tone,
    },
    h('div', { className: 'coderef-assistant__report-head' },
      h('span', { className: 'coderef-assistant__report-name' }, item.label),
      item.injected
        ? (item.statusWord.length > 0
            ? h('span', { className: `coderef-states__word is-${tone}` }, item.statusWord)
            : null)
        : h('span', { className: 'coderef-assistant__tag' }, t('assistant.stateNotInjected'))),
    h('div', { className: 'coderef-assistant__report-summary' },
      item.injected ? item.summary : t('assistant.reportNotInjected')),
    facts.length > 0
      ? h('div', { className: 'coderef-assistant__report-facts' },
          ...facts.map(fact => h('span', { className: 'coderef-assistant__fact-chip' },
            h('b', null, fact.label),
            fact.value)))
      : null,
    item.factsNote.length > 0
      ? h('p', { className: 'coderef-assistant__note' }, item.factsNote)
      : null,
    shownEntries.length > 0
      ? h('div', { className: 'coderef-assistant__report-entries' },
          h('div', { className: 'coderef-assistant__report-subtitle' },
            t('assistant.reportEntries', { count: item.entries.length })),
          ...shownEntries.map(text => h('div', { className: 'coderef-assistant__report-entry' }, text)),
          restEntries > 0
            ? h('div', { className: 'coderef-assistant__note' }, t('states.entriesMore', { count: restEntries }))
            : null)
      : null,
    actions.length > 0
      ? h('div', { className: 'coderef-assistant__report-actions' }, ...actions)
      : null)
  }

  const reportBlocks = []
  if (stateDetailError !== null && states !== null) {
    reportBlocks.push(h('div', { className: 'coderef-assistant__empty is-error' }, stateDetailError))
  }
  if (states !== null) {
    for (const item of stateItems) reportBlocks.push(reportCard(item))
  } else {
    reportBlocks.push(emptyHint(t('assistant.reportEmpty'),
      [makeAction(t('assistant.actionReport'), t('assistant.actionReportPrompt'))]))
  }
  reportBlocks.push(h(EvalConsoleCard, {
    key: 'eval-console',
    sessionId: props.sessionId,
    refreshToken: snapshot?.at ?? 0,
    t,
    onOpen: typeof props.openFile === 'function' ? (path) => { void openReportPage(path) } : undefined,
    onAsk: canAsk ? (prompt) => { void send(prompt) } : undefined,
  }))
  if (flowNodes.length > 0) {
    reportBlocks.push(h('div', { className: 'coderef-assistant__card' },
      h('div', { className: 'coderef-assistant__sub-title' }, t('assistant.reportFlowTitle')),
      h('div', { className: 'coderef-assistant__flow-list' }, ...flowNodes)))
  }
  const govText = gov !== null && typeof gov.text === 'string' ? gov.text : ''
  if (govText.length > 0) {
    reportBlocks.push(h('div', { className: 'coderef-assistant__card coderef-assistant__report-card', 'data-key': 'gov' },
      h('div', { className: 'coderef-assistant__report-head' },
        h('span', { className: 'coderef-assistant__report-name' }, t('assistant.reportGovTitle')),
        h('span', { className: 'coderef-assistant__tag' }, gov.isError ? t('assistant.tagFailed') : t('assistant.tagResult'))),
      h('details', { className: 'coderef-assistant__fold' },
        h('summary', null, t('assistant.reportRaw')),
        h('pre', { className: 'coderef-assistant__pre' }, govText))))
  }
  const reportSection = section(t('assistant.reportTitle'), ...reportBlocks)

  // ── 页签导航与页签定义 ───────────────────────────────────────────────────
  const tabDefs = [
    { key: 'overview', label: t('assistant.tabOverview') },
    { key: 'report', label: t('assistant.tabReport') },
    { key: 'artifacts', label: t('assistant.tabArtifacts') },
    { key: 'observations', label: t('assistant.tabObservations') },
    { key: 'canvas', label: t('canvasList.title') },
  ]
  const tabBar = h('div', {
    className: 'coderef-assistant__tabs',
    role: 'tablist',
    'aria-label': t('assistant.tabList'),
  },
  ...tabDefs.map(item => h('button', {
    type: 'button',
    key: item.key,
    id: `coderef-assistant-tab-${item.key}`,
    role: 'tab',
    'data-tab': item.key,
    className: activeTab === item.key ? 'coderef-assistant__tab is-active' : 'coderef-assistant__tab',
    'aria-selected': activeTab === item.key,
    'aria-controls': `coderef-assistant-panel-${item.key}`,
    onClick: () => setActiveTab(item.key),
  }, item.label)))

  const composer = h('div', { className: 'coderef-assistant__composer' },
    h('input', {
      className: 'coderef-assistant__input',
      type: 'text',
      value: draft,
      placeholder: t('assistant.placeholder'),
      disabled: sending,
      onChange: event => setDraft(event.target.value),
      onKeyDown: event => { if (event.key === 'Enter') void send(draft) },
    }),
    h('button', {
      type: 'button',
      className: 'coderef-assistant__send',
      disabled: sending || draft.trim().length === 0,
      onClick: () => { void send(draft) },
    }, sending ? t('assistant.sending') : t('assistant.send')),
    notice.length > 0 ? h('div', { className: 'coderef-assistant__notice' }, notice) : null)

  return h('div', { className: 'coderef-assistant' },
    tabBar,
    h('div', { className: 'coderef-assistant__panels' },
      overviewPanel(overviewSection, provenanceSection),
      panel('report', reportSection),
      panel('artifacts', artifactsSection),
      panel('observations', observationsSection),
      panel('canvas', canvasSection)),
    composer)
}

/** 侧栏标签标题。 */
export function AssistantTitle(props) {
  return h('span', { className: 'coderef-assistant__tab-title' }, makeCopy(props.t)('assistant.title'))
}

/**
 * 开始页入口：一个可点的卡片，点了打开助理标签。
 * @param {any} props slot 注入的 props（含 openTab、t）
 */
export function AssistantGuide(props) {
  const { openTab } = props
  const t = makeCopy(props.t)
  return h('button', {
    type: 'button',
    className: 'coderef-assistant__guide',
    onClick: () => { if (typeof openTab === 'function') openTab(SIDEBAR.TAB_KIND, {}) },
  },
  h('div', { className: 'coderef-assistant__guide-title' }, t('assistant.title')),
  h('div', { className: 'coderef-assistant__guide-desc' }, t('assistant.guideDesc')))
}
