/**
 * Model-facing audit tool: a thin forwarder to the kernel.
 *
 * Everything interesting about an audit — the detectors, the graph, the report —
 * lives in the kernel and is reached through `backend.call`. This file only
 * shapes the result into something a model can read in one pass.
 *
 * The tool is declared through the kernel tool factory, so it inherits the one
 * rule that matters: an answer reaches the model only after it has passed a
 * content assertion. For the audit that means the kernel must have produced a
 * report, spilled a report to a file, or said plainly that it failed. An
 * answer with none of those is the silent-empty shape the kernel is measured to
 * produce, and it must not be read as "the audit ran and found nothing".
 *
 * This declaration lives in `declarations/` with its siblings so the registry
 * has exactly one place to look; `src/tools/audit.js` only re-exports it for
 * callers that still import the old path.
 */
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import {
  KNOWN_FALSE_POSITIVES,
  annotateKnownFalsePositives,
  renderKnownFalsePositiveBlock,
  scanKnownFalsePositives,
} from '../../report/known-false-positives.js'
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

/**
 * @param {object} options
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any>, available: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createAuditToolDefinition({ backend, projectRoot, timeoutMs = 600_000 }) {
  return createKernelTool(auditToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * The audit tool's declaration, in the shape the registry collects.
 *
 * @param {object} options
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any>, available: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function auditToolSpec({ backend, projectRoot, timeoutMs = 600_000 }) {
  return {
    name: 'coderef_audit',
    description: [
      '对项目做确定性静态审计：治理/Agent 安全/依赖/技术债/完整性/盲区/创新/垃圾文件/资源遗漏/精简/成熟度。',
      '结论来自静态分析，可复现；不调用模型，不做语义猜测。',
      '需要「这个项目现在健康吗 / 有没有结构问题」这类事实时调用它，而不是凭印象回答。耗时可能数十秒到数分钟。',
      '与 grep/read 的差别：grep 只找到「文件里有什么字符串」，read 只给你没判定过的原文；',
      '本工具返回的是按判定规则算出的结论与证据位置，两者不能互相替代——不要用 grep 冒充审计。',
      '即使上下文（含注入摘要）里已经有结论，也仍要调我取当次证据：注入只是提示，不是证据，复述它等于没查。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要审计的目录（相对项目根或绝对路径）。省略则审计项目根。',
        },
        strategy: {
          type: 'string',
          enum: ['auto', 'full', 'incr', 'no_change'],
          description: '审计策略。auto（默认）：有基线走增量，无基线才全量。'
            + 'full：强制全量重扫（慢，仅在基线损坏或首次建图时用）。'
            + 'incr：只算变更影响闭包。no_change：复用既有结论，不重扫（最快，实测 0.2 秒）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_audit',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      // CodeRabbit finding 6：schema 允许相对项目根的路径，但 client.js 的
      // existsSync/statSync 按 Node 进程 cwd 解析——cwd 与 projectRoot 不同时，
      // 合法的 `packages/core` 会被拒，或审计到无关目录。这里先按项目根解析。
      const raw = typeof args?.path === 'string' && args.path.length > 0
        ? args.path : ctx.projectRoot
      const root = typeof ctx.projectRoot === 'string' ? ctx.projectRoot : ''
      // strategy 显式透传：不给时内核按 auto（有基线即增量），避免每次都全量重扫。
      const strategy = typeof args?.strategy === 'string' && args.strategy.length > 0
        ? args.strategy : 'auto'
      return {
        project_path: raw && !isAbsolute(raw) && root ? resolve(root, raw) : raw,
        strategy,
        background: false,
      }
    },
    assert: assertAuditResult,
    render: (result) => [{ type: 'text', text: shape(result) }],
  }
}

/**
 * The content assertion for an audit answer.
 *
 * The kernel's answers are not uniform: a finished audit carries `report`, a
 * large one carries `file_path` and spills to disk, and a failed one carries
 * `error` or `status:'error'`. Anything else is the silent-empty shape — the
 * kernel said nothing about the audit at all — and it must not be shown to
 * the model as a completed audit.
 *
 * @param {any} result the kernel answer
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertAuditResult(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (result !== null && typeof result === 'object') {
    if (typeof result.report === 'string' && result.report.length > 0) {
      return { ok: true, summary: '审计完成，已返回报告' }
    }
    if (typeof result.file_path === 'string' && result.file_path.length > 0) {
      return { ok: true, summary: '审计完成，结果已落盘' }
    }
    if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
      return { ok: true, summary: '审计失败，内核已明确报错' }
    }
  }
  return {
    ok: false,
    reason: '内核返回既无 report 也无 file_path，也不是明确的 error，无法判断审计是否真的执行过',
  }
}

/**
 * The kernel answers with a report, or spills a large payload to a file and
 * returns its path. Both are useful; neither should be silently truncated.
 * @param {any} response
 * @returns {string}
 */
export function shape(response) {
  if (typeof response === 'string') return response
  if (response === null || typeof response !== 'object') return '审计未返回结果。'

  if (typeof response.report === 'string' && response.report.length > 0) {
    const head = response.status === 'completed' ? '' : `[${response.status ?? '?'}] `
    const spilled = typeof response.report_path === 'string' && response.report_path.length > 0
      ? response.report_path
      : (typeof response.file_path === 'string' && response.file_path.length > 0 ? response.file_path : '')
    // 原始条目一条不删；命中的已知误报规则就地标注。
    // 有落盘报告时先不附小节，等读完完整报告再合并成一份，避免重复两段清单。
    const annotation = annotateKnownFalsePositives(response.report, { summary: spilled.length === 0 })
    let text = `${head}${annotation.text}`
    if (spilled.length > 0) {
      let full = ''
      try {
        full = readFileSync(spilled, 'utf8')
      } catch {
        full = ''
      }
      const marks = full.length > 0 ? scanKnownFalsePositives(full) : annotation.marks
      if (marks.length > 0) {
        text += `\n\n完整报告已落盘：${spilled}（请用 read 工具查看；命中项按 known_false_positive 处理）`
        text += `\n\n${renderKnownFalsePositiveBlock(marks)}`
      }
    }
    return text
  }

  if (typeof response.file_path === 'string' && response.file_path.length > 0) {
    return [
      `结果较大（${response.chars ?? '?'} 字符），内核已落盘：`,
      response.file_path,
      '请用 read 工具读取该文件；不要凭记忆复述审计结论。',
      `已知误报规则（读到对应条目时按 known_false_positive 处理）：${Object.keys(KNOWN_FALSE_POSITIVES).join('、')}`,
    ].join('\n')
  }

  if (response.error) return `审计失败：${response.error}`
  return String(JSON.stringify(response)).slice(0, 2000)
}
