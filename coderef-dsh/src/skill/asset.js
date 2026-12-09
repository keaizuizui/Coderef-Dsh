/**
 * L3 资产沉淀链（coderef-asset）的机制化：识别 → 确认 → 登记 → 固化 →
 * 补全 → 解读（沉淀链）；铺排 → 核验 → 落地（复用链）。5.x 最要紧的三条
 * 纪律在这里变成可拒绝的判定：门槛、命名归一、复用不改源码。
 *
 * 能机制化：
 *   1. 沉淀门槛——采用数 <2 或 evidence 缺失即拒绝，理由带具体数字与差额；一次性设计不固化。
 *   2. 命名先归一——alias → canonical 给出判定与建议，且明确不执行改名（changed:false）。
 *   3. replicate 只出缺口审计——固定标注「未采用 ≠ 该采用」，不提供任何 apply/commit/write 通道。
 *   4. 阶段位置只从传入的 stages 阶段机读写——不可跳级沿用 stages.js 的性质，不建第二套状态机。
 * 只能 inject：
 *   1. innovation_review 的 LLM 排查结论——只是 AI 意见，本模块不替人下「必须复刻」指令。
 *   2. interpret 的人话解读——解读文本由内核或人产出，本模块只保留阶段与入口。
 *   3. 复刻指引里的骨架与迁移说明——作为人可读的审计输出，是否落地由人决定。
 * 必须留给人：
 *   1. 这条设计是否真值得沉淀——判不准：≥2 采用 + evidence 只是必要条件，不是充分条件。
 *   2. alias 是否真等于某个 canonical——判不准：只按已登记名字给相似度建议，改名是人的决定。
 *   3. 哪些缺口该采用、要不要覆盖已有文件——人拍板，AI 不自动改目标项目源码。
 */

/** 沉淀链的阶段定义；顺序即契约，交给 createStageMachine 使用。 */
export const ASSET_STAGES = Object.freeze([
  Object.freeze({ id: 'asset-identify', title: '识别', requiresConfirmation: false }),
  Object.freeze({ id: 'asset-review', title: '确认', requiresConfirmation: true }),
  Object.freeze({ id: 'asset-register', title: '登记', requiresConfirmation: false }),
  Object.freeze({ id: 'asset-solidify', title: '固化', requiresConfirmation: false }),
  Object.freeze({ id: 'asset-blueprint', title: '补全', requiresConfirmation: false }),
  Object.freeze({ id: 'asset-interpret', title: '解读', requiresConfirmation: false }),
])

/** 硬门槛：至少两个 workflow 采用。 */
export const ASSET_THRESHOLD = 2

const FIRST = ASSET_STAGES[0].id
const AUDIT_DISCLAIMER = '这是审计结果，未采用 ≠ 该采用；是否复刻、复刻哪些由人拍板，AI 不自动改目标源码'

const EVIDENCE_FIELDS = Object.freeze(['type', 'call', 'contract', 'source', 'tool', 'workflow', 'result'])

/**
 * @param {any} event
 * @returns {string}
 */
function sessionOf(event) {
  return String(event?.sessionId ?? event?.session ?? 'global')
}

/**
 * @param {any} machine
 * @returns {string} 阶段机不可用时返回理由，否则空串
 */
function machineProblem(machine) {
  if (machine === null || typeof machine !== 'object') return '缺少 stages 阶段机'
  for (const method of ['enter', 'canEnter', 'current', 'position', 'summary']) {
    if (typeof machine[method] !== 'function') return `stages 阶段机缺少 ${method}()`
  }
  const present = new Set((Array.isArray(machine.stages) ? machine.stages : []).map(stage => stage?.id))
  if (!present.has(FIRST)) return `传入的 stages 阶段机不含资产链阶段：${FIRST}`
  return ''
}

/**
 * @param {string} id
 * @returns {string}
 */
function titleOf(id) {
  return ASSET_STAGES.find(stage => stage.id === id)?.title ?? id
}

/**
 * 阶段 id → 这一步到底在干什么（说人话）。
 * 「识别 / 确认 / 固化 / 补全」是流程内部的名字，读者要知道的是「现在轮到谁做事」。
 */
const STAGE_PLAIN = Object.freeze({
  'asset-identify': '挑出可能值得留下的做法',
  'asset-review': '由你点头定下哪条真值得留',
  'asset-register': '把它记进册子',
  'asset-solidify': '写成以后能照着用的样子',
  'asset-blueprint': '补上它还说不清的地方',
  'asset-interpret': '用大白话讲清它好在哪',
})

/**
 * 每个阶段「靠什么才会往前走」。
 *
 * 资产链比探查链好一点：`coderef_asset_chain` 这个工具真的存在，`assess`
 * 过门槛就会把「识别 → 确认」推进一步——那是真实动作，不是定时器。
 * 但从「确认」往后，阶段机要求**人的确认**（ASSET_STAGES 里 review 的
 * requiresConfirmation=true），而 index.js 创建这台阶段机时**没有传
 * confirmation 闸**，所以 isConfirmed 恒为 false：即使人说了「确认」，
 * 也进不到下一步。本模块又刻意不提供写入口（见文件头）。
 * 因此注入不能说「你点头就往下走」，只能如实说：要人确认，而确认入口还没接。
 */
const NEXT_ACTION = Object.freeze({
  'asset-identify': '我调 coderef_asset_chain 登记一条候选（采用数 ≥2 且有证据）才会开始',
  'asset-review': '人确认才会往下走',
  'asset-register': '人把它记进册子；本模块没有写入口',
  'asset-solidify': '人写成以后能照着用的样子',
  'asset-blueprint': '人补齐它说不清的地方',
  'asset-interpret': '人用大白话定稿解读',
})

/**
 * 注入里那一行「值得留下的设计」。
 *
 * 原文案是「资产链：未登记设计」——「资产链」「登记」都是内部词，而且
 * 只说「还没有」，没说「没有会怎样、要不要现在补」。改成一件事：
 * 你现在缺的是一份「这项目哪些做法值得留着」的清单，我能帮你梳理。
 *
 * @param {ReturnType<typeof createAssetChain>['status']} [status]
 * @returns {string}
 */
export function assetNote(status) {
  const accepted = Array.isArray(status?.acceptedAssets) ? status.acceptedAssets : []
  const plain = STAGE_PLAIN[status?.stage]

  if (accepted.length === 0) {
    return '[好设计] 这项目里哪些做法值得留下来、以后照着做，还没有记下一条。要我梳理一遍、列出来给你挑吗？'
  }
  if (typeof plain !== 'string') {
    return `[好设计] 已经记下 ${accepted.length} 条值得留下的做法，但这轮读不到它们走到哪一步了（不确定，不是走完了）。要我重读一次吗？`
  }
  const action = typeof status?.nextAction === 'string' && status.nextAction.length > 0
    ? `要往下走，需要${status.nextAction}${status?.stage === 'asset-review' ? '；确认入口还没接' : ''}。`
    : ''
  return `[好设计] 已经记下 ${accepted.length} 条值得留下的做法，现在轮到「${plain}」这一步。${action}要接着往下走吗？`
}

/**
 * 采用数：数组取长度，数字直接取；没有就当 0（不是「未知」，是「没证据」）。
 *
 * @param {any} candidate
 * @returns {number}
 */
function countWorkflows(candidate) {
  for (const key of ['workflows', 'workflowIds', 'adopters', 'adoptions']) {
    const value = candidate?.[key]
    if (Array.isArray(value)) return value.length
    if (value instanceof Set) return value.size
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  for (const key of ['workflowCount', 'adopterCount', 'adoptionCount']) {
    const value = candidate?.[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return 0
}

/**
 * evidence 必须有「调用/契约」内容，空字符串、空对象、纯数字都不算。
 *
 * @param {any} candidate
 * @returns {{ total: number, solid: any[] }}
 */
function readEvidence(candidate) {
  const raw = candidate?.evidence ?? candidate?.evidences ?? candidate?.evidenceChain
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.values(raw) : [])
  const solid = list.filter(item => {
    if (typeof item === 'string') return item.trim().length > 0
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      return EVIDENCE_FIELDS.some(field => field in item)
    }
    return false
  })
  return { total: list.length, solid }
}

/**
 * @param {any} value
 * @returns {string}
 */
function nameOf(value) {
  if (typeof value === 'string') return value.trim()
  if (value !== null && typeof value === 'object') {
    return String(value.canonical ?? value.alias ?? value.name ?? '').trim()
  }
  return ''
}

/**
 * 比较键：大小写与分隔符漂移都归到同一个键，仅用于建议，不写回任何名字。
 *
 * @param {string} text
 */
function compareKey(text) {
  return String(text).toLowerCase().replace(/[\s_\-/.]+/g, '')
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number} 0..1 的粗略相似度
 */
function similarity(a, b) {
  if (a === b) return 1
  if (a.length === 0 || b.length === 0) return 0
  if (a.includes(b) || b.includes(a)) return 0.9
  let shared = 0
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared += 1
  return shared / Math.max(a.length, b.length)
}

/**
 * 创建 L3 资产沉淀链。只返回判定、建议与审计报告；不提供改目标源码的通道。
 *
 * @param {object} options
 * @param {any} options.stages createStageMachine({ stages: ASSET_STAGES }) 的实例
 * @param {any} [options.backend] 保留参数：复用链不许借它写目标项目
 * @param {string | (() => string)} [options.projectRoot]
 * @param {any} [options.log]
 * @returns {{
 *   assess: (candidate: any) => any,
 *   normalize: (alias: any) => any,
 *   replicate: (assetId: any) => any,
 *   status: (sessionId?: string) => any,
 *   stages: any,
 * }}
 */
export function createAssetChain({ stages, backend, projectRoot, log } = {}) {
  /** @type {Map<string, any>} canonical -> 已过门槛的资产 */
  const assets = new Map()
  /** @type {Map<string, string>} alias/漂移名 -> canonical，仅记录，不被 normalize 改写 */
  const knownNames = new Map()

  /**
   * @param {string} session
   * @param {any} extra
   */
  function verdict(session, extra = {}) {
    const usable = machineProblem(stages) === ''
    return {
      stage: usable ? stages.current(session) : '',
      summary: usable ? stages.summary(session) : '',
      ...extra,
    }
  }

  /**
   * 门槛判定：采用数 ≥2 且 evidence 非空且 canonical 已定名。
   * 拒绝理由必须带数字与差额，不能只说「不满足门槛」。
   *
   * @param {any} candidate
   */
  function assess(candidate) {
    const session = sessionOf(candidate)
    const problem = machineProblem(stages)
    if (problem) return verdict(session, { accepted: false, reason: problem })

    const canonical = nameOf(candidate)
    const workflows = countWorkflows(candidate)
    const evidence = readEvidence(candidate)
    const reasons = []

    if (canonical.length === 0) {
      reasons.push('缺少 canonical：别名必须先归一，AI 不自动造名')
    }
    if (workflows < ASSET_THRESHOLD) {
      reasons.push(`采用数 ${workflows} < 门槛 ${ASSET_THRESHOLD}，还差 ${ASSET_THRESHOLD - workflows} 个 workflow；一次性设计不固化`)
    }
    if (evidence.solid.length === 0) {
      const shape = evidence.total === 0
        ? '收到 0 条'
        : `收到 ${evidence.total} 条但 0 条含调用/契约字段`
      reasons.push(`evidence 缺失（${shape}）；没有证据不能固化`)
    }
    if (reasons.length > 0) {
      return verdict(session, {
        accepted: false,
        canonical,
        workflows,
        threshold: ASSET_THRESHOLD,
        evidence: { total: evidence.total, solid: evidence.solid.length },
        reason: reasons.join('；'),
      })
    }

    const aliases = [
      ...(Array.isArray(candidate.aliases) ? candidate.aliases : []),
      ...(Array.isArray(candidate.aka) ? candidate.aka : []),
      ...(typeof candidate.alias === 'string' ? [candidate.alias] : []),
    ].map(String)
    for (const alias of [canonical, ...aliases]) {
      if (alias.length > 0) knownNames.set(alias, canonical)
    }
    const asset = {
      canonical,
      workflows,
      evidence: evidence.solid,
      aliases,
      gaps: Array.isArray(candidate.gaps) ? candidate.gaps : [],
      entryPoints: Array.isArray(candidate.entryPoints) ? candidate.entryPoints : [],
      verifiedFindings: Array.isArray(candidate.verifiedFindings) ? candidate.verifiedFindings : [],
      steps: Array.isArray(candidate.steps) ? candidate.steps : [],
    }
    assets.set(canonical, asset)

    // 只推进「识别 → 确认」；再往后的固化/落地属于人与内核，不靠本模块自动走。
    const nextId = ASSET_STAGES[1].id
    if (stages.current(session) === FIRST && stages.canEnter(session, nextId)) {
      const moved = stages.enter(session, nextId)
      if (moved.entered !== true) log?.debug?.(`coderef-asset：阶段推进被拒：${moved.reason ?? ''}`)
    }

    return verdict(session, {
      accepted: true,
      canonical,
      workflows,
      threshold: ASSET_THRESHOLD,
      evidence: { total: evidence.total, solid: evidence.solid.length },
      reason: `过门槛：${workflows} 个 workflow 采用 + ${evidence.solid.length} 条 evidence；可进入确认，固化仍需人拍板`,
    })
  }

  /**
   * alias → canonical 的判定与建议。只读：不改名、不登记、不调 registry 的写动作。
   *
   * @param {any} alias
   */
  function normalize(alias) {
    const raw = nameOf(alias)
    const base = {
      alias: raw,
      canonical: null,
      changed: false,
      executed: false,
      requiresHuman: true,
      hint: 'registry alias → canonical 由人执行；本函数只判定与建议，不改名',
    }
    if (raw.length === 0) {
      return { ...base, action: 'none', reason: '未提供别名，无法做归一判定' }
    }
    if (assets.has(raw)) {
      return { ...base, canonical: raw, action: 'already-canonical', reason: `「${raw}」已是 canonical，无需归一` }
    }
    const mapped = knownNames.get(raw)
    if (mapped !== undefined) {
      return {
        ...base,
        canonical: mapped,
        action: 'suggest',
        reason: `别名「${raw}」对应已登记 canonical「${mapped}」；请人执行 registry alias 归一`,
      }
    }
    const key = compareKey(raw)
    const names = [...assets.keys()]
    const sameKey = names.find(name => compareKey(name) === key)
    if (sameKey !== undefined) {
      return {
        ...base,
        canonical: sameKey,
        action: 'suggest',
        reason: `「${raw}」与 canonical「${sameKey}」仅大小写/分隔符不同，疑似 LLM 命名漂移；请人确认后归一`,
      }
    }
    const candidates = names
      .map(name => ({ canonical: name, score: similarity(key, compareKey(name)) }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
    return {
      ...base,
      canonical: candidates[0]?.canonical ?? null,
      candidates,
      action: 'suggest',
      reason: candidates.length > 0
        ? `未精确命中；按命名相似度给出候选，判不准，请人确认是否同一设计`
        : '未找到已知 canonical；判不准，请人确认命名，不自动改名',
    }
  }

  /**
   * 复用链的铺排步：只返回缺口报告。没有 apply / commit / write 出口。
   *
   * @param {any} assetId
   */
  function replicate(assetId) {
    const id = nameOf(assetId)
    const source = assetId !== null && typeof assetId === 'object' ? assetId : assets.get(id)
    const report = {
      assetId: id,
      kind: 'audit',
      disclaimer: AUDIT_DISCLAIMER,
      projectRoot: typeof projectRoot === 'function' ? projectRoot() : projectRoot,
      mutatesTargetSource: false,
      found: source !== undefined && source !== null,
      gaps: Array.isArray(source?.gaps) ? [...source.gaps] : [],
      steps: Array.isArray(source?.steps) ? [...source.steps] : [],
      entryPoints: Array.isArray(source?.entryPoints) ? [...source.entryPoints] : [],
      verifiedFindings: Array.isArray(source?.verifiedFindings) ? [...source.verifiedFindings] : [],
      mode: 'audit-only',
    }
    if (!report.found) {
      report.reason = `未登记资产「${id}」；请先过 assess 门槛，或由人确认资产身份。此结论同样是审计输出，不含落地动作。`
    }
    return report
  }

  /**
   * @param {string} [sessionId]
   */
  function status(sessionId = 'global') {
    const session = String(sessionId)
    const usable = machineProblem(stages) === ''
    const position = usable ? stages.position(session) : null
    return {
      sessionId: session,
      stage: position?.stageId ?? '',
      position,
      summary: usable ? stages.summary(session) : '',
      // 「靠什么才前进」：确认及以后需要人，注入要把这件事说出来。
      nextAction: usable ? (NEXT_ACTION[position?.stageId] ?? '') : '',
      acceptedAssets: [...assets.keys()],
      knownNames: Object.fromEntries(knownNames),
      stages,
    }
  }

  return { assess, normalize, replicate, status, stages }
}
