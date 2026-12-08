/**
 * `coderef_change_report`：人话版变更报告（tool）。
 *
 * 内核实测字段（change_report.ChangeReport.report）：
 *   items:[{file,added,modified,impact,risk,source:'llm'|'structural'}] /
 *   summary:string / generated_by:'llm'|'structural' / disclaimer:string
 *
 * 报告可能很大：内核 spill 时只回 `{note, file_path, chars}` 信封，声明必须
 * 把载荷读回来，与内联路径一样逐条渲染 items；读不回就 fail-closed，绝不
 * 只凭一个路径宣布报告已生成。
 *
 * 这是 LLM/结构化混合产物：generated_by='llm' 时，summary/added/impact/risk
 * 都是 AI 生成，断言不能把它们当确定性事实；render 必须带上 disclaimer 和
 * "请以实际代码为准"的提示。空 items 要说"未解析到变更/不可评"，不是"无风险"。
 *
 * 该工具在 HEAVY_TOOLS 里：buildArgs 强制 background:false，assert 拒绝 running。
 */
import { createKernelTool } from '../factory.js'
import { unwrapSpill } from './spill.js'
import { kernelErrorReason } from '../registry.js'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function looksRunning(result) {
  return result.status === 'running'
    || (typeof result.task_id === 'string' && result.task_id.length > 0
      && !['completed', 'ok', 'error'].includes(result.status))
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function createChangeReportToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(changeReportToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function changeReportToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_change_report',
    description: [
      '把 git diff 归纳成人话版变更说明：新增/修改/可能影响/风险，让不懂代码的人看懂改了什么。',
      'LLM 不可用时自动降级为结构化摘要，generated_by 会如实标注 llm/structural。',
      '报告很大时内核会 spill 成路径信封，声明会读回载荷再按白名单渲染；读不回则本次不可评。',
      '报告是 AI 生成、需以实际代码为准；要判断某条论断是否属实，请用 coderef_verify_findings 核验。',
      '要回答"这次改动到底做了什么"就调用它，不要凭印象回答。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        diff: { type: 'string', description: 'git diff 文本（必填；空 diff 无法生成报告）。' },
      },
      required: ['diff'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_change_report',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      if (typeof args?.diff !== 'string' || args.diff.length === 0) {
        throw new Error('diff 不能为空：没有变更内容就没有可归纳的报告')
      }
      return {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        diff: args.diff,
        background: false,
      }
    },
    assert: assertChangeReport,
    render: result => [{ type: 'text', text: shapeChangeReport(result) }],
  }
}

/**
 * 内容断言：落盘分支 / 内联分支二选一；空报告不能当"无风险"。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertChangeReport(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断变更报告是否生成' }
  }
  if (looksRunning(result)) {
    return { ok: false, reason: '内核返回 running/task_id，报告尚未生成；不能把运行中当报告' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `报告未生成：${result.error ?? '内核报错'}` }
  }
  // spill 信封只给路径；载荷读回来后，下面所有判定与内联路径完全一致。
  const payload = unwrapSpill(result)
  if (payload !== null) {
    result = payload
  } else if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return { ok: false, reason: '内核 spill 的变更报告载荷读不回，不能只凭一个路径说报告已落盘' }
  }
  if (!Array.isArray(result.items)) {
    return { ok: false, reason: '返回体既无 file_path 也无 items 数组，无法得到变更报告' }
  }
  if (typeof result.summary !== 'string' || result.summary.length === 0) {
    return { ok: false, reason: '返回体缺少 summary 摘要，无法交付人话报告' }
  }
  if (!['llm', 'structural'].includes(result.generated_by)) {
    return { ok: false, reason: `generated_by=${JSON.stringify(result.generated_by)} 不是 llm/structural` }
  }
  if (typeof result.disclaimer !== 'string' || result.disclaimer.length === 0) {
    return { ok: false, reason: '返回体缺少 disclaimer，AI 生成报告没有免责声明不可交付' }
  }
  if (result.items.length === 0) {
    // 内核诚实空：summary 明说"未解析到任何代码变更"。没有这句就是假空。
    if (!/未解析|没有变更|无变更|空/.test(result.summary)) {
      return { ok: false, reason: '报告 items 为空却给出正面/完成结论，不能写成"无风险"' }
    }
    return { ok: true, summary: '未解析到代码变更，报告无内容（不可评，不是"无风险"）' }
  }
  for (const [index, item] of result.items.entries()) {
    if (!isObject(item)) return { ok: false, reason: `第 ${index + 1} 条报告项不是对象` }
    if (typeof item.file !== 'string' || item.file.length === 0) {
      return { ok: false, reason: `第 ${index + 1} 条报告项缺少 file，无法核对改动位置` }
    }
    if (!['llm', 'structural'].includes(item.source)) {
      return { ok: false, reason: `第 ${index + 1} 条报告项 source=${JSON.stringify(item.source)} 无法标注来源` }
    }
  }
  const sourceNote = result.generated_by === 'llm' ? '（AI 生成，需人工核对）' : '（结构化降级摘要）'
  return { ok: true, summary: `变更报告 ${result.items.length} 条${sourceNote}` }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeChangeReport(result) {
  if (!isObject(result)) return '变更报告未返回结果。'
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return `报告未生成：${result.error ?? '未知错误'}。`
  }
  // 与 assertChangeReport 一样先解包，再逐条渲染 items 白名单字段。
  const payload = unwrapSpill(result)
  if (payload !== null) {
    result = payload
  } else if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return [
      `内核 spill 的变更报告载荷读不回（${result.file_path}，${result.chars ?? '?'} 字符），本次不可评；`,
      '不要把原始 spill 文件当结论，也不要凭记忆复述风险描述。',
    ].join('\n')
  }
  const items = Array.isArray(result.items) ? result.items : []
  const lines = [`变更报告：${items.length} 条（生成方式 ${result.generated_by ?? '未知'}）`]
  if (result.generated_by === 'llm') {
    lines.push('【AI 生成内容 · 未经确定性核验 · 请以实际代码为准】')
  }
  if (items.length === 0) lines.push(`无内容：${result.summary ?? '未解析到变更'}（不可评为"无风险"）。`)
  for (const [index, item] of items.entries()) {
    lines.push(`#${index + 1} ${item?.file ?? '?'} [${item?.source ?? '?'}]`)
    if (item?.added) lines.push(`  新增：${item.added}`)
    if (item?.modified) lines.push(`  修改：${item.modified}`)
    if (item?.impact) lines.push(`  影响：${item.impact}`)
    if (item?.risk) lines.push(`  风险：${item.risk}`)
  }
  if (typeof result.summary === 'string') lines.push(`摘要：${result.summary}`)
  if (typeof result.disclaimer === 'string') lines.push(result.disclaimer)
  lines.push('要核对某条 AI 描述是否属实，请用 coderef_verify_findings 做确定性核验。')
  return lines.join('\n')
}
