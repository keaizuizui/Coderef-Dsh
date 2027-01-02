/**
 * 门判定的三态口径（6.7.5 / 借鉴 trustgraph 的 Allowed / Filtered / Violation + policy.evaluation）。
 *
 * 把 CodeRef 各处「门」的判定翻译成一个可机读的三态词，便于外部接入方/审计统一理解：
 *   - `allowed`    放行（照常注入 / 照常暴露 / 照常作为现状证据）
 *   - `filtered`   被过滤（跳过、隐藏、降级为提示——不是错误，也不是违规）
 *   - `violation`  违规（守卫拒绝这类硬拦截；当前由守卫拒绝日志承载，本模块只给口径）
 *
 * 落地程度（如实）：
 *   - 当前有生产调用方的只有两道 pre-step 门：`determinationForRelevance`（inject_relevance 事件）
 *     与 `determinationForEvidence`（evidence_gate 事件），取值只有 `allowed` / `filtered`；
 *   - `violation` 暂无函数返回；`determinationForDirection` / `determinationForToolPolicy` /
 *     `policyEvaluation` 是口径预留，当前无生产者（`policyEvaluation` 的事件形状也尚未写入事件日志）；
 *   - 事件 payload 现有的 `policy` 字段写的是门名（`inject_relevance` / `evidence_gate`），
 *     不是 `policy.evaluation` 事件的 `policy` 语义。
 *
 * 纯函数、不改任何既有判定结果。对未知/非法输入一律返回 `null`（不编状态、不 fail-open）。
 */

/** 三态（与 trustgraph policy.evaluation 的 determination 语义对齐）。 */
export const TRI_STATES = Object.freeze(['allowed', 'filtered', 'violation'])

/**
 * 相关性门（injectMode=auto）：无关回合 → filtered；相关 / 无用户消息（null，不适用）→ allowed；
 * 其他输入 → null。
 * @param {boolean|null} related
 * @returns {'allowed'|'filtered'|null}
 */
export function determinationForRelevance(related) {
  if (related === false) return 'filtered'
  if (related === true || related === null) return 'allowed'
  return null
}

/**
 * 证据门槛：sufficient / partial → allowed；none / insufficient → filtered（不作为现状证据，只发 `[证据不足]` 提示）；
 * 其他输入（非 GATE_STATES 四态之一）→ null。
 * 四态与 `context/evidence-gate.js` 的 GATE_STATES 一一对应。
 * @param {unknown} state
 * @returns {'allowed'|'filtered'|null}
 */
export function determinationForEvidence(state) {
  if (state === 'none' || state === 'insufficient') return 'filtered'
  if (state === 'partial' || state === 'sufficient') return 'allowed'
  return null
}

/**
 * 工作方向门（口径预留，当前无生产者）：writing（active=false）→ filtered（整段停用）；active=true → allowed；
 * 其他输入 → null。
 * @param {unknown} active
 * @returns {'allowed'|'filtered'|null}
 */
export function determinationForDirection(active) {
  if (active === false) return 'filtered'
  if (active === true) return 'allowed'
  return null
}

/**
 * 工具策略（口径预留，当前无生产者）：被策略隐藏的工具（allowed=false）→ filtered；allowed=true → allowed；
 * 其他输入 → null。
 * @param {unknown} allowed
 * @returns {'allowed'|'filtered'|null}
 */
export function determinationForToolPolicy(allowed) {
  if (allowed === false) return 'filtered'
  if (allowed === true) return 'allowed'
  return null
}

/**
 * 统一的 policy.evaluation 事件负载（口径预留，当前无生产者；只给结构）。
 * `policy` 缺失/为空、`determination` 不在 TRI_STATES 里、或入参为 null/非对象 → 返回 null，不编状态。
 *
 * @param {{ policy: string, determination: string, reason?: string, blocks?: boolean|null, request?: string|null }|null} [input]
 * @returns {{ type: 'policy.evaluation', policy: string, determination: string, reason?: string, blocks?: boolean, request?: string }|null}
 */
export function policyEvaluation(input = {}) {
  if (input === null || typeof input !== 'object') return null
  const { policy, determination, reason = '', blocks = null, request = null } = input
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
