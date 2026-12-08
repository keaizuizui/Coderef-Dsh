/**
 * 流程画布（`coderef_flow_canvas`）—— 模型侧声明。
 *
 * 什么时候该调：用户要「画一张业务流程图」「把某个 flow 的阶段 / 时序 / 责任归属
 * 可视化」「给我一份能发给同事看、能存档的流程画布」时调用。
 *
 * 产物是一份可能几十 KB 的交互式 HTML。内核把它写到
 * `<项目根>/.coderef/canvas/` 下的真实文件，本声明只把**路径 + 一句话摘要**
 * 交给模型，绝不把 HTML 正文塞进上下文：render 只读白名单字段（路径 / 摘要 /
 * 阶段边数 / 视角），内核顺手带回来的 `html` / `html_str` / `flow_html` 之类字段
 * 一律不进渲染。
 *
 * 四道闸：buildArgs（映射参数 + 校验输出路径落盘范围）→ 内核调用 →
 * assert（确认产物路径在场且落在 canvas 目录内）→ render（路径 + 人话摘要）。
 */
import { isAbsolute, join, resolve, sep } from 'node:path'
import { createKernelTool } from '../factory.js'
// 路径检查与 arch-canvas 共用同一实现：resolve + 分隔符边界，不做后缀正则。
import { CANVAS_DIR_SEGMENTS, isCanvasPath } from './arch-canvas.js'

const DEFAULT_OUTPUT = 'flow_canvas.html'
const VIEWS = ['stages', 'sequence', 'ownership', 'overview']

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createFlowCanvasToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(flowCanvasToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function flowCanvasToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_flow_canvas',
    description: [
      '用户说「画一张业务流程图」「把某个 flow 的阶段 / 时序 / 责任归属画出来」「流程可视化」，',
      '或要把流程发同事、存档时调用本工具。',
      '把流程阶段与流转边渲染成交互式 HTML 画布，写到文件，不把大段 HTML 返回给模型；',
      '工具只回产物路径和一句话摘要，HTML 正文请用 read 工具自己打开该文件。',
      '纯静态、确定性渲染，不调用模型；缺省视角展示指定流程的阶段总览。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要可视化的项目目录（相对项目根或绝对路径）。省略则分析项目根。',
        },
        flow_id: {
          type: 'string',
          description: '只画指定流程（流程 id 或名称片段）；省略则画全部流程的总览。',
        },
        view: {
          type: 'string',
          enum: VIEWS,
          description: '画布视角：stages=阶段流转，sequence=时序，ownership=责任归属，overview=流程总览（默认）。',
        },
        title: {
          type: 'string',
          description: '画布标题（可选）。',
        },
        output: {
          type: 'string',
          description: '产物文件名，只能是 .coderef/canvas/ 下的纯 .html 文件名（默认 flow_canvas.html）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_flow_canvas',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const root = typeof ctx.projectRoot === 'function' ? ctx.projectRoot() : ctx.projectRoot
      if (typeof root !== 'string' || root.length === 0) {
        throw new Error('项目根缺失，无法确定画布落盘目录')
      }
      /** @type {Record<string, any>} */
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : root,
        // The kernel generates its own timestamped filename inside output_dir,
        // and does not accept output_path. We validate the returned result_path
        // in assert() instead of trying to dictate the filename here.
        output_dir: join(root, '.coderef', 'canvas'),
        view: VIEWS.includes(args?.view) ? args.view : 'overview',
      }
      if (typeof args?.flow_id === 'string' && args.flow_id.length > 0) mapped.flow_id = args.flow_id
      if (typeof args?.title === 'string' && args.title.length > 0) mapped.title = args.title
      return mapped
    },
    // 把本次的 canvas 目录交给断言，和 arch-canvas 一样对照配置目录做边界检查。
    assert: result => assertFlowCanvas(
      result,
      resolve(typeof projectRoot === 'function' ? projectRoot() : projectRoot, ...CANVAS_DIR_SEGMENTS),
    ),
    render: renderFlowCanvas,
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
export function assertFlowCanvas(result, canvasDir) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法确认画布是否真的生成' }
  }
  if (typeof canvasDir !== 'string' || canvasDir.length === 0) {
    return { ok: false, reason: '未配置 canvas 目录，无法确认产物是否落在允许范围内' }
  }
  // The kernel reports status:"completed" on success. A running/no-status
  // answer is a progress message, never a finished canvas.
  if (result.status !== undefined && result.status !== 'completed') {
    return { ok: false, reason: `画布未到终态（status=${String(result.status)}），不以进度当产物` }
  }
  if (result.status === 'error' || result.ok === false) {
    const message = typeof result.error === 'string' ? result.error
      : typeof result.message === 'string' ? result.message : '未知错误'
    return { ok: false, reason: `内核明确报错，画布未生成：${message}` }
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
 * 白名单逐字段取，绝不 `JSON.stringify` 整个返回体——内核可能顺手带上整份 HTML
 * （`html` / `html_str` / `flow_html` / `board_html_str`），那会把上下文整轮挤爆。
 *
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderFlowCanvas(result) {
  if (result === null || typeof result !== 'object') {
    return [{ type: 'text', text: '画布未返回结果。' }]
  }
  const htmlPath = artifactPath(result)
  const lines = [
    `流程画布已生成：${htmlPath ?? '（内核未回产物路径）'}`,
  ]
  const text = typeof result.message === 'string' ? result.message : result.summary
  if (typeof text === 'string' && text.length > 0) lines.push(text)
  if (typeof result.title === 'string' && result.title.length > 0) lines.push(`标题：${result.title}`)
  if (typeof result.flow_id === 'string' && result.flow_id.length > 0) lines.push(`流程：${result.flow_id}`)
  if (typeof result.view === 'string' && result.view.length > 0) lines.push(`视角：${result.view}`)
  if (Number.isFinite(result.stages)) lines.push(`阶段 ${result.stages} 个`)
  if (Number.isFinite(result.transitions)) lines.push(`流转边 ${result.transitions} 条`)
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
