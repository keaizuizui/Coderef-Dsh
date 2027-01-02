/**
 * `coderef_dispatch_report`：链报告（tool）。
 *
 * 内容可能很大，所以内核可能 spill 成 `{note, file_path, chars}` 信封。声明必须
 * 把载荷读回来，与直接返回的信封走同一套 `envelope.verdict` / step_index 白名单；
 * 读不回就 fail-closed，绝不只凭一个路径宣布报告已落盘、也不让模型去读原始 spill 文件。
 *
 * 跟 execute 一样要拦 running：一份"还在跑"的链的报告不是报告。
 * 另一条底线：`envelope.usable_for_decisions:false` 时必须点破不可采信，
 * 不能只把 verdict 当结论念出来。
 */
import { createKernelTool } from '../factory.js'
import { CONSUMER_CONTRACT_NOTE } from '../kernel-notices.js'
import { unwrapSpill } from './spill.js'

/** 报告信封认可的终态（status=ok 表示链 completed）。 */
export const REPORT_TERMINAL_STATUSES = Object.freeze(['ok', 'completed', 'paused', 'failed', 'error'])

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
export function createDispatchReportToolDefinition({ backend, projectRoot, timeoutMs = 120_000 }) {
  return createKernelTool(dispatchReportToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @param {any} [options.intentBinding] binding service (`{ current(session) }`) resolved by the factory
 * @returns {any} a factory spec
 */
export function dispatchReportToolSpec({ backend, projectRoot, timeoutMs = 120_000, intentBinding }) {
  return {
    name: 'coderef_dispatch_report',
    description: [
      '取一条已完成 dispatcher 链的最终摘要信封：结论 verdict + freshness + 已知限制 +',
      'owner_actions + 中间步骤索引（默认折叠）。报告很大时内核会落盘成路径信封，',
      '声明会读回载荷再按白名单渲染；读不回则本次不可评。',
      'running / 只有 task_id 的返回不是报告；envelope.usable_for_decisions=false 时',
      '结论不可直接采信。',
      '想知道"这条链最后得出了什么"就调用它，不要凭印象回答。',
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
    kernelTool: 'coderef_dispatch_report',
    timeoutMs,
    ctx: { backend, projectRoot, intentBinding },
    buildArgs: (args, ctx) => {
      const taskId = typeof args?.task_id === 'string' ? args.task_id.trim() : ''
      if (taskId.length === 0) {
        throw new Error('缺少 task_id：先调用 coderef_execute 取得 task_id，再用它取链报告')
      }
      return {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        task_id: taskId,
        background: false,
        ...lineageArgs(ctx),
      }
    },
    assert: assertDispatchReport,
    render: result => [{ type: 'text', text: shapeDispatchReport(result) }],
  }
}

/**
 * 内容断言：running 拦截 + 信封字段 + 空值闸门。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertDispatchReport(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断链报告是否生成' }
  }
  // spill 信封只给路径；载荷读回来后，下面所有判定与内联信封完全一致。
  // 必须在 status 闸门之前解包：内核 spill 的信封本身没有 status 字段。
  const payload = unwrapSpill(result)
  if (payload !== null) {
    result = payload
  } else if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return { ok: false, reason: '内核 spill 的链报告载荷读不回，不能只凭一个路径说报告已落盘' }
  }
  const status = result.status
  if (status === 'running' || (typeof result.task_id === 'string' && result.task_id.length > 0
      && !REPORT_TERMINAL_STATUSES.includes(status))) {
    return {
      ok: false,
      reason: `链报告尚未生成（status=${JSON.stringify(status)}, task_id=${result.task_id ?? '?'}）。`
        + 'running 是进度不是报告；请先等链到终态再取报告。',
    }
  }
  if (status === 'error') {
    const detail = typeof result.error === 'string' && result.error.length > 0 ? result.error : ''
    if (detail.length === 0) return { ok: false, reason: '内核报 status=error 却没说明原因' }
    return { ok: true, summary: `报告不可用：${detail}` }
  }
  if (!REPORT_TERMINAL_STATUSES.includes(status)) {
    return { ok: false, reason: `未知的 status=${JSON.stringify(status)}，无法判断报告是否可用` }
  }
  const env = result.envelope
  if (!isObject(env)) {
    return { ok: false, reason: '返回体既无 file_path 也无 envelope，无法得到链报告' }
  }
  if (typeof env.verdict !== 'string' || env.verdict.trim().length === 0) {
    return { ok: false, reason: '报告信封缺少 verdict，没有可交付的结论' }
  }
  if (!Array.isArray(result.step_index)) {
    return { ok: false, reason: '返回体缺少 step_index，无法追溯报告引用的中间步骤' }
  }
  if (result.step_index.length === 0 && (status === 'ok' || status === 'completed')) {
    return { ok: false, reason: '链报完成但 step_index 为空：报告没有步骤支撑' }
  }
  const usable = env.usable_for_decisions === false ? '（信封标记为不可用于决策）' : ''
  return { ok: true, summary: `链报告：${env.verdict}${usable}` }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeDispatchReport(result) {
  if (!isObject(result)) return `链报告未返回结果。\n血缘绑定：${lineageText(result)}`
  const lineage = `血缘绑定：${lineageText(result)}`
  if (result.status === 'running') {
    return `链仍在运行（task_id=${result.task_id ?? '?'}），还没有报告，不能当结论。\n${lineage}`
  }
  if (result.status === 'error') return `报告不可用：${result.error ?? '未知错误'}。\n${lineage}`

  // 与 assertDispatchReport 一样先解包，再只挑白名单字段。
  const payload = unwrapSpill(result)
  if (payload !== null) {
    result = payload
  } else if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return [
      `内核 spill 的链报告载荷读不回（${result.file_path}，${result.chars ?? '?'} 字符），本次不可评；`,
      '不要把原始 spill 文件当结论，也不要凭记忆复述。',
      lineage,
    ].join('\n')
  }
  const env = result.envelope ?? {}
  const lines = [
    `链报告（task_id=${result.task_id ?? '?'}，status=${result.status ?? '?'}）：`,
    `结论：${env.verdict ?? '（信封未给结论）'}`,
    lineage,
  ]
  if (env.usable_for_decisions === false) {
    lines.push('注意：信封标记 usable_for_decisions=false，结论不可直接采信，需先处理 blocked/failed 步骤。')
  }
  if (Array.isArray(env.limitations) && env.limitations.length > 0) {
    lines.push(`已知限制：${env.limitations.join('；')}`)
  }
  if (env.freshness && typeof env.freshness === 'object') {
    lines.push(`新鲜度：${JSON.stringify(env.freshness)}。引用结论前先核对。`)
  }
  if (Array.isArray(result.failed_steps) && result.failed_steps.length > 0) {
    lines.push(`失败步骤：${result.failed_steps.join('/')}`)
  }
  if (typeof result.step_index === 'string') {
    // 极端大报告也可能把索引落盘；同上，不凭记忆复述。
    lines.push(`步骤索引已落盘：${result.step_index}`)
  } else if (Array.isArray(result.step_index)) {
    lines.push(`中间步骤 ${result.step_index.length} 步（默认折叠，可按需展开核对）。`)
  }
  // R10：已知限制登记（KL-01~KL-09）与使用契约原本只在内核 coderef_version 的
  // consumer_contract 里，模型看不到；在链报告尾部附一句可读摘要（不改注入）。
  lines.push(CONSUMER_CONTRACT_NOTE)
  // F3 入口提示：纪律复盘（5.x 的 remind）仍可经未被精简档收走的 execute 显式调用。
  lines.push('纪律复盘：coderef_execute(intent="remind") 可查「你忘了什么」（操作记忆 / 变更守卫 / 知识图谱 / 审计产物）。')
  return lines.join('\n')
}
