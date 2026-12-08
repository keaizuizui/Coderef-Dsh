/**
 * `coderef_target_arch_get`：读目标架构（tool）。
 *
 * 内核实测两种回答：
 *   - 已设置：`{status:'completed', path, target_arch:{...}}`
 *   - 未设置：`{status:'not_set', message:'尚未设置目标架构，请先用 ... 设置'}`
 *
 * 危险在于把 `not_set` 读成"架构为空 = 没问题"。未设置是"没有参照系"，
 * 不是"现状符合架构"。所以 assert 放行 not_set（它是诚实回答），但 render
 * 必须把它说成"不可评"；`target_arch` 为空对象则直接拒绝。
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
export function createTargetArchGetToolDefinition({ backend, projectRoot, timeoutMs = 60_000 }) {
  return createKernelTool(targetArchGetToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function targetArchGetToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  return {
    name: 'coderef_target_arch_get',
    description: [
      '读取当前项目的目标架构 JSON（业务流 / 技术角色 / 约束），纯确定性读取。',
      '未设置时内核会明确回 status=not_set——那表示"没有参照系"，不是"架构为空所以没问题"。',
      '要判断"目标架构设了没 / 设了什么"就调用它，不要凭印象回答。',
      '架构由人定义；本工具只读，不能修改目标架构。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_target_arch_get',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => ({
      project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
      background: false,
    }),
    assert: assertTargetArchGet,
    render: result => [{ type: 'text', text: shapeTargetArchGet(result) }],
  }
}

/**
 * 内容断言：status 必须是 completed / not_set 之一，且各自带齐字段。
 * 未设置不能伪装成"读到了空架构"。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertTargetArchGet(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断目标架构是否设置' }
  }
  if (typeof result.status !== 'string' || !['completed', 'not_set'].includes(result.status)) {
    return { ok: false, reason: `未知 status=${JSON.stringify(result.status)}，无法判断目标架构读取结果` }
  }
  if (result.status === 'not_set') {
    if (typeof result.message !== 'string' || result.message.length === 0) {
      return { ok: false, reason: '内核说未设置目标架构却没有说明原因，无法区分未配置与读取失败' }
    }
    return { ok: true, summary: '尚未设置目标架构（没有参照系，不可据此判断架构好坏）' }
  }
  if (!isObject(result.target_arch) || Object.keys(result.target_arch).length === 0) {
    return { ok: false, reason: '内核报 completed 但 target_arch 是空对象/缺失，不能当作读到了有效架构' }
  }
  if (typeof result.path !== 'string' || result.path.length === 0) {
    return { ok: false, reason: '返回体缺少 path，无法确认读到的是哪个架构文件' }
  }
  const roles = result.target_arch.tech_roles
  if (roles !== undefined && !Array.isArray(roles)) {
    return { ok: false, reason: 'target_arch.tech_roles 不是数组，架构内容不可信' }
  }
  return { ok: true, summary: `已读取目标架构：${Array.isArray(roles) ? roles.length : 0} 个技术角色` }
}

/**
 * @param {any} result
 * @returns {string}
 */
export function shapeTargetArchGet(result) {
  if (!isObject(result)) return '目标架构读取未返回结果。'
  if (result.status === 'not_set') {
    return [
      `目标架构未设置：${result.message ?? '内核未说明原因'}。`,
      '这是"没有参照系"，不是"架构为空、没有问题"；此时无法做任何架构对齐判断。',
      '目标架构由人定义并由人确认后生效；不要用本工具声称架构已配置或已对齐。',
    ].join('\n')
  }
  const arch = result.target_arch ?? {}
  const roles = Array.isArray(arch.tech_roles) ? arch.tech_roles : []
  const flows = Array.isArray(arch.business_flows) ? arch.business_flows : []
  const constraints = Array.isArray(arch.constraints) ? arch.constraints : []
  const lines = [
    `目标架构（${result.path ?? '?'}）：version=${arch.version ?? '?'}。`,
    `技术角色 ${roles.length} 个：${roles.map(r => r?.id ?? '?').join('、') || '（无）'}。`,
    `业务流 ${flows.length} 条，约束 ${constraints.length} 条。`,
  ]
  if (roles.length === 0) lines.push('注意：技术角色为空，架构覆盖不可评，不能当作"架构没问题"。')
  return lines.join('\n')
}
