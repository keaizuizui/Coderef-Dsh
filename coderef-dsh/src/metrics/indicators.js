/**
 * 指标计算与自洽检查（阶段四批次 D）。
 *
 * 四个本名指标只用白名单里已经落盘的证据；算不出就报「不可算」。
 * 四个近似口径一律改名并带 isApproximation / proxyFor，绝不冒充本名。
 *
 * 自洽检查（每个指标都过一遍 finalizeMetric）：
 *   1. 分母为 0 却输出非 null —— 视为实现 bug，直接抛错；
 *   2. 分子大于分母 —— trustworthy:false，reason「不可信：分子大于分母」；
 *   3. 从原始计数重算的 rate 与输出值差 > 0.01 —— trustworthy:false。
 *
 * 特别注意：内部闸门通过率从原始计数重算，绝不消费内核预计算的命中率字段
 * （内核在无检查时会把它写成 0，是「0 拦截=健康」误读的源头）。
 */
import { join } from 'node:path'

import { createDenialLog } from '../observation/denial-log.js'
import { createRuleLedger } from '../observation/rule-ledger.js'
import { expiredEntries, loadFpStore, summarizeEntries } from '../report/fp-store.js'
import { createMetricsCollector } from './collector.js'

/** 本名指标名（中文，用户可见）。 */
export const INDICATOR_NAMES = Object.freeze({
  compliance: '规范遵守率',
  drift: '跑偏率',
  rework: '返工率',
  firstPass: '验一次通过率',
})

/** 近似口径名（英文标识，刻意不与本名同名）。 */
export const APPROXIMATION_NAMES = Object.freeze({
  kernelGate: 'kernel_gate_pass_rate',
  abnormalTerminal: 'task_abnormal_terminal_rate',
  inTurnRewrite: 'in_turn_rewrite_rate',
  completion: 'task_completion_rate',
})

/**
 * 自洽检查。零分母时 value 必须是 null，否则抛错（这是代码 bug，不是数据问题）。
 * @param {Record<string, any>} metric
 * @returns {Record<string, any>}
 */
export function finalizeMetric(metric) {
  const denominator = Number(metric?.denominator ?? 0)
  const numerator = Number(metric?.numerator ?? 0)

  if (denominator === 0) {
    if (metric?.value !== null) {
      throw new Error(`${String(metric?.name ?? '指标')}：零分母却输出了非 null 值（实现 bug）`)
    }
    return { ...metric, value: null, trustworthy: true, reason: String(metric?.reason ?? '不可算：分母为 0') }
  }
  if (numerator > denominator) {
    return { ...metric, trustworthy: false, reason: '不可信：分子大于分母' }
  }
  if (metric?.value !== null && Math.abs(Number(metric.value) - numerator / denominator) > 0.01) {
    return { ...metric, trustworthy: false, reason: '不可信：数值与原始计数重算结果不一致' }
  }
  return { ...metric, trustworthy: true }
}

/**
 * @param {object} spec
 * @returns {Record<string, any>} 尚未过自洽检查的指标
 */
function metric({ name, numerator, denominator, window, source_fields, reason, extra }) {
  return {
    name,
    value: denominator > 0 ? numerator / denominator : null,
    numerator,
    denominator,
    window,
    source_fields,
    ...(reason ? { reason } : {}),
    ...(extra ?? {}),
  }
}

/** 有绑定文件的会话 = 已确认意图约束下的会话；无绑定就是无约束，不伪造默认 L0。 */
function boundSessionsOf(raw) {
  return new Set((raw?.bindings ?? []).map(binding => String(binding?.session ?? '')).filter(Boolean))
}

/** 规范遵守率：受约束调用里没被 deny 的比例。 */
function complianceRate(raw) {
  const bound = boundSessionsOf(raw)
  const governed = (raw?.auditRecords ?? []).filter(record => bound.has(String(record?.session ?? ''))).length
  const denied = (raw?.guardEvents ?? []).filter(event =>
    event?.kind === 'guard_denial' && bound.has(String(event?.session ?? '')),
  ).length
  return metric({
    name: INDICATOR_NAMES.compliance,
    numerator: Math.max(0, governed - denied),
    denominator: governed,
    window: raw?.window ?? '7d',
    source_fields: ['audit_log.session', 'intent.session', 'dsh-guard.kind', 'dsh-guard.intent_id'],
    reason: governed === 0 ? '不可算：窗口内没有受已确认意图约束的调用（governed=0）' : undefined,
  })
}

/** 跑偏率：出现可判定冲撞的「有绑定」会话占比；无绑定会话单列，不进分母。 */
function driftRate(raw) {
  const bound = boundSessionsOf(raw)
  const denials = (raw?.guardEvents ?? []).filter(event => event?.kind === 'guard_denial')
  const sessions = denials.map(event => String(event?.session ?? 'global'))
  const deviant = new Set(sessions.filter(session => bound.has(session)))
  const unboundSessions = [...new Set(sessions.filter(session => !bound.has(session)))].sort()
  const denominator = bound.size
  return metric({
    name: INDICATOR_NAMES.drift,
    numerator: deviant.size,
    denominator,
    window: raw?.window ?? '7d',
    source_fields: ['intent.session', 'dsh-guard.session', 'dsh-guard.kind', 'dsh-guard.rule_id'],
    reason: denominator === 0 ? '不可算：窗口内没有已绑定任务范围的会话' : undefined,
    extra: { unboundSessions },
  })
}

/** 返工率：git 历史里同一路径多轮修改的文件占比（明确标注为 git 近似口径）。 */
function reworkRate(raw) {
  /** @type {Map<string, number>} */
  const counts = new Map()
  for (const entry of raw?.gitFiles ?? []) {
    const path = String(entry ?? '').trim()
    if (path.length === 0) continue
    counts.set(path, (counts.get(path) ?? 0) + 1)
  }
  const denominator = counts.size
  let numerator = 0
  for (const count of counts.values()) if (count >= 2) numerator += 1
  return metric({
    name: INDICATOR_NAMES.rework,
    numerator,
    denominator,
    window: raw?.window ?? '7d',
    source_fields: ['git log --name-only'],
    reason: denominator === 0
      ? '不可算：git 历史里没有可归因的文件改动（非 git 仓库或无提交）'
      : 'git 历史近似口径：以同一路径多次提交近似多轮修改，不是回合内真实写入序列',
    extra: { caveat: 'git 历史近似口径' },
  })
}

/** 验一次通过率：无人工干预、无重跑，首次 pass 的工作项占比。 */
function firstPassRate(raw) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const groups = new Map()
  for (const event of raw?.stageEvents ?? []) {
    const stage = String(event?.stage ?? '')
    if (stage.length === 0) continue
    const key = `${String(event?.session ?? 'global')}::${stage}`
    const list = groups.get(key) ?? []
    list.push(event)
    groups.set(key, list)
  }

  let numerator = 0
  let denominator = 0
  for (const records of groups.values()) {
    if (!records.some(event => Number.isFinite(Number(event?.attempt)))) continue
    denominator += 1
    const isPass = event => event?.confirmed === true || event?.state === 'confirmed' || event?.kind === 'stage_enter'
    const passes = records.filter(isPass).sort((a, b) => Number(a?.attempt) - Number(b?.attempt))
    const first = passes[0]
    if (first === undefined || Number(first.attempt) !== 1) continue
    const firstAttempt = Number(first.attempt)
    // 首次 pass 之前若已有调整 / 跳过 / 阶段拒绝，说明有人工干预或重跑，不算分子。
    const intervened = records.some(event => {
      const attempt = Number(event?.attempt)
      return attempt < firstAttempt
        && (event?.state === 'adjusted' || event?.state === 'skipped' || event?.kind === 'stage_refused')
    })
    if (!intervened) numerator += 1
  }

  return metric({
    name: INDICATOR_NAMES.firstPass,
    numerator,
    denominator,
    window: raw?.window ?? '7d',
    source_fields: ['stage.attempt', 'stage.session', 'stage.stage', 'stage.confirmed', 'stage.state', 'stage.kind'],
    reason: denominator === 0 ? '不可算：窗口内没有带 attempt 的验证尝试工作项' : undefined,
  })
}

/** 四个本名指标，全部过自洽检查。 */
export function computeIndicators(raw) {
  return [complianceRate(raw), driftRate(raw), reworkRate(raw), firstPassRate(raw)].map(finalizeMetric)
}

function approximation({ name, proxyFor, numerator, denominator, window, source_fields, reason, extra }) {
  return metric({
    name,
    numerator,
    denominator,
    window,
    source_fields,
    reason,
    extra: { ...(extra ?? {}), isApproximation: true, proxyFor },
  })
}

/** 近似 A：内核闸门通过率（不是规范遵守率）。从原始计数重算，零分母置 null。 */
function kernelGatePassRate(raw) {
  const withGate = (raw?.auditRecords ?? []).filter(record =>
    record?.gate !== null && typeof record?.gate === 'object' && !Array.isArray(record?.gate),
  )
  const checked = withGate.length
  const hits = withGate.filter(record => {
    const gate = record.gate
    const hitList = Array.isArray(gate.hits) ? gate.hits : []
    return hitList.length > 0 || gate.result === 'hit'
  }).length
  return approximation({
    name: APPROXIMATION_NAMES.kernelGate,
    proxyFor: INDICATOR_NAMES.compliance,
    numerator: Math.max(0, checked - hits),
    denominator: checked,
    window: raw?.window ?? '7d',
    source_fields: ['audit_log.gate.result', 'audit_log.gate.hits'],
    reason: checked === 0 ? '不可算：审计日志里没有闸门检查记录' : '近似口径：内核闸门通过率，不代表项目意图是否被遵守',
  })
}

/** 调度终态计数：只来自审计日志里已落盘的 dispatcher 块，不是白名单外的文件。 */
function dispatcherCounts(raw) {
  const dispatcher = raw?.dispatcher
  const total = Number(dispatcher?.total ?? 0)
  const byStatus = dispatcher?.by_status !== null && typeof dispatcher?.by_status === 'object'
    ? dispatcher.by_status
    : {}
  return {
    total: Number.isFinite(total) && total >= 0 ? Math.trunc(total) : 0,
    byStatus,
  }
}

/** 近似 B：任务非正常终态率（不是跑偏率）。 */
function taskAbnormalTerminalRate(raw) {
  const { total, byStatus } = dispatcherCounts(raw)
  const abnormal = Number(byStatus.error ?? 0) + Number(byStatus.cancelled ?? 0)
  return approximation({
    name: APPROXIMATION_NAMES.abnormalTerminal,
    proxyFor: INDICATOR_NAMES.drift,
    numerator: Number.isFinite(abnormal) ? abnormal : 0,
    denominator: total,
    window: raw?.window ?? '7d',
    source_fields: ['audit_log.dispatcher.total', 'audit_log.dispatcher.by_status'],
    reason: total === 0 ? '不可算：审计日志未提供调度任务终态计数' : '近似口径：任务失败可能是环境问题，不等于跑偏',
  })
}

/** 近似 C：回合内高频改写率（不是返工率）。trace 不落盘，默认不可算。 */
function inTurnRewriteRate(raw) {
  const data = raw?.inTurnRewrites
  const available = data !== null && typeof data === 'object' && Number.isFinite(Number(data.files))
  const files = available ? Math.trunc(Number(data.files)) : 0
  const rewritten = available ? Math.trunc(Number(data.rewritten ?? 0)) : 0
  return approximation({
    name: APPROXIMATION_NAMES.inTurnRewrite,
    proxyFor: INDICATOR_NAMES.rework,
    numerator: rewritten,
    denominator: files,
    window: raw?.window ?? '7d',
    source_fields: ['trace.takeTurnChanges.files[].count（仅内存，默认不可得）'],
    reason: available
      ? '近似口径：回合内改写计数，不落盘、不可跨会话'
      : '不可算：回合内写入计数只在内存 trace，不落盘',
  })
}

/** 近似 D：任务完成率（不是验一次通过率）。 */
function taskCompletionRate(raw) {
  const { total, byStatus } = dispatcherCounts(raw)
  const completed = Number(byStatus.completed ?? 0)
  return approximation({
    name: APPROXIMATION_NAMES.completion,
    proxyFor: INDICATOR_NAMES.firstPass,
    numerator: Number.isFinite(completed) ? completed : 0,
    denominator: total,
    window: raw?.window ?? '7d',
    source_fields: ['audit_log.dispatcher.total', 'audit_log.dispatcher.by_status.completed'],
    reason: total === 0 ? '不可算：审计日志未提供调度任务终态计数' : '近似口径：完成数含重试通过，不是验一次通过率',
  })
}

/** 四个近似口径，全部过同一套自洽检查。 */
export function computeApproximations(raw) {
  return [
    kernelGatePassRate(raw),
    taskAbnormalTerminalRate(raw),
    inTurnRewriteRate(raw),
    taskCompletionRate(raw),
  ].map(finalizeMetric)
}

/** 一条指标的人读行。 */
function renderMetric(metric) {
  const value = metric.value === null ? '不可算' : `${Math.round(Number(metric.value) * 100)}%`
  const proxy = metric.isApproximation ? `（近似口径，代理「${metric.proxyFor}」）` : ''
  const reason = metric.value === null && metric.reason ? `：${metric.reason}` : ''
  const distrust = metric.trustworthy ? '' : ` [${String(metric.reason ?? '不可信')}]`
  return `- ${metric.name}${proxy}：${value}${reason}（分子 ${metric.numerator} / 分母 ${metric.denominator}）${distrust}`
}

/**
 * 生成工具报告文本。
 * @param {any} raw
 * @param {string} action indicators | approx | raw
 */
export function renderReport(raw, action) {
  const kind = String(action ?? 'indicators')
  if (kind === 'raw') {    return JSON.stringify({
      window: raw?.window ?? '7d',
      sources: raw?.sources ?? [],
      counts: {
        guardEvents: (raw?.guardEvents ?? []).length,
        stageEvents: (raw?.stageEvents ?? []).length,
        bindings: (raw?.bindings ?? []).length,
        auditRecords: (raw?.auditRecords ?? []).length,
        gitFiles: (raw?.gitFiles ?? []).length,
        dispatcher: raw?.dispatcher ?? null,
      },
    }, null, 2)
  }
  const metrics = kind === 'approx' ? computeApproximations(raw) : computeIndicators(raw)
  const title = kind === 'approx' ? '近似口径（已改名，不冒充本名）' : '四个本名指标'
  return [`【${title}】`, ...metrics.map(renderMetric)].join('\n')
}

/**
 * 单条判据的账与生命周期结论（只读）。
 *
 * 数据源三处：`dsh-guard.jsonl`（拦下的命中）、`.coderef/dsh/rule-events.jsonl`
 * （提醒 / 判不了）、`.coderef/dsh/false-positives.json`（误报登记的规模与过期）。
 * 误报判定来自人跑的 `scripts/fp-entry.mjs` / `scripts/rule-verdict.mjs`，以及 AI 在
 * 用户明确授权后经 `coderef_whitelist(action=add)` 登记的具体位置条目
 * （source=agent-authorized，随条目落盘授权原文/操作者/会话供审计）；账本只出
 * 「该降 / 该撤 / 该留 / 再观察」，不自己改判据。
 *
 * @param {{ root: string | (() => string) }} options
 * @returns {string}
 */
export function renderRuleLedgerReport({ root }) {
  const resolved = typeof root === 'function' ? root() : root
  const denialLog = createDenialLog({ dir: join(String(resolved), '.coderef', 'audit_log') })
  const ledger = createRuleLedger({
    dir: join(String(resolved), '.coderef', 'dsh'),
    readDenials: () => denialLog.read(),
  })
  return `${ledger.report()}\n\n${renderFpStoreSection(String(resolved))}`
}

/**
 * 误报登记的规模与过期提醒。读不出来必须明说，不能报「0 条误报」。
 * @param {string} root
 * @returns {string}
 */
function renderFpStoreSection(root) {
  let store
  try {
    store = loadFpStore({ root })
  } catch (error) {
    return `【误报登记】读不回来：${String(error?.message ?? error)}\n`
      + '本次不给出误报规模；已有登记暂时不可见，按「未登记」处理。'
  }
  if (!store.exists) {
    return '【误报登记】还没有 false-positives.json：一条都没登记过（不是「没有误报」）。\n'
      + '登记由人执行：node scripts/fp-entry.mjs add --rule <ID> --file <相对路径> --reason "为什么是误报"；'
      + 'AI 在用户明确授权后也可用 coderef_whitelist(action=add) 登记具体位置误报（写同一份 fp-store）。'
  }
  const summary = summarizeEntries(store.entries)
  const lines = [
    `【误报登记】共 ${summary.total} 条：生效 ${summary.byState.active} / 过期 ${summary.byState.expired} / 停用 ${summary.byState.disabled}`
      + `（位置 ${summary.byKind.occurrence} / 规则 ${summary.byKind.rule} / 文件 ${summary.byKind.file}）`,
  ]
  const agentAuthorized = store.entries.filter(entry => entry?.source === 'agent-authorized')
  if (agentAuthorized.length > 0) {
    lines.push(`其中 AI 获用户授权登记（source=agent-authorized）${agentAuthorized.length} 条：`
      + '授权原文（authorization_note）、操作者与会话随条目落盘，可与人工登记区分。')
  }
  const expired = expiredEntries(store.entries)
  if (expired.length > 0) {
    lines.push(`已过期 ${expired.length} 条，等你复核（过期条目只标注、不过滤）：`)
    for (const entry of expired.slice(0, 20)) {
      const sourceTag = entry?.source === 'agent-authorized' ? '｜AI 获用户授权登记' : ''
      lines.push(`- ${entry.id ?? '?'}｜${entry.rule_id ?? '—'}｜到期 ${entry.expires_at ?? '?'}${sourceTag}｜${short(entry.reason, 80)}`)
    }
    if (expired.length > 20) lines.push(`…另有 ${expired.length - 20} 条未列出`)
  }
  return lines.join('\n')
}

function short(value, limit) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/**
 * 只读工具定义：默认开启，零分母一律输出「不可算」。
 * @param {object} options
 * @param {string | (() => string)} options.root 项目根目录
 * @param {number} [options.days] 统计窗口
 */
export function createMetricsToolDefinition({ root, days } = {}) {
  return {
    name: 'coderef_metrics_report',
    description: [
      '只读度量报告，不新增埋点：indicators=四个本名指标；approx=四个已改名的近似口径；raw=原始计数与数据源；rules=单条判据的命中/误报/生命周期结论。',
      '只从已落盘的 guard 判定、阶段 attempt、意图绑定、内核审计日志与 git 历史采集。',
      '任何分母为 0 的指标一律输出「不可算」，绝不写 0% 或健康结论；近似口径带 isApproximation，不冒充本名指标。',
      'rules 只出「该降 / 该撤 / 该留 / 再观察」，不改判据；误报登记由人跑 scripts/rule-verdict.mjs / fp-entry.mjs，'
      + '或由 AI 在用户明确授权后经 coderef_whitelist(action=add) 登记具体位置（source=agent-authorized，含授权审计）。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'indicators=本名指标；approx=近似口径；raw=原始计数；rules=规则账本。默认 indicators。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { report: { type: 'string' } },
        required: ['report'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.report ?? '') }],
    },
    async execute(args) {
      const action = String(args?.action ?? 'indicators')
      if (action === 'rules') return { report: renderRuleLedgerReport({ root }) }
      const resolved = typeof root === 'function' ? root() : root
      const collector = createMetricsCollector({ root: resolved, days })
      const raw = collector.collectRaw()
      return { report: renderReport(raw, action) }
    },
  }
}
