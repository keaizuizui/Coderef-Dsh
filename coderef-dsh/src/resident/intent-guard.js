/**
 * 意图守卫：让人类意图成为梦 AI 的底层盘查逻辑（6.X 方向 B）。
 *
 * 这是常驻机制，不是 MCP 工具：它逐条拿人类意图去梦 / 项目现状里找证据，
 * 再把「哪条没证据、哪条跟现状矛盾」渲染成一句人话反馈。
 *
 * 四条纪律：
 *   - 证据分级：梦笔记里的 hypothesis / advice 只能当线索，绝不能升格为 confirmed。
 *   - 诚实边界：没证据就如实标 unknown，绝不编造「已满足」。
 *   - 不越权：只产出反馈文本，不给任何 guard 拒绝权，也不改任何代码。
 *   - 纯逻辑：不调内核、不写文件、不注册工具。
 */

/**
 * 触发盘查的四类时刻。风格对齐 dream-protocol.js 的 SEED_TRIGGERS：
 * 冻结数组 + 冻结对象，调用方拿到的是一个只读的时刻表。
 * @type {ReadonlyArray<{ id: string, label: string, kind: string }>}
 */
export const GUARD_TRIGGERS = Object.freeze([
  Object.freeze({ id: 'session-open', label: '会话开启', kind: 'opening' }),
  Object.freeze({ id: 'after-change', label: '关键变更后', kind: 'change' }),
  Object.freeze({ id: 'before-handoff', label: '交付编程 AI 前', kind: 'handoff' }),
  Object.freeze({ id: 'on-drift', label: '发现现状漂移', kind: 'drift' }),
])

/**
 * 注入里的标签。原来叫「意图守卫：」——那是内部代号，读的人先要问「守什么」。
 * 换成「[规矩]」，和 [能力] / [治理] / [自证] 同一种标签口径。
 */
const PREFIX = '[规矩] '
/**
 * 零意图不是「没问题」，而是「没标准可查」。所以先说你该做的事，再给一个动作。
 * 「尚无人类意图，无从盘查」是状态转述，读者拿不到任何可判断的信息。
 */
const NO_INTENT = `${PREFIX}你还没说这项目要守哪些规矩，所以我没法替你检查有没有走偏。要现在定几条吗？`
const DEGRADED = `${PREFIX}这轮读不到项目的规矩和现状，所以我没法替你检查——这是「不确定」，不是「没问题」`

/**
 * 线索词表。矛盾优先于确认；假设 / 建议只能停在 unknown。
 * 参照 dream-protocol.js 的 `claim_type=advice` 永远先假设为未经核验。
 */
const CONTRADICTION = /未|没(?:有)?|失败|无法|不能|冲突|缺失|回退|回滚|待办|not\b|failed|fail\b|broken|contradict|missing|revert/i
const HYPOTHESIS = /假设|假说|可能|或许|猜测|推测|估计|疑似|建议|待确认|待核验|hypothesis|advice|maybe|perhaps/i
const CONFIRM = /已(?:经|完成|修复|实现|解决|通过)?|完成|修复|实现|解决|通过|成功|done|fixed|resolved|passed|confirmed/i

/** 一段梦 / 现状文本的结论：只看文本里写出来的，不脑补。 */
function classify(segment) {
  if (CONTRADICTION.test(segment)) return 'contradicted'
  if (HYPOTHESIS.test(segment)) return 'unknown'
  if (CONFIRM.test(segment)) return 'confirmed'
  return 'unknown'
}

/** 强匹配键：完整意图文本或以标点/空格分出的词，足以支撑 confirmed。 */
function strongKeys(text) {
  const keys = new Set()
  if (text.length >= 2) keys.add(text)
  for (const token of text.split(/[\s,，。；;、/\\|（）()\[\]{}「」"'":：]+/)) {
    const part = token.trim()
    if (part.length >= 2) keys.add(part)
  }
  return [...keys]
}

/**
 * 弱匹配键：中文没有空格，用双字滑窗做「提及」检测。
 * 弱匹配只允许停在 unknown / contradicted，不能单凭它升级为 confirmed。
 */
function weakKeys(text) {
  const chars = [...text.replace(/[\s\p{P}]/gu, '')]
  const keys = new Set()
  for (let i = 0; i + 1 < chars.length; i += 1) keys.add(chars.slice(i, i + 2).join(''))
  return [...keys]
}

/** 兼容「意图是字符串」和「意图是带 text/intent/label 的对象」。 */
function normalizeIntent(raw) {
  if (typeof raw === 'string') {
    const text = raw.trim()
    return { text, strong: strongKeys(text), weak: weakKeys(text) }
  }
  if (raw !== null && typeof raw === 'object') {
    const text = String(raw.text ?? raw.intent ?? raw.label ?? raw.description ?? raw.name ?? '').trim()
    const explicit = Array.isArray(raw.keys) ? raw.keys.map(String).filter(Boolean) : null
    return {
      text,
      strong: explicit ?? strongKeys(text),
      weak: explicit ? [] : weakKeys(text),
    }
  }
  return { text: '', strong: [], weak: [] }
}

/** 把证据片段裁到 200 字，避免整段梦被原样搬进反馈。 */
function clamp(text, limit) {
  const chars = [...String(text ?? '')]
  return chars.length <= limit ? chars.join('') : `${chars.slice(0, limit - 1).join('')}…`
}

/**
 * 逐条给出一句人能判断的话：这件事查到了什么、要谁去动。
 * 「需反馈编程 AI 处理」是流程词，读者还得再问「反馈给谁、处理什么」，
 * 所以每条都说清是「找得到依据」还是「只有个说法」还是「跟做法对不上」。
 */
function makeFinding(intent, status, evidence) {
  let human
  if (status === 'confirmed') {
    human = `「${intent.text}」这件事，梦和项目现状里都找得到依据`
  } else if (status === 'contradicted') {
    human = `「${intent.text}」跟现在实际的做法对不上，要我核对是哪边不对吗`
  } else {
    human = evidence
      ? `「${intent.text}」现在只有个说法，还没看到真凭实据`
      : `「${intent.text}」梦和现状里都没找到依据，要你补一句吗`
  }
  return { intent: intent.text, status, evidence, human }
}

/** 逐条意图盘查：在梦 / 现状文本里找对应证据，只认写得出来的，不补写。 */
function evaluate(intent, haystack) {
  if (!haystack || haystack.trim() === '') return makeFinding(intent, 'unknown', null)

  const segments = haystack
    .split(/[\n。；;！!？?]+/)
    .map(segment => segment.trim())
    .filter(Boolean)

  const matched = []
  for (const segment of segments) {
    const strong = intent.strong.some(key => segment.includes(key))
    const weak = intent.weak.some(key => segment.includes(key))
    if (strong || weak) matched.push({ segment, strong })
  }
  if (matched.length === 0) return makeFinding(intent, 'unknown', null)

  const statuses = matched.map(item => classify(item.segment))
  let status = 'unknown'
  if (statuses.includes('contradicted')) {
    status = 'contradicted'
  } else {
    // confirmed 必须有强匹配：只靠双字提及不能把「假设 / 顺带一提」当成已满足。
    const strongConfirm = statuses.findIndex((value, i) => value === 'confirmed' && matched[i].strong)
    if (strongConfirm >= 0) status = 'confirmed'
  }

  let evidence = null
  if (status === 'contradicted') {
    evidence = matched[statuses.indexOf('contradicted')].segment
  } else if (status === 'confirmed') {
    const strongConfirm = statuses.findIndex((value, i) => value === 'confirmed' && matched[i].strong)
    evidence = matched[strongConfirm].segment
  } else {
    // 只留线索，不升级成确证；线索本身就是未知，不是「已确认」。
    const clue = matched.find((item, i) => statuses[i] !== 'confirmed') ?? matched[0]
    evidence = clue.segment
  }
  return makeFinding(intent, status, clamp(evidence, 200))
}

function renderReason(total, findings) {
  const unknown = findings.filter(item => item.status === 'unknown').length
  const contradicted = findings.filter(item => item.status === 'contradicted').length
  if (unknown === 0 && contradicted === 0) {
    return `${PREFIX}你定的 ${total} 条规矩，对着梦和现状都找得到依据`
  }
  const gaps = []
  if (unknown > 0) gaps.push(`${unknown} 条没找到依据`)
  if (contradicted > 0) gaps.push(`${contradicted} 条跟现在的做法对不上`)
  return `${PREFIX}你定的 ${total} 条规矩里，${gaps.join('、')}。要我逐条说清是哪几条吗？`
}

/**
 * 创建意图守卫。
 *
 * @param {object} options
 * @param {() => (string[] | { items: any[] } | Promise<any>)} options.intentSet 当前人类意图集合（数组或带 items 的对象）
 * @param {() => (string | Promise<string>)} options.readDream 梦的摘要文本（可能是 Promise）
 * @param {any} [options.log] 可选日志，失败时只记日志、不抛给调用方
 * @returns {{
 *   assess: (context?: any) => Promise<{ ok: boolean, findings: Array<{intent: string,status: string,evidence: string|null,human: string}>, reason: string }>,
 *   summary: (context?: any) => Promise<string>,
 * }}
 */
export function createIntentGuard({ intentSet, readDream, log } = {}) {
  async function readIntents() {
    if (typeof intentSet !== 'function') return []
    const raw = await intentSet()
    const list = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw.items ?? raw.intents ?? raw.list ?? [])
      : raw
    if (!Array.isArray(list)) return []
    return list.map(normalizeIntent).filter(item => item.text.length > 0)
  }

  async function resolveDream(context) {
    const explicit = context?.dream ?? context?.dreamText ?? context?.dreamSummary
    if (typeof explicit === 'string') return explicit
    if (typeof readDream !== 'function') return ''
    const value = await readDream() // 同步字符串与 Promise 都走这条路，统一 await
    return typeof value === 'string' ? value : ''
  }

  function withProject(dream, context) {
    const project = context?.project ?? context?.projectStatus ?? context?.status ?? context?.projectText
    const parts = [dream, typeof project === 'string' ? project : '']
    return parts.filter(Boolean).join('\n')
  }

  async function assess(context = {}) {
    const intents = await readIntents()
    if (intents.length === 0) {
      return { ok: true, findings: [], reason: NO_INTENT }
    }
    const dream = await resolveDream(context)
    const haystack = withProject(dream, context)
    const findings = intents.map(intent => evaluate(intent, haystack))
    const gaps = findings.filter(item => item.status !== 'confirmed')
    return {
      ok: gaps.length === 0,
      findings,
      reason: renderReason(intents.length, findings),
    }
  }

  async function summary(context = {}) {
    try {
      const result = await assess(context)
      return typeof result.reason === 'string' && result.reason.length > 0 ? result.reason : DEGRADED
    } catch (error) {
      // 盘查失败也要出声：降级成一句人话，绝不静默空、绝不假装没意图。
      log?.warn?.(`coderef-dsh 意图守卫：盘查失败：${String(error?.message ?? error)}`)
      return DEGRADED
    }
  }

  return { assess, summary }
}
