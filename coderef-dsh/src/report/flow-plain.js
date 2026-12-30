/**
 * 流程调度汇报（人话版）。
 *
 * 纯函数：只吃各条流程的 status 快照，吐一段 Markdown。
 * 不读盘、不调工具、不碰内核；数字全部来自输入，未启动一律写「还没开始」，
 * 走完写「已走完」，绝不把内部字段名漏进给人看的文字里。
 *
 * 输入形状（chains）：
 *   probe / retrofit / asset：status(sessionId) 的返回（可为 null）
 *   governance：stageMachine.summary(sessionId) 的一行文本，或 null
 *   resident：resident.status() 的返回，或 null
 */

export const CHAIN_PLAIN = Object.freeze({
  probe: Object.freeze({ name: '改动前的七步检查', order: 1 }),
  retrofit: Object.freeze({ name: '存量改造（反推需求）', order: 2 }),
  asset: Object.freeze({ name: '可复用设计沉淀', order: 3 }),
  governance: Object.freeze({ name: '整体治理五阶段', order: 4 }),
  resident: Object.freeze({ name: '后台自动检查', order: 5 }),
})

/** 各链阶段标题；顺序即展示顺序，用于算「还要做哪些」。 */
const STAGE_TITLES = Object.freeze({
  probe: Object.freeze(['变更触发', '策略路由', '增量探查', '确定性核验', '变更防护', '降噪', '登记/升级']),
  retrofit: Object.freeze(['反推原始需求', '对照做成了什么', '持续推导', '形成结论']),
  asset: Object.freeze(['识别', '确认', '登记', '固化', '补全', '解读']),
  governance: Object.freeze(['捋管线', '定标', '照管线治理', '验通推进', '周期体检']),
})

/** 还没开始时，一句话说明什么时候会用上。 */
const WHEN_USED = Object.freeze({
  probe: '改代码之前会自动提醒走这条链',
  retrofit: '需要给存量代码补需求说明时会用上',
  asset: '发现值得复用的设计、要沉淀下来时会用上',
  governance: '要系统地治理一批问题时才会启动',
  resident: '代码有改动后会自动在后台检查，不用手动叫',
})

const ORDER = Object.freeze(['probe', 'retrofit', 'asset', 'governance', 'resident'])

/** @param {any} value */
function isRecord(value) {
  return value !== null && typeof value === 'object'
}

/**
 * 转成一个非负整数；非法、空、负数都返回 null，绝不臆造成 0。
 * @param {any} value
 * @returns {number | null}
 */
function toCount(value) {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null
}

/** 表格单元格：抹平换行、竖线，避免撑破 Markdown 表格。 */
function cell(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '｜').trim()
}

/** 去掉阶段机自带的前缀，只留进度本身。 */
function stripPrefix(text) {
  return String(text ?? '').replace(/^治理进度[:：]\s*/, '').trim()
}

/**
 * 读一条「按步骤推进」的流程（probe / retrofit / asset）。
 * @param {string} key
 * @param {any} raw
 */
function readStepChain(key, raw) {
  const titles = STAGE_TITLES[key] ?? []
  const known = titles.length > 0 ? titles.length : null
  const total = toCount(raw?.stepsTotal)
    ?? (Array.isArray(raw?.stages) ? raw.stages.length : null)
    ?? known
  let done = toCount(raw?.stepsCompleted)
  if (done === null) done = toCount(raw?.position?.index)
  if (done !== null && total !== null && done > total) done = total
  const complete = raw?.complete === true
  const started = complete || (done !== null && done > 0)
  const awaiting = raw?.position?.awaitingConfirmation === true

  if (!started) {
    return {
      state: 'not-started',
      done: null,
      total,
      position: '还没开始',
      status: '还没开始',
      next: WHEN_USED[key],
      awaiting,
    }
  }

  if (complete) {
    return {
      state: 'done',
      done,
      total,
      position: total !== null ? `全部 ${total} 步走完` : '已走完',
      status: '已走完',
      next: '已经走完，不用再推',
      awaiting,
    }
  }

  const shownDone = done ?? 0
  const summary = typeof raw?.summary === 'string' ? stripPrefix(raw.summary) : ''
  const position = total !== null
    ? `第 ${shownDone} 步 / 共 ${total} 步`
    : (summary.length > 0 ? summary : '正在推进')
  const remaining = titles.slice(shownDone)
  return {
    state: 'in-progress',
    done: shownDone,
    total,
    position,
    status: awaiting ? '进行中（待确认）' : '进行中',
    next: remaining.length > 0 ? `还要做：${remaining.join('、')}` : '收尾即可',
    awaiting,
  }
}

/**
 * 治理链只拿到一行 summary 文本。
 * @param {any} raw
 */
function readGovernance(raw) {
  const total = STAGE_TITLES.governance.length
  if (typeof raw !== 'string' || raw.trim() === '') {
    return {
      state: 'not-started',
      done: null,
      total,
      position: '还没开始',
      status: '还没开始',
      next: WHEN_USED.governance,
      awaiting: false,
    }
  }
  const text = stripPrefix(raw)
  const awaiting = /待确认/.test(text)
  return {
    state: 'in-progress',
    done: null,
    total,
    position: text.length > 0 ? text : '正在推进',
    status: awaiting ? '进行中（待确认）' : '进行中',
    next: '按治理阶段继续推进，卡在确认的先请人拍板',
    awaiting,
  }
}

/**
 * 常驻链是后台线程，状态含义与阶段链不同。
 * @param {any} raw
 */
function readResident(raw) {
  if (!isRecord(raw)) {
    return {
      state: 'not-started',
      done: null,
      total: null,
      position: '还没开始',
      status: '还没开始',
      next: WHEN_USED.resident,
      awaiting: false,
    }
  }
  const runs = toCount(raw.runs) ?? 0
  const last = isRecord(raw.last) ? raw.last : null
  const running = raw.checking === true

  if (runs === 0 && last === null) {
    return {
      state: 'not-started',
      done: null,
      total: null,
      position: '还没开始',
      status: '还没开始',
      next: WHEN_USED.resident,
      awaiting: false,
    }
  }

  const verdict = last !== null && typeof last.verdict === 'string' ? last.verdict.trim() : ''

  if (running) {
    return {
      state: 'in-progress',
      done: null,
      total: null,
      position: '正在后台检查…',
      status: '进行中',
      next: '等这一轮检查出结果',
      awaiting: false,
    }
  }

  const position = verdict.length > 0
    ? `已自动检查 ${runs} 轮，最近一次：${verdict}`
    : `已自动检查 ${runs} 轮`
  return {
    state: 'watching',
    done: null,
    total: null,
    position,
    status: '在后台待命',
    next: '下次代码有改动会自动再检查',
    awaiting: false,
  }
}

/** 卡住时的一句话说明。 */
function stuckDetail(row) {
  if (row.key === 'governance') return row.position
  if (row.key === 'resident') return '正在后台检查，等待结果'
  if (typeof row.done === 'number' && typeof row.total === 'number') {
    const remaining = STAGE_TITLES[row.key]?.slice(row.done) ?? []
    const left = row.total - row.done
    const tail = remaining.length > 0 ? `（${remaining.join('、')}）` : ''
    return `停在第 ${row.done} 步，还差 ${left} 步${tail}`
  }
  return row.position
}

/**
 * 渲染整份流程调度汇报。
 *
 * @param {any} [chains]
 * @param {any} [meta] 预留（如附带 sessionId / 时间），不进入正文，避免泄漏内部字段
 * @returns {string} Markdown
 */
export function renderFlowReport(chains = {}, meta = {}) {
  void meta
  const input = isRecord(chains) ? chains : {}

  const rows = ORDER.map((key) => {
    const raw = input[key]
    let info
    if (key === 'governance') info = readGovernance(raw)
    else if (key === 'resident') info = readResident(raw)
    else info = readStepChain(key, raw)
    return { key, name: CHAIN_PLAIN[key].name, order: CHAIN_PLAIN[key].order, ...info }
  }).sort((a, b) => a.order - b.order)

  const running = rows.filter(row => row.state === 'in-progress' || row.state === 'watching').length
  const notStarted = rows.filter(row => row.state === 'not-started').length
  const done = rows.filter(row => row.state === 'done').length

  let overview = `现在有 ${running} 条流程正在跑，${notStarted} 条还没开始`
  if (done > 0) overview += `，${done} 条已经走完`
  overview += '。'

  // 尚未开始的流程没有项目数据，只收敛成一行带过；只有真的跑过/走完的流程才进表格。
  const started = rows.filter(row => row.state !== 'not-started')
  const pending = rows.filter(row => row.state === 'not-started')
  const statusParts = []
  if (started.length > 0) {
    statusParts.push([
      '| 流程 | 现在到哪了 | 状态 | 下一步 |',
      '|---|---|---|---|',
      ...started.map(row => `| ${cell(row.name)} | ${cell(row.position)} | ${cell(row.status)} | ${cell(row.next)} |`),
    ].join('\n'))
  }
  if (pending.length > 0) {
    const names = pending.map(row => `${row.name}（${row.next}）`).join('；')
    statusParts.push(`还没开始（${pending.length} 条）：${names}。`)
  }
  const statusBody = statusParts.join('\n\n')

  const stuck = rows.filter(row => row.state === 'in-progress')
  const stuckBody = stuck.length > 0
    ? stuck.map(row => `- ${row.name}：${stuckDetail(row)}`).join('\n')
    : '没有卡住的流程'

  const focus = rows.find(row => row.state === 'in-progress')
  let advice
  if (focus !== undefined) {
    if (typeof focus.done === 'number' && typeof focus.total === 'number' && focus.total > focus.done) {
      advice = `建议先推进「${focus.name}」：它已经走到第 ${focus.done} 步，还差 ${focus.total - focus.done} 步，继续做完比新开一条更省事。`
    } else {
      advice = `建议先推进「${focus.name}」：${focus.position}，已经开跑，优先收口。`
    }
  } else {
    const first = rows.find(row => row.state === 'not-started')
    if (first !== undefined) {
      advice = `建议从「${first.name}」开始：${WHEN_USED[first.key]}。`
    } else {
      advice = '所有流程都已走完，暂无要推进的，保持现状即可。'
    }
  }

  return [
    '# 流程调度汇报（给不懂代码的人看）',
    '',
    '## 现在在跑什么',
    overview,
    '',
    '## 各条流程的状态',
    statusBody,
    '',
    '## 卡在哪',
    stuckBody,
    '',
    '## 下一步建议',
    advice,
    '',
  ].join('\n')
}
