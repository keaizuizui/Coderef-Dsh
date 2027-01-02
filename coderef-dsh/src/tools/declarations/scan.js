/**
 * 单维度审计（`coderef_scan`）—— 模型侧声明。
 *
 * 11 个维度里挑一个跑：gov治理 / agent安全 / sca依赖CVE / td技术债务 / integ完整性 /
 * blind盲区 / inn创新传播 / junk垃圾文件 / resgap资源遗漏 / simp代码精简 / matu成熟度。
 * 比全量 `coderef_audit` 快一个量级，适合写完一个模块后即时自查。
 *
 * 这个工具的失败模式比"空"要细一层。实测：
 *   - 路径不存在 → 内核返回 `status:"error"`（这一步是安全的）；
 *   - 维度名非法 → `status:"error"`，说明支持哪些维度；
 *   - 正常跑完但 0 条发现 → `findings: []`，**这是真实结论，不是失败**
 *     （同一探针上 `agent` 维度能扫出 6 条，说明扫描本身有效）。
 *
 * 所以断言必须分辨"0 条发现"和"扫描没跑成"：
 *   - `status` 必须是 `completed`；
 *   - `findings` 必须是数组；
 *   - `summary` 里的计数必须是数字，且 `summary.findings` 与 `findings.length` 对得上；
 *   - `dimension` 必须真的回显了跑的那个维度（回显成别的维度 = 串台）。
 *
 * 还要带一句"这个维度的结论不能当全量审计结论"——`envelope.guardrails` 这么写，
 * 插件这层不重复一遍，模型就会拿单维度结果去回答全项目的问题。
 */
import { createKernelTool } from '../factory.js'
import { createFpMatcher } from '../../report/fp-store.js'
import { isKnownFalsePositiveRule, ruleIdOfTitle } from '../../report/known-false-positives.js'
import { appendKernelNotices } from '../kernel-notices.js'
import { unwrapSpill } from './spill.js'

/** 内核支持的 11 个维度。与内核 `tools_manifest._SINGLE_TOOL_LABELS` 同源。 */
export const SCAN_DIMENSIONS = [
  'gov', 'agent', 'sca', 'td', 'integ',
  'blind', 'inn', 'junk', 'resgap', 'simp', 'matu',
]

/** 维度的中文名，用于把模型的调用意图对上内核的枚举。 */
const DIMENSION_LABELS = {
  gov: '治理审计',
  agent: 'Agent安全',
  sca: '依赖扫描(CVE)',
  td: '技术债务',
  integ: '完整性检查',
  blind: '盲区检测',
  inn: '创新传播',
  junk: '垃圾文件',
  resgap: '资源遗漏',
  simp: '代码精简',
  matu: '项目成熟度',
}

/**
 * 本工具自己的内核调用上限。
 *
 * 注册表把全局的 auditTimeoutMs（默认 600s）发给每个声明，那是对全量审计的预算。
 * 单维度扫描本身快一个量级，但 `gov` 维度会做全项目盘点，可能跑到一两分钟；
 * 所以这里给它留出比纯图谱查询更宽的余量，但仍低于全量审计。
 */
const TIMEOUT_CEILING_MS = 420_000

/**
 * 单维度审计工具的声明。
 * @param {object} options
 * @param {{ call: Function, available: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function scanToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_scan',
    description: [
      '单维度代码审计：11 个维度里跑一个，输出该维度的 findings（tier 分级 + 文件行号 + 修复建议）。',
      '维度：gov治理 / agent安全 / sca依赖CVE / td技术债务 / integ完整性 / blind盲区 /',
      'inn创新传播 / junk垃圾文件 / resgap资源遗漏 / simp代码精简 / matu成熟度。',
      '速度比全量 coderef_audit 快一个量级，适合写完一块代码后即时自查。',
      '',
      '注意：单维度结果只是该维度的结论，不能当全量审计结论；',
      'sca（依赖CVE）存在已知误报边界，命中项需人工复核。',
      '与 grep/read 的差别：grep 命中只说明「这段字符串出现过」，本工具给该维度的判定结论与证据位置；',
      '即使上下文里已有这个维度的结论，也要调我取当次结果——注入不是证据。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          enum: [...SCAN_DIMENSIONS],
          description: '要审计的维度，如 td（技术债务）/ agent（Agent安全）/ gov（治理）。',
        },
        path: {
          type: 'string',
          description: '要扫描的目录（相对项目根或绝对路径）。省略则扫描项目根。',
        },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_scan',
    timeoutMs: Math.min(timeoutMs ?? TIMEOUT_CEILING_MS, TIMEOUT_CEILING_MS),
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const tool = typeof args?.tool === 'string' ? args.tool.trim() : ''
      if (tool.length === 0) {
        throw new Error(`缺少 tool：请从 11 个维度中选一个（${SCAN_DIMENSIONS.join(' / ')}）`)
      }
      return {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        tool,
        background: false,
      }
    },
    assert: assertScan,
    // 误报登记在项目根下：与 audit/report 同一个出口口径，命中项就地标注。
    // 闸门 warn 与结论信封/新鲜度硬戳按需追加在尾部（无这些字段时逐字不变）。
    render: (result) => appendKernelNotices(
      renderScan(result, typeof projectRoot === 'function' ? projectRoot() : projectRoot),
      result,
    ),
  }
}

/**
 * 内容断言：0 条发现是合法结论，扫描没跑成不是。
 *
 * 大结果会被协议层 spill 成 `{note,file_path,chars}`：信封里没有 status /
 * dimension / findings，直接断言只会得到「扫描未完成（status=null）」的假失败，
 * 而磁盘上其实已经有结论。所以先读回载荷再判；读不回来时 fail-closed，
 * 但必须说清是「已落盘但读不回」——不能报成扫描失败，也不能报成 0 条。
 *
 * @param {any} result 内核返回体
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertScan(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法判断扫描是否真的跑过' }
  }
  const spillPath = spillPathOf(result)
  const payload = unwrapSpill(result)
  if (payload !== null) {
    result = payload
  } else if (spillPath.length > 0) {
    return {
      ok: false,
      reason: `内核结果已落盘但读不回：${spillPath}`
        + (Number.isFinite(result.chars) ? `（${result.chars} 字符）` : '')
        + '；扫描可能已经跑完，但载荷读不回来，既不能报成扫描失败，也不能当成 0 条发现',
    }
  }
  if (result.status === 'error') {
    return { ok: false, reason: `内核明确报错，扫描未完成：${String(result.error ?? '未知错误')}` }
  }
  if (result.status !== 'completed') {
    return {
      ok: false,
      reason: `扫描未完成（status=${JSON.stringify(result.status ?? null)}），没有可交付的扫描结论`,
    }
  }

  if (typeof result.dimension !== 'string' || result.dimension.length === 0) {
    return { ok: false, reason: '返回体缺少 dimension，无法确认内核跑的是哪个维度' }
  }
  if (!SCAN_DIMENSIONS.includes(result.dimension)) {
    return { ok: false, reason: `返回体 dimension=${result.dimension} 不在受支持的维度清单内，结论无法归属` }
  }

  if (!Array.isArray(result.findings)) {
    return { ok: false, reason: '返回体缺少 findings 数组，无法判断这一维度扫出了什么' }
  }

  if (!isObject(result.summary)) {
    return { ok: false, reason: '返回体缺少 summary，无法给出扫描规模' }
  }
  if (typeof result.summary.findings !== 'number' || !Number.isFinite(result.summary.findings)) {
    return { ok: false, reason: '返回体缺少 summary.findings 计数，无法核对发现条数' }
  }
  if (typeof result.summary.total_files !== 'number' || !Number.isFinite(result.summary.total_files)) {
    return { ok: false, reason: '返回体缺少 summary.total_files（扫描文件数），无法说明这次扫了多大范围' }
  }
  if (result.summary.findings !== result.findings.length) {
    return {
      ok: false,
      reason: `返回体自相矛盾：summary.findings=${result.summary.findings} 与 findings 实际条数 ${result.findings.length} 不一致`,
    }
  }
  if (Array.isArray(result.errors) && result.errors.length > 0) {
    return {
      ok: false,
      reason: `扫描过程中有 ${result.errors.length} 条执行错误，结论不完整：${result.errors.slice(0, 3).join('；')}`,
    }
  }

  return {
    ok: true,
    summary: `${result.dimension}（${DIMENSION_LABELS[result.dimension] ?? result.dimension}）扫出 ${result.summary.findings} 条发现`,
  }
}

/**
 * 渲染：findings 明细 + 规模 + 单维度的边界声明。
 *
 * 已知误报（项目 fp-store + 发布物种子）只标注、不删除——单维度结果是模型侧
 * 证据，删条目等于篡改证据；标出来才既保留原文又给出结论。
 *
 * @param {any} result
 * @param {string} [projectRoot] 项目根；为空时不读盘，只用种子
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderScan(result, projectRoot = '') {
  // 与 assertScan 同源：信封先解包。读不回来时明说「已落盘但读不回」，
  // 不能渲染成 0 条发现——那会被读成「扫描跑完且没发现问题」。
  const spillPath = spillPathOf(result)
  const payload = unwrapSpill(result)
  if (payload !== null) {
    result = payload
  } else if (spillPath.length > 0) {
    return [{
      type: 'text',
      text: [
        `单维度审计结果已落盘但读不回：${spillPath}`
          + (Number.isFinite(result?.chars) ? `（${result.chars} 字符）` : ''),
        '本次不给结论：载荷读不回来时既不能当成扫描失败，也不能当成 0 条发现。',
        '请确认该落盘文件可读且未损坏，或重跑一次 coderef_scan。',
      ].join('\n'),
    }]
  }
  const summary = isObject(result?.summary) ? result.summary : {}
  const findings = Array.isArray(result?.findings) ? result.findings : []
  const dimension = typeof result?.dimension === 'string' ? result.dimension : '?'
  const lines = []

  let matcher = null
  let fpError = ''
  if (typeof projectRoot === 'string' && projectRoot.length > 0) {
    try {
      matcher = createFpMatcher({ root: projectRoot })
    } catch (error) {
      fpError = String(error?.message ?? error)
    }
  }
  const matched = new Set()
  let knownCount = 0
  for (const finding of findings) {
    const entry = matchSafe(matcher, 'match', finding)
    if (entry !== null || isKnownFalsePositiveRule(ruleIdOfTitle(String(finding?.title ?? '')))) {
      knownCount += 1
      if (entry !== null) matched.add(finding)
    }
  }

  lines.push(
    `单维度审计 ${dimension}（${DIMENSION_LABELS[dimension] ?? dimension}）：`
    + `${summary.findings ?? findings.length} 条发现`
    + `（high ${summary.high ?? 0} / medium ${summary.medium ?? 0} / low ${summary.low ?? 0}），`
    + `扫了 ${summary.total_files ?? '?'} 个文件 / ${summary.total_lines ?? '?'} 行`,
  )
  if (knownCount > 0) {
    lines.push(`其中 ${knownCount} 条命中已知误报（known_false_positive）：按误报处理，不是必须修复项。`)
  }
  if (fpError.length > 0) {
    lines.push(`误报登记读不回来（${fpError}）：本次没有应用任何误报过滤，已登记条目暂时不可见。`)
  }

  if (findings.length === 0) {
    lines.push('')
    lines.push(`该维度没有发现问题。这是扫描跑完后的真实结论，不是"没扫到"。`)
  } else {
    lines.push('')
    for (const finding of findings.slice(0, 50)) {
      const where = finding?.file ? `${finding.file}${finding?.line ? `:${finding.line}` : ''}` : ''
      const known = matched.has(finding)
        || isKnownFalsePositiveRule(ruleIdOfTitle(String(finding?.title ?? '')))
      lines.push(`- [${finding?.tier ?? finding?.severity ?? '?'}] ${finding?.title ?? '未命名发现'}${known ? '（known_false_positive）' : ''}${where ? ` · ${where}` : ''}`)
      if (finding?.suggestion) lines.push(`  建议：${finding.suggestion}`)
    }
    if (findings.length > 50) lines.push(`…另有 ${findings.length - 50} 条发现未列出`)
  }

  lines.push('')
  lines.push('注：这是单一维度的结论，不能当全量审计结论；sca（依赖CVE）维度存在已知误报边界，命中项需人工复核。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/** matcher 安全调用：真抛错按未命中处理（不抑制）。 */
function matchSafe(matcher, method, finding) {
  if (matcher === null || typeof matcher?.[method] !== 'function') return null
  try {
    return matcher[method](finding) ?? null
  } catch {
    return null
  }
}

/** 协议层 spill 信封的落盘路径；不是信封时返回空串。 */
function spillPathOf(result) {
  return typeof result?.file_path === 'string' && result.file_path.length > 0 ? result.file_path : ''
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
