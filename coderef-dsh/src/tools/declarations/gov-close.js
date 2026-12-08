/**
 * 体检周期收尾：`coderef_gov_close`.
 *
 * 收尾一个周期并产出本期统计——单期报告的基础数据，也是跨期趋势里"这一期
 * 完成了多少、剩多少、复发了多少"的来源。
 *
 * 内核的真实回答（实测，非推断）：
 *   - 成功：`{ok:true, cycle:{id,name,status:"closed",end_date,note,...},
 *     summary:{cycle_id,total,done,rejected,recurred,completion_rate,remaining},
 *     tool, project_path}`
 *   - 没有 open 周期：`{ok:false, message:"没有 open 周期可关闭，请先用
 *     coderef_gov_start 建档"}`
 *
 * 所以"统计字段真的存在"是要断言的：成功时 `summary` 必须带齐
 * total/done/remaining/rejected/recurred/completion_rate 六个数字。
 * 缺一个就说明这不是一份可用的本期统计——把它渲染成"本期完成率 0%"会
 * 把"统计没出来"说成"这期什么都没做完"。
 */
import { createKernelTool } from '../factory.js'

/** 本期统计里必须存在的字段。 */
export const GOV_SUMMARY_FIELDS = [
  'total',
  'done',
  'remaining',
  'rejected',
  'recurred',
  'completion_rate',
]

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createGovCloseToolDefinition({ backend, projectRoot, timeoutMs = 120_000 }) {
  return createKernelTool(govCloseToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function govCloseToolSpec({ backend, projectRoot, timeoutMs = 120_000 }) {
  return {
    name: 'coderef_gov_close',
    description: [
      '收尾一个体检周期，并返回本期统计（总数 / 已闭环 / 剩余 / 豁免 / 复发 / 完成率）。',
      '周期收尾后跨期趋势才会把它算进去——想让"这个项目每期治理掉了多少"可查，就要在每期结束时调用它。',
      'cid 省略时内核会关闭当前进行中的周期；没有进行中的周期会直接报错。',
      '只在做「本期体检结束、归档本期结论」时调用它；平时推进工作项用 coderef_gov_transition。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        cid: {
          type: 'string',
          description: '要收尾的周期 id（可选，缺省关闭当前进行中的周期）。',
        },
        note: {
          type: 'string',
          description: '收尾备注（可选，写进周期记录）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_gov_close',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => ({
      project_path: ctx.projectRoot,
      ...(typeof args?.cid === 'string' && args.cid.length > 0 ? { cid: args.cid } : {}),
      ...(typeof args?.note === 'string' && args.note.length > 0 ? { note: args.note } : {}),
    }),
    assert: assertGovClose,
    render: (result) => [{ type: 'text', text: shapeClose(result) }],
  }
}

/**
 * 内容断言：本期统计必须真的在返回体里。
 *
 * 逐字段检查：六个统计量都必须是数字，且 `cycle.id` 必须存在（不然收尾的
 * 是哪个周期都说不清）。内核明确拒绝（没有 open 周期）时，内核自己说了原因，
 * 这是诚实的失败——但它同样意味着"没有统计"，按族的统一规则显式报错。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertGovClose(result) {
  if (result === null || typeof result !== 'object') {
    return { ok: false, reason: '内核返回的不是对象，无法确认周期是否收尾成功' }
  }
  if (result.ok !== true) {
    const message = typeof result.message === 'string' && result.message.length > 0
      ? result.message
      : '内核没有以 ok:true 回答这次收尾'
    return { ok: false, reason: `内核没有完成周期收尾：${message}` }
  }
  const cycle = result.cycle
  if (cycle === null || typeof cycle !== 'object') {
    return { ok: false, reason: '返回体缺少 cycle 对象，无法确认收尾的是哪个周期' }
  }
  if (typeof cycle.id !== 'string' || cycle.id.length === 0) {
    return { ok: false, reason: '返回体的 cycle 缺少周期 id，无法确认收尾的是哪个周期' }
  }
  const summary = result.summary
  if (summary === null || typeof summary !== 'object') {
    return { ok: false, reason: '返回体缺少 summary 本期统计，无法给出这一期的结论' }
  }
  const missing = GOV_SUMMARY_FIELDS.filter(field => !Number.isFinite(summary[field]))
  if (missing.length > 0) {
    return { ok: false, reason: `返回体的 summary 缺少统计字段：${missing.join('/')}` }
  }
  return { ok: true, summary: `周期 ${cycle.name ?? cycle.id} 已收尾，完成率 ${summary.completion_rate}` }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeClose(result) {
  if (result === null || typeof result !== 'object') return '周期收尾未返回结果。'
  const cycle = result.cycle ?? {}
  const summary = result.summary ?? {}
  const rate = Number.isFinite(summary.completion_rate)
    ? `${Math.round(summary.completion_rate * 100)}%`
    : '未知'
  return [
    `周期 ${cycle.name ?? ''}（${cycle.id ?? '?'}）已收尾${cycle.end_date ? `，截止 ${cycle.end_date}` : ''}。`,
    `本期统计：总数 ${summary.total ?? '?'}，已闭环 ${summary.done ?? '?'}，剩余 ${summary.remaining ?? '?'}，`
    + `豁免 ${summary.rejected ?? '?'}，复发 ${summary.recurred ?? '?'}，完成率 ${rate}。`,
    cycle.note ? `收尾备注：${cycle.note}` : '',
    '下一步：用 coderef_gov_report 查看跨期趋势。',
  ].filter(line => line.length > 0).join('\n')
}
