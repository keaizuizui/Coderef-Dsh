/**
 * 架构差距分析（`coderef_arch_gap`）—— 模型侧声明。
 *
 * 回答的是"现状图谱 vs 目标架构差在哪"：职责缺失、依赖违例、循环依赖、业务断链、
 * 游离模块、上帝模块、异常规模。
 *
 * 这个工具会**静默吞路径**：传一个不存在的目录，内核不会报"目录不存在"，
 * 而是报"项目尚未设置目标架构"——因为它先在那个路径下建出了 `.coderef/`，
 * 然后发现那里没有 `target_arch.json`。两者长得完全不一样，但都不该被当成
 * "差距清单"交给模型：前者是路径错，后者是**配置缺失**。
 *
 * 所以断言检查两件事：
 *   1. 目标架构真的存在（`target_health` 在场，且不是"未设目标架构"的错误体）；
 *   2. 差距清单真的被算出来了（`gaps` 是数组，`summary.total` 与之一致）。
 * "未设目标架构"是配置缺失，不是架构差距 —— 判为未通过。
 *
 * 它还有两层信封要先拆，顺序不能换：
 *   1. **协议层 spill**（`{note,file_path,chars}`）：差距清单大时整份答案落盘，
 *      信封里没有 status / gaps。不先解包，正常答案会被判成「未产出清单」；
 *      读不回时 fail-closed，并把路径写进理由。
 *   2. **内核 blocked**（`status:'blocked'` + `envelope.blocked_by[].human`）：
 *      前置闸门拒绝，不是架构差距、也不是工具故障。话术与 audit 共用
 *      `./blocked.js` 一份，避免两份声明对同一件事说两种话。
 */
import { createKernelTool } from '../factory.js'
import { blockedReasonText, shapeBlocked } from './blocked.js'
import { appendKernelNotices } from '../kernel-notices.js'
import { spillUnreadableReason, unpackSpill } from './spill.js'

/**
 * 本工具自己的内核调用上限。
 *
 * 注册表把全局的 auditTimeoutMs（默认 600s）发给每个声明，那是对全量审计的预算；
 * 一次只读图谱的差距分析不该继承那个上限——真出问题时早失败比晚失败好。
 */
const TIMEOUT_CEILING_MS = 300_000

/**
 * 架构差距分析工具的声明。
 * @param {object} options
 * @param {{ call: Function, available: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function archGapToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_arch_gap',
    description: [
      '用户说「哪些模块是孤本（游离 / 未建模）」「距离目标架构还差什么」「该先改哪里」时调用本工具。',
      '架构差距分析：拿现状知识图谱与目标架构（target_arch）对比，输出结构化差距清单——',
      '职责缺失（missing）、依赖违例（dependency_violation）、循环依赖（cycle）、业务断链（business_gap）、',
      '游离/未建模模块（unassigned）、上帝模块（god_module）、异常规模（large_module）。',
      '纯静态、确定性，复用知识图谱，不调用模型。',
      '',
      '前置条件：项目必须已设置目标架构（coderef_target_arch_set），且知识图谱已构建。',
      '两者缺一，本工具都会明确说明缺什么，而不是给出一份空差距清单。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要分析的项目目录（相对项目根或绝对路径）。省略则分析项目根。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_arch_gap',
    timeoutMs: Math.min(timeoutMs ?? TIMEOUT_CEILING_MS, TIMEOUT_CEILING_MS),
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => ({
      project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
    }),
    assert: assertArchGap,
    // 闸门 warn 与信封/新鲜度硬戳按需追加在尾部（无这些字段时逐字不变）。
    render: raw => appendKernelNotices(renderArchGap(raw), raw),
  }
}

/**
 * 内容断言：差距清单必须建立在"目标架构真的在场"的前提上。
 *
 * 先解 spill 信封，再判 blocked，最后才看 gaps——顺序反了，两种信封都会被
 * 误判成「内核没有产出差距清单」。
 *
 * @param {any} raw 内核返回体（可能是 spill 信封）
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertArchGap(raw) {
  const read = unpackSpill(raw)
  if (read.kind === 'unreadable') {
    return { ok: false, reason: spillUnreadableReason(read, '架构差距分析结果') }
  }
  const result = read.value
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法判断差距分析是否真的跑过' }
  }

  // 前置闸门拒绝：原样透传闸门、内核原文与 consumer 动作，按失败处理。
  if (result.status === 'blocked') {
    return { ok: false, reason: blockedReasonText(result, '架构差距') }
  }

  // 内核明确报错：最常见的是"项目尚未设置目标架构"。
  // 这是配置缺失，不是架构差距。
  if (result.status === 'error') {
    const message = String(result.error ?? '未知错误')
    if (message.includes('目标架构')) {
      return {
        ok: false,
        reason: `目标架构未设置，差距分析无法进行（这是配置缺失，不是架构差距）：${message}`,
      }
    }
    return { ok: false, reason: `内核明确报错，差距分析未产出：${message}` }
  }

  if (result.ok !== true) {
    const why = typeof result.summary === 'string' ? result.summary : '内核未说明未执行的原因'
    return { ok: false, reason: `差距分析未产出清单：${why}` }
  }

  // 目标架构真的参与了这次比对？
  if (!isObject(result.target_health)) {
    return {
      ok: false,
      reason: '返回体缺少 target_health，无法确认目标架构真的参与了比对（未设目标架构不是差距，是配置缺失）',
    }
  }
  if (typeof result.target_health.specs_total !== 'number') {
    return { ok: false, reason: '返回体 target_health 缺少 specs_total，目标架构的定标规模不可判读' }
  }
  if (result.target_health.stale === true) {
    return {
      ok: false,
      reason: `目标架构已过期（${result.target_health.specs_missing}/${result.target_health.specs_total} 个定标模块在项目中不存在），`
        + '本轮差距是拿旧定标量今天的代码，请先重新定标（coderef_target_arch_set）再比对',
    }
  }

  if (!Array.isArray(result.gaps)) {
    return { ok: false, reason: '返回体缺少 gaps 数组，无法判断差距清单是否真的算出来' }
  }
  if (!isObject(result.summary) || typeof result.summary.total !== 'number') {
    return { ok: false, reason: '返回体缺少 summary.total（差距总数），无法核对差距条数' }
  }
  if (result.summary.total !== result.gaps.length) {
    return {
      ok: false,
      reason: `返回体自相矛盾：summary.total=${result.summary.total} 与 gaps 实际条数 ${result.gaps.length} 不一致`,
    }
  }

  const alignment = isObject(result.alignment) ? result.alignment : {}
  return {
    ok: true,
    summary: `差距 ${result.summary.total} 条（high ${result.summary.high ?? 0} / medium ${result.summary.medium ?? 0} / low ${result.summary.low ?? 0}），`
      + `角色覆盖 ${alignment.role_coverage ?? '?'} / 模块归属 ${alignment.module_assigned ?? '?'}`,
  }
}

/**
 * 渲染：差距清单 + 对齐度，附上驱动它的图谱规模。
 *
 * 与 assert 同一套双信封：先解 spill，再处理 blocked，最后才是差距清单。
 * 数字缺失时说「未提供」，不写 `?`——占位符和「0 条」一样会被当成结论。
 *
 * @param {any} raw 内核返回体（可能是 spill 信封）
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderArchGap(raw) {
  const read = unpackSpill(raw)
  if (read.kind === 'unreadable') {
    return [{ type: 'text', text: spillUnreadableReason(read, '架构差距分析结果') }]
  }
  const result = read.value
  if (!isObject(result)) {
    return [{ type: 'text', text: '架构差距分析未返回结构化结果，本次不可评。' }]
  }
  if (result.status === 'blocked') {
    return [{
      type: 'text',
      text: shapeBlocked(result, {
        subject: '架构差距分析',
        missing: '本次没有差距清单',
        retry: 'coderef_arch_gap',
      }),
    }]
  }
  if (result.ok !== true) {
    const why = typeof result.summary === 'string' && result.summary.length > 0
      ? result.summary
      : (typeof result.error === 'string' && result.error.length > 0 ? result.error : '内核未说明原因')
    return [{ type: 'text', text: `架构差距分析未产出清单：${why}` }]
  }

  const summary = isObject(result.summary) ? result.summary : {}
  const alignment = isObject(result.alignment) ? result.alignment : {}
  const stats = isObject(result.graph_stats) ? result.graph_stats : {}
  const lines = []

  const total = Number.isFinite(summary.total) ? summary.total : null
  lines.push(total === null
    ? '架构差距：内核没有给出差距总数，本次不可评。'
    : `架构差距 ${total} 条：high ${summary.high ?? 0} / medium ${summary.medium ?? 0} / low ${summary.low ?? 0}`)
  const show = value => (Number.isFinite(value) ? value : '未提供')
  lines.push(
    `对齐度：角色覆盖 ${show(alignment.role_coverage)}，模块归属 ${show(alignment.module_assigned)}`
    + `（生产模块 ${show(alignment.modules_production)} 个，依据 ${show(stats.calls_edges)} 条调用边）`,
  )

  const gaps = Array.isArray(result.gaps) ? result.gaps : []
  if (gaps.length > 0) {
    lines.push('')
    for (const gap of gaps.slice(0, 40)) {
      const where = gap?.module ?? gap?.role_id ?? gap?.flow_id ?? ''
      const detail = gap?.detail ?? gap?.reason ?? gap?.hint ?? ''
      lines.push(`- [${gap?.severity ?? '未标注'}] ${gap?.type ?? '差距'}${where ? ` · ${where}` : ''}：${detail}`)
    }
    if (gaps.length > 40) lines.push(`…另有 ${gaps.length - 40} 条差距未列出`)
  }

  if (summary.unassigned_total !== undefined && summary.unassigned_total > 0) {
    lines.push('')
    lines.push(
      `游离/未建模模块 ${summary.unassigned_total} 个（真游离 ${show(summary.unassigned_free)}、未建模 ${show(summary.unassigned_unmodeled)}）`,
    )
  }

  lines.push('')
  lines.push('注：差距是对着目标架构量的，不是对着一份客观基线量的——目标架构变了，差距就变。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
