/**
 * Role guards — a layer *added on top of* the five path guards, never a
 * replacement for them.
 *
 * The five guards in `src/index.js` are wrapped by `guarded()`, which fails
 * open: a guard that throws lets the call through with a warning. That is the
 * right trade for a judgement about a path, but the wrong trade for a
 * judgement about *who is calling*. A role that cannot be decided must not
 * silently become an authorised role.
 *
 * So role guards are fail-closed in exactly one place — this wrapper:
 *   - a role it cannot read is skipped (with a warning), not denied, because
 *     `exec.agent.role` is not wired up yet and denying every role-less call
 *     would freeze all ordinary development;
 *   - once a role *is* known and this guard targets it, `decide()` throwing
 *     means denial, with the role and the rule named in the reason.
 *
 * Keep the two boundaries distinct: five path guards stay fail-open (untouched),
 * every role guard added here is fail-closed.
 */
export { createAuditorGuard } from './auditor.js'
export { assertSubagentPrerequisites } from './subagent.js'
export { createWriteScopeGuard, DRAFT_CHANNEL, EMPTY_SCOPE } from './write-scope.js'

/**
 * 子 agent 角色值。它不是默认角色：只有 roles 映射显式写出该值、且显式开启
 * roleGuards 时守卫才命中；未映射会话的自述 role 会被剥掉，日常调用不被冻结。
 */
export const SUB_ROLE = 'sub'

/**
 * human 角色值。它不是可写进 roles 的配置值，只能由确认门记录里的
 * answeredBy 经显式 humans 映射派生——工具参数与 agent 自述永远无效。
 */
export const HUMAN_ROLE = 'human'

/**
 * @param {object} options
 * @param {string} options.role role this guard applies to, e.g. `auditor`
 * @param {(exec: any) => string | undefined | null | false} options.decide
 *        the role-specific judgement; returning text denies, returning nothing allows
 * @param {string} [options.rule] stable rule id used in denial reasons
 * @param {any} [options.log]
 * @returns {(exec: any) => string | undefined}
 */
export function createRoleGuard({ role, decide, rule, log } = {}) {
  if (typeof decide !== 'function') {
    throw new TypeError('coderef-dsh 角色 guard：decide 必须是函数')
  }
  const roleId = String(role ?? '').trim()
  if (roleId.length === 0) {
    throw new TypeError('coderef-dsh 角色 guard：缺少目标角色 role')
  }
  const fallbackRule = typeof decide.name === 'string' && decide.name.length > 0 && decide.name !== 'decide'
    ? decide.name
    : '未命名规则'
  const ruleId = String(rule ?? fallbackRule)
  const logger = log ?? console

  return function roleGuard(exec) {
    const actual = exec?.agent?.role
    if (actual === undefined || actual === null || String(actual).trim().length === 0) {
      logger.warn?.(`coderef-dsh 角色 guard：角色未知，跳过角色 guard（目标角色 ${roleId}，规则 ${ruleId}）`)
      return undefined
    }
    if (String(actual) !== roleId) return undefined

    /** @type {any} */
    let verdict
    try {
      verdict = decide(exec)
    } catch (error) {
      return [
        'coderef-dsh 角色 guard 拒绝：角色判定失败，拒绝操作（fail-closed）',
        `  角色：${roleId}`,
        `  规则：${ruleId}`,
        `  原因：decide() 抛出异常 ${String(error?.message ?? error)}`,
        '  说明：新增角色 guard 一律 fail-closed；现有五道路径 guard 仍 fail-open，二者单调叠加。',
      ].join('\n')
    }

    if (verdict === undefined || verdict === null || verdict === false) return undefined
    const text = typeof verdict === 'string' ? verdict : String(verdict?.reason ?? verdict)
    if (text.trim().length === 0) return undefined
    return [
      `coderef-dsh 角色 guard 拒绝：角色「${roleId}」违反规则「${ruleId}」`,
      ...text.split('\n').filter(line => line.length > 0).map(line => `  ${line}`),
    ].join('\n')
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function credentialMatches(credential, currentAction, nowMs) {
  if (credential === null || typeof credential !== 'object' || Array.isArray(credential)) return false
  const identity = String(credential.identity ?? credential.answeredBy ?? '').trim()
  if (identity.length === 0) return false

  // A legacy source string has no scope/time. It remains readable for audit,
  // but can never be converted into human authority.
  const issuedAt = Date.parse(String(credential.at ?? credential.issuedAt ?? ''))
  const expiresAt = Date.parse(String(credential.expiresAt ?? credential.expires_at ?? ''))
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= nowMs) return false

  const issueId = String(currentAction.issueId ?? currentAction.issue_id ?? '').trim()
  const stage = String(currentAction.stage ?? '').trim()
  if (issueId.length > 0) {
    if (String(credential.issueId ?? credential.issue_id ?? '') !== issueId) return false
    const action = String(currentAction.action ?? '').trim()
    if (action.length === 0 || String(credential.action ?? '') !== action) return false
    const contentHash = String(currentAction.contentHash ?? currentAction.content_hash ?? '').trim()
    if (contentHash.length > 0
        && String(credential.contentHash ?? credential.content_hash ?? '') !== contentHash) {
      return false
    }
  }
  if (stage.length > 0 && String(credential.stage ?? '') !== stage) return false
  return issueId.length > 0 || stage.length > 0
}

/**
 * Extract the narrow governed action from a host tool execution. Only tool
 * identity + model arguments already used by the guard are read; no identity
 * claim is taken from exec.agent.role or arguments.actor/confirmedBy.
 *
 * @param {any} exec
 * @param {{ contentHash?: string, stage?: string }} [hostContext] host-computed
 *        content fingerprint/stage; never take these from model arguments.
 * @returns {{ issueId?: string, action: string, contentHash?: string, stage?: string } | undefined}
 */
export function currentActionFromExec(exec, hostContext = {}) {
  const name = String(exec?.name ?? '')
  const args = exec?.arguments ?? exec?.args ?? {}
  if (name === 'coderef_gov_confirm') {
    if (String(args.mode ?? 'preview') !== 'sign') return undefined
    const issueId = String(args.issue_id ?? args.issueId ?? '').trim()
    if (issueId.length === 0) return undefined
    const contentHash = String(hostContext?.contentHash ?? '').trim()
    const stage = String(hostContext?.stage ?? '').trim()
    return {
      issueId,
      action: 'confirm',
      ...(contentHash ? { contentHash } : {}),
      ...(stage ? { stage } : {}),
    }
  }
  if (name !== 'coderef_gov_transition') return undefined
  const action = String(args.action ?? 'transition')
  const issueId = String(args.issue_id ?? args.issueId ?? '').trim()
  if (issueId.length === 0 || action === 'meta') return undefined
  if (action === 'reject') return { issueId, action: 'reject' }
  if (action !== 'transition') return undefined
  const toState = String(args.to_state ?? args.toState ?? '')
  if (toState === 'Confirmed') return { issueId, action: 'confirm' }
  if (['Fixing', 'Verified', 'Archived'].includes(toState)) {
    return { issueId, action: `transition:${toState}` }
  }
  return undefined
}

/**
 * 有效角色映射：普通角色只来自显式 roles 映射；human 只能由**当前动作匹配**
 * 的短期确认凭据派生。没有 currentAction 时绝不把历史确认汇总成整会话 human。
 *
 * 硬边界：
 *   - roles 里写 `session → human` 不直接生效；
 *   - 旧的 `session → answeredBy 字符串数组` 没有 issue/action/stage/expiry，
 *     只保留兼容读取，不参与提权；
 *   - 新凭据必须命中当前 issue+action（及可获得的内容指纹）或 stage，且未过期；
 *   - 不读取 exec.agent.role、arguments.role/actor/confirmedBy。
 *
 * @param {object} options
 * @param {any} [options.roles]
 * @param {Record<string, any>} [options.answeredBy]
 * @param {{ issueId?: string, action?: string, contentHash?: string, stage?: string }} [options.currentAction]
 * @param {string} [options.sessionId] active exec session for host-authenticated identity
 * @param {string} [options.authenticatedIdentity] identity supplied only by trusted host code
 * @param {number | (() => number) | Date} [options.now]
 * @returns {Record<string, string>}
 */
export function humanIdentityForAction({
  roles, answeredBy, currentAction, sessionId, authenticatedIdentity, now = Date.now,
} = {}) {
  const humanIdentities = new Set()
  if (isPlainObject(roles)) {
    for (const [key, value] of Object.entries(roles)) {
      if (typeof value === 'string' && value.trim() === HUMAN_ROLE && key.trim()) {
        humanIdentities.add(key.trim())
      }
    }
  }
  if (!isPlainObject(currentAction)) return ''
  const activeSession = String(sessionId ?? '').trim()
  const hostIdentity = String(authenticatedIdentity ?? '').trim()
  const issueId = String(currentAction.issueId ?? currentAction.issue_id ?? '').trim()
  const stage = String(currentAction.stage ?? '').trim()
  const action = String(currentAction.action ?? '').trim()
  const actionScoped = issueId.length > 0 ? action.length > 0 : stage.length > 0
  if (activeSession && hostIdentity && actionScoped && humanIdentities.has(hostIdentity)) {
    return hostIdentity
  }
  if (!isPlainObject(answeredBy)) return ''
  const nowValue = typeof now === 'function' ? now() : now instanceof Date ? now.getTime() : now
  const nowMs = Number(nowValue)
  const time = Number.isFinite(nowMs) ? nowMs : Date.now()
  for (const [session, sources] of Object.entries(answeredBy)) {
    if (activeSession && session !== activeSession) continue
    const list = Array.isArray(sources) ? sources : [sources]
    for (const credential of list) {
      if (!credentialMatches(credential, currentAction, time)) continue
      if (String(credential.sessionId ?? session) !== session) continue
      const identity = String(credential.identity ?? credential.answeredBy).trim()
      if (humanIdentities.has(identity)) return identity
    }
  }
  return ''
}

export function resolveEffectiveRoles(options = {}) {
  /** @type {Record<string, string>} */
  const effective = {}
  if (isPlainObject(options.roles)) {
    for (const [key, value] of Object.entries(options.roles)) {
      if (typeof value !== 'string') continue
      const role = value.trim()
      if (role === HUMAN_ROLE || role.length === 0) continue
      effective[key] = role
    }
  }
  if (!isPlainObject(options.currentAction)) return effective
  const identity = humanIdentityForAction(options)
  if (!identity) return effective
  const sessionId = String(options.sessionId ?? '').trim()
  if (sessionId) effective[sessionId] = HUMAN_ROLE
  const nowValue = typeof options.now === 'function'
    ? options.now()
    : options.now instanceof Date ? options.now.getTime() : options.now
  const nowMs = Number(nowValue)
  const time = Number.isFinite(nowMs) ? nowMs : Date.now()
  for (const [session, sources] of Object.entries(options.answeredBy ?? {})) {
    const list = Array.isArray(sources) ? sources : [sources]
    if (list.some(credential => String(credential?.identity ?? credential?.answeredBy ?? '') === identity
      && credentialMatches(credential, options.currentAction, time))) {
      effective[session] = HUMAN_ROLE
    }
  }
  return effective
}
