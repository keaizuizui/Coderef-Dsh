/**
 * `coderef_docs_read`：按需读取已生成的 Wiki 文档正文（同步轻量工具）。
 *
 * 内核实测返回（`core/pr_whitelist.py:docs_read`）：
 *   - 列表（doc 省略）：`{status:'ok', output_dir, documents:[...], count:N}`
 *   - 正文（doc 指定）：`{status:'ok', doc, output_dir, file_path, chars, truncated, content}`
 *   - 失败：`{status:'not_found'|'error', error, searched/available}`
 *
 * 这里是"正文直接作为返回值交给 AI"的通道——`_ok()` 故意不 spill 它的
 * content，所以 render 必须把正文交出去，这是本工具唯一该进上下文的大段文本。
 *
 * 但它有两个静默空缺陷：
 *   1. 列表模式 `count:0` / `documents:[]`——Wiki 根本没生成，却 status:'ok'；
 *   2. 正文模式 `content:''`——读出来了却是空，不能当"文档已就绪"。
 * assert 必须拒绝这两种；render 也降级成"不可读"，绝不输出空正面结论。
 */
import { createKernelTool } from '../factory.js'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 是否是"读某篇正文"模式（而不是列清单）。 */
export function isReadMode(result) {
  return isObject(result) && typeof result.doc === 'string' && result.doc.length > 0
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function createDocsReadToolDefinition({ backend, projectRoot, timeoutMs = 120_000 }) {
  return createKernelTool(docsReadToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function docsReadToolSpec({ backend, projectRoot, timeoutMs = 120_000 }) {
  return {
    name: 'coderef_docs_read',
    description: [
      '用户要「读刚生成的文档正文 / 把 Wiki 内容直接给我 / 不用文件系统把某篇 .md 内容拿出来」时调用本工具。',
      '按需读取已生成的 Wiki 文档：doc 留空列出全部文档，指定 doc 则返回该篇正文（可截断）。',
      '正文作为返回值直接交给调用方，不需要 fs 访问；输出目录自动探测 docs/wiki/ 或 txt/。',
      '正文为空或一篇文档都没有时会明确拒绝，不会包装成"文档已就绪"。',
      '要先生成文档请用 coderef_docs；本工具只读，不写任何文件。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（相对项目根或绝对路径）。省略则用项目根。' },
        doc: { type: 'string', description: '文档相对路径，如 README.md 或 MODULES/xxx.md；留空则列出全部。' },
        output_dir: { type: 'string', description: 'Wiki 输出目录（可选，默认自动探测）。' },
        max_chars: { type: 'integer', minimum: 1, description: '返回正文最大字符数（默认 20000）。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_docs_read',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      /** @type {Record<string, any>} */
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
      }
      if (typeof args?.doc === 'string' && args.doc.length > 0) mapped.doc = args.doc
      if (typeof args?.output_dir === 'string' && args.output_dir.length > 0) {
        mapped.output_dir = args.output_dir
      }
      // 正数才透传；非法/负数交给内核防御（返回结构化 error），不静默改默认值。
      if (Number.isInteger(args?.max_chars) && args.max_chars > 0) mapped.max_chars = args.max_chars
      return mapped
    },
    assert: assertDocsRead,
    render: result => [{ type: 'text', text: shapeDocsRead(result) }],
  }
}

/**
 * 内容断言：拒绝静默空（0 篇文档 / 空正文）与失败状态。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertDocsRead(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断文档是否真的读到' }
  }
  // 同步工具不该返回后台态；万一返回了，也当进度拒绝。
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.task_id.length > 0)) {
    return { ok: false, reason: '文档读取返回运行中/后台 task_id，不是可读的正文结论' }
  }
  if (result.status === 'error' || result.status === 'not_found') {
    const detail = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : '内核未说明原因'
    return { ok: false, reason: `文档不可读（${result.status}）：${detail}` }
  }
  if (result.status !== 'ok') {
    return { ok: false, reason: `内核返回未知 status=${JSON.stringify(result.status)}，无法判断文档是否读到` }
  }

  if (isReadMode(result)) {
    if (typeof result.content !== 'string' || result.content.length === 0) {
      return { ok: false, reason: `文档 ${result.doc} 正文为空——不能当成"文档已就绪"（静默空）` }
    }
    // chars 是本次已读文本长度；只有 chars_is_total=true 才能称为全文。
    // 旧内核没有该字段时保持“全文长度”的兼容表述，新内核字节预算未读全时
    // 必须明确是前段，不能把 13 个已读字符说成整份文档只有 13 个字符。
    const chars = Number.isInteger(result.chars) ? result.chars : result.content.length
    const partial = result.chars_is_total === false
    const lengthLabel = partial ? `已读前段 ${chars} 字符` : `全文 ${chars} 字符`
    const legacyWording = result.chars_is_total === undefined ? `${chars} 字符` : lengthLabel
    return {
      ok: true,
      summary: `读到 ${result.doc}：${legacyWording}${result.truncated ? '（已截断）' : ''}`,
    }
  }

  // 列表模式：0 篇文档 = Wiki 没生成，不能报"ok, 共 0 篇"。
  if (!Array.isArray(result.documents) || result.documents.length === 0) {
    return {
      ok: false,
      reason: 'Wiki 文档清单为空（documents=0）——说明文档尚未生成或目录不对，'
        + '不能包装成"共 0 篇文档，一切正常"。先用 coderef_docs 生成。',
    }
  }
  return { ok: true, summary: `Wiki 文档清单：${result.documents.length} 篇` }
}

/**
 * 渲染：正文模式把 content 交出去（本工具唯一该进上下文的大段文本）；
 * 列表模式给人话清单；空/失败一律降级，绝不输出空正面结论。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeDocsRead(result) {
  if (!isObject(result)) return '文档读取未返回结果。'

  if (result.status === 'running' || (typeof result.task_id === 'string' && result.task_id.length > 0)) {
    return '文档仍在生成/读取中（后台任务），尚无可读正文。请拿到终态后再读。'
  }
  if (result.status === 'error' || result.status === 'not_found') {
    return `文档不可读：${result.error ?? '内核未说明原因'}。不要用空结论说"文档没问题"。`
  }
  if (result.status !== 'ok') return `文档读取返回未知状态 ${JSON.stringify(result.status)}，不可评。`

  if (isReadMode(result)) {
    if (typeof result.content !== 'string' || result.content.length === 0) {
      return `文档 ${result.doc} 正文为空，不可读——不要当成"文档已就绪"。`
    }
    const head = [
      `文档 ${result.doc} 正文（${result.chars ?? result.content.length} 字符${result.truncated ? '，已截断' : ''}）：`,
    ]
    if (typeof result.file_path === 'string') head.push(`文件：${result.file_path}`)
    return head.join('\n') + '\n' + result.content
  }

  const documents = Array.isArray(result.documents) ? result.documents : []
  if (documents.length === 0) {
    return 'Wiki 文档清单为空（没有生成任何文档），不可读——不要给出空正面结论。'
  }
  const lines = [`Wiki 文档清单：${documents.length} 篇。`]
  if (typeof result.output_dir === 'string') lines.push(`输出目录：${result.output_dir}`)
  lines.push('文档：')
  for (const doc of documents.slice(0, 40)) lines.push(`- ${doc}`)
  if (documents.length > 40) lines.push(`…另有 ${documents.length - 40} 篇未列出。`)
  lines.push('用 doc 参数指定某篇可读正文。')
  return lines.join('\n')
}
