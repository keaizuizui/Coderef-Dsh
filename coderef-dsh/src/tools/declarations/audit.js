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
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import {
  KNOWN_FALSE_POSITIVES,
  annotateKnownFalsePositives,
  isKnownFalsePositiveRule,
  renderKnownFalsePositiveBlock,
  scanKnownFalsePositives,
} from '../../report/known-false-positives.js'
import { createFpMatcher } from '../../report/fp-store.js'
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'
import { SEVERITY_ORDER, severityRank } from '../../report/severity.js'
import { unwrapSpill } from './spill.js'

/** 默认每页条数；上限保证单次返回不会重新变成一整包。 */
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100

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
      '默认只回聚合摘要（按严重级别/规则计数 + 报告与明细路径 + 分页方法），不把整份 findings 塞进上下文；',
      '要看明细时用 detail=findings 配合 severity/rule/page/page_size 分页读取。',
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
        detail: {
          type: 'string',
          enum: ['summary', 'findings'],
          description: '默认 summary：只回聚合计数、规则 Top、产物路径与分页方法；findings：按 severity/rule 分页读明细。',
        },
        severity: {
          type: 'string',
          enum: ['blocker', 'critical', 'high', 'medium', 'low', 'info'],
          description: 'detail=findings 时按原始严重级别过滤（blocker/critical/high/medium/low/info）。',
        },
        rule: {
          type: 'string',
          description: 'detail=findings 时按规则标识过滤（如 AGENT-SEC-SECRET、IRON-SEC-02；支持包含匹配）。',
        },
        page: {
          type: 'integer',
          minimum: 1,
          description: 'detail=findings 时的页码，从 1 开始。',
        },
        page_size: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_PAGE_SIZE,
          description: `detail=findings 时每页条数（默认 ${DEFAULT_PAGE_SIZE}，最大 ${MAX_PAGE_SIZE}）。`,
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
      // detail=findings 是“读已有明细”，用 no_change 复用产物，绝不为了翻页重扫。
      const detail = args?.detail === 'findings'
      const strategy = detail
        ? 'no_change'
        : (typeof args?.strategy === 'string' && args.strategy.length > 0 ? args.strategy : 'auto')
      return {
        project_path: raw && !isAbsolute(raw) && root ? resolve(root, raw) : raw,
        strategy,
        background: false,
      }
    },
    assert: assertAuditResult,
    render: (result, args) => [{
      type: 'text',
      text: shape(result, args, typeof projectRoot === 'function' ? projectRoot() : projectRoot),
    }],
  }
}

/**
 * The content assertion for an audit answer.
 *
 * The kernel's answers are not uniform: a finished audit carries `report`, a
 * large one carries `file_path` and spills to disk, a gate refusal carries
 * `status:'blocked'` plus the reason in `envelope.blocked_by`, and a failed one
 * carries `error` or `status:'error'`. Anything else is the silent-empty shape —
 * the kernel said nothing about the audit at all — and it must not be shown to
 * the model as a completed audit.
 *
 * 先解包再判：协议层 spill 信封里没有 status/report，只有 file_path；不先解包
 * 时 blocked 的真实原因（`blocked_by[].human`）会被整体丢掉，只剩一句
 * 「既无 report 也无 file_path」。
 *
 * @param {any} result the kernel answer
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertAuditResult(result) {
  const payload = unwrapAuditSpill(result)
  if (payload !== null) result = payload
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (result !== null && typeof result === 'object') {
    // blocked 是内核的明确拒绝（前置闸门），不是「结果较大已落盘」：
    // 原样透传闸门原因与 consumer 动作，按失败处理，绝不渲染成审计结论。
    if (result.status === 'blocked') {
      return { ok: false, reason: blockedReasonText(result) }
    }
    if (typeof result.report === 'string' && result.report.length > 0) {
      return { ok: true, summary: '审计完成，已返回报告' }
    }
    if (typeof result.report_path === 'string' && result.report_path.length > 0) {
      return { ok: true, summary: '审计完成，报告已落盘' }
    }
    if (isObject(result.summary) && typeof result.summary.findings === 'number') {
      return { ok: true, summary: `审计完成，共 ${result.summary.findings} 条发现` }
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
 * blocked 返回体 → 一句完整的人话原因（闸门 + 内核原文 + consumer 动作）。
 *
 * 字段来源与内核 `preconditions.blocked_result()` 一致：
 * `envelope.blocked_by[].human` / `reason` / `owner_actions.consumer`。
 *
 * @param {any} response 内核 blocked 返回体
 * @returns {string}
 */
export function blockedReasonText(response) {
  const envelope = isObject(response?.envelope) ? response.envelope : {}
  const blockedBy = Array.isArray(envelope.blocked_by) ? envelope.blocked_by : []
  const humans = []
  for (const item of blockedBy) {
    const human = typeof item?.human === 'string' && item.human.trim().length > 0 ? item.human.trim() : ''
    if (human.length > 0 && !humans.includes(human)) humans.push(human)
  }
  const flatReason = typeof response?.reason === 'string' && response.reason.trim().length > 0
    ? response.reason.trim() : ''
  if (humans.length === 0 && flatReason.length > 0) humans.push(flatReason)
  const gateIds = blockedBy
    .map(item => (typeof item?.id === 'string' && item.id.length > 0 ? item.id : ''))
    .filter(id => id.length > 0)
  const gate = typeof response?.gate === 'string' && response.gate.length > 0
    ? response.gate
    : gateIds.join('/')
  // 与 `shape()` 共用同一个状态判定，说明这是内核拒绝执行而不是工具故障。
  const reason = humans.length > 0 ? humans.join('；') : '内核未说明未执行原因'
  const actions = consumerActionsOf(response)
  return `内核拒绝执行（status=blocked${gate.length > 0 ? `，闸门 ${gate}` : ''}）：${reason}`
    + (actions.length > 0 ? `；下一步：${actions.map(action => `先执行 ${action}`).join('；')}` : '')
    + '。这不是工具故障，也不是 0 条发现；补齐前置动作后重试。'
}

/** blocked 信封里要求 consumer 执行的动作（信封优先，兼容顶层同名结构）。 */
function consumerActionsOf(response) {
  const actions = []
  for (const set of [response?.envelope?.owner_actions, response?.owner_actions]) {
    const list = isObject(set) && Array.isArray(set.consumer) ? set.consumer : []
    for (const action of list) {
      if (typeof action === 'string' && action.length > 0 && !actions.includes(action)) actions.push(action)
    }
  }
  return actions
}

/**
 * The kernel answers with a report, or spills a large payload to a file and
 * returns its path. Both are useful; neither should be silently truncated.
 * @param {any} response
 * @param {any} [args]
 * @param {string} [projectRoot]
 * @returns {string}
 */
export function shape(response, args = {}, projectRoot = '') {
  if (typeof response === 'string') return response
  if (response === null || typeof response !== 'object') return '审计未返回结果。'

  // 误报登记（项目内唯一真源）：读失败要在输出里明说，不能悄悄按「没有误报」处理。
  const fp = fpContext(projectRoot)

  // 返回体整体被协议层 spill 时，summary/report/report_path 都在 file_path 里；
  // 不读回来就只能对着一句“结果较大”报 ?，等于把可行动信息丢在磁盘上。
  const payload = unwrapAuditSpill(response)
  if (payload !== null) response = payload

  // blocked 是内核前置闸门的明确拒绝：没有报告、没有落盘，
  // 不能走「结果较大已落盘」那条分支（那是与事实相反的渲染）。
  if (response.status === 'blocked') return shapeBlocked(response)

  if (response.status === 'error' || (typeof response.error === 'string' && response.error.length > 0)) {
    return `审计失败：${response.error ?? '内核未说明原因'}`
  }

  if (args?.detail === 'findings') return shapeFindingsPage(response, args, projectRoot, fp)

  // 没有 summary、也没有可读的明细文件时退回「报告正文」：这是已知误报原地
  // 标注的唯一呈现位置，默认改摘要不能让这条链路消失。
  if (!isObject(response.summary) && findingsFileFor(response, projectRoot) === null) {
    return shapeReportBody(response, fp)
  }
  return shapeAuditSummary(response, projectRoot, fp)
}

/**
 * blocked 分支：内核没有执行审计，因此没有报告可评。
 *
 * 原因原样取自内核 `envelope.blocked_by[].human` / `reason`，并给出
 * `owner_actions.consumer` 的下一步；同时说清「不是落盘结果」，
 * 避免模型把「先 recover 再重试」误读成「去读一个不存在的落盘文件」。
 *
 * @param {any} response 内核 blocked 返回体
 * @returns {string}
 */
export function shapeBlocked(response) {
  const envelope = isObject(response?.envelope) ? response.envelope : {}
  const blockedBy = Array.isArray(envelope.blocked_by) ? envelope.blocked_by : []
  const lines = ['审计未执行（内核前置闸门 blocked）：本次无报告，不可评。']
  for (const item of blockedBy) {
    const human = typeof item?.human === 'string' && item.human.trim().length > 0 ? item.human.trim() : ''
    if (human.length === 0) continue
    const gate = typeof item?.id === 'string' && item.id.length > 0 ? `（${item.id}）` : ''
    lines.push(`- 被阻塞${gate}：${human}`)
  }
  if (blockedBy.length === 0 && typeof response?.reason === 'string' && response.reason.length > 0) {
    lines.push(`- 原因：${response.reason}`)
  }
  const actions = consumerActionsOf(response)
  if (actions.length > 0) {
    lines.push(`下一步（consumer）：${actions.map(action => `先执行 ${action}`).join('；')}`)
  }
  const guardrails = Array.isArray(envelope.guardrails)
    ? envelope.guardrails.filter(text => typeof text === 'string' && text.length > 0)
    : []
  for (const guardrail of guardrails) lines.push(`注意：${guardrail}`)
  lines.push('这不是落盘结果：内核没有执行审计，也没有可读报告；补齐上面的前置动作后重试 coderef_audit。')
  return lines.join('\n')
}

/**
 * 读项目误报登记；没有项目根（单元测试/裸调用）时不读盘，也不报错。
 *
 * @param {string} projectRoot
 * @returns {{ matcher: any | null, error: string }}
 */
function fpContext(projectRoot) {
  const root = typeof projectRoot === 'string' ? projectRoot : ''
  if (root.length === 0) return { matcher: null, error: '' }
  try {
    return { matcher: createFpMatcher({ root }), error: '' }
  } catch (error) {
    return { matcher: null, error: String(error?.message ?? error) }
  }
}

const FP_ERROR_PREFIX = '误报登记读不回来'

/** 项目登记里能按规则 ID 标注的条目（rule / file 粒度）。 */
function ruleLevelEntries(fp) {
  const active = Array.isArray(fp?.matcher?.active) ? fp.matcher.active : []
  return active
    .filter(entry => typeof entry?.rule_id === 'string' && entry.rule_id.length > 0 && entry.kind !== 'occurrence')
    .map(entry => ({ rule_id: entry.rule_id, reason: entry.reason }))
}

/** 登记读取失败的显式说明；正常时返回空串（不给正常报告加噪音）。 */
function fpErrorNote(fp) {
  return fp?.error ? `\n\n${FP_ERROR_PREFIX}（${fp.error}）：本次没有应用任何误报过滤，已登记条目暂时不可见。` : ''
}

/** 已知误报规则清单：种子 + 项目登记（规则级），去重后给模型一个可读清单。 */
function knownRuleIds(fp) {
  const ids = new Set(Object.keys(KNOWN_FALSE_POSITIVES))
  for (const entry of ruleLevelEntries(fp)) ids.add(entry.rule_id)
  return [...ids]
}

/**
 * 报告正文分支：保留原始条目并就地标注已知误报，落盘时只给路径与规则清单。
 * @param {any} response
 * @param {{ matcher: any | null, error: string }} [fp]
 * @returns {string}
 */
export function shapeReportBody(response, fp = { matcher: null, error: '' }) {
  const extraRules = ruleLevelEntries(fp)
  if (typeof response.report !== 'string' || response.report.length === 0) {
    // 没有报告就是不可评：旧文案「结果较大（? 字符），内核已落盘 … 请用 read」
    // 在 blocked / 空壳返回上都是假事实，会把模型引去读一个不存在的文件。
    // 认 unwrapAuditSpill 带出的 spill_file_path / spill_chars（直接传原始信封时
    // 退回 file_path / chars），只作为事实说明，不要求模型去解析原始落盘文件。
    const spillPath = typeof response.spill_file_path === 'string' && response.spill_file_path.length > 0
      ? response.spill_file_path
      : (typeof response.file_path === 'string' && response.file_path.length > 0 ? response.file_path : '')
    const spillChars = Number.isFinite(response.spill_chars) ? response.spill_chars
      : (Number.isFinite(response.chars) ? response.chars : null)
    const lines = ['本次无报告，不可评：内核返回体里没有 report，读回的载荷里也没有报告。']
    if (spillPath.length > 0) {
      lines.push(`内核返回体整体落盘：${spillPath}${spillChars !== null ? `（${spillChars} 字符）` : ''}`
        + '；声明层没有从中取到报告，不把它当审计结论。')
    }
    lines.push(`已知误报规则（读到对应条目时按 known_false_positive 处理）：${knownRuleIds(fp).join('、')}`)
    lines.push('若内核给出了 blocked/错误原因，先补齐前置动作再重试；不要凭记忆复述审计结论。')
    return lines.join('\n') + fpErrorNote(fp)
  }

  const head = response.status === 'completed' ? '' : `[${response.status ?? '?'}] `
  const spilled = typeof response.report_path === 'string' && response.report_path.length > 0
    ? response.report_path
    : (typeof response.file_path === 'string' && response.file_path.length > 0 ? response.file_path : '')
  // 原始条目一条不删；命中的已知误报规则就地标注。
  // 有落盘报告时先不附小节，等读完完整报告再合并成一份，避免重复两段清单。
  const annotation = annotateKnownFalsePositives(response.report, { summary: spilled.length === 0, extraRules })
  let text = `${head}${annotation.text}`
  if (spilled.length > 0) {
    let full = ''
    try {
      full = readFileSync(spilled, 'utf8')
    } catch {
      full = ''
    }
    const marks = full.length > 0 ? scanKnownFalsePositives(full, { extraRules }) : annotation.marks
    if (marks.length > 0) {
      text += `\n\n完整报告已落盘：${spilled}（请用 read 工具查看；命中项按 known_false_positive 处理）`
      text += `\n\n${renderKnownFalsePositiveBlock(marks)}`
    }
  }
  return `${text}${fpErrorNote(fp)}`
}

/**
 * 默认摘要：只给计数、规则 Top、产物路径和分页方法。
 *
 * 内核的 summary 按检测器 tier 聚合（high/medium/low），findings JSON 则是逐条
 * 原始 severity（blocker/critical/high/medium/low/info）。两者不是同一口径，
 * 这里并排写出并标注，避免模型/用户各信一套。
 *
 * @param {any} response
 * @param {string} projectRoot
 * @param {{ matcher: any | null, error: string }} [fp]
 * @returns {string}
 */
export function shapeAuditSummary(response, projectRoot = '', fp = { matcher: null, error: '' }) {
  const summary = isObject(response.summary) ? response.summary : {}
  const located = locateFindings(response, projectRoot)
  const findingsPath = located.path
  const findings = readFindings(findingsPath)
  const lines = []
  // 已知误报要从内核 summary 的 tier 汇总里扣掉（critical/blocker 并入 high）。
  const fpTier = { high: 0, medium: 0, low: 0 }
  let fpTotal = 0

  const total = Number.isFinite(summary.findings) ? summary.findings
    : (findings === null ? '?' : findings.length)
  // 已知误报单独计数：明细一条不删（detail=findings 仍会返回并标注），
  // 但默认摘要的级别/规则统计与高危汇总不再把它们算进去。
  // 首行同时给出「可行动 / 已知误报」拆分：否则读的人要先翻明细才知道多少是噪声。
  let fpFindings = null
  let actionable = null
  if (findings !== null) {
    const extraRuleIds = new Set(
      ruleLevelEntries(fp).map(entry => String(entry.rule_id).toUpperCase()))
    const isKnownFp = finding => {
      const rule = ruleOf(finding)
      if (isKnownFalsePositiveRule(rule) || extraRuleIds.has(rule.toUpperCase())) return true
      return matchSafe(fp.matcher, 'match', finding) !== null
    }
    fpFindings = findings.filter(isKnownFp)
    actionable = findings.filter(finding => !isKnownFp(finding))
  }
  // 仅有内核 summary 而读不到明细时，拆分无从计算，宁可只报总数也不编数。
  const breakdown = findings === null
    ? ''
    : `（可行动 ${actionable.length} + 已知误报 ${fpFindings.length}）`
  lines.push(
    `审计完成：${summary.total_files ?? '?'} 个文件 / ${summary.total_lines ?? '?'} 行；`
    + `共 ${total} 条发现${breakdown}。`,
  )

  if (findings !== null) {
    const fpByRule = countBy(fpFindings, ruleOf)
    const fpBySeverity = countBy(fpFindings, severityOf)
    fpTotal = fpFindings.length
    fpTier.high = (fpBySeverity.blocker ?? 0) + (fpBySeverity.critical ?? 0)
      + (fpBySeverity.high ?? 0)
    fpTier.medium = fpBySeverity.medium ?? 0
    fpTier.low = fpBySeverity.low ?? 0
    const fpNote = fpFindings.length > 0 ? `，已剔除已知误报 ${fpFindings.length} 条` : ''
    const bySeverity = countBy(actionable, severityOf)
    lines.push(
      `按严重级别（findings.severity，逐条原始级别${fpNote}）：`
      + SEVERITY_ORDER.filter(level => bySeverity[level] > 0)
        .map(level => `${level} ${bySeverity[level]}`).join(' · '),
    )
    if (fpFindings.length > 0) {
      const parts = Object.entries(fpByRule)
        .sort((a, b) => b[1] - a[1])
        .map(([rule, count]) => `${rule} ${count}`)
      const levels = SEVERITY_ORDER.filter(level => fpBySeverity[level] > 0)
        .map(level => `${level} ${fpBySeverity[level]}`)
      lines.push('已知误报（单独计数，不计入上面的级别与高危汇总；明细保留并标注）：'
        + `${parts.join(' · ')}${levels.length > 0 ? `（${levels.join(' · ')}）` : ''}`)
    }
    const byRule = countBy(actionable, ruleOf)
    const topRules = Object.entries(byRule).sort((a, b) => b[1] - a[1]).slice(0, 12)
    if (topRules.length > 0) {
      lines.push(`规则 Top ${topRules.length}：${topRules.map(([rule, count]) => `${rule} ${count}`).join(' · ')}`)
    }
  }

  const tierHigh = Number.isFinite(summary.high) ? Math.max(0, summary.high - fpTier.high) : summary.high
  const tierMedium = Number.isFinite(summary.medium) ? Math.max(0, summary.medium - fpTier.medium) : summary.medium
  const tierLow = Number.isFinite(summary.low) ? Math.max(0, summary.low - fpTier.low) : summary.low
  const tier = [
    Number.isFinite(tierHigh) ? `high ${tierHigh}` : '',
    Number.isFinite(tierMedium) ? `medium ${tierMedium}` : '',
    Number.isFinite(tierLow) ? `low ${tierLow}` : '',
  ].filter(Boolean)
  const tierFpNote = fpTotal > 0 ? `，已扣除已知误报 ${fpTotal} 条` : ''
  if (tier.length > 0) {
    lines.push(`按检测器 tier（审计 summary，聚合分级${tierFpNote}）：${tier.join(' · ')}`)
  }
  if (findings !== null && tier.length > 0) {
    lines.push('口径：tier 是检测器聚合分级（critical/blocker 可能并入 high），severity 是逐条原始级别；汇报时请注明用哪一套。')
  }

  const reportPath = typeof response.report_path === 'string' && response.report_path.length > 0
    ? response.report_path
    : (typeof response.file_path === 'string' ? response.file_path : '')
  const spilled = reportPath.length > 0 && (typeof response.report_path !== 'string' || response.report_path.length === 0)
  lines.push(`报告${spilled ? '（已落盘）' : ''}：`
    + (reportPath.length > 0 ? reportPath : '（内核未返回报告路径）')
    + (spilled && Number.isFinite(response.chars) ? `（${response.chars} 字符）` : ''))
  if (spilled) lines.push('报告较大已落盘，请用 read 查看；不要凭记忆复述审计结论。')
  if (typeof response.spill_file_path === 'string' && response.spill_file_path.length > 0) {
    lines.push(`内核返回体整体落盘：${response.spill_file_path}`
      + (Number.isFinite(response.spill_chars) ? `（${response.spill_chars} 字符）` : '')
      + '；以上是读回后的摘要，未载入上下文。')
  }
  lines.push(findingsPath === null
    ? `明细：本次审计没有定位到明细文件（${located.reason}）`
    : `明细：${findingsPath}${located.mtimeMs !== null ? `（写入时间 ${formatStamp(located.mtimeMs)}）` : ''}`)

  if (findingsPath !== null) {
    lines.push('取明细（不会重扫，按页读取）：')
    lines.push('  coderef_audit {"detail":"findings","severity":"blocker","page":1,"page_size":20}')
    lines.push('  coderef_audit {"detail":"findings","rule":"AGENT-SEC-SECRET","page":1}')
    lines.push(`分页：page_size 默认 ${DEFAULT_PAGE_SIZE}、最大 ${MAX_PAGE_SIZE}；返回会给出 total/page/pages。`)
  }
  lines.push('报告正文与 findings 明细未载入上下文；需要时按上面的方式分页取。')

  // 已知误报口径：摘要不内联报告，但模型仍要知道哪些规则在本项目里是误报。
  const marks = scanKnownFalsePositives(reportTextOf(response), { extraRules: ruleLevelEntries(fp) })
  if (marks.length > 0) lines.push('', renderKnownFalsePositiveBlock(marks))
  if (fp.error) lines.push('', `${FP_ERROR_PREFIX}（${fp.error}）：本次没有应用任何误报过滤，已登记条目暂时不可见。`)
  return lines.join('\n')
}

/** 报告正文：内存里有就用内存，否则读落盘文件；读不到按空处理。 */
function reportTextOf(response) {
  if (typeof response?.report === 'string' && response.report.length > 0) return response.report
  const file = typeof response?.report_path === 'string' && response.report_path.length > 0
    ? response.report_path : ''
  if (file.length === 0) return ''
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 协议层 spill 信封 → 真实返回体（只解一层，读不回来返回 null）。
 *
 * 只处理“整个返回体被落盘”这一种：本身已有 report/summary 的返回体不碰，
 * 避免把审计报告里的 file_path 字段误当成信封。
 *
 * @param {any} response
 * @returns {any | null}
 */
function unwrapAuditSpill(response) {
  if (typeof response?.file_path !== 'string' || response.file_path.length === 0) return null
  // 已经解过包（载荷上带 spill_file_path）：不再解第二次，避免把报告自身的
  // file_path 误当成另一层信封。
  if (typeof response.spill_file_path === 'string' && response.spill_file_path.length > 0) return null
  if (typeof response.report === 'string' || isObject(response.summary)) return null
  const payload = unwrapSpill(response)
  if (payload === null) return null
  return {
    ...payload,
    spill_file_path: response.file_path,
    ...(Number.isFinite(response.chars) ? { spill_chars: response.chars } : {}),
  }
}

/**
 * 明细分页：按 severity/rule 过滤，再按页返回有限条数。
 *
 * @param {any} response
 * @param {any} args
 * @param {string} projectRoot
 * @param {{ matcher: any | null, error: string }} [fp]
 * @returns {string}
 */
export function shapeFindingsPage(response, args = {}, projectRoot = '', fp = { matcher: null, error: '' }) {
  const located = locateFindings(response, projectRoot)
  const findingsPath = located.path
  if (findingsPath === null) {
    // 落盘信封读不回来时不给明细，也不把「去 read 原始落盘文件」当出路：
    // 那份文件正是声明层读不回来的同一份，模型解析它既越权也无法核验归属。
    const spill = typeof response?.spill_file_path === 'string' && response.spill_file_path.length > 0
      ? response.spill_file_path
      : (typeof response?.file_path === 'string' && response.file_path.length > 0 ? response.file_path : '')
    if (spill.length > 0) {
      const chars = Number.isFinite(response?.spill_chars) ? response.spill_chars
        : (Number.isFinite(response?.chars) ? response.chars : null)
      return [
        `内核返回体已落盘但读不回：${spill}${chars !== null ? `（${chars} 字符）` : ''}`,
        '本次不给明细：载荷读不回来时无法确认其中的 findings 归属本次审计，'
          + '也不要求模型去解析原始落盘文件。',
        `已知误报规则（读到对应条目时按 known_false_positive 处理）：${knownRuleIds(fp).join('、')}`,
      ].join('\n') + fpErrorNote(fp)
    }
    return [
      `本次审计没有定位到明细文件：${located.reason}`,
      '请先运行一次不带 detail 的 coderef_audit，再按返回里的分页方法读取明细；不要凭印象补明细。',
    ].join('\n') + fpErrorNote(fp)
  }
  const all = readFindings(findingsPath)
  if (all === null) {
    return `审计明细文件读不回来：${findingsPath}；本次不给明细结论。`
  }

  const severity = typeof args?.severity === 'string' && args.severity.length > 0 ? args.severity : ''
  const rule = typeof args?.rule === 'string' ? args.rule.trim() : ''
  const filtered = all.filter(finding => {
    if (severity.length > 0 && severityOf(finding) !== severity) return false
    if (rule.length > 0 && !ruleOf(finding).toLowerCase().includes(rule.toLowerCase())) return false
    return true
  }).sort((a, b) => severityRank(severityOf(a)) - severityRank(severityOf(b)))

  const pageSize = clampInt(args?.page_size, 1, MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE)
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const requestedRaw = Math.trunc(Number(args?.page))
  const requested = Number.isFinite(requestedRaw) ? requestedRaw : 1
  const page = clampInt(args?.page, 1, pages, 1)
  const slice = filtered.slice((page - 1) * pageSize, page * pageSize)

  const filterLine = [
    severity.length > 0 ? `severity=${severity}` : '',
    rule.length > 0 ? `rule≈${rule}` : '',
  ].filter(Boolean).join('，')
  const lines = [
    `[审计明细] 命中 ${filtered.length} / ${all.length} 条${filterLine.length > 0 ? `（${filterLine}）` : ''}`,
    `第 ${page}/${pages} 页，每页 ${pageSize} 条`,
    `明细文件：${findingsPath}${located.mtimeMs !== null ? `（写入时间 ${formatStamp(located.mtimeMs)}）` : ''}`
      + (located.source === 'fallback' ? '（同目录回退候选，已按 mtime ≥ 本次扫描时间校验归属）' : ''),
  ]
  // 越界不静默 clamp：说清「你要的第 N 页不存在，共 M 页」，再给实际返回的那页。
  if (requested !== page) {
    lines.push(`注意：请求第 ${requested} 页，共 ${pages} 页——已按第 ${page} 页返回。`)
  }
  let marked = 0
  let expired = 0
  slice.forEach((finding, index) => {
    const rank = (page - 1) * pageSize + index + 1
    const file = typeof finding.file_path === 'string' ? finding.file_path
      : (typeof finding.file === 'string' ? finding.file : '')
    const line = Number.isFinite(Number(finding.line)) ? Number(finding.line) : 0
    const entry = matchSafe(fp.matcher, 'match', finding)
    const expiredEntry = entry === null ? matchSafe(fp.matcher, 'expiredMatch', finding) : null
    const known = isKnownFalsePositiveRule(ruleOf(finding)) || entry !== null
    if (known) marked += 1
    if (expiredEntry !== null) expired += 1
    const mark = known
      ? '（known_false_positive）'
      : expiredEntry !== null ? '（误报登记已过期，等你复核）' : ''
    lines.push(`${rank}. [${severityOf(finding)}] ${ruleOf(finding)}${mark}｜${String(finding.title ?? '').slice(0, 160)}`)
    if (file.length > 0) lines.push(`   ${file}${line > 0 ? `:${line}` : ''}`)
    if (typeof finding.detail === 'string' && finding.detail.length > 0) {
      lines.push(`   ${finding.detail.slice(0, 240)}`)
    }
    if (typeof finding.suggestion === 'string' && finding.suggestion.length > 0) {
      lines.push(`   建议：${finding.suggestion.slice(0, 200)}`)
    }
  })
  if (marked > 0) {
    lines.push('', `本页有 ${marked} 条命中已知误报规则（known_false_positive）：按误报处理，不是必须修复项。`)
  }
  if (expired > 0) {
    lines.push('', `本页有 ${expired} 条命中**已过期**的误报登记：只标注、不过滤，等你复核。`)
  }
  if (fp.error) lines.push('', `${FP_ERROR_PREFIX}（${fp.error}）：本次没有应用任何误报过滤，已登记条目暂时不可见。`)
  if (page < pages) {
    const next = { detail: 'findings', page: page + 1, page_size: pageSize }
    if (severity.length > 0) next.severity = severity
    if (rule.length > 0) next.rule = rule
    lines.push('', `下一页：coderef_audit ${JSON.stringify(next)}`)
  }
  return lines.join('\n')
}

/** matcher 方法的安全调用：读源码失败只该方法返回 null，真抛错时按未命中处理。 */
function matchSafe(matcher, method, finding) {
  if (matcher === null || typeof matcher?.[method] !== 'function') return null
  try {
    return matcher[method](finding) ?? null
  } catch {
    return null
  }
}

/**
 * 找到本次审计对应的 findings JSON，并说明「为什么是它」。
 *
 * 内核把报告写到 `.coderef/report/coderef_audit_<hash>_<ts>.md`，明细写到
 * `.coderef/audit_findings_<hash>.json`。优先按同一 hash 找。
 *
 * 找不到同 hash 的明细时**不无条件退回最新一份**：`.coderef/` 里可能躺着另一个
 * 项目的、或上一轮审计的残留，把它的条数当成这次的明细就是「用旧产物回答新问题」。
 * 回退必须能证明归属与时间：`mtime ≥ 本次扫描时间`（内核 `artifact_freshness.py`
 * 的 `code_newer` 是同一口径），否认证不出来就明确说「本次审计没有定位到明细文件」。
 *
 * @param {any} response 内核返回体（读 `findings_path` / `report_path` / `evidence.scan_ts`）
 * @param {string} projectRoot
 * @returns {{
 *   path: string | null,
 *   source: 'explicit' | 'hash' | 'fallback' | 'none',
 *   reason: string,
 *   mtimeMs: number | null,
 *   scanTs: string,
 * }}
 */
export function locateFindings(response, projectRoot = '') {
  // 调用方可能把内核原始返回（协议层 spill 信封）直接传进来：在函数内解包，
  // 与 shape() 同一口径。否则同一次审计会因「调用方有没有先解包」得出
  // 有明细 / 无法核验归属 两种结论。`spill_file_path` 标记的是已解包的载荷，
  // unwrapAuditSpill 不会重复解包。
  const payload = unwrapAuditSpill(response)
  if (payload !== null) response = payload
  const scanTs = scanTsOf(response)
  // 返回体若来自落盘信封，定位失败时把来历说清：不是载荷被截断，而是这份
  // 载荷里确实没有能证明归属的明细。
  const spillNote = typeof response?.spill_file_path === 'string' && response.spill_file_path.length > 0
    ? `（返回体由落盘信封 ${response.spill_file_path} 解包而来）` : ''
  const explicit = typeof response?.findings_path === 'string' && response.findings_path.length > 0
    ? response.findings_path : ''
  if (explicit.length > 0 && existsSync(explicit)) {
    return { path: explicit, source: 'explicit', reason: '', mtimeMs: mtimeOf(explicit), scanTs }
  }

  const reportPath = typeof response?.report_path === 'string' ? response.report_path : ''
  const hash = /^coderef_audit_([0-9a-f]+)_\d{8}_\d{6}\.md$/i.exec(basename(reportPath))?.[1]
  // 只有符合内核命名的报告路径才反推 `.coderef`；任意路径的上级目录不是项目根。
  const coderefDir = hash !== undefined
    ? dirname(dirname(reportPath))
    : (projectRoot.length > 0 ? join(projectRoot, '.coderef') : '')
  if (coderefDir.length === 0) {
    return {
      path: null,
      source: 'none',
      reason: `既没有项目根，报告路径也不是内核命名，无法定位明细文件${spillNote}`,
      mtimeMs: null,
      scanTs,
    }
  }

  if (hash !== undefined) {
    const exact = join(coderefDir, `audit_findings_${hash}.json`)
    if (existsSync(exact)) {
      return { path: exact, source: 'hash', reason: '', mtimeMs: mtimeOf(exact), scanTs }
    }
  }

  const what = hash !== undefined
    ? `报告哈希 ${hash} 在 ${coderefDir} 下没有对应的 audit_findings_${hash}.json`
    : `没有报告哈希可反推，${coderefDir} 下也没找到同名明细`
  const latest = newestFindings(coderefDir)
  if (latest === null) {
    return {
      path: null,
      source: 'none',
      reason: `${what}，该目录下也没有任何 audit_findings_*.json${spillNote}`,
      mtimeMs: null,
      scanTs,
    }
  }

  // 回退候选：必须能证明它是本次审计写的。
  const scanMs = parseScanTs(scanTs)
  const latestName = basename(latest)
  if (scanMs === null) {
    return {
      path: null,
      source: 'none',
      reason: `${what}；回退候选 ${latestName} 无法核验归属`
        + `（内核没有返回本次扫描时间 evidence.scan_ts），不拿它当本次产物${spillNote}`,
      mtimeMs: mtimeOf(latest),
      scanTs,
    }
  }
  const mtimeMs = mtimeOf(latest)
  if (mtimeMs === null || mtimeMs + ARTIFACT_CLOCK_TOLERANCE_MS < scanMs) {
    return {
      path: null,
      source: 'none',
      reason: `${what}；回退候选 ${latestName} 的 mtime `
        + `${formatStamp(mtimeMs)} 早于本次扫描时间 ${scanTs}，不拿旧产物当本次明细${spillNote}`,
      mtimeMs,
      scanTs,
    }
  }
  return {
    path: latest,
    source: 'fallback',
    reason: `${what}；回退到 ${latestName}（mtime ${formatStamp(mtimeMs)} ≥ 扫描时间 ${scanTs}）`,
    mtimeMs,
    scanTs,
  }
}

/**
 * 找到本次审计对应的 findings JSON（只要路径；判定与理由见 `locateFindings`）。
 *
 * @param {any} response
 * @param {string} projectRoot
 * @returns {string | null}
 */
export function findingsFileFor(response, projectRoot = '') {
  return locateFindings(response, projectRoot).path
}

/** scan_ts 是秒级字符串、findings 落盘可能同一秒内略早，留 1 秒容差。 */
const ARTIFACT_CLOCK_TOLERANCE_MS = 1000

/** @param {string} file @returns {number | null} */
function mtimeOf(file) {
  try {
    const info = statSync(file)
    return Number.isFinite(info.mtimeMs) ? info.mtimeMs : null
  } catch {
    return null
  }
}

/** 内核在 `evidence.scan_ts` 里报本次扫描时间；老返回体可能直接放在顶层。 */
function scanTsOf(response) {
  const nested = typeof response?.evidence?.scan_ts === 'string' ? response.evidence.scan_ts : ''
  const flat = typeof response?.scan_ts === 'string' ? response.scan_ts : ''
  return (nested || flat).trim()
}

/** `YYYY-MM-DD HH:mm:ss`（无时区）按本地时间解析；解析不了返回 null。 */
function parseScanTs(text) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) return null
  const ms = Date.parse(raw.replace(' ', 'T'))
  return Number.isFinite(ms) ? ms : null
}

/** 人话时间；拿不到就说拿不到，不编。 */
function formatStamp(ms) {
  if (!Number.isFinite(ms)) return '（mtime 不可读）'
  try {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
  } catch {
    return '（mtime 不可读）'
  }
}

/** @param {string} dir @returns {string | null} */
function newestFindings(dir) {
  try {
    const candidates = readdirSync(dir)
      .filter(name => /^audit_findings_.*\.json$/.test(name))
      .map(name => join(dir, name))
      .filter(file => {
        try { return statSync(file).isFile() } catch { return false }
      })
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    return candidates[0] ?? null
  } catch {
    return null
  }
}

/** @param {string | null} file @returns {any[] | null} */
function readFindings(file) {
  if (file === null) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(parsed?.findings) ? parsed.findings : null
  } catch {
    return null
  }
}

/** 原始严重级别；未知归 unknown，不猜。 */
function severityOf(finding) {
  const value = String(finding?.severity ?? '')
  return SEVERITY_ORDER.includes(value) ? value : 'unknown'
}

/** 规则标识：rule 字段优先，其次 title 的 [RULE] 前缀，再退 category/tool。 */
function ruleOf(finding) {
  if (typeof finding?.rule === 'string' && finding.rule.length > 0) return finding.rule
  const title = typeof finding?.title === 'string' ? finding.title : ''
  const bracket = /^\[([^\]]+)\]/.exec(title)?.[1]
  if (bracket !== undefined) return bracket
  if (typeof finding?.category === 'string' && finding.category.length > 0) return finding.category
  if (typeof finding?.tool === 'string' && finding.tool.length > 0) return finding.tool
  return 'unknown'
}

/** @param {any[]} findings @param {(f: any) => string} keyFn */
function countBy(findings, keyFn) {
  const counts = {}
  for (const finding of findings) {
    const key = keyFn(finding)
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

/** @param {any} value @param {number} min @param {number} max @param {number} fallback */
function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

/** @param {any} value @returns {boolean} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
