/**
 * 人门凭证（human-confirm-proof）：堵住「AI 自己编一个名字就把字签了」的缝。
 *
 * 现状的缝：`coderef_gov_confirm` / `coderef_retrofit_sign` 的 `confirmedBy`
 * 是模型从工具参数里给出的自由文本——AI 写 `confirmedBy: "某某"` 就能把
 * 「已确认」写入台账。角色守卫（`gov-confirm.js`）只在配了 roles 映射且角色
 * 判为 human 时才拦；未配角色时它 fail-open 放行。于是「做的人不判自己」这
 * 一原则在默认配置下并不成立。
 *
 * 这里补一道不依赖角色配置的**凭证校验**：只有当签字人（`confirmedBy`）真的
 * 出现在**该会话的确认门记录**里（`answeredBy`——来自宿主 userQuestions 的
 * 真实人侧回答）时，才允许签。模型自己编的名字不会出现在 `answeredBy` 里，
 * 于是签不动。
 *
 * 纪律：
 * - 「没有确认门记录」不等于「可以签」：拿不到凭证直接拒，并说明该怎么开这道门；
 * - 只读确认门记录，不改确认状态；
 * - 兼容：确认门没有提供 `answeredBySources`（旧宿主 / CLI 无问人通道）时，
 *   如实告诉调用方「当前环境无法取得人门凭证」，而不是默默放行。
 */

/**
 * 校验一个签字动作是否有人门凭证。
 *
 * @param {object} options
 * @param {any} options.confirmation 确认门对象（`createConfirmationGate` 或持久化包装）
 * @param {string} [options.sessionId] 发起签字的会话 id
 * @param {string} [options.confirmedBy] 工具参数里给的签字人
 * @returns {{ ok: boolean, reason?: string, grantedBy?: string }}
 */
export function checkHumanConfirmProof({ confirmation, sessionId, confirmedBy } = {}) {
  const name = typeof confirmedBy === 'string' ? confirmedBy.trim() : ''
  if (name.length === 0) {
    return { ok: false, reason: '缺少确认人（confirmedBy）：这一步只能由人确认，AI 不能替你签。' }
  }
  const sources = typeof confirmation?.answeredBySources === 'function'
    ? (typeof sessionId === 'string' && sessionId.length > 0
      ? confirmation.answeredBySources(sessionId)
      : confirmation.answeredBySources())
    : null
  if (sources === null) {
    return {
      ok: false,
      reason: '当前环境无法取得确认门记录（没有 answeredBySources）：不能证明这次签字来自人，拒绝代签。',
    }
  }
  const list = Array.isArray(sources)
    ? sources
    : (sources !== null && typeof sources === 'object'
      ? (typeof sessionId === 'string' && sessionId.length > 0
        ? (sources[sessionId] ?? [])
        : Object.values(sources).flat())
      : [])
  const matched = (Array.isArray(list) ? list : []).filter(v => typeof v === 'string' && v.trim().length > 0)
  if (matched.length === 0) {
    return {
      ok: false,
      reason: '这个会话还没有经过确认门的人侧回答（没有 answeredBy 记录）：先让人通过宿主的问题通道回答这道门，再由该人签字；AI 不能自己编一个名字代签。',
    }
  }
  if (!matched.includes(name)) {
    return {
      ok: false,
      reason: `签字人「${name}」不在确认门记录的在案人侧回答里（在案的：${matched.join('、')}）：只有真的回答过这道门的人才能签，AI 不能代填名字。`,
    }
  }
  return { ok: true, grantedBy: name }
}
