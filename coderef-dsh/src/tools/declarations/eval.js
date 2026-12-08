/**
 * coderef_eval —— 产出物语义评估的工具面（阶段十三 M5）。
 *
 * 内核（`core/output_evaluator.py`）是 LLM-as-judge：它让另一个 LLM 给文本
 * 打 0–1 分，再按「硬指标一票否决 + 平均分达阈值」给出 PASS/FAIL。
 * 这不是测量，是判断。分数会随 judge 的措辞、上下文、甚至调用顺序漂移，
 * 所以这个声明存在的唯一目的就是：不让模型把 PASS/FAIL 与分数读成客观判据。
 *
 * 三道结构性防护：
 *   1. description 首句就是「语义评估，不是确定性结论」；
 *   2. buildArgs 强制 `background:false`，因为后台化只回 `{status:'running',
 *      task_id}`，而 running 不是结论（工厂本身也会拒绝没有结论的答案）；
 *   3. assert 拒绝 running、拒绝 verdict 与分数自相矛盾的返回体，
 *      render 的每一条分支都带同一句非确定性标注。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

/** 内核 output_evaluator.VALID_METRICS，与 tools_manifest 的 enum 同源。 */
export const EVAL_METRICS = Object.freeze([
  'answer_relevancy', 'faithfulness', 'hallucination', 'coherence',
])

/** 硬指标：任一挂掉即一票否决，不能被平均分稀释。 */
export const EVAL_HARD_METRICS = Object.freeze(['faithfulness', 'hallucination'])

export const EVAL_ACTIONS = Object.freeze(['assert', 'score'])

/** 每一条渲染都必须带的标注——不是可选脚注。 */
export const EVAL_DISCLAIMER = '语义评估非确定性结论：分数仅为 AI 判断，不是客观判据，不能作为确定性依据。'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 把指标参数规整成内核认识的形态；缺失 / 非法指标直接拒绝，
 * 不让内核用「metric 不能为空」这类错误回包冒充一次成功评估。
 *
 * @param {any} metric
 * @returns {string | string[]}
 */
export function normalizeMetric(metric) {
  if (typeof metric === 'string') {
    const value = metric.trim()
    if (!EVAL_METRICS.includes(value)) {
      throw new TypeError(`coderef_eval: 未知指标 ${JSON.stringify(metric)}；支持 ${EVAL_METRICS.join('/')}`)
    }
    return value
  }
  if (Array.isArray(metric) && metric.length > 0) {
    const values = metric.map(m => (typeof m === 'string' ? m.trim() : ''))
    for (const value of values) {
      if (!EVAL_METRICS.includes(value)) {
        throw new TypeError(`coderef_eval: 未知指标 ${JSON.stringify(value)}；支持 ${EVAL_METRICS.join('/')}`)
      }
    }
    return values
  }
  throw new TypeError(`coderef_eval: metric 必须是指标名或非空指标数组（${EVAL_METRICS.join('/')}）`)
}

/**
 * 待评估文本：assert 必须单条字符串；score 可传字符串数组。
 *
 * @param {any} text
 * @param {string} action
 * @returns {string | string[]}
 */
export function normalizeText(text, action) {
  if (typeof text === 'string') {
    if (text.trim().length === 0) throw new TypeError('coderef_eval: text 不能为空')
    return text
  }
  if (Array.isArray(text) && text.length > 0 && text.every(t => typeof t === 'string' && t.trim().length > 0)) {
    if (action === 'assert') {
      throw new TypeError('coderef_eval: action=assert 时 text 必须是单个字符串；批量评估请用 action=score')
    }
    return text
  }
  throw new TypeError('coderef_eval: text 必须是非空字符串（action=score 时可为非空字符串数组）')
}

/**
 * 内容断言：running 不是结论；PASS/FAIL 必须与分数和硬指标自洽。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertEvalResult(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断语义评估是否完成' }
  }
  // 后台化的答案只有 task_id，没有 verdict。它不是「评估通过」。
  if (result.status === 'running') {
    return { ok: false, reason: 'running 只是中间状态，不是语义评估结论；请以同步结果为准' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `语义评估未执行：${result.error ?? '内核报错'}` }
  }
  // SKIP 是诚实边界（缺 API key / 硬指标降级），不是 FAIL，也不是 PASS。
  if (result.status === 'SKIP' || result.verdict === 'SKIP') {
    const reason = typeof result.reason === 'string' && result.reason.length > 0
      ? result.reason
      : '内核未说明原因'
    return { ok: true, summary: `语义评估未执行（SKIP）：${reason}` }
  }
  if (result.verdict !== 'PASS' && result.verdict !== 'FAIL') {
    return {
      ok: false,
      reason: `返回体缺少可识别的 verdict（收到 ${JSON.stringify(result.verdict)}）；PASS/FAIL/SKIP 之外没有结论`,
    }
  }
  if (typeof result.score !== 'number' || !Number.isFinite(result.score)) {
    return { ok: false, reason: '返回体缺少 score，无法核对 verdict 是否有分数支撑' }
  }
  if (typeof result.threshold !== 'number' || !Number.isFinite(result.threshold)) {
    return { ok: false, reason: '返回体缺少 threshold，无法核对 verdict 是否按阈值判定' }
  }
  // 结构性交叉核对：一个低分 PASS 或高分 FAIL，正是「分数被当成客观判据」
  // 最容易混进上下文的形态，必须在到达模型之前挡掉。
  const hardFailed = result.hard_failed === true
  if (result.verdict === 'PASS' && (hardFailed || result.score < result.threshold)) {
    return {
      ok: false,
      reason: `verdict=PASS 与 score=${result.score}/threshold=${result.threshold}/hard_failed=${hardFailed} 自相矛盾`,
    }
  }
  if (result.verdict === 'FAIL' && (!hardFailed && result.score >= result.threshold)) {
    return {
      ok: false,
      reason: `verdict=FAIL 与 score=${result.score}/threshold=${result.threshold}/hard_failed=${hardFailed} 自相矛盾`,
    }
  }
  return {
    ok: true,
    summary: `语义评估（AI 判断，非确定性）：${result.verdict}，score ${result.score} / 阈值 ${result.threshold}`,
  }
}

/**
 * 人话渲染：给出 verdict / 分数 / 理由，并在每条分支重复非确定性标注。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeEval(result) {
  if (!isObject(result)) return [`语义评估未返回结果。`, EVAL_DISCLAIMER].join('\n')
  if (result.status === 'running') {
    return [
      '语义评估尚未返回（running 只是中间状态，不是结论，也没有分数可采信）。',
      EVAL_DISCLAIMER,
    ].join('\n')
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return [`语义评估未执行：${result.error ?? '内核报错'}。`, EVAL_DISCLAIMER].join('\n')
  }
  if (result.status === 'SKIP' || result.verdict === 'SKIP') {
    return [
      `语义评估未执行（SKIP）：${result.reason ?? '内核未说明原因'}。`,
      'SKIP 既不是 PASS 也不是 FAIL，不要据此认为产出物合格或不合格。',
      EVAL_DISCLAIMER,
    ].join('\n')
  }

  const metric = Array.isArray(result.metric) ? result.metric.join('、') : (result.metric ?? '?')
  const lines = [
    `语义评估 verdict=${result.verdict ?? '?'}：AI 打分 ${result.score ?? '?'} / 阈值 ${result.threshold ?? '?'}。`,
    `评估指标：${metric}${result.hard_failed === true ? '（硬指标挂掉，一票否决）' : ''}`,
    `AI 给的理由：${result.reason ?? '（未提供）'}`,
    EVAL_DISCLAIMER,
    '确定性核验请用 coderef_verify_findings；不要把这里的分数写进结论当成确定事实。',
  ]
  if (Array.isArray(result.degraded_metrics) && result.degraded_metrics.length > 0) {
    lines.splice(3, 0, `降级的指标：${result.degraded_metrics.join('、')}（这些指标没有合法分数，未被计入平均）。`)
  }
  return lines.join('\n')
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function evalToolSpec({ backend, projectRoot, timeoutMs = 300_000 } = {}) {
  return {
    name: 'coderef_eval',
    description: [
      '产出物语义评估（LLM-as-judge）：用 answer_relevancy / faithfulness / hallucination / coherence 四个指标，像写断言一样检查 CodeRef 自产的 LLM 文本。',
      '语义评估，不是确定性结论：分数是另一个 AI 的判断，会随 judge、上下文和措辞漂移，不是客观判据，不得当作确定性依据；确定性核验请用 coderef_verify_findings。',
      'action=assert（默认）单条评估给 PASS/FAIL；action=score 批量评估给逐条分数与汇总。',
      '硬指标 faithfulness / hallucination 任一挂掉即一票否决，软指标失分只降平均分；PASS 仅当硬指标全过且平均分达阈值。',
      '缺 API key 或评估降级时返回 SKIP（不编造分数）；SKIP 既不是 PASS 也不是 FAIL。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string', enum: [...EVAL_ACTIONS],
          description: 'assert=单条评估+阈值断言（默认）；score=批量评估→逐条明细与汇总。',
        },
        metric: {
          type: ['string', 'array'],
          items: { type: 'string', enum: [...EVAL_METRICS] },
          description: '评估指标：单指标传字符串；多指标传数组（含硬指标时按软硬判定一票否决）。',
        },
        text: {
          type: ['string', 'array'],
          items: { type: 'string' },
          description: '待评估的 LLM 产出物文本；action=score 时可为字符串数组。',
        },
        context: { type: 'string', description: '参考上下文/源材料（相关性与忠实度类指标需要）。' },
        threshold: { type: 'number', description: '断言阈值 0–1（内核默认 0.7）。' },
      },
      required: ['metric', 'text'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_eval',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const action = EVAL_ACTIONS.includes(args?.action) ? args.action : 'assert'
      const mapped = {
        project_path: typeof ctx.projectRoot === 'function' ? ctx.projectRoot() : ctx.projectRoot,
        action,
        metric: normalizeMetric(args?.metric),
        text: normalizeText(args?.text, action),
        // 内核对 eval 默认后台化；后台答案只有 running/task_id，不是结论。
        background: false,
      }
      if (typeof args?.context === 'string' && args.context.trim().length > 0) mapped.context = args.context
      if (typeof args?.threshold === 'number' && Number.isFinite(args.threshold)
        && args.threshold >= 0 && args.threshold <= 1) {
        mapped.threshold = args.threshold
      }
      return mapped
    },
    assert: assertEvalResult,
    render: result => [{ type: 'text', text: shapeEval(result) }],
  }
}

/** @param {object} options */
export function createEvalToolDefinition(options) {
  return createKernelTool(evalToolSpec(options)).definition
}
