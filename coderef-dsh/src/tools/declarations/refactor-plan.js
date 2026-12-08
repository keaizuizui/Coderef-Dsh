/**
 * `coderef_refactor_plan`：把架构差距转成重构任务卡（tool）。
 *
 * 内核实测两种回答：
 *   - 可执行：`{ok:true, tasks:[...], summary:{total, by_type, high, medium, low}}`
 *   - 未执行：`{ok:false, message:'知识图谱不存在/缺少目标架构', tasks:[], summary:{total:0}}`
 *
 * 空值闸门在这里要分清两件事：`ok:false` + 空 tasks 是诚实的"没跑成"，可以放行
 * 并点明原因；`ok:true` + 空 tasks 是"报告完成但没内容"，不能渲染成"没有需要
 * 重构的事"。这是本声明最关键的判断。
 */
import { createKernelTool } from '../factory.js'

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
export function createRefactorPlanToolDefinition({ backend, projectRoot, timeoutMs = 120_000 }) {
  return createKernelTool(refactorPlanToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function refactorPlanToolSpec({ backend, projectRoot, timeoutMs = 120_000 }) {
  return {
    name: 'coderef_refactor_plan',
    description: [
      '把 coderef_arch_gap 的差距清单转成可执行重构任务卡（含 operations / impact / verify），按执行顺序排序。',
      '纯静态、确定性，影响范围来自知识图谱，不依赖 LLM。',
      '未执行时会明确说"知识图谱不存在"或"缺少目标架构"，那时的空任务列表不是"无需重构"。',
      '要判断"接下来该按什么顺序改"就调用它，不要凭印象列步骤。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        gap_result: { type: 'object', description: '可选的差距清单（省略则内部自动分析）。' },
        target_arch: { type: 'object', description: '可选的目标架构（省略则读已存储的）。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_refactor_plan',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        background: false,
      }
      if (isObject(args?.gap_result)) mapped.gap_result = args.gap_result
      if (isObject(args?.target_arch)) mapped.target_arch = args.target_arch
      return mapped
    },
    assert: assertRefactorPlan,
    render: result => [{ type: 'text', text: shapeRefactorPlan(result) }],
  }
}

/**
 * 内容断言：步骤列表非空 + 计数自洽 + 每张卡带可执行字段。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertRefactorPlan(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断重构计划是否生成' }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.task_id.length > 0)) {
    return { ok: false, reason: '内核返回 running/task_id，重构计划尚未生成；不能用运行中当计划' }
  }
  if (result.ok === false) {
    const message = typeof result.message === 'string' && result.message.length > 0
      ? result.message
      : (typeof result.error === 'string' && result.error.length > 0 ? result.error : '')
    if (message.length === 0) return { ok: false, reason: '内核说未生成计划却没有说明原因' }
    return { ok: true, summary: `重构计划未生成：${message}` }
  }
  if (result.ok !== true) {
    return { ok: false, reason: `内核没有明确回答 ok:true（收到 ${JSON.stringify(result.ok)}），无法判断计划是否生成` }
  }
  if (!Array.isArray(result.tasks)) {
    return { ok: false, reason: '返回体缺少 tasks 数组，无法确认真的生成了步骤' }
  }
  // 硬门槛：声称生成成功却没有任何步骤 = 静默空。
  if (result.tasks.length === 0) {
    return { ok: false, reason: '重构计划报成功但 tasks 为空：没有步骤可交付，不能写成"无需重构"' }
  }
  const summary = result.summary
  if (!isObject(summary) || !Number.isInteger(summary.total)) {
    return { ok: false, reason: '返回体缺少 summary.total，无法交叉核对步骤数量' }
  }
  if (summary.total !== result.tasks.length) {
    return { ok: false, reason: `summary.total=${summary.total} 与 tasks.length=${result.tasks.length} 不一致` }
  }
  for (const [index, task] of result.tasks.entries()) {
    if (!isObject(task)) return { ok: false, reason: `第 ${index + 1} 张任务卡不是对象` }
    if (typeof task.type !== 'string' || task.type.length === 0) {
      return { ok: false, reason: `第 ${index + 1} 张任务卡缺少 type，无法判断怎么执行` }
    }
    if (!Array.isArray(task.operations) || task.operations.length === 0) {
      return { ok: false, reason: `第 ${index + 1} 张任务卡缺少 operations，无法落到具体操作` }
    }
    if (!isObject(task.verify) || Object.keys(task.verify).length === 0) {
      return { ok: false, reason: `第 ${index + 1} 张任务卡缺少 verify 验证标准` }
    }
  }
  return { ok: true, summary: `重构计划：${result.tasks.length} 张任务卡` }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeRefactorPlan(result) {
  if (!isObject(result)) return '重构计划未返回结果。'
  if (result.ok === false) {
    return `重构计划未生成：${result.message ?? result.error ?? '内核未说明原因'}。`
      + '这次没有得到任何步骤，不代表项目无需重构。'
  }
  const tasks = Array.isArray(result.tasks) ? result.tasks : []
  const lines = [`重构计划：${tasks.length} 张任务卡（按执行顺序）`]
  for (const [index, task] of tasks.entries()) {
    lines.push(`#${index + 1} [${task?.type ?? '?'}/${task?.priority ?? '?'}] ${task?.title ?? '（无标题）'}`)
    if (Array.isArray(task?.operations)) {
      lines.push(`   操作：${task.operations.map(op => op?.action ?? '?').join('、')}`)
    }
    if (isObject(task?.verify)) lines.push(`   验证：${Object.keys(task.verify).join('、')}`)
  }
  lines.push('任务卡是静态规划，执行后请用 coderef_arch_gap / coderef_arch_verify 复核。')
  return lines.join('\n')
}
