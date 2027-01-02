/**
 * Model-facing declaration for `coderef_verify_findings`: the gate every claim
 * has to pass.
 *
 * A programming AI or a linter hands over a finding. This tool asks the kernel
 * — with the knowledge graph and static primitives — whether the code target
 * the finding points at really exists, and answers with a verdict plus the
 * evidence chain behind it.
 *
 * The declaration exists to protect exactly one thing: the model must never
 * read "could not be verified" as "verified". The kernel answers with five
 * verdicts; they collapse into three outcomes the model may act on:
 *
 *   - confirmed              → 已证实（the referenced target really exists）
 *   - refuted                → 已驳回（the referenced target does not exist）
 *   - everything else        → 无法核验（partially confirmed / file exists
 *                              only / unverifiable — none of them is a proof）
 *
 * Only `confirmed` counts as a proof, and the content assertion enforces it
 * structurally: it re-counts the verdicts from the per-finding results and
 * compares them with the kernel's own tally. If an unverifiable finding were
 * ever counted as confirmed, the answer is refused instead of shown.
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'
import { describeFingerprint, fingerprintFile } from '../../report/evidence-fingerprint.js'

/** Every verdict the kernel's deterministic labeller may produce. */
export const VERDICTS = Object.freeze([
  'confirmed',
  'refuted',
  'partially_confirmed',
  'file_exists_only',
  'unverifiable',
])

/** The three outcomes the model is allowed to read. */
export const OUTCOME_CONFIRMED = 'confirmed'
export const OUTCOME_REFUTED = 'refuted'
export const OUTCOME_UNKNOWN = 'unknown'

/** Verdict → outcome. Only `confirmed` is a proof. */
const VERDICT_OUTCOME = Object.freeze({
  confirmed: OUTCOME_CONFIRMED,
  refuted: OUTCOME_REFUTED,
  partially_confirmed: OUTCOME_UNKNOWN,
  file_exists_only: OUTCOME_UNKNOWN,
  unverifiable: OUTCOME_UNKNOWN,
})

/**
 * Outcome → the label the model reads.
 *
 * `reference_confirmed` is deliberately not spelled "已证实": this tool只核引用，
 * 不核语义。把两个概念拆开写，模型才不会把“符号存在”当成“漏洞成立”。
 */
const OUTCOME_LABEL = Object.freeze({
  [OUTCOME_CONFIRMED]: '引用已确认',
  [OUTCOME_REFUTED]: '引用不存在',
  [OUTCOME_UNKNOWN]: '无法核验',
})

/** reference_confirmed 的三态（与内核 verdict 分开命名）。 */
const REFERENCE_LABEL = Object.freeze({
  [OUTCOME_CONFIRMED]: 'yes',
  [OUTCOME_REFUTED]: 'no',
  [OUTCOME_UNKNOWN]: 'unknown',
})

/**
 * How a single verdict is described to the model. The `unknown` bucket never
 * borrows the word "证实": a partially confirmed finding is not a proof, and
 * saying so in the same words a proof uses is how a model comes to trust it.
 */
const VERDICT_DETAIL = Object.freeze({
  confirmed: '已证实',
  refuted: '已驳回',
  partially_confirmed: '无法核验（部分符号命中）',
  file_exists_only: '无法核验（仅文件存在，符号未核验）',
  unverifiable: '无法核验（无确定性证据）',
})

/**
 * The evidence-location contract (borrowed from LangExtract's `char_interval`).
 *
 * Every claim gets a span, and "could not locate it" is a first-class, countable
 * state rather than a silent pass:
 *
 *   exact   文件 + 行号都定位到了（`file:line`）
 *   approx  只定位到文件，核不到行
 *   none    定位失败：没有文件、文件不存在、或没有任何可定位的证据
 *
 * A `confirmed` claim whose span is `none` is not a proof — it is downgraded to
 * 无法核验 on the way out, so an unlocatable confirmation can never be read as
 * verified. The aggregate `grounding_rate` makes the gap measurable.
 */

/** The only three span states; anything else is a caller bug. */
export const SPAN_STATUS = Object.freeze(['exact', 'approx', 'none'])

/**
 * Parse `name (path:line)` out of a kernel symbol node locator.
 * @param {unknown} node
 * @returns {{ file: string, line: number } | null}
 */
function parseNodeLocator(node) {
  if (typeof node !== 'string') return null
  const match = node.match(/\(([^()]*?):(\d+)\)\s*$/)
  if (match === null) return null
  return { file: match[1], line: Number(match[2]) }
}

/**
 * Locate one verified finding's evidence as a span.
 *
 * @param {any} finding one entry of `result.results`
 * @returns {{ file: string, start_line: number | null, end_line: number | null, status: 'exact'|'approx'|'none' }}
 */
export function evidenceSpan(finding) {
  const evidence = finding?.evidence
  if (evidence === null || typeof evidence !== 'object') {
    return { file: '', start_line: null, end_line: null, status: 'none' }
  }
  const file = typeof evidence.file === 'string' ? evidence.file : ''
  if (file.length === 0 || evidence.file_found === false) {
    return { file, start_line: null, end_line: null, status: 'none' }
  }

  if (Number.isFinite(Number(evidence.line)) && evidence.line !== null) {
    const line = Math.trunc(Number(evidence.line))
    return { file, start_line: line, end_line: line, status: 'exact' }
  }

  // The kernel often reports the location only on a symbol probe. Reading it
  // from there is still deterministic: the node locator is its own evidence.
  for (const probe of Array.isArray(evidence.symbols) ? evidence.symbols : []) {
    if (probe === null || typeof probe !== 'object' || probe.found !== true) continue
    const located = parseNodeLocator(probe.node)
    if (located === null) continue
    return {
      file: file.length > 0 ? file : located.file,
      start_line: located.line,
      end_line: located.line,
      status: 'exact',
    }
  }

  return { file, start_line: null, end_line: null, status: 'approx' }
}

/** The line the model reads for a span. Never says "已证实". */
const SPAN_LABEL = Object.freeze({
  exact: span => `已定位 ${span.file}:${span.start_line}`,
  approx: span => `仅定位到文件（${span.file}，核不到行，不能作为行级证据）`,
  none: span => '未定位（没有可核验的文件/行号，不能作为证据）',
})

/**
 * Aggregate grounding: how many claims could actually be located.
 *
 * A zero denominator reports `rate: null` with a reason, never `0%` — "nothing
 * to measure" and "nothing located" are different facts.
 *
 * @param {Array<{ status: string }>} spans
 * @returns {{ exact: number, approx: number, none: number, total: number, rate: number | null, reason?: string }}
 */
export function groundingRate(spans) {
  const counts = { exact: 0, approx: 0, none: 0 }
  for (const span of Array.isArray(spans) ? spans : []) {
    const status = SPAN_STATUS.includes(span?.status) ? span.status : 'none'
    counts[status] += 1
  }
  const total = counts.exact + counts.approx + counts.none
  if (total === 0) {
    return { ...counts, total, rate: null, reason: '不可算：没有可定位的论断' }
  }
  return { ...counts, total, rate: counts.exact / total }
}

/**
 * The outcome the model may act on, after the location contract is applied:
 * a `confirmed` claim that cannot be located is not a proof.
 *
 * @param {any} finding
 * @param {{ status: string }} span
 * @returns {string} one of the OUTCOME_* constants
 */
export function effectiveOutcome(finding, span) {
  const outcome = VERDICT_OUTCOME[finding?.verdict] ?? OUTCOME_UNKNOWN
  if (outcome === OUTCOME_CONFIRMED && span.status === 'none') return OUTCOME_UNKNOWN
  return outcome
}

/** Keys of a finding that the kernel actually reads. */
const FINDING_KEYS = Object.freeze(['title', 'detail', 'file', 'line', 'rule', 'severity', 'symbols'])

/**
 * 内核 `coderef_verify_findings` 真实支持的 out_format（core/tools_manifest.py:783 +
 * core/handlers_misc.py:331-338）：json=结构化（默认）；html=额外带 report_html
 * （自包含人话 HTML 报告）；text=额外带 report_text（终端可读文本）。
 */
export const VERIFY_FINDINGS_FORMATS = Object.freeze(['json', 'html', 'text'])

/**
 * @param {object} options
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any>, available: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createVerifyFindingsToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(verifyFindingsToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * The declaration itself, in the shape the registry collects.
 *
 * @param {object} options
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any>, available: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function verifyFindingsToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  const root = () => (typeof projectRoot === 'function' ? projectRoot() : projectRoot)
  return {
    name: 'coderef_verify_findings',
    description: [
      '核验论断引用（必须传入 findings 数组，每条至少含 title，可带 file/symbols）：当用户给出一条或一组 finding / 审查意见，要核对它引用的文件与符号是否真实存在、并说"不要只看文件存在""采信前先核对"时调用本工具。',
      '它只做确定性引用核验，不是"交付物是否满足需求"的验收工具；后者不要用本工具。',
      '确定性核验一条或一组代码论断（LLM / CodeRabbit 的 finding）是否成立：',
      '用知识图谱 + 静态原语核对论断引用的文件与符号是否真实存在，逐条给出 verdict 与证据链。',
      '输出把两件事拆开：reference_confirmed（引用核验）与 logic_confirmed（语义核验）。',
      'reference_confirmed=yes 只表示论断引用的文件/符号真实存在；logic_confirmed 本工具一律 unknown，不做语义判断。',
      'verdict=confirmed 是内核的引用判定，不等于 logic_confirmed；',
      '「无法核验」（部分符号命中、仅文件存在、无确定性证据）不等于引用成立，也不等于语义成立。',
      '与 grep/read 的差别：grep 只能看到字符串出现过，read 只能看到原文，两者都回答不了「这条论断引用的文件与符号真的存在吗」；',
      '本工具用知识图谱 + 静态原语逐条给 verdict 与证据链。即使上下文里已有结论，也要调我核验当次引用——注入不是证据。',
      '可选 out_format（内核真实支持）：json（默认，只回结构化结果）/ text（额外附终端可读文本版 report_text）/ html（额外附自包含人话 HTML 报告 report_html，可供非编程人员阅读）。',
      '无论哪种格式，verdict 的含义与口径都不变；报告格式不改变核验结论。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        findings: {
          type: 'array',
          description: '要核验的论断列表，每条至少含 title（必填）；可选 detail / file / line / rule / severity / symbols。',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '论断的一句话标题（必填）。' },
              detail: { type: 'string', description: '论断细节原文。' },
              file: { type: 'string', description: '论断引用的文件路径（相对项目根）。' },
              line: { type: 'integer', description: '论断引用的行号。' },
              rule: { type: 'string', description: '规则 / 检查项标识。' },
              severity: { type: 'string', description: '严重级别，如 critical / high / medium / low。' },
              symbols: {
                type: 'array',
                items: { type: 'string' },
                description: '论断涉及的符号名（函数 / 类 / 变量）。显式给出比让内核从文本猜更准。',
              },
            },
            required: ['title'],
            additionalProperties: false,
          },
        },
        entry: {
          type: 'string',
          description: '可选入口符号（如 module.func），用于核验符号是否在该入口的静态调用管线内。',
        },
        out_format: {
          type: 'string',
          enum: [...VERIFY_FINDINGS_FORMATS],
          description: '输出格式（默认 json）：json=结构化结果；text=额外附终端可读文本版报告；html=额外附自包含人话 HTML 报告。',
        },
      },
      required: ['findings'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_verify_findings',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const mapped = {
        project_path: ctx.projectRoot,
        findings: normalizeFindings(args?.findings),
        // The kernel backgrounds this tool by default (it loads the whole graph),
        // which answers `{status:'running', task_id}` — not a verdict. Asking
        // for it inline is what makes the answer a content assertion can read.
        background: false,
      }
      if (typeof args?.entry === 'string' && args.entry.length > 0) mapped.entry = args.entry
      if (args?.out_format !== undefined) {
        if (typeof args.out_format !== 'string' || !VERIFY_FINDINGS_FORMATS.includes(args.out_format)) {
          throw new Error(`out_format 非法：只支持 ${VERIFY_FINDINGS_FORMATS.join(' / ')}（收到 ${JSON.stringify(args.out_format)}）`)
        }
        mapped.out_format = args.out_format
      }
      return mapped
    },
    assert: assertVerifyFindingsResult,
    render: result => [{ type: 'text', text: shapeVerifyFindings(result, { projectRoot: root() }) }],
  }
}

/**
 * Normalize the model's findings into the shape the kernel reads.
 *
 * A finding without a title cannot be reported back, and a finding list that
 * is empty proves nothing — both are refused here, before the kernel is asked
 * a question it would answer "successfully" with nothing in it.
 *
 * @param {any} findings
 * @returns {any[]}
 */
export function normalizeFindings(findings) {
  if (!Array.isArray(findings) || findings.length === 0) {
    throw new Error('findings 至少要有一条论断（每条含 title）')
  }
  return findings.map((finding, index) => {
    if (finding === null || typeof finding !== 'object' || Array.isArray(finding)) {
      throw new Error(`第 ${index + 1} 条论断不是对象`)
    }
    const title = typeof finding.title === 'string' ? finding.title.trim() : ''
    if (title.length === 0) throw new Error(`第 ${index + 1} 条论断缺少 title`)

    const normalized = { title }
    for (const key of FINDING_KEYS) {
      if (key === 'title') continue
      const value = finding[key]
      if (value === undefined || value === null) continue
      if (key === 'symbols') {
        const symbols = typeof value === 'string'
          ? [value.trim()].filter(s => s.length > 0)
          : (Array.isArray(value) ? value.filter(s => typeof s === 'string' && s.trim().length > 0) : [])
        if (symbols.length > 0) normalized.symbols = symbols
        continue
      }
      if (typeof value === 'string') {
        if (value.trim().length > 0) normalized[key] = value
        continue
      }
      if (key === 'line' && typeof value === 'number' && Number.isFinite(value)) {
        normalized.line = value
      }
    }
    return normalized
  })
}

/**
 * The content assertion for a verification answer.
 *
 * What it refuses:
 *   - an answer that is not an object at all;
 *   - an answer with no per-finding results (nothing was verified, so nothing
 *     may be shown as verified);
 *   - a finding without a recognisable verdict, without a reason, or without
 *     an evidence chain;
 *   - a tally that disagrees with the verdicts it claims to summarise — this
 *     is the check that keeps an unverifiable finding from being counted as a
 *     proof.
 *
 * @param {any} result the kernel answer
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertVerifyFindingsResult(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断论断是否被核验' }
  }

  // The kernel said outright that it could not run. That is a fact, and it is
  // certainly not a proof.
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `核验未执行：${result.error ?? '内核报错'}` }
  }

  // No knowledge graph: the kernel refuses to judge, and says why.
  if (result.ok === false) {
    const reason = typeof result.summary === 'string' ? result.summary.trim() : ''
    if (reason.length === 0) {
      return { ok: false, reason: '内核拒绝核验却没有说明原因，无法判断论断是否成立' }
    }
    return { ok: true, summary: `无法核验：${reason}` }
  }

  if (!Array.isArray(result.results)) {
    return { ok: false, reason: '内核返回体缺少 results 数组，没有逐条核验结果' }
  }
  if (result.results.length === 0) {
    return { ok: false, reason: '内核没有核验任何一条论断（results 为空），不能据此认为论断成立' }
  }
  if (result.tally === null || typeof result.tally !== 'object' || Array.isArray(result.tally)) {
    return { ok: false, reason: '内核返回体缺少 tally，无法交叉核对各 verdict 的计数' }
  }
  if (typeof result.count === 'number' && result.count !== result.results.length) {
    return { ok: false, reason: `内核返回 count=${result.count}，与实际核验条数 ${result.results.length} 不一致` }
  }

  /** @type {Record<string, number>} */
  const counted = Object.fromEntries(VERDICTS.map(v => [v, 0]))
  for (const [index, finding] of result.results.entries()) {
    if (finding === null || typeof finding !== 'object' || Array.isArray(finding)) {
      return { ok: false, reason: `第 ${index + 1} 条核验结果不是对象` }
    }
    if (typeof finding.verdict !== 'string' || !VERDICTS.includes(finding.verdict)) {
      return { ok: false, reason: `第 ${index + 1} 条核验结果缺少可识别的 verdict（收到 ${JSON.stringify(finding.verdict)}）` }
    }
    if (typeof finding.reason !== 'string' || finding.reason.trim().length === 0) {
      return { ok: false, reason: `第 ${index + 1} 条核验结果缺少 reason，无法说明为什么得出这个 verdict` }
    }
    if (finding.evidence === null || typeof finding.evidence !== 'object') {
      return { ok: false, reason: `第 ${index + 1} 条核验结果缺少 evidence 证据链` }
    }
    counted[finding.verdict] += 1
  }

  // The tally must be the verdicts, counted. A tally that inflates the
  // confirmed bucket is exactly the failure this whole tool exists to stop.
  for (const [verdict, expected] of Object.entries(counted)) {
    const declared = result.tally[verdict]
    if (declared === undefined) continue
    if (typeof declared !== 'number') {
      return { ok: false, reason: `tally.${verdict} 不是数字（收到 ${JSON.stringify(declared)}）` }
    }
    if (declared !== expected) {
      return {
        ok: false,
        reason: `tally.${verdict}=${declared} 与逐条核验的 ${expected} 条不符，计数不可信`,
      }
    }
  }

  return { ok: true, summary: summarizeVerdicts(result.results) }
}

/**
 * One-line digest of a verification answer: how many findings were proven,
 * how many were refuted, how many remain unknown.
 *
 * Only the buckets that are non-empty are named. A batch of one unverifiable
 * finding therefore never mentions a proof at all — not even to say "zero of
 * them" — because a reader who sees the word next to a count of nothing is
 * exactly the reader this tool exists to protect.
 *
 * @param {any[]} results
 * @returns {string}
 */
export function summarizeVerdicts(results) {
  const counts = { [OUTCOME_CONFIRMED]: 0, [OUTCOME_REFUTED]: 0, [OUTCOME_UNKNOWN]: 0 }
  for (const finding of results) {
    const outcome = VERDICT_OUTCOME[finding?.verdict] ?? OUTCOME_UNKNOWN
    counts[outcome] += 1
  }
  const named = [
    [OUTCOME_CONFIRMED, counts[OUTCOME_CONFIRMED]],
    [OUTCOME_REFUTED, counts[OUTCOME_REFUTED]],
    [OUTCOME_UNKNOWN, counts[OUTCOME_UNKNOWN]],
  ].filter(([, count]) => count > 0)
  return `${results.length} 条论断：${named.map(([outcome, count]) => `${OUTCOME_LABEL[outcome]} ${count}`).join('、')}`
}

/**
 * One-line warning when the kernel reports the referenced materials changed
 * mid-verification (`material_guard.ok === false`). Returns null otherwise, so
 * answers without the field render byte-for-byte as before.
 *
 * @param {any} guard result.material_guard
 * @returns {string|null}
 */
export function materialGuardLine(guard) {
  if (guard === null || typeof guard !== 'object' || guard.ok !== false) return null
  const changed = Array.isArray(guard.changed) ? guard.changed.map(String) : []
  const missing = Array.isArray(guard.missing) ? guard.missing.map(String) : []
  const parts = [`changed: ${changed.length > 0 ? changed.join(', ') : '无'}`]
  if (missing.length > 0) parts.push(`missing: ${missing.join(', ')}`)
  return `⚠ 材料在核验期间发生变化（${parts.join('；')}）→ 结论需复算`
}

/**
 * Render the verification answer for the model.
 *
 * The text always carries the verdict and the evidence behind it, and it never
 * lets an unverifiable finding borrow the wording of a proof.
 *
 * @param {any} result the kernel answer
 * @param {{ projectRoot?: string }} [options]
 * @returns {string}
 */
export function shapeVerifyFindings(result, options = {}) {
  if (result === null || typeof result !== 'object') return '论断核验未返回结果。'

  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return `无法核验：内核未执行核验（${result.error ?? '未知错误'}）。这次没有得到任何结论。`
  }

  if (result.ok === false) {
    const reason = typeof result.summary === 'string' ? result.summary : '内核未说明原因'
    return [
      `无法核验：${reason}`,
      '本次没有核验任何论断，既没有证实也没有驳回，不能据此采信或否定任何一条。',
    ].join('\n')
  }

  const results = Array.isArray(result.results) ? result.results : []
  const spans = results.map(finding => evidenceSpan(finding))
  const counts = { [OUTCOME_CONFIRMED]: 0, [OUTCOME_REFUTED]: 0, [OUTCOME_UNKNOWN]: 0 }
  for (const [index, finding] of results.entries()) {
    counts[effectiveOutcome(finding, spans[index])] += 1
  }

  // Only the buckets that actually hold something are named. A batch of
  // unverifiable findings must not carry the word "证实" at all — not even
  // next to a zero.
  const named = [
    [OUTCOME_CONFIRMED, counts[OUTCOME_CONFIRMED]],
    [OUTCOME_REFUTED, counts[OUTCOME_REFUTED]],
    [OUTCOME_UNKNOWN, counts[OUTCOME_UNKNOWN]],
  ].filter(([, count]) => count > 0)
  const headline = [
    `引用核验（只核引用，不核语义）：${results.length} 条 —— ${named.map(([outcome, count]) => `${OUTCOME_LABEL[outcome]} ${count} 条`).join('、')}`,
    '口径：reference_confirmed=引用文件/符号是否存在；logic_confirmed=论断的语义结论是否成立。'
      + '本工具只判 reference_confirmed，logic_confirmed 一律 unknown；不要拿前者当后者。',
  ]

  const grounding = groundingRate(spans)
  headline.push(
    grounding.rate === null
      ? `证据定位：${grounding.reason}`
      : `证据定位率 ${Math.round(grounding.rate * 100)}%（精确 ${grounding.exact} / 仅文件 ${grounding.approx} / 未定位 ${grounding.none}，共 ${grounding.total} 条）`,
  )
  // 核验期间材料快照守护（内核 material_guard，口径同 report/material-fingerprint.js）：
  // 只有内核明确说 ok === false 才多提示一行；字段不存在或 ok !== false 时输出逐字不变。
  const materialLine = materialGuardLine(result.material_guard)
  if (materialLine !== null) headline.push(materialLine)

  results.forEach((finding, index) => {
    const verdict = typeof finding.verdict === 'string' ? finding.verdict : ''
    const span = spans[index]
    const outcome = effectiveOutcome(finding, span)
    const label = outcome === OUTCOME_CONFIRMED && VERDICT_DETAIL[verdict] !== undefined
      ? VERDICT_DETAIL[verdict]
      // A confirmed verdict with no locatable evidence is restated as unknown,
      // so the paragraph itself cannot be quoted as a proof.
      : verdict === 'confirmed' && span.status === 'none'
        ? '无法核验（内核判为已确认，但没有可定位证据，降级）'
        : (VERDICT_DETAIL[verdict] ?? OUTCOME_LABEL[OUTCOME_UNKNOWN])
    headline.push('')
    headline.push(
      `#${index + 1} ${label}｜verdict=${verdict}`
      + `｜reference_confirmed=${REFERENCE_LABEL[outcome]}`
      + '｜logic_confirmed=unknown'
      + `｜${finding.title ?? ''}`,
    )
    const meta = []
    if (finding.rule) meta.push(`规则 ${finding.rule}`)
    if (finding.severity) meta.push(`级别 ${finding.severity}`)
    if (meta.length > 0) headline.push(`   ${meta.join('｜')}`)
    headline.push(`   依据：${finding.reason ?? ''}`)
    const evidence = shapeEvidence(finding.evidence, options.projectRoot)
    if (evidence.length > 0) headline.push(`   证据：${evidence}`)
    headline.push(`   定位：${SPAN_LABEL[span.status](span)}`)
    // 引用指纹（可复算）：把「当时那份文件」钉下来。文件之后再改，复算这个
    // 哈希就能知道旧结论还成不成立（见 report/evidence-fingerprint.js）。
    if (span.status !== 'none' && span.file.length > 0) {
      const fp = fingerprintFile(options.projectRoot ?? '', span.file)
      headline.push(`   ${describeFingerprint({ ...fp, line: span.start_line })}`)
    }
  })

  headline.push('')
  headline.push('提示：reference_confirmed=yes 只代表引用目标真实存在；logic_confirmed 仍为 unknown，'
    + '论断的语义结论要另读源码判断。')
  headline.push('静态图谱对动态调用与反射天然不完整，未命中不代表一定不存在。')
  appendReportFormats(headline, result)
  return headline.join('\n')
}

/**
 * `out_format=text|html` 时内核会在同一返回体上追加 report_text / report_html
 * （handlers_misc.py:335-338）。原样附给模型——报告只是同一结论的另一种排版，
 * 不改变 verdict；没请求就不出现。
 * @param {string[]} lines
 * @param {any} result
 */
function appendReportFormats(lines, result) {
  const reportText = result?.report_text
  if (typeof reportText === 'string' && reportText.trim().length > 0) {
    lines.push('')
    lines.push('—— 终端文本版报告（内核 report_text，out_format=text）——')
    lines.push(reportText.trim())
  }
  const reportHtml = result?.report_html
  if (typeof reportHtml === 'string' && reportHtml.trim().length > 0) {
    const html = reportHtml.trim()
    lines.push('')
    lines.push(`—— 自包含人话 HTML 报告（内核 report_html，out_format=html，${html.length} 字符；可另存为 .html 用浏览器打开）——`)
    lines.push(html)
  }
}

/**
 * Render the evidence chain of one finding: where the referenced target was
 * found, or why it was not.
 *
 * @param {any} evidence
 * @param {string} [projectRoot]
 * @returns {string}
 */
export function shapeEvidence(evidence, projectRoot = '') {
  if (evidence === null || typeof evidence !== 'object') return ''
  const parts = []

  const file = typeof evidence.file === 'string' ? evidence.file : ''
  if (file.length > 0) {
    const found = evidence.file_found === true
      ? '文件存在'
      : evidence.file_found === false ? '文件不存在' : '文件存在性未判定'
    parts.push(`${file}（${found}${evidence.line === null || evidence.line === undefined ? '' : `:${evidence.line}`}）`)
  }

  const symbols = Array.isArray(evidence.symbols) ? evidence.symbols : []
  for (const probe of symbols) {
    if (probe === null || typeof probe !== 'object') continue
    const name = typeof probe.symbol === 'string' ? probe.symbol : ''
    if (name.length === 0) continue
    if (probe.found === true) {
      const where = shortenNode(probe.node, projectRoot)
      parts.push(`符号 ${name} 命中${where ? `（${where}）` : ''}（调用者 ${probe.callers ?? 0} / 被调 ${probe.callees ?? 0}）`)
    } else {
      const elsewhere = Number(probe.same_name_elsewhere ?? 0)
      parts.push(`符号 ${name} 未命中${elsewhere > 0 ? `（同名符号在别处出现 ${elsewhere} 处，按 file 限定不计）` : ''}`)
    }
  }

  if (evidence.in_pipeline === false) parts.push('不在指定入口的静态调用管线内')
  return parts.join('；')
}

/**
 * Shorten a kernel node locator (`name (path:line)`) by dropping the project
 * root, so the model reads `src/index.js:12` instead of a full temp path.
 *
 * @param {any} node
 * @param {string} projectRoot
 * @returns {string}
 */
function shortenNode(node, projectRoot) {
  if (typeof node !== 'string' || node.length === 0) return ''
  const match = node.match(/\(([^()]*)\)\s*$/)
  const location = match ? match[1] : node
  if (projectRoot.length > 0 && location.startsWith(projectRoot)) {
    return location.slice(projectRoot.length).replace(/^[\\/]/, '')
  }
  return location
}
