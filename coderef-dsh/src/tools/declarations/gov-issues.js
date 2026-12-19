/**
 * 治理工作项查询：`coderef_gov_issues`（tool + inject 素材）。
 *
 * 这是全族最大的坑。内核实测（失败模式审计第 10 条，内部记录不在本仓；也是本文件
 * 存在的原因）：
 *
 *   项目从未 `gov_start` → `{"ok":true,"view":"open","count":0,
 *     "status_counts":{"Detected":0,"Confirmed":0,"Fixing":0,"Verified":0,
 *     "Archived":0,"Rejected":0},"issues":[]}`
 *
 * 没有任何一句"尚未建档"。`count:0` 在这里的意思是"从未治理过"，而不是
 * "治理过了、现在很干净"。一旦这份答案进了注入链路，每轮上下文都会读到
 * "0 个治理问题"——把没跑过治理伪装成治理很干净。
 *
 * 所以这里有两道闸：
 *   1. **assert** 直接拒绝"全零"答案。没有工作项、也没有任何历史计数，说明
 *      治理库是空的，这次查询什么都没查到——不是查到了"没有问题"。
 *   2. **render / digest** 在有历史但本视图为空时，明确说"本视图内没有在途
 *      项"，并把各状态计数摆出来，绝不写成"0 个问题"。
 *
 * 视图语义的差别（内核 `_ALLOWED` 之外的第二条轴）也在这里说清：
 *   - count === 0 且各状态计数全为 0 → 治理库从未有过工作项（尚未建档）。
 *   - count === 0 但某状态计数 > 0 → 库里有历史，只是这个视图筛不到（真的
 *     空视图，不是静默空）。
 */
import { createKernelTool } from '../factory.js'
import { GOV_STATUSES } from './gov-transition.js'
import { spillUnreadableReason, unpackSpill } from './spill.js'

/** 内核提供的预置视图。 */
export const GOV_VIEWS = [
  'open',
  'all',
  'high',
  'recent',
  'recurred',
  'rejected',
  'archived',
  'overdue',
  'assigned',
]

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createGovIssuesToolDefinition({ backend, projectRoot, timeoutMs = 120_000 }) {
  return createKernelTool(govIssuesToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function govIssuesToolSpec({ backend, projectRoot, timeoutMs = 120_000 }) {
  return {
    name: 'coderef_gov_issues',
    description: [
      '查询治理工作项（可按预置视图或状态过滤）：open 在途项 / high 高严重级 / recent 最近出现 / '
      + 'recurred 复发项 / rejected 已豁免 / archived 已归档 / overdue 超期未闭环 / assigned 已分配 / all 全部。',
      '返回结构化工作项列表与各状态计数，用于判断"现在该治理什么"。',
      '注意：项目从未建档体检周期时，这个工具查不到任何东西——那表示"还没开始治理"，不是"没有问题"。',
      '要判断项目有没有差距，先用 coderef_gov_start 建档；要看跨期趋势用 coderef_gov_report。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        view: {
          type: 'string',
          enum: GOV_VIEWS,
          description: '预置视图名（默认 open = 未闭环在途项）。',
        },
        status: {
          type: 'string',
          enum: GOV_STATUSES,
          description: '按状态直接过滤（可选，优先于 view）。',
        },
        cycle_id: {
          type: 'string',
          description: '限定体检周期 id（可选，缺省不限周期）。',
        },
        assignee: {
          type: 'string',
          description: '限定负责人（可选）。',
        },
        limit: {
          type: 'integer',
          description: '返回条数上限（可选，默认 500）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_gov_issues',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => ({
      project_path: ctx.projectRoot,
      ...(typeof args?.view === 'string' && GOV_VIEWS.includes(args.view) ? { view: args.view } : {}),
      ...(typeof args?.status === 'string' && GOV_STATUSES.includes(args.status) ? { status: args.status } : {}),
      ...(typeof args?.cycle_id === 'string' && args.cycle_id.length > 0 ? { cycle_id: args.cycle_id } : {}),
      ...(typeof args?.assignee === 'string' && args.assignee.length > 0 ? { assignee: args.assignee } : {}),
      ...(Number.isInteger(args?.limit) && args.limit > 0 ? { limit: args.limit } : {}),
    }),
    assert: assertGovIssues,
    render: (result) => [{ type: 'text', text: shapeIssues(result) }],
  }
}

/**
 * 内容断言：这份回答必须真的查到了东西。
 *
 * 逐字段检查（不是"没抛错"）：
 *   - `ok` 必须为 true；
 *   - `count` 必须是数字，且等于 `issues.length`（内核就是这样算的）；
 *   - `issues` 必须是数组；
 *   - `status_counts` 必须是对象，且六个状态都有数字计数。
 *
 * 然后是这一族最关键的一条：**全零答案一律拒绝**。count 为 0 且六个状态
 * 计数全为 0，说明治理库里从来没有过工作项——这是"尚未建档"，不是"0 个
 * 问题"。内核不会为这件事写一句话，所以这一句必须由我们写。
 *
 * 解包先于一切判定：工作项多时内核会把整份答案 spill 成
 * `{note,file_path,chars}`，信封里既没有 ok 也没有 status_counts。不先解包，
 * 一份正常答案会被判成「内核没有以 ok:true 回答」——那是错的事实。
 * 信封读不回时 fail-closed，并把路径写进理由。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertGovIssues(result) {
  const read = unpackSpill(result)
  if (read.kind === 'unreadable') {
    return { ok: false, reason: spillUnreadableReason(read, '治理工作项查询结果') }
  }
  result = read.value
  if (result === null || typeof result !== 'object') {
    return { ok: false, reason: '内核返回的不是对象，无法确认治理工作项的查询结果' }
  }
  if (result.ok !== true) {
    const message = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : '内核没有以 ok:true 回答这次查询'
    return { ok: false, reason: `内核没有明确回答治理工作项查询：${message}` }
  }
  if (!Array.isArray(result.issues)) {
    return { ok: false, reason: '返回体缺少 issues 数组，无法确认查询到了工作项' }
  }
  if (!Number.isInteger(result.count)) {
    return { ok: false, reason: '返回体缺少 count 计数，无法确认查询结果规模' }
  }
  if (result.count !== result.issues.length) {
    return { ok: false, reason: `返回体的 count=${result.count} 与 issues 长度=${result.issues.length} 不一致` }
  }
  const counts = result.status_counts
  if (counts === null || typeof counts !== 'object') {
    return { ok: false, reason: '返回体缺少 status_counts 状态分布，无法判断治理库是否为空' }
  }
  const counted = GOV_STATUSES.filter(status => Number.isInteger(counts[status]))
  if (counted.length !== GOV_STATUSES.length) {
    const missing = GOV_STATUSES.filter(status => !Number.isInteger(counts[status]))
    return { ok: false, reason: `返回体的 status_counts 缺少状态计数：${missing.join('/')}` }
  }
  const total = GOV_STATUSES.reduce((sum, status) => sum + counts[status], 0)
  if (total === 0) {
    return {
      ok: false,
      reason: '尚未建档：治理库里没有任何工作项（count=0 且各状态计数全为 0）。'
        + '这表示项目要么从未建立过体检周期，要么建档时没扫出任何差距——'
        + '它不等于「治理过了、没有问题」。先用 coderef_gov_start 建档，再查才有意义。',
    }
  }
  return { ok: true, summary: `在途工作项 ${result.count} 项` }
}

/**
 * 把一次查询渲染成人能读的摘要。
 *
 * 关键约束：任何情况下都不写"0 个问题"。要么是确有工作项（列出它们），
 * 要么明确说明这是"本视图内没有在途项"并给出库里的状态分布。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeIssues(result) {
  const read = unpackSpill(result)
  if (read.kind === 'unreadable') return spillUnreadableReason(read, '治理工作项查询结果')
  result = read.value
  if (result === null || typeof result !== 'object') return '治理工作项查询未返回结果。'
  const counts = result.status_counts ?? {}
  const distribution = GOV_STATUSES
    .map(status => `${status} ${counts[status] ?? 0}`)
    .join(' / ')
  const view = typeof result.view === 'string' && result.view.length > 0 ? result.view : 'open'
  const total = GOV_STATUSES.reduce((sum, status) => sum + (Number(counts[status]) || 0), 0)

  if (total === 0) {
    // 全零：治理库是空的。这不是"没有工作项"，是"从未治理过"。
    return [
      '尚未建档：治理库里没有任何工作项记录（各状态计数全为 0）。',
      '这不表示项目没有问题，只表示还没有建立过体检周期、也没有导入过任何差距。',
      '先建档再查：用 coderef_gov_start 建一个体检周期。',
    ].join('\n')
  }

  if (result.count === 0) {
    return [
      `视图 ${view} 内没有在途工作项。`,
      `治理库状态分布：${distribution}。`,
      '这是视图筛选的结果（库里有历史，只是这个视图筛不到），不等于「项目没有问题」。',
    ].join('\n')
  }

  const lines = [
    `视图 ${view}：${result.count} 项在途工作项。`,
    `状态分布：${distribution}。`,
  ]
  for (const issue of result.issues.slice(0, 20)) {
    const title = typeof issue?.title === 'string' && issue.title.length > 0 ? issue.title : '（无标题）'
    const severity = typeof issue?.severity === 'string' ? issue.severity : 'unknown'
    lines.push(`- [${severity}] ${title}（${issue?.id ?? '?'}，${issue?.status ?? '?'}）`)
  }
  if (result.issues.length > 20) {
    lines.push(`…另有 ${result.issues.length - 20} 项未列出。`)
  }
  return lines.join('\n')
}

/**
 * 注入素材：在途工作项摘要。
 *
 * 注入链路每轮都会读这份摘要，所以它必须和工具渲染遵守同一条底线——
 * 治理库为空时**什么都不注入**。按失败模式审计的兜底规则"宁可这一轮不注入，
 * 也不要注入'无问题'"，这里对全零答案返回空串，而不是"0 个治理问题"。
 *
 * @param {any} result the kernel answer
 * @returns {string} the injected line, or '' when there is nothing honest to say
 */
export function govIssuesDigest(result) {
  // 注入链路拿到的是内核原始返回：信封要先读回载荷，读不回就这一轮不注入。
  const read = unpackSpill(result)
  if (read.kind !== 'inline' && read.kind !== 'spill') return ''
  result = read.value
  if (result === null || typeof result !== 'object') return ''
  if (result.ok !== true) return ''
  if (!Array.isArray(result.issues)) return ''
  const counts = result.status_counts
  if (counts === null || typeof counts !== 'object') return ''
  const total = GOV_STATUSES.reduce((sum, status) => sum + (Number(counts[status]) || 0), 0)
  if (total === 0) return ''

  const view = typeof result.view === 'string' && result.view.length > 0 ? result.view : 'open'
  if (result.count === 0) {
    return `[治理] 视图 ${view} 内无在途工作项（库内历史：${GOV_STATUSES
      .map(status => `${status} ${counts[status] ?? 0}`)
      .join('/')}）`
  }
  const top = result.issues.slice(0, 3)
    .map(issue => `${issue?.severity ?? '?'}|${String(issue?.title ?? '').slice(0, 40)}`)
    .join('；')
  return `[治理] 在途工作项 ${result.count} 项（${GOV_STATUSES
    .map(status => `${status} ${counts[status] ?? 0}`)
    .join('/')}）：${top}`
}
