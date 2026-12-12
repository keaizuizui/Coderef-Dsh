/**
 * coderef_gov_schedule —— 定时体检的「人配置」工具面（阶段十三 M5）。
 *
 * 内核（`core/gov_schedule.py::render`）本身不内置后台驻留：它只产出 cron/CI
 * 触发片段、可运行脚本 run_cycle.py 与离期检查。也就是说，这个工具真正的
 * 副作用是「写出一份将来会被 cron/CI 执行的配置」，而不是回答一个问题。
 *
 * 因此这里和 intent-bind 一样落在人的配置接缝上：调度一旦被写进 crontab，
 * 就会在无人值守的情况下反复开周期、写治理库。AI 可以生成片段给人看，
 * 但不得自行创建 / 修改调度。闸口放在 buildArgs：角色只从显式配置映射
 * （`roles[session] === 'human'`）或调用方注入的 `roleResolver` 取得，
 * 工具参数里的 `role` 自述与 `exec.agent.role` 都不采信。非人会话一律拒绝，
 * 且连内核都不调用。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

/** 唯一允许创建 / 修改调度的角色值。 */
export const HUMAN_ROLE = 'human'

/** 人配置闸的拒绝措辞：测试与模型读同一句。 */
const HUMAN_ONLY = '人配置调度，AI 不得自行创建/修改调度'
const HUMAN_GATE_ERROR = '只有配置映射为 human 的人会话可以创建/修改调度'

/** running 永远不是「调度已配置」的结论。 */
const RUNNING_NOT_CONCLUSION = 'running 只是中间状态，不是调度已配置的结论'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 角色只从配置映射取，与 index.js 的 `withMappedRole` 同源；
 * 未映射 / 映射非法 / 没有配置 → null（fail closed），
 * 绝不读 exec.agent.role 自述或工具参数里的 role。
 *
 * @param {any} exec
 * @param {{ roles?: any, roleResolver?: (exec: any) => any }} options
 * @returns {string | null}
 */
export function resolveCallerRole(exec, { roles, roleResolver } = {}) {
  if (typeof roleResolver === 'function') {
    const role = roleResolver(exec)
    return typeof role === 'string' && role.trim().length > 0 ? role.trim() : null
  }
  if (!isObject(roles) || Object.keys(roles).length === 0) return null
  const sid = exec?.agent?.session?.id
  const key = typeof sid === 'string' && sid.length > 0 ? sid : 'global'
  if (!Object.prototype.hasOwnProperty.call(roles, key)) return null
  const role = roles[key]
  return typeof role === 'string' && role.trim().length > 0 ? role.trim() : null
}

/**
 * Schedule has no issue/stage credential scope. Short-lived confirmations for
 * define-target or a governance issue must never become schedule authority.
 * Only the raw configured session→human entry or a host-authenticated identity
 * listed as a human identity in roles is accepted here.
 *
 * @param {any} exec
 * @param {{ roles?: any, getHumanIdentity?: (exec: any) => any }} options
 * @returns {string | null} human for allowed callers; otherwise the explicit
 *   non-human session role (for diagnostics) or null.
 */
export function resolveScheduleCallerRole(exec, { roles, getHumanIdentity } = {}) {
  const sid = typeof exec?.agent?.session?.id === 'string' && exec.agent.session.id.length > 0
    ? exec.agent.session.id
    : 'global'
  let configuredRole = null
  if (isObject(roles) && Object.prototype.hasOwnProperty.call(roles, sid)) {
    const value = roles[sid]
    if (typeof value === 'string' && value.trim().length > 0) configuredRole = value.trim()
  }
  if (configuredRole === HUMAN_ROLE) return HUMAN_ROLE

  let authenticatedIdentity = ''
  try {
    const candidate = typeof getHumanIdentity === 'function' ? getHumanIdentity(exec) : undefined
    authenticatedIdentity = typeof candidate === 'string' ? candidate.trim() : ''
  } catch {
    authenticatedIdentity = ''
  }
  if (authenticatedIdentity.length > 0 && isObject(roles)) {
    const humanIdentity = Object.entries(roles).some(([key, value]) => (
      key.trim() === authenticatedIdentity
      && typeof value === 'string'
      && value.trim() === HUMAN_ROLE
    ))
    if (humanIdentity) return HUMAN_ROLE
  }
  return configuredRole
}

/**
 * 参数映射 = 人配置闸 + 可选片段参数。
 *
 * @param {any} args
 * @param {{ callerRole?: string, projectRoot?: string | (() => string) }} ctx
 */
export function buildScheduleArgs(args, ctx) {
  const role = ctx?.callerRole
  if (role !== HUMAN_ROLE) {
    throw new TypeError(
      `coderef_gov_schedule: ${HUMAN_ONLY}；${HUMAN_GATE_ERROR}`
      + `（收到角色 ${JSON.stringify(role)}；未映射会话与工具参数里的 role 自述一律无效）`,
    )
  }
  const root = typeof ctx.projectRoot === 'function' ? ctx.projectRoot() : ctx.projectRoot
  if (typeof root !== 'string' || root.length === 0) {
    throw new TypeError('coderef_gov_schedule: 缺少 projectRoot，无法定位治理项目')
  }
  const mapped = { project_path: root }
  // 只透传生成片段所需的三个可选参数；role 等自述字段绝不进内核参数。
  for (const key of ['cron_expr', 'command', 'output_dir']) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim().length > 0) mapped[key] = value
  }
  return mapped
}

/**
 * 内容断言：片段必须真的生成、且不得谎称 CodeRef 内置了后台定时。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertGovSchedule(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法确认调度片段是否生成' }
  }
  // 内核默认会对重工具后台化，回 {status:'running', task_id}。那不是片段。
  if (result.status === 'running') {
    return { ok: false, reason: `${RUNNING_NOT_CONCLUSION}；请以同步结果为准` }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `调度片段未生成：${result.error ?? '内核报错'}` }
  }
  if (result.ok !== true) {
    return { ok: false, reason: '内核既没报告片段已生成，也没说明失败原因，无法判断配置状态' }
  }
  if (typeof result.cron_expression !== 'string' || result.cron_expression.trim().length === 0) {
    return { ok: false, reason: '返回体缺少 cron_expression，无法确认触发时刻是谁配置的' }
  }
  const counts = result.cycle_counts
  if (!isObject(counts) || !Number.isInteger(counts.total) || !Number.isInteger(counts.open)) {
    return { ok: false, reason: '返回体缺少 cycle_counts.total/open，离期检查没有依据' }
  }
  if (!Array.isArray(result.overdue_cycles)) {
    return { ok: false, reason: '返回体缺少 overdue_cycles 数组，无法判断是否有逾期未收尾的周期' }
  }
  // 这是最重要的诚实性断言：一旦内核声称内置了后台定时，人就会以为
  // 调度已经在跑，而实际上这里只产出一份供人安装的片段。
  if (result.ran_builtin_timer !== false) {
    return { ok: false, reason: '返回体声称 ran_builtin_timer，与「不内置后台定时」相矛盾，配置状态不可信' }
  }
  if (typeof result.runnable_script !== 'string' || result.runnable_script.length === 0) {
    return { ok: false, reason: '返回体缺少 runnable_script 路径，人无法实际安装这份调度' }
  }
  if (typeof result.script_written !== 'boolean') {
    return { ok: false, reason: '返回体缺少 script_written，无法判断触发脚本是否真的写出' }
  }
  if (typeof result.cron_block !== 'string' || result.cron_block.trim().length === 0) {
    return { ok: false, reason: '返回体缺少 cron_block，没有可供人确认的调度片段' }
  }
  const overdue = result.overdue_cycles.length
  return {
    ok: true,
    summary: `定时体检片段已生成：${result.cron_expression}；逾期未收尾 ${overdue} 期（需人确认后安装）`,
  }
}

/**
 * 人话渲染：给出片段与脚本，同时反复点明「还没生效、要人去装」。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeSchedule(result) {
  const tail = [
    'CodeRef 不内置后台定时：以上只是生成给人看的片段，尚未安装到 cron/CI，不会自动生效。',
    `${HUMAN_ONLY}；是否安装、改成什么时刻，都由人决定，AI 不得替人确认。`,
  ]
  if (!isObject(result)) return [`调度片段未返回结果。`, ...tail].join('\n')
  if (result.status === 'running') {
    return [`调度片段尚未生成（running 只是中间状态，不是结论）。`, ...tail].join('\n')
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return [`调度片段未生成：${result.error ?? '内核报错'}。`, ...tail].join('\n')
  }
  if (result.ok !== true) {
    return [`调度片段未生成：内核未说明原因。`, ...tail].join('\n')
  }

  const counts = isObject(result.cycle_counts) ? result.cycle_counts : {}
  const overdue = Array.isArray(result.overdue_cycles) ? result.overdue_cycles : []
  const lines = [
    `${HUMAN_ONLY}：定时体检片段已生成。`,
    `cron 表达式：${result.cron_expression ?? '?'}`,
    `触发脚本：${result.script_written === true ? (result.runnable_script ?? '?') : '（写出失败，请勿安装）'}`,
    `触发命令：${result.run_command || '（无，请检查脚本是否写出）'}`,
    `离期检查命令：${result.check_command || '（无）'}`,
    `当前周期：共 ${counts.total ?? '?'} 期，其中 open ${counts.open ?? '?'} 期；逾期未收尾 ${overdue.length} 期。`,
  ]
  for (const cycle of overdue) {
    lines.push(`  · ${cycle?.name ?? '?'}（${cycle?.id ?? '?'}，截止 ${cycle?.end_date ?? '?'}）：${cycle?.hint ?? '建议复检并收尾'}`)
  }
  lines.push(...tail)
  return lines.join('\n')
}

/**
 * @param {object} [options]
 * @param {{ call: Function, available?: boolean }} [options.backend]
 * @param {string | (() => string)} [options.projectRoot]
 * @param {Record<string, string>} [options.roles] session → 角色配置映射
 * @param {(exec: any) => string | null} [options.roleResolver] 自定义角色来源（仍须是配置来源）
 * @param {(exec: any) => string | undefined} [options.getHumanIdentity] trusted host identity resolver
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function govScheduleToolSpec({
  backend, projectRoot, roles, roleResolver, getHumanIdentity, timeoutMs = 120_000,
} = {}) {
  return {
    name: 'coderef_gov_schedule',
    description: [
      '人配置调度：生成定时体检的 cron/CI 触发片段、可运行脚本 run_cycle.py，并做离期检查（已过截止日却未收尾的 open 周期会提醒）。',
      `${HUMAN_ONLY}：只有配置映射为 human 的人会话可以创建/修改调度；AI 只能把片段呈现给人，由人决定是否安装到 cron/CI，不得自行推断周期、不得替人确认。`,
      'CodeRef 不内置后台驻留，本工具只产出片段，不启动任何定时；未由人安装前不会生效。',
      `${RUNNING_NOT_CONCLUSION}，running 不表示调度已经排好。`,
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        cron_expr: { type: 'string', description: '建议触发时刻（5 段标准 cron，默认每周一 06:00），最终由人确认。' },
        command: { type: 'string', description: '每次触发的体检动作（默认 coderef_scan）。' },
        output_dir: { type: 'string', description: '触发脚本输出目录（默认 <project>/.coderef/）。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_gov_schedule',
    timeoutMs,
    ctx: { backend, projectRoot },
    // 角色必须在调用时从 exec + 配置映射解析，不能留在定义时；与
    // intent-bind 的 resolveArgs 同构，但这里解析的是角色而不是绑定。
    resolveArgs: (args, exec, ctx) => buildScheduleArgs(args, {
      ...ctx,
      callerRole: typeof roleResolver === 'function'
        ? resolveCallerRole(exec, { roles, roleResolver })
        : resolveScheduleCallerRole(exec, { roles, getHumanIdentity }),
    }),
    buildArgs: buildScheduleArgs,
    assert: assertGovSchedule,
    render: result => [{ type: 'text', text: shapeSchedule(result) }],
  }
}

/** @param {object} [options] */
export function createGovScheduleToolDefinition(options) {
  return createKernelTool(govScheduleToolSpec(options)).definition
}
