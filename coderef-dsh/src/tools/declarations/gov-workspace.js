/**
 * `coderef_gov_workspace`：多代码库聚合治理（同步、纯静态确定性工具）。
 *
 * 内核实测返回（`core/gov_workspace.py:aggregate`）：
 *   {
 *     ok:true, tool, repo_count, ok_count,
 *     aggregate:{ open_total, open_high, open_medium, open_low,
 *                 recurred_total, archived_total,
 *                 health_hint: "良好" | "关注高优先级风险(open_high>0)" },
 *     repos_sorted:[...], repos:[{project, ok, open_*, ...}],
 *     summary:{ repo_count, total_open, total_high, message }
 *   }
 *
 * 已知缺陷（resident/allowlist.js 里它在 RESIDENT_DENIED）：
 *   `health_hint = "良好" if total_high == 0`。一个从未治理过、或所有仓都
 *   读取失败的项目，所有计数都是 0，于是内核照样回一句"良好"——空数据被
 *   包装成正面结论。这正是"零数据必须写不可评"的反面教材。
 *
 * 本声明两道防线：
 *   1. assert 把零数据判为不可用（reason 明写"不可评"），不给模型看到结论；
 *   2. render 即便被直接调用，零数据也降级成"不可评"，且**永不渲染
 *      health_hint 的"良好"**——有数据也只报数字，不下空泛的健康判断。
 */
import { createKernelTool } from '../factory.js'

/** 零数据 / 闸门异常时的统一降级措辞。 */
export const GOV_WORKSPACE_DEGRADED = '数据不足，不可评'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 驱动数据量：跨仓聚合里真正表示"治理过"的计数之和。
 * 全 0 就说明没有可评的数据，而不是"风险为 0"。
 *
 * @param {any} result
 * @returns {number} 计数（0 表示零数据）
 */
export function drivingCount(result) {
  const agg = isObject(result?.aggregate) ? result.aggregate : null
  if (agg === null) return 0
  const keys = ['open_total', 'open_high', 'open_medium', 'open_low', 'recurred_total', 'archived_total']
  let total = 0
  for (const key of keys) {
    const n = agg[key]
    if (Number.isFinite(n) && n > 0) total += n
  }
  return total
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function createGovWorkspaceToolDefinition({ backend, projectRoot, timeoutMs = 120_000 }) {
  return createKernelTool(govWorkspaceToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function govWorkspaceToolSpec({ backend, projectRoot, timeoutMs = 120_000 }) {
  return {
    name: 'coderef_gov_workspace',
    description: [
      '用户要「跨仓库/团队汇总治理状态」「看看哪个仓高危最多」「公司级架构健康概览」时调用本工具。',
      '多代码库聚合治理：把多个项目路径的治理状态汇总成一张跨仓视图，'
      + '给出 open/高危/复发/已归档统计与按高危数降序的仓库清单。',
      '纯静态确定性聚合，不调用模型；零数据时明确返回"不可评"，不会用"良好"糊弄。',
      '需要先对每个仓建档并导入差距才有可聚合的数据（coderef_gov_start）；'
      + '单仓明细请用 coderef_gov_report。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        projects: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: '目标项目路径列表（≥1）。',
        },
      },
      required: ['projects'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_gov_workspace',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const projects = Array.isArray(args?.projects)
        ? args.projects.filter(p => typeof p === 'string' && p.length > 0)
        : []
      // 没给有效路径时退回项目根，保证 >=1 个仓，内核不会拿到空数组。
      return { projects: projects.length > 0 ? projects : [ctx.projectRoot] }
    },
    assert: assertGovWorkspace,
    render: result => [{ type: 'text', text: shapeGovWorkspace(result) }],
  }
}

/**
 * 内容断言：零数据一律拒绝，且不把"良好"带进 summary。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertGovWorkspace(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断跨仓治理是否有数据' }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.task_id.length > 0)) {
    return { ok: false, reason: '聚合结果仍是后台运行中，不是可交付的跨仓结论' }
  }
  if (result.ok !== true) {
    const detail = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : '内核未以 ok:true 回答这次聚合'
    return { ok: false, reason: `跨仓聚合失败：${detail}` }
  }
  if (!isObject(result.aggregate)) {
    return { ok: false, reason: '返回体缺少 aggregate 聚合数据，无法判断是否有可评内容' }
  }
  if (!Number.isInteger(result.ok_count) || result.ok_count <= 0) {
    return {
      ok: false,
      reason: `跨仓治理：${GOV_WORKSPACE_DEGRADED}——没有任何仓库读取成功（ok_count=${JSON.stringify(result.ok_count)}），`
        + '内核的 health_hint:"良好"只是 total_high==0 的副作用，不代表健康。',
    }
  }
  const count = drivingCount(result)
  if (count === 0) {
    return {
      ok: false,
      reason: `跨仓治理：${GOV_WORKSPACE_DEGRADED}——open/高危/复发/归档计数全为 0，`
        + '说明这些仓从未治理过或没有导入差距；内核的 health_hint:"良好"来自 total_high==0，'
        + '不是"零风险"的证据。先用 coderef_gov_start 建档并导入差距。',
    }
  }
  const agg = result.aggregate
  return {
    ok: true,
    summary: `跨仓聚合 ${result.ok_count}/${result.repo_count} 仓：open ${agg.open_total ?? 0}，`
      + `高危 ${agg.open_high ?? 0}，复发 ${agg.recurred_total ?? 0}，已归档 ${agg.archived_total ?? 0}`,
  }
}

/**
 * 渲染成人话：数字归数字，零数据降级"不可评"。
 * 刻意不渲染 health_hint——它的"良好"在零数据下是假正面结论。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeGovWorkspace(result) {
  if (!isObject(result)) return `跨仓治理状态：${GOV_WORKSPACE_DEGRADED}（内核未返回结果）。`

  const unreadable = []
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.task_id.length > 0)) {
    unreadable.push('结果仍是后台运行中')
  }
  if (result.ok !== true) unreadable.push(typeof result.error === 'string' ? result.error : '内核未成功聚合')
  if (!isObject(result.aggregate)) unreadable.push('缺少 aggregate 聚合数据')
  if (!Number.isInteger(result.ok_count) || result.ok_count <= 0) unreadable.push('没有仓库读取成功')
  if (isObject(result.aggregate) && drivingCount(result) === 0) {
    unreadable.push('open/高危/复发/归档计数全为 0')
  }
  if (unreadable.length > 0) {
    return `跨仓治理状态：${GOV_WORKSPACE_DEGRADED}（${unreadable.join('；')}）。`
      + '不要输出任何空泛正面结论；先用 coderef_gov_start 建档并导入差距。'
  }

  const agg = result.aggregate
  const lines = [
    `跨仓治理状态（${result.ok_count}/${result.repo_count} 仓读取成功）：`,
    `open 工作项 ${agg.open_total ?? 0}（高危 ${agg.open_high ?? 0} / 中 ${agg.open_medium ?? 0} / 低 ${agg.open_low ?? 0}），`
      + `复发 ${agg.recurred_total ?? 0}，已归档 ${agg.archived_total ?? 0}。`,
  ]
  // 上面是确定性聚合数字，不是模型判断；不渲染 health_hint 的"良好"。
  lines.push('以上为确定性聚合数字，具体整改项请按仓库查看 coderef_gov_report。')

  const repos = Array.isArray(result.repos_sorted) ? result.repos_sorted : []
  if (repos.length > 0) {
    lines.push('按高危数降序：')
    for (const repo of repos.slice(0, 10)) {
      const high = Number.isFinite(repo?.open_high) ? repo.open_high : '?'
      const open = Number.isFinite(repo?.open_total) ? repo.open_total : '?'
      lines.push(`- ${repo?.project ?? '?'}：高危 ${high}，open ${open}`)
      if (Array.isArray(repo?.top_high) && repo.top_high.length > 0) {
        for (const item of repo.top_high.slice(0, 3)) lines.push(`    · ${item?.id ?? '?'} ${item?.title ?? ''}`)
      }
    }
    if (repos.length > 10) lines.push(`…另有 ${repos.length - 10} 个仓库未列出。`)
  }
  return lines.join('\n')
}
