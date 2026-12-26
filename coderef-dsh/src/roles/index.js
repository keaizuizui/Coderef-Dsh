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
export { createReviewerGuard, REVIEWER_ROLE, REVIEW_ALLOWED, REVIEW_DENIED } from './reviewer-guard.js'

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

/**
 * 有效角色映射：普通角色只来自显式 roles 映射；human 是 roles 里的新合法值，
 * 但它的 key 是人侧身份（answeredBy 的取值），不是会话 id。会话只有在确认门
 * 记录里拿到命中该身份的 answeredBy，才会在有效映射里得到 human。
 *
 * 三条硬边界：
 *   - roles 里写 `session → human` 不会直接生效——「说自己是人」不构成人会话；
 *   - 不接收 exec，工具参数与 exec.agent.role 自述没有任何入口；
 *   - 没有 answeredBy（跳过 / 调整 / 超时 / 未问过）就得不到 human。
 *
 * 其余角色值（auditor / main_ai / primary / sub 等）沿用原映射，不新增校验，
 * 以免改变既有合法值的行为。
 *
 * @param {object} options
 * @param {any} [options.roles] 显式映射：session id → 普通角色，或人侧身份 → `human`
 * @param {Record<string, string | string[] | undefined>} [options.answeredBy]
 *        session id → 确认门记录里的人侧来源（只由确认门提供）
 * @returns {Record<string, string>} 有效角色映射，可供 gov_schedule 的角色判据使用
 */
export function resolveEffectiveRoles({ roles, answeredBy } = {}) {
  /** @type {Record<string, string>} */
  const effective = {}
  /** @type {string[]} */
  const humanIdentities = []
  if (isPlainObject(roles)) {
    for (const [key, value] of Object.entries(roles)) {
      if (typeof value !== 'string') continue
      const role = value.trim()
      if (role === HUMAN_ROLE) {
        if (key.trim().length > 0) humanIdentities.push(key.trim())
        continue
      }
      if (role.length === 0) continue
      effective[key] = role
    }
  }
  if (!isPlainObject(answeredBy)) return effective

  // 人会话判据：确认门记录的 answeredBy 命中 roles 里声明的人侧身份。
  for (const [session, sources] of Object.entries(answeredBy)) {
    const list = Array.isArray(sources) ? sources : [sources]
    if (list.some(value => typeof value === 'string' && humanIdentities.includes(value.trim()))) {
      effective[session] = HUMAN_ROLE
    }
  }
  return effective
}
