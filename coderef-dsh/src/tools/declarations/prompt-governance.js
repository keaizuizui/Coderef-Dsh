/**
 * coderef_prompt_governance — Prompt 治理唯一入口（阶段十三 M1）。
 *
 * 一次调用编排：资产生命周期 × 合规审计 × 跨模块一致性。4.6 已合并原
 * coderef_prompt_mgmt / coderef_prompt_audit 的全部能力。诚实话护栏：纯编排 +
 * 确定性规则，不引入 LLM；各维度如实标注是否已执行，不把"未审计"渲染成"无风险"；
 * 跨模块漂移是风险提示而非已发生故障。走统一工厂，四道闸齐全。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

const NAME = 'coderef_prompt_governance'
const ACTIONS = Object.freeze(['overview', 'assets', 'audit', 'cross_module'])
const ASSET_ACTIONS = Object.freeze(['list', 'version', 'compare', 'abtest'])
const FORMATS = Object.freeze(['json', 'text', 'html'])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function enumValue(value, allowed, field, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new TypeError(`${NAME}: ${field} 必须是 ${allowed.join(' / ')} 之一，收到 ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * 参数映射 + 非法值闸门。
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string) }} ctx
 */
export function buildPromptGovernanceArgs(args, ctx) {
  const mapped = {
    project_path: ctx?.projectRoot,
    action: enumValue(args?.action, ACTIONS, 'action', 'overview'),
    asset_action: enumValue(args?.asset_action, ASSET_ACTIONS, 'asset_action', ''),
    out_format: enumValue(args?.out_format, FORMATS, 'out_format', 'json'),
    background: false,
  }
  for (const key of ['name', 'content', 'version', 'abtest_group']) {
    const value = args?.[key]
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new TypeError(`${NAME}: ${key} 必须是字符串`)
    }
    if (typeof value === 'string') mapped[key] = value
  }
  // version / abtest 需要可登记的内容：名字与内容缺失是非法调用，先挡住。
  if (mapped.asset_action === 'version' || mapped.asset_action === 'abtest') {
    if (typeof mapped.name !== 'string' || mapped.name.trim().length === 0
      || typeof mapped.content !== 'string' || mapped.content.trim().length === 0) {
      throw new TypeError(`${NAME}: asset_action=${mapped.asset_action} 必须提供非空 name 与 content`)
    }
  }
  return mapped
}

/**
 * 终态断言：running 拒绝；ok:false（未知 action / 内部错误）是诚实终态。
 * 各 action 必须带上其专属字段，否则"已执行某维度"是空话。
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertPromptGovernance(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: `${NAME}: 内核返回的不是结构化对象，无法判断治理编排是否执行` }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.status === undefined)) {
    return { ok: false, reason: `${NAME}: 治理编排仍在后台运行（task_id=${String(result.task_id)}），尚未产出终态` }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `治理编排未执行：${String(result.error ?? '内核报错')}` }
  }
  if (result.ok === false) {
    const why = typeof result.error === 'string' ? result.error
      : (typeof result.summary === 'string' ? result.summary : '')
    if (why.length === 0) return { ok: false, reason: `${NAME}: 内核报告失败却没有说明原因` }
    return { ok: true, summary: `治理未执行：${why}` }
  }
  if (result.ok !== true) return { ok: false, reason: `${NAME}: 返回体缺少明确的 ok 结论字段` }
  if (typeof result.action !== 'string' || !ACTIONS.includes(result.action)) {
    return { ok: false, reason: `${NAME}: 返回体缺少可识别的 action=${JSON.stringify(result.action)}` }
  }
  if (typeof result.summary !== 'string' || result.summary.trim().length === 0) {
    return { ok: false, reason: `${NAME}: 返回体缺少 summary，无法给出人话结论` }
  }
  if (result.action === 'overview') {
    if (typeof result.asset_count !== 'number' || !Array.isArray(result.assets) || !isObject(result.compliance)) {
      return { ok: false, reason: `${NAME}: overview 返回体缺少 asset_count / assets / compliance，治理总览不完整` }
    }
  } else if (result.action === 'audit') {
    if (!Array.isArray(result.findings) || typeof result.prompt_count !== 'number') {
      return { ok: false, reason: `${NAME}: audit 返回体缺少 findings / prompt_count，无法判断审计是否真的执行` }
    }
  } else if (result.action === 'cross_module') {
    if (!Array.isArray(result.cross_module) || !Array.isArray(result.intra_consistency)) {
      return { ok: false, reason: `${NAME}: cross_module 返回体缺少 cross_module / intra_consistency，漂移结论不可判读` }
    }
  } else if (result.action === 'assets') {
    if (typeof result.asset_action !== 'string' || result.asset_action.length === 0) {
      return { ok: false, reason: `${NAME}: assets 返回体缺少 asset_action，无法判断资产生命周期子动作` }
    }
  }
  return { ok: true, summary: result.summary }
}

/**
 * 人话渲染：以内核 summary 为主，明确"未审计 ≠ 无风险"、漂移是提示而非故障。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderPromptGovernance(result) {
  if (!isObject(result)) return [{ type: 'text', text: 'Prompt 治理编排未返回结构化结果。' }]
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return [{ type: 'text', text: `治理未执行：${String(result.error ?? '内核报错')}。本次没有得到任何结论。` }]
  }
  if (result.ok === false) {
    const why = typeof result.error === 'string' ? result.error : String(result.summary ?? '内核未说明原因')
    return [{ type: 'text', text: `治理未执行：${why}。本次没有得到任何结论。` }]
  }
  const action = result.action
  const lines = [`Prompt 治理 · ${String(action)}：${String(result.summary ?? '')}`]
  if (action === 'overview') {
    lines.push(`资产 ${String(result.asset_count ?? '?')} 项；合规审计 ${String(result.compliance?.prompt_count ?? '?')} 条 prompt，`)
    lines.push(`注入 ${String(result.compliance?.injection_count ?? '?')}、一致性 ${String(result.compliance?.consistency_count ?? '?')}；跨模块关注 ${String(result.cross_module_count ?? '?')} 处。`)
  } else if (action === 'audit') {
    lines.push(`审计 ${String(result.prompt_count ?? '?')} 条 prompt，findings ${String((result.findings ?? []).length)} 条。`)
  } else if (action === 'cross_module') {
    lines.push(`跨模块关注 ${String(result.cross_module_count ?? '?')} 处，单模块内一致性冲突 ${String(result.intra_consistency_count ?? '?')} 处。`)
  }
  lines.push('')
  lines.push('注：结论来自确定性规则，未审计不等于无风险；跨模块同名漂移是风险提示，非已发生故障。')
  return [{ type: 'text', text: lines.join('\n') }]
}

export function promptGovernanceToolSpec({ backend, projectRoot, timeoutMs = 300_000 } = {}) {
  return {
    name: NAME,
    description: [
      '用户说「Prompt 资产现在健康吗」「登记一个新版本的 prompt / 做 A/B 择优」「审一下 prompt 有没有注入风险」「不同模块的同名角色定义是否漂移」时调用本工具。',
      'Prompt 治理唯一入口（已合并原 prompt_mgmt / prompt_audit）：',
      'action=overview 治理总览；assets 资产生命周期（list/version/compare/abtest）；',
      'audit 合规审计（注入 + 一致性）；cross_module 跨模块一致性专项。',
      '纯编排 + 确定性规则，不引入 LLM；未审计如实标注，不渲染成"无风险"；漂移是提示而非故障。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS, description: 'overview / assets / audit / cross_module（默认 overview）。' },
        name: { type: 'string', description: '资产名（assets 用）。' },
        content: { type: 'string', description: '资产内容（assets version / abtest 登记用）。' },
        version: { type: 'string', description: '版本号（assets version / compare / abtest 用）。' },
        abtest_group: { type: 'string', description: 'A/B 分组（assets abtest 用）。' },
        asset_action: { type: 'string', enum: ASSET_ACTIONS, description: '资产生命周期子动作（action=assets 时用）。' },
        out_format: { type: 'string', enum: FORMATS, description: '合规审计输出格式（action=audit 用，默认 json）。' },
      },
      additionalProperties: false,
    },
    kernelTool: NAME,
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: buildPromptGovernanceArgs,
    assert: assertPromptGovernance,
    render: renderPromptGovernance,
  }
}

export function createPromptGovernanceToolDefinition(options) {
  return createKernelTool(promptGovernanceToolSpec(options)).definition
}
