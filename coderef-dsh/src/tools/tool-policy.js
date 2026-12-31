/**
 * 工具按需暴露策略（toolPolicy，6.6.38 / 对标 RAGFlow 的「按任务只给相关工具」）。
 *
 * 66 条模型可见工具常驻上下文，对多数日常会话是负担。这一层只做**静态、
 * 可解释、保守**的裁剪——不调用模型做工具检索（那一版留到有 A/B 数据后再谈）。
 *
 * 三档：
 *   - `full`（默认）：全部工具，与 6.6.37 及之前逐字一致（零变化）；
 *   - `core`：只暴露日常审计/核验核心（固定 14 条，清单可读可测）；
 *   - `auto`：开了治理闭环（`governance: true`）或配了角色体系（`roles` 非空）→ `full`，
 *     否则 → `core`。理由：进入治理/多角色协作的会话才需要批复、改码、画布等全套工具。
 *
 * 与工作方向网关（#38）的关系：`writing` 方向仍然优先——网关直接把工具数变 0，
 * 本策略只在方向为「照常工作」时生效。本模块纯函数、不读盘、不抛错。
 */

/** 允许的配置值。 */
export const TOOL_POLICIES = Object.freeze(['full', 'core', 'auto'])

/** `core` 档暴露的工具（固定清单，改这里必须同步测试）。 */
export const CORE_TOOL_NAMES = Object.freeze([
  'coderef_audit',
  'coderef_scan',
  'coderef_scan_list',
  'coderef_report',
  'coderef_interpret',
  'coderef_scope',
  'coderef_arch_identity',
  'coderef_verify_findings',
  'coderef_whitelist',
  'coderef_operation_memory',
  'coderef_memory',
  'coderef_intent_card',
  'coderef_task_status',
  'coderef_task_cancel',
])

/**
 * 归一配置值：不认识的回退 `full` 并带一条 warning（与 workDirection 同一原则）。
 * @param {unknown} raw
 * @returns {{ value: 'full'|'core'|'auto', warning: string }}
 */
export function normalizeToolPolicy(raw) {
  if (raw === undefined || raw === null || raw === '') return { value: 'full', warning: '' }
  const value = String(raw).trim().toLowerCase()
  if (TOOL_POLICIES.includes(value)) return { value: /** @type {any} */ (value), warning: '' }
  return {
    value: 'full',
    warning: `toolPolicy 只能是 ${TOOL_POLICIES.join(' / ')}（不设=full，全部工具），收到 ${JSON.stringify(raw)}；已按 full 处理`,
  }
}

/**
 * 解析生效策略。
 *
 * @param {{ policy?: unknown, governance?: unknown, hasRoles?: unknown }} [input]
 * @returns {{ requested: 'full'|'core'|'auto', effective: 'full'|'core', reason: string, warning: string, allows: (name: string) => boolean }}
 */
export function resolveToolPolicy({ policy, governance, hasRoles } = {}) {
  const { value: requested, warning } = normalizeToolPolicy(policy)
  let effective
  let reason
  if (requested === 'core') {
    effective = 'core'
    reason = `toolPolicy=core：只暴露核心 ${CORE_TOOL_NAMES.length} 条工具`
  } else if (requested === 'auto') {
    const governed = governance === true || hasRoles === true
    effective = governed ? 'full' : 'core'
    reason = governed
      ? 'toolPolicy=auto：已开启治理闭环或角色体系 → 全部工具'
      : `toolPolicy=auto：未开启治理闭环/角色体系 → 核心 ${CORE_TOOL_NAMES.length} 条工具`
  } else {
    effective = 'full'
    reason = 'toolPolicy=full：全部工具'
  }
  const core = new Set(CORE_TOOL_NAMES)
  const allows = name => (effective === 'full' ? true : core.has(String(name ?? '')))
  return { requested, effective, reason, warning, allows }
}
