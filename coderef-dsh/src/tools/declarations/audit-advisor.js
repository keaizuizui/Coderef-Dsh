/**
 * `coderef_audit_advisor`：审计策略判定 + 可选 LLM 功能审查（tool）。
 *
 * 内核实测返回：
 *   { strategy: { strategy:'incr'|'full'|'no_change', reason, changes, impact,
 *                 kg:{exists,built_at,stale}, dimensions_focus, errors },
 *     functional_review?: { llm_available, dimension_reviews, overall,
 *                           recommendation, degraded } }
 *
 * 这是**混合产物**：策略判定来自确定性信号（变更快照 + 图谱影响闭包），
 * 但 `functional_review` 是 LLM 产物。断言只把确定性字段当事实来核对；
 * LLM 段落即使存在，render 也必须打上"未核验/非确定性"标签，
 * 并提示用 coderef_verify_findings 核验后再采信。
 *
 * 该工具在 HEAVY_TOOLS 里，默认后台化；buildArgs 强制 background:false，
 * assert 拒绝 running/task_id。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

/** 内核 review_strategy 的三个策略枚举。 */
export const ADVISOR_STRATEGIES = Object.freeze(['incr', 'full', 'no_change'])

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
export function createAuditAdvisorToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(auditAdvisorToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function auditAdvisorToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_audit_advisor',
    description: [
      '治理顾问（给结论/建议，不逐条评审）：当用户问"这次该增量审计还是全量审计"、要一份审计范围策略与理由时调用本工具；它依据变更信号 + 知识图谱影响闭包 + 图谱新旧给出 incr/full/no_change 策略与 reason，不产出逐条 diff 评论（那用 coderef_review）。',
      '可选叠加 LLM 功能审查（with_functional=true）——那是 LLM 建议，未经确定性核验，不可当事实。',
      'LLM 段落若采信，请先用 coderef_verify_findings 核验论断引用的代码目标是否真实存在。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        with_functional: {
          type: 'boolean',
          description: '是否叠加 LLM 功能审查增强（默认 false；开启后产物仅供参考、需核验）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_audit_advisor',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => ({
      project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
      with_functional: typeof args?.with_functional === 'boolean' ? args.with_functional : false,
      // 重型工具默认后台；强制同步，避免 running 被当结论。
      background: false,
    }),
    assert: assertAuditAdvisor,
    render: result => [{ type: 'text', text: shapeAuditAdvisor(result) }],
  }
}

/**
 * 内容断言：只把确定性字段当事实核对；LLM 字段存在也不提升为"已证实"。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertAuditAdvisor(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断审计策略是否产出' }
  }
  if (looksRunning(result)) {
    return { ok: false, reason: '内核返回 running/task_id，策略判定尚未产出；不能把运行中当建议' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `策略判定未执行：${result.error ?? '内核报错'}` }
  }
  const strategy = result.strategy
  if (!isObject(strategy)) {
    return { ok: false, reason: '返回体缺少 strategy 策略判定块' }
  }
  if (typeof strategy.strategy !== 'string' || !ADVISOR_STRATEGIES.includes(strategy.strategy)) {
    return { ok: false, reason: `strategy=${JSON.stringify(strategy.strategy)} 不是已知策略枚举` }
  }
  if (typeof strategy.reason !== 'string' || strategy.reason.length === 0) {
    return { ok: false, reason: '策略判定缺少 reason，无法说明为什么建议这个范围' }
  }
  if (!isObject(strategy.impact) || typeof strategy.impact.count !== 'number') {
    return { ok: false, reason: '策略判定缺少 impact.count，无法核对影响闭包规模' }
  }
  if (!isObject(strategy.kg) || typeof strategy.kg.exists !== 'boolean') {
    return { ok: false, reason: '策略判定缺少 kg.exists，无法判断图谱是否可用' }
  }
  if (!Array.isArray(strategy.dimensions_focus)) {
    return { ok: false, reason: '策略判定缺少 dimensions_focus 数组' }
  }
  // functional_review 是 LLM 产物：存在即可，但摘要只说"有建议"，绝不复述其内容为事实。
  const fr = result.functional_review
  if (fr !== undefined && fr !== null && !isObject(fr)) {
    return { ok: false, reason: 'functional_review 不是对象，无法判断 LLM 增强是否可用' }
  }
  const llmNote = isObject(fr) && (fr.llm_available === true || fr.degraded === false)
    ? '；含 LLM 功能建议（未核验，非确定性事实）'
    : ''
  return { ok: true, summary: `审计策略建议：${strategy.strategy}（${strategy.reason}）${llmNote}` }
}

/**
 * 渲染：策略判定是确定性事实，功能审查是 LLM 建议，二者严格分栏。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeAuditAdvisor(result) {
  if (!isObject(result)) return '审计建议未返回结果。'
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return `策略判定未执行：${result.error ?? '未知错误'}。本次没有给出任何审计范围建议。`
  }
  const s = isObject(result.strategy) ? result.strategy : {}
  const lines = [
    `审计策略建议：${s.strategy ?? '未知'}`,
    `依据：${s.reason ?? '内核未说明'}`,
    `影响闭包 ${s.impact?.count ?? '?'} 个节点（深度 ${s.impact?.depth ?? '?'}）；图谱${s.kg?.exists ? '存在' : '不存在'}${s.kg?.stale ? '（已过期）' : ''}。`,
    `建议聚焦维度：${Array.isArray(s.dimensions_focus) ? s.dimensions_focus.join('、') || '（无）' : '（无）'}`,
  ]
  if (Array.isArray(s.errors) && s.errors.length > 0) lines.push(`判定过程异常：${s.errors.join('；')}`)
  const fr = result.functional_review
  if (isObject(fr)) {
    lines.push('')
    lines.push('【LLM 功能审查建议 · 未核验 · 非确定性事实】')
    lines.push(`LLM 可用：${fr.llm_available === true ? '是' : '否'}${fr.degraded === true ? '（已降级）' : ''}`)
    if (isObject(fr.overall)) lines.push(`整体建议：${JSON.stringify(fr.overall)}`)
    if (typeof fr.recommendation === 'string') lines.push(`建议：${fr.recommendation}`)
    if (Array.isArray(fr.dimension_reviews) && fr.dimension_reviews.length > 0) {
      lines.push(`维度审查 ${fr.dimension_reviews.length} 项（均为 LLM 建议，未经核验）。`)
    }
    lines.push('以上 LLM 内容不得当作已证实的问题；采信前请用 coderef_verify_findings 核验。')
  }
  return lines.join('\n')
}
