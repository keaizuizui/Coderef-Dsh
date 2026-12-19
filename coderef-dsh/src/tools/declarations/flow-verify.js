/**
 * 流程合规验证（`coderef_flow_verify`）—— 模型侧声明。
 *
 * 回答的是"我期待的流程 B→C→D，项目里真的按这条管线跑吗"：拿入口 A 的调用闭包，
 * 逐步骤核对期望步骤在不在链上、顺序能不能推出来。
 * 状态语义：ordered=调用链确证（含顺序）/ in_pipeline=在管线但顺序未确证（可能并行）/
 * outside=管线外或动态调用 / missing=项目里根本没这个符号。
 *
 * 这个工具会**静默吞路径**，而且它有两种"找不到"：
 *   - 图谱缺失 → 内核返回 `graph_stats.has_kg: false`，summary 是"知识图谱不存在"；
 *   - 入口确实不存在 → `entry.found: false`，summary 是"入口未找到: X"。
 *
 * 这两者长得几乎一样，但结论完全不同：前者是"还没建图，别下结论"，
 * 后者是"你的入口名写错了，图谱里没有这个符号"（内核还会给相近符号候选）。
 * 混起来会让常驻层把"图谱没建"误判成"入口写错了"，把真正要修的东西修错地方。
 *
 * 所以断言把这两件事分开：
 *   - 图谱缺失 → 判为**未通过**：没有图谱就没有流程结论，只有前置动作；
 *   - 入口确实找不到 → 判为**通过**，但渲染时必须点明"是入口名的问题，不是图谱的问题"，
 *     并把相近符号带上，否则模型还是会当成流程不合规。
 */
import { createKernelTool } from '../factory.js'
import { spillUnreadableReason, unpackSpill } from './spill.js'

/** 内核给出的步骤状态。 */
const STEP_STATUSES = ['ordered', 'in_pipeline', 'outside', 'missing']

/**
 * 本工具自己的内核调用上限。
 *
 * 注册表把全局的 auditTimeoutMs（默认 600s）发给每个声明，那是对全量审计的预算。
 * 流程验证在图谱缺失时会先自动构建图谱（内核 ensure_kg），那一步可能很慢，
 * 所以给它留出与图谱查询同级的余量，但仍低于全量审计。
 */
const TIMEOUT_CEILING_MS = 300_000

/**
 * 流程合规验证工具的声明。
 * @param {object} options
 * @param {{ call: Function, available: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function flowVerifyToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_flow_verify',
    description: [
      '流程合规验证：验证"入口 A 的调用管线是否覆盖期望步骤 B→C→D"，确认数据真的按这条管线走。',
      '纯静态、确定性，数据只来自知识图谱的 CALLS 边，不调用模型。',
      '',
      'entry 建议传 相对目录名.符号名（如 业务工具.main），前缀命中文件路径即定位；',
      '也支持 模块.函数（如 pipeline_runner.audit）消除同名歧义。',
      'steps 传期望步骤的符号关键词（编程 AI 需先把中文期望步骤映射为代码符号）。',
      '',
      '状态语义：ordered=调用链确证（含顺序）；in_pipeline=在管线但顺序未确证（可能并行）；',
      'outside=管线外或动态调用，需复核；missing=项目内无对应符号。',
      '静态图谱对动态注册/反射的调用天然不完整，"未被确证"不等于"流程错误"。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        entry: {
          type: 'string',
          description: '入口符号，建议传 相对目录名.符号名（如 业务工具.main）。',
        },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: '期望步骤的符号关键词列表，按期望执行顺序排列，如 ["analyze_project","build_graph","render"]。',
        },
        depth: {
          type: 'integer',
          description: '调用链搜索深度，默认 8。',
        },
        path: {
          type: 'string',
          description: '要验证的项目目录（相对项目根或绝对路径）。省略则验证项目根。',
        },
      },
      required: ['entry', 'steps'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_flow_verify',
    timeoutMs: Math.min(timeoutMs ?? TIMEOUT_CEILING_MS, TIMEOUT_CEILING_MS),
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const entry = typeof args?.entry === 'string' ? args.entry.trim() : ''
      if (entry.length === 0) {
        throw new Error('缺少 entry：请传入口符号，建议用 相对目录名.符号名，如 业务工具.main')
      }
      const steps = Array.isArray(args?.steps)
        ? args.steps.filter(item => typeof item === 'string' && item.trim().length > 0)
        : []
      if (steps.length === 0) {
        throw new Error('缺少 steps：请按期望执行顺序给出步骤符号关键词列表，如 ["analyze_project","build_graph","render"]')
      }
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        entry,
        steps,
      }
      if (typeof args?.depth === 'number' && Number.isFinite(args.depth)) {
        mapped.depth = args.depth
      }
      return mapped
    },
    assert: assertFlowVerify,
    render: renderFlowVerify,
  }
}

/**
 * 内容断言：把"图谱缺失"和"入口没找到"分开。
 *
 * 先解协议层 spill 信封：步骤多时整份答案落盘，信封里既没有 graph_stats
 * 也没有 entry。不先解包，一份正常答案会被判成「内核没有返回结构化对象」；
 * 读不回时 fail-closed，并把路径写进理由。
 *
 * @param {any} raw 内核返回体（可能是 spill 信封）
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertFlowVerify(raw) {
  const read = unpackSpill(raw)
  if (read.kind === 'unreadable') {
    return { ok: false, reason: spillUnreadableReason(read, '流程验证结果') }
  }
  const result = read.value
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法判断流程验证是否真的跑过' }
  }
  if (result.status === 'error') {
    return { ok: false, reason: `内核明确报错，流程验证未完成：${String(result.error ?? '未知错误')}` }
  }

  const stats = isObject(result.graph_stats) ? result.graph_stats : null

  // 情况一：图谱缺失。内核在 verify_flow 顶层就会返回这一支，
  // entry.found 同时是 false —— 但那是图谱缺失的连带结果，不是"入口写错了"。
  if (stats !== null && stats.has_kg === false) {
    const why = typeof result.summary === 'string' ? result.summary : `图谱缺失（${stats.db ?? '路径未知'}）`
    return {
      ok: false,
      reason: `知识图谱不存在，流程验证无法进行：${why}。`
        + '这是建图前置未完成，不是"入口没找到"也不是"流程不合规"；'
        + '请先构建知识图谱（coderef_audit / coderef_memory(action=sync)）',
    }
  }

  if (!isObject(result.entry)) {
    return { ok: false, reason: '返回体缺少 entry，无法判断入口是否定位成功' }
  }

  // 情况二：入口确实没找到。图谱在场（内核能走到查符号这一步才返回这一支），
  // 但没有这个符号 —— 这是"入口名写错了"，是可行动的真实结论。
  // 它同样没有产出任何流程结论，所以判为未通过；但理由必须说清是入口名的问题，
  // 并带上相近符号，否则模型会误以为是流程不合规。
  if (result.entry.found !== true) {
    const suggestions = Array.isArray(result.entry.suggestions) ? result.entry.suggestions : []
    const hint = suggestions.length > 0
      ? `；相近符号：${suggestions.join('、')}（请用 相对目录名.符号名 精确指定，如 业务工具.main）`
      : '；请用 相对目录名.符号名 精确指定，如 业务工具.main'
    return {
      ok: false,
      reason: `入口未找到：${result.entry.spec ?? '未提供'}——知识图谱在场但图谱里没有这个符号，`
        + `属入口名写错，不是流程不合规，也没有产生任何流程结论${hint}`,
    }
  }

  // 情况三：入口定位成功，核对步骤。
  if (!Array.isArray(result.steps)) {
    return { ok: false, reason: '返回体缺少 steps 数组，无法判断期望步骤有没有被核对' }
  }
  for (const step of result.steps) {
    if (!isObject(step) || typeof step.keyword !== 'string') {
      return { ok: false, reason: '返回体 steps 中有缺少 keyword 的条目，步骤核对结果不完整' }
    }
    if (!STEP_STATUSES.includes(step.status)) {
      return {
        ok: false,
        reason: `返回体步骤「${step.keyword}」的状态 ${JSON.stringify(step.status)} 不在已知状态集内，结论无法解读`,
      }
    }
  }
  if (typeof result.ok !== 'boolean') {
    return { ok: false, reason: '返回体缺少 ok 布尔结论，无法判断流程是否覆盖期望步骤' }
  }
  if (typeof result.order_confirmed !== 'boolean') {
    return { ok: false, reason: '返回体缺少 order_confirmed，无法区分"覆盖了"和"覆盖了但顺序未定"' }
  }
  if (stats === null || typeof stats.calls_edges !== 'number') {
    return { ok: false, reason: '返回体缺少 graph_stats.calls_edges，无法说明这次核对基于多大的调用图' }
  }
  if (result.param_contract_in_entry !== undefined && !Array.isArray(result.param_contract_in_entry)) {
    return { ok: false, reason: '返回体 param_contract_in_entry 不是数组，参数契约核验结果无法解读' }
  }

  const confirmed = result.steps.filter(step => step.status === 'ordered').length
  return {
    ok: true,
    summary: `入口已定位，${result.steps.length} 个期望步骤中 ${confirmed} 个顺序确证`
      + `（${stats.calls_edges} 条调用边）${result.order_confirmed ? '' : '，顺序未完全确证'}`,
  }
}

/**
 * 渲染：步骤状态逐条列出，并注明结论的边界。与 assert 一样先解 spill 信封。
 * @param {any} raw
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderFlowVerify(raw) {
  const read = unpackSpill(raw)
  if (read.kind === 'unreadable') {
    return [{ type: 'text', text: spillUnreadableReason(read, '流程验证结果') }]
  }
  const result = read.value
  const entry = isObject(result?.entry) ? result.entry : {}
  const stats = isObject(result?.graph_stats) ? result.graph_stats : {}
  const steps = Array.isArray(result?.steps) ? result.steps : []
  const lines = []

  // 入口没找到：必须把"入口名的问题"和"图谱的问题"分开说。
  if (entry.found !== true) {
    lines.push(`入口未找到：${entry.spec ?? '未提供'}`)
    lines.push('')
    lines.push('注意：这是"知识图谱在场、但图谱里没有这个符号"，属于入口名写错，不是流程不合规，也不是图谱缺失。')
    const suggestions = Array.isArray(entry.suggestions) ? entry.suggestions : []
    if (suggestions.length > 0) {
      lines.push('相近符号：')
      for (const suggestion of suggestions) lines.push(`- ${suggestion}`)
      lines.push('请用 相对目录名.符号名 精确指定，例如 业务工具.main。')
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }

  lines.push(`入口：${entry.spec ?? '?'} → ${entry.node ?? '（未回显节点）'}`)
  if (typeof stats.calls_edges === 'number') {
    lines.push(`图谱：${stats.nodes ?? '?'} 个节点，${stats.calls_edges} 条调用边`)
  }
  lines.push(`期望步骤 ${steps.length} 个：`)

  const marks = { ordered: '[OK]', in_pipeline: '[~]', outside: '[?]', missing: '[X]' }
  const labels = { ordered: '确证', in_pipeline: '在管线', outside: '存疑', missing: '缺失' }
  lines.push('')
  for (const step of steps) {
    lines.push(`${marks[step.status] ?? '[?]'}${labels[step.status] ?? step.status} 「${step.keyword}」`)
    if (step.reason) lines.push(`    原因：${step.reason}`)
    if (step.node) lines.push(`    证据：${step.node}`)
    if (step.status === 'outside' && Array.isArray(step.candidates) && step.candidates.length > 0) {
      lines.push(`    候选中：${step.candidates.slice(0, 5).join('; ')}`)
      lines.push('    指引：沿候选符号的调用点复核，或在运行时打点确认是否真的被调用。')
    }
  }

  const broken = Array.isArray(result?.param_contract_in_entry) ? result.param_contract_in_entry : []
  if (broken.length > 0) {
    lines.push('')
    lines.push(`参数契约断裂 ${broken.length} 处（在入口调用闭包内，运行时必然 TypeError，需修）`)
  }

  lines.push('')
  if (result?.ok === true && result?.order_confirmed === true) {
    lines.push('结论：全部期望步骤都在入口调用链上确证（含顺序）。')
  } else if (result?.ok === true) {
    lines.push('结论：步骤均确认在入口调用链上，但存在顺序未确证（可能并行），需结合入口调度代码或运行时复核顺序。')
  } else {
    lines.push('结论：存在缺失/存疑/契约断裂的步骤，需结合动态运行复核，或确认期望流程与实现是否一致。')
  }
  lines.push('注意：静态图谱对动态注册/反射/运行时拼装的调用天然不完整，"未被确证"不代表流程错误，只代表需要进一步核验。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
