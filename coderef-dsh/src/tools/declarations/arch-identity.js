/**
 * 架构身份文件产出（`coderef_arch_identity`）—— 模型侧声明。
 *
 * 内核确实有 `coderef_arch_identity`（`core/mcp_server.py` 在导入时把它并进
 * `BUILTIN_TOOLS`，`tools/list` 能看到），但 6.X 一直没给它声明：模型看不见入口，
 * 侧栏那行「无架构身份数据」也就永远等不到人去触发产出。
 *
 * 它是**确定性、显式触发**的产出：不挂每轮对话、图谱缺失时也不自动全量建图，
 * 只把「有 CALLS 证据的副本」标成活跃真身，其余写未知。所以断言只认三件事：
 *   1. 返回体里有 identity 数组（无候选时是空数组 + status=unknown，合法）；
 *   2. 有真实回写路径与一致的 count；
 *   3. status 只能是 ok / unknown，未知状态不冒充成功结论。
 */
import { isAbsolute, resolve } from 'node:path'

import { createKernelTool } from '../factory.js'
import { unwrapSpill } from './spill.js'

/** 默认最多输出多少组身份（与内核 default 一致）。 */
const DEFAULT_MAX_ITEMS = 20
/** 上限：一次调用不该拉出一份几百组的清单把上下文挤掉。 */
const MAX_ITEMS_CEILING = 200

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function archIdentityToolSpec({ backend, projectRoot, timeoutMs = 120_000 }) {
  return {
    name: 'coderef_arch_identity',
    description: [
      '生成架构身份文件 .coderef/arch/identity.json：按知识图谱的同名类分组与 CALLS 证据，',
      '标出哪份副本是活跃真身、哪些只有测试引用、哪些未知。',
      '纯确定性、可重复运行；图谱不存在时只写 unknown 状态，不会自动全量建图。',
      '侧栏「无架构身份数据」时调用它；verdict 只是图内证据，不代表归属已定，最终仍由人拍板。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '目标项目目录（相对项目根或绝对路径）。省略则用项目根。',
        },
        max_items: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ITEMS_CEILING,
          description: `最多输出多少组身份（默认 ${DEFAULT_MAX_ITEMS}，上限 ${MAX_ITEMS_CEILING}）。`,
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_arch_identity',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const root = typeof ctx.projectRoot === 'function' ? ctx.projectRoot() : ctx.projectRoot
      const raw = typeof args?.path === 'string' && args.path.length > 0 ? args.path : root
      const projectPath = raw && !isAbsolute(raw) ? resolve(root, raw) : raw
      if (typeof projectPath !== 'string' || projectPath.length === 0) {
        throw new Error('project_path 不能为空：没有目标项目就没有可写的身份文件')
      }
      const number = Number(args?.max_items)
      const maxItems = Number.isFinite(number)
        ? Math.min(MAX_ITEMS_CEILING, Math.max(1, Math.trunc(number)))
        : DEFAULT_MAX_ITEMS
      return { project_path: projectPath, max_items: maxItems }
    },
    assert: assertArchIdentity,
    render: renderArchIdentity,
  }
}

/**
 * 内容断言：有身份数组、有回写路径、status 只能是 ok / unknown。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertArchIdentity(result) {
  const payload = unwrapSpill(result)
  if (payload !== null) result = payload
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法判断身份文件是否产出' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    const detail = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : (typeof result.reason === 'string' && result.reason.length > 0 ? result.reason : '内核未说明原因')
    return { ok: false, reason: `架构身份没有产出：${detail}` }
  }
  if (result.ok === false) {
    const detail = typeof result.reason === 'string' && result.reason.length > 0
      ? result.reason : '内核未说明原因'
    return { ok: false, reason: `架构身份没有产出：${detail}` }
  }
  if (!Array.isArray(result.identity)) {
    return { ok: false, reason: '返回体缺少 identity 数组，无法确认身份文件写了什么' }
  }
  if (typeof result.path !== 'string' || result.path.length === 0) {
    return { ok: false, reason: '返回体没有回写路径（path），无法确认文件落在哪里' }
  }
  const status = String(result.status ?? '')
  if (status !== 'ok' && status !== 'unknown') {
    return { ok: false, reason: `无法识别的 status=${JSON.stringify(result.status)}，不渲染成结论` }
  }
  if (Number.isFinite(result.count) && result.count !== result.identity.length) {
    return {
      ok: false,
      reason: `count=${result.count} 与 identity 长度=${result.identity.length} 不一致，结果不可信`,
    }
  }
  return {
    ok: true,
    summary: status === 'ok'
      ? `架构身份已生成：${result.identity.length} 组（${result.path}）`
      : `架构身份未判定：${String(result.reason ?? '图谱不可用')}（已写 ${result.path}）`,
  }
}

/**
 * 渲染：路径 + 组数 + 每组一句 verdict；不把整个 payload 倒给模型。
 *
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderArchIdentity(result) {
  const payload = unwrapSpill(result)
  if (payload !== null) result = payload
  if (result === null || typeof result !== 'object' || !Array.isArray(result.identity)) {
    return [{ type: 'text', text: '这次没有可展示的架构身份结果。' }]
  }
  const lines = []
  if (String(result.status ?? '') === 'ok') {
    lines.push(`架构身份文件已写：${result.path}（${result.identity.length} 组）`)
  } else {
    lines.push(`架构身份未判定：${String(result.reason ?? '图谱不可用')}`)
    lines.push(`已写入 ${result.path}（identity 为空，状态 unknown）`)
  }
  for (const item of result.identity.slice(0, 10)) {
    const name = String(item?.class_name ?? item?.name ?? '?')
    const verdicts = Array.isArray(item?.verdicts) ? item.verdicts : []
    const copies = Array.isArray(item?.copies) ? item.copies : []
    lines.push(`- ${name}：${verdicts.join('；') || '未给判定'}（副本 ${copies.length} 份）`)
  }
  if (result.identity.length > 10) lines.push(`…另有 ${result.identity.length - 10} 组未列出`)
  lines.push('注：verdict 只依据图内 CALLS 证据，不代表归属已定；最终以人的判断为准。')
  return [{ type: 'text', text: lines.join('\n') }]
}
