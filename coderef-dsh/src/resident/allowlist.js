/**
 * Resident admission control.
 *
 * A tool that answers "ok, no problems" on empty data becomes a lie the moment
 * it runs on a schedule. So the default here is REFUSE: a tool may only join the
 * resident layer if it is explicitly named allowed, and conditional tools
 * additionally require an empty-value gate at the call site.
 *
 * The lists are derived from the failure-mode audits, not from intuition.
 */

/** Safe to run unattended: an empty answer carries its own explanation. */
export const RESIDENT_DIRECT = Object.freeze([
  'coderef_change_guard',
  'coderef_memory',
  'coderef_operation_memory',
  'coderef_dream',
  'coderef_dispatch_metrics',
  'coderef_query',
])

/** Allowed only behind an empty-value gate (see gates.js). */
export const RESIDENT_CONDITIONAL = Object.freeze([
  'coderef_arch_audit',
  'coderef_scan',
])

/** Positive conclusions on zero data, or unresolved side effects. Never resident. */
export const RESIDENT_DENIED = Object.freeze([
  'coderef_gov_workspace',   // zero data → health_hint "良好"
  'coderef_audit_advisor',   // no nodes/edges → verdict "healthy"
  'coderef_gov_report',      // all-zero issues, summary:null
  'coderef_gov_board',       // all-zero issues on disk
  'coderef_asset',           // silent empty
  'coderef_whitelist',       // silent empty
  'coderef_docs',            // task never reaches a terminal state
  'coderef_interpret',       // bad path still materialises directories
  'coderef_version',         // bad path still materialises directories
])

/**
 * Admission check for a resident tool. Default-deny: an unlisted tool is not
 * allowed merely because nobody thought to forbid it.
 *
 * @param {string} name
 * @param {{ gate?: any }} [options]
 * @returns {true} or throws
 */
export function assertResidentAllowed(name, { gate } = {}) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('resident 准入拒绝：缺少工具名')
  }
  if (RESIDENT_DENIED.includes(name)) {
    throw new Error(`resident 准入拒绝：${name} 在禁止名单（零数据给正面结论或未修复的路径副作用）`)
  }
  if (RESIDENT_CONDITIONAL.includes(name)) {
    if (gate === null || gate === undefined || typeof gate.inspect !== 'function') {
      throw new Error(`resident 准入拒绝：${name} 是条件工具，必须提供空值闸门`)
    }
    return true
  }
  if (!RESIDENT_DIRECT.includes(name)) {
    throw new Error(`resident 准入拒绝：${name} 不在白名单（默认拒绝，新增需先做失败模式审计）`)
  }
  return true
}

/** Exposed for diagnostics; the injected summary must not contain a false "clean". */
export function residentPolicySummary() {
  return `resident 白名单：直接 ${RESIDENT_DIRECT.length} / 条件 ${RESIDENT_CONDITIONAL.length} / 禁止 ${RESIDENT_DENIED.length}`
}
