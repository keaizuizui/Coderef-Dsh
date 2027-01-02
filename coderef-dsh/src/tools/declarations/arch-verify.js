/**
 * 架构对齐验证（`coderef_arch_verify`）—— 模型侧声明。
 *
 * 回答的是"重构之后离目标架构还有多远"：四维加权的对齐度评分
 * （职责对齐 40% + 依赖健康 30% + 业务覆盖 20% + 代码健康 10%），外加差距复检清单。
 *
 * 它会**静默吞路径**：路径不存在时不报路径错，报"知识图谱不存在，需先构建"，
 * 然后返回 `score: 0`。
 *
 * 那个 0 是这一族里最容易骗人的数字。内核自己在信封里写了
 * `guardrails: ["score=0 在未执行时不是评分结果"]`，可返回体里躺着的仍然是
 * `score: 0` —— 谁把它当成"对齐度 0 分"谁就上当了。所以断言分两段：
 *
 *   - 验证没跑起来（`ok !== true`）→ 判为未通过，理由里写明"未执行时 score=0 不是评分"；
 *   - 跑起来了 → 必须真的有 `score` 数字、`dimensions` 四维、且 `gaps` 是数组，
 *     再把分数与四维得分一并渲染出来。
 *
 * 关于量纲：内核的工具说明写的是"0–100 对齐度"，但实现是四维 0–1 得分的加权和，
 * 实测返回值是 `0.8` 而不是 `80`。所以这里不替内核改口径，也不在断言里写死区间，
 * 而是**核验这个分数确实等于它自己四维的加权和**——那才是"分数字段真的存在且有意义"。
 * 渲染时把量纲按实测值如实标出。
 */
import { createKernelTool } from '../factory.js'
import { appendKernelNotices } from '../kernel-notices.js'
import { spillUnreadableReason, unpackSpill } from './spill.js'

/** 四维：缺任何一维都说明评分没算完。 */
const DIMENSIONS = ['responsibility', 'dependency', 'business', 'health']

/** 四维权重之和应当为 1（否则总分不是加权平均，量纲无从谈起）。 */
const WEIGHT_SUM_TOLERANCE = 0.02

/** 维度得分各自四舍五入到 2 位，加权后再四舍五入到 2 位，容差据此取。 */
const SCORE_TOLERANCE = 0.02

/**
 * 本工具自己的内核调用上限。
 *
 * 注册表把全局的 auditTimeoutMs（默认 600s）发给每个声明，那是对全量审计的预算；
 * 一次只读图谱的对齐验证不该继承那个上限——真出问题时早失败比晚失败好。
 */
const TIMEOUT_CEILING_MS = 300_000

/**
 * 架构对齐验证工具的声明。
 * @param {object} options
 * @param {{ call: Function, available: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function archVerifyToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_arch_verify',
    description: [
      '架构对齐验证：重构后做确定性验证，输出四维加权的对齐度评分',
      '（职责对齐 40% + 依赖健康 30% + 业务覆盖 20% + 代码健康 10%）与差距复检清单。',
      '纯静态、确定性，复用知识图谱与目标架构，不调用模型。',
      '',
      '前置条件：知识图谱与目标架构都必须已就位。任一缺失时，本工具会明确说明缺什么，',
      '不会给出一个"0 分"——未执行时的 0 不是评分结果。',
      '需要"这次重构到底对齐了多少 / 还剩哪些差距"这类事实时调用它。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要验证的项目目录（相对项目根或绝对路径）。省略则验证项目根。',
        },
        changed_files: {
          type: 'array',
          items: { type: 'string' },
          description: '本次改动涉及的文件集合（可选）。传了只复检受影响的那部分差距，反馈更快。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_arch_verify',
    timeoutMs: Math.min(timeoutMs ?? TIMEOUT_CEILING_MS, TIMEOUT_CEILING_MS),
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
      }
      if (Array.isArray(args?.changed_files) && args.changed_files.length > 0) {
        mapped.changed_files = args.changed_files.filter(item => typeof item === 'string')
      }
      return mapped
    },
    assert: assertArchVerify,
    // 闸门 warn 与信封/新鲜度硬戳按需追加在尾部（无这些字段时逐字不变）。
    render: raw => appendKernelNotices(renderArchVerify(raw), raw),
  }
}

/**
 * 内容断言：有分数必须意味着验证真的跑过，且这个分数确实由它自己的四维构成。
 *
 * 先解协议层 spill 信封：差距清单大时整份答案落盘，信封里没有 score /
 * dimensions / gaps。不先解包，正常答案会被判成「未执行」；读不回时
 * fail-closed，并把路径写进理由。
 *
 * @param {any} raw 内核返回体（可能是 spill 信封）
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertArchVerify(raw) {
  const read = unpackSpill(raw)
  if (read.kind === 'unreadable') {
    return { ok: false, reason: spillUnreadableReason(read, '架构对齐验证结果') }
  }
  const result = read.value
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法判断对齐验证是否真的跑过' }
  }

  if (result.ok !== true) {
    const why = String(result.message ?? (typeof result.summary === 'string' ? result.summary : '内核未说明未执行的原因'))
    return {
      ok: false,
      reason: `架构对齐验证未执行（score=${JSON.stringify(result.score ?? null)} 不是评分结果，`
        + `内核信封 guardrails 明确写着"score=0 在未执行时不是评分结果"）：${why}`,
    }
  }

  if (typeof result.score !== 'number' || !Number.isFinite(result.score)) {
    return { ok: false, reason: '返回体缺少 score 数值，无法给出对齐度' }
  }
  if (result.score < 0) {
    return { ok: false, reason: `返回体 score=${result.score} 为负数，评分口径异常` }
  }

  if (!isObject(result.dimensions)) {
    return { ok: false, reason: '返回体缺少 dimensions（四维得分），无法判断这个总分由什么构成' }
  }
  const dimensionScores = {}
  let weightSum = 0
  for (const name of DIMENSIONS) {
    const dimension = result.dimensions[name]
    if (!isObject(dimension) || typeof dimension.score !== 'number' || !Number.isFinite(dimension.score)) {
      return { ok: false, reason: `返回体 dimensions.${name} 缺少数值得分，四维加权不完整` }
    }
    if (typeof dimension.weight !== 'number' || !Number.isFinite(dimension.weight)) {
      return { ok: false, reason: `返回体 dimensions.${name} 缺少权重，四维加权不完整` }
    }
    dimensionScores[name] = dimension.score
    weightSum += dimension.weight
  }
  if (Math.abs(weightSum - 1) > WEIGHT_SUM_TOLERANCE) {
    return {
      ok: false,
      reason: `四维权重之和为 ${weightSum.toFixed(3)}（应为 1），总分口径异常，无法解读为对齐度`,
    }
  }

  // 分数必须真的是这四维的加权和。这既核对了量纲，也排除了"分数与维度对不上"的坏返回。
  let weighted = 0
  for (const name of DIMENSIONS) {
    weighted += dimensionScores[name] * result.dimensions[name].weight
  }
  const matches = Math.abs(weighted - result.score) <= SCORE_TOLERANCE
    || Math.abs(weighted * 100 - result.score) <= SCORE_TOLERANCE * 100
  if (!matches) {
    return {
      ok: false,
      reason: `返回体 score=${result.score} 与四维加权和 ${weighted.toFixed(3)} 对不上，`
        + '这个分数不是由那四维算出来的，不能作为对齐度',
    }
  }

  if (!Array.isArray(result.gaps)) {
    return { ok: false, reason: '返回体缺少 gaps 数组，无法判断差距复检是否真的执行' }
  }

  const remaining = isObject(result.remaining) ? result.remaining : {}
  const note = typeof result.score_note === 'string' && result.score_note.length > 0
    ? `（${result.score_note}）`
    : ''
  return {
    ok: true,
    summary: `架构对齐度 ${result.score}${note}，剩余差距 ${remaining.total ?? result.gaps.length} 条`,
  }
}

/**
 * 渲染：总分永远与四维拆解一起出现，避免一个孤零零的数字被当成结论。
 * 与 assert 一样先解 spill 信封。
 * @param {any} raw
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderArchVerify(raw) {
  const read = unpackSpill(raw)
  if (read.kind === 'unreadable') {
    return [{ type: 'text', text: spillUnreadableReason(read, '架构对齐验证结果') }]
  }
  const result = read.value
  const dimensions = isObject(result?.dimensions) ? result.dimensions : {}
  const remaining = isObject(result?.remaining) ? result.remaining : {}
  const score = typeof result?.score === 'number' ? result.score : null
  const lines = []

  const mode = result?.mode === 'incremental' ? '增量复检' : '全量验证'
  // 量纲按实测值如实标出：内核实现是四维 0–1 得分的加权和。
  const scale = score !== null && score > 1 ? '/100' : '（0–1 加权比值）'
  lines.push(`架构对齐度 ${score ?? '?'}${scale}（${mode}）`)

  const parts = []
  for (const name of DIMENSIONS) {
    const dimension = isObject(dimensions[name]) ? dimensions[name] : {}
    parts.push(`${name} ${dimension.score ?? '?'}（权重 ${dimension.weight ?? '?'}）`)
  }
  lines.push(`四维拆解：${parts.join(' · ')}`)

  if (typeof result?.score_status === 'string' && result.score_status.length > 0) {
    const note = typeof result.score_note === 'string' && result.score_note ? ` — ${result.score_note}` : ''
    lines.push(`评分状态：${result.score_status}${note}`)
  }

  lines.push(
    `剩余差距 ${remaining.total ?? '?'} 条：high ${remaining.high ?? 0} / medium ${remaining.medium ?? 0} / low ${remaining.low ?? 0}`,
  )

  const gaps = Array.isArray(result?.gaps) ? result.gaps : []
  if (gaps.length > 0) {
    lines.push('')
    for (const gap of gaps.slice(0, 40)) {
      const where = gap?.module ?? gap?.role_id ?? gap?.flow_id ?? ''
      const detail = gap?.detail ?? gap?.reason ?? ''
      lines.push(`- [${gap?.severity ?? '?'}] ${gap?.type ?? '差距'}${where ? ` · ${where}` : ''}：${detail}`)
    }
    if (gaps.length > 40) lines.push(`…另有 ${gaps.length - 40} 条差距未列出`)
  }

  lines.push('')
  lines.push('注：对齐度是"当前实现相对目标架构"的达成度，不是代码绝对质量；目标架构本身也需要定期重定标。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
