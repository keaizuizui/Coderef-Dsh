/**
 * R2：业务模型层（五类实体的构造与不变量）。
 *
 * 画布只画五类东西：Action（业务动作）/ Handoff（交接）/ Judgment（判断）/
 * Conclusion（结论）/ Evidence（证据）。这里不读文件、不调内核，只负责
 *
 *   1. 把内核事实翻译成统一的实体形状（状态、徽标、锚点、证据引用）；
 *   2. 守住四条硬约束（写进 `checkModel`，渲染前必须过）：
 *        - 没有 anchor 的 Action 不许标「确证」；
 *        - Handoff 至少有一条真实边，否则不许画（禁止悬空箭头）；
 *        - Judgment 的条件只能来自已记录状态（target_arch 人写 / 内核事实），
 *          不接受「如果用户想…」这类推测；
 *        - Conclusion 必须带 grade 与 evidence，grade 未知就写「不可评」。
 *
 * 这些约束是画布不退化回「技术拓扑」的唯一保险：只要有一条被绕过，
 * 页面就会开始把「模块名 + 调用边」当成"业务结论"卖出去。
 */

/** 与 `flow-verify.js` / `flow_verify.py` 同一套四态。 */
export const STATUSES = ['ordered', 'in_pipeline', 'outside', 'missing']

/** 结论分级：确证 / 次优 / 妥协 / 放弃 / 不可评（12b §2.2 B3）。 */
export const GRADES = ['确证', '次优', '妥协', '放弃', '不可评']

/** 四态 → 结论分级。没有状态就是「不可评」，绝不留空。 */
export const GRADE_BY_STATUS = {
  ordered: '确证',
  in_pipeline: '次优',
  outside: '妥协',
  missing: '放弃',
}

/** 四态 → 卡片徽标文字（与原型一致）。 */
export const BADGE_BY_STATUS = {
  ordered: '路径内 · 确证',
  in_pipeline: '路径内 · 顺序未确证',
  outside: '路径外 · 需复核',
  missing: '缺失',
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * 从 flow_verify 的 evidence 里取模块名。
 *
 * 内核的 evidence 形如 `method:core/flow_verify:FlowVerifier.verify`，第二段就是
 * 相对模块路径；取不到时返回空串（**不猜**一个模块名，避免把状态挂到错的卡上）。
 * @param {any} evidence
 * @returns {string}
 */
export function moduleOfEvidence(evidence) {
  const parts = String(evidence ?? '').split(':')
  return parts.length >= 2 ? parts[1] : ''
}

/**
 * 状态徽标。没有跑过路径的卡一律「未跑路径」，不许写「正常」。
 * @param {string|null|undefined} status
 * @returns {{ tone: string, text: string }}
 */
export function badgeFor(status) {
  if (!STATUSES.includes(status)) return { tone: 'none', text: '未跑路径' }
  return { tone: status, text: BADGE_BY_STATUS[status] }
}

/**
 * 结论分级：状态未知 → 不可评（不是「看起来不错」）。
 * @param {string|null|undefined} status
 * @returns {string}
 */
export function gradeFor(status) {
  return GRADE_BY_STATUS[status] ?? '不可评'
}

/** 不参与业务角色归类的路径段：资产 / 文档 / 测试 / 模板 / 示例（与内核同口径）。 */
const NON_BUSINESS_SEGMENTS = new Set([
  'assets', 'docs', 'doc', 'documentation',
  'test', 'tests', '__tests__', 'spec', 'specs',
  'fixtures', '__fixtures__', '__mocks__', 'mocks',
  'templates', 'template', 'examples', 'example', 'samples', 'sample',
])
const TEST_FILE_RE = /(^|[._-])(test|spec)([._-]|$)|^test_/i
const PLAYWRIGHT_RE = /^playwright([-.]|$)/i
/** 通用 basename：不能只凭它进入业务板（data 不是「数据存储」，client 不是「用户界面」）。 */
const AMBIGUOUS_BASENAMES = new Set(['data', 'client', 'clients'])

/**
 * 该模块路径是否是资产/测试/模板/示例/文档：不进入业务板，只计入「未标注」。
 * @param {string} module
 * @returns {boolean}
 */
export function isNonBusinessModule(module) {
  if (typeof module !== 'string' || module.trim().length === 0) return false
  const segments = module.trim().toLowerCase().replaceAll('\\', '/').split('/').filter(Boolean)
  if (segments.length === 0) return false
  if (segments.some(segment => NON_BUSINESS_SEGMENTS.has(segment))) return true
  if (segments.some(segment => PLAYWRIGHT_RE.test(segment))) return true
  const base = segments[segments.length - 1]
  return TEST_FILE_RE.test(base)
}

/**
 * basename 是否只是通用词（data / client / ...）：需要业务上下文才配归类。
 * @param {string} module
 * @returns {boolean}
 */
export function hasAmbiguousBasename(module) {
  if (typeof module !== 'string' || module.trim().length === 0) return false
  const base = module.trim().toLowerCase().replaceAll('\\', '/').split('/').pop() ?? ''
  const stem = base.split('.')[0]
  return AMBIGUOUS_BASENAMES.has(stem)
}

/**
 * 语义节点 → 代码锚点。内核给的是 `file.py#L12`，拆成 file/line 两段便于页面点击定位。
 * 没有 anchor 时返回 `{file:'',line:0,symbol:''}`，调用方必须据此标记「无代码落点」。
 * @param {{ anchor?: string, module?: string, title?: string }} node
 */
export function anchorOf(node) {
  const raw = isObject(node) && isNonEmptyString(node.anchor) ? node.anchor : ''
  if (raw.length === 0) return { file: '', line: 0, symbol: '', raw: '' }
  const at = raw.lastIndexOf('#L')
  if (at < 0) return { file: raw, line: 0, symbol: '', raw }
  const line = Number(raw.slice(at + 2))
  return {
    file: raw.slice(0, at),
    line: Number.isFinite(line) ? line : 0,
    symbol: isNonEmptyString(node?.title) ? node.title : '',
    raw,
  }
}

/**
 * 造一张 Action 卡。anchor 为空时把状态降为「无代码落点」，不许冒充确证。
 * @param {object} input
 * @returns {any}
 */
export function makeAction({
  id, board, action, sub, module = '', node = null, anchor = null, stage = 'unlabeled',
  status = null, kind = 'action', evidence = '', note = '',
}) {
  const resolvedAnchor = anchor ?? anchorOf(node)
  // 只有真实 anchor（file#Lx）才算代码落点；光有模块名不算——那只是"知道在哪个模块"。
  const hasAnchor = isNonEmptyString(resolvedAnchor?.raw)
  const effectiveStatus = hasAnchor ? status : null
  return {
    id,
    board,
    kind,
    action,
    sub,
    module,
    anchor: resolvedAnchor?.raw ?? '',
    anchorFile: resolvedAnchor?.file ?? '',
    anchorLine: resolvedAnchor?.line ?? 0,
    stage,
    status: effectiveStatus,
    badge: hasAnchor ? badgeFor(effectiveStatus) : { tone: 'anchorless', text: '无代码落点' },
    ...(isNonEmptyString(evidence) ? { evidence } : {}),
    ...(isNonEmptyString(note) ? { note } : {}),
  }
}

/**
 * 造一张「业务动作候选」卡（待确认）。
 *
 * 候选只来自知识图谱的真实符号：必须有 `文件#L行号` 锚点；它**不是**业务口径，
 * 因此固定带 `confirmed:false` / `declared:false`，徽标固定「待确认」，
 * 不带四态 status——候选永远不能被当成确证。
 *
 * @param {object} input
 * @returns {any}
 */
export function makeCandidate({
  id, board, symbol, action, sub, anchor, module = '', doc = '', entry = '', order = 0,
}) {
  const parsed = anchorOf({ anchor })
  const hasAnchor = isNonEmptyString(parsed.file) && parsed.line > 0
  return {
    id,
    board,
    kind: 'candidate',
    action,
    sub,
    symbol,
    module,
    doc,
    entry,
    order,
    anchor: parsed.raw,
    anchorFile: parsed.file,
    anchorLine: parsed.line,
    stage: 'unlabeled',
    status: null,
    confirmed: false,
    declared: false,
    source: 'kg-call-graph',
    badge: hasAnchor
      ? { tone: 'candidate', text: '待确认' }
      : { tone: 'anchorless', text: '无代码落点' },
  }
}

/**
 * 造一张 Judgment 卡。`condition` 必须来自已记录状态：
 *   target_arch（人写的 branches[].condition）/ kernel（四态事实）。
 * 任何其它来源直接拒绝——这是「条件不凭空造」的闸。
 * @param {object} input
 */
export function makeJudgment({ id, board, question, condition, conditionSource, outs, evidence, sub = '' }) {
  if (!['target_arch', 'kernel'].includes(conditionSource)) {
    throw new Error(`Judgment 条件来源非法：${String(conditionSource)}（只允许 target_arch / kernel）`)
  }
  if (!isNonEmptyString(condition)) throw new Error('Judgment 缺少 condition：条件不能留空，也不能由模型推测')
  const normalized = (Array.isArray(outs) ? outs : []).map(out => ({
    conclusion: isNonEmptyString(out?.conclusion) ? out.conclusion : '未给结论',
    grade: GRADES.includes(out?.grade) ? out.grade : '不可评',
  }))
  return {
    id,
    board,
    kind: 'judgment',
    action: question,
    sub,
    condition,
    conditionSource,
    outs: normalized,
    evidence: isNonEmptyString(evidence) ? evidence : '',
    badge: { tone: 'judgment', text: '判断卡' },
  }
}

/**
 * 造一张 Conclusion 卡。grade 必须在分级表里，evidence 不能空。
 * @param {object} input
 */
export function makeConclusion({ id, board, text, grade, evidence, sub = '', coveredSteps = 0 }) {
  if (!isNonEmptyString(text)) throw new Error('Conclusion 缺少 text')
  if (!GRADES.includes(grade)) throw new Error(`Conclusion 的 grade 非法：${String(grade)}（未知就写「不可评」）`)
  if (!isNonEmptyString(evidence)) throw new Error('Conclusion 缺少 evidence：结论必须能追到证据')
  return {
    id,
    board,
    kind: 'conclusion',
    action: text,
    text,
    sub,
    grade,
    evidence,
    coveredSteps,
    badge: { tone: 'conclusion', text: '结论卡' },
  }
}

/**
 * 造一条板间 Handoff。没有真实边（count<=0 / sample 为空）直接拒绝——
 * 悬空箭头会让页面看起来"有交接"，其实代码里什么都没发生。
 * @param {object} input
 */
export function makeHandoff({ from, to, label, count, kernelHandoff = 0, sample = [], kind = 'call', resolved = false }) {
  if (!isNonEmptyString(from) || !isNonEmptyString(to)) throw new Error('Handoff 缺少 from/to')
  if (!Number.isFinite(count) || count <= 0) throw new Error(`Handoff ${from} → ${to} 没有真实边，拒绝画箭头`)
  if (!Array.isArray(sample) || sample.length === 0) throw new Error(`Handoff ${from} → ${to} 缺少调用例，拒绝画悬空箭头`)
  return {
    id: `arrow:${from}|${to}`,
    from,
    to,
    count,
    kernelHandoff,
    label: isNonEmptyString(label) ? label : '未标注交接',
    kind: kind === 'handoff' ? 'handoff' : 'call',
    // 声明为 handoff 就说明这条方向有人写的业务语义（不是"只是调用"）。
    resolved: resolved === true || kind === 'handoff',
    sample: sample.slice(0, 3),
  }
}

/**
 * 全模型不变量检查：渲染前、工具断言里都会跑。
 * @param {any} model
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function checkModel(model) {
  const errors = []
  if (!isObject(model)) return { ok: false, errors: ['模型不是对象'] }
  const boards = Array.isArray(model.boards) ? model.boards : []
  const cards = Array.isArray(model.cards) ? model.cards : []
  const arrows = Array.isArray(model.arrows) ? model.arrows : []
  if (boards.length === 0) errors.push('没有任何画板：拒绝生成空画布')

  const boardIds = new Set()
  for (const board of boards) {
    if (!isObject(board) || !isNonEmptyString(board.id)) {
      errors.push('存在没有 id 的画板')
      continue
    }
    if (boardIds.has(board.id)) errors.push(`画板 id 重复: ${board.id}`)
    boardIds.add(board.id)
  }

  const cardIds = new Set()
  for (const card of cards) {
    if (!isObject(card) || !isNonEmptyString(card.id)) {
      errors.push('存在没有 id 的卡片')
      continue
    }
    if (cardIds.has(card.id)) errors.push(`卡片 id 重复: ${card.id}`)
    cardIds.add(card.id)
    if (!boardIds.has(card.board)) errors.push(`卡片 ${card.id} 指向不存在的画板: ${String(card.board)}`)
    if (card.kind === 'action' && card.badge?.tone === 'ordered' && !isNonEmptyString(card.anchor)) {
      errors.push(`Action ${card.id} 没有代码锚点却标了「确证」`)
    }
    if (card.kind === 'judgment') {
      if (!isNonEmptyString(card.condition)) errors.push(`Judgment ${card.id} 缺条件`)
      if (!['target_arch', 'kernel'].includes(card.conditionSource)) {
        errors.push(`Judgment ${card.id} 的条件来源不是已记录状态：${String(card.conditionSource)}`)
      }
      if (!Array.isArray(card.outs) || card.outs.length === 0) errors.push(`Judgment ${card.id} 没有出口`)
    }
    if (card.kind === 'conclusion') {
      if (!GRADES.includes(card.grade)) errors.push(`Conclusion ${card.id} 没有合法分级：${String(card.grade)}`)
      if (!isNonEmptyString(card.evidence)) errors.push(`Conclusion ${card.id} 没有证据`)
    }
    if (card.kind === 'candidate') {
      // 候选只描述「代码里有什么」，不是业务口径：锚点必须 100%，且不许被标成确证。
      if (!isNonEmptyString(card.anchor) || !(Number(card.anchorLine) > 0)) {
        errors.push(`候选卡 ${card.id} 没有代码锚点（候选必须带 文件#L行号）`)
      }
      if (card.confirmed === true || card.declared === true) {
        errors.push(`候选卡 ${card.id} 被标成已确证/已声明：候选只能是「待确认」`)
      }
      if (card.status !== null && card.status !== undefined) {
        errors.push(`候选卡 ${card.id} 带了四态状态（${String(card.status)}）：候选不参与确证`)
      }
      if (STATUSES.includes(card.badge?.tone) || card.badge?.tone === 'conclusion') {
        errors.push(`候选卡 ${card.id} 的徽标是 ${String(card.badge?.tone)}：候选不得标成确证/结论`)
      }
    }
  }

  const arrowIds = new Set()
  for (const arrow of arrows) {
    if (!isObject(arrow) || !isNonEmptyString(arrow.id)) {
      errors.push('存在没有 id 的箭头')
      continue
    }
    if (arrowIds.has(arrow.id)) errors.push(`箭头 id 重复: ${arrow.id}`)
    arrowIds.add(arrow.id)
    if (!boardIds.has(arrow.from)) errors.push(`箭头 ${arrow.id} 的起点画板不存在: ${String(arrow.from)}（悬空箭头）`)
    if (!boardIds.has(arrow.to)) errors.push(`箭头 ${arrow.id} 的终点画板不存在: ${String(arrow.to)}（悬空箭头）`)
    if (!Number.isFinite(arrow.count) || arrow.count <= 0) errors.push(`箭头 ${arrow.id} 没有真实边`)
    if (!Array.isArray(arrow.sample) || arrow.sample.length === 0) errors.push(`箭头 ${arrow.id} 没有调用例`)
  }

  for (const conflict of Array.isArray(model.conflicts) ? model.conflicts : []) {
    if (!isNonEmptyString(conflict?.detail)) errors.push('冲突项缺少 detail：冲突必须并列写清，不许静默丢')
  }

  return { ok: errors.length === 0, errors }
}
