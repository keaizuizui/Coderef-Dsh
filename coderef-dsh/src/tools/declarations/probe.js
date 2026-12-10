/**
 * 七步探查链的模型入口：`coderef_probe`（status / advance / transition_l2）。
 *
 * 为什么单独声明一条（3.3 节）：探查链原来只是库函数，模型在对话里叫不到，
 * 只有 index.js 的 tools/execute 观察者在内部喂事件。第 5-7 步（变更防护、
 * 降噪、登记）需要人拍板/登记，模型没有任何显式入口；不接这条，注入里
 * "需要登记结论才能往下走" 就是一句没有路的话。
 *
 * 关键约束（src/skill/probe.js:478-486）：step 事件只认阶段机当前位置。
 * 所以 `advance` **绝不按工具名硬指某个阶段**，而是先问链 `status().stage`，
 * 再把 evidence 作为「当前这一步的证据」交给它。指错阶段会被判不可跳级，
 * 那是拒绝，不是推进。
 *
 * 更关键的一条：第 5-7 步绝不由观察者自动推进。这里只提供显式 `advance`，
 * 且空证据一律判否——"调了工具就算一步" 是明确禁止的伪造进度。
 * 工具的本地 backend 不转发内核：它驱动的是宿主侧链对象，不是 Python 内核；
 * 内核 menus 里没有 coderef_probe，声明成内核工具会造成"模型看得到、内核没有"。
 */
import { createProbeChain, PROBE_STAGES } from '../../skill/probe.js'
import { createStageMachine } from '../../skill/stages.js'

/** 三个模型动作；顺序即文档与测试的顺序。 */
export const PROBE_ACTIONS = Object.freeze(['status', 'advance', 'transition_l2'])

/** 第 5-7 步：只能带证据显式推进，绝不接受"工具跑过"这种自动证据。 */
const EXPLICIT_STAGES = new Set(['probe-guard', 'probe-denoise', 'probe-register'])

/** 证据上限：进阶段机的是摘要，不是整段日志。 */
const EVIDENCE_LIMIT = 400

/**
 * 宿主可以把真正的 probeChain 绑进来（index.js 里创建的那一条）。
 *
 * 为什么要有这个钩子：注册表在宿主建链之前就被构建（index.js:748 早于 936），
 * 构建期拿不到链实例。未绑定时工具用自建链，能独立回答 status/advance，但
 * **不等于改码闸用的那一条**——这点必须如实说，不能假装已经联动。
 * 绑定后每次调用都现取，晚绑定也生效。
 *
 * @type {any}
 */
let activeChain = null

/** @param {any} chain createProbeChain(...) 的返回值 */
export function bindProbeChain(chain) {
  activeChain = chain ?? null
  return activeChain
}

/** @returns {any} 当前绑定的链（未绑定返回 null） */
export function currentProbeChain() {
  return activeChain
}

/** 标题查表，只给展示用。 */
function titleOf(id) {
  return PROBE_STAGES.find(stage => stage.id === id)?.title ?? String(id ?? '未知步骤')
}

/**
 * 安全转字符串：M7 的合成夹具会往返回体里塞对象/数组，
 * 渲染时不能漏出 `[object Object]` / `undefined` 给模型。
 */
function scalar(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (value === null || value === undefined) return '?'
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return '?'
    }
  }
  return String(value)
}

/**
 * 当前阶段**之后**还差哪几步（已经留过证据的不算）。
 *
 * 停在 probe-verify 时应报出“还差三步”——变更防护、降噪、登记/升级，
 * 正好对应 3.2 节要说清的那三步；当前这步是否已留证另用 currentPending 表达。
 */
function missingAfter(state) {
  const steps = state?.steps ?? {}
  const at = PROBE_STAGES.findIndex(stage => stage.id === state?.stage)
  const from = at < 0 ? 0 : at + 1
  return PROBE_STAGES.slice(from).filter(stage => !steps[stage.id]).map(stage => stage.title)
}

/** 证据可能是 JSON 数组（核验步的 findings），也可能是人写的一句话。 */
function parseEvidence(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** status：说清停在哪、做完几步、之后还差哪几步。 */
function statusResult(state, session) {
  const stage = scalar(state?.stage)
  const missing = missingAfter(state)
  const parts = [
    `当前停在「${titleOf(stage)}」，已留证 ${scalar(state?.stepsCompleted)}/${scalar(state?.stepsTotal)} 步。`,
  ]
  if (state?.complete === true) parts.push('七步都有证据，可以往下走。')
  else {
    parts.push(missing.length > 0
      ? `当前这步之后还差 ${missing.length} 步：${missing.join('、')}。`
      : '当前这步之后没有未留证的步骤。')
    if (typeof state?.nextAction === 'string' && state.nextAction.length > 0) {
      parts.push(`当前这步：${state.nextAction}`)
    }
  }
  return {
    ok: true,
    action: 'status',
    session,
    stage,
    stageTitle: titleOf(stage),
    stepsCompleted: state?.stepsCompleted,
    stepsTotal: state?.stepsTotal,
    complete: state?.complete === true,
    missing,
    currentPending: !state?.steps?.[state?.stage],
    nextAction: typeof state?.nextAction === 'string' ? state.nextAction : '',
    advanced: false,
    allowed: state?.allowed === true,
    summary: parts.join(''),
  }
}

/**
 * advance：只推当前这一步。
 *
 * 证据是硬门槛：第 5-7 步由人或模型显式给证据才动，空证据直接拒绝。
 * 核验步（probe-verify）例外地要真 findings——链自己会调
 * coderef_verify_findings，纯文字证据不会变成确定性 verdict。
 */
async function advanceResult(chain, args, session, state) {
  const evidence = typeof args?.evidence === 'string' ? args.evidence.trim() : ''
  const current = scalar(state?.stage)
  const base = { action: 'advance', session, stage: current, advanced: false, allowed: false }
  const reject = reason => ({ ...base, ok: false, reason, summary: `未推进：${reason}` })

  if (current.length === 0) return reject('探查链没有可读的当前阶段，不能推进')
  if (state?.complete === true) {
    return {
      ...base,
      ok: true,
      stepsCompleted: state.stepsCompleted,
      stepsTotal: state.stepsTotal,
      missing: missingAfter(state),
      summary: '探查链已闭环，无需再推进。',
    }
  }
  if (evidence.length === 0) {
    // 这一步刻意不调 onChange：空证据进链只会被静默空判据拒掉，
    // 在这里先给人能读懂的理由，也免得"调了工具"被误算成走过一步。
    return reject('advance 必须带证据：空证据不能算走完一步')
  }

  // 不硬指阶段：stage 只能来自链自己报的当前位置（probe.js:478-486）。
  const event = {
    type: 'step',
    stage: current,
    status: 'ok',
    session,
    tool: 'coderef_probe',
    summary: evidence.slice(0, EVIDENCE_LIMIT),
    evidence,
  }
  if (current === 'probe-verify') {
    const parsed = parseEvidence(evidence)
    if (Array.isArray(parsed) && parsed.length > 0) event.findings = parsed
  }

  let verdict
  try {
    verdict = await chain.onChange(event)
  } catch (error) {
    return reject(`推进当前步骤时出错：${String(error?.message ?? error)}`)
  }
  const after = chain.status(session)
  const advanced = verdict?.advanced === true
  const accepted = advanced || verdict?.accepted === true || verdict?.complete === true
  const result = {
    ...base,
    ok: accepted,
    advanced,
    accepted,
    allowed: after?.allowed === true,
    stage: scalar(after?.stage),
    stepsCompleted: after?.stepsCompleted,
    stepsTotal: after?.stepsTotal,
    missing: missingAfter(after),
    evidence: evidence.slice(0, EVIDENCE_LIMIT),
    explicit: EXPLICIT_STAGES.has(current),
  }
  if (!accepted) {
    result.reason = `当前步骤未被接受：${scalar(verdict?.reason ?? '链没有给出理由')}`
    result.summary = `未推进：${result.reason}`
    return result
  }
  result.summary = advanced
    ? `已用证据推进「${titleOf(current)}」，现在停在「${titleOf(result.stage)}」；${result.missing.length > 0 ? `之后还差 ${result.missing.length} 步：${result.missing.join('、')}` : '后续步骤都已留证'}。`
    : `「${titleOf(current)}」已留证，链仍未闭环；${result.missing.length > 0 ? `之后还差 ${result.missing.length} 步：${result.missing.join('、')}` : '后续步骤都已留证'}。`
  return result
}

/** transition_l2：发现存量结构问题时升级，理由必须非空。 */
function transitionResult(chain, args, session, state) {
  const reason = (typeof args?.reason === 'string' ? args.reason : (typeof args?.evidence === 'string' ? args.evidence : '')).trim()
  const base = {
    action: 'transition_l2',
    session,
    stage: scalar(state?.stage),
    advanced: false,
    allowed: state?.allowed === true,
    stepsCompleted: state?.stepsCompleted,
    stepsTotal: state?.stepsTotal,
    missing: missingAfter(state),
  }
  if (reason.length === 0) {
    return { ...base, ok: false, reason: '升级 L2 必须给出存量结构问题的理由', summary: '未升级：缺少理由' }
  }
  if (typeof chain?.transitionToL2 !== 'function') {
    return { ...base, ok: false, reason: '探查链没有升级入口，无法登记 L2', summary: '未升级：链不可用' }
  }
  let verdict
  try {
    verdict = chain.transitionToL2(reason, session)
  } catch (error) {
    return { ...base, ok: false, reason: `升级 L2 时出错：${String(error?.message ?? error)}`, summary: '未升级：链报错' }
  }
  const transitioned = verdict?.transitioned === true
  return {
    ...base,
    ok: transitioned,
    transitioned,
    summary: transitioned
      ? `已登记升级 L2：${reason}`
      : `未升级：${scalar(verdict?.reason ?? '链没有给出理由')}`,
    ...(transitioned ? {} : { reason: scalar(verdict?.reason ?? '链没有给出理由') }),
  }
}

/**
 * 本地 backend：工厂只认 `{call}`，这里把调用落到宿主侧链对象上。
 * 不转发内核——内核没有 coderef_probe，转发只会得到"工具不存在"。
 */
async function runProbe(chain, args) {
  if (chain === null || typeof chain?.status !== 'function') {
    return { ok: false, action: 'status', reason: '探查链不可用', summary: '探查链不可用' }
  }
  const action = typeof args?.action === 'string' ? args.action.trim() : ''
  const sessionRaw = typeof args?.session === 'string' ? args.session.trim() : ''
  const session = sessionRaw.length > 0 ? sessionRaw : 'global'
  if (!PROBE_ACTIONS.includes(action)) {
    return { ok: false, action, reason: `未知 action：${action || '（空）'}`, summary: '未执行：action 不合法' }
  }
  let state
  try {
    state = chain.status(session)
  } catch (error) {
    return { ok: false, action, reason: `读取进度失败：${String(error?.message ?? error)}`, summary: '未执行：读不到进度' }
  }
  if (action === 'status') return statusResult(state, session)
  if (action === 'transition_l2') return transitionResult(chain, args, session, state)
  return advanceResult(chain, args, session, state)
}

/**
 * 内容断言：只放行"确实说过停在哪、做完几步"的回答。
 * 空壳 / 错误信封 / 半截 JSON 一律判否，不能让模型把失败读成进度。
 */
export function assertProbe(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '探查链返回的不是对象，无法确认进度' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: false, reason: `探查链返回错误：${result.error ?? '未说明原因'}` }
  }
  if (result.ok !== true) {
    return { ok: false, reason: typeof result.reason === 'string' && result.reason.length > 0 ? result.reason : '探查链未接受这次调用' }
  }
  if (!PROBE_ACTIONS.includes(result.action)) {
    return { ok: false, reason: `返回体没有合法的 action（${scalar(result.action)}），无法确认执行了哪个动作` }
  }
  if (typeof result.summary !== 'string' || result.summary.trim().length === 0) {
    return { ok: false, reason: '返回体缺少可读摘要' }
  }
  if (typeof result.stage !== 'string' || result.stage.length === 0) {
    return { ok: false, reason: '返回体没有当前阶段，不能证明问的是哪一步' }
  }
  if (!Number.isFinite(result.stepsTotal) || result.stepsTotal <= 0) {
    return { ok: false, reason: '返回体缺少 stepsTotal，七步进度无法核对' }
  }
  if (!Number.isFinite(result.stepsCompleted) || result.stepsCompleted < 0) {
    return { ok: false, reason: '返回体缺少 stepsCompleted，七步进度无法核对' }
  }
  if (!Array.isArray(result.missing)) {
    return { ok: false, reason: '返回体缺少 missing 列表，说不清还差哪几步' }
  }
  if (typeof result.advanced !== 'boolean' || typeof result.allowed !== 'boolean') {
    return { ok: false, reason: '返回体缺少 advanced/allowed，无法判断是否真的推进' }
  }
  if (result.action === 'advance' && result.advanced === true
    && (typeof result.evidence !== 'string' || result.evidence.trim().length === 0)) {
    // 空证据不得被报成"已推进"——这是第 5-7 步最要紧的一条防线。
    return { ok: false, reason: '返回体声称已推进但没带证据，不能算一步' }
  }
  return { ok: true, summary: result.summary }
}

/** 渲染成人话：不裸 JSON，不说阶段 id 之外的内部机制。 */
export function renderProbe(result) {
  const lines = [scalar(result?.summary)]
  lines.push(`停在哪：${titleOf(result?.stage)}`)
  lines.push(`进度：${scalar(result?.stepsCompleted)}/${scalar(result?.stepsTotal)} 步`)
  if (Array.isArray(result?.missing) && result.missing.length > 0) {
    lines.push(`当前这步之后还差 ${result.missing.length} 步：${result.missing.map(scalar).join('、')}`)
  }
  if (typeof result?.nextAction === 'string' && result.nextAction.length > 0) {
    lines.push(`当前这步：${result.nextAction}`)
  }
  if (result?.advanced === true) lines.push('本次已推进；每一步都要有证据，不会自动算一步。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * @param {object} options
 * @param {{ call: Function }} [options.backend] 内核桥（核验步要真调 coderef_verify_findings）
 * @param {string | (() => string)} [options.projectRoot]
 * @param {number} [options.timeoutMs]
 * @param {any} [options.probeChain] 测试/宿主可注入同一条链
 * @returns {any} 工厂规格
 */
export function probeToolSpec({ backend, projectRoot, timeoutMs = 60_000, probeChain } = {}) {
  // 兜底链：注册表构建早于宿主建链，这里必须能独立回答；
  // 宿主调用 bindProbeChain 后，下面每次执行都会现取那条真链。
  const fallbackChain = probeChain ?? createProbeChain({
    stages: createStageMachine({ stages: PROBE_STAGES }),
    backend,
    projectRoot,
  })
  const resolveChain = () => probeChain ?? activeChain ?? fallbackChain
  const localBackend = {
    available: true,
    async call(name, args) {
      if (name !== 'coderef_probe') throw new Error(`coderef_probe 不转发 ${name} 到内核`)
      return runProbe(resolveChain(), args)
    },
  }
  return {
    name: 'coderef_probe',
    kernelTool: 'coderef_probe',
    description: [
      '查看或显式推进"改码前先看清"的七步探查链。',
      'action=status 报当前停在哪、已留证几步、之后还差哪几步；',
      'action=advance 用 evidence 带证据推进当前这一步（先问链停在哪，绝不跳级）；',
      'action=transition_l2 用 reason 登记存量结构问题升级 L2。',
      '第 5 步变更防护、第 6 步降噪、第 7 步登记必须由人或模型显式带证据推进，空证据会被拒；',
      '工具跑过本身不算一步，也没有定时器或观察者替这些步骤拍板。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: PROBE_ACTIONS,
          description: '动作：status 看进度；advance 带证据推进当前步；transition_l2 登记升级理由。',
        },
        evidence: {
          type: 'string',
          description: '推进证据：比对结果、白名单条目、登记内容；核验步可传 findings 的 JSON 数组。不可为空。',
        },
        reason: {
          type: 'string',
          description: '升级 L2 的存量结构问题理由；只有存量问题会被登记，小问题不升级。',
        },
        session: {
          type: 'string',
          description: '会话 id；留空按全局会话处理。不同会话的进度互不影响。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    ctx: { backend: localBackend, projectRoot },
    timeoutMs,
    buildArgs: (args, ctx) => {
      const action = typeof args?.action === 'string' ? args.action.trim() : ''
      if (!PROBE_ACTIONS.includes(action)) {
        // 必填缺失要用人话拒绝，不许静默填 '' 发给内核。
        throw new Error('coderef_probe: action 必须是 status / advance / transition_l2')
      }
      const session = typeof args?.session === 'string' ? args.session.trim() : ''
      return {
        project_path: ctx?.projectRoot,
        action,
        session: session.length > 0 ? session : 'global',
        evidence: typeof args?.evidence === 'string' ? args.evidence : '',
        reason: typeof args?.reason === 'string' ? args.reason : '',
      }
    },
    assert: assertProbe,
    render: renderProbe,
  }
}
