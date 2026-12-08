/**
 * 存量项目专项改造链（③屎山治理 / ④创新传播）。
 *
 * 和「常态化治理」不同：打开这个机制后，目标不是立刻改码，而是专注回答三个问题——
 * 原始屎山的用户原始需求是什么、实际做成了什么、代码状态是否本该如此。四步走完
 * 才形成结论。顺序即契约：① 反推原始需求 → ② 对照做成了什么 →
 * ③ 持续推导 → ④ 形成结论。
 *
 * 这是纯逻辑模块：只产出状态与证据记录。不写工作区、不调内核、不调 change_guard、
 * 不注册工具、不碰 UI。阶段位置与推进复用调用方传入的 createStageMachine 实例，
 * 本模块只在证据层追加记录，绝不建第二套状态机。
 *
 * 两条硬约束（和 src/tools/declarations/intent-card.js 的「AI 只能 proposed」同源）：
 *   1. 人确认不可由 AI 替代：requiresConfirmation 的阶段必须带调用方（人）提供的
 *      confirmedBy，否则 record 拒绝；没有任何「自动确认」通道。
 *   2. 反推出来的需求永远是假设：record('reverse-requirement', ...) 强制标
 *      claimType:'hypothesis'，后续阶段不得把它当作已验证事实。
 *
 * 能机制化：
 *   1. 顺序——不可跳级（位置只由已记录证据推导，未记录不臆造成走过）。
 *   2. 非空——静默空（null/''/[]/{}）不算通过，理由写明收到什么形状。
 *   3. 人确认门——无 confirmedBy 即拒，AI 不得代填。
 *   4. 内容契约（contentContract:true）——每阶段必须有该阶段该有的字段：
 *      需求要带可核验引用、做成什么要带文件/提交、推导要给 verdict、结论要一句话。
 *      只给 { summary } 不再算通过——那正是「假门」的表现。
 *   5. 落盘（journal）——状态默认在内存，进程重启即 0/4；调用方可注入 journal
 *      把已走步数与待确认内容存到项目状态目录，重启后按证据恢复。
 * 只能 inject：
 *   1. 反推的需求本身——永远是 hypothesis，只能作为要人核对的假设呈现。
 *   2. 推导与结论的文本——模块校验字段齐不齐、引用可核验形式，不判断结论对不对。
 * 必须留给人：
 *   1. 第 3、4 步是否通过——confirmedBy 只能由人给。AI 自确认等于把门拆掉。
 *   2. 结论是否为真——「该不该这样」没有客观标准，机制只保证「必须有据、必须有人签字」。
 */

/** 阶段定义；顺序即契约。 */
export const RETROFIT_STAGES = Object.freeze([
  Object.freeze({ id: 'reverse-requirement', title: '反推原始需求', requiresConfirmation: false }),
  Object.freeze({ id: 'what-built', title: '对照做成了什么', requiresConfirmation: false }),
  Object.freeze({ id: 'derive', title: '持续推导', requiresConfirmation: true }),
  Object.freeze({ id: 'conclude', title: '形成结论', requiresConfirmation: true }),
])

/**
 * 每阶段必须携带的内容，以及为什么必须有。
 * 只在 contentContract 打开时生效——默认关闭是为了兼容既有的宽松调用方。
 */
export const RETROFIT_CONTENT = Object.freeze({
  'reverse-requirement': Object.freeze({
    fields: Object.freeze(['requirement', 'sources']),
    rule: 'requirement 一句话写清最初要解决什么；sources 至少 1 条可核验引用（file: / git: / doc: / intent: / test: 前缀）',
  }),
  'what-built': Object.freeze({
    fields: Object.freeze(['built', 'notBuilt']),
    rule: 'built 每条 { what, evidence } 指到真实文件或提交；notBuilt 必须显式给出（可以是空数组），不许省略',
  }),
  derive: Object.freeze({
    fields: Object.freeze(['findings']),
    rule: 'findings 每条 { aspect, verdict: should|should-not|partial, why, evidence }；至少 1 条不是 should——不回答「是否该这样」就不算推导',
  }),
  conclude: Object.freeze({
    fields: Object.freeze(['decision', 'sentence']),
    rule: 'decision 取 keep|rework|partly-rework；sentence 一句话（≤160 字，以句号结尾），要能让人直接拿去做判断',
  }),
})

/** 阶段 id 顺序；只有 RETROFIT_STAGES 是契约来源。 */
const STAGE_IDS = Object.freeze(RETROFIT_STAGES.map(stage => stage.id))

/** 允许的引用前缀：能被人回头核实的形式。 */
const REF_PREFIX = /^(file|git|doc|intent|test):\S+/

/** 结论方向。 */
const DECISIONS = Object.freeze(['keep', 'rework', 'partly-rework'])

/** 推导结论三态。 */
const VERDICTS = Object.freeze(['should', 'should-not', 'partial'])

/** 结论句上限：一句话，超出就不是一句话了。 */
const SENTENCE_MAX = 160

/**
 * 阶段标题，写进拒绝理由，让人看见停在哪一步。
 * @param {any} id
 * @returns {string}
 */
function titleOf(id) {
  return RETROFIT_STAGES.find(stage => stage.id === id)?.title ?? String(id ?? '')
}

/**
 * 阶段定义列表：优先用传入阶段机自己的 Normalized stages，保证和调用方看到的一致。
 * @param {any} stages
 */
function stageListOf(stages) {
  return Array.isArray(stages?.stages) && stages.stages.length > 0 ? stages.stages : RETROFIT_STAGES
}

/**
 * 阶段机可用性检查：理由具体到缺哪个方法。
 * @param {any} stages
 * @returns {string} 空串表示可用
 */
function machineProblem(stages) {
  if (stages === null || typeof stages !== 'object') return '缺少 stages 阶段机（需 createStageMachine({ stages: RETROFIT_STAGES }) 的实例）'
  for (const method of ['current', 'position', 'canEnter', 'enter', 'summary']) {
    if (typeof stages[method] !== 'function') return `传入的 stages 阶段机缺少 ${method}()`
  }
  return ''
}

/**
 * 静默空：null / undefined / 0 / '' / false / [] / 只有元字段的空对象，都不算证据。
 * confirmedBy、claimType、sessionId 是元字段，不构成证据内容。
 * @param {any} evidence
 * @returns {boolean}
 */
function isSilentEmpty(evidence) {
  if (evidence === null || evidence === undefined) return true
  if (evidence === 0 || evidence === '' || evidence === false) return true
  if (Array.isArray(evidence)) return evidence.length === 0
  if (typeof evidence === 'object') {
    return Object.keys(evidence).filter(key => key !== 'confirmedBy' && key !== 'claimType' && key !== 'sessionId').length === 0
  }
  return false
}

/**
 * 静默空的具体形状，写进拒绝理由。
 * @param {any} evidence
 */
function shapeOf(evidence) {
  if (evidence === null) return 'null'
  if (evidence === undefined) return 'undefined'
  if (Array.isArray(evidence)) return '[]'
  if (typeof evidence === 'object') return JSON.stringify(evidence)
  return JSON.stringify(evidence)
}

/**
 * 占位符判定：「TODO」「待补」「占位」这类字面不是内容。
 * 只认整串即占位，避免误伤正文里正常出现的词。
 * @param {any} text
 */
function isPlaceholder(text) {
  const value = String(text ?? '').trim()
  if (value.length === 0) return true
  return /^(todo|tbd|fixme|placeholder|x{3,}|待补|待定|占位|示例|样例)/i.test(value)
}

/**
 * 引用是否可核验：一条或一组字符串，每条都要带前缀。
 * @param {any} value
 * @returns {string} 空串表示可用
 */
function refProblem(value) {
  const refs = typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
  if (refs.length === 0) return '没有任何引用（需 file: / git: / doc: / intent: / test: 之一）'
  for (const ref of refs) {
    if (!REF_PREFIX.test(String(ref).trim())) {
      return `引用「${ref}」不是可核验形式（需 file: / git: / doc: / intent: / test: 前缀）`
    }
  }
  return ''
}

/**
 * 条目是不是对象（数组里的每一项要求是对象，否则字段名无从谈起）。
 * @param {any} item
 */
function isRecord(item) {
  return item !== null && typeof item === 'object' && !Array.isArray(item)
}

/**
 * 内容契约校验：每阶段该有的字段、该带的引用、该回答的问题。
 *
 * 这是本次补上的核心：原来的门只拒绝「静默空」，`{ summary: '随便' }` 就能算走完一步，
 * 结果四个阶段走完也回答不了「这个项目该不该这样」。
 *
 * @param {string} id 阶段 id
 * @param {any} evidence
 * @returns {string} 空串表示通过
 */
function contentProblem(id, evidence) {
  const contract = RETROFIT_CONTENT[id]
  if (contract === undefined) return ''
  const title = titleOf(id)
  if (!isRecord(evidence)) {
    return `「${title}」需要结构化证据对象（含 ${contract.fields.join(' / ')}），收到的是 ${shapeOf(evidence)}`
  }
  const missing = contract.fields.filter(field => evidence[field] === undefined)
  if (missing.length > 0) {
    const onlySummary = Object.keys(evidence).filter(key => key !== 'confirmedBy' && key !== 'claimType' && key !== 'sessionId')
    const hint = onlySummary.length > 0 && onlySummary.every(key => key === 'summary')
      ? '；只给 summary 不算——那正是「假门」的表现'
      : ''
    return `「${title}」缺少 ${missing.join(' / ')}${hint}（要求：${contract.rule}）`
  }

  if (id === 'reverse-requirement') {
    if (typeof evidence.requirement !== 'string' || isPlaceholder(evidence.requirement) || String(evidence.requirement).trim().length < 8) {
      return `「${title}」的 requirement 要一句实写（≥8 字，非占位），收到 ${shapeOf(evidence.requirement)}`
    }
    const refIssue = refProblem(evidence.sources)
    if (refIssue !== '') return `「${title}」的 sources ${refIssue}`
    return ''
  }

  if (id === 'what-built') {
    if (!Array.isArray(evidence.built) || evidence.built.length === 0) {
      return `「${title}」的 built 必须是非空数组，每条 { what, evidence }；收到 ${shapeOf(evidence.built)}`
    }
    for (const [i, item] of evidence.built.entries()) {
      if (!isRecord(item)) return `「${title}」built[${i}] 必须是对象（what / evidence）`
      if (typeof item.what !== 'string' || isPlaceholder(item.what)) return `「${title}」built[${i}].what 要写清做成了什么（非占位）`
      const refIssue = refProblem(item.evidence)
      if (refIssue !== '') return `「${title}」built[${i}]（${item.what}）${refIssue}`
    }
    if (!Array.isArray(evidence.notBuilt)) {
      return `「${title}」的 notBuilt 必须显式给出（数组，可为空）；没做的一栏不许省略，否则「做成了什么」只说了好消息`
    }
    for (const [i, item] of evidence.notBuilt.entries()) {
      if (!isRecord(item) || typeof item.what !== 'string' || isPlaceholder(item.what)) {
        return `「${title}」notBuilt[${i}] 必须是 { what, note? } 且 what 非占位`
      }
    }
    return ''
  }

  if (id === 'derive') {
    if (!Array.isArray(evidence.findings) || evidence.findings.length === 0) {
      return `「${title}」的 findings 必须是非空数组，每条 { aspect, verdict, why, evidence }；收到 ${shapeOf(evidence.findings)}`
    }
    for (const [i, item] of evidence.findings.entries()) {
      if (!isRecord(item)) return `「${title}」findings[${i}] 必须是对象（aspect / verdict / why / evidence）`
      if (typeof item.aspect !== 'string' || isPlaceholder(item.aspect)) return `「${title}」findings[${i}].aspect 要写清推导的是哪一面`
      if (!VERDICTS.includes(item.verdict)) {
        return `「${title}」findings[${i}].verdict 只能是 ${VERDICTS.join(' / ')}，收到 ${shapeOf(item.verdict)}`
      }
      if (typeof item.why !== 'string' || isPlaceholder(item.why)) return `「${title}」findings[${i}].why 要给出理由，不能只有结论`
      const refIssue = refProblem(item.evidence)
      if (refIssue !== '') return `「${title}」findings[${i}]（${item.aspect}）${refIssue}`
    }
    if (!evidence.findings.some(item => item.verdict !== 'should')) {
      return `「${title}」全部 findings 都是 should——那等于说「代码现状全对」，不是推导而是背书；至少 1 条要指出该改的地方，或明确写 partial 并给理由`
    }
    return ''
  }

  if (id === 'conclude') {
    if (!DECISIONS.includes(evidence.decision)) {
      return `「${title}」的 decision 只能是 ${DECISIONS.join(' / ')}，收到 ${shapeOf(evidence.decision)}`
    }
    if (typeof evidence.sentence !== 'string' || isPlaceholder(evidence.sentence)) {
      return `「${title}」的 sentence 要一句实写的话，收到 ${shapeOf(evidence.sentence)}`
    }
    const sentence = evidence.sentence.trim()
    if (sentence.length > SENTENCE_MAX) return `「${title}」的 sentence 有 ${sentence.length} 字，超过 ${SENTENCE_MAX} 字就不是一句话了`
    if (!/[。.！!]$/.test(sentence)) return `「${title}」的 sentence 要以句号收尾，收到 ${shapeOf(evidence.sentence)}`
    return ''
  }

  return ''
}

/**
 * 创建专项改造链。
 *
 * @param {object} options
 * @param {any} options.stages createStageMachine({ stages: RETROFIT_STAGES }) 的实例，复用它
 * @param {any} [options.log] 可选日志
 * @param {boolean} [options.contentContract] 是否强制 RETROFIT_CONTENT 的内容契约（默认 false，仅为兼容旧调用方）
 * @param {any} [options.journal] 落盘适配器 { load(sessionId) -> { items?, pending? } | items[] | null, save(sessionId, { items, pending }) }
 * @returns {{
 *   record: (stageId: string, evidence: any, sessionId?: string) => { ok: boolean, reason: string },
 *   status: (sessionId?: string) => { stage: string, stepsCompleted: number, stepsTotal: number, complete: boolean, items: any[], pending: any[] },
 * }}
 */
export function createRetrofitChain({ stages, log, journal, contentContract = false } = {}) {
  /** @type {Map<string, Array<{ stage: string, evidence: any, confirmedBy?: string, at: string }>>} */
  const records = new Map()
  /** @type {Map<string, Array<{ stage: string, evidence: any, reason: string, at: string }>>} 待确认内容：门没开，但内容不丢 */
  const pendings = new Map()
  /** @type {Set<string>} 已经尝试从 journal 恢复过的会话 */
  const hydrated = new Set()
  const keyOf = sessionId => String(sessionId ?? 'global')

  /** @param {string} sessionId */
  function itemsOf(sessionId) {
    const key = keyOf(sessionId)
    let list = records.get(key)
    if (list === undefined) {
      list = []
      records.set(key, list)
    }
    return list
  }

  /** @param {string} sessionId */
  function pendingOf(sessionId) {
    const key = keyOf(sessionId)
    let list = pendings.get(key)
    if (list === undefined) {
      list = []
      pendings.set(key, list)
    }
    return list
  }

  /** 已记录阶段的 id 列表，决定下一步该走到哪。 */
  function idsOf() {
    return stageListOf(stages).map(stage => String(stage?.id ?? '')).filter(id => id.length > 0)
  }

  /**
   * 从 journal 恢复一次：只有真实记录过的证据能恢复，恢复后把阶段机同步到对应位置。
   * 失败只记 debug——读不到旧状态是「从头开始」，不是「机制坏了」。
   * @param {string} sessionId
   */
  function hydrate(sessionId) {
    const session = keyOf(sessionId)
    if (journal == null || hydrated.has(session)) return
    hydrated.add(session)
    let loaded
    try {
      loaded = typeof journal.load === 'function' ? journal.load(session) : null
    } catch (error) {
      log?.debug?.(`coderef-retrofit：journal 读取失败：${String(error?.message ?? error)}`)
      return
    }
    if (loaded === null || loaded === undefined) return
    const items = Array.isArray(loaded) ? loaded : Array.isArray(loaded.items) ? loaded.items : []
    const pending = Array.isArray(loaded?.pending) ? loaded.pending : []
    const known = new Set(idsOf())
    for (const item of items) {
      if (!isRecord(item) || typeof item.stage !== 'string' || !known.has(item.stage)) continue
      if (isSilentEmpty(item.evidence)) continue
      itemsOf(session).push(item)
    }
    for (const item of pending) {
      if (!isRecord(item) || typeof item.stage !== 'string' || !known.has(item.stage)) continue
      pendingOf(session).push(item)
    }
    // 阶段机只做进度同步：把已记录阶段按顺序补进机内，位置继续以证据为准。
    for (const item of itemsOf(session)) {
      try {
        stages.enter(session, item.stage)
      } catch {
        // 阶段机拒绝与证据无关，忽略：位置由 expectedStage 决定。
      }
    }
  }

  /** @param {string} sessionId */
  function persist(sessionId) {
    if (journal == null || typeof journal.save !== 'function') return
    const session = keyOf(sessionId)
    try {
      journal.save(session, { items: itemsOf(session), pending: pendingOf(session) })
    } catch (error) {
      log?.warn?.(`coderef-retrofit：journal 写入失败：${String(error?.message ?? error)}`)
    }
  }

  /**
   * 当前应记录的阶段：第一个还没留证的阶段。位置只由真实记录推导，
   * 未记录的阶段绝不臆造成"已走过"。
   * @param {string} sessionId
   */
  function expectedStage(sessionId) {
    const done = new Set(itemsOf(sessionId).map(item => item.stage))
    const ids = idsOf()
    return ids.find(id => !done.has(id)) ?? ids[ids.length - 1] ?? ''
  }

  /**
   * 记录一步证据。四道检查缺一不可：位置匹配 → 非空证据 → 内容契约（可选）→ 人确认。
   *
   * @param {string} stageId
   * @param {any} evidence
   * @param {string} [sessionId] 默认 'global'
   * @returns {{ ok: boolean, reason: string }}
   */
  function record(stageId, evidence, sessionId = 'global') {
    const session = keyOf(sessionId)
    const problem = machineProblem(stages)
    if (problem !== '') return { ok: false, reason: problem }
    hydrate(session)

    const id = String(stageId ?? '')
    const ids = idsOf()
    const index = ids.indexOf(id)
    if (index < 0) {
      return {
        ok: false,
        reason: `未知阶段「${id}」：改造链只有 ${ids.map((stage, i) => `${i + 1}.${stage}`).join(' → ')}`,
      }
    }

    const expected = expectedStage(session)
    const done = itemsOf(session).length
    if (ids.length > 0 && done >= ids.length) {
      return {
        ok: false,
        reason: `四步已走完（${done}/${ids.length}），不再重复记录；要重跑请换一条 sessionId 或清掉这个会话的改造记录`,
      }
    }
    if (id !== expected) {
      return {
        ok: false,
        reason: `不可跳级：当前停在「${titleOf(expected)}」（第 ${ids.indexOf(expected) + 1}/${ids.length} 步），下一步只能记录「${expected}」，收到的是「${id}」；已留证 ${done}/${ids.length} 步`,
      }
    }

    if (isSilentEmpty(evidence)) {
      return {
        ok: false,
        reason: `「${titleOf(id)}」步 evidence 为空（收到 ${shapeOf(evidence)}），静默空不算通过；需给出这一步的实际证据`,
      }
    }

    if (contentContract === true) {
      const contentIssue = contentProblem(id, evidence)
      if (contentIssue !== '') return { ok: false, reason: contentIssue }
    }

    // 人确认门：confirmedBy 只能由调用方（人）给，AI 不得自证或代填。
    let confirmedBy
    const def = stageListOf(stages).find(stage => stage?.id === id)
    if (def?.requiresConfirmation === true) {
      const supplied = evidence !== null && typeof evidence === 'object' && !Array.isArray(evidence)
        ? evidence.confirmedBy
        : undefined
      if (typeof supplied !== 'string' || supplied.trim().length === 0) {
        // 门不开，但内容不丢：存成待确认，人能看见「等你确认的是什么」再去签。
        const at = new Date().toISOString()
        const waiting = {
          stage: id,
          evidence,
          reason: `缺少 confirmedBy（收到 ${shapeOf(supplied)}）`,
          at,
        }
        const list = pendingOf(session)
        const existing = list.findIndex(item => item.stage === id)
        if (existing >= 0) list[existing] = waiting
        else list.push(waiting)
        persist(session)
        return {
          ok: false,
          reason: `「${titleOf(id)}」步需要人确认：缺少 confirmedBy（收到 ${shapeOf(supplied)}）；确认只能由人提供，AI 不得自行确认或代填。该步内容已存为待确认（第 ${index + 1}/${ids.length} 步，不计入已走步数）`,
        }
      }
      confirmedBy = supplied.trim()
    }

    // 反推需求永远是假设，不能因为走到结论阶段就升级成"已验证事实"。
    let storedEvidence = evidence
    if (id === 'reverse-requirement') {
      const base = evidence !== null && typeof evidence === 'object' && !Array.isArray(evidence)
        ? evidence
        : { text: evidence }
      storedEvidence = { ...base, claimType: 'hypothesis' }
    }

    const at = new Date().toISOString()
    const entry = { stage: id, evidence: storedEvidence, at, ...(confirmedBy === undefined ? {} : { confirmedBy }) }
    itemsOf(session).push(entry)
    // 该阶段一旦真正记入，待确认副本就没有存在意义了。
    const list = pendingOf(session)
    const waitingIndex = list.findIndex(item => item.stage === id)
    if (waitingIndex >= 0) list.splice(waitingIndex, 1)
    persist(session)

    // 阶段机只做进度同步：能进就进；未接确认门时确认阶段会被机内 gate 挡住，
    // 这是阶段机的行为，链条位置始终以已记录证据为准（见 expectedStage）。
    const nextId = ids[index + 1]
    if (nextId !== undefined) {
      try {
        const moved = stages.enter(session, nextId)
        if (moved?.entered !== true) log?.debug?.(`coderef-retrofit：阶段推进被拒：${String(moved?.reason ?? '')}`)
      } catch (error) {
        log?.debug?.(`coderef-retrofit：阶段推进异常：${String(error?.message ?? error)}`)
      }
    }

    const hypothesis = id === 'reverse-requirement' ? '；该需求已标 hypothesis，不是已验证事实' : ''
    const human = confirmedBy === undefined ? '' : `（由 ${confirmedBy} 确认）`
    return {
      ok: true,
      reason: `已记录第 ${index + 1}/${ids.length} 步「${titleOf(id)}」${human}${hypothesis}`,
    }
  }

  /**
   * 当前状态。items 只含真实记录过的证据，未走阶段不占位、不臆造；
   * pending 是「内容已备好、只差人确认」的阶段，不计入 stepsCompleted。
   *
   * @param {string} [sessionId]
   */
  function status(sessionId = 'global') {
    const session = keyOf(sessionId)
    hydrate(session)
    const ids = idsOf()
    const items = itemsOf(session).map(item => ({ ...item }))
    const pending = pendingOf(session).map(item => ({ ...item }))
    const stepsCompleted = items.length
    return {
      stage: expectedStage(session),
      stepsCompleted,
      stepsTotal: ids.length,
      complete: ids.length > 0 && stepsCompleted === ids.length,
      items,
      pending,
    }
  }

  // signingDraft 挂上来，是因为「签字」这件事需要拿到「下一步要签什么」的完整载荷，
  // 而调用方（retrofit-sign 工具）拿到的只是 status()——pending 里那份副本已经
  // 带上了 evidence，但装配 confirmedBy 的逻辑只在这里，不该在外面重写一遍。
  return { record, status, signingDraft }
}

/**
 * 把 status() 投影成一行注入文本。
 *
 * 0/4 时与 index.js 原有文案逐字相同（`专项改造：未闭环（0/4 步）`），
 * 免得接上之后 UI 侧的既有断言跟着漂。走过一步之后才多出「下一步」「等你确认」。
 *
 * @param {any} state status() 的返回
 * @returns {string}
 */
/**
 * 四个阶段各自在干什么，用大白话说。
 *
 * 为什么不在 RETROFIT_STAGES 里直接改：那是阶段契约（别处按它判流程），
 * 改了会连带影响推进逻辑与既有断言。这里只做「显示时换个说法」，
 * 让看侧栏的人知道现在查到哪、下一步是什么。
 */
const STAGE_PLAIN = Object.freeze({
  'reverse-requirement': '当初想干什么',
  'what-built': '实际做成了什么',
  derive: '该不该这样',
  conclude: '结论',
})

/** @param {any} id */
function plainStage(id) {
  return STAGE_PLAIN[id] ?? '下一步'
}

/**
 * 三种结论的人话说法。
 *
 * 为什么要有这一层：注入和清单是给用户看的，`should-not` / `partial` 这种字段名
 * 用户既读不懂也记不住。内部字段名照旧（落盘、校验都靠它），只在显示时换成人话。
 */
const VERDICT_PLAIN = Object.freeze({
  'should-not': '这项目不该这样',
  partial: '做了一半',
  should: '这样是对的',
})

/** 计数里的语序：先说不该这样的（要动手的），再说没做完的，最后说对的。 */
const VERDICT_ORDER = Object.freeze(['should-not', 'partial', 'should'])

/** 计数里的量词：只有「不该这样」读作「件事」，其余读作「件」。 */
const VERDICT_UNIT = Object.freeze({ 'should-not': '件事', partial: '件', should: '件' })

/**
 * 一段待确认内容里的条目；不是数组就没有，不猜、不补。
 * @param {any} evidence
 * @returns {Array<any>}
 */
function findingsOf(evidence) {
  const list = evidence?.findings
  if (!Array.isArray(list)) return []
  return list.filter(item => item !== null && typeof item === 'object' && !Array.isArray(item))
}

/**
 * 分类计数（人话），例：`3 件事这项目不该这样、2 件做了一半、1 件这样是对的`。
 *
 * 只数真实存在的条目；某类为 0 就整类不提——「0 件做对了」是废话，
 * 也会让本来一眼能读完的一句话变长。
 * @param {Array<any>} findings
 * @returns {string}
 */
function countPhrase(findings) {
  const counts = new Map(VERDICT_ORDER.map(key => [key, 0]))
  for (const item of findings) {
    const key = item?.verdict
    if (counts.has(key)) counts.set(key, counts.get(key) + 1)
  }
  return VERDICT_ORDER
    .filter(key => counts.get(key) > 0)
    .map(key => `${counts.get(key)} ${VERDICT_UNIT[key]}${VERDICT_PLAIN[key]}`)
    .join('、')
}

/**
 * 当前这一步的待确认内容（内容已备好、只差人签字的那份）。
 * @param {any} state
 * @param {string} stage
 */
function pendingFor(state, stage) {
  const list = Array.isArray(state?.pending) ? state.pending : []
  return list.find(item => item?.stage === stage)
}

/**
 * 落盘过的某一步证据。
 * @param {any} state
 * @param {string} stage
 */
function recordedOf(state, stage) {
  const list = Array.isArray(state?.items) ? state.items : []
  return list.find(item => item?.stage === stage)?.evidence
}

export function renderRetrofit(state) {
  const total = Number(state?.stepsTotal ?? RETROFIT_STAGES.length) || RETROFIT_STAGES.length
  const done = Number(state?.stepsCompleted ?? 0) || 0
  if (state?.complete === true) {
    const concluded = (Array.isArray(state.items) ? state.items : []).find(item => item?.stage === 'conclude')
    const sentence = String(concluded?.evidence?.sentence ?? '').trim()
    return sentence.length > 0
      ? `这项目的"初衷 vs 实际"查清了：${sentence}`
      : '这项目的"初衷 vs 实际"查清了，结论等你问'
  }
  // 一件事都没做时，别写「未闭环（0/4 步）」——没人知道自己闭环什么。
  // 直接说清这是什么事、要不要我做。
  if (done <= 0) return '还没查过这项目的"当初想干什么、实际做成了什么"。要我查吗？'

  const stage = String(state?.stage ?? '')
  const plain = plainStage(stage)
  const waiting = pendingFor(state, stage)
  if (waiting !== undefined) {
    // 只说分类计数，不把 6 条正文塞进注入：注入预算有限，一屏字也劝退人。
    // 「要看清单吗」给的是入口，正文由 renderRetrofitPending 出。
    const findings = findingsOf(waiting.evidence)
    if (findings.length > 0) {
      return `"初衷 vs 实际"查到「${plain}」，${countPhrase(findings)}，等你点头。要看清单吗？`
    }
    const sentence = String(waiting?.evidence?.sentence ?? '').trim()
    if (sentence.length > 0) {
      return `"初衷 vs 实际"查到「${plain}」，草稿是「${sentence}」，等你点头。要看清单吗？`
    }
    return `"初衷 vs 实际"查到「${plain}」，有发现想跟你确认。等你点头。要看清单吗？`
  }
  return `"初衷 vs 实际"还在查，下一步看「${plain}」`
}

/**
 * 把待确认内容渲染成一份能读的清单（Markdown，给用户看，不是给机器解析）。
 *
 * 为什么另开一个函数而不塞进注入：注入一行只够说「3 件不该这样、2 件做了一半」，
 * 用户点头前得能读到「具体哪三件」。清单里的每一条都原样来自 journal，
 * 不转述、不归纳、不补写；没有内容就说没有。
 *
 * @param {any} state status() 的返回
 * @returns {string}
 */
export function renderRetrofitPending(state) {
  const list = Array.isArray(state?.pending) ? state.pending : []
  if (list.length === 0) {
    return '# 专项改造 · 等你确认的清单\n\n现在没有等你确认的事。'
  }

  const lines = ['# 专项改造 · 等你确认的清单', '']
  lines.push('这是"当初想干什么、实际做成了什么、该不该这样"查出来、需要你拍板的内容。')

  // 前面两步的结论要带上：不给人看初衷，人就无法判断「该不该这样」。
  const requirement = String(recordedOf(state, 'reverse-requirement')?.requirement ?? '').trim()
  const built = recordedOf(state, 'what-built')
  if (requirement.length > 0) lines.push('', `- 当初想干什么：${requirement}`)
  if (built !== null && typeof built === 'object' && (Array.isArray(built.built) || Array.isArray(built.notBuilt))) {
    const done = Array.isArray(built.built) ? built.built.length : 0
    const missing = Array.isArray(built.notBuilt) ? built.notBuilt.length : 0
    lines.push(`- 实际做成了什么：做成了 ${done} 项，没做 ${missing} 项`)
  }

  for (const waiting of list) {
    const plain = plainStage(waiting?.stage)
    const findings = findingsOf(waiting?.evidence)
    lines.push('', `## 等你确认：${plain}`, '')
    if (findings.length === 0) {
      lines.push('这一步的待确认内容不是逐条列出的形式，请让 AI 把这一步的证据原样贴出来再判断。')
      continue
    }
    lines.push(`${findings.length} 条发现：${countPhrase(findings)}。`, '')
    for (const verdict of VERDICT_ORDER) {
      const group = findings.filter(item => item?.verdict === verdict)
      if (group.length === 0) continue
      lines.push(`### ${VERDICT_PLAIN[verdict]}（${group.length} 条）`, '')
      for (const [index, item] of group.entries()) {
        const aspect = String(item?.aspect ?? '').trim()
        const why = String(item?.why ?? '').trim()
        const evidence = Array.isArray(item?.evidence)
          ? item.evidence.map(ref => String(ref ?? '').trim()).filter(ref => ref.length > 0).join('、')
          : String(item?.evidence ?? '').trim()
        lines.push(`${index + 1}. ${aspect.length > 0 ? aspect : '（这一条没写推导的是哪一面）'}`)
        if (why.length > 0) lines.push(`   - 为什么：${why}`)
        if (evidence.length > 0) lines.push(`   - 看哪里：${evidence}`)
      }
      lines.push('')
    }
  }

  const total = list.reduce((sum, waiting) => sum + findingsOf(waiting?.evidence).length, 0)
  // 下一步从阶段顺序推导，不写死「结论」：换了阶段表也不会说错。
  const at = STAGE_IDS.indexOf(String(list[0]?.stage ?? ''))
  const nextPlain = at >= 0 && at + 1 < STAGE_IDS.length ? plainStage(STAGE_IDS[at + 1]) : ''
  lines.push('## 签字之后会怎样', '')
  lines.push(nextPlain.length > 0
    ? `- 签了「${plainStage(list[0]?.stage)}」：这 ${total} 条记为这一步走完，接着进到「${nextPlain}」这一步。`
    : `- 签了「${plainStage(list[0]?.stage)}」：这 ${total} 条记为这一步走完。`)
  lines.push(nextPlain.length > 0
    ? `- 「${nextPlain}」也要你再签一次；两处都签完，四步才算查清，注入里才会出现结论句。`
    : '- 后面的步骤同样要你签字；都签完，四步才算查清。')
  lines.push('- 不签：内容一直挂在这里，不计入已走过的步数，也不会被当成结论使用。')
  lines.push('', '## 怎么签', '')
  lines.push('把「这一步我确认」连同你的称呼（或角色）告诉 AI，由它带回记录。确认人只能由你给——AI 不能替你写，也不能自己签。')
  return lines.join('\n')
}

/**
 * 把待确认的那一步整理成「只差一个确认人」的记录载荷：内容原样照抄，confirmedBy 留空。
 *
 * 留空是故意的：空串会被门拒绝（confirmedBy 必须非空），所以这份草稿
 * 不可能被当成已签字的记录直接塞回去——它只能被拿去给人填。
 *
 * @param {any} state status() 的返回
 * @returns {{ stage: string, evidence: any } | null} 没有待确认内容时返回 null
 */
export function signingDraft(state) {
  const waiting = (Array.isArray(state?.pending) ? state.pending : [])[0]
  if (waiting === null || waiting === undefined) return null
  const evidence = waiting?.evidence !== null && typeof waiting?.evidence === 'object' && !Array.isArray(waiting.evidence)
    ? waiting.evidence
    : {}
  return { stage: String(waiting?.stage ?? ''), evidence: { ...evidence, confirmedBy: '' } }
}
