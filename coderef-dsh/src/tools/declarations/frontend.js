/**
 * `coderef_frontend`：前端静态审查（model-facing declaration）。
 *
 * 这个工具回答"前端代码里有哪些静态可查的问题"，回答完必须让模型记住一件事：
 * 它是**静态审查，不替代运行时验证**。它不开浏览器、不执行页面脚本、不做视觉
 * 回归；交互、渲染结果与真实运行时行为必须由浏览器 / E2E 另行验证。
 *
 * 内核的失败模式不是"报错"，而是**安全地什么都不说**：
 *   - 规则未命中 → `findings: []` + `summary.findings: 0`，这看起来像"前端没问题"；
 *   - 后台化 → `{status:'running', task_id}`，这不是审查结论；
 *   - 串台 → `tool` 回显成别的工具（例如 scan），结论无法归属。
 *
 * 所以断言看的是内容而不是"有没有抛异常"：状态、工具回显、findings 数组、
 * summary 计数自洽都要对上；零命中放行但写成"未命中，不等于无问题"的降级结论；
 * running 一律拒绝。渲染的每一份结论都带着"静态审查，不替代运行时验证"这行字。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

/** 内核支持的六类前端静态审查维度。 */
export const FRONTEND_CATEGORIES = Object.freeze([
  'a11y', 'semantics', 'perf', 'security', 'responsive', 'build',
])

/** 维度的中文名，用于把模型的调用意图对上内核枚举，并渲染成人话。 */
const CATEGORY_LABELS = Object.freeze({
  a11y: '无障碍',
  semantics: '语义化',
  perf: '性能',
  security: '前端安全',
  responsive: '响应式',
  build: '构建配置',
})

/** 静态审查不该继承全量审计的 600s 预算；早失败比晚失败好。 */
const TIMEOUT_CEILING_MS = 300_000

/**
 * @param {any} value
 * @returns {boolean}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * running / 只有 task_id 的返回是进度，不是结论。
 * @param {any} result
 * @returns {boolean}
 */
function looksRunning(result) {
  return result.status === 'running'
    || (typeof result.task_id === 'string' && result.task_id.length > 0
      && !['completed', 'ok', 'error'].includes(result.status))
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function createFrontendToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(frontendToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * 前端静态审查工具的声明：映射参数 → 调内核 → 内容断言 → 渲染，共四道闸。
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function frontendToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_frontend',
    description: [
      '用户说「审查一下前端代码」「检查这个页面有没有无障碍 / 性能 / 安全问题」「提交前做一次前端静态检查」时调用本工具。',
      '前端静态审查：对 HTML / CSS / JS / TS / 组件模板做静态规则检查，覆盖',
      'a11y（无障碍）/ semantics（语义化）/ perf（性能）/ security（前端安全）/ responsive（响应式）/ build（构建配置），',
      '逐条给出 file:line、级别与修复建议。',
      '本工具是静态审查，不替代运行时验证：不启动浏览器、不执行页面脚本、不做视觉回归；',
      '交互、渲染结果与真实运行时行为必须由浏览器 / E2E 另行验证。',
      '0 条发现只表示静态规则未命中，不等于页面没有问题；发现是规则线索，不自动等同已确认缺陷。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要审查的目录（相对项目根或绝对路径）。省略则审查项目根。',
        },
        categories: {
          type: 'array',
          items: { type: 'string', enum: [...FRONTEND_CATEGORIES] },
          description: '只跑指定的审查维度子集（省略则全部）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_frontend',
    timeoutMs: Math.min(timeoutMs ?? TIMEOUT_CEILING_MS, TIMEOUT_CEILING_MS),
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      // HEAVY 类工具默认后台化，只回 task_id + running；必须强制同步拿终态。
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        background: false,
      }
      if (args?.categories !== undefined) {
        if (!Array.isArray(args.categories) || args.categories.length === 0
          || !args.categories.every(c => typeof c === 'string' && FRONTEND_CATEGORIES.includes(c))) {
          throw new Error(`categories 非法：只支持 ${FRONTEND_CATEGORIES.join(' / ')}`)
        }
        mapped.categories = [...args.categories]
      }
      return mapped
    },
    assert: assertFrontend,
    render: result => [{ type: 'text', text: shapeFrontend(result) }],
  }
}

/**
 * 内容断言：状态 / 工具回显 / 计数自洽都要对上；零命中是降级结论，running 不是结论。
 *
 * @param {any} result 内核返回体
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertFrontend(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断前端静态审查是否真的跑过' }
  }
  if (looksRunning(result)) {
    return { ok: false, reason: '内核返回 running/task_id，审查尚未产出；running 是进度不是结论' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `前端静态审查未执行：${result.error ?? '内核报错'}` }
  }
  // Real kernel (handlers_misc.py:347 + frontend_inspector.py:577):
  // { buttons, menu_tree, findings, summary(str), partial } — no status/tool.
  // If a backend does include status, a non-terminal one is still refused.
  if (result.status !== undefined && result.status !== 'completed') {
    return { ok: false, reason: `审查未完成（status=${JSON.stringify(result.status)}），没有可交付的静态审查结论` }
  }
  if (typeof result.tool === 'string' && result.tool !== 'coderef_frontend') {
    return { ok: false, reason: `返回体 tool=${result.tool} 不是 coderef_frontend，结论串台` }
  }
  if (!Array.isArray(result.findings)) {
    return { ok: false, reason: '返回体缺少 findings 数组，无法得到前端审查发现' }
  }
  if (typeof result.summary !== 'string' || result.summary.trim().length === 0) {
    return { ok: false, reason: '返回体缺少 summary 文本，无法给出人话结论' }
  }
  for (const [index, finding] of result.findings.entries()) {
    if (!isObject(finding)) return { ok: false, reason: `第 ${index + 1} 条发现不是对象` }
    if (typeof finding.title !== 'string' || finding.title.trim().length === 0) {
      return { ok: false, reason: `第 ${index + 1} 条发现缺少 title，无法说明问题` }
    }
    if (finding.category !== undefined
      && (typeof finding.category !== 'string' || !FRONTEND_CATEGORIES.includes(finding.category))) {
      return { ok: false, reason: `第 ${index + 1} 条发现的 category=${JSON.stringify(finding.category)} 不在支持清单内` }
    }
  }

  if (result.findings.length === 0) {
    return {
      ok: true,
      summary: '前端静态审查零命中（静态规则未命中，不等于页面无问题；且静态审查不替代运行时验证）',
    }
  }
  return {
    ok: true,
    summary: `前端静态审查 ${result.findings.length} 条线索——静态审查，不替代运行时验证`,
  }
}

/**
 * 渲染：人话 + 明细 + 不可越界的声明。
 * @param {any} result
 * @returns {string}
 */
export function shapeFrontend(result) {
  if (!isObject(result)) return '前端静态审查未返回结果。'
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return `前端静态审查未执行：${result.error ?? '未知错误'}。本次没有得到任何审查结论。`
  }
  if (result.status === 'running') {
    return '前端静态审查仍在运行（running），这是进度不是结论；请等终态后再读。'
  }

  const summaryText = typeof result.summary === 'string' ? result.summary : ''
  const findings = Array.isArray(result.findings) ? result.findings : []
  const lines = [
    `前端静态审查：${findings.length} 条线索。`,
    ...(summaryText.length > 0 ? [summaryText] : []),
    '【静态审查，不替代运行时验证：不启动浏览器、不执行页面脚本、不做视觉回归；交互与渲染需浏览器 / E2E 另行验证。】',
  ]

  if (findings.length === 0) {
    lines.push('')
    lines.push('静态规则零命中——这不等于页面没有问题，只说明本次静态规则没有发现线索。')
  } else {
    lines.push('')
    for (const [index, finding] of findings.slice(0, 50).entries()) {
      const category = typeof finding?.category === 'string'
        ? `${finding.category}（${CATEGORY_LABELS[finding.category] ?? finding.category}）` : '未分类'
      const where = typeof finding?.file === 'string'
        ? `${finding.file}${Number.isInteger(finding?.line) ? `:${finding.line}` : ''}` : ''
      lines.push(`#${index + 1} [${finding?.tier ?? finding?.severity ?? '?'}] [${category}] ${finding?.title ?? '未命名发现'}${where ? ` · ${where}` : ''}`)
      if (typeof finding?.suggestion === 'string' && finding.suggestion.length > 0) {
        lines.push(`   建议：${finding.suggestion}`)
      }
    }
    if (findings.length > 50) lines.push(`…另有 ${findings.length - 50} 条发现未列出`)
  }

  lines.push('')
  lines.push('提示：以上是静态规则线索，不是已确认缺陷；静态审查，不替代运行时验证。')
  return lines.join('\n')
}
