/**
 * Stage machine: the 5.x governance chain as an ordered state machine.
 *
 * 5.x spells the chain out in prose — ① map-pipeline → ② define-target →
 * ③ refactor-along → ④ verify-advance → ⑤ health-cycle — and relies on the model
 * to notice it moved two steps at a time. Prose cannot refuse anything, so the
 * chain was really a suggestion.
 *
 * Here the order is data, the position is state, and two invariants hold:
 *   - the chain only moves forward one stage at a time (不可跳级);
 *   - a stage that requires confirmation is not left until it is confirmed
 *     (未确认不得进下一阶段).
 *
 * Which stage a confirmation belongs to: the stage whose deliverable it is.
 * 5.x asks the user *after* a stage produces its brief, so the answer gates
 * leaving that stage — and therefore entering the next one. Asking before
 * entering would be a deadlock: the deliverable does not exist yet.
 *
 * The machine holds no truth of its own about confirmation: it asks the
 * confirmation gate, which is the only thing that may say "yes, the human
 * agreed".
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** Circled numerals for the one-line progress summary. */
const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩']

/**
 * @typedef {object} Stage
 * @property {string} id stable stage id
 * @property {string} title human title, rendered in the progress line
 * @property {boolean} requiresConfirmation whether leaving this stage needs a confirmed answer
 */

/**
 * @typedef {object} StagePosition
 * @property {string} stageId the stage the session is currently in
 * @property {number} index zero-based index into the stage list
 * @property {boolean} confirmed whether the current stage's confirmation gate is satisfied
 * @property {boolean} awaitingConfirmation whether the current stage still needs confirmation
 */

/**
 * Circled numeral for a one-based index; plain digits beyond the table.
 *
 * @param {number} oneBased
 * @returns {string}
 */
function circled(oneBased) {
  return CIRCLED[oneBased - 1] ?? String(oneBased)
}

/**
 * Create the stage machine.
 *
 * @param {object} options
 * @param {Stage[]} options.stages the ordered chain; order is the contract
 * @param {{ isConfirmed: (sessionId: string, stageId: string) => boolean }} options.confirmation the gate that decides confirmation
 * @returns {{
 *   current: (sessionId: string) => string,
 *   position: (sessionId: string) => StagePosition,
 *   canEnter: (sessionId: string, nextId: string) => boolean,
 *   enter: (sessionId: string, id: string) => { entered: boolean, reason?: string, position?: StagePosition },
 *   summary: (sessionId: string) => string,
 *   stages: Stage[],
 *   forget: (sessionId: string) => void,
 * }}
 */
export function createStageMachine({ stages, confirmation } = {}) {
  /** @type {Stage[]} */
  const chain = (Array.isArray(stages) ? stages : []).map(stage => {
    const id = String(stage?.id ?? '')
    const title = String(stage?.title ?? '').trim()
    return {
      id,
      title: title.length > 0 ? title : id,
      requiresConfirmation: stage?.requiresConfirmation === true,
    }
  })
  const indexById = new Map(chain.map((stage, index) => [stage.id, index]))

  /** @type {Map<string, number>} session -> index of the stage the session is in */
  const positions = new Map()

  /**
   * @param {string} sessionId
   * @returns {number}
   */
  function positionOf(sessionId) {
    const stored = positions.get(String(sessionId ?? 'global'))
    return stored === undefined ? 0 : stored
  }

  /**
   * @param {string} sessionId
   * @param {string} stageId
   * @returns {boolean}
   */
  function isConfirmed(sessionId, stageId) {
    if (confirmation === undefined || confirmation === null) return false
    if (typeof confirmation.isConfirmed !== 'function') return false
    try {
      return confirmation.isConfirmed(sessionId, stageId) === true
    } catch {
      // A gate that throws is not a gate that confirms.
      return false
    }
  }

  /**
   * The stage a session is currently in.
   *
   * @param {string} sessionId
   * @returns {string} stage id, empty when the chain has no stages
   */
  function current(sessionId) {
    const index = positionOf(sessionId)
    return chain[index]?.id ?? ''
  }

  /**
   * The full position of a session, including its confirmation state.
   *
   * @param {string} sessionId
   * @returns {StagePosition}
   */
  function position(sessionId) {
    const id = String(sessionId ?? 'global')
    const index = positionOf(id)
    const stage = chain[index]
    const confirmed = stage === undefined ? false : isConfirmed(id, stage.id)
    return {
      stageId: stage?.id ?? '',
      index,
      confirmed,
      awaitingConfirmation: stage?.requiresConfirmation === true && !confirmed,
    }
  }

  /**
   * Whether a session may enter a stage.
   *
   * Two ways to say no: the target is not the next stage (不可跳级), or the
   * stage it is leaving needs a confirmation it does not have.
   *
   * @param {string} sessionId
   * @param {string} nextId
   * @returns {boolean}
   */
  function canEnter(sessionId, nextId) {
    if (chain.length === 0) return false
    const id = String(sessionId ?? 'global')
    const target = indexById.get(String(nextId ?? ''))
    if (target === undefined) return false
    const index = positionOf(id)
    // Entering the stage a session is already in is always allowed: staying put
    // is not progress, but it is not a violation either.
    if (target === index) return true
    if (target !== index + 1) return false
    const stage = chain[index]
    if (stage?.requiresConfirmation === true && !isConfirmed(id, stage.id)) return false
    return true
  }

  /**
   * Move a session into a stage.
   *
   * @param {string} sessionId
   * @param {string} id stage id
   * @returns {{ entered: boolean, reason?: string, position?: StagePosition }}
   */
  function enter(sessionId, id) {
    const key = String(sessionId ?? 'global')
    const target = indexById.get(String(id ?? ''))
    if (target === undefined) {
      return { entered: false, reason: `未知阶段：${String(id ?? '')}` }
    }
    if (!canEnter(key, id)) {
      const index = positionOf(key)
      const stage = chain[index]
      const next = chain[index + 1]
      if (target !== index && target !== index + 1) {
        return {
          entered: false,
          reason: `不可跳级：当前在「${stage?.title ?? stage?.id}」，下一个只能是「${next?.title ?? next?.id ?? '（已到末阶段）'}」`,
        }
      }
      return {
        entered: false,
        reason: `阶段「${stage?.title ?? stage?.id}」尚未获得用户确认，不得进入下一阶段`,
      }
    }
    positions.set(key, target)
    return { entered: true, position: position(key) }
  }

  /**
   * One line of progress, fit for injection between turns.
   *
   * @param {string} sessionId
   * @returns {string}
   */
  function summary(sessionId) {
    const id = String(sessionId ?? 'global')
    if (chain.length === 0) return '治理进度：无阶段定义'
    const at = position(id)
    const stage = chain[at.index]
    const marker = at.awaitingConfirmation ? '（待确认）' : (at.confirmed ? '（已确认）' : '')
    return `治理进度：${circled(at.index + 1)} ${stage?.title ?? stage?.id}${marker} / ${circled(chain.length)}`
  }

  /**
   * Drop a session's position.
   *
   * @param {string} sessionId
   */
  function forget(sessionId) {
    positions.delete(String(sessionId ?? 'global'))
  }

  return { current, position, canEnter, enter, summary, stages: chain, forget }
}

// ---------------------------------------------------------------------------
// Persistent mirror (stage 3 telemetry). Shares the per-session JSONL file
// with the confirmation gate; the position Map remains authoritative.
// ---------------------------------------------------------------------------

/**
 * @param {string} session
 * @returns {string} safe per-session file name
 */
function stageSessionFile(session) {
  return `${encodeURIComponent(String(session ?? 'global'))}.jsonl`
}

/**
 * @param {string} dir
 * @param {any} log
 * @param {string} session
 * @param {Record<string, any>} entry
 */
function appendStageLine(dir, log, session, entry) {
  try {
    const root = String(dir ?? '.')
    mkdirSync(root, { recursive: true })
    appendFileSync(join(root, stageSessionFile(session)), `${JSON.stringify(entry)}\n`, 'utf8')
  } catch (error) {
    log?.warn?.(`coderef-dsh: stage log write failed: ${String(error?.message ?? error)}`)
  }
}

/**
 * Wrap a stage machine so each enter (or refusal with its reason) is mirrored
 * to disk. The wrapper is a transparent proxy: canEnter/position/summary keep
 * their original behaviour and only `enter` gains a durable side effect.
 *
 * @param {object} options
 * @param {any} options.stages stage machine returned by createStageMachine
 * @param {string} options.dir directory holding `<session>.jsonl`
 * @param {any} [options.log]
 * @returns {any} the stage machine API plus close()
 */
export function createPersistentStageMachine({ stages, dir, log } = {}) {
  const logger = log ?? console
  /** @type {Map<string, Map<string, number>>} session -> stage -> last attempt */
  const attempts = new Map()

  /**
   * @param {string} session
   * @param {string} stage
   * @returns {number}
   */
  function nextAttempt(session, stage) {
    let byStage = attempts.get(session)
    if (byStage === undefined) {
      byStage = new Map()
      attempts.set(session, byStage)
    }
    const value = (byStage.get(stage) ?? 0) + 1
    byStage.set(stage, value)
    return value
  }

  /**
   * @param {string} sessionId
   * @param {string} id
   * @returns {any}
   */
  function enter(sessionId, id) {
    const session = String(sessionId ?? 'global')
    const stage = String(id ?? '')
    const result = stages.enter(sessionId, id)
    const entered = result?.entered === true
    appendStageLine(dir, logger, session, {
      kind: entered ? 'stage_enter' : 'stage_refused',
      ts: new Date().toISOString(),
      session,
      stage,
      attempt: nextAttempt(session, stage),
      ...(entered ? {} : { reason: String(result?.reason ?? '') }),
    })
    return result
  }

  /**
   * @param {string} sessionId
   */
  function forget(sessionId) {
    attempts.delete(String(sessionId ?? 'global'))
    return stages.forget(sessionId)
  }

  return { ...stages, enter, forget, close() {} }
}
