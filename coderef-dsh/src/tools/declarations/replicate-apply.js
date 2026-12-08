/**
 * coderef_replicate_apply — 复刻落地工具面（阶段十三 M1）。
 *
 * 把已固化资产的 template_code 骨架与 patch_suggestion / migration_guide 说明
 * 写入目标项目的落地目录，并生成 manifest。诚实话护栏：只落地确定性可给的内容，
 * 不自动接入目标源码；默认不覆盖同名文件（冲突如实标注）。
 * buildArgs 特别拦截字符串型的 overwrite（内核要求真布尔，否则会在后台才报错）。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

const NAME = 'coderef_replicate_apply'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 参数映射 + 非法值闸门。
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string) }} ctx
 */
export function buildReplicateApplyArgs(args, ctx) {
  if (typeof args?.canonical !== 'string' || args.canonical.trim().length === 0) {
    throw new TypeError(`${NAME}: canonical 必须是非空字符串（要落地的已固化资产，支持别名）`)
  }
  for (const key of ['target', 'filename']) {
    const value = args?.[key]
    if (value !== undefined && value !== null && (
      typeof value !== 'string' || value.trim().length === 0
    )) {
      throw new TypeError(`${NAME}: ${key} 必须是非空字符串`)
    }
  }
  const overwrite = args?.overwrite
  if (overwrite !== undefined && overwrite !== null && typeof overwrite !== 'boolean') {
    // 内核会把 "false" / "0" 用 bool() 误判为 True，所以在这一层先挡住。
    throw new TypeError(`${NAME}: overwrite 必须是真正的布尔值 true / false，收到 ${JSON.stringify(overwrite)}（${typeof overwrite}）`)
  }
  const mapped = {
    project_path: ctx?.projectRoot,
    canonical: args.canonical,
    target: typeof args?.target === 'string' ? args.target : '',
    filename: typeof args?.filename === 'string' ? args.filename : '',
    overwrite: typeof overwrite === 'boolean' ? overwrite : false,
    background: false,
  }
  return mapped
}

/**
 * 终态断言：running 拒绝；冲突是诚实终态（ok:false + conflicts），仍可渲染。
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertReplicateApply(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: `${NAME}: 内核返回的不是结构化对象，无法判断复刻落地是否执行` }
  }
  if (result.status === 'running' || (typeof result.task_id === 'string' && result.status === undefined)) {
    return { ok: false, reason: `${NAME}: 复刻落地仍在后台运行（task_id=${String(result.task_id)}），尚未产出终态` }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `复刻落地未执行：${String(result.error ?? '内核报错')}` }
  }
  if (result.ok === false) {
    const why = typeof result.message === 'string' ? result.message
      : (typeof result.error === 'string' ? result.error : '')
    if (why.length === 0 && !Array.isArray(result.conflicts)) {
      return { ok: false, reason: `${NAME}: 内核报告失败却没有说明原因` }
    }
    return { ok: true, summary: why.length > 0 ? `落地未成立：${why}` : '落地未成立：存在文件冲突' }
  }
  if (result.ok !== true) return { ok: false, reason: `${NAME}: 返回体缺少明确的 ok 结论字段` }

  if (!Array.isArray(result.written) || !Array.isArray(result.conflicts)) {
    return { ok: false, reason: `${NAME}: 返回体缺少 written / conflicts 数组，无法核对落地清单` }
  }
  if (typeof result.written_count !== 'number' || typeof result.conflict_count !== 'number') {
    return { ok: false, reason: `${NAME}: 返回体缺少 written_count / conflict_count，无法交叉核对落地条数` }
  }
  if (result.written_count !== result.written.length || result.conflict_count !== result.conflicts.length) {
    return {
      ok: false,
      reason: `${NAME}: 落地计数不一致（written_count=${result.written_count}/${result.written.length}，`
        + `conflict_count=${result.conflict_count}/${result.conflicts.length}）`,
    }
  }
  if (typeof result.manifest_file !== 'string' || result.manifest_file.length === 0) {
    return { ok: false, reason: `${NAME}: 返回体缺少 manifest_file，无法确认落地清单已生成` }
  }
  return {
    ok: true,
    summary: `落地 ${result.written_count} 个文件到 ${String(result.target_dir ?? '?')}，冲突 ${result.conflict_count} 个`,
  }
}

/**
 * 人话渲染：写了什么、冲突了什么、哪些内容待补全，并说明"未自动接入源码"。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderReplicateApply(result) {
  if (!isObject(result)) return [{ type: 'text', text: '复刻落地未返回结构化结果。' }]
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return [{ type: 'text', text: `复刻落地未执行：${String(result.error ?? '内核报错')}。` }]
  }
  if (result.ok === false) {
    const why = typeof result.message === 'string' ? result.message : String(result.summary ?? '内核未说明原因')
    const lines = [`落地未成立：${why}`]
    // 内核用 ok:false 表达"有文件冲突"，冲突清单必须如实展示，不能只给一句结论。
    const conflicts = Array.isArray(result.conflicts) ? result.conflicts : []
    if (conflicts.length > 0) {
      lines.push('冲突（未覆盖）：')
      for (const item of conflicts.slice(0, 30)) {
        lines.push(`- ${String(item?.path ?? item?.file ?? item?.filename ?? '?')}`)
      }
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }
  const written = Array.isArray(result.written) ? result.written : []
  const conflicts = Array.isArray(result.conflicts) ? result.conflicts : []
  const missing = Array.isArray(result.missing_optional) ? result.missing_optional : []
  const lines = [`复刻落地：资产「${String(result.canonical ?? '?')}」→ ${String(result.target_dir ?? '?')}。`]
  lines.push(`写入 ${written.length} 个文件，冲突 ${conflicts.length} 个；清单：${String(result.manifest_file ?? '?')}。`)
  if (written.length > 0) {
    lines.push('')
    lines.push('已写入：')
    for (const item of written.slice(0, 30)) {
      lines.push(`- ${String(item?.path ?? item?.file ?? item?.filename ?? '?')}`)
    }
  }
  if (conflicts.length > 0) {
    lines.push('')
    lines.push('冲突（未覆盖）：')
    for (const item of conflicts.slice(0, 30)) {
      lines.push(`- ${String(item?.path ?? item?.file ?? item?.filename ?? '?')}`)
    }
  }
  if (missing.length > 0) lines.push(`待补全：${missing.join('、')}（资产未提供，未编造内容）。`)
  lines.push('')
  lines.push('注：只落地骨架与说明文档，未自动接入目标源码；是否采用由人决定。')
  return [{ type: 'text', text: lines.join('\n') }]
}

export function replicateApplyToolSpec({ backend, projectRoot, timeoutMs = 300_000 } = {}) {
  return {
    name: NAME,
    description: [
      '用户说「把复刻指引真正落到目标项目」「生成可复制的模板文件和落地清单」「把资产的骨架拷过去」时调用本工具。',
      '复刻落地：把已固化资产的 template_code 骨架与 patch_suggestion / migration_guide 说明',
      '写入目标项目的 coderef-replicate-apply 目录，并生成落地 manifest。',
      '只落地确定性可给的内容，不自动接入源码；默认不覆盖同名文件（冲突如实标注，overwrite=true 才覆盖）；',
      'template_code 缺失会明确标注待补全，不编造。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        canonical: { type: 'string', description: '要落地的已固化资产 canonical（或别名）。' },
        target: { type: 'string', description: '目标项目路径（默认 = 当前项目根）。' },
        filename: { type: 'string', description: '落地文件名（含子路径；默认取 template_code 标题或 replicate_template.py）。' },
        overwrite: { type: 'boolean', description: '是否允许覆盖已存在的同名文件（默认 false，冲突时如实标注）。' },
      },
      required: ['canonical'],
      additionalProperties: false,
    },
    kernelTool: NAME,
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: buildReplicateApplyArgs,
    assert: assertReplicateApply,
    render: renderReplicateApply,
  }
}

export function createReplicateApplyToolDefinition(options) {
  return createKernelTool(replicateApplyToolSpec(options)).definition
}
