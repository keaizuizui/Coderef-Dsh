/**
 * Shared denial rendering: one place that records the refusal and appends the
 * escalation note. Guards differ in judgement, not in how they refuse.
 */
import { escalationNote } from '../observation/trace.js'

/**
 * @param {any} exec
 * @returns {string}
 */
export function sessionKey(exec) {
  return String(exec?.agent?.session?.id ?? 'global')
}

/**
 * Build a denial, recording it first so the escalation reflects this attempt.
 * @param {any} trace
 * @param {any} exec
 * @param {string} ruleId intent id or built-in judgement id
 * @param {string[]} lines message body
 * @returns {string}
 */
export function deny(trace, exec, ruleId, lines) {
  const session = sessionKey(exec)
  let prior = 0
  if (trace !== undefined && trace !== null) {
    prior = trace.denialCount(session, ruleId)
    trace.recordDenial(session, ruleId)
  }
  const note = escalationNote(prior)
  return [...lines.filter(line => line.length > 0), note].filter(Boolean).join('\n')
}
