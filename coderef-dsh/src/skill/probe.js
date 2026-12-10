/**
 * L1 探查链（coderef-probe）的机制化：变更触发 → 策略路由 → 增量探查 →
 * 确定性核验 → 变更防护 → 降噪 → 登记/升级。5.x 把这七步写在 SKILL.md 里，
 * 本模块让其中的「不许跳过」「不许把空当通过」成为可返回的拒绝理由。
 *
 * 能机制化：
 *   1. 改码前必须先走探查链——改码前事件启动链，未走完一律返回 allowed:false 与具体缺步理由。
 *   2. 核验步强制调 coderef_verify_findings——unverifiable / partially_confirmed /
 *      file_exists_only / 后台 running 都不算通过，只有确定性 verdict 才放行。
 *   3. 静默空不算「探查无问题」——每一步都要有非空 status 和非空载荷；0、空、无 status 一律拒绝。
 *   4. 存量结构问题升级 L2——transitionToL2 命中结构问题特征才触发，并原样记下 reason。
 *   5. 阶段位置只从传入的 stages 阶段机读写——不可跳级、未确认不得前进沿用 stages.js 的性质。
 * 只能 inject：
 *   1. 改前看梦——只提醒去看梦，不复制梦内容；梦由内核注入。
 *   2. 策略路由的实际结论——该增量还是全量由 audit_advisor 内核判定，本模块只要求路由步非空。
 *   3. 变更防护拦下了什么——能力签名对比在 change_guard 内核，本模块只认结果不空。
 * 必须留给人：
 *   1. 论断语义结论对不对——判不准：verdict 只证明引用目标存在，语义正确性人判。
 *   2. 哪条真是误报——判不准：降噪步只要求有结论，白名单准入由人拍板。
 *   3. 是否立项 L2 五阶段——本链只升级并记录 reason，立不立项、怎么立项归治理链与人。
 */

/** 探查链的阶段定义；顺序即契约，交给 createStageMachine 使用。 */
export const PROBE_STAGES = Object.freeze([
  Object.freeze({ id: 'probe-trigger', title: '变更触发', requiresConfirmation: false }),
  Object.freeze({ id: 'probe-route', title: '策略路由', requiresConfirmation: false }),
  Object.freeze({ id: 'probe-scan', title: '增量探查', requiresConfirmation: false }),
  Object.freeze({ id: 'probe-verify', title: '确定性核验', requiresConfirmation: false }),
  Object.freeze({ id: 'probe-guard', title: '变更防护', requiresConfirmation: false }),
  Object.freeze({ id: 'probe-denoise', title: '降噪', requiresConfirmation: false }),
  Object.freeze({ id: 'probe-register', title: '登记/升级', requiresConfirmation: false }),
])

const IDS = Object.freeze(PROBE_STAGES.map(stage => stage.id))
const FIRST = IDS[0]
const LAST = IDS[IDS.length - 1]

/** 改码前事件的特征；命中即要求走 probe 链。 */
const PRE_CHANGE_RE = /改码前|改代码前|提交前|改前|pre[-_ ]?(edit|change|code|commit)|before[-_ ]?(code|edit|commit)|precommit/i

/** 存量结构问题（非本次引入）的特征；L2 升级只认这些。 */
const STRUCTURAL_RE = /存量|历史遗留|非本次引入|重复|孪生|游离|越界|duplicate|twin|orphan|out[-_ ]?of[-_ ]?bound|legacy/i

/** 与 src/tools/declarations/verify-findings.js 一致：只有这两个 bucket 是确定性结论。 */
const DEFINITIVE_VERDICTS = new Set(['confirmed', 'refuted', '已证实', '已驳回'])

/** 无 status / 未完成 / 明确跳过，都算静默空。 */
const SILENT_STATUSES = new Set(['none', 'empty', 'silent', 'unknown', 'skip', 'skipped', 'null', 'undefined', 'running', 'pending'])

const STATUS_FIELDS = Object.freeze(['status', 'state'])
const KIND_FIELDS = Object.freeze(['type', 'kind', 'event', 'phase'])
/**
 * 数组载荷里哪些字段算「有证据」。
 *
 * `paths` 必须在这里：宿主把一次真正落盘的写操作喂过来时，事件形状是
 * `{ type:'pre-change', tool, paths:[...] }`（见 src/index.js 的 tools/execute
 * 观察者），它没有 findings/报告，只有「动了哪几个文件」。那串路径本身就是
 * 「这次要改什么」的证据——之前不在名单里，于是宿主每喂一次都被判成
 * 「静默空」，链永远停在第一步：接线是通的，判断把它全拒了。
 */
const ARRAY_PAYLOAD = Object.freeze(['paths', 'findings', 'claims', 'evidence', 'signals', 'changes', 'artifacts', 'items', 'results', 'issues', 'whitelist'])
const TEXT_PAYLOAD = Object.freeze(['report', 'summary', 'detail', 'note', 'explanation', 'reason', 'scope', 'strategy', 'path', 'file', 'description'])

/**
 * @param {any} event
 * @returns {string} session id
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
  const missing = IDS.filter(id => !present.has(id))
  if (missing.length > 0) return `传入的 stages 阶段机不含探查链阶段：${missing.join('、')}`
  return ''
}

/**
 * @param {string} id
 * @returns {string} 阶段标题
 */
function titleOf(id) {
  return PROBE_STAGES.find(stage => stage.id === id)?.title ?? id
}

/**
 * 阶段 id → 这一步到底在干什么（说人话）。
 *
 * 「变更触发 / 策略路由 / 增量探查」是流程内部的名字，读注入的人关心的是
 * 「走到哪、还差什么、我要不要动手」。所以每个 id 都换成一句动词句。
 * 这里只放能直接讲清的动作，不讲机制（不讲「阶段机」「断言」「bucket」）。
 */
const STAGE_PLAIN = Object.freeze({
  'probe-trigger': '先弄清这次到底要改什么',
  'probe-route': '定这次是全查一遍还是只查改动附近',
  'probe-scan': '把要改的地方翻一遍，记下看到的问题',
  'probe-verify': '逐条核对这些结论有没有真凭实据',
  'probe-guard': '看这次改动会不会顺带碰坏别处',
  'probe-denoise': '把明显误报的挑出来扔掉',
  'probe-register': '把这次的结论记下来，老问题另外登记',
})

/**
 * 每个阶段「靠什么才会往前走」。
 *
 * 这一段是 12-08 补的，起因很具体：链上七步里，宿主只有**一个**可靠信号——
 * 「一次写操作真的落盘了」（src/index.js:864-883 的 tools/execute 观察者，
 * 事件形状 { type:'pre-change', tool, paths }）。它足以把第一步「变更触发」
 * 记下来并推进到第二步，再往后就没有事实会送到这里了：
 *   - 策略路由要 coderef_audit_advisor 的结论；
 *   - 增量探查要 coderef_scan 的结论；
 *   - 确定性核验要 coderef_verify_findings 的结论；
 *   - 变更防护由 change_guard 在改动时比对；
 *   - 降噪要人拍板白名单，登记归治理链与人。
 * 这些结论**没有任何调用方喂给 onChange**（宿主只喂写操作那一种事件），
 * 所以调工具本身并不会让链前进。按「不许硬造」的规矩，本模块不替它们编造
 * 进度。6.x 有了 coderef_probe 这个显式入口后，文案改成说清"谁把什么记进来、
 * 用哪个工具推进"；**自动记录通路仍然没接**，不能说成"调了就会前进"。
 */
const NEXT_ACTION = Object.freeze({
  'probe-trigger': '真写或改一个文件，它就会自己开始',
  'probe-route': '把审计策略（全查还是只查改动附近）的结论登记进来才能往下走',
  'probe-scan': '把翻查结果登记进来才能往下走',
  // 三步之后的路必须一次说清：变更防护、降噪、登记/升级，谁做什么、用什么工具推进。
  // 不用「等你拍板」这类向人要决定的措辞——auto 模式下没有人在等这个决定。
  'probe-verify': '先用核验结论推进当前这步：把 findings 作为证据交给 coderef_probe 的 action=advance；之后还差三步——变更防护要登记比对结果、降噪要登记误报结论、登记/升级要把结论登记下来并按存量结构问题升级 L2；这三步都用 coderef_probe 的 action=advance 带证据推进，不靠工具调用自动算一步',
  'probe-guard': '把变更防护的比对结果登记进来才能往下走',
  'probe-denoise': '把误报判定与白名单条目登记进来才能往下走',
  'probe-register': '把结论登记下来才能往下走；发现存量结构问题时改用 coderef_probe 的 action=transition_l2 登记升级理由',
})

/**
 * 注入里那一行「摸底进度」。
 *
 * 原文案是「探查链：未闭环（0/7 步）；当前停在「probe-trigger」」——
 * 三处都听不懂：「链」「未闭环」「probe-trigger」是内部标识，读者既不知道
 * 这件事跟自己有什么关系，也不知道现在能做什么。所以改成：
 * 这是干什么 → 现在到哪 → 要不要我往下走。数字只保留「已经做完几步」，
 * 不做任何「多少步算差」的判断（那不该由插件替人定）。
 *
 * @param {ReturnType<typeof createProbeChain>['status']} [status]
 * @returns {string} 一行，可能就是 '' 的替代（调用方只在有状态时调用）
 */
export function probeNote(status) {
  const total = Number.isFinite(status?.stepsTotal) && status.stepsTotal > 0
    ? status.stepsTotal
    : IDS.length
  const done = Number.isFinite(status?.stepsCompleted) ? status.stepsCompleted : 0

  if (status?.complete === true) {
    return '[摸底] 动手改代码前该看清的几件事，这次都看完了，可以动手了。'
  }

  const plain = STAGE_PLAIN[status?.stage]
  const where = typeof plain === 'string' ? `卡在「${plain}」` : '停在一个我说不出名字的步骤上'
  // 把「等什么」说出来：没有它，读者只会以为进度条自己会走（它不会）。
  const action = typeof status?.nextAction === 'string' && status.nextAction.length > 0
    ? status.nextAction
    : null

  if (done === 0) {
    return `[摸底] 动手改代码前，我本该带你先把「这次改什么、会碰坏哪儿」看清楚。现在一步都还没做，第一件是「${plain ?? '先弄清要改什么'}」${action === null ? '' : `——${action}`}。要我带着往下走吗？`
  }
  // 第一步之后没有自动通路：不说「调了工具就会前进」，但要把显式入口说清——
  // 工具已经接上了，自动记录通路还没接，两件事不能混为一谈。
  return `[摸底] 「先看清再动手」这套流程已经做完 ${done} 步（共 ${total} 步），${where}，还没走完。${action === null ? '' : `${action}；用 coderef_probe 的 action=advance 带证据显式推进（自动记录通路还没接）。`}`
}

/**
 * @param {any} event
 * @returns {'step' | 'pre-change' | 'none'}
 */
function classify(event) {
  if (event === null || typeof event !== 'object') return 'none'
  const named = []
  for (const field of KIND_FIELDS) {
    if (typeof event[field] === 'string') named.push(event[field])
  }
  // 显式给出阶段，就是要推进哪一步。
  const explicit = String(event.stage ?? event.probeStage ?? '')
  if (IDS.includes(explicit)) return 'step'
  if (named.some(value => PRE_CHANGE_RE.test(value))) return 'pre-change'
  const haystack = []
  for (const [key, value] of Object.entries(event)) {
    if (KIND_FIELDS.includes(key)) continue
    if (typeof value === 'string') haystack.push(value)
  }
  return haystack.join(' ').length > 0 && PRE_CHANGE_RE.test(haystack.join(' ')) ? 'pre-change' : 'none'
}

/**
 * 载荷是否非空。0 / 空数组 / 空字符串都不算证据。
 *
 * @param {any} event
 * @returns {boolean}
 */
function hasPayload(event) {
  for (const field of ARRAY_PAYLOAD) {
    if (Array.isArray(event?.[field]) && event[field].length > 0) return true
  }
  for (const field of TEXT_PAYLOAD) {
    if (typeof event?.[field] === 'string' && event[field].trim().length > 0) return true
  }
  if (event?.result && typeof event.result === 'object' && Object.keys(event.result).length > 0) return true
  if (Array.isArray(event?.result) && event.result.length > 0) return true
  return false
}

/**
 * 通用步骤的「非静默」检查。
 *
 * @param {any} event
 * @param {string} title 阶段标题，写进拒绝理由
 * @returns {{ ok: true, status: string } | { ok: false, reason: string }}
 */
function checkStep(event, title) {
  const raw = STATUS_FIELDS.map(field => event?.[field]).find(value => typeof value === 'string')
  const status = typeof raw === 'string' ? raw.trim() : ''
  if (status.length === 0 || SILENT_STATUSES.has(status.toLowerCase())) {
    return { ok: false, reason: `「${title}」步无有效 status（收到 ${JSON.stringify(raw ?? null)}），静默空不算通过` }
  }
  if (!hasPayload(event)) {
    const zero = event?.count === 0 || event?.total === 0
      ? `（收到 count=${event.count ?? event.total}）`
      : (Array.isArray(event?.findings) && event.findings.length === 0 ? '（findings=[]）' : '')
    return { ok: false, reason: `「${title}」步 status=${status} 但无 findings/报告/证据${zero}，静默空不算通过` }
  }
  return { ok: true, status }
}

/**
 * 解析 coderef_verify_findings 的返回。只认确定性 verdict；
 * unverifiable / partially_confirmed / file_exists_only / running 全不通过。
 *
 * @param {any} result
 * @returns {{ ok: true, verdicts: string[] } | { ok: false, reason: string }}
 */
function readVerdicts(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '核验返回体不是对象，没有 verdict' }
  }
  if (result.status === 'running' || typeof result.task_id === 'string') {
    return { ok: false, reason: '核验被后台化（running/task_id），没有确定性 verdict' }
  }
  if (result.ok === false || typeof result.error === 'string' && result.error.length > 0) {
    return { ok: false, reason: `内核拒绝核验或报错：${result.error ?? result.summary ?? '未提供原因'}` }
  }

  if (Array.isArray(result.results)) {
    if (result.results.length === 0) return { ok: false, reason: '核验 results 为空，没有核验任何一条论断' }
    const verdicts = []
    for (const [index, finding] of result.results.entries()) {
      const verdict = typeof finding?.verdict === 'string' ? finding.verdict.trim() : ''
      if (!DEFINITIVE_VERDICTS.has(verdict)) {
        return { ok: false, reason: `第 ${index + 1} 条论断 verdict=${JSON.stringify(verdict || null)}，无法核验不算通过` }
      }
      if (typeof finding.reason !== 'string' || finding.reason.trim().length === 0) {
        return { ok: false, reason: `第 ${index + 1} 条核验结果缺少 reason，视为静默空` }
      }
      if (finding.evidence === null || finding.evidence === undefined) {
        return { ok: false, reason: `第 ${index + 1} 条核验结果缺少 evidence，视为静默空` }
      }
      verdicts.push(verdict)
    }
    return { ok: true, verdicts }
  }

  const verdict = typeof result.verdict === 'string' ? result.verdict.trim() : ''
  if (verdict.length === 0) return { ok: false, reason: '核验返回体既无 results 也无 verdict，视为静默空' }
  if (!DEFINITIVE_VERDICTS.has(verdict)) {
    return { ok: false, reason: `verdict=${JSON.stringify(verdict)}，无法核验不算通过` }
  }
  return { ok: true, verdicts: [verdict] }
}

/**
 * 创建 L1 探查链。阶段位置与推进完全交给传入的 stages 阶段机，本模块只
 * 另存每步的证据数据与 L2 升级记录，不建第二套状态机。
 *
 * @param {object} options
 * @param {any} options.stages createStageMachine({ stages: PROBE_STAGES }) 的实例
 * @param {{ call: (name: string, args?: any, opts?: any) => Promise<any> }} options.backend
 * @param {string | (() => string)} options.projectRoot 被测项目路径
 * @param {any} [options.log]
 * @returns {{
 *   onChange: (event: any) => Promise<any>,
 *   status: (sessionId?: string) => any,
 *   transitionToL2: (reason: any, sessionId?: string) => any,
 *   stages: any,
 * }}
 */
export function createProbeChain({ stages, backend, projectRoot, log } = {}) {
  /** @type {Map<string, Map<string, any>>} session -> stageId -> evidence */
  const evidence = new Map()
  /** @type {Map<string, Array<{ reason: string, stage: string }>>} */
  const l2Transitions = new Map()
  const root = () => (typeof projectRoot === 'function' ? projectRoot() : projectRoot)

  const bucket = session => {
    let value = evidence.get(session)
    if (value === undefined) {
      value = new Map()
      evidence.set(session, value)
    }
    return value
  }
  const record = (session, stageId, data) => bucket(session).set(stageId, data)
  const has = (session, stageId) => bucket(session).has(stageId)

  /**
   * @param {string} session
   * @param {any} extra
   * @returns {any}
   */
  function decision(session, extra = {}) {
    const usable = machineProblem(stages) === ''
    const stageId = usable ? stages.current(session) : ''
    return {
      required: true,
      allowed: false,
      advanced: false,
      stage: stageId,
      summary: usable ? stages.summary(session) : '',
      ...extra,
    }
  }

  /**
   * 链是否已闭环：末阶段已到 + 七个阶段都留过非空证据。
   *
   * @param {string} session
   */
  function completion(session) {
    const position = stages.position(session)
    const done = IDS.filter(id => has(session, id)).length
    const complete = position.stageId === LAST && done === IDS.length
    return { complete, done, total: IDS.length, position }
  }

  /**
   * 走一步：先问阶段机能不能进，再进。不绕过 canEnter 的不可跳级约束。
   *
   * @param {string} session
   * @param {string} nextId
   */
  function enter(session, nextId) {
    if (!stages.canEnter(session, nextId)) {
      return { advanced: false, reason: `阶段机拒绝进入「${titleOf(nextId)}」：可能跳级或当前阶段未获确认` }
    }
    const result = stages.enter(session, nextId)
    if (result.entered !== true) return { advanced: false, reason: result.reason ?? '阶段机拒绝推进' }
    return { advanced: true }
  }

  /**
   * 核验步：强制调用内核，绝不采信事件里自带的 verdict。
   *
   * @param {string} session
   * @param {any} event
   */
  async function verifyStep(session, event) {
    const findings = event?.findings ?? event?.claims ?? bucket(session).get('probe-scan')?.findings
    if (!Array.isArray(findings) || findings.length === 0) {
      return decision(session, { reason: '「确定性核验」步缺少 findings（静默空），不能视为核验通过' })
    }
    if (backend === null || typeof backend !== 'object' || typeof backend.call !== 'function') {
      return decision(session, { reason: '没有 backend.call，无法调用 coderef_verify_findings，核验未通过' })
    }
    let result
    try {
      // background:false 与 verify-findings 声明一致：后台化只会回答 task_id，不是 verdict。
      result = await backend.call('coderef_verify_findings', {
        project_path: root(),
        findings,
        background: false,
      }, { timeoutMs: 300_000 })
    } catch (error) {
      return decision(session, { reason: `coderef_verify_findings 调用失败：${String(error?.message ?? error)}` })
    }
    const parsed = readVerdicts(result)
    if (!parsed.ok) return decision(session, { reason: `核验未通过：${parsed.reason}` })
    record(session, 'probe-verify', { status: 'ok', tool: 'coderef_verify_findings', verdicts: parsed.verdicts })
    return { ok: true, verdicts: parsed.verdicts }
  }

  /**
   * 处理一次「正在完成当前阶段」的事件。
   *
   * @param {string} session
   * @param {string} current
   * @param {any} event
   */
  async function handleStep(session, current, event) {
    if (current === 'probe-verify') {
      const verified = await verifyStep(session, event)
      if (verified.ok !== true) return verified
    } else {
      const checked = checkStep(event, titleOf(current))
      if (!checked.ok) return decision(session, { reason: checked.reason })
      record(session, current, { status: checked.status, ...event })
    }

    if (current === LAST) {
      const { complete, done, total } = completion(session)
      return decision(session, {
        accepted: true,
        advanced: false,
        allowed: complete,
        complete,
        reason: complete
          ? '探查链已闭环，允许继续改码'
          : `登记步已记录，但链仍未闭环（${done}/${total} 步有证据）`,
      })
    }

    const nextId = IDS[IDS.indexOf(current) + 1]
    const moved = enter(session, nextId)
    if (!moved.advanced) return decision(session, { reason: moved.reason })
    return decision(session, {
      advanced: true,
      accepted: true,
      stage: stages.current(session),
      reason: `已完成「${titleOf(current)}」，进入「${titleOf(nextId)}」；探查链尚未走完，不得继续改码`,
    })
  }

  /**
   * 未走完时的拒绝理由，具体到停在哪一步、还差几步。
   *
   * @param {string} session
   */
  function gate(session) {
    const { complete, done, total, position } = completion(session)
    if (complete) {
      return decision(session, {
        complete: true,
        allowed: true,
        reason: '探查链已闭环（七步均有非空证据且核验通过），允许继续改码',
      })
    }
    const missing = IDS.filter(id => !has(session, id)).map(titleOf)
    return decision(session, {
      complete: false,
      allowed: false,
      reason: `改码前必须走完探查链：当前停在「${titleOf(position.stageId)}」，已留证 ${done}/${total} 步，尚缺：${missing.join('、')}`,
    })
  }

  /**
   * 改码前事件 → 要求走 probe 链并启动它；链上步骤事件 → 推进并核验。
   *
   * @param {any} event
   * @returns {Promise<any>}
   */
  async function onChange(event) {
    const session = sessionOf(event)
    const problem = machineProblem(stages)
    if (problem) return decision(session, { reason: problem })

    const kind = classify(event)
    if (kind === 'none') {
      return {
        required: false,
        allowed: true,
        advanced: false,
        stage: stages.current(session),
        reason: '非改码前事件，probe 链不拦截',
      }
    }

    if (kind === 'step') {
      const target = String(event.stage ?? event.probeStage)
      const current = stages.current(session)
      if (target !== current) {
        return decision(session, {
          reason: `步骤与阶段机位置不符：当前在「${titleOf(current)}」，收到的是「${titleOf(target)}」；不可跳级`,
        })
      }
      return handleStep(session, current, event)
    }

    // 改码前事件：第一次触发时把「变更触发」步记下并推进到路由步。
    if (stages.current(session) === FIRST && !has(session, FIRST)) {
      const checked = checkStep({ ...event, status: 'ok' }, titleOf(FIRST))
      if (!checked.ok) return decision(session, { reason: checked.reason })
      record(session, FIRST, { status: 'ok', event })
      const moved = enter(session, IDS[1])
      if (!moved.advanced) return decision(session, { reason: moved.reason })
      const pending = gate(session)
      return { ...pending, triggered: true, reason: `已触发探查链：${pending.reason}` }
    }
    return gate(session)
  }

  /**
   * 发现存量结构问题 → 升级 L2 并记下原因；小问题不升级。
   *
   * @param {any} reason
   * @param {string} [sessionId]
   */
  function transitionToL2(reason, sessionId = 'global') {
    const session = String(sessionId)
    const text = typeof reason === 'string'
      ? reason.trim()
      : String(reason?.reason ?? reason?.detail ?? '').trim()
    if (text.length === 0) return { transitioned: false, reason: '未提供升级理由，不能升级 L2' }
    if (!STRUCTURAL_RE.test(text)) {
      return {
        transitioned: false,
        reason: `不是存量结构问题（${text.slice(0, 40)}），L1 不升级 L2；本次改动引入的小问题走治理库即时闭环`,
      }
    }
    const stage = stages.current(session)
    const entry = { reason: text, stage }
    const list = l2Transitions.get(session) ?? []
    list.push(entry)
    l2Transitions.set(session, list)
    log?.info?.(`coderef-probe：存量结构问题升级 L2（${stage}）：${text}`)
    return { transitioned: true, target: 'L2', reason: text, stage }
  }

  /**
   * @param {string} [sessionId]
   */
  function status(sessionId = 'global') {
    const session = String(sessionId)
    const { complete, done, total, position } = completion(session)
    const steps = Object.fromEntries(IDS.map(id => [id, has(session, id) ? bucket(session).get(id).status : null]))
    return {
      sessionId: session,
      stage: position.stageId,
      position,
      summary: stages.summary(session),
      complete,
      allowed: complete,
      // 「靠什么才前进」与「停在哪」一起给：注入要能把下一步说成具体动作。
      nextAction: complete ? '' : (NEXT_ACTION[position.stageId] ?? ''),
      steps,
      stepsCompleted: done,
      stepsTotal: total,
      l2Transitions: [...(l2Transitions.get(session) ?? [])],
      stages,
    }
  }

  return { onChange, status, transitionToL2, stages }
}
