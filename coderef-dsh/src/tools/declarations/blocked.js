/**
 * 内核 blocked 信封的统一话术（audit 与 arch_gap 共用）。
 *
 * 内核的前置闸门拒绝（`preconditions.blocked_result()`）长这样：
 *
 *   { status: 'blocked', gate: 'G-E',
 *     reason: '…', envelope: { blocked_by: [{ id, human }], owner_actions: { consumer: ['…'] } } }
 *
 * 这不是工具故障，也不是「0 条结果」：它是内核明确说「前置动作没做，我不跑」。
 * 把它渲染成「结果较大已落盘」或「没有发现问题」都是与事实相反的结论，所以
 * 两份声明必须用同一份话术——各写一遍就会出现「审计说 A、架构差距说 B」。
 *
 * 本文件只做两件事：把 blocked 返回体翻成一句完整原因、翻成一段可读正文。
 */

/**
 * @param {any} value
 * @returns {boolean}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * blocked 信封里要求 consumer 执行的动作（信封优先，兼容顶层同名结构）。
 * @param {any} response
 * @returns {string[]}
 */
export function consumerActionsOf(response) {
  const actions = []
  for (const set of [response?.envelope?.owner_actions, response?.owner_actions]) {
    const list = isObject(set) && Array.isArray(set.consumer) ? set.consumer : []
    for (const action of list) {
      if (typeof action === 'string' && action.length > 0 && !actions.includes(action)) actions.push(action)
    }
  }
  return actions
}

/**
 * blocked 返回体 → 一句完整的人话原因（闸门 + 内核原文 + consumer 动作）。
 *
 * 字段来源与内核 `preconditions.blocked_result()` 一致：
 * `envelope.blocked_by[].human` / `reason` / `owner_actions.consumer`。
 *
 * @param {any} response 内核 blocked 返回体
 * @param {string} [subject] 被拒绝的动作名，用于「也不是没有 X」这句
 * @returns {string}
 */
export function blockedReasonText(response, subject = '结果') {
  const envelope = isObject(response?.envelope) ? response.envelope : {}
  const blockedBy = Array.isArray(envelope.blocked_by) ? envelope.blocked_by : []
  const humans = []
  for (const item of blockedBy) {
    const human = typeof item?.human === 'string' && item.human.trim().length > 0 ? item.human.trim() : ''
    if (human.length > 0 && !humans.includes(human)) humans.push(human)
  }
  const flatReason = typeof response?.reason === 'string' && response.reason.trim().length > 0
    ? response.reason.trim() : ''
  if (humans.length === 0 && flatReason.length > 0) humans.push(flatReason)
  const gateIds = blockedBy
    .map(item => (typeof item?.id === 'string' && item.id.length > 0 ? item.id : ''))
    .filter(id => id.length > 0)
  const gate = typeof response?.gate === 'string' && response.gate.length > 0
    ? response.gate
    : gateIds.join('/')
  const reason = humans.length > 0 ? humans.join('；') : '内核未说明未执行原因'
  const actions = consumerActionsOf(response)
  return `内核拒绝执行（status=blocked${gate.length > 0 ? `，闸门 ${gate}` : ''}）：${reason}`
    + (actions.length > 0 ? `；下一步：${actions.map(action => `先执行 ${action}`).join('；')}` : '')
    + `。这不是工具故障，也不是「没有${subject}」；补齐前置动作后重试。`
}

/**
 * blocked 分支正文：内核没有执行，因此没有结果可评。
 *
 * @param {any} response 内核 blocked 返回体
 * @param {{ subject?: string, missing?: string, retry?: string }} [options]
 *   `subject` 是被拒绝的动作（审计 / 架构差距分析），`retry` 是重试入口名
 * @returns {string}
 */
export function shapeBlocked(response, { subject = '审计', missing = '本次无报告', retry = 'coderef_audit' } = {}) {
  const envelope = isObject(response?.envelope) ? response.envelope : {}
  const blockedBy = Array.isArray(envelope.blocked_by) ? envelope.blocked_by : []
  const lines = [`${subject}未执行（内核前置闸门 blocked）：${missing}，不可评。`]
  for (const item of blockedBy) {
    const human = typeof item?.human === 'string' && item.human.trim().length > 0 ? item.human.trim() : ''
    if (human.length === 0) continue
    const gate = typeof item?.id === 'string' && item.id.length > 0 ? `（${item.id}）` : ''
    lines.push(`- 被阻塞${gate}：${human}`)
  }
  if (blockedBy.length === 0 && typeof response?.reason === 'string' && response.reason.length > 0) {
    lines.push(`- 原因：${response.reason}`)
  }
  const actions = consumerActionsOf(response)
  if (actions.length > 0) {
    // 与 audit 的历史文案一致：下一步单独一行，先说动作、再说重试入口。
    lines.push(`下一步（consumer）：${actions.map(action => `先执行 ${action}`).join('；')}`)
  }
  const guardrails = Array.isArray(envelope.guardrails)
    ? envelope.guardrails.filter(text => typeof text === 'string' && text.length > 0)
    : []
  for (const guardrail of guardrails) lines.push(`注意：${guardrail}`)
  lines.push(`这不是落盘结果：内核没有执行${subject}，也没有可读结果；补齐上面的前置动作后重试${retry.length > 0 ? ` ${retry}` : ''}。`)
  return lines.join('\n')
}
