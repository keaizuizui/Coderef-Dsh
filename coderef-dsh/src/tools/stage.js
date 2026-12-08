/**
 * Stage control: the governance main chain's phase gate, as a tool.
 *
 * The gate is deliberately narrow. 5.x's soft confirmation applies between
 * phases of the governance chain, not to every write in the session — dsh
 * cannot know which phase a given tool call belongs to, and a blanket "no
 * writing until confirmed" would stop ordinary development dead. So the refusal
 * lives on *advancing*, and everything else stays observable.
 */

/** The five phases of the governance main chain, in order. */
export const GOVERNANCE_STAGES = [
  { id: 'map-pipeline', title: '捋管线', requiresConfirmation: true },
  { id: 'define-target', title: '定标', requiresConfirmation: true },
  { id: 'refactor-along', title: '照管线治理', requiresConfirmation: true },
  { id: 'verify-advance', title: '验通推进', requiresConfirmation: true },
  { id: 'health-cycle', title: '周期体检', requiresConfirmation: true },
]

/**
 * @param {object} options
 * @param {any} options.stageMachine
 * @param {any} options.confirmation
 * @param {() => string} [options.sessionId] current session, when known
 * @returns {any} a Cordis tool definition
 */
export function createStageToolDefinition({ stageMachine, confirmation, sessionId }) {
  return {
    name: 'coderef_stage',
    description: [
      '治理主链的阶段控制：查看当前进度、在阶段间推进、记录人工确认。',
      '推进到下一阶段前，上一阶段必须已确认——这是软确认门，不是提示。',
      '只有在进行架构治理/存量结构收敛/定期体检时才需要用它；日常改动不需要。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'status=看进度；advance=推进到下一阶段；confirm=记录人工确认（降级模式下用）；reset=重置进度。',
        },
        confirmed: {
          type: 'boolean',
          description: 'confirm 动作时为 true 表示确认，false 表示跳过/调整。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { report: { type: 'string' } },
        required: ['report'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: String(value.report) }],
    },
    async execute(args, exec) {
      const session = sessionId?.() ?? String(exec?.agent?.session?.id ?? 'global')
      const action = String(args?.action ?? 'status')

      if (action === 'status') {
        return { report: stageMachine.summary(session) }
      }

      if (action === 'reset') {
        stageMachine.forget?.(session)
        return { report: `治理进度已重置。${stageMachine.summary(session)}` }
      }

      if (action === 'confirm') {
        const ok = args?.confirmed === true
        // The credential check in confirmation.confirm() needs both the real
        // stage id and the caller's exec; the old two-argument call passed the
        // options object as `stage` and never passed exec, so with roles
        // enabled it was refused while this tool still reported success.
        const stageId = stageMachine.position?.(session)?.stageId ?? ''
        const record = confirmation?.confirm?.(session, stageId, {
          exec,
          reason: args?.reason,
        })
        if (record?.confirmed !== ok) {
          return {
            report: `确认未写入（本次请求${ok ? '确认' : '跳过'}未生效）：${record?.reason ?? '确认门拒绝了本次记录'}`,
            isError: true,
          }
        }
        return { report: ok ? '已记录确认。' : '已记录：未确认（跳过）。' }
      }

      if (action === 'advance') {
        const position = stageMachine.position(session)
        const nextId = stageMachine.stages?.[(position.index ?? 0) + 1]?.id
        if (nextId === undefined) {
          return { report: `已在最后一个阶段（${stageMachine.summary(session)}），无可推进。` }
        }
        const reason = stageMachine.canEnter(session, nextId)
        if (typeof reason === 'string' && reason.length > 0) {
          return {
            report: `不能推进到「${nextId}」：${reason}\n下一步请先完成当前阶段的交付物并取得确认。`,
          }
        }
        const result = stageMachine.enter(session, nextId)
        return { report: result?.entered ? `已进入「${nextId}」。${stageMachine.summary(session)}` : `无法推进：${String(result?.reason ?? '未知')}` }
      }

      return { report: `未知动作：${action}。可用：status / advance / confirm / reset。` }
    },
  }
}
