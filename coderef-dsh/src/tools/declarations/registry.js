/**
 * coderef_registry — 已知设计库管理（DesignRegistry）工具面（阶段十三 M1）。
 *
 * 解决的是 LLM 命名漂移：同一个设计被叫成不同名字时，alias 把它归一到 canonical。
 * 走统一工厂（createKernelTool），buildArgs / assert / render / ctx 四道闸齐全；
 * 内核 schema 以 coderef-ai/core/tools_manifest.py 的 coderef_registry 为准，
 * 强制 background=false 以保证拿到可核验终态而非 {status:'running'}。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

const NAME = 'coderef_registry'
const ACTIONS = Object.freeze(['list', 'add', 'alias', 'delete'])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireText(args, key) {
  const value = args?.[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${NAME}: ${key} 必须是非空字符串`)
  }
  return value
}

/**
 * 参数映射 + 非法值闸门。错误一律带工具名。
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string) }} ctx
 */
export function buildRegistryArgs(args, ctx) {
  const action = args?.action === undefined || args?.action === null ? 'list' : args.action
  if (typeof action !== 'string' || !ACTIONS.includes(action)) {
    throw new TypeError(`${NAME}: action 必须是 ${ACTIONS.join(' / ')} 之一，收到 ${JSON.stringify(action)}`)
  }
  const mapped = { project_path: ctx?.projectRoot, action, background: false }
  for (const key of ['name', 'canonical', 'alias', 'description']) {
    const value = args?.[key]
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new TypeError(`${NAME}: ${key} 必须是字符串`)
    }
    if (typeof value === 'string') mapped[key] = value
  }
  if (action === 'add' || action === 'delete') requireText(args, 'name')
  if (action === 'alias') {
    requireText(args, 'alias')
    requireText(args, 'canonical')
  }
  return mapped
}

/**
 * 终态断言：running / 空壳拒绝；业务性失败是诚实终态，交给渲染说明。
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertRegistry(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: `${NAME}: 内核返回的不是结构化对象，无法判断注册表操作是否执行` }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.status === undefined)) {
    return { ok: false, reason: `${NAME}: 注册表操作仍在后台运行（task_id=${String(result.task_id)}），尚未产出终态` }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `注册表操作未执行：${String(result.error ?? '内核报错')}` }
  }
  if (result.ok === false) {
    const why = typeof result.error === 'string' ? result.error
      : (typeof result.message === 'string' ? result.message : '')
    if (why.length === 0) return { ok: false, reason: `${NAME}: 内核拒绝操作却没有说明原因` }
    return { ok: true, summary: `未执行：${why}` }
  }
  if (result.ok !== true) return { ok: false, reason: `${NAME}: 返回体缺少明确的 ok 结论字段` }
  if (typeof result.action !== 'string' || !ACTIONS.includes(result.action)) {
    return { ok: false, reason: `${NAME}: 返回体缺少可识别的 action=${JSON.stringify(result.action)}` }
  }
  if (result.action === 'list') {
    if (!Array.isArray(result.designs) || typeof result.count !== 'number') {
      return { ok: false, reason: `${NAME}: list 返回体缺少 designs / count，无法核对设计清单` }
    }
    if (result.count !== result.designs.length) {
      return { ok: false, reason: `${NAME}: count=${result.count} 与 designs 实际 ${result.designs.length} 条不一致` }
    }
    return { ok: true, summary: `已知设计 ${result.count} 项` }
  }
  if (result.action === 'alias' && typeof result.resolved !== 'string') {
    return { ok: false, reason: `${NAME}: alias 返回体缺少 resolved，无法确认别名真的归一到 canonical` }
  }
  if ((result.action === 'add' || result.action === 'delete') && typeof result.total !== 'number') {
    return { ok: false, reason: `${NAME}: ${result.action} 返回体缺少 total，无法核对设计库规模` }
  }
  return { ok: true, summary: typeof result.message === 'string' ? result.message : `${result.action} 操作完成` }
}

/**
 * 人话渲染。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderRegistry(result) {
  if (!isObject(result)) return [{ type: 'text', text: '注册表操作未返回结构化结果。' }]
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return [{ type: 'text', text: `注册表操作未执行：${String(result.error ?? '内核报错')}。` }]
  }
  if (result.ok === false) {
    const why = typeof result.error === 'string' ? result.error : String(result.message ?? '内核未说明原因')
    return [{ type: 'text', text: `注册表操作未执行：${why}。` }]
  }
  const action = result.action
  if (action === 'list') {
    const designs = Array.isArray(result.designs) ? result.designs : []
    if (designs.length === 0) return [{ type: 'text', text: '已知设计库为空：当前没有任何已登记的设计。' }]
    const lines = [`已知设计 ${designs.length} 项：`]
    for (const design of designs.slice(0, 30)) {
      lines.push(`- ${String(design?.canonical ?? '?')}：${String(design?.description ?? '')}`.trimEnd())
    }
    if (designs.length > 30) lines.push(`…另有 ${designs.length - 30} 项未列出`)
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const message = typeof result.message === 'string' ? result.message : `${String(action)} 操作完成`
  const detail = action === 'alias'
    ? `别名「${String(result.alias ?? '?')}」→ canonical「${String(result.canonical ?? '?')}」（归一结果 ${String(result.resolved ?? '?')}）`
    : (action === 'add' || action === 'delete')
      ? `设计「${String(result.canonical ?? '?')}」，设计库现有 ${String(result.total ?? '?')} 项`
      : ''
  return [{ type: 'text', text: detail.length > 0 ? `${message}\n${detail}` : message }]
}

export function registryToolSpec({ backend, projectRoot, timeoutMs = 120_000 } = {}) {
  return {
    name: NAME,
    description: [
      '用户说「把这个设计登记到已知设计库」「给这个设计加个别名，别再叫乱了」「删掉之前注册的设计」「列一下已知设计」时调用本工具。',
      '管理 DesignRegistry：list 列已知设计、add 新增 canonical、alias 把别名归一到 canonical（解决命名漂移）、',
      'delete 删除当前项目注册的设计（预置 / 他项目注册的条目受保护不可删）。',
      '登记只记事实性描述；未经核验的采用数声明会被拒绝，请改走 coderef_asset 固化。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS, description: 'list / add / alias / delete（默认 list）。' },
        name: { type: 'string', description: '设计名 / 别名（add / delete 用）。' },
        canonical: { type: 'string', description: '规范设计名（add / alias 用）。' },
        alias: { type: 'string', description: '要归一化的别名（alias 用）。' },
        description: { type: 'string', description: '设计说明（add 用，须为事实性描述）。' },
      },
      additionalProperties: false,
    },
    kernelTool: NAME,
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: buildRegistryArgs,
    assert: assertRegistry,
    render: renderRegistry,
  }
}

export function createRegistryToolDefinition(options) {
  return createKernelTool(registryToolSpec(options)).definition
}
