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
 */
import { createKernelTool } from '../factory.js'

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
    render: renderArchGap,
  }
}

/**
 * 内容断言：差距清单必须建立在"目标架构真的在场"的前提上。
 *
 * @param {any} result 内核返回体
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertArchGap(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法判断差距分析是否真的跑过' }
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
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderArchGap(result) {
  const summary = isObject(result?.summary) ? result.summary : {}
  const alignment = isObject(result?.alignment) ? result.alignment : {}
  const stats = isObject(result?.graph_stats) ? result.graph_stats : {}
  const lines = []

  lines.push(
    `架构差距 ${summary.total ?? '?'} 条：high ${summary.high ?? 0} / medium ${summary.medium ?? 0} / low ${summary.low ?? 0}`,
  )
  lines.push(
    `对齐度：角色覆盖 ${alignment.role_coverage ?? '?'}，模块归属 ${alignment.module_assigned ?? '?'}`
    + `（生产模块 ${alignment.modules_production ?? '?'} 个，依据 ${stats.calls_edges ?? '?'} 条调用边）`,
  )

  const gaps = Array.isArray(result?.gaps) ? result.gaps : []
  if (gaps.length > 0) {
    lines.push('')
    for (const gap of gaps.slice(0, 40)) {
      const where = gap?.module ?? gap?.role_id ?? gap?.flow_id ?? ''
      const detail = gap?.detail ?? gap?.reason ?? gap?.hint ?? ''
      lines.push(`- [${gap?.severity ?? '?'}] ${gap?.type ?? '差距'}${where ? ` · ${where}` : ''}：${detail}`)
    }
    if (gaps.length > 40) lines.push(`…另有 ${gaps.length - 40} 条差距未列出`)
  }

  if (summary.unassigned_total !== undefined && summary.unassigned_total > 0) {
    lines.push('')
    lines.push(
      `游离/未建模模块 ${summary.unassigned_total} 个（真游离 ${summary.unassigned_free ?? '?'}、未建模 ${summary.unassigned_unmodeled ?? '?'}）`,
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
