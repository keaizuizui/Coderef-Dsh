/**
 * coderef_replicate — 复刻铺排（缺口检测 + 复刻指引）工具面（阶段十三 M1）。
 *
 * 这是审计工具，不自动改代码：它给出"已采用 / 未采用模块"的确定性缺口、步骤、
 * 入口与确定性核验。声明走统一工厂（createKernelTool），四道闸齐全；
 * buildArgs 强制 background=false，避免把 {status:'running', task_id} 当结论。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

const NAME = 'coderef_replicate'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 参数映射 + 非法值闸门。
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string) }} ctx
 */
export function buildReplicateArgs(args, ctx) {
  if (typeof args?.canonical !== 'string' || args.canonical.trim().length === 0) {
    throw new TypeError(`${NAME}: canonical 必须是非空字符串（要复刻的已固化资产，支持别名）`)
  }
  const verify = args?.verify_symbols
  if (verify !== undefined && verify !== null && typeof verify !== 'boolean') {
    throw new TypeError(`${NAME}: verify_symbols 必须是布尔值，收到 ${JSON.stringify(verify)}`)
  }
  return {
    project_path: ctx?.projectRoot,
    canonical: args.canonical,
    verify_symbols: typeof verify === 'boolean' ? verify : true,
    background: false,
  }
}

/**
 * 终态断言：running 拒绝；ok:false（资产未固化 / 签名收集失败）是诚实终态。
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertReplicate(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: `${NAME}: 内核返回的不是结构化对象，无法判断复刻铺排是否执行` }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.status === undefined)) {
    return { ok: false, reason: `${NAME}: 复刻铺排仍在后台运行（task_id=${String(result.task_id)}），尚未产出结论` }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `复刻铺排未执行：${String(result.error ?? '内核报错')}` }
  }
  if (result.ok === false) {
    const why = typeof result.message === 'string' ? result.message
      : (typeof result.error === 'string' ? result.error : '')
    if (why.length === 0) return { ok: false, reason: `${NAME}: 内核报告失败却没有说明原因` }
    return { ok: true, summary: `铺排未执行：${why}` }
  }
  if (result.ok !== true) return { ok: false, reason: `${NAME}: 返回体缺少明确的 ok 结论字段` }

  if (!isObject(result.gap_report)) {
    return { ok: false, reason: `${NAME}: 返回体缺少 gap_report，无法判断采用缺口是否真的算出来` }
  }
  for (const key of ['steps', 'entry_points', 'verified_findings']) {
    if (!Array.isArray(result[key])) {
      return { ok: false, reason: `${NAME}: 返回体缺少 ${key} 数组，复刻指引不可判读` }
    }
  }
  if (typeof result.blueprint_complete !== 'boolean') {
    return { ok: false, reason: `${NAME}: 返回体缺少 blueprint_complete，无法判断蓝图是否可复刻` }
  }
  return {
    ok: true,
    summary: `资产「${String(result.canonical ?? '?')}」铺排完成：${String(result.gap_report.total_modules ?? '?')} 模块中已采用 ${String(result.gap_report.adopted_count ?? '?')} 个，`
      + `步骤 ${result.steps.length} 条，蓝图${result.blueprint_complete ? '完整' : '待补全'}`,
  }
}

/**
 * 人话渲染：缺口 + 步骤 + 入口 + 核验，并明确"只铺排、不改代码"。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderReplicate(result) {
  if (!isObject(result)) return [{ type: 'text', text: '复刻铺排未返回结构化结果。' }]
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return [{ type: 'text', text: `复刻铺排未执行：${String(result.error ?? '内核报错')}。` }]
  }
  if (result.ok === false) {
    const why = typeof result.message === 'string' ? result.message : String(result.summary ?? '内核未说明原因')
    return [{ type: 'text', text: `铺排未执行：${why}` }]
  }

  const gap = isObject(result.gap_report) ? result.gap_report : {}
  const steps = Array.isArray(result.steps) ? result.steps : []
  const entries = Array.isArray(result.entry_points) ? result.entry_points : []
  const verified = Array.isArray(result.verified_findings) ? result.verified_findings : []
  const lines = [
    `复刻铺排：资产「${String(result.canonical ?? '?')}」，目标 ${String(gap.total_modules ?? '?')} 个模块中已采用 ${String(gap.adopted_count ?? '?')} 个。`,
    `蓝图${result.blueprint_complete === true ? '完整' : `待补全（缺 ${(result.blueprint_missing_fields ?? []).join('、') || '字段'}）`}。`,
  ]
  lines.push('')
  if (steps.length === 0) {
    lines.push('复刻步骤：无可确定性给出的步骤（蓝图待补全，不臆造步骤）。')
  } else {
    lines.push('复刻步骤：')
    for (const step of steps.slice(0, 30)) {
      lines.push(`- ${typeof step === 'string' ? step : String(step?.description ?? step?.detail ?? step?.action ?? '?')}`)
    }
  }
  if (entries.length > 0) lines.push(`入口符号：${entries.join('、')}`)
  else lines.push('入口符号：未提供（需自行确定）。')
  if (verified.length > 0) lines.push(`确定性核验 ${verified.length} 条（仅代表引用目标存在，不代表语义正确）。`)
  lines.push('')
  lines.push('注：本工具只做铺排与核验，不自动改代码；"未采用"不等于"应该采用"。')
  return [{ type: 'text', text: lines.join('\n') }]
}

export function replicateToolSpec({ backend, projectRoot, timeoutMs = 300_000 } = {}) {
  return {
    name: NAME,
    description: [
      '用户说「把这个资产复刻到另一个项目」「看下目标项目对某设计缺哪些模块」「给我一份复刻指引 / 步骤」时调用本工具。',
      '复刻铺排：检测目标项目对某已固化资产的采用缺口，输出确定性 gap_report（已采用 / 未采用模块）、',
      'steps（复刻步骤）、entry_points（入口）与 verified_findings（复用 coderef_verify_findings 的确定性核验）。',
      '只铺排不自动改代码；template_code 缺失会明确标注待补全；未采用不等于该采用。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        canonical: { type: 'string', description: '要复刻的已固化资产 canonical（或别名）。' },
        verify_symbols: { type: 'boolean', description: '是否对蓝图入口做确定性核验（默认 true）。' },
      },
      required: ['canonical'],
      additionalProperties: false,
    },
    kernelTool: NAME,
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: buildReplicateArgs,
    assert: assertReplicate,
    render: renderReplicate,
  }
}

export function createReplicateToolDefinition(options) {
  return createKernelTool(replicateToolSpec(options)).definition
}
