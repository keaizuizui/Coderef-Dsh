/**
 * 架构腐化诊断（`coderef_arch_audit`）—— 模型侧声明。
 *
 * 这是本族最危险的一个工具。实测：知识图谱存在但 **0 条 CALLS 边**时，内核照样
 * 返回 `ok:true`、`summary.health:10`、`health_label:"优秀"`，四类症状全部为 0，
 * **没有任何"数据不足"的提示**。零边既可能是"代码真的没有跨模块调用"，也可能是
 * "建图坏了"，内核分不清，却一律给正面结论。
 *
 * 所以这个声明的断言不看"内核有没有报错"，只看**驱动分数的数据量**：
 *   - 图谱缺失 → 判未通过（没数据就没有健康度）；
 *   - 调用边为 0 → 判未通过（这是建图失败的样子，不是架构优秀）；
 *   - 边数 > 0 → 才放行，并且渲染时永远把边数写在分数旁边，
 *     否则模型会把"10 分"当事实，而不是"基于 N 条边的 10 分"。
 */
import { isAbsolute, resolve } from 'node:path'
import { createKernelTool } from '../factory.js'
import { unwrapSpill } from './spill.js'

/** 四类架构症状在返回体里的字段名。 */
const SYMPTOM_FIELDS = ['cycles', 'god_modules', 'layer_violations', 'large_modules']

/** 单条环最多直接列出的成员数，超出后提示去 cycle_details 读完整列表。 */
const CYCLE_MEMBER_LIMIT = 10

/**
 * 本工具自己的内核调用上限。
 *
 * 注册表把全局的 auditTimeoutMs（默认 600s）发给每个声明，那是对全量审计的预算；
 * 一个只读图谱的诊断不该继承那个上限——真出问题时早失败比晚失败好。
 */
const TIMEOUT_CEILING_MS = 300_000

/**
 * 架构诊断工具的声明。
 * @param {object} options
 * @param {{ call: Function, available: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function archAuditToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_arch_audit',
    description: [
      '用户说「审查一下架构现状」「哪个模块是活跃真身、哪些是孤本」「只看诊断、不要替我决定」「这个项目架构现在健康吗」时调用本工具。',
      '架构腐化诊断：基于知识图谱的 CALLS + IMPORTS 边做模块级静态诊断，输出四类架构症状——',
      '循环依赖（cycles，含导入期环 import_cycles）、上帝模块（god_modules）、分层违例（layer_violations）、异常规模模块（large_modules），',
      '并聚合成 0–10 的架构健康度（summary.health）。纯静态、确定性，不调用模型，不替人做决定。',
      '',
      '结果里的健康度只在该项目**确实存在依赖边**时才有意义：调用边与导入边都为 0 时内核仍会给出"优秀"，',
      '那是建图失败的样子。本工具在零边时会拒绝输出结论，并在结论里写明依据了多少条调用边与导入边。',
      '可选 include_deferred=true：把函数内延迟导入（在函数体里 import）也计入导入期环（默认 false：只标注 deferred_import_refs，不参与环检测）。',
      '同步等待诊断完成再返回；相对路径会按项目根解析。若内核报错/未执行，会把 status、task_id 与真实 error 一起透出。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要诊断的目录（相对项目根或绝对路径）。省略则诊断项目根。',
        },
        include_deferred: {
          type: 'boolean',
          description: '是否把函数内延迟导入计入导入期环（默认 false，只标注 deferred_import_refs 不计入环）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_arch_audit',
    timeoutMs: Math.min(timeoutMs ?? TIMEOUT_CEILING_MS, TIMEOUT_CEILING_MS),
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const root = typeof ctx.projectRoot === 'function' ? ctx.projectRoot() : ctx.projectRoot
      const raw = typeof args?.path === 'string' && args.path.length > 0 ? args.path : root
      const mapped = {
        // 内核只接受绝对路径；相对路径在这里按项目根解析，别把 '.' 原样送进去。
        project_path: raw && !isAbsolute(raw) ? resolve(root, raw) : raw,
        // 内核默认后台化会先回 running；诊断要一次拿到终态。
        background: false,
      }
      if (args?.include_deferred !== undefined) {
        if (typeof args.include_deferred !== 'boolean') {
          throw new Error(`include_deferred 必须是布尔值（收到 ${JSON.stringify(args.include_deferred)}）`)
        }
        mapped.include_deferred = args.include_deferred
      }
      return mapped
    },
    assert: assertArchAudit,
    render: renderArchAudit,
  }
}

/**
 * 内容断言：健康度必须建立在真实的调用关系之上。
 *
 * @param {any} result 内核返回体
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertArchAudit(result) {
  // 大结果会被协议层 spill 成 {note,file_path,chars}：信封里没有 ok/status，
  // 直接断言只会得到"内核未说明原因"。先读回真实载荷，再判断。
  const payload = unwrapSpill(result)
  if (payload !== null) result = payload
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法判断架构诊断是否真的跑过' }
  }
  if (result.status === 'error') {
    const detail = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : (typeof result.message === 'string' && result.message.length > 0 ? result.message : '内核未说明原因')
    return { ok: false, reason: `内核明确报错：${detail}` }
  }
  if (result.ok !== true) {
    const why = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : (typeof result.summary === 'string' && result.summary.length > 0
        ? result.summary
        : (typeof result.message === 'string' && result.message.length > 0 ? result.message : ''))
    const state = typeof result.status === 'string' && result.status.length > 0
      ? `status=${result.status}` : '返回体缺少 ok:true'
    const task = typeof result.task_id === 'string' && result.task_id.length > 0
      ? `，task_id=${result.task_id}` : ''
    return {
      ok: false,
      reason: `架构诊断未产出结论（${state}${task}）：${why.length > 0 ? why : '内核没有给出 error/message/summary，无法说明未执行原因'}`
        + (result.status === 'running' ? '；不要重复调用本工具，请用 coderef_task_status 查询该 task_id' : ''),
    }
  }

  const stats = result.graph_stats
  if (!isObject(stats) || stats.has_kg !== true) {
    return {
      ok: false,
      reason: '知识图谱不存在（graph_stats.has_kg ≠ true），未产出架构健康度；'
        + '请先构建知识图谱（coderef_audit / coderef_memory(action=sync)）',
    }
  }

  const edges = stats.calls_edges
  if (typeof edges !== 'number' || !Number.isFinite(edges)) {
    return {
      ok: false,
      reason: '返回体缺少 graph_stats.calls_edges（调用边数），无法判断健康度由多少数据支撑',
    }
  }
  // 导入边是新口径：旧内核没有该字段时按 0 处理，保持向后兼容。
  const rawImportEdges = stats.imports_edges
  const importEdges = typeof rawImportEdges === 'number' && Number.isFinite(rawImportEdges)
    ? rawImportEdges
    : 0
  if (edges + importEdges === 0) {
    return {
      ok: false,
      reason: `图谱零条边（calls_edges=${edges}、imports_edges=${importEdges}），架构健康度不可评：`
        + '零边既可能是代码确实没有跨模块依赖，也可能是建图失败——内核在零边时仍会给满分，不能把它当成架构结论',
    }
  }
  const inGraph = stats.modules_in_call_graph
  const inImportGraph = typeof stats.modules_in_import_graph === 'number'
    ? stats.modules_in_import_graph
    : 0
  if (typeof inGraph === 'number' && inGraph === 0 && inImportGraph === 0) {
    return {
      ok: false,
      reason: '图谱零条边（modules_in_call_graph=0、modules_in_import_graph=0，模块未进入依赖图），架构健康度不可评：'
        + '可能是建图失败，不是代码健康',
    }
  }

  const summary = result.summary
  if (!isObject(summary)) {
    return { ok: false, reason: '返回体缺少 summary，无法读取健康度与四类症状计数' }
  }
  if (typeof summary.health !== 'number' || !Number.isFinite(summary.health)) {
    return {
      ok: false,
      reason: `返回体 summary.health 不是数值（${JSON.stringify(summary.health)}），健康度不可评`
        + '（可能内核判定为"无代码可评"）',
    }
  }
  if (typeof summary.health_label !== 'string' || summary.health_label.length === 0) {
    return { ok: false, reason: '返回体缺少 summary.health_label，无法读出健康度结论' }
  }
  for (const field of SYMPTOM_FIELDS) {
    if (!Array.isArray(result[field])) {
      return { ok: false, reason: `返回体缺少 ${field} 列表，四类架构症状没有真正计算出来` }
    }
  }

  return {
    ok: true,
    summary: `架构健康度 ${summary.health}（${summary.health_label}），依据 ${edges} 条调用边、${importEdges} 条导入边`,
  }
}

/**
 * 渲染：分数永远与它的样本量一起出现。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderArchAudit(result) {
  // 与 assert 同源：信封解包后再渲染，否则模型只看到"没有结果"。
  const payload = unwrapSpill(result)
  if (payload !== null) result = payload
  // render 是可被单独调用的：null 或缺失健康度的输入不该让渲染层抛异常。
  if (!isObject(result) || !isObject(result.summary) || typeof result.summary.health !== 'number') {
    return [{ type: 'text', text: '这次没有可展示的架构诊断结果。' }]
  }
  const stats = isObject(result?.graph_stats) ? result.graph_stats : {}
  const summary = isObject(result?.summary) ? result.summary : {}
  const lines = []

  const importCycles = typeof summary.import_cycles === 'number' ? summary.import_cycles : 0
  if (importCycles > 0) {
    lines.push(`导入期环 ${importCycles} 处（模块 import 关系互相成环，运行到导入阶段即可能死锁/循环加载）`)
  }
  const deferredRefs = Array.isArray(result.deferred_import_refs) ? result.deferred_import_refs.length : 0
  if (deferredRefs > 0) {
    lines.push(`函数内延迟导入 ${deferredRefs} 处（默认只标注、不计入导入期环；include_deferred=true 时才计入）`)
  }
  lines.push(`架构健康度 ${summary.health} / 10（${summary.health_label}）`)
  const importEdges = typeof stats.imports_edges === 'number' ? stats.imports_edges : 0
  lines.push(
    `依据：${stats.calls_edges ?? '?'} 条调用边、${importEdges} 条导入边，`
    + `参与调用图的模块 ${stats.modules_in_call_graph ?? '?'} 个`
    + `、参与导入图的模块 ${stats.modules_in_import_graph ?? '?'} 个`
    + `（图谱节点 ${stats.nodes ?? '?'} 个）`,
  )
  lines.push('')
  lines.push(
    `循环依赖 ${countOf(summary.cycles, result.cycles)} · 导入期环 ${importCycles}`
    + ` · 调用环 ${countOf(summary.call_cycles, result.call_cycles)}`
    + ` · 上帝模块 ${countOf(summary.god_modules, result.god_modules)}`
    + ` · 分层违例 ${countOf(summary.layer_violations, result.layer_violations)}`
    + ` · 大文件 ${countOf(summary.large_modules, result.large_modules)}`,
  )

  const details = []
  const cycleDetails = asArray(result.cycle_details)
  asArray(result.cycles).forEach((cycle, index) => {
    const detail = isObject(cycleDetails[index]) ? cycleDetails[index] : {}
    const members = asArray(detail.modules).length > 0 ? asArray(detail.modules) : asArray(cycle)
    const size = typeof detail.size === 'number' ? detail.size : members.length
    const kind = cycleKindLabel(detail.kind)
    const shown = members.slice(0, CYCLE_MEMBER_LIMIT)
    let line = `- 循环依赖[${kind}]（${size} 个模块）：${shown.join('、') || '未提供成员'}`
    if (members.length > CYCLE_MEMBER_LIMIT) {
      line += ` … 共 ${size} 个，完整列表见 cycle_details`
    }
    details.push(line)
    const minCycle = asArray(detail.min_cycle)
    if (minCycle.length >= 2) {
      details.push(`  最小真环：${minCycle.join(' → ')}`)
    }
    if (detail.hint_large_scc === true) {
      details.push('  提示：该环节点数较多，可能是整个子图被圈为强连通分量而非局部循环，请核对是否真需重构')
    }
  })
  for (const god of asArray(result.god_modules)) {
    details.push(`- 上帝模块：${god?.module ?? '?'}（扇出 ${god?.fan_out ?? '?'} / 扇入 ${god?.fan_in ?? '?'}）`)
  }
  for (const violation of asArray(result.layer_violations)) {
    details.push(`- 分层违例：${violation?.from ?? '?'} → ${violation?.to ?? '?'}（${violation?.reason ?? '未说明'}）`)
  }
  for (const large of asArray(result.large_modules)) {
    details.push(`- 大文件：${large?.module ?? '?'}（${large?.symbols ?? '?'} 个符号）`)
  }
  if (details.length > 0) {
    lines.push('')
    lines.push(...details.slice(0, 40))
    if (details.length > 40) lines.push(`…另有 ${details.length - 40} 条同类症状未列出`)
  }

  lines.push('')
  lines.push('注：健康度由调用图与导入图共同驱动，上面标注的边数就是这个分数的样本量；样本太小则分数不可信。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 把 cycle_details.kind 翻成人能读的来源标签。 */
function cycleKindLabel(kind) {
  if (kind === 'import+call') return '导入+调用'
  if (kind === 'import') return '导入'
  if (kind === 'call') return '调用'
  return '未标注'
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {any} value
 * @returns {any[]}
 */
function asArray(value) {
  return Array.isArray(value) ? value : []
}

/**
 * @param {any} counted kernel's own count
 * @param {any} list the list it came from
 * @returns {string}
 */
function countOf(counted, list) {
  if (typeof counted === 'number') return String(counted)
  return String(asArray(list).length)
}
