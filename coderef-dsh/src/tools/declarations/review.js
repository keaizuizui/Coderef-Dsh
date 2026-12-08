/**
 * `coderef_review`：代码审查（tool，LLM + 规则混合产物）。
 *
 * 内核实测字段（code_review.CodeReviewer.review）：
 *   comments:[{file,line,severity?,evidence:'pending-human'|'static-confirmed'|...}] /
 *   summary:string / mode:'diff'|'full'
 *
 * 这是**混合产物**，不是确定性事实：
 *   - 断言核对 mode / comments 数组 / evidence 标记 / summary 是否诚实说明
 *     LLM 可用性，但不把任何评论内容当"已证实的问题"；
 *   - summary 声称"审查完成"却 0 条评论，是假结论，拒绝；
 *   - render 每条评论都带 evidence 标记，并在开头声明"规则 + LLM 产物，
 *     需 coderef_verify_findings 核验后才能采信"。
 *
 * 该工具在 HEAVY_TOOLS 里：buildArgs 强制 background:false，assert 拒绝 running。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

/** 内核 review 的两种模式。 */
export const REVIEW_MODES = Object.freeze(['diff', 'full'])

/** 已知 evidence 标记；新标记出现时不猜语义，只如实展示。 */
export const REVIEW_EVIDENCE = Object.freeze(['pending-human', 'static-confirmed'])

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
export function createReviewToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(reviewToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function reviewToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_review',
    description: [
      '代码评审（逐条审 diff/变更）：当用户要看这次改动的风险、逐条列出变更里的问题与 file:line 评论、并标清哪些是静态证据哪些待人工确认时调用本工具；mode=diff 审变更（需 diff 或 changed_files），mode=full 只用于新项目全量语义首查。',
      '产出是规则 + LLM 的混合建议，每条评论带 evidence 标记（static-confirmed / pending-human）。',
      'LLM 未配置时会降级为待人工确认的占位评论；0 条评论不等于"代码没问题"。',
      '本工具只产出逐条审查意见，不产出"该增量还是全量审计"的治理策略；后者用 coderef_audit_advisor。',
      '要判断某条审查意见是否属实，先用 coderef_verify_findings 做确定性核验再采信。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        mode: { type: 'string', enum: [...REVIEW_MODES], description: 'diff=审变更（默认）；full=新项目全量首查。' },
        diff: { type: 'string', description: 'git diff 文本（mode=diff 用）。' },
        changed_files: { type: 'array', items: { type: 'string' }, description: '变更文件列表（无 diff 时用）。' },
        dimensions: { type: 'array', items: { type: 'string' }, description: '审查维度子集（省略则全部）。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_review',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        mode: typeof args?.mode === 'string' && REVIEW_MODES.includes(args.mode) ? args.mode : 'diff',
        background: false,
      }
      if (typeof args?.diff === 'string' && args.diff.length > 0) mapped.diff = args.diff
      if (Array.isArray(args?.changed_files) && args.changed_files.every(f => typeof f === 'string')) {
        mapped.changed_files = args.changed_files
      }
      if (Array.isArray(args?.dimensions) && args.dimensions.every(d => typeof d === 'string')) {
        mapped.dimensions = args.dimensions
      }
      return mapped
    },
    assert: assertReview,
    render: result => [{ type: 'text', text: shapeReview(result) }],
  }
}

/**
 * 内容断言：评论必须带 evidence 标记，空集合必须配"未执行/LLM 不可用"的说明。
 * 评论内容本身一律不当确定性事实。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertReview(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断代码审查是否产出' }
  }
  if (looksRunning(result)) {
    return { ok: false, reason: '内核返回 running/task_id，审查尚未产出；不能把运行中当审查结论' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `审查未执行：${result.error ?? '内核报错'}` }
  }
  if (!REVIEW_MODES.includes(result.mode)) {
    return { ok: false, reason: `mode=${JSON.stringify(result.mode)} 不是 diff/full，无法判断审查范围` }
  }
  if (!Array.isArray(result.comments)) {
    return { ok: false, reason: '返回体缺少 comments 数组，无法得到审查意见' }
  }
  if (typeof result.summary !== 'string' || result.summary.length === 0) {
    return { ok: false, reason: '返回体缺少 summary，无法知道审查是否真的执行、LLM 是否可用' }
  }
  for (const [index, comment] of result.comments.entries()) {
    if (!isObject(comment)) return { ok: false, reason: `第 ${index + 1} 条评论不是对象` }
    if (typeof comment.evidence !== 'string' || comment.evidence.length === 0) {
      return { ok: false, reason: `第 ${index + 1} 条评论缺少 evidence 标记，无法区分已核验与待人工确认` }
    }
  }
  if (result.comments.length === 0) {
    // 只有明确说"LLM 不可用 / 处理 0 单元"才放行；否则 0 条 + "审查完成"=假结论。
    const honestEmpty = /LLM[^，。]{0,6}不可用|未配置|处理 0|无可审查|未解析/.test(result.summary)
    if (!honestEmpty) {
      return { ok: false, reason: '审查报完成但 comments 为空，不能写成"代码没有问题"' }
    }
    return { ok: true, summary: '审查未产出评论（LLM 不可用或无输入），不可评为通过' }
  }
  const pending = result.comments.filter(c => c.evidence === 'pending-human').length
  return {
    ok: true,
    summary: `审查产出 ${result.comments.length} 条建议（${pending} 条待人工确认，均为规则+LLM 混合产物，非确定性事实）`,
  }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeReview(result) {
  if (!isObject(result)) return '代码审查未返回结果。'
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return `审查未执行：${result.error ?? '未知错误'}。本次没有得到任何审查意见。`
  }
  const comments = Array.isArray(result.comments) ? result.comments : []
  const lines = [
    `代码审查（mode=${result.mode ?? '?'}）：${comments.length} 条建议。`,
    '【规则 + LLM 混合产物 · 未经确定性核验 · 不可当事实】',
  ]
  for (const [index, c] of comments.entries()) {
    const tag = REVIEW_EVIDENCE.includes(c?.evidence) ? c.evidence : `${c?.evidence ?? '?'}`;
    lines.push(`#${index + 1} ${c?.file ?? '?'}:${c?.line ?? '?'} [evidence=${tag}] ${c?.severity ?? '?'}`)
    if (c?.message) lines.push(`   ${c.message}`)
    if (c?.suggestion) lines.push(`   建议：${c.suggestion}`)
  }
  if (comments.length === 0) lines.push('0 条评论只表示这次没产出意见，不等于代码没有问题。')
  if (typeof result.summary === 'string') lines.push(`摘要：${result.summary}`)
  lines.push('上述建议须经 coderef_verify_findings 核验引用目标后，才可决定是否采信。')
  return lines.join('\n')
}
