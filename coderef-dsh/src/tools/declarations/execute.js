/**
 * `coderef_execute`：dispatcher 链执行（tool）。
 *
 * 内核把 execute 放进 HEAVY_TOOLS：不显式传 background:false 时，协议层立即
 * 返回 `{status:'running', task_id, message:...}`，真正的结果在后台线程里。
 * `running` 是一条进度消息，不是链结论。把它交给模型，模型就会说"已执行完成"。
 *
 * 两道闸：
 *   1. buildArgs 强制 `background:false`，并要求同步终态；调用方传的
 *      background 一律忽略（参数 schema 里根本没有这个字段）。
 *   2. assert 只放行已知终态：completed / paused / failed / error / blocked。
 *     哪怕是合法的 `task_id`，只要 status 是 running / 缺失 / 未知，一律拒绝。
 *     终态结果本身也带 task_id（内核用同一 id 落轨迹），所以不能简单禁止
 *     task_id 字段——要判的是 status 是否为终态。
 *
 * paused 是"等待用户决策"，不是"链失败"也不是"链完成"；render 里单独说明。
 */
import { createKernelTool } from '../factory.js'

/** 内核 dispatcher 的终态（完成后暂停/失败也算终态，不会再自行推进）。 */
export const EXECUTE_TERMINAL_STATUSES = Object.freeze([
  'completed', 'paused', 'failed', 'error', 'blocked',
])

/** 内核支持的意图枚举（与 tools_manifest._DISPATCH_INTENTS 同源）。 */
export const EXECUTE_INTENTS = Object.freeze([
  'probe', 'single_audit', 'recover', 'governance', 'asset', 'remind',
])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function createExecuteToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(executeToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function executeToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_execute',
    description: [
      '执行一条 dispatcher 链（先 coderef_plan 出卡并确认，再传 plan_id；或按 intent 跑默认链）。',
      '本工具强制同步拿到终态：内核默认后台化只返回 task_id + running，那不是执行结论；',
      '调用方拿到的永远是 completed / paused / failed 之一的终态。',
      'paused 表示链里有需要人决策的点，已暂停等待人处理，不表示成功。',
      '要判断"链到底跑完没有 / 跑到哪一步"就调用它并看返回的 status，不要凭印象回答。',
      '只执行已确认的计划；自然语言意图必须先 plan 出卡，不能直接执行。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（相对项目根或绝对路径）。省略则用项目根。' },
        plan_id: { type: 'string', description: 'coderef_plan 返回的计划卡 ID（推荐；确认门要求先 plan）。' },
        intent: { type: 'string', enum: [...EXECUTE_INTENTS], description: '未传 plan_id 时按意图生成默认链。' },
        intent_text: { type: 'string', description: '自然语言意图；仅用于确认门校验，必须先 plan 出卡。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_execute',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        // 关键：强制同步。调用方给的任何 background/wait 都不透传。
        background: false,
      }
      if (typeof args?.plan_id === 'string' && args.plan_id.length > 0) mapped.plan_id = args.plan_id
      if (typeof args?.intent === 'string' && EXECUTE_INTENTS.includes(args.intent)) mapped.intent = args.intent
      if (typeof args?.intent_text === 'string' && args.intent_text.length > 0) mapped.intent_text = args.intent_text
      return mapped
    },
    assert: assertExecuteResult,
    render: result => [{ type: 'text', text: shapeExecute(result) }],
  }
}

/**
 * 内容断言：只放行已知终态，running / 只有 task_id / 无 status 一律拒绝。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertExecuteResult(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断链是否执行完成' }
  }
  const status = result.status
  const hasTaskId = typeof result.task_id === 'string' && result.task_id.length > 0
  if (status === 'running' || (hasTaskId && !EXECUTE_TERMINAL_STATUSES.includes(status))) {
    return {
      ok: false,
      reason: `链尚未给出终态（status=${JSON.stringify(status)}${hasTaskId ? `, task_id=${result.task_id}` : ''}）。`
        + 'running 只是进度，不是执行结论；本工具要求 background:false 拿到终态，'
        + '不能把运行中当成已完成。',
    }
  }
  if (!EXECUTE_TERMINAL_STATUSES.includes(status)) {
    return { ok: false, reason: `内核返回未知 status=${JSON.stringify(status)}，无法判断链结局` }
  }
  if (status === 'error' || status === 'blocked') {
    const detail = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : (typeof result.reason === 'string' && result.reason.length > 0 ? result.reason : '')
    if (detail.length === 0) {
      return { ok: false, reason: '内核报 error/blocked 却没有说明原因，无法判断链为何未执行' }
    }
    return { ok: true, summary: `链未执行：${detail}` }
  }
  if (status === 'paused') {
    return { ok: true, summary: '链已暂停：存在需要人决策的点，尚未继续执行' }
  }
  if (status === 'failed') {
    return { ok: true, summary: '链失败：中途停止，请按轨迹逐步排查' }
  }
  // completed：必须有执行规模，0 步的"完成"是静默空。
  if (!Number.isInteger(result.steps) || result.steps <= 0) {
    return { ok: false, reason: `链报 completed 但 steps=${JSON.stringify(result.steps)}，没有实际执行步骤` }
  }
  return { ok: true, summary: `链完成：${result.steps} 步，闸门 ${Number.isInteger(result.gates) ? result.gates : '?'} 次` }
}

/**
 * 渲染终态。即便被直接调用，running 也不许被写成结论。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeExecute(result) {
  if (!isObject(result)) return '执行链未返回结果。'
  if (result.status === 'running') {
    return `链仍在运行（task_id=${result.task_id ?? '?'}），尚无可交付的执行结论。`
      + '请用 coderef_dispatch_status 轮询到终态后再判断；不要把 running 当成完成。'
  }
  const status = result.status
  const lines = [`dispatcher 链终态：${status}`]
  if (typeof result.task_id === 'string') lines.push(`task_id=${result.task_id}`)
  if (typeof result.trace_path === 'string' && result.trace_path.length > 0) {
    lines.push(`轨迹：${result.trace_path}`)
  }
  if (Number.isInteger(result.steps)) lines.push(`执行步骤 ${result.steps} 步，闸门 ${result.gates ?? '?'} 次。`)
  if (status === 'paused') {
    lines.push('链已暂停等待人决策：尚未继续，也未完成。请处理决策点后再重新执行。')
  }
  if (status === 'failed') lines.push('链失败：请按 trace_path 里的逐步记录排查，不要采用未完成步骤的结论。')
  if (status === 'error' || status === 'blocked') {
    lines.push(`未执行：${result.error ?? result.reason ?? '内核未说明原因'}。`)
  }
  if (status === 'completed') {
    lines.push('以上只是链的执行状态；结论请再用 coderef_dispatch_report 取摘要信封核对。')
  }
  return lines.join('\n')
}
