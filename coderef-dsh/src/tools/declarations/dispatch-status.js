/**
 * `coderef_dispatch_status`：查链状态（tool，只读）。
 *
 * 这是状态查询，不是结论工具：`running` 在这里是合法且诚实的答案，不能拒绝；
 * 要拒绝的是"没有 status / status 不在已知枚举 / 没有 task_id"——那说明查询
 * 本身没查到东西，而不是"链没在跑"。
 *
 * 内核实测字段（dispatcher.status）：
 *   status / tool / task_id / intent / current_step / started_at / finished_at /
 *   paused / steps:[{id,tool,status,elapsed,error,summary_status}] / gates / trace_path
 */
import { createKernelTool } from '../factory.js'

/** 内核 status() 可能回的状态；未知状态一律不予采信。 */
export const DISPATCH_STATUSES = Object.freeze([
  'running', 'completed', 'paused', 'failed', 'error',
])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 从 ctx.intentBinding 透传血缘 ID；内核只透传，不校验、不推断。 */
function lineageArgs(ctx) {
  const binding = ctx?.intentBinding
  if (!isObject(binding)) return {}
  const out = {}
  const intentId = binding.intent_id ?? binding.intentId
  const workItemId = binding.work_item_id ?? binding.workItemId
  if (typeof intentId === 'string' && intentId.length > 0) out.intent_id = intentId
  if (typeof workItemId === 'string' && workItemId.length > 0) out.work_item_id = workItemId
  return out
}

/** 渲染血缘：没有 ID 就明说"无血缘绑定"，不写空字符串也不猜。 */
function lineageText(result) {
  const intentId = typeof result?.intent_id === 'string' ? result.intent_id.trim() : ''
  const workItemId = typeof result?.work_item_id === 'string' ? result.work_item_id.trim() : ''
  if (!intentId && !workItemId) return '无血缘绑定'
  const parts = []
  if (intentId) parts.push(`intent_id=${intentId}`)
  if (workItemId) parts.push(`work_item_id=${workItemId}`)
  return parts.join('｜')
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function createDispatchStatusToolDefinition({ backend, projectRoot, timeoutMs = 60_000 }) {
  return createKernelTool(dispatchStatusToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @param {any} [options.intentBinding] binding service (`{ current(session) }`) resolved by the factory
 * @returns {any} a factory spec
 */
export function dispatchStatusToolSpec({ backend, projectRoot, timeoutMs = 60_000, intentBinding }) {
  return {
    name: 'coderef_dispatch_status',
    description: [
      '查询一条 dispatcher 执行链的当前状态：整链状态（running/completed/paused/failed/error）、',
      '当前步骤、每步状态与耗时、闸门记录、暂停时的人决策点。只读查询，不触发执行。',
      '想知道"coderef_execute 返回的那条链跑完了没有 / 卡在哪一步"就调用它，',
      '不要凭印象回答。running 是合法的中间状态，不代表失败也不代表完成。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        task_id: { type: 'string', description: 'coderef_execute 返回的 task_id（必填）。' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_dispatch_status',
    timeoutMs,
    ctx: { backend, projectRoot, intentBinding },
    buildArgs: (args, ctx) => {
      const taskId = typeof args?.task_id === 'string' ? args.task_id.trim() : ''
      if (taskId.length === 0) {
        throw new Error('缺少 task_id：先调用 coderef_execute 取得 task_id，再用它查询链状态')
      }
      return {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        task_id: taskId,
        background: false,
        ...lineageArgs(ctx),
      }
    },
    assert: assertDispatchStatus,
    render: result => [{ type: 'text', text: shapeDispatchStatus(result) }],
  }
}

/**
 * 内容断言：状态字段必须存在且是已知枚举，且真的查到了这条任务。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertDispatchStatus(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断链状态' }
  }
  const status = result.status
  if (typeof status !== 'string' || !DISPATCH_STATUSES.includes(status)) {
    return {
      ok: false,
      reason: `返回体缺少可识别的 status（收到 ${JSON.stringify(status)}）。`
        + `已知状态只有 ${DISPATCH_STATUSES.join('/')}；没有 status 不等于链不存在，也不等于链完成。`,
    }
  }
  if (status === 'error') {
    const detail = typeof result.error === 'string' && result.error.length > 0 ? result.error : ''
    if (detail.length === 0) {
      return { ok: false, reason: '内核报 status=error 却没有说明原因，无法判断查询为何失败' }
    }
    // 内核对不存在的任务返回 error + tool + error，不带 task_id——这是诚实回答。
    return { ok: true, summary: `状态查询失败：${detail}` }
  }
  if (typeof result.task_id !== 'string' || result.task_id.length === 0) {
    return { ok: false, reason: '返回体缺少 task_id，无法确认查询的是哪条链' }
  }
  if (!Array.isArray(result.steps)) {
    return { ok: false, reason: '返回体缺少 steps 数组，无法核对链跑到哪一步' }
  }
  // 空值闸门：号称为 completed 却没有任何步骤记录，是"静默完成"。
  if (status === 'completed' && result.steps.length === 0) {
    return { ok: false, reason: '链报 completed 但 steps 为空，无法确认真的执行过任何步骤' }
  }
  if (status === 'running') {
    return { ok: true, summary: `链仍在运行：${result.current_step || '尚未进入步骤'}（${result.steps.length} 步记录）` }
  }
  return { ok: true, summary: `链状态 ${status}：${result.steps.length} 步记录` }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeDispatchStatus(result) {
  if (!isObject(result)) return `链状态查询未返回结果。\n血缘绑定：${lineageText(result)}`
  const lines = [
    `链状态：${typeof result.status === 'string' ? result.status : '未知'}`,
    `task_id=${result.task_id ?? '?'}${typeof result.intent === 'string' && result.intent ? `｜intent=${result.intent}` : ''}`,
    `血缘绑定：${lineageText(result)}`,
  ]
  if (typeof result.current_step === 'string' && result.current_step.length > 0) {
    lines.push(`当前步骤：${result.current_step}`)
  }
  if (Array.isArray(result.steps)) {
    for (const [index, step] of result.steps.entries()) {
      lines.push(`  #${index + 1} ${step?.tool ?? step?.id ?? '?'}：${step?.status ?? '?'}（${step?.elapsed ?? '?'}s）`)
    }
  }
  if (result.status === 'paused') lines.push('链已暂停：存在需要人决策的点，尚未继续。')
  if (result.status === 'running') lines.push('running 只是中间状态，既不是失败也不是完成。')
  if (result.status === 'error') lines.push(`查询失败：${result.error ?? '内核未说明原因'}`)
  return lines.join('\n')
}
