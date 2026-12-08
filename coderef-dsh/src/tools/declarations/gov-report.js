/**
 * 体检报告 / 治理看板：`coderef_gov_report`（人向产物）。
 *
 * 这一族唯一"给人看"的东西：单期结论 + 跨期趋势（复发率）。它的产物是
 * HTML（`gov_report.html` / `gov_board.html` / `project_overview.html`），
 * 可能几十 KB 到几百 KB。
 *
 * 内核的真实回答（实测，非推断）有四种形状：
 *   1. 内核自己 spill（大结果落盘）：`{note, file_path, chars}` —— 整个看板
 *      载荷超过 10KB 时内核会写进 `cache/mcp_out/` 并只回路径。
 *   2. HTML 产物：`{ok:true, active_cycle, summary, trend, status_counts,
 *      _issues:[...], report_html:"<path>"}` —— 注意里面带着整个 issues 列表。
 *   3. 交互看板：`{board_html:"<path>", board_html_str:"<整份 HTML>"}` ——
 *      **整份 HTML 就在返回体里**，直接塞进上下文会炸掉这一轮。
 *   4. 项目总览：`{overview_html:"<path>", sections:{...}, health:{...}}`。
 *
 * 所以这一份声明的职责是：**路径归路径，结论归结论，HTML 一个字都不进上下文。**
 * 数字（完成率/复发/剩余）由这里读出来，HTML 由人自己去打开文件。
 */
import { createKernelTool } from '../factory.js'
import { unwrapSpill } from './spill.js'

/** 产物文件的字段名：内核把 HTML 写到这些键里。 */
export const GOV_REPORT_ARTIFACTS = ['report_html', 'board_html', 'overview_html']

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createGovReportToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(govReportToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function govReportToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_gov_report',
    description: [
      '用户说「给我一份人能读的项目健康报告」「不要 JSON」「给同事看 / 存档」「体检报告 / 治理看板」时调用本工具。',
      '出体检报告或治理看板：本期完成率/剩余/复发 + 跨期趋势（每期整改量与复发率）。',
      '产物是 HTML 文件（报告 / 交互看板 / 项目总览），工具只回路径与关键数字，不会把整份 HTML 塞进上下文。',
      '报告里的结论来自治理库的确定性聚合，不调用模型；只想看还有哪些工作项请用 coderef_gov_issues。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['report', 'board', 'overview'],
          description: 'report=单期+跨期报告；board=交互看板（可点按钮流转状态）；overview=项目总览一屏页。',
        },
        cid: {
          type: 'string',
          description: '指定体检周期 id（可选，缺省当前进行中的周期）。',
        },
        out_format: {
          type: 'string',
          enum: ['json', 'html'],
          description: 'action=report 时的输出格式：json=结构化数字（默认），html=额外写出 gov_report.html。',
        },
        output_dir: {
          type: 'string',
          description: '产物输出目录（可选，默认 <项目根>/.coderef/）。',
        },
        interactive: {
          type: 'boolean',
          description: 'action=board 时是否启用交互流转（默认 true，只读看板可设 false）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_gov_report',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const action = ['report', 'board', 'overview'].includes(args?.action) ? args.action : 'report'
      /** @type {Record<string, any>} */
      const mapped = { project_path: ctx.projectRoot, action }
      if (typeof args?.cid === 'string' && args.cid.length > 0) mapped.cid = args.cid
      if (action === 'report') {
        mapped.out_format = args?.out_format === 'html' ? 'html' : 'json'
      }
      if (typeof args?.output_dir === 'string' && args.output_dir.length > 0) {
        mapped.output_dir = args.output_dir
      }
      if (action === 'board' && typeof args?.interactive === 'boolean') {
        mapped.interactive = args.interactive
      }
      return mapped
    },
    assert: assertGovReport,
    render: (result) => [{ type: 'text', text: shapeReport(result) }],
  }
}

/**
 * 内容断言：这份报告必须真的有内容。
 *
 * 两种通过方式：
 *   1. **产物已落盘**——内核 spill 了整个载荷（`file_path`），或者写了 HTML
 *      产物（`report_html` / `board_html` / `overview_html`）。这时候内容在
 *      文件里，模型读路径即可，断言的是"路径存在"这个事实。
 *   2. **结构化结论**——`ok:true` 且 `status_counts` 与 `trend` 都在。此时
 *      还要看有没有周期：既没有进行中周期、`trend` 又是空的，说明这个项目
 *      从未治理过。这种"全零"答案必须被拒绝，否则渲染出来就是"完成率 0%，
 *      一切正常"。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertGovReport(result) {
  if (result === null || typeof result !== 'object') {
    return { ok: false, reason: '内核返回的不是对象，无法确认报告是否真的生成了' }
  }
  // 1. 内核 spill 的载荷读回来走下面同一套判定；读不回 fail closed，
  //    不能只凭一个 file_path 就说治理报告已生成。
  const payload = unwrapSpill(result)
  if (payload !== null) result = payload
  else if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return { ok: false, reason: '内核 spill 的治理报告载荷读不回，不能只凭一个路径说报告已生成' }
  }
  // 2. HTML 产物路径。
  const artifact = GOV_REPORT_ARTIFACTS.find(key => typeof result[key] === 'string' && result[key].length > 0)
  if (artifact !== undefined) {
    return { ok: true, summary: `报告产物已生成（${artifact}）` }
  }
  // 3. 结构化结论。
  if (result.ok !== true) {
    const message = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : '内核没有以 ok:true 回答这次报告请求'
    return { ok: false, reason: `内核没有生成报告：${message}` }
  }
  if (result.status_counts === null || typeof result.status_counts !== 'object') {
    return { ok: false, reason: '返回体缺少 status_counts 状态分布，无法确认报告有内容' }
  }
  if (!Array.isArray(result.trend)) {
    return { ok: false, reason: '返回体缺少 trend 跨期趋势，无法确认报告有内容' }
  }
  const cycle = result.active_cycle
  const hasCycle = cycle !== null && typeof cycle === 'object' && typeof cycle.id === 'string' && cycle.id.length > 0
  if (!hasCycle && result.trend.length === 0) {
    return {
      ok: false,
      reason: '尚未建档：既没有进行中的体检周期，也没有已收尾的跨期趋势，'
        + '这份报告没有任何周期数据——它不代表"这一期什么都没做完"，只代表"从未治理过"。'
        + '先用 coderef_gov_start 建档。',
    }
  }
  return { ok: true, summary: '报告已生成' }
}

/**
 * 把报告渲染成"路径 + 关键数字"。
 *
 * 这里逐字段挑选，绝不 `JSON.stringify` 整个返回体——`board_html_str` 是整份
 * HTML，`_issues` 可能是 500 条工作项带快照，两者进上下文都会挤掉真正要看的
 * 结论。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeReport(result) {
  if (result === null || typeof result !== 'object') return '报告未返回结果。'

  // 与 report.js 一样先解包： spill 信封只是路径，载荷读回来才走下面的白名单。
  const payload = unwrapSpill(result)
  if (payload !== null) result = payload

  if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return [
      `内核 spill 的报告载荷读不回（${result.file_path}，${result.chars ?? '?'} 字符），本次不可评；`,
      '不要把原始 spill 文件当结论，也不要凭记忆复述报告结论。',
    ].join('\n')
  }

  const lines = []
  const artifact = GOV_REPORT_ARTIFACTS.find(key => typeof result[key] === 'string' && result[key].length > 0)
  if (artifact !== undefined) {
    lines.push(`报告产物已生成：${result[artifact]}`)
  }

  const cycle = result.active_cycle
  if (cycle !== null && typeof cycle === 'object' && typeof cycle.id === 'string' && cycle.id.length > 0) {
    lines.push(`当前周期：${cycle.name ?? ''}（${cycle.id}，状态 ${cycle.status ?? '?'}）`)
  } else {
    lines.push('当前没有进行中的体检周期。')
  }

  const summary = result.summary
  if (summary !== null && typeof summary === 'object') {
    const rate = Number.isFinite(summary.completion_rate)
      ? `${Math.round(summary.completion_rate * 100)}%`
      : '未知'
    const recurred = Number.isFinite(summary.recurred) ? summary.recurred : 0
    const total = Number.isFinite(summary.total) && summary.total > 0 ? summary.total : 0
    lines.push(
      `本期：总数 ${summary.total ?? '?'}，已闭环 ${summary.done ?? '?'}，剩余 ${summary.remaining ?? '?'}，`
      + `豁免 ${summary.rejected ?? '?'}，复发 ${recurred}，完成率 ${rate}`
      + (total > 0 ? `（复发率 ${Math.round((recurred / total) * 100)}%）` : ''),
    )
  } else {
    lines.push('本期无统计（没有进行中的周期）。')
  }

  const counts = result.status_counts
  if (counts !== null && typeof counts === 'object') {
    lines.push(`状态分布：${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' / ')}`)
  }

  const trend = result.trend
  if (Array.isArray(trend) && trend.length > 0) {
    lines.push(`跨期趋势（${trend.length} 期）：`)
    for (const row of trend.slice(-8)) {
      const rowRate = Number.isFinite(row?.completion_rate) ? `${Math.round(row.completion_rate * 100)}%` : '未知'
      lines.push(
        `- ${row?.name ?? row?.cycle_id ?? '?'}：已闭环 ${row?.done ?? '?'}，剩余 ${row?.remaining ?? '?'}，`
        + `复发 ${row?.recurred ?? '?'}，完成率 ${rowRate}`,
      )
    }
    if (trend.length > 8) lines.push(`…另有 ${trend.length - 8} 期未列出。`)
  } else {
    lines.push('跨期趋势：尚无已收尾的体检周期。')
  }

  if (artifact === undefined && lines.length === 0) {
    lines.push('报告未提供可读结论。')
  }
  return lines.join('\n')
}
