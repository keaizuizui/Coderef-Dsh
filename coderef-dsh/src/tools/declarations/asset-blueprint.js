/**
 * coderef_asset_blueprint — 把复刻铺排结论写回资产蓝图（阶段十三 M1）。
 *
 * 只写回确定性可填字段（entry_points / verified_findings 若空），不臆断 steps。
 * 走统一工厂（createKernelTool），buildArgs / assert / render / ctx 四道闸齐全；
 * 强制 background=false 以保证拿到终态。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

const NAME = 'coderef_asset_blueprint'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 参数映射 + 非法值闸门。
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string) }} ctx
 */
export function buildAssetBlueprintArgs(args, ctx) {
  if (typeof args?.canonical !== 'string' || args.canonical.trim().length === 0) {
    throw new TypeError(`${NAME}: canonical 必须是非空字符串（要补全蓝图的资产，支持别名）`)
  }
  const entryPoints = args?.entry_points
  if (entryPoints !== undefined && entryPoints !== null) {
    if (!Array.isArray(entryPoints) || entryPoints.some(s => typeof s !== 'string' || s.trim().length === 0)) {
      throw new TypeError(`${NAME}: entry_points 必须是非空字符串数组`)
    }
  }
  return {
    project_path: ctx?.projectRoot,
    canonical: args.canonical,
    entry_points: Array.isArray(entryPoints) ? entryPoints : [],
    background: false,
  }
}

/**
 * 终态断言：running 拒绝；ok:false（资产未固化）是诚实终态。
 * 关键检查：写回的 blueprint 必须真的在场，且 entry_points 非空或核验有结果——
 * 否则"补全"只是空话，不能当成功渲染。
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertAssetBlueprint(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: `${NAME}: 内核返回的不是结构化对象，无法判断蓝图写回是否执行` }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.status === undefined)) {
    return { ok: false, reason: `${NAME}: 蓝图写回仍在后台运行（task_id=${String(result.task_id)}），尚未产出终态` }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `蓝图写回未执行：${String(result.error ?? '内核报错')}` }
  }
  if (result.ok === false) {
    const why = typeof result.message === 'string' ? result.message
      : (typeof result.error === 'string' ? result.error : '')
    if (why.length === 0) return { ok: false, reason: `${NAME}: 内核报告失败却没有说明原因` }
    return { ok: true, summary: `蓝图未补全：${why}` }
  }
  if (result.ok !== true) return { ok: false, reason: `${NAME}: 返回体缺少明确的 ok 结论字段` }
  if (!isObject(result.blueprint)) {
    return { ok: false, reason: `${NAME}: 返回体缺少 blueprint，无法确认蓝图真的被写回` }
  }
  const eps = Array.isArray(result.blueprint.entry_points) ? result.blueprint.entry_points : []
  const verified = Array.isArray(result.blueprint.verified_findings) ? result.blueprint.verified_findings : []
  if (eps.length === 0 && verified.length === 0) {
    return {
      ok: false,
      reason: `${NAME}: blueprint 的 entry_points / verified_findings 均为空，"补全"没有写入任何确定性字段`,
    }
  }
  return {
    ok: true,
    summary: `资产「${String(result.canonical ?? '?')}」蓝图已写回：入口 ${eps.length} 个，核验 ${verified.length} 条`,
  }
}

/**
 * 人话渲染：写回了什么、没臆断什么。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderAssetBlueprint(result) {
  if (!isObject(result)) return [{ type: 'text', text: '蓝图写回未返回结构化结果。' }]
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return [{ type: 'text', text: `蓝图写回未执行：${String(result.error ?? '内核报错')}。` }]
  }
  if (result.ok === false) {
    const why = typeof result.message === 'string' ? result.message : String(result.summary ?? '内核未说明原因')
    return [{ type: 'text', text: `蓝图未补全：${why}` }]
  }
  const blue = isObject(result.blueprint) ? result.blueprint : {}
  const eps = Array.isArray(blue.entry_points) ? blue.entry_points : []
  const verified = Array.isArray(blue.verified_findings) ? blue.verified_findings : []
  const lines = [`资产「${String(result.canonical ?? '?')}」蓝图已补全。`]
  lines.push(`可信入口 ${eps.length} 个${eps.length > 0 ? `：${eps.join('、')}` : '（未提供）'}。`)
  lines.push(`确定性核验 ${verified.length} 条${verified.length > 0 ? '（仅代表目标存在）' : '（无可核验入口）'}。`)
  lines.push('steps 未由本工具臆断，仍依据目标项目缺口生成；如需复刻请再做 coderef_replicate 铺排。')
  return [{ type: 'text', text: lines.join('\n') }]
}

export function assetBlueprintToolSpec({ backend, projectRoot, timeoutMs = 300_000 } = {}) {
  return {
    name: NAME,
    description: [
      '用户说「复刻铺排有效，把入口和核验结果补回资产蓝图」「把蓝图从骨架补成可复刻的样子」时调用本工具。',
      '把 coderef_replicate 得出的确定性结论写回资产蓝图，仅写回可填字段（entry_points /',
      'verified_findings 若空），不臆断 steps。供对方 AI 确认铺排有效后调用。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        canonical: { type: 'string', description: '要补全蓝图的资产 canonical（或别名）。' },
        entry_points: {
          type: 'array',
          items: { type: 'string' },
          description: '要写入蓝图的可信入口符号列表（来自复刻铺排的确定性结论）。',
        },
      },
      required: ['canonical'],
      additionalProperties: false,
    },
    kernelTool: NAME,
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: buildAssetBlueprintArgs,
    assert: assertAssetBlueprint,
    render: renderAssetBlueprint,
  }
}

export function createAssetBlueprintToolDefinition(options) {
  return createKernelTool(assetBlueprintToolSpec(options)).definition
}
