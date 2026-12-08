/**
 * `coderef_role_boundary`：符号级职责越界检测（tool，只读）。
 *
 * 内核实测字段（role_boundary.detect）：
 *   ok / tool / project_path / has_kg / graph_stats / arch:{role_count,keyword_roles} /
 *   summary:{modules_scanned,symbols_scanned,boundary_issues,call_hints,by_role,message?} /
 *   boundary_issues[] / call_hints[] / semantic_note / status?:'SKIP'|'DEGRADED' /
 *   no_target?:true / kg_note?
 *
 * 两点底线：
 *   1. 只读。参数里没有任何写动作（角色权限矩阵是阶段二设计，本轮只暴露内核
 *      已有的事实），semantic=true 也只做可选语义判定，不改文件。
 *   2. 空值闸门。boundary_issues=[] 不等于"角色边界没问题"；当 modules_scanned=0
 *      或 status=SKIP（没配 role_keywords）时，必须说"未做判定/不可评"。
 */
import { createKernelTool } from '../factory.js'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function createRoleBoundaryToolDefinition({ backend, projectRoot, timeoutMs = 180_000 }) {
  return createKernelTool(roleBoundaryToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function roleBoundaryToolSpec({ backend, projectRoot, timeoutMs = 180_000 }) {
  return {
    name: 'coderef_role_boundary',
    description: [
      '只读检测：模块归属正确但符号职责越界（依据目标架构 tech_roles.role_keywords 的静态信号）。',
      '无图谱也能按 AST 扫符号；未配置 role_keywords 时会明确 status=SKIP，那是"无法判定"，不是"没有问题"。',
      'semantic=true 会叠加 LLM 语义判定（可选，产物需核验），默认 false 只给静态信号。',
      'boundary_issues 为空只表示这次没产出越界项，不等于角色边界全部正确。',
      '要判断"符号职责有没有越界"就调用它，不要凭印象回答。本工具不修改任何角色/架构配置。',
    ].join(''),
    parameters: {
      // 严格只读：没有 action / target_arch_set / commit / write 之类字段。
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        max_issues: { type: 'integer', description: '越界符号报出上限（默认 200）。' },
        semantic: { type: 'boolean', description: '是否叠加可选 LLM 语义判定（默认 false；产物需核验）。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_role_boundary',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        max_issues: Number.isInteger(args?.max_issues) && args.max_issues > 0 ? args.max_issues : 200,
        semantic: typeof args?.semantic === 'boolean' ? args.semantic : false,
        background: false,
      }
      return mapped
    },
    assert: assertRoleBoundary,
    render: result => [{ type: 'text', text: shapeRoleBoundary(result) }],
  }
}

/**
 * 内容断言：字段齐全 + 空值闸门。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertRoleBoundary(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断职责越界检测是否执行' }
  }
  if (typeof result.task_id === 'string' && result.task_id.length > 0) {
    return { ok: false, reason: '内核返回 task_id，检测尚未产出；不能把运行中当检测结果' }
  }
  if (result.ok !== true) {
    return { ok: false, reason: '内核没有明确回答 ok:true（可能前置条件不满足），不能当作检测通过' }
  }
  const summary = result.summary
  if (!isObject(summary)) {
    return { ok: false, reason: '返回体缺少 summary，无法核对扫描规模' }
  }
  for (const key of ['modules_scanned', 'symbols_scanned', 'boundary_issues', 'call_hints']) {
    if (!Number.isInteger(summary[key]) || summary[key] < 0) {
      return { ok: false, reason: `summary.${key} 不是非负整数，无法核对检测规模` }
    }
  }
  if (!Array.isArray(result.boundary_issues)) {
    return { ok: false, reason: '返回体缺少 boundary_issues 数组' }
  }
  if (summary.boundary_issues !== result.boundary_issues.length) {
    return {
      ok: false,
      reason: `summary.boundary_issues=${summary.boundary_issues} 与 length=${result.boundary_issues.length} 不一致`,
    }
  }
  if (!isObject(result.arch) || !Number.isInteger(result.arch.role_count)) {
    return { ok: false, reason: '返回体缺少 arch.role_count，无法判断是否配置了角色关键词' }
  }
  if (typeof result.has_kg !== 'boolean') {
    return { ok: false, reason: '返回体缺少 has_kg，无法知道元数据是否完整' }
  }
  // 空值闸门：没扫到模块 / SKIP，明确"不可评"，不写成"没有问题"。
  if (result.status === 'SKIP' || summary.modules_scanned === 0 || result.no_target === true) {
    const why = typeof summary.message === 'string' && summary.message.length > 0
      ? summary.message
      : '没有可比对的目标角色模块'
    return { ok: true, summary: `职责越界判定不可评（SKIP）：${why}` }
  }
  if (result.status === 'DEGRADED') {
    return { ok: true, summary: '职责越界检测降级（DEGRADED）：只有静态信号，语义判定未完成' }
  }
  if (result.status !== undefined) {
    return { ok: false, reason: `未知的 status=${JSON.stringify(result.status)}，无法判断检测是否完整` }
  }
  return {
    ok: true,
    summary: `符号职责越界检测：扫 ${summary.modules_scanned} 模块 / ${summary.symbols_scanned} 符号，越界 ${result.boundary_issues.length} 项`,
  }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeRoleBoundary(result) {
  if (!isObject(result)) return '职责越界检测未返回结果。'
  const s = isObject(result.summary) ? result.summary : {}
  const lines = [
    `符号职责越界检测：扫描 ${s.modules_scanned ?? '?'} 个模块 / ${s.symbols_scanned ?? '?'} 个符号。`,
    `越界项 ${Array.isArray(result.boundary_issues) ? result.boundary_issues.length : '?'} 条，跨角色调用弱信号 ${s.call_hints ?? '?'} 条。`,
    `目标角色 ${result.arch?.role_count ?? '?'} 个，配置关键词的角色 ${Array.isArray(result.arch?.keyword_roles) ? result.arch.keyword_roles.join('、') || '（无）' : '（无）'}。`,
  ]
  if (result.status === 'SKIP' || s.modules_scanned === 0 || result.no_target === true) {
    lines.push(`判定不可评：${s.message ?? '没有可比对的目标角色模块'}。`)
    lines.push('这不是"角色边界没有问题"，而是这次没有产出可判定的结果。')
  } else if (result.status === 'DEGRADED') {
    lines.push('检测降级：只有静态信号，语义判定未完成，不可当最终结论。')
  }
  if (result.has_kg === false) lines.push('知识图谱不存在：只缺 graph_stats 元数据，符号级检测基于 AST 仍执行。')
  if (Array.isArray(result.boundary_issues)) {
    for (const [index, issue] of result.boundary_issues.slice(0, 20).entries()) {
      lines.push(`  #${index + 1} ${issue?.symbol ?? '?'} @ ${issue?.module ?? '?'} → 疑似 ${issue?.suspected_role_id ?? '?'}`)
    }
  }
  if (isObject(result.semantic_note)) {
    lines.push('【LLM 语义补充 · 未核验】')
    lines.push(JSON.stringify(result.semantic_note))
    lines.push('以上语义判定不是确定性事实，采信前请核验。')
  }
  lines.push('这是只读检测，未修改任何角色或架构配置。')
  return lines.join('\n')
}
