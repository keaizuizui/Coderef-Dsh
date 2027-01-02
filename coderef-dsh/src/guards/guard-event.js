/**
 * 守卫判定事件（6.7.8 / 收尾包 F，补 RAGFlow 6.6.41 悬空项「事件日志覆盖守卫判定 `guard_decision`」）。
 *
 * 为什么要记：事件日志此前只覆盖 pre-step 的两道门（`inject_relevance` / `evidence_gate`），
 * 守卫拒绝只在 `audit_log/dsh-guard.jsonl` 里留痕，不在可回放的事件流里。这里把
 * 「一次守卫决策」收敛成一条 `guard_decision` 事件，由 `src/index.js` 的守卫统一出口
 * （`guarded()` / `roleGuarded()`）调用，经与 pre-step 相同的事件写入口落到
 * `<root>/.coderef/dsh/events/events-YYYYMMDD.jsonl`。
 *
 * 隐私纪律（与 6.7.1 收紧同口径，绝不落原文）：
 *   - 只记安全字段：`decision`（'deny' | 'error'，将来可扩展 'allow'）、`ruleId`（拒绝规则 id，
 *     如 `L0-0001` / `CHANGE-01` / `ROLE-GUARD`）、`tool`（工具名）、`argsSha1`（参数规范串的
 *     sha1 指纹，仅用于「同参数 / 不同参数」的一致性比对，**不可逆**）；
 *   - **不记**完整参数、用户原文、文件路径、文件内容、拒绝理由全文（理由里可能引用用户原话）；
 *   - 取参数指纹 fail-open：会抛错/循环引用的参数只记空串 `''`，不打断守卫判定。
 *
 * 决策值取实际出口为准：
 *   - `deny`：守卫返回了非空拒绝理由；
 *   - `error`：守卫自身抛错（guarded() fail-open 放行 / roleGuarded() fail-closed 拒绝），
 *     这是「判定没算出来」的事实记录，不等于放行或拒绝；
 *   - `allow`：当前出口**不落**（每个工具调用 × 每道守卫都记 allow 会把日志写爆，
 *     且放行没有可复核的规则 id）；replay 仍接受该值（ruleId 须为空串）。
 */
import { createHash } from 'node:crypto'

/** 合法的 decision 取值（与 replay 的结构校验同口径）。 */
export const GUARD_DECISIONS = Object.freeze(['allow', 'deny', 'error'])

/** 参数指纹长度：sha1 = 40 位十六进制；空串表示「参数不可序列化，未取指纹」。 */
export const ARGS_SHA1_RE = /^[0-9a-f]{40}$/

/**
 * 规范化序列化（对象键排序、不依赖插入顺序；array 保持顺序）——同一份参数得到同一指纹。
 * 自己写而不是 JSON.stringify(args)：对象键顺序不同（同一份数据的两次参数）必须同指纹。
 * 循环引用 / BigInt / 会抛错的 Proxy 一律由调用方 try/catch 兜住。
 * @param {any} value
 * @param {Set<any>} seen
 * @returns {string}
 */
function stableStringify(value, seen) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (type === 'undefined' || type === 'function' || type === 'symbol') return 'null'
  if (type === 'bigint') return `"${value.toString()}"`
  if (seen.has(value)) throw new Error('循环引用')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return `[${value.map(item => stableStringify(item, seen)).join(',')}]`
    }
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key], seen)}`).join(',')}}`
  } finally {
    seen.delete(value)
  }
}

/**
 * 参数摘要指纹：规范 JSON 的 sha1（不落原文）。取不到（Proxy 抛错 / 循环引用等）→ `''`。
 * @param {any} args
 * @returns {string} 40 位十六进制，或 ''
 */
export function fingerprintArgs(args) {
  try {
    if (args === undefined) return ''
    return createHash('sha1').update(stableStringify(args, new Set()), 'utf8').digest('hex')
  } catch {
    return ''
  }
}

/**
 * 组装一条 `guard_decision` 事件（纯函数，不读盘不看时钟——seq/ts 由 appendEvent 补齐）。
 * ruleId 为空时按 decision 回落：deny → 'GUARD'，error → 'GUARD-ERROR'（保证 deny/error 必有规则来源）。
 * @param {{ decision: string, ruleId?: string, tool?: string, args?: any, session?: string }} input
 * @returns {{ kind: 'guard_decision', session: string, payload: { decision: string, ruleId: string, tool: string, argsSha1: string } }}
 */
export function buildGuardDecisionEvent(input = {}) {
  const decision = typeof input.decision === 'string' ? input.decision : ''
  const rawRule = typeof input.ruleId === 'string' ? input.ruleId.trim() : ''
  const fallback = decision === 'error' ? 'GUARD-ERROR' : decision === 'deny' ? 'GUARD' : ''
  const ruleId = decision === 'allow' ? '' : (rawRule.length > 0 ? rawRule : fallback)
  return {
    kind: 'guard_decision',
    session: typeof input.session === 'string' && input.session.length > 0 ? input.session : 'global',
    payload: {
      decision,
      ruleId,
      tool: typeof input.tool === 'string' ? input.tool : '',
      argsSha1: fingerprintArgs(input.args),
    },
  }
}
