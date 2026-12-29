/**
 * 常驻侧边助理（M1）：右侧栏一个标签页，跨对话常驻。
 *
 * 三块内容，全部来自「当前会话里最近一次跑过的 coderef 工具」：
 *   1. 项目概览 —— 四个本名指标（不可算就说不可算，不写 0%）
 *   2. 我注意到的 —— 梦 AI 记录的约定/坑/还没弄完的事，逐条标「还没核实」
 *   3. 这些数字从哪来 —— 什么时候跑过哪次度量（可点开看原文）
 *
 * 数据来自 ./store.js（卡片渲染时写入），不新建 Remote 桥。
 * 纪律：没有数据就说「还没跑过」，不编、不补默认值、不把观察写成事实。
 */
import {
  h, FourStatesCard, buildFourStateItems, buildRetrofitFlow,
  formatWhen, invokeGovConfirm,
} from './cards.js'
import { SIDEBAR, useEffect, useRef, useState } from '../harness-api.js'
import { CanvasList } from './canvas-list.js'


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
  'assistant.evidenceMetrics': '从最近一次度量结果来的',
  'assistant.evidenceGov': '从最近一次项目体检结果来的',
  'assistant.evidenceMemory': '从项目记忆里取回来的',
  // 四态是 Host 每轮注入的，不是本会话的工具结果；来源区也要单列这一类。
  'assistant.evidenceStates': '从系统每轮注入的四态来的（Host 注入，不是工具结果）',
  'assistant.statesSeenAt': '四态收到时间：{at}',
  'assistant.statesScope': '四态统计范围：{scope}',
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

/** 空态：说明「还没跑过」，而不是显示 0。 */
function emptyHint(text) {
  return h('div', { className: 'coderef-assistant__empty' }, text)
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
  let stateSection = null
  /** 四态卡片的解析结果；下面来源区复用它取「统计范围」（与卡片第二层同源，不另解析一遍）。 */
  let stateItems = []
  try {
    if (states === null) {
      stateSection = section(t('assistant.states'), emptyHint(t('assistant.noStates')))
    } else {
      const { items, detailError } = buildFourStateItems(states)
      stateItems = items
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
        onOpenPage: async (path) => {
          const result = await props.openFile?.(path)
          if (result !== undefined && result.ok === false) {
            setNotice(`打开失败：${result.error ?? '未知原因'}`)
          }
        },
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

  const overview = []
  if (states !== null) {
    // 流程与意图：一行一条，避免侧栏被撑长。四态本体已上移到「项目状态」卡片，
    // 这里只留不属于四态的链状态（探查链/资产链/专项改造/意图守卫）。
    // 专项改造行（含签字按钮）走 cards.js 的纯渲染函数：不看治理 confirm 配置，
    // 真有待签阶段、且会话能发消息才画；点击只发明确 prompt，Client 不直连工具。
    const flow = [
      states.probe && h('div', { className: 'coderef-assistant__flow' }, `七步检查：${states.probe}`),
      buildRetrofitFlow(states, { askAssistant, t, setNotice }),
      states.asset && h('div', { className: 'coderef-assistant__flow' }, `资产沉淀：${states.asset}`),
      states.intentGuard && h('div', { className: 'coderef-assistant__flow' }, states.intentGuard),
    ].filter(Boolean)
    for (const node of flow) overview.push(node)
  }
  if (metrics !== null && metrics.text) {
    const rows = parseMetricRows(metrics.text)
    if (rows.length > 0) {
      overview.push(h('div', { className: 'coderef-assistant__metrics' },
        ...rows.map(row => h('div', { className: 'coderef-assistant__metric' },
          h('span', { className: 'coderef-assistant__metric-name' }, row.name),
          h('span', {
            className: row.value.startsWith('不可算')
              ? 'coderef-assistant__metric-value is-unknown'
              : 'coderef-assistant__metric-value',
          }, shortValue(row.value)),
        ))))
      const unknown = rows.filter(row => row.value.startsWith('不可算'))
      if (unknown.length > 0) {
        overview.push(h('p', { className: 'coderef-assistant__note' },
          t('assistant.unknownNote')))
      }
    } else {
      overview.push(emptyHint(t('assistant.metricsUnparsed')))
    }
  }
  // 兜底空态：前面的流程行与度量结果都没产出内容时（包括四态已注入、但既没有
  // 流程行也没跑过度量这一支），必须显式说「还没跑过」。以前只补了 states===null
  // 那一支，导致 states!==null 时 section 只剩一个标题和空白正文。
  if (overview.length === 0) overview.push(emptyHint(t('assistant.noMetrics')))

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
      observations.push(emptyHint(t('assistant.noObservations')))
    } else {
      for (const item of sections) {
        // 环境事实是确定性扫描的短清单（如 git/python/node 各一条），完整展示；
        // 梦笔记仍按原密度最多列 4 条（issue #29 要求 recover 的 6 条事实都能看到）。
        const shown = item.label === '环境事实' ? item.items : item.items.slice(0, 4)
        observations.push(h('div', { className: 'coderef-assistant__group' },
          h('div', { className: 'coderef-assistant__group-title' },
            item.label,
            h('span', { className: 'coderef-assistant__tag' }, t('assistant.observeTag'))),
          ...shown.map(text => h('div', { className: 'coderef-assistant__item' }, text))))
      }
    }
  } else {
    // 没有对话观察、也没有梦/记忆工具结果：如实说自动梦默认关闭、要手动触发，
    // 不假装后台正在定时整理（详见 COPIES 里 assistant.dreamStandingBy 的说明）。
    observations.push(emptyHint(t('assistant.dreamStandingBy')))
  }

  const provenance = []
  const stamps = [metrics, gov, memory].filter(Boolean)
  // 来源不只三类工具结果：Host 每轮注入的四态（snapshot.states）同样是上方数字的来源。
  // 漏算它就会出现「上面四态明明有数，下面却说还没有可以追溯的记录」。
  if (states === null && stamps.length === 0) {
    provenance.push(emptyHint(t('assistant.noEvidence')))
  } else {
    if (states !== null) {
      provenance.push(h('div', { className: 'coderef-assistant__evidence' }, t('assistant.evidenceStates')))
      // 注入时间：store 写 states 时落的 at，与四态卡片第二层的「收到时间」同一个值；拿不到就不画。
      const seenAt = humanTime(states.at)
      if (seenAt.length > 0) {
        provenance.push(h('div', { className: 'coderef-assistant__stamp' },
          t('assistant.statesSeenAt', { at: seenAt })))
      }
      // 统计范围：只取 stateDetail 里真正带了的 scope（与四态卡片第二层同源），缺字段就不写。
      const scopes = stateItems
        .map(item => item.facts.find(fact => fact.label === '统计范围')?.value ?? '')
        .filter(value => value.length > 0)
      if (scopes.length > 0) {
        provenance.push(h('div', { className: 'coderef-assistant__stamp' },
          t('assistant.statesScope', { scope: scopes.join('；') })))
      }
    }
    if (metrics !== null) provenance.push(h('div', { className: 'coderef-assistant__evidence' }, t('assistant.evidenceMetrics')))
    if (gov !== null) provenance.push(h('div', { className: 'coderef-assistant__evidence' }, t('assistant.evidenceGov')))
    if (memory !== null) provenance.push(h('div', { className: 'coderef-assistant__evidence' }, t('assistant.evidenceMemory')))
    provenance.push(h('div', { className: 'coderef-assistant__stamp' },
      t('assistant.lastUpdate', { at: humanTime(snapshot.at) })))
  }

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
    stateSection,
    // 画布列表放在四态之后：四态四行不被挤掉，画布是「这个项目生成过什么」的常驻入口，
    // 不依赖对话里那张可能被折叠的工具卡。
    section(t('canvasList.title'), CanvasList({
      sessionId: props.sessionId,
      openFile: props.openFile,
      t: props.t,
      // 快照变了就重读一次：工具调用结束会写 store，列表因此不需要手动刷新也能更新。
      refreshToken: snapshot?.at ?? 0,
    })),
    section(t('assistant.overview'), ...overview),
    section(t('assistant.observations'), ...observations),
    section(t('assistant.provenance'), ...provenance),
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
