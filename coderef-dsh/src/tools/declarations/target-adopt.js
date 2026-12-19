/**
 * `coderef_target_adopt`：按角色纳入游离模块（tool）。
 *
 * 内核实测字段（arch_gap_analyzer.adopt_free_modules）：
 *   status / adopted:[{module,monitored,fan_in,entry}] / adopted_count /
 *   remaining_free / remaining_unmodeled / role_id / role_name / target_arch /
 *   path / not_found / dry_run? / note?
 *
 * 断言盯住"采纳状态"：status 必须是 completed/error，adopted_count 必须等于
 * adopted 长度，剩余游离数必须是数字。`adopted_count:0` 且没有 note 是假成功；
 * 有 note 则是诚实的"没有可纳入项"，不能读成"采纳成功"。
 *
 * 默认 dry_run:true：AI 不应在人未确认时改目标架构；显式传 dry_run:false 才落盘。
 */
import { createKernelTool } from '../factory.js'
import { spillUnreadableReason, unpackSpill } from './spill.js'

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
export function createTargetAdoptToolDefinition({ backend, projectRoot, timeoutMs = 120_000 }) {
  return createKernelTool(targetAdoptToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function targetAdoptToolSpec({ backend, projectRoot, timeoutMs = 120_000 }) {
  return {
    name: 'coderef_target_adopt',
    description: [
      '把 coderef_arch_gap 报出的游离/未建模模块按角色批量纳入目标架构（机械性归属动作）。',
      '默认 dry_run=true 只预览、不落盘；确认拟纳入清单后才显式传 dry_run=false 写入。',
      '返回采纳状态与纳入后剩余的游离/未建模数；adopted_count=0 且有 note 表示"没有可纳入项"，不是采纳成功。',
      '要判断"游离模块纳进去了没"就调用它看 status/adopted_count，不要凭印象回答。',
      '目标架构最终由人确认后生效；本工具不替人做归属决策。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        role_id: { type: 'string', description: '纳入的目标角色 id（缺省取第一个技术角色）。' },
        modules: { type: 'array', items: { type: 'string' }, description: '指定纳入的游离模块路径（缺省按 monitored 取全部）。' },
        monitored: { type: 'string', enum: ['free', 'all'], description: 'free=仅真游离（默认）；all=连未建模一并纳入。' },
        dry_run: { type: 'boolean', description: 'true=只预览不落盘（默认 true，安全）；false=确认后写入。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_target_adopt',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        // 默认预览：AI 不替人改目标架构。
        dry_run: typeof args?.dry_run === 'boolean' ? args.dry_run : true,
        monitored: typeof args?.monitored === 'string' && ['free', 'all'].includes(args.monitored) ? args.monitored : 'free',
        background: false,
      }
      if (typeof args?.role_id === 'string' && args.role_id.length > 0) mapped.role_id = args.role_id
      if (Array.isArray(args?.modules) && args.modules.every(m => typeof m === 'string')) mapped.modules = args.modules
      return mapped
    },
    assert: assertTargetAdopt,
    render: result => [{ type: 'text', text: shapeTargetAdopt(result) }],
  }
}

/**
 * 内容断言：采纳状态字段必须存在且自洽。
 *
 * 先解协议层 spill 信封：`adopted` 列表大时整份答案落盘，信封里没有 status /
 * adopted_count。不先解包，正常答案会被判成「未知 status」；读不回时
 * fail-closed，并把路径写进理由。
 *
 * @param {any} raw 内核返回体（可能是 spill 信封）
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertTargetAdopt(raw) {
  const read = unpackSpill(raw)
  if (read.kind === 'unreadable') {
    return { ok: false, reason: spillUnreadableReason(read, '采纳结果') }
  }
  const result = read.value
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断采纳是否执行' }
  }
  if (typeof result.status !== 'string' || !['completed', 'error'].includes(result.status)) {
    return { ok: false, reason: `未知 status=${JSON.stringify(result.status)}，无法判断采纳状态` }
  }
  if (result.status === 'error') {
    const detail = typeof result.error === 'string' && result.error.length > 0 ? result.error : ''
    if (detail.length === 0) return { ok: false, reason: '内核报 status=error 却没说明原因' }
    return { ok: true, summary: `采纳未执行：${detail}` }
  }
  if (!Array.isArray(result.adopted)) {
    return { ok: false, reason: '返回体缺少 adopted 列表，无法确认纳入了哪些模块' }
  }
  if (!Number.isInteger(result.adopted_count) || result.adopted_count !== result.adopted.length) {
    return {
      ok: false,
      reason: `adopted_count=${JSON.stringify(result.adopted_count)} 与 adopted.length=${result.adopted.length} 不一致`,
    }
  }
  for (const key of ['remaining_free', 'remaining_unmodeled']) {
    if (!Number.isInteger(result[key]) || result[key] < 0) {
      return { ok: false, reason: `${key} 不是非负整数，无法判断纳入后还剩多少游离模块` }
    }
  }
  if (typeof result.role_id !== 'string' || !isObject(result.target_arch)) {
    return { ok: false, reason: '返回体缺少 role_id 或 target_arch，无法确认采纳动作落到哪个角色/架构' }
  }
  // 空值闸门：0 纳入必须有"没有可纳入项"的说明，不能当成功。
  if (result.adopted_count === 0) {
    const note = typeof result.note === 'string' ? result.note : ''
    if (!/没有可纳入|均未归属|无可纳入|无游离/.test(note)) {
      return { ok: false, reason: '采纳数为 0 且没有"无可纳入项"说明，不能把空操作渲染成采纳成功' }
    }
    return { ok: true, summary: `没有可纳入的游离模块（${note}）` }
  }
  const mode = result.dry_run === true ? '预览（未落盘）' : (result.dry_run === false ? '已落盘' : '状态未明')
  return { ok: true, summary: `采纳 ${result.adopted_count} 个模块，${mode}；剩余游离 ${result.remaining_free}` }
}

/**
 * @param {any} raw 内核返回体（可能是 spill 信封）
 * @returns {string}
 */
export function shapeTargetAdopt(raw) {
  const read = unpackSpill(raw)
  if (read.kind === 'unreadable') return spillUnreadableReason(read, '采纳结果')
  const result = read.value
  if (!isObject(result)) return '采纳结果未返回。'
  if (result.status === 'error') return `采纳未执行：${result.error ?? '未知错误'}。`
  const mode = result.dry_run === true ? '预览（未落盘）' : (result.dry_run === false ? '已写入目标架构' : '落盘状态未知')
  const lines = [
    `采纳状态：${result.status}，${mode}。`,
    `纳入 ${result.adopted_count ?? 0} 个模块到角色 ${result.role_id ?? '?'}（${result.role_name ?? '?'}）。`,
    `纳入后剩余：真游离 ${result.remaining_free ?? '?'} / 未建模 ${result.remaining_unmodeled ?? '?'}。`,
  ]
  if (result.adopted_count === 0) lines.push(`说明：${result.note ?? '没有可纳入项'}。这不是"采纳失败"，也不是"采纳成功"。`)
  if (Array.isArray(result.adopted)) {
    for (const item of result.adopted) lines.push(`  - ${item?.module ?? '?'}（${item?.monitored ?? '?'}，fan_in=${item?.fan_in ?? '?'}）`)
  }
  if (typeof result.path === 'string' && result.path.length > 0) lines.push(`写入文件：${result.path}`)
  lines.push('目标架构最终由人确认后生效；预览结果不可当成已落盘。')
  return lines.join('\n')
}
