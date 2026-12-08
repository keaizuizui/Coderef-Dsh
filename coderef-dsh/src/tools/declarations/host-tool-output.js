/**
 * 宿主侧工具的一个小公共件：把「结构化结论」变成 Host 要的 `{ report }`。
 *
 * 为什么需要它（真机抓到的坑，两连击）：
 *
 *   1. Host 注册工具时校验 `output { schema, render }`
 *      （packages/core/tools/src/index.ts:134）。没声明就直接注册失败——
 *      单元测试用替身 ctx.tools.register 不校验这个字段，所以测试全绿、真机全废。
 *
 *   2. 声明了 `output.schema = { report: string }` 之后，`execute` 必须真的返回
 *      `{ report }`。返回 `{ ok, reason }` 的话，render 读 `value.report` 得到
 *      undefined，模型收到的是**空字符串**——工具「注册成功、一调用什么都没有」，
 *      比注册失败更难发现。
 *
 * 所以这两件事必须一起做，写成一个公共件，避免三个工具各写一遍再各自跑偏。
 */

/**
 * 给工具定义补上 output 声明。
 * @param {any} definition 已有 name/description/parameters/execute 的定义
 * @returns {any} 同一个对象（就地补 output）
 */
export function withReportOutput(definition) {
  if (definition === null || typeof definition !== 'object') return definition
  definition.output = {
    schema: {
      type: 'object',
      properties: { report: { type: 'string' } },
      required: ['report'],
      additionalProperties: false,
    },
    render: (_args, value) => [{ type: 'text', text: String(value?.report ?? '') }],
  }
  return definition
}

/**
 * 把结构化结论翻成一段人话，塞进 `report`。
 *
 * 失败先说「为什么」，再说「下一步」——模型和人都需要这两半。
 * 成功优先用现成的 summary，没有就按字段拼，绝不给空串。
 *
 * @param {any} value
 * @returns {{ report: string }}
 */
export function toReport(value) {
  if (value === null || value === undefined) return { report: '这次没有拿到结果。' }
  if (typeof value === 'string') return { report: value }

  if (value.ok === false) {
    const reason = typeof value.reason === 'string' && value.reason.length > 0
      ? value.reason
      : '这次没成功，但工具没给原因'
    const rows = Array.isArray(value.rows) && value.rows.length > 0
      ? `\n${value.rows.map(row => `  ${row}`).join('\n')}`
      : ''
    return { report: `${reason}${rows}` }
  }

  if (typeof value.summary === 'string' && value.summary.length > 0) return { report: value.summary }
  if (typeof value.report === 'string' && value.report.length > 0) return { report: value.report }

  const bits = []
  if (typeof value.stage === 'string' && value.stage.length > 0) bits.push(`当前步骤：${value.stage}`)
  if (typeof value.count === 'number') bits.push(`共 ${value.count} 项`)
  if (Array.isArray(value.assets) && value.assets.length > 0) {
    bits.push(...value.assets.map(name => `  ${name}`))
  }
  if (typeof value.name === 'string' && value.name.length > 0) bits.push(`名字：${value.name}`)
  return { report: bits.length > 0 ? bits.join('\n') : '完成' }
}
