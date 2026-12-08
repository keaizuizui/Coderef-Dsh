/**
 * 体检周期建档：`coderef_gov_start`.
 *
 * 一次差距扫描 = 一个体检周期（HealthCycle）。借鉴 plane 的 Cycle：把"现在
 * 有哪些差距"变成"这一期体检要收敛什么"，可开可关，跨期可比。
 *
 * 内核的两种真实回答（实测，非推断）：
 *   - 建档成功：`{ok:true, cycle:{id,name,status,...}, new, kept, recurred,
 *     reactivated, skipped, tool, project_path}`
 *   - 建档失败：`{ok:false, cycle:{id,...}, message:"未找到目标架构，请先
 *     coderef_target_arch_set"}` —— 注意 `cycle.id` 依然存在，因为周期行先
 *     建了再因为没有目标架构被空跑关闭。
 *
 * 所以"周期真的建出来了"不能只看 `ok`：失败时 `ok:false` 但周期已存在；
 * 成功时必须能拿到周期 id 才能证明周期可被后续流转操作引用。
 */
import { createKernelTool } from '../factory.js'

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createGovStartToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(govStartToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function govStartToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_gov_start',
    description: [
      '建档一个体检周期：一次差距扫描 = 一个可追踪、可回顾的周期，并把当前架构差距导入成治理工作项。',
      '周期建立后工作项才能被流转（确认→修复→复验→归档），报告才有单期统计与跨期趋势。',
      '只有在做「定期体检 / 把差距变成可跟踪的治理队列」时才调用它。',
      '注意：差距来自目标架构，项目没设目标架构时建档会失败并提示先用目标架构工具设定。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '周期名（可选）。省略则按日期自动命名，如「体检 2026-01-15」。',
        },
        description: {
          type: 'string',
          description: '周期说明（可选）：这一期体检要收敛什么。',
        },
        end_date: {
          type: 'string',
          description: '周期截止日期 YYYY-MM-DD（可选）。',
        },
        max_unassigned: {
          type: 'integer',
          description: '游离模块差距的报出上限（可选，默认 50）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_gov_start',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => ({
      project_path: ctx.projectRoot,
      ...(typeof args?.name === 'string' && args.name.length > 0 ? { name: args.name } : {}),
      ...(typeof args?.description === 'string' && args.description.length > 0 ? { description: args.description } : {}),
      ...(typeof args?.end_date === 'string' && args.end_date.length > 0 ? { end_date: args.end_date } : {}),
      ...(Number.isInteger(args?.max_unassigned) && args.max_unassigned > 0
        ? { max_unassigned: args.max_unassigned }
        : {}),
    }),
    assert: assertGovStart,
    render: (result) => [{ type: 'text', text: shapeStart(result) }],
  }
}

/**
 * 内容断言：周期必须真的被建出来，并且建档结果本身是诚实的。
 *
 * 两种内核回答都要能过：
 *   - `ok:true`  → 必须带一个非空的周期 id（后续流转按这个 id 操作）。
 *   - `ok:false` → 内核明确说了失败原因（message），这是诚实的失败，不是静默空。
 *
 * 两者的共同底线：必须能拿出周期 id。拿不出 id 说明周期没真正落库，
 * 后续 `coderef_gov_transition` 无从引用，这次建档就是空转。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertGovStart(result) {
  if (result === null || typeof result !== 'object') {
    return { ok: false, reason: '内核返回的不是对象，无法确认体检周期是否建档成功' }
  }
  const cycle = result.cycle
  if (cycle === null || typeof cycle !== 'object') {
    return { ok: false, reason: '返回体缺少 cycle 对象，无法确认体检周期是否建档成功' }
  }
  if (typeof cycle.id !== 'string' || cycle.id.length === 0) {
    return { ok: false, reason: '返回体的 cycle 缺少周期 id，后续流转无法引用这个周期' }
  }
  if (result.ok === true) {
    // 成功建档必须说明差距导入的结果，否则"建了档"和"导入了差距"会混为一谈。
    const imported = ['new', 'kept', 'recurred'].every(key => Number.isInteger(result[key]))
    if (!imported) {
      return { ok: false, reason: '返回体缺少差距导入统计（new/kept/recurred），无法确认工作项是否真的入库' }
    }
    return { ok: true, summary: `周期 ${cycle.name}（${cycle.id}）已建档` }
  }
  // 建档失败：内核明确说了原因，才算诚实答案。
  //
  // 这里与 gov_close / gov_transition 的差别是刻意的：内核在"没有目标架构"
  // 这条路径上**确实建了周期行**（随后立刻关闭，note 记为"周期空跑关闭"），
  // 所以周期 id 在手，是一种"建了但空跑"的**部分成功**，而不是内核拒接操作。
  // 渲染时如实说"建档未成功：<原因>"，不把它说成建成了。
  if (typeof result.message === 'string' && result.message.length > 0) {
    return { ok: true, summary: `建档未成功：${result.message}` }
  }
  return { ok: false, reason: '内核既没报告成功也没说明失败原因，无法判断周期是否建档成功' }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeStart(result) {
  if (result === null || typeof result !== 'object') return '建档未返回结果。'
  const cycle = result.cycle ?? {}
  const head = `周期 ${cycle.name ?? ''}（${cycle.id ?? '?'}），状态 ${cycle.status ?? '?'}`

  if (result.ok !== true) {
    return [
      `建档未成功：${result.message ?? '内核未说明原因'}`,
      `周期行已创建（${cycle.id ?? '?'}）但随即被关闭；请按上面的提示先补齐前置条件再重试。`,
    ].join('\n')
  }

  const lines = [
    head,
    `本轮导入：新 ${result.new ?? 0} 条，复用 ${result.kept ?? 0} 条，复发 ${result.recurred ?? 0} 条，`
    + `重新激活 ${result.reactivated ?? 0} 条，跳过 ${result.skipped ?? 0} 条。`,
    '下一步：用 coderef_gov_issues 查看在途工作项，用 coderef_gov_transition 推进状态。',
  ]
  return lines.join('\n')
}
