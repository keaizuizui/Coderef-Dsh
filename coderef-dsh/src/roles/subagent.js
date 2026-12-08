/**
 * Sub-agent prerequisites — only the three hardest of F §5's seven.
 *
 * F §5 lists seven conditions before a sub-agent organisation may be enabled.
 * Most of them (tool coverage, empty-gate discipline, 10 real confirmation
 * rounds, credential binding, per-agent scope, trace attribution) are either
 * not machine-decidable yet or need mechanisms this round does not build.
 *
 * The three checked here are decidable from a declaration alone, so they are
 * checked *before* a tool call:
 *   1. independent context — the agent has its own session id, not the primary
 *      AI's;
 *   2. deliverable — a non-empty path declaring what this agent hands over;
 *   3. exit condition — a non-empty stop rule, so there is no unbounded task.
 *
 * This is NOT role identity (N5) and NOT scope enforcement. A missing or
 * ambiguous value is refused, with every missing item listed.
 */
import { gateForSubagent, governanceReport } from '../observation/empty-gate.js'

/**
 * 子 agent 可见工具调用使用的空值闸门。取的是 observation 层的共享实例，
 * 与主 AI 路径 gateForPrimary() 引用相等——不是复制出来的第二份闸门。
 */
export const subagentEmptyGate = gateForSubagent()

/** 子 agent 与主 AI 共用同一个报告判定函数。 */
export const subagentGovernanceReport = governanceReport

/**
 * @param {any[]} candidates
 * @returns {string | undefined}
 */
function firstNonEmpty(candidates) {
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim().length > 0) return item.trim()
      }
    }
  }
  return undefined
}

/**
 * Where the primary AI's session id can be read when the caller supplied it.
 * A confirmation gate in this plugin is session-scoped (M10), so when a caller
 * passes a session id here it is the reference session the sub-agent must not
 * share. Absence is not itself a failure — only a known collision is.
 *
 * @param {any} confirmation
 * @param {any} agent
 * @returns {string | undefined}
 */
function primarySessionId(confirmation, agent) {
  return firstNonEmpty([
    confirmation?.primarySessionId,
    confirmation?.primarySession?.id,
    confirmation?.sessionId,
    confirmation?.session?.id,
    agent?.primarySessionId,
  ])
}

/**
 * @param {object} declaration
 * @param {any} [declaration.agent] sub-agent declaration; carries session, deliverable and exit
 * @param {any} [declaration.tools] tool-side declaration, used as a fallback source
 * @param {any} [declaration.confirmation] confirmation gate, source of the primary session id
 * @param {any} [declaration.trace] optional observation trace; refusals are recorded here
 * @returns {{ sessionId: string, deliverable: string, exitCondition: string }} the accepted declaration
 * @throws {Error} listing every missing prerequisite
 */
export function assertSubagentPrerequisites({ agent, tools, confirmation, trace } = {}) {
  const sessionId = firstNonEmpty([agent?.session?.id])
  /** @type {string[]} */
  const missing = []

  if (sessionId === undefined) {
    missing.push('独立上下文：缺少 agent.session.id——子 agent 必须有独立 session id，不能与主 AI 共用')
  } else {
    const primary = primarySessionId(confirmation, agent)
    if (primary !== undefined && primary === sessionId) {
      missing.push(`独立上下文：子 agent session id「${sessionId}」与主 AI 共用，必须独立`)
    }
  }

  const deliverable = firstNonEmpty([
    agent?.deliverable,
    agent?.deliverablePath,
    agent?.deliverables,
    tools?.deliverable,
    tools?.deliverablePath,
    tools?.deliverablePaths,
  ])
  if (deliverable === undefined) {
    missing.push('交付物：必须声明本 agent 的交付物路径（非空），否则无法验收它做了什么')
  }

  const exitCondition = firstNonEmpty([
    agent?.exitCondition,
    agent?.exit,
    agent?.stopCondition,
    tools?.exitCondition,
    tools?.stopCondition,
  ])
  if (exitCondition === undefined || /^(?:无|none|n\/a|无限|unlimited|never|-)$/i.test(exitCondition)) {
    missing.push('退出条件：必须声明退出条件（非空），不允许无限子任务')
  }

  if (missing.length === 0) {
    return { sessionId: /** @type {string} */ (sessionId), deliverable, exitCondition }
  }

  if (trace !== null && trace !== undefined && typeof trace.recordDenial === 'function') {
    trace.recordDenial(sessionId ?? 'global', 'SUBAGENT-PREREQ')
  }
  const lines = [
    `coderef-dsh 子 agent 先决条件不满足：缺少 ${missing.length} 项（本轮只检查最硬的 3 条）。`,
    ...missing.map((item, index) => `  ${index + 1}. ${item}`),
    '  依据：F §5 共 7 条先决条件；未满足前不存在该角色，判不出的一律拒绝。',
    '  说明：本检查不是角色身份（N5）机制，也不授予任何写权——只是工具调用前的先决条件闸门。',
  ]
  throw new Error(lines.join('\n'))
}
