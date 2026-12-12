/**
 * 治理工作项状态流转 / 豁免：`coderef_gov_transition`.
 *
 * 借鉴 plane 的 Workflow State：一条治理工作项沿状态机推进
 * `Detected → Confirmed → Fixing → Verified → Archived`，另可豁免为 `Rejected`。
 * 这是全族里唯一改状态的入口。
 *
 * 内核的真实回答（实测，非推断）：
 *   - 流转成功：`{ok:true, message:"Detected → Confirmed", issue:{id,status,...}}`
 *   - 非法流转：`{ok:false, message:"非法流转: Detected → Fixing（允许: [...]）",
 *     issue:{当前状态}}`
 *   - 缺参数  ：`{ok:false, message:"transition 需提供 to_state"}`（无 issue 字段）
 *
 * 所以"状态真的变了"必须由返回体里的新状态来证明，而不是"没报错"：
 * 成功时 `issue.status` 必须是合法状态，且要与内核自己的流转说明一致
 * （说明写"A → B"就必须是 B）。非法流转是内核明确拒绝，必须显式报错，
 * 不能被当成"调用成功但没变化"。
 */
import { createKernelTool } from '../factory.js'

/** 状态机的全部状态，与内核 `ALL_STATUSES` 一致。 */
export const GOV_STATUSES = [
  'Detected',
  'Confirmed',
  'Fixing',
  'Verified',
  'Archived',
  'Rejected',
]

/** 合法流转边，与内核 `_ALLOWED_TRANSITIONS` 一致。 */
export const GOV_ALLOWED_TRANSITIONS = {
  Detected: ['Confirmed', 'Rejected'],
  Confirmed: ['Fixing', 'Rejected', 'Detected'],
  Fixing: ['Verified', 'Rejected', 'Confirmed'],
  Verified: ['Archived', 'Fixing', 'Rejected'],
  Archived: [],
  Rejected: ['Detected', 'Confirmed'],
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createGovTransitionToolDefinition({ backend, projectRoot, timeoutMs = 120_000 }) {
  return createKernelTool(govTransitionToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function govTransitionToolSpec({
  backend, projectRoot, timeoutMs = 120_000, getHumanIdentity,
}) {
  return {
    name: 'coderef_gov_transition',
    description: [
      '推进或豁免一条治理工作项的状态。这是唯一能改治理状态的入口。',
      '状态机：Detected → Confirmed → Fixing → Verified → Archived；也可豁免为 Rejected（必须写 reason）。',
      '内核会拒绝非法跳转（如 Detected → Fixing），返回明确原因——遇到这种错误先推进到合法的中间态。',
      '只有在做「按单治理工作项 / 标记误报已确认」时才调用它；只想看有哪些项请用 coderef_gov_issues。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        issue_id: {
          type: 'string',
          description: '治理工作项 id（coderef_gov_issues 返回的 id）。',
        },
        action: {
          type: 'string',
          enum: ['transition', 'reject', 'meta'],
          description: 'transition=推进状态（默认）；reject=豁免（必须给 reason）；meta=改优先级/负责人/截止/备注。',
        },
        to_state: {
          type: 'string',
          enum: GOV_STATUSES,
          description: '目标状态（action=transition 时必填）。',
        },
        reason: {
          type: 'string',
          description: '豁免理由（action=reject 时必填，留痕用，防掩盖真实问题）。',
        },
        priority: {
          type: 'string',
          enum: ['high', 'medium', 'low'],
          description: '优先级（action=meta 时用）。',
        },
        assignee: {
          type: 'string',
          description: '负责人（action=meta 时用）。',
        },
        due_date: {
          type: 'string',
          description: '截止日期 YYYY-MM-DD（action=meta 时用）。',
        },
        note: {
          type: 'string',
          description: '备注（action=meta 时用）。',
        },
        actor: {
          type: 'string',
          description: '操作者标识（可选，写进活动日志）。',
        },
        detail: {
          type: 'string',
          description: '流转说明（可选，写进活动日志）。',
        },
      },
      required: ['issue_id'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_gov_transition',
    timeoutMs,
    ctx: { backend, projectRoot, getHumanIdentity },
    buildArgs: (args, ctx, exec) => {
      const issueId = typeof args?.issue_id === 'string' ? args.issue_id.trim() : ''
      if (issueId.length === 0) {
        throw new Error('缺少 issue_id：先用 coderef_gov_issues 取工作项 id')
      }
      const action = ['transition', 'reject', 'meta'].includes(args?.action) ? args.action : 'transition'
      /** @type {Record<string, any>} */
      const mapped = { project_path: ctx.projectRoot, issue_id: issueId, action }
      if (action === 'transition') {
        // 状态名原样转发：状态机归内核管，非法状态由内核回"未知状态: X"，
        // 比插件自己悄悄吞掉、最后回一句"需提供 to_state"要诚实。
        if (typeof args?.to_state === 'string' && args.to_state.length > 0) {
          mapped.to_state = args.to_state
        }
      } else if (action === 'reject') {
        if (typeof args?.reason === 'string' && args.reason.trim().length > 0) {
          mapped.reason = args.reason
        }
      } else {
        if (typeof args?.priority === 'string') mapped.priority = args.priority
        if (typeof args?.assignee === 'string' && args.assignee.length > 0) mapped.assignee = args.assignee
        if (typeof args?.due_date === 'string' && args.due_date.length > 0) mapped.due_date = args.due_date
        if (typeof args?.note === 'string' && args.note.length > 0) mapped.note = args.note
      }
      // args.actor is model-controlled and therefore never an identity source.
      // The host may inject an authenticated actor; otherwise leave the event
      // actor empty rather than preserving a forged name.
      let actor = ''
      try {
        const candidate = typeof ctx?.getHumanIdentity === 'function'
          ? ctx.getHumanIdentity(exec)
          : undefined
        actor = typeof candidate === 'string' ? candidate.trim() : ''
      } catch {
        actor = ''
      }
      if (actor.length > 0) mapped.actor = actor
      if (typeof args?.detail === 'string' && args.detail.length > 0) mapped.detail = args.detail
      return mapped
    },
    assert: assertGovTransition,
    render: (result) => [{ type: 'text', text: shapeTransition(result) }],
  }
}

/**
 * 内容断言：状态必须真的变了。
 *
 * 成功：`issue.status` 必须是合法状态，且与内核的流转说明自洽
 *   （说明写 "A → B" 则状态必须是 B；说明写"已豁免"则状态必须是 Rejected）。
 *   两条自洽性检查让"内核说变了但状态没变"这种答案露出来。
 *
 * 失败：内核明确拒绝（非法流转 / 工作项不存在 / 缺 reason / 缺 to_state）。
 *   这些不是"内容不足"，是这次操作被拒——必须报错，不能当成调用成功。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertGovTransition(result) {
  if (result === null || typeof result !== 'object') {
    return { ok: false, reason: '内核返回的不是对象，无法确认工作项状态是否变更' }
  }
  if (result.ok === false) {
    const message = typeof result.message === 'string' && result.message.length > 0
      ? result.message
      : '内核拒绝了这次流转但未说明原因'
    return { ok: false, reason: `内核拒绝了这次流转：${message}` }
  }
  if (result.ok !== true) {
    return { ok: false, reason: '返回体缺少 ok 字段，无法确认工作项状态是否变更' }
  }
  const issue = result.issue
  if (issue === null || typeof issue !== 'object') {
    return { ok: false, reason: '返回体缺少 issue 对象，无法确认工作项的新状态' }
  }
  const status = issue.status
  if (typeof status !== 'string' || status.length === 0) {
    return { ok: false, reason: '返回体的 issue.status 为空，无法确认状态真的变了' }
  }
  if (!GOV_STATUSES.includes(status)) {
    return { ok: false, reason: `返回体的 issue.status=${status} 不在状态机内（${GOV_STATUSES.join('/')}）` }
  }
  const message = typeof result.message === 'string' ? result.message : ''
  const arrow = /→\s*([A-Za-z]+)/.exec(message)
  if (arrow !== null && arrow[1] !== status) {
    return { ok: false, reason: `内核说明流转到 ${arrow[1]}，但 issue.status 是 ${status}，两者不一致` }
  }
  if (message.includes('豁免') && status !== 'Rejected') {
    return { ok: false, reason: `内核说明已豁免，但 issue.status 是 ${status}，不是 Rejected` }
  }
  return { ok: true, summary: `工作项 ${issue.id ?? '?'} 状态 ${status}` }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeTransition(result) {
  if (result === null || typeof result !== 'object') return '流转未返回结果。'
  const issue = result.issue ?? {}
  const message = typeof result.message === 'string' && result.message.length > 0
    ? result.message
    : '（内核未给出说明）'
  const status = typeof issue.status === 'string' ? issue.status : '?'
  const next = GOV_ALLOWED_TRANSITIONS[status] ?? []
  const lines = [
    `工作项 ${issue.id ?? '?'}：${message}`,
    `当前状态 ${status}。`,
  ]
  if (issue.priority) lines.push(`优先级 ${issue.priority}${issue.assignee ? `，负责人 ${issue.assignee}` : ''}。`)
  lines.push(next.length > 0
    ? `可继续流转到：${next.join(' / ')}。`
    : '已是终态（Archived），不能再流转。')
  return lines.join('\n')
}
