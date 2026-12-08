/**
 * Model-facing declaration for `coderef_dispatch_metrics`: the system proving
 * it is actually doing its job.
 *
 * The kernel reads the audit log the plugin has been writing and aggregates it
 * into gate hit rates, block reasons, memory injection rates and freshness
 * events. That is only worth showing if the numbers mean something — and the
 * measured failure mode of this tool is that they often do not.
 *
 * The failure: with no audit log on disk, the kernel answers
 * `{status:'ok', total_calls:0, gate:{checked:0, hits:0, hit_rate:0}}` plus a
 * generic note about where the numbers come from. Read as a health signal,
 * "0 checked / 0 hits" says the system is clean. It says nothing of the sort:
 * it says *nothing was ever measured*. Zero and unmeasured are different
 * facts, and only one of them is good news.
 *
 * So this declaration treats "no records" as its own outcome. The content
 * assertion checks the fields that carry the numbers and their internal
 * consistency, and the renderer never turns an unmeasurable rate into a zero
 * percentage — it says the rate is not computable and why.
 */
import { createKernelTool } from '../factory.js'
import { kernelErrorReason } from '../registry.js'

/**
 * @param {object} options
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any>, available: boolean }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createDispatchMetricsToolDefinition({ backend, projectRoot, timeoutMs = 60_000 }) {
  return createKernelTool(dispatchMetricsToolSpec({ backend, projectRoot, timeoutMs })).definition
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
export function dispatchMetricsToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  return {
    name: 'coderef_dispatch_metrics',
    description: [
      '读取本项目的审计日志并聚合为观测指标：闸门命中率、违约/阻断 Top、记忆注入命中率、',
      '新鲜度事件与刷新动作 Top、scope 生效次数、调度任务结局。',
      '用于回答「这些防护真的在拦、记忆真的在注入吗」——只统计 .coderef/audit_log 实际落盘的记录。',
      '注意：没有审计记录时返回的是「尚无审计记录、命中率不可算」，不是 0%——',
      '未测量不等于零问题，请勿把不可算读成健康。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        days: {
          type: 'integer',
          description: '统计最近 N 天的记录（默认 7 天）。',
        },
        path: {
          type: 'string',
          description: '要统计的项目目录（相对项目根或绝对路径）。省略则统计当前项目。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_dispatch_metrics',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      const days = Number(args?.days)
      return {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        days: Number.isFinite(days) && days > 0 ? Math.trunc(days) : 7,
        background: false,
      }
    },
    assert: assertDispatchMetricsResult,
    render: result => [{ type: 'text', text: shapeDispatchMetrics(result) }],
  }
}

/**
 * The content assertion for an observation answer.
 *
 * It checks the fields that carry the numbers (they must be there, and they
 * must be numbers), and the relations between them — hits cannot exceed
 * checks, injected memory cannot exceed available memory, and the kernel's own
 * hit rates must agree with the raw counts they are computed from. A rate
 * that disagrees with its own numerator is a number nobody should read.
 *
 * The "no records" case is not a failure: the kernel answered truthfully and
 * said there is nothing to measure. It is passed with an explicit label, so
 * the renderer can say the rate is not computable instead of printing 0%.
 *
 * @param {any} result the kernel answer
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertDispatchMetricsResult(result) {
  const kernelError = kernelErrorReason(result)
  if (kernelError !== null) return { ok: false, reason: kernelError }
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断观测指标' }
  }

  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return { ok: true, summary: `观测不可用：${result.error ?? '内核报错'}` }
  }

  if (result.status !== 'ok') {
    return { ok: false, reason: `内核返回 status=${JSON.stringify(result.status)}，不是 ok，无法判断观测是否真的统计过` }
  }

  const totalCalls = result.total_calls
  if (typeof totalCalls !== 'number' || !Number.isFinite(totalCalls) || totalCalls < 0) {
    return { ok: false, reason: '返回体缺少 total_calls（落盘记录条数），无法判断有没有数据' }
  }

  const gate = result.gate
  if (gate === null || typeof gate !== 'object' || Array.isArray(gate)) {
    return { ok: false, reason: '返回体缺少 gate 块，闸门命中率无从谈起' }
  }
  for (const key of ['checked', 'hits', 'hit_rate']) {
    if (typeof gate[key] !== 'number' || !Number.isFinite(gate[key])) {
      return { ok: false, reason: `gate.${key} 不是数字，无法计算闸门命中率` }
    }
  }
  if (gate.hits > gate.checked) {
    return { ok: false, reason: `gate.hits=${gate.hits} 大于 gate.checked=${gate.checked}，闸门计数自相矛盾` }
  }
  if (gate.checked > totalCalls) {
    return { ok: false, reason: `gate.checked=${gate.checked} 大于 total_calls=${totalCalls}，闸门计数与落盘记录矛盾` }
  }
  if (gate.checked > 0 && Math.abs(gate.hit_rate - gate.hits / gate.checked) > 0.01) {
    return {
      ok: false,
      reason: `gate.hit_rate=${gate.hit_rate} 与 ${gate.hits}/${gate.checked} 不一致，命中率不可信`,
    }
  }

  const memory = result.memory
  if (memory === null || typeof memory !== 'object' || Array.isArray(memory)) {
    return { ok: false, reason: '返回体缺少 memory 块，记忆注入命中率无从谈起' }
  }
  for (const key of ['injected', 'available', 'hit_rate']) {
    if (typeof memory[key] !== 'number' || !Number.isFinite(memory[key])) {
      return { ok: false, reason: `memory.${key} 不是数字，无法计算记忆注入命中率` }
    }
  }
  if (memory.available > memory.injected) {
    return { ok: false, reason: `memory.available=${memory.available} 大于 memory.injected=${memory.injected}，记忆计数自相矛盾` }
  }
  if (memory.injected > 0 && Math.abs(memory.hit_rate - memory.available / memory.injected) > 0.01) {
    return {
      ok: false,
      reason: `memory.hit_rate=${memory.hit_rate} 与 ${memory.available}/${memory.injected} 不一致，注入命中率不可信`,
    }
  }

  const blocked = result.blocked
  if (blocked === null || typeof blocked !== 'object' || Array.isArray(blocked)) {
    return { ok: false, reason: '返回体缺少 blocked 块，违约统计无从谈起' }
  }
  if (typeof blocked.count !== 'number' || !Number.isFinite(blocked.count)) {
    return { ok: false, reason: 'blocked.count 不是数字，无法判断违约次数' }
  }

  const freshness = result.freshness
  if (freshness === null || typeof freshness !== 'object' || Array.isArray(freshness)) {
    return { ok: false, reason: '返回体缺少 freshness 块，新鲜度事件无从谈起' }
  }
  for (const key of ['stale_calls', 'code_newer_calls', 'refresh_events']) {
    if (typeof freshness[key] !== 'number' || !Number.isFinite(freshness[key])) {
      return { ok: false, reason: `freshness.${key} 不是数字，无法判断新鲜度事件` }
    }
  }

  // The one case that must never be dressed up as a measurement.
  if (totalCalls === 0) {
    return { ok: true, summary: '尚无审计记录，闸门命中率不可算' }
  }

  const checked = gate.checked
  const injected = memory.injected
  const parts = [`${totalCalls} 条落盘记录`]
  parts.push(checked > 0
    ? `闸门命中率 ${percent(gate.hits / gate.checked)}（检查 ${checked} 次 / 命中 ${gate.hits} 次）`
    : '闸门命中率不可算（无闸门检查记录）')
  parts.push(injected > 0
    ? `注入命中率 ${percent(memory.available / memory.injected)}`
    : '注入命中率不可算（无注入记录）')
  return { ok: true, summary: parts.join('，') }
}

/**
 * Render the observation answer for the model.
 *
 * @param {any} result the kernel answer
 * @returns {string}
 */
export function shapeDispatchMetrics(result) {
  if (result === null || typeof result !== 'object') return '观测聚合未返回结果。'

  if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
    return `观测不可用：${result.error ?? '未知错误'}。本次没有拿到任何指标，命中率不可算。`
  }

  const totalCalls = Number(result.total_calls)
  if (!Number.isFinite(totalCalls)) return '观测聚合返回体不可识别，命中率不可算。'

  if (totalCalls === 0) {
    return [
      '尚无审计记录，闸门命中率不可算。',
      '本项目 .coderef/audit_log 里没有落盘记录：这说明还没有任何调用被记录过，',
      '而不是「防护没有拦住任何东西」。要拿到真实数字，先让插件跑过一轮工具调用。',
    ].join('\n')
  }

  const gate = result.gate ?? {}
  const memory = result.memory ?? {}
  const blocked = result.blocked ?? {}
  const freshness = result.freshness ?? {}
  const scope = result.scope ?? {}
  const dispatcher = result.dispatcher ?? {}

  const lines = [`观测聚合：最近 ${result.window_days ?? '?'} 天，落盘记录 ${totalCalls} 条。`]

  lines.push(Number(gate.checked) > 0
    ? `闸门命中率 ${percent(Number(gate.hits) / Number(gate.checked))}（检查 ${gate.checked} 次 / 命中 ${gate.hits} 次）。`
    : '闸门命中率不可算：有落盘记录，但没有一条带闸门检查。')
  const gateTop = topLines(gate.top)
  if (gateTop.length > 0) lines.push(`命中闸门 Top：${gateTop.join('、')}。`)

  lines.push(`违约/阻断 ${blocked.count ?? '?'} 次。`)
  const reasons = topLines(blocked.top_reasons)
  if (reasons.length > 0) lines.push(`阻断原因 Top：${reasons.join('、')}。`)

  lines.push(Number(memory.injected) > 0
    ? `记忆注入命中率 ${percent(Number(memory.available) / Number(memory.injected))}（注入 ${memory.injected} 次 / 可用 ${memory.available} 次）。`
    : '记忆注入命中率不可算：没有会话注入过记忆。')

  lines.push(`新鲜度事件 ${freshness.refresh_events ?? '?'} 次（陈旧 ${freshness.stale_calls ?? '?'} / 代码更新 ${freshness.code_newer_calls ?? '?'}）。`)
  const refreshTop = topLines(freshness.top_refresh_actions)
  if (refreshTop.length > 0) lines.push(`刷新动作 Top：${refreshTop.join('、')}。`)

  if (Number(scope.calls_with_rules) > 0) {
    lines.push(`scope 生效 ${scope.calls_with_rules} 次（单次最多 ${scope.max_rules ?? '?'} 条规则）。`)
  }
  if (Number(dispatcher.total) > 0) {
    const byStatus = Object.entries(dispatcher.by_status ?? {}).map(([k, v]) => `${k}=${v}`).join('、')
    lines.push(`调度任务结局：共 ${dispatcher.total} 个${byStatus.length > 0 ? `（${byStatus}）` : ''}。`)
  }

  if (typeof result.note === 'string' && result.note.length > 0) lines.push(`说明：${result.note}`)
  return lines.join('\n')
}

/**
 * Format a kernel `[{key, count}]` list as `key(count)` pairs.
 *
 * @param {any} entries
 * @returns {string[]}
 */
function topLines(entries) {
  if (!Array.isArray(entries)) return []
  const out = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue
    const key = typeof entry.key === 'string' ? entry.key : ''
    if (key.length === 0) continue
    out.push(`${key}(${entry.count ?? '?'})`)
  }
  return out
}

/**
 * A rate as a percentage, rounded to a whole number.
 *
 * @param {number} ratio
 * @returns {string}
 */
function percent(ratio) {
  const value = Number(ratio)
  if (!Number.isFinite(value)) return '不可算'
  return `${Math.round(value * 100)}%`
}
