/**
 * `coderef_docs`：项目文档探查 / 结构化 Wiki 生成（重型后台工具）。
 *
 * 内核把 docs 放进 HEAVY_TOOLS：默认 background=True，只回
 * `{status:'running', task_id, ...}`，正文在后台线程里生成。更隐蔽的是
 * 阶段汇报——patch 0006 之前 pr_stages.py / wiki_generator.py 在 _wiki()
 * 真正跑完之前就报过 "3/3"，于是 running+3/3 看起来像完成。patch 0006 已修：
 * 早报改成 2/3，pipeline_runner.py 在 _wiki() 完成后才补报真 3/3。
 *
 * 因此本声明**信任终态、不读阶段计数**：
 *   1. buildArgs 强制 `background:false`，调用方给的 background 一律不透传，
 *      同步拿到内核终态（completed / partial_failed / error）。
 *   2. assert 只放行已知终态；`running`、只有 `task_id` 而无终态、未知 status
 *      一律拒绝。终态结果本身也带 task_id，所以判的是 status 不是字段有无。
 *   3. 连终态都可能是"静默空"：completed 却没有一篇文档 = 什么都没生成，拒绝。
 *
 * 注意：终态里的 `partial_failed` 不是"成功"也不是"没跑"——它表示部分文档
 * 生成失败，已落盘的可以用，但要按 errors 排查。render 里单独说明。
 */
import { createKernelTool } from '../factory.js'

/**
 * 内核 coderef_docs 的终态（完成后不再自行推进）。
 * - completed：全部阶段无 error（mcp_server.py 的 status 判定）。
 * - partial_failed：有 errors 但已落盘部分产物，是终态不是中间态。
 * - error：参数枚举非法等结构化错误，没执行。
 * 与 execute.js 的 EXECUTE_TERMINAL_STATUSES 同一思路，但取 docs 实际枚举。
 */
export const DOCS_TERMINAL_STATUSES = Object.freeze([
  'completed', 'partial_failed', 'error',
])

/** 内核 wiki_style 枚举（与 tools_manifest 同源）。 */
export const DOCS_WIKI_STYLES = Object.freeze([
  'comprehensive', 'reference', 'tutorial', 'plain',
])

/** 内核 mode 枚举（与 tools_manifest 同源）。 */
export const DOCS_MODES = Object.freeze(['auto', 'full', 'incremental'])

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
export function createDocsToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(docsToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function docsToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_docs',
    description: [
      '用户要「给项目生成文档 / 写一份 Wiki / README+架构+安装+使用+API 结构化说明」时调用本工具。',
      '生成或更新项目 Wiki：AST 元数据 → 归纳 → 编校验证，产物落在磁盘。',
      '本工具强制同步拿到终态；内核默认后台化只返回 task_id + running（哪怕阶段汇报写着 3/3），那不是生成结论。',
      '调用方拿到的永远是 completed / partial_failed / error 之一的终态；partial_failed 表示部分文档失败、已落盘的可用，不是全量成功。',
      '要判断「文档到底生成好没有 / 生成了多少篇」就调用它看 status 与 wiki.documents，不要凭阶段数字回答。',
      '正文不在返回值里：拿到终态后用 coderef_docs_read 读某篇文档正文。',
      '这是重型工具（3-20 分钟），本声明替你同步等待，不要再自己开后台轮询。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（相对项目根或绝对路径）。省略则用项目根。' },
        output_dir: { type: 'string', description: 'Wiki 输出目录（默认 txt/）。' },
        wiki_style: {
          type: 'string',
          enum: [...DOCS_WIKI_STYLES],
          description: 'comprehensive/reference/tutorial/plain；非法值内核会结构化拒绝，不静默回落。',
        },
        mode: {
          type: 'string',
          enum: [...DOCS_MODES],
          description: 'auto=有状态且变更少则增量；full=强制全量；incremental=强制增量（不可行回退全量）。',
        },
        include_subprojects: { type: 'boolean', description: '是否同时为子项目生成独立 Wiki。' },
        enable_agent_pointer: { type: 'boolean', description: '是否在项目根维护 AGENTS.md 的 Wiki 指针区块。' },
        cross_verify: { type: 'boolean', description: '是否对模块描述做静态交叉验证。' },
        cross_entry_spec: { type: 'string', description: '交叉验证入口（class:pipeline_runner:Pipe）。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_docs',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      /** @type {Record<string, any>} */
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        // 关键：强制同步。调用方给的任何 background 都不透传（schema 里也没有这个字段）。
        background: false,
      }
      if (typeof args?.output_dir === 'string' && args.output_dir.length > 0) {
        mapped.output_dir = args.output_dir
      }
      // 枚举非空才透传；非法值交给内核返回结构化错误，不在声明里静默改默认值。
      if (typeof args?.wiki_style === 'string' && args.wiki_style.length > 0) {
        mapped.wiki_style = args.wiki_style
      }
      if (typeof args?.mode === 'string' && args.mode.length > 0) mapped.mode = args.mode
      if (typeof args?.include_subprojects === 'boolean') mapped.include_subprojects = args.include_subprojects
      if (typeof args?.enable_agent_pointer === 'boolean') mapped.enable_agent_pointer = args.enable_agent_pointer
      if (typeof args?.cross_verify === 'boolean') mapped.cross_verify = args.cross_verify
      if (typeof args?.cross_entry_spec === 'string' && args.cross_entry_spec.length > 0) {
        mapped.cross_entry_spec = args.cross_entry_spec
      }
      return mapped
    },
    assert: assertDocsResult,
    render: result => [{ type: 'text', text: shapeDocs(result) }],
  }
}

/**
 * 内容断言：只放行已知终态；running / 只有 task_id / 无 status / 静默空一律拒绝。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertDocsResult(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断 Wiki 是否生成完成' }
  }
  const status = result.status
  const hasTaskId = typeof result.task_id === 'string' && result.task_id.length > 0

  // 终态闸：running 或「有 task_id 却没给终态」都只是进度，不是结论。
  if (status === 'running' || (hasTaskId && !DOCS_TERMINAL_STATUSES.includes(status))) {
    return {
      ok: false,
      reason: `Wiki 尚未给出终态（status=${JSON.stringify(status)}${hasTaskId ? `, task_id=${result.task_id}` : ''}）。`
        + 'running / 阶段计数只是进度，不是生成结论；本工具要求同步拿终态，'
        + '不能把运行中当成已完成。',
    }
  }
  if (!DOCS_TERMINAL_STATUSES.includes(status)) {
    return { ok: false, reason: `内核返回未知 status=${JSON.stringify(status)}，无法判断 Wiki 生成结局` }
  }

  if (status === 'error') {
    const detail = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : ''
    if (detail.length === 0) {
      return { ok: false, reason: '内核报 error 却没有说明原因，无法判断 Wiki 为何未生成' }
    }
    return { ok: true, summary: `Wiki 未生成：${detail}` }
  }

  // partial_failed 是终态，但必须带 errors 才可信；否则是伪装的失败态。
  if (status === 'partial_failed' && !Array.isArray(result.errors)) {
    return { ok: false, reason: '内核报 partial_failed 却没有 errors 明细，无法判断哪些文档失败' }
  }

  // completed / partial_failed 都要看真实产物：0 篇文档 = 静默空，拒绝。
  const wiki = isObject(result.wiki) ? result.wiki : null
  const documents = wiki !== null && Array.isArray(wiki.documents) ? wiki.documents : []
  if (documents.length === 0) {
    return {
      ok: false,
      reason: `Wiki 报 ${status} 但 wiki.documents 为空，没有生成任何文档——这是静默空，不能当成"文档已就绪"。`,
    }
  }

  if (status === 'partial_failed') {
    return {
      ok: true,
      summary: `Wiki 部分生成：${documents.length} 篇文档已落盘，但 ${result.errors.length} 项失败`,
    }
  }
  return { ok: true, summary: `Wiki 生成完成：${documents.length} 篇文档` }
}

/**
 * 把终态渲染成人话。即便被直接调用，running 也不许被写成结论。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeDocs(result) {
  if (!isObject(result)) return 'Wiki 生成未返回结果。'

  // 独立防线：running 即使直接渲染也不写成完成。
  if (result.status === 'running') {
    return `Wiki 仍在生成（task_id=${result.task_id ?? '?'}），尚无可交付的结论。`
      + '不要用阶段计数（如 3/3）当完成标志；要终态请让本工具同步拿结果。'
  }

  const status = result.status
  const lines = [`Wiki 生成状态：${status}`]

  if (status === 'error') {
    lines.push(`未生成：${result.error ?? '内核未说明原因'}。`)
    return lines.join('\n')
  }

  const wiki = isObject(result.wiki) ? result.wiki : null
  const documents = wiki !== null && Array.isArray(wiki.documents) ? wiki.documents : []
  if (documents.length === 0) {
    lines.push('没有生成任何文档，不可评——不要据此说"文档已就绪"。')
    return lines.join('\n')
  }

  lines.push(`已生成 ${documents.length} 篇文档。`)
  if (wiki.output_dir) lines.push(`输出目录：${wiki.output_dir}`)
  if (Number.isInteger(wiki.module_count)) lines.push(`覆盖模块 ${wiki.module_count} 个。`)
  lines.push(`要看某篇正文请用 coderef_docs_read（如 ${documents[0]}）。`)

  if (status === 'partial_failed') {
    const errors = Array.isArray(result.errors) ? result.errors : []
    lines.push(`注意：这是部分成功，不是全量完成——有 ${errors.length} 项失败：${errors.join('；')}`)
    lines.push('已落盘的文档可以用；失败部分请按 errors 排查后重跑（mode=incremental）。')
  } else {
    lines.push('以上只是生成状态；文档内容请用 coderef_docs_read 读取后再评估。')
  }
  return lines.join('\n')
}
