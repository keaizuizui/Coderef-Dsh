/**
 * 架构画布（`coderef_arch_canvas`）—— 模型侧声明。
 *
 * 什么时候该调：用户要「画一张架构图」「把模块依赖 / 角色职责画出来」「给我一份
 * 能发给同事看、能存档的架构画布」时调用。
 *
 * 产物是一份可能几十 KB 的交互式 HTML。内核把它写到
 * `<项目根>/.coderef/canvas/` 下的真实文件，本声明只把**路径 + 一句话摘要**
 * 交给模型，绝不把 HTML 正文塞进上下文：render 只读白名单字段（路径 / 摘要 /
 * 节点边数 / 视角），内核顺手带回来的 `html` / `html_str` / `graph_html` 之类字段
 * 一律不进渲染。
 *
 * 四道闸：buildArgs（映射参数 + 校验输出路径落盘范围）→ 内核调用 →
 * assert（确认产物路径在场且落在 canvas 目录内）→ render（路径 + 人话摘要）。
 */
import { isAbsolute, join, resolve, sep } from 'node:path'
import { createKernelTool } from '../factory.js'

/** 产物目录（相对项目根）：所有画布 HTML 只能落在这里。 */
export const CANVAS_DIR_SEGMENTS = ['.coderef', 'canvas']
const DEFAULT_OUTPUT = 'arch_canvas.html'
/** 内核真实支持的模式：html=渲染交互式页面并落盘；data=只返回结构化数据（不渲染 HTML）。 */
const FORMATS = ['html', 'data']

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createArchCanvasToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(archCanvasToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function archCanvasToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_arch_canvas',
    description: [
      '用户说「画一张架构图」「把模块依赖 / 角色职责画出来」「架构可视化」，或要把知识图谱发同事、存档时调用本工具。',
      '把架构节点与依赖边渲染成交互式 HTML 画布，写到文件，不把大段 HTML 返回给模型；',
      '工具只回产物路径和一句话摘要，HTML 正文请用 read 工具自己打开该文件。',
      '同步等待渲染完成再返回（completed + 产物路径），不会只给 running/task_id 让调用方反复重试。',
      '纯静态渲染，不调用模型；默认 HTML 模式产出「决策者架构总览 + 业务树画布」并同时生成业务流程画布。',
      'format=data 时不渲染 HTML，只回结构化数据（业务树 tree + 业务语义 semantics），可直接当数据读。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要可视化的项目目录（相对项目根或绝对路径）。省略则分析项目根。',
        },
        title: {
          type: 'string',
          description: '画布页面标题（可选）；省略用内核默认标题。',
        },
        format: {
          type: 'string',
          enum: FORMATS,
          description: '输出模式：html=渲染交互式 HTML 画布并落盘（默认）；data=只回结构化数据（tree + semantics），不写 HTML、不调模型。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_arch_canvas',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const root = typeof ctx.projectRoot === 'function' ? ctx.projectRoot() : ctx.projectRoot
      if (typeof root !== 'string' || root.length === 0) {
        throw new Error('项目根缺失，无法确定画布落盘目录')
      }
      const rawPath = typeof args?.path === 'string' && args.path.length > 0 ? args.path : root
      const format = FORMATS.includes(args?.format) ? args.format : 'html'
      /** @type {Record<string, any>} */
      const mapped = {
        project_path: rawPath && !isAbsolute(rawPath) ? resolve(root, rawPath) : rawPath,
        // The kernel generates its own timestamped filename inside output_dir,
        // and does not accept output_path. We validate the returned result_path
        // in assert() instead of trying to dictate the filename here.
        output_dir: join(root, '.coderef', 'canvas'),
        format,
        // 内核默认把重活放后台并立刻回 {status:'running',task_id}；画布 HTML 可能
        // 已落盘但没有终态。这里显式同步，调用方一次拿到 completed + 路径。
        background: false,
      }
      // data 模式只读结构化数据：显式关闭语义 LLM 调用，保证确定性、不花额度。
      if (format === 'data') mapped.flow_use_llm = false
      if (typeof args?.title === 'string' && args.title.length > 0) mapped.title = args.title
      return mapped
    },
    // 把本次的 canvas 目录交给断言：路径检查必须对照配置目录，不能靠后缀正则。
    assert: result => assertArchCanvas(
      result,
      resolve(typeof projectRoot === 'function' ? projectRoot() : projectRoot, ...CANVAS_DIR_SEGMENTS),
    ),
    render: renderArchCanvas,
  }
}

/**
 * 把模型给的 output 解析成 `<项目根>/.coderef/canvas/` 下的绝对路径。
 *
 * 越界防护：拒绝绝对路径、路径分隔符、`..` 穿越、子目录与非 .html 后缀；
 * 最后再用 resolve 前缀复核一次，确保解析结果真的落在 canvas 目录内。
 *
 * @param {string} projectRoot 项目根绝对路径
 * @param {any} output 模型给的 output 参数
 * @returns {string} canvas 目录下的绝对路径
 */
export function resolveCanvasOutput(projectRoot, output) {
  const canvasDir = resolve(projectRoot, ...CANVAS_DIR_SEGMENTS)
  const name = typeof output === 'string' && output.length > 0 ? output : DEFAULT_OUTPUT
  if (isAbsolute(name) || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new Error(
      `画布输出路径越界：只允许 .coderef/canvas/ 下的纯 .html 文件名，收到 ${JSON.stringify(output)}`,
    )
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/i.test(name) || name.startsWith('.')) {
    throw new Error(
      `画布输出文件名非法：必须是 .html 纯文件名，收到 ${JSON.stringify(output)}`,
    )
  }
  const resolved = resolve(canvasDir, name)
  if (!resolved.startsWith(canvasDir + sep)) {
    throw new Error('画布输出路径越界：解析结果不在 .coderef/canvas/ 内')
  }
  return resolved
}

/**
 * 内容断言：内核必须承认画布已生成，且产物路径落在 canvas 目录内。
 *
 * @param {any} result
 * @param {string} canvasDir 本次配置的 canvas 目录（绝对路径）
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertArchCanvas(result, canvasDir) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法确认画布是否真的生成' }
  }
  // The kernel reports status:"completed" on success. A running/no-status
  // answer is a progress message, never a finished canvas.
  if (result.status !== undefined && result.status !== 'completed') {
    const task = typeof result.task_id === 'string' && result.task_id.length > 0
      ? `，task_id=${result.task_id}` : ''
    return {
      ok: false,
      reason: `画布未到终态（status=${String(result.status)}${task}）：本次没有可交付的路径；`
        + '不要重复调用本工具，稍后用 coderef_task_status 查询该 task_id，或用 coderef_task_cancel 终止。',
    }
  }
  if (result.status === 'error' || result.ok === false) {
    const message = typeof result.error === 'string' ? result.error
      : typeof result.message === 'string' ? result.message : '未知错误'
    return { ok: false, reason: `内核明确报错，画布未生成：${message}` }
  }
  // format=data：只回结构化数据（tree/semantics），不写 HTML，不校验 canvas 路径。
  if (String(result.format ?? '').toLowerCase() === 'data') {
    const hasTree = result.tree !== undefined && result.tree !== null
    const hasSemantics = result.semantics !== undefined && result.semantics !== null
    if (!hasTree && !hasSemantics) {
      return { ok: false, reason: 'data 模式返回体缺少结构化数据（tree/semantics），无法确认已产出' }
    }
    return { ok: true, summary: '架构画布结构化数据（format=data）：业务树与业务语义' }
  }
  if (typeof canvasDir !== 'string' || canvasDir.length === 0) {
    return { ok: false, reason: '未配置 canvas 目录，无法确认产物是否落在允许范围内' }
  }
  const htmlPath = artifactPath(result)
  if (htmlPath === null) {
    return { ok: false, reason: '返回体缺少产物路径（result_path/html_path），无法确认 HTML 已落盘' }
  }
  if (!isCanvasPath(htmlPath, canvasDir)) {
    return { ok: false, reason: `产物路径不在 .coderef/canvas/ 内，拒绝交给模型：${htmlPath}` }
  }
  const text = typeof result.message === 'string' ? result.message : result.summary
  if (typeof text !== 'string' || text.length === 0) {
    return { ok: false, reason: '返回体缺少 message/summary 摘要，无法给出人话结论' }
  }
  return { ok: true, summary: text }
}

/**
 * 渲染：只给路径 + 人话摘要 + 规模数字。
 *
 * 这里用白名单逐字段取，绝不 `JSON.stringify` 整个返回体——内核可能顺手带上
 * 整份 HTML（`html` / `html_str` / `graph_html` / `board_html_str`），那会把上下文
 * 整轮挤爆。
 *
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderArchCanvas(result) {
  if (result === null || typeof result !== 'object') {
    return [{ type: 'text', text: '画布未返回结果。' }]
  }
  // format=data：只回结构化数据（白名单：tree / semantics / usage），不带 HTML。
  if (String(result.format ?? '').toLowerCase() === 'data') {
    const lines = ['架构画布数据（format=data，只读结构化输出，未生成 HTML）：']
    if (result.tree !== undefined && result.tree !== null) {
      lines.push(`业务树 tree：${JSON.stringify(result.tree)}`)
    }
    if (result.semantics !== undefined && result.semantics !== null) {
      lines.push(`业务语义 semantics：${JSON.stringify(result.semantics)}`)
    }
    if (typeof result.usage === 'string' && result.usage.length > 0) lines.push(result.usage)
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const htmlPath = artifactPath(result)
  const lines = [
    `架构画布已生成：${htmlPath ?? '（内核未回产物路径）'}`,
  ]
  const text = typeof result.message === 'string' ? result.message : result.summary
  if (typeof text === 'string' && text.length > 0) lines.push(text)
  if (typeof result.title === 'string' && result.title.length > 0) lines.push(`标题：${result.title}`)
  if (typeof result.view === 'string' && result.view.length > 0) lines.push(`视角：${result.view}`)
  if (Number.isFinite(result.nodes)) lines.push(`节点 ${result.nodes} 个`)
  if (Number.isFinite(result.edges)) lines.push(`依赖边 ${result.edges} 条`)
  lines.push('HTML 正文未载入上下文；请打开上面的文件查看，原件不会随本回复返回。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 兼容内核可能用的几个产物路径字段名。 */
function artifactPath(result) {
  for (const key of ['result_path', 'html_path', 'canvas_path', 'file_path']) {
    const value = result[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

/**
 * 路径是否真的位于配置的 canvas 目录内且是 .html 直接子文件。
 *
 * 用 resolve 归一化后按分隔符边界比对，绝不做子串匹配：`/tmp/not.coderef/canvas/a.html`
 * 和 `<canvasDir>-evil/a.html` 都不能因为长得像就混进来。
 *
 * @param {string} value 内核回报的产物路径
 * @param {string} canvasDir 配置的 canvas 目录
 */
export function isCanvasPath(value, canvasDir) {
  if (typeof value !== 'string' || value.length === 0) return false
  const dir = resolve(canvasDir)
  const resolved = resolve(value)
  const prefix = dir.endsWith(sep) ? dir : dir + sep
  if (!resolved.startsWith(prefix)) return false
  const relative = resolved.slice(prefix.length)
  return /^[^/\\]+\.html$/i.test(relative) && !relative.startsWith('.')
}
