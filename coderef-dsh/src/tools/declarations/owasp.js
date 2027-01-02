/**
 * `coderef_owasp`：OWASP LLM Top 10 合规归并（model-facing declaration）。
 *
 * 这件工具只做一件事：把应用侧的 LLM 风险信号归并到 OWASP LLM Top 10
 * （LLM01–LLM10）的十个类别里，回答"对照 Top 10 我们覆盖/暴露了哪些"。
 *
 * 它**不是 CVE 扫描**。CVE / 依赖漏洞属于 coderef_scan 的 `sca` 维度；
 * LLM Top 10 是应用与模型使用侧的风险归类，两者的数据源、判定口径、结论都不同。
 * description 与 render 都把这条边界写死，避免模型把归并结果说成"依赖扫描通过"，
 * 或反过来把 sca 的 CVE 命中说成"OWASP LLM 合规问题"。
 *
 * 内核的失败模式与 scan 同族但更隐蔽：零命中 + `status:'completed'` 看起来像
 * "合规"；后台化只回 `{status:'running', task_id}`；串台回显成 `coderef_scan`。
 * 断言因此核对：状态 / 工具回显 / by_id 计数自洽 / summary 计数；零命中写成
 * "未归并出风险信号，不等于合规认证"，running 一律拒绝。
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

/** OWASP LLM Top 10 的十个编号（LLM01–LLM10）。 */
export const LLM_IDS = Object.freeze([
  'LLM01', 'LLM02', 'LLM03', 'LLM04', 'LLM05',
  'LLM06', 'LLM07', 'LLM08', 'LLM09', 'LLM10',
])

/** 编号 → 中文类别名，渲染成人话用。 */
export const LLM_LABELS = Object.freeze({
  LLM01: '提示词注入',
  LLM02: '敏感信息泄露',
  LLM03: '供应链',
  LLM04: '数据与模型投毒',
  LLM05: '输出处理不当',
  LLM06: '过度代理',
  LLM07: '系统提示词泄露',
  LLM08: '向量与嵌入弱点',
  LLM09: '错误信息',
  LLM10: '无界消耗',
})

/**
 * 内核真实支持的 out_format（core/tools_manifest.py:901 + owasp_compliance.py:192-276）：
 * json=结构化归并结果（默认）；report=额外附中文 Markdown 合规报告（report_markdown）。
 */
export const OWASP_OUT_FORMATS = Object.freeze(['json', 'report'])

/** 合规归并不该继承全量审计的 600s 预算。 */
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
export function createOwaspToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(owaspToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * OWASP LLM Top 10 合规归并工具的声明：四道闸。
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function owaspToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_owasp',
    description: [
      '用户说「对照 OWASP LLM Top 10 看看合规吗」「LLM01–LLM10 我们覆盖了哪些」「这个 AI 应用有哪些 LLM 风险」时调用本工具。',
      'OWASP LLM Top 10（LLM01–LLM10）合规归并：把应用侧的 LLM 风险信号按十个类别归集，',
      '逐条给出编号、标题、位置与说明，并汇总各类命中数。',
      '这是应用 / 模型使用侧的风险归类，不是 CVE 或依赖漏洞扫描；',
      '依赖 CVE 属于 coderef_scan 的 sca 维度，两者不可混同，也不能互相替代。',
      '0 条命中只表示没有归并出 LLM 风险信号，不等于合规认证或安全证明。',
      '可选 out_format：json（默认，结构化归并）/ report（额外附中文 Markdown 合规报告 report_markdown，逐类说明）。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要归并的目录（相对项目根或绝对路径）。省略则归并项目根。',
        },
        ids: {
          type: 'array',
          items: { type: 'string', enum: [...LLM_IDS] },
          description: '只看指定的 LLM 编号子集（如 ["LLM01","LLM06"]，省略则全部）。',
        },
        out_format: {
          type: 'string',
          enum: [...OWASP_OUT_FORMATS],
          description: '输出格式（默认 json）：json=结构化归并结果；report=额外附中文 Markdown 合规报告。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_owasp',
    timeoutMs: Math.min(timeoutMs ?? TIMEOUT_CEILING_MS, TIMEOUT_CEILING_MS),
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        background: false,
      }
      if (args?.ids !== undefined) {
        if (!Array.isArray(args.ids) || args.ids.length === 0
          || !args.ids.every(id => typeof id === 'string' && LLM_IDS.includes(id))) {
          throw new Error(`ids 非法：只支持 ${LLM_IDS.join(' / ')}`)
        }
        mapped.ids = [...args.ids]
      }
      if (args?.out_format !== undefined) {
        if (typeof args.out_format !== 'string' || !OWASP_OUT_FORMATS.includes(args.out_format)) {
          throw new Error(`out_format 非法：只支持 ${OWASP_OUT_FORMATS.join(' / ')}（收到 ${JSON.stringify(args.out_format)}）`)
        }
        mapped.out_format = args.out_format
      }
      return mapped
    },
    assert: assertOwasp,
    render: result => [{ type: 'text', text: shapeOwasp(result) }],
  }
}

/**
 * 内容断言：状态 / 工具回显 / 编号 / 各类计数与 summary 自洽都要对上。
 * 这是"合规归并"而非"合规证明"，所以零命中只降级放行，不写成通过。
 *
 * @param {any} result 内核返回体
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertOwasp(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断 LLM 合规归是否真的跑过' }
  }
  if (looksRunning(result)) {
    return { ok: false, reason: '内核返回 running/task_id，归并未产出；running 是进度不是结论' }
  }
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `OWASP LLM 归并未执行：${result.error ?? '内核报错'}` }
  }
  if (result.status !== 'completed') {
    return { ok: false, reason: `归并未完成（status=${JSON.stringify(result.status ?? null)}），没有可交付的 LLM Top 10 结论` }
  }
  // sca（CVE）维度的结论不能冒充 OWASP LLM 归并。
  if (typeof result.tool === 'string' && result.tool !== 'coderef_owasp') {
    return { ok: false, reason: `返回体 tool=${result.tool} 不是 coderef_owasp，结论串台（sca/CVE ≠ LLM Top 10）` }
  }
  // Real kernel shape (handlers_engine.py:162 + owasp_compliance):
  // categories: { LLM01: { code, name, severity, findings:[], covered, note } ... }
  // summary: { total_findings, covered_count, uncovered_count, high, medium, low ... }
  const categories = result.categories
  if (!isObject(categories)) {
    return { ok: false, reason: '返回体缺少 categories 对象，无法得到 LLM 风险归并明细' }
  }
  const summary = result.summary
  if (!isObject(summary) || !Number.isInteger(summary.total_findings) || summary.total_findings < 0) {
    return { ok: false, reason: '返回体缺少 summary.total_findings 计数，无法核对归并规模' }
  }
  // Cross-check the declared total against the per-category finding arrays.
  let actual = 0
  for (const [id, cat] of Object.entries(categories)) {
    if (!LLM_IDS.includes(id) || !isObject(cat)) {
      return { ok: false, reason: `categories.${id} 不是 LLM01–LLM10 的归并对象` }
    }
    if (cat.code !== id) return { ok: false, reason: `categories.${id}.code=${JSON.stringify(cat.code)} 与键不一致` }
    const list = cat.findings
    if (!Array.isArray(list)) return { ok: false, reason: `categories.${id}.findings 不是数组` }
    actual += list.length
  }
  if (actual !== summary.total_findings) {
    return { ok: false, reason: `summary.total_findings=${summary.total_findings} 与各类 findings 实际 ${actual} 条不符，计数不可信` }
  }
  if (actual === 0) {
    return { ok: true, summary: 'OWASP LLM Top 10 归并零命中（不等于合规认证 / 安全证明；且不是 CVE 依赖扫描）' }
  }
  const covered = LLM_IDS.filter(id => categories[id]?.covered === true)
  return {
    ok: true,
    summary: `OWASP LLM Top 10 归并 ${actual} 条风险信号（覆盖维度 ${covered.join('、') || '无'}）——非 CVE / 依赖扫描（sca）结论`,
  }
}

/**
 * 渲染：人话 + 按编号归并的明细 + "不是 CVE 扫描"的边界声明。
 * @param {any} result
 * @returns {string}
 */
export function shapeOwasp(result) {
  if (!isObject(result)) return 'OWASP LLM Top 10 归并结果未返回。'
  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return `OWASP LLM 归并未执行：${result.error ?? '未知错误'}。本次没有得到任何合规结论。`
  }
  if (result.status === 'running') {
    return 'OWASP LLM 归并在运行中（running），这是进度不是结论；请等终态后再读。'
  }

  const summary = isObject(result.summary) ? result.summary : {}
  const categories = isObject(result.categories) ? result.categories : {}
  const total = Number.isInteger(summary.total_findings) ? summary.total_findings : 0
  const lines = [
    `OWASP LLM Top 10（LLM01–LLM10）合规归并：${total} 条风险信号`
    + `（覆盖 ${summary.covered_count ?? '?'} / 未覆盖 ${summary.uncovered_count ?? '?'}）。`,
    '【这不是 CVE / 依赖漏洞扫描】依赖 CVE 请用 coderef_scan(tool=sca)；',
    '本工具只按应用侧 LLM 风险归并到 LLM01–LLM10，两者不可混同、也不可互相替代。',
  ]
  if (total === 0) {
    lines.push('')
    lines.push('零命中只表示没有归并出 LLM 风险信号，不等于合规认证，也不等于系统安全。')
  } else {
    lines.push('')
    for (const id of LLM_IDS) {
      const cat = categories[id]
      if (!isObject(cat) || !Array.isArray(cat.findings) || cat.findings.length === 0) continue
      const label = LLM_LABELS[id] ?? cat.name ?? '未分类'
      lines.push(`#${id} ${label} [${cat.severity ?? '?'}] ${cat.findings.length} 条${cat.covered ? '（已覆盖）' : ''}`)
      if (typeof cat.note === 'string' && cat.note.length > 0) lines.push(`   说明：${cat.note}`)
      for (const f of cat.findings.slice(0, 20)) {
        if (!isObject(f)) continue
        const where = typeof f.file === 'string' ? `${f.file}${Number.isInteger(f.line) ? `:${f.line}` : ''}` : ''
        lines.push(`   - ${f.title ?? '未命名风险'}${where ? ` · ${where}` : ''}`)
      }
    }
  }
  lines.push('')
  lines.push('提示：归并结果是风险归类，不是合规认证或安全证明；结论需人工复核。')

  // out_format=report：内核追加中文 Markdown 合规报告（owasp_compliance.py:276-277）。
  // 只是同一份归并结论的另一种排版，不改写上面的风险口径。
  if (typeof result.report_markdown === 'string' && result.report_markdown.trim().length > 0) {
    lines.push('')
    lines.push('—— 中文合规报告（内核 report_markdown，out_format=report）——')
    lines.push(result.report_markdown.trim())
  }

  return lines.join('\n')
}
