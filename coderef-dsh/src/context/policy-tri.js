/**
 * 门判定的三态口径（6.7.5 / 借鉴 trustgraph 的 Allowed / Filtered / Violation + policy.evaluation）。
 *
 * 把 CodeRef 各处「门」的判定统一成一个可机读的三态词，便于外部接入方/审计统一理解：
 *   - `allowed`    放行（照常注入 / 照常暴露 / 照常作为现状证据）
 *   - `filtered`   被过滤（跳过、隐藏、降级为提示——不是错误，也不是违规）
 *   - `violation`  违规（守卫拒绝这类硬拦截；当前由守卫拒绝日志承载，本模块只给口径）
 *
 * 纯函数、不改任何既有判定结果：只是把已有结果翻译成三态，并给 `policyEvaluation()` 事件形状。
 */

/** 三态（与 trustgraph policy.evaluation 的 determination 语义对齐）。 */
export const TRI_STATES = Object.freeze(['allowed', 'filtered', 'violation'])

/**
 * 相关性门（injectMode=auto）：无关回合 → filtered；相关/无用户消息（不适用）→ allowed。
 * @param {boolean|null} related
 * @returns {'allowed'|'filtered'}
 */
export function determinationForRelevance(related) {
  return related === false ? 'filtered' : 'allowed'
}

/**
 * 证据门槛：sufficient / partial → allowed；none / insufficient → filtered（不作为现状证据，只发 `[证据不足]` 提示）。
 * @param {unknown} state
 * @returns {'allowed'|'filtered'}
 */
export function determinationForEvidence(state) {
  return state === 'none' || state === 'insufficient' ? 'filtered' : 'allowed'
}

/**
 * 工作方向门：writing（active=false）→ filtered（整段停用）；否则 allowed。
 * @param {unknown} active
 * @returns {'allowed'|'filtered'}
 */
export function determinationForDirection(active) {
  return active === false ? 'filtered' : 'allowed'
}

/**
 * 工具策略（toolPolicy）：被策略隐藏的工具 → filtered；允许暴露 → allowed。
 * @param {unknown} allowed
 * @returns {'allowed'|'filtered'}
 */
export function determinationForToolPolicy(allowed) {
  return allowed === false ? 'filtered' : 'allowed'
}

/**
 * 统一的 policy.evaluation 事件负载（只给结构；determination 非法时返回 null，不编状态）。
 *
 * @param {{ policy: string, determination: string, reason?: string, blocks?: boolean|null, request?: string|null }} input
 * @returns {{ type: 'policy.evaluation', policy: string, determination: string, reason?: string, blocks?: boolean, request?: string }|null}
 */
export function policyEvaluation({ policy, determination, reason = '', blocks = null, request = null } = {}) {
  if (typeof policy !== 'string' || policy.length === 0) return null
  if (!TRI_STATES.includes(determination)) return null
  return {
    type: 'policy.evaluation',
    policy,
    determination,
    ...(typeof reason === 'string' && reason.length > 0 ? { reason } : {}),
    ...(typeof blocks === 'boolean' ? { blocks } : {}),
    ...(typeof request === 'string' && request.length > 0 ? { request } : {}),
  }
}
