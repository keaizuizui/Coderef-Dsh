/**
 * 内核信封/闸门提示（F1/F2 回植）：把内核已经算出来、但声明层白名单渲染
 * 吞掉的「硬戳」按需还给模型。
 *
 * 只读内核真实字段，不编造：
 *   - `result.context.gate_warnings[]`：内核 `_run` 在前置闸门（G-A~G-D）warn
 *     命中时并进返回体的 `{id, title, reason, owner, owner_actions}` 列表
 *     （core/preconditions.py:113-116、core/mcp_server.py:1125-1126），
 *     只挂在 HEAVY_TOOLS（audit/scan/query/report/interpret/arch_gap/arch_verify）。
 *   - `result.envelope`：结论信封（core/result_envelope.py）
 *     `{verdict, usable_for_decisions, blocked_by, owner_actions,
 *       cannot_conclude, guardrails, limitations, freshness?}`。
 *   - `result.freshness`：`coderef_query` 的顶层新鲜度块（core/freshness_guard.py:176-182）。
 *
 * 边界：没有这些字段时，声明输出必须与接入前逐字一致（返回原文本/原内容块）。
 * 只挑 2–3 行摘要，绝不整包 dump。
 */
import { unwrapSpill } from './declarations/spill.js'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 同一条闸门提示在单次输出里只显示一次。 */
const MAX_GATE_LINES = 3

/**
 * 前置闸门 warn 命中 → 1–3 行「内核闸门提示」。
 *
 * @param {any} result 内核原始返回体（未解 spill；`context` 在协议层外信封上）
 * @returns {string[]}
 */
export function gateWarningLines(result) {
  const warnings = result?.context?.gate_warnings
  if (!Array.isArray(warnings) || warnings.length === 0) return []
  const seen = new Set()
  const items = []
  for (const warning of warnings) {
    if (!isObject(warning)) continue
    const id = text(warning.id)
    const title = text(warning.title)
    const reason = text(warning.reason)
    if (id.length === 0 && title.length === 0 && reason.length === 0) continue
    const key = `${id}|${reason || title}`
    if (seen.has(key)) continue
    seen.add(key)
    const actions = Array.isArray(warning.owner_actions)
      ? warning.owner_actions.map(text).filter(line => line.length > 0)
      : []
    const head = [id, title].filter(part => part.length > 0).join(' ')
    const body = reason.length > 0 ? `：${reason}` : ''
    const hint = actions.length > 0 ? `（建议：${actions.join('；')}）` : ''
    items.push(`[内核闸门提示] ${head}${body}${hint}`)
  }
  if (items.length === 0) return []
  if (items.length <= MAX_GATE_LINES) return items
  return [
    ...items.slice(0, MAX_GATE_LINES - 1),
    `[内核闸门提示] 另有 ${items.length - (MAX_GATE_LINES - 1)} 项前置条件提示未列出`,
  ]
}

/**
 * 结论信封 / 新鲜度硬戳 → 按需附 2–3 行摘要。
 *
 * 规则：
 *   - `envelope.usable_for_decisions === false` → 一行（verdict / 不能下结论 / 被挡住）；
 *   - `freshness.code_newer === true` 或 `stale_reason` 非空 → 一行（原因 + 刷新动作）；
 *   - `envelope.limitations` 非空 → 一行（KL 号，指向 consumer_contract 的 KL 表）。
 *
 * @param {any} raw 内核原始返回体（可能是 spill 信封）
 * @returns {string[]}
 */
export function envelopeNoticeLines(raw) {
  if (!isObject(raw)) return []
  const payload = unwrapSpill(raw) ?? raw
  if (!isObject(payload)) return []
  const env = isObject(payload.envelope) ? payload.envelope : null
  const lines = []

  if (env !== null && env.usable_for_decisions === false) {
    const cannot = Array.isArray(env.cannot_conclude)
      ? env.cannot_conclude.map(text).filter(line => line.length > 0)
      : []
    const blockedBy = Array.isArray(env.blocked_by)
      ? env.blocked_by
        .map(item => (isObject(item) ? (text(item.human) || text(item.id)) : text(item)))
        .filter(line => line.length > 0)
      : []
    const parts = []
    if (cannot.length > 0) parts.push(`不能下结论：${cannot.slice(0, 4).join('、')}`)
    if (blockedBy.length > 0) parts.push(`被挡住：${blockedBy.slice(0, 3).join('；')}`)
    if (parts.length === 0) parts.push('本轮结论不可直接采信，先看 blocked_by / owner_actions')
    lines.push(`[结论信封] usable_for_decisions=false：${parts.join('；')}`)
  }

  if (env !== null) {
    const limitations = Array.isArray(env.limitations)
      ? [...new Set(env.limitations.map(text).filter(line => line.length > 0))]
      : []
    if (limitations.length > 0) {
      lines.push(`[已知限制] ${limitations.join('、')}（KL 登记表与使用契约见 consumer_contract）`)
    }
  }

  const fresh = isObject(env?.freshness)
    ? env.freshness
    : (isObject(payload.freshness) ? payload.freshness : null)
  if (fresh !== null) {
    const codeNewer = fresh.code_newer === true
    const staleReason = text(fresh.stale_reason)
    if (codeNewer || staleReason.length > 0) {
      const action = text(fresh.refresh_action)
      const parts = []
      if (codeNewer) parts.push('代码比产物新')
      if (staleReason.length > 0) parts.push(staleReason)
      lines.push(`[新鲜度] ${parts.join('；')}${action.length > 0 ? ` —— 刷新：${action}` : ''}`)
    }
  }
  return lines
}

/**
 * 追加到渲染文本尾部的全部内核提示（闸门 + 信封/新鲜度）。
 *
 * @param {any} result
 * @returns {string[]}
 */
export function kernelNoticeLines(result) {
  if (!isObject(result)) return []
  return [...gateWarningLines(result), ...envelopeNoticeLines(result)]
}

/**
 * 文本尾部按需追加提示；无提示时逐字返回原文。
 *
 * @param {string} body
 * @param {any} result
 * @returns {string}
 */
export function withKernelNotices(body, result) {
  const notes = kernelNoticeLines(result)
  if (notes.length === 0) return body
  return `${body}\n\n${notes.join('\n')}`
}

/**
 * 内容块数组尾部按需追加提示；无提示时原样返回（同一引用）。
 *
 * @param {Array<{ type: string, text?: string }>} blocks
 * @param {any} result
 * @returns {Array<{ type: string, text?: string }>}
 */
export function appendKernelNotices(blocks, result) {
  const notes = kernelNoticeLines(result)
  if (notes.length === 0) return blocks
  if (!Array.isArray(blocks)) return [{ type: 'text', text: notes.join('\n') }]
  const cut = blocks.length - 1
  let appended = false
  const next = blocks.map((block, index) => {
    if (index !== cut || block?.type !== 'text' || typeof block.text !== 'string') return block
    appended = true
    return { ...block, text: `${block.text}\n\n${notes.join('\n')}` }
  })
  if (!appended) next.push({ type: 'text', text: notes.join('\n') })
  return next
}

/**
 * 握手契约里「3 条必读」+ KL 表的模型可读摘要（R10）。只陈述内核
 * `result_envelope.handshake()` 的原文要点，不新增承诺。
 */
export const CONSUMER_CONTRACT_NOTE = [
  '已知限制表（KL-01~KL-09）与使用契约见 consumer_contract（coderef_version.handshake）：',
  'unknown / stale 不是 0 分也不是工具故障，先看 reason 与 envelope.blocked_by[].owner；',
  '引用历史产物前先看 freshness 的 code_newer / stale_by_age；只有 blocked_by 中 owner=coderef 才可报「工具缺陷」，owner=consumer 表示需要先重跑/重定标。',
].join('')
