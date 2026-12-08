/**
 * coderef_innovation_review — 创新复刻的 LLM 协助排查（阶段十三 M1）。
 *
 * 判定三点：(1) 是否确属创新 workflow；(2) 管线调用链与 wiki 人话是否一致；
 * (3) 复刻到目标项目是否合理（提供 target 时）。诚实话护栏：确定性管线摘要照常给出，
 * LLM 结论是 AI 意见而非确定性事实，不下"必须复刻"指令；无 API Key 时硬阻断，
 * 只给确定性摘要，不产出降级判断。走统一工厂，四道闸齐全。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

const NAME = 'coderef_innovation_review'
const FORMATS = Object.freeze(['json', 'text', 'html'])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 参数映射 + 非法值闸门。
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string) }} ctx
 */
export function buildInnovationReviewArgs(args, ctx) {
  if (typeof args?.canonical !== 'string' || args.canonical.trim().length === 0) {
    throw new TypeError(`${NAME}: canonical 必须是非空字符串（要复查的创新设计，支持别名）`)
  }
  const target = args?.target
  if (target !== undefined && target !== null && (
    typeof target !== 'string' || target.trim().length === 0
  )) {
    throw new TypeError(`${NAME}: target 必须是非空字符串`)
  }
  const outFormat = args?.out_format
  if (outFormat !== undefined && outFormat !== null && (
    typeof outFormat !== 'string' || !FORMATS.includes(outFormat)
  )) {
    throw new TypeError(`${NAME}: out_format 必须是 ${FORMATS.join(' / ')} 之一，收到 ${JSON.stringify(outFormat)}`)
  }
  return {
    project_path: ctx?.projectRoot,
    canonical: args.canonical,
    target: typeof target === 'string' ? target : '',
    out_format: typeof outFormat === 'string' ? outFormat : 'json',
    background: false,
  }
}

/**
 * 终态断言。
 *
 * ok:false 有两种：主体未知（快速失败）与无 API Key（硬阻断但附确定性摘要）。
 * 两者都是诚实终态，允许渲染，但绝不可当成"LLM 已判定"。
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertInnovationReview(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: `${NAME}: 内核返回的不是结构化对象，无法判断排查是否执行` }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.status === undefined)) {
    return { ok: false, reason: `${NAME}: 创新排查仍在后台运行（task_id=${String(result.task_id)}），尚未产出结论` }
  }
  // ok:false + error 是 LLM 硬阻断（附确定性摘要），不是内核未执行——
  // 要落到下面的 ok:false 分支，把管线摘要一起渲染给模型。
  if (result.status === 'error' || (result.ok !== false && typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `排查未执行：${String(result.error ?? '内核报错')}` }
  }
  if (result.ok === false) {
    const why = typeof result.error === 'string' ? result.error
      : (typeof result.summary === 'string' ? result.summary : '')
    if (why.length === 0) return { ok: false, reason: `${NAME}: 内核硬阻断却没有说明原因` }
    return { ok: true, summary: `排查未出结论：${why}` }
  }
  if (result.ok !== true) return { ok: false, reason: `${NAME}: 返回体缺少明确的 ok 结论字段` }

  if (!isObject(result.subject) || !isObject(result.pipeline) || !isObject(result.wiki)) {
    return { ok: false, reason: `${NAME}: 返回体缺少 subject / pipeline / wiki，无法确认确定性摘要真的产出` }
  }
  if (typeof result.llm_available !== 'boolean') {
    return { ok: false, reason: `${NAME}: 返回体缺少 llm_available，无法判断 LLM 意见是否存在` }
  }
  if (result.llm_available === true && !isObject(result.judgement)) {
    return { ok: false, reason: `${NAME}: 声称 LLM 可用但缺少 judgement，AI 意见不可判读` }
  }
  return {
    ok: true,
    summary: `设计「${String(result.canonical ?? '?')}」排查完成：${typeof result.summary === 'string' ? result.summary : '已产出确定性管线摘要与 AI 意见'}`,
  }
}

/**
 * 人话渲染：确定性摘要 +（若有）AI 意见，明确标注 AI 意见不是事实、不下指令。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderInnovationReview(result) {
  if (!isObject(result)) return [{ type: 'text', text: '创新排查未返回结构化结果。' }]
  if (result.status === 'error' || (result.ok !== false && typeof result.error === 'string' && result.error.length > 0)) {
    return [{ type: 'text', text: `排查未执行：${String(result.error ?? '内核报错')}。本次没有得到任何结论。` }]
  }

  const subject = isObject(result.subject) ? result.subject : {}
  const pipeline = isObject(result.pipeline) ? result.pipeline : {}
  const wiki = isObject(result.wiki) ? result.wiki : {}
  const lines = [`创新排查：设计「${String(result.canonical ?? '?')}」。`]

  if (Object.keys(subject).length > 0) {
    lines.push(`主体：${String(subject.description ?? '')}（采用模块 ${String((subject.adopters ?? []).length)} 个，签名 ${String(subject.signature_count ?? '?')} 条）`.trimEnd())
  }
  if (Object.keys(pipeline).length > 0) {
    lines.push(`管线：${pipeline.kg_built === true ? '已从知识图谱提取调用链' : `未提取（${String(pipeline.reason ?? '图谱不可用')}）`}。`)
  }
  if (Object.keys(wiki).length > 0) {
    lines.push(`Wiki：${wiki.exists === true ? '已有文档' : (wiki.generated === true ? '已自动生成' : '不可用')}，供人话核对。`)
  }

  if (result.ok === false) {
    const why = typeof result.error === 'string' ? result.error : String(result.summary ?? '内核未说明原因')
    lines.push(`结论：${why}`)
    lines.push('本次只给出确定性管线摘要，未对"是否创新 / 是否复刻"下结论。')
    return [{ type: 'text', text: lines.join('\n') }]
  }

  const judgement = isObject(result.judgement) ? result.judgement : {}
  if (Object.keys(judgement).length > 0) {
    lines.push('')
    lines.push(`AI 意见（非确定性事实，仅供参考）：${String(judgement.is_innovation ?? judgement.verdict ?? '?')}；`)
    lines.push(`管线与 wiki ${String(judgement.pipeline_matches_wiki ?? judgement.consistency ?? '未判定')}；`)
    lines.push(`复刻合理性 ${String(judgement.replicate_reasonable ?? judgement.replication ?? '未提供 target，未排查')}。`)
  }
  lines.push('')
  lines.push('注：本工具不下"必须复刻"指令；确定性摘要只代表静态图谱能证实的部分，AI 意见需人复核。')
  return [{ type: 'text', text: lines.join('\n') }]
}

export function innovationReviewToolSpec({ backend, projectRoot, timeoutMs = 600_000 } = {}) {
  return {
    name: NAME,
    description: [
      '用户说「这个设计到底算不算创新」「管线调用链和 wiki 写的一样吗」「复刻到目标项目合不合理」「帮我排查一下复刻可行性」时调用本工具。',
      '创新复刻排查：让 LLM 阅读源项目管线设计（知识图谱调用链）+ wiki 文档，',
      '判定创新确认、管线一致性，提供 target 时追加复刻合理性排查。',
      '确定性管线摘要照常给出；LLM 结论是 AI 意见而非事实，不下"必须复刻"指令；',
      '无 API Key 时硬阻断，只给确定性摘要，不产出降级判断。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        canonical: { type: 'string', description: '要复查的创新设计（workflow 名或资产 canonical / 别名）。' },
        target: { type: 'string', description: '目标项目路径（可选；提供时追加复刻合理性排查）。' },
        out_format: { type: 'string', enum: FORMATS, description: '输出格式（默认 json）。' },
      },
      required: ['canonical'],
      additionalProperties: false,
    },
    kernelTool: NAME,
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: buildInnovationReviewArgs,
    assert: assertInnovationReview,
    render: renderInnovationReview,
  }
}

export function createInnovationReviewToolDefinition(options) {
  return createKernelTool(innovationReviewToolSpec(options)).definition
}
