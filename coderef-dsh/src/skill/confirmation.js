/**
 * Soft confirmation gate: the 5.x "deliverable → stop → ask → wait" discipline
 * turned from a paragraph into a mechanism.
 *
 * 5.x keeps the rule in `coderef-governance-semi/SKILL.md`: every stage hands over
 * a deliverable, stops, asks, and waits; without a confirmed answer it may not
 * enter the next stage. A skill file binds only a model that reads it — the
 * failure mode 5.x actually produced was "AI 把治理主链当工具清单一次性跑完".
 *
 * Here the answer is a recorded fact and `requireConfirmed` is a judgement a
 * guard can be built on. Two things this module refuses to do:
 *   - pretend a confirmation happened when no channel could ask (`unavailable`);
 *   - count "skipped" or "timed out" as a confirmation.
 *
 * The second refusal is the whole point: 跳过 ≠ 确认. A stage whose gate was
 * skipped stays unconfirmed, and the guard keeps refusing the next stage.
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { deny, sessionKey } from '../guards/deny.js'
import { readService } from './host.js'

/** Foreground wait for a confirmation question, matching the host's timed ask. */
const DEFAULT_TIMEOUT_MS = 120_000

/** Human approval is a short-lived credential for one action/stage, not a session role. */
const DEFAULT_CREDENTIAL_TTL_MS = 30 * 60_000

function normalizeContentHash(value, parts) {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  const material = JSON.stringify(parts ?? null)
  return `sha256:${createHash('sha256').update(material).digest('hex')}`
}

function normalizeScope(input, question) {
  const issueId = String(input?.issueId ?? input?.issue_id ?? '').trim()
  const requestedAction = String(input?.action ?? input?.operation ?? '').trim()
  const action = requestedAction || (issueId ? 'confirm' : '')
  const content = input?.content ?? input?.deliverable ?? {
    summary: input?.summary ?? '',
    deliverablePaths: Array.isArray(input?.deliverablePaths) ? input.deliverablePaths : [],
    question,
  }
  return {
    ...(issueId ? { issueId } : {}),
    ...(action ? { action } : {}),
    contentHash: normalizeContentHash(input?.contentHash ?? input?.content_hash, content),
  }
}

/**
 * The three answers 5.x requires of every gate (硬规则 2). A caller may add
 * domain-specific options; these three are always present.
 * @type {ReadonlyArray<{ label: string, description: string, effect: 'confirm'|'adjust'|'skip' }>}
 */
export const CANONICAL_OPTIONS = Object.freeze([
  Object.freeze({ label: '确认继续', description: '交付物无误，进入下一阶段', effect: 'confirm' }),
  Object.freeze({ label: '调整', description: '按我的反馈修订后重交', effect: 'adjust' }),
  Object.freeze({ label: '跳过', description: '跳过本阶段，不进入下一阶段', effect: 'skip' }),
])

/** Every state a gate can be in. `confirmed` is the only one that opens a gate. */
export const CONFIRMATION_STATES = Object.freeze({
  CONFIRMED: 'confirmed',
  ADJUSTED: 'adjusted',
  SKIPPED: 'skipped',
  PENDING: 'pending',
  UNAVAILABLE: 'unavailable',
})

/**
 * Infer the effect of an option label when the caller did not declare one.
 * Skip is checked before confirm because a label like 「跳过确认门」 contains
 * both words, and "skipped" must never be read as "confirmed".
 *
 * @param {string} label
 * @returns {'confirm'|'adjust'|'skip'|'other'}
 */
function inferEffect(label) {
  const text = String(label ?? '')
  if (/跳过|终止|中止|skip|abort/i.test(text)) return 'skip'
  if (/调整|修改|修正|重做|adjust|revise/i.test(text)) return 'adjust'
  if (/确认|继续|同意|confirm|proceed/i.test(text)) return 'confirm'
  return 'other'
}

/**
 * Normalise caller-supplied options into labelled options with a known effect.
 *
 * @param {any} options
 * @returns {Array<{ label: string, description: string, effect: 'confirm'|'adjust'|'skip'|'other' }>}
 */
function normalizeOptions(options) {
  const list = Array.isArray(options) ? options : []
  /** @type {Map<string, { label: string, description: string, effect: string }>} */
  const byLabel = new Map()
  for (const option of list) {
    const label = typeof option === 'string' ? option : String(option?.label ?? '')
    if (label.trim().length === 0) continue
    const description = typeof option === 'string' ? '' : String(option?.description ?? '')
    const effect = typeof option === 'string'
      ? inferEffect(label)
      : String(option?.effect ?? inferEffect(label))
    byLabel.set(label, { label, description, effect })
  }
  // The canonical three are mandatory (5.x 硬规则 2); a caller's own wording of
  // the same label wins, so the label set stays exactly as the caller expects.
  for (const canonical of CANONICAL_OPTIONS) {
    if (!byLabel.has(canonical.label)) byLabel.set(canonical.label, { ...canonical })
  }
  return [...byLabel.values()]
}

/**
 * Render the deliverable block a gate must show before asking (硬规则 1:
 * 交付物优先 — 简报 + 清单/路径, not adjectives).
 *
 * @param {string} summary
 * @param {string[]} deliverablePaths
 * @returns {string}
 */
function renderDeliverable(summary, deliverablePaths) {
  const lines = []
  const text = String(summary ?? '').trim()
  if (text.length > 0) lines.push(`摘要：${text}`)
  if (deliverablePaths.length > 0) {
    lines.push('交付物：')
    for (const path of deliverablePaths) lines.push(`- ${path}`)
  }
  return lines.join('\n')
}

/**
 * @typedef {object} GateRecord
 * @property {string} sessionId
 * @property {string} stage
 * @property {'confirmed'|'adjusted'|'skipped'|'pending'|'unavailable'} state
 * @property {boolean} confirmed
 * @property {string} question rendered question text
 * @property {Array<{ label: string, description: string }>} options labels offered
 * @property {string[]} selected labels the user picked
 * @property {string} [custom] free-text answer
 * @property {string} [answeredBy] human-side answer source reported by askTimed
 * @property {string} reason Chinese explanation of the state
 * @property {string} at ISO timestamp
 */

/**
 * Resolve the caller's role from the one allowed source: the session id inside
 * `exec.agent.session.id`, mapped through `options.roles`. This mirrors
 * `mappedRoleFor()` in index.js; `exec.agent.role` and `meta.role` self-reports
 * are never consulted.
 *
 * @param {any} exec
 * @param {any} roles
 * @param {boolean} configured
 * @returns {string}
 */
function mappedCallerRole(exec, roles, configured) {
  if (!configured) return 'unmapped'
  const sid = exec?.agent?.session?.id
  const key = typeof sid === 'string' && sid.length > 0 ? sid : 'global'
  if (Object.prototype.hasOwnProperty.call(roles, key)) {
    const role = roles[key]
    if (typeof role === 'string' && role.trim().length > 0) return role.trim()
  }
  return 'unmapped'
}

/**
 * Read the human-side answer source from a `ctx.userQuestions.askTimed` result.
 * `answeredBy` is the existing field the question channel reports; no new
 * approval field is invented. Both the batch and a single answer may carry it.
 *
 * @param {any} answer
 * @returns {string | undefined}
 */
function humanAnswerSource(answer) {
  if (answer === null || typeof answer !== 'object') return undefined
  const items = Array.isArray(answer.answers) ? answer.answers : []
  const item = items.find(entry => entry?.answeredBy !== undefined) ?? items[0]
  const candidate = answer.answeredBy ?? item?.answeredBy
  return typeof candidate === 'string' && candidate.trim().length > 0
    ? candidate.trim()
    : undefined
}

/**
 * Create the gate.
 *
 * @param {object} options
 * @param {any} [options.ctx] host context; supplies `userQuestions`, `agents`, `logger`
 * @param {any} [options.logger] logger override
 * @param {any} [options.trace] observation trace, so repeated refusals escalate like every other guard
 * @param {any} [options.roles] session id -> role mapping; the one source of caller identity, same as index.js
 * @returns {{
 *   request: (input: any) => any,
 *   isConfirmed: (sessionId: string, stage: string) => boolean,
 *   requireConfirmed: (exec: any, stage: string) => string | undefined,
 *   stateOf: (sessionId: string, stage: string) => GateRecord | undefined,
 *   answeredBySources: () => Record<string, string[]>,
 *   confirm: (sessionId: string, stage: string, meta?: any) => GateRecord,
 *   forget: (sessionId: string) => void,
 * }}
 */
export function createConfirmationGate({
  ctx, logger, trace, roles, now = () => Date.now(), credentialTtlMs = DEFAULT_CREDENTIAL_TTL_MS,
} = {}) {
  const log = logger ?? ctx?.logger ?? console
  // Same source of truth as index.js: only an explicit mapping can bind a
  // caller. Without one there is no caller to check and the inject-mode API
  // keeps its historical behaviour.
  const roleMap = roles !== null && typeof roles === 'object' && !Array.isArray(roles)
    ? roles
    : null
  const roleConfigured = roleMap !== null && Object.keys(roleMap).length > 0
  /** @type {Map<string, Map<string, GateRecord>>} session -> stage -> record */
  const states = new Map()

  // The gate owns cross-call state, so it must own its cleanup too.
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      states.clear()
    })
  }

  /**
   * @param {string} sessionId
   * @returns {Map<string, GateRecord>}
   */
  function bucket(sessionId) {
    const key = String(sessionId ?? 'global')
    let map = states.get(key)
    if (map === undefined) {
      map = new Map()
      states.set(key, map)
    }
    return map
  }

  // Stage remains the public compatibility key for ordinary gates. Governed
  // issue credentials add issue/action so G-002 cannot overwrite G-001.
  function stateKey(stage, scope) {
    const issueId = String(scope?.issueId ?? scope?.issue_id ?? '').trim()
    if (issueId.length === 0) return String(stage)
    const action = String(scope?.action ?? '').trim() || 'confirm'
    return `${String(stage)}\u0000issue:${issueId}\u0000action:${action}`
  }

  /**
   * Resolve the live agent that owns a session; `askTimed` refuses a caller
   * that is not the exact live instance.
   *
   * @param {string} sessionId
   * @param {any} explicit agent supplied by the caller
   * @returns {any}
   */
  function resolveAgent(sessionId, explicit) {
    if (explicit !== undefined && explicit !== null) return explicit
    const registry = readService(ctx, 'agents')
    if (registry === undefined || registry === null) return undefined
    try {
      if (typeof registry.get === 'function') return registry.get(sessionId)
    } catch {
      return undefined
    }
    return undefined
  }

  /**
   * Read the answer batch for one question and decide what it means.
   *
   * @param {any} answer
   * @param {string} questionId
   * @param {Array<{ label: string, description: string, effect: string }>} options
   * @returns {{ effect: string, selected: string[], custom?: string }}
   */
  function interpretAnswer(answer, questionId, options) {
    const items = Array.isArray(answer?.answers) ? answer.answers : []
    const item = items.find(entry => entry?.id === questionId) ?? items[0]
    const selected = Array.isArray(item?.selected) ? item.selected.map(String) : []
    const custom = typeof item?.custom === 'string' && item.custom.trim().length > 0
      ? item.custom.trim()
      : undefined
    if (selected.length === 0 && custom === undefined) {
      // The host's contract: empty selection and no custom text is an explicit skip.
      return { effect: 'skip', selected, custom }
    }
    const effects = selected.map(label => {
      const known = options.find(option => option.label === label)
      return known?.effect ?? inferEffect(label)
    })
    // Rework outranks confirmation: an answer that also asks for changes is a
    // request for changes, not an approval of what was asked.
    let effect = 'other'
    if (effects.includes('adjust')) effect = 'adjust'
    else if (effects.includes('skip')) effect = 'skip'
    else if (effects.includes('confirm')) effect = 'confirm'
    else if (custom !== undefined) effect = 'adjust'
    return { effect, selected, custom }
  }

  /**
   * Store the outcome of a gate request.
   *
   * @param {string} sessionId
   * @param {string} stage
   * @param {Partial<GateRecord> & { state: string }} entry
   * @returns {GateRecord}
   */
  function record(sessionId, stage, entry) {
    const atMsValue = Number(now())
    const atMs = Number.isFinite(atMsValue) ? atMsValue : Date.now()
    const source = typeof entry.answeredBy === 'string' ? entry.answeredBy.trim() : ''
    const ttlValue = Number(credentialTtlMs)
    const ttl = Number.isFinite(ttlValue) && ttlValue > 0 ? ttlValue : DEFAULT_CREDENTIAL_TTL_MS
    /** @type {GateRecord} */
    const stored = {
      sessionId: String(sessionId ?? 'global'),
      stage: String(stage),
      state: /** @type {any} */ (entry.state),
      confirmed: entry.confirmed === true,
      question: entry.question ?? '',
      options: entry.options ?? [],
      selected: entry.selected ?? [],
      custom: entry.custom,
      ...(entry.issueId ? { issueId: String(entry.issueId) } : {}),
      ...(entry.action ? { action: String(entry.action) } : {}),
      ...(entry.contentHash ? { contentHash: String(entry.contentHash) } : {}),
      ...(entry.answeredBy !== undefined && entry.answeredBy !== null
        ? { answeredBy: entry.answeredBy }
        : {}),
      ...(entry.confirmed === true && source.length > 0
        ? { expiresAt: new Date(atMs + ttl).toISOString() }
        : {}),
      reason: entry.reason ?? '',
      at: new Date(atMs).toISOString(),
    }
    bucket(sessionId).set(stateKey(stage, stored), stored)
    return stored
  }

  /**
   * Ask the user to confirm a stage.
   *
   * @param {object} input
   * @param {string} input.sessionId session the stage belongs to
   * @param {string} input.stage stage id; the unit a confirmation is recorded for
   * @param {string} [input.title] human title of the stage
   * @param {string} [input.summary] what the stage produced, in prose
   * @param {string[]} [input.deliverablePaths] files the user can open and check
   * @param {Array<any>} [input.options] extra options; the canonical three are always offered
   * @param {any} [input.agent] live agent, when the caller already has one
   * @param {number} [input.timeoutMs] foreground wait; `-1` waits indefinitely
   * @param {AbortSignal} [input.signal]
   * @returns {any} the gate record, or a promise of it
   */
  function request(input) {
    const options = normalizeOptions(input?.options)
    const stage = String(input?.stage ?? '')
    if (stage.length === 0) {
      throw new TypeError('coderef-dsh 确认门：缺少 stage 标识，无法记录确认结果')
    }
    const sessionId = String(input?.sessionId ?? 'global')
    const deliverablePaths = (Array.isArray(input?.deliverablePaths) ? input.deliverablePaths : [])
      .map(path => String(path ?? '').trim())
      .filter(path => path.length > 0)
    const title = String(input?.title ?? stage)
    const deliverable = renderDeliverable(input?.summary, deliverablePaths)
    const question = [
      `【确认门 · ${title}】${stage}`,
      deliverable.length > 0 ? deliverable : '（本阶段未提供交付物：请先给出简报与清单再确认）',
      '这一阶段的交付物是否可以确认？确认之后才会进入下一阶段。',
    ].join('\n')
    const questionId = `coderef-confirm-${stage}`
    const scope = normalizeScope(input, question)
    const offered = options.map(option => ({ label: option.label, description: option.description }))
    const timeoutMs = Number.isFinite(input?.timeoutMs) ? Number(input.timeoutMs) : DEFAULT_TIMEOUT_MS
    const agent = resolveAgent(sessionId, input?.agent)
    const service = readService(ctx, 'userQuestions')

    /** @type {Partial<GateRecord>} */
    const base = {
      sessionId,
      stage,
      question,
      options: offered,
      selected: [],
      ...scope,
    }

    const unavailable = (reason) => {
      log.warn?.(`coderef-dsh 确认门降级：${reason}`)
      return record(sessionId, stage, {
        ...base,
        state: CONFIRMATION_STATES.UNAVAILABLE,
        confirmed: false,
        reason,
      })
    }

    if (service === undefined || service === null || typeof service.askTimed !== 'function') {
      return unavailable('宿主未提供 ctx.userQuestions，这道门无法提问；已降级为 inject 模式，请把问题注入对话等用户答复')
    }

    /** @type {any} */
    const payload = {
      agent,
      questions: [{
        id: questionId,
        question,
        header: `确认门 · ${title}`,
        options: offered,
        multiSelect: false,
      }],
      ...(input?.signal !== undefined ? { signal: input.signal } : {}),
    }

    /**
     * @param {any} answer
     * @returns {GateRecord}
     */
    const settle = (answer) => {
      if (answer !== null && typeof answer === 'object' && answer.pending === true) {
        return record(sessionId, stage, {
          ...base,
          state: CONFIRMATION_STATES.PENDING,
          confirmed: false,
          reason: '等待答复超时：问题仍可回答，但此刻未获确认',
        })
      }
      const { effect, selected, custom } = interpretAnswer(answer, questionId, options)
      if (effect === 'confirm') {
        // Only a confirmed answer carries the human-side source. An adjust or
        // skip answer must never become an approval credential later.
        return record(sessionId, stage, {
          ...base,
          state: CONFIRMATION_STATES.CONFIRMED,
          confirmed: true,
          selected,
          custom,
          answeredBy: humanAnswerSource(answer),
          reason: '用户已确认：可以进入下一阶段',
        })
      }
      if (effect === 'adjust') {
        return record(sessionId, stage, {
          ...base,
          state: CONFIRMATION_STATES.ADJUSTED,
          confirmed: false,
          selected,
          custom,
          reason: '用户要求调整：按反馈修订后重新提交，再次过门',
        })
      }
      if (effect === 'skip') {
        return record(sessionId, stage, {
          ...base,
          state: CONFIRMATION_STATES.SKIPPED,
          confirmed: false,
          selected,
          custom,
          reason: '用户跳过了这道门：跳过不等于确认，仍未获确认',
        })
      }
      return record(sessionId, stage, {
        ...base,
        state: CONFIRMATION_STATES.ADJUSTED,
        confirmed: false,
        selected,
        custom,
        reason: '用户的选择无法判定为确认：需要人复核后再过门',
      })
    }

    try {
      let call
      if (timeoutMs === -1) {
        // An indefinite wait has no timed form; the blocking ask is the honest one.
        if (typeof service.ask !== 'function') {
          return unavailable('宿主只提供 timed 提问，无法无限等待；请改用有限等待')
        }
        call = service.ask(payload)
      } else {
        call = service.askTimed(payload, `coderef-gate-${randomUUID()}`, timeoutMs)
      }
      if (call !== null && typeof call === 'object' && typeof call.then === 'function') {
        return call.then(
          answer => settle(answer),
          error => unavailable(`提问失败：${String(error?.message ?? error)}`),
        )
      }
      return settle(call)
    } catch (error) {
      return unavailable(`提问失败：${String(error?.message ?? error)}`)
    }
  }

  /**
   * Whether a stage is confirmed for a session.
   *
   * @param {string} sessionId
   * @param {string} stage
   * @returns {boolean}
   */
  function isConfirmed(sessionId, stage) {
    return states.get(String(sessionId ?? 'global'))?.get(String(stage))?.confirmed === true
  }

  /**
   * The recorded state of a gate, for callers that want to explain it.
   *
   * @param {string} sessionId
   * @param {string} stage
   * @returns {GateRecord | undefined}
   */
  function stateOf(sessionId, stage, scope) {
    const map = states.get(String(sessionId ?? 'global'))
    if (map === undefined) return undefined
    return map.get(stateKey(stage, scope))
  }

  /**
   * 所有「已确认且带人侧来源」的记录，按 session 汇总。只有 answeredBy 会进
   * 这里——跳过、调整、超时、未问过的门都没有人侧凭据，不能派生 human 角色。
   * 这是角色映射唯一允许读取确认门的出口。
   *
   * @returns {Record<string, string[]>} session id → 人侧回答来源列表
   */
  function confirmationCredentials() {
    /** @type {Record<string, Array<Record<string, any>>>} */
    const out = {}
    for (const [session, byStage] of states) {
      const key = String(session ?? 'global')
      const credentials = out[key] ?? (out[key] = [])
      for (const record of byStage.values()) {
        if (record.confirmed !== true) continue
        const source = record.answeredBy
        if (typeof source !== 'string' || source.trim().length === 0) continue
        credentials.push({
          sessionId: key,
          identity: source.trim(),
          answeredBy: source.trim(),
          stage: record.stage,
          ...(record.issueId ? { issueId: record.issueId } : {}),
          ...(record.action ? { action: record.action } : {}),
          ...(record.contentHash ? { contentHash: record.contentHash } : {}),
          at: record.at,
          expiresAt: record.expiresAt,
        })
      }
    }
    return out
  }

  /**
   * Rebuild narrow credentials from persistent JSONL mirrors. Only confirmed,
   * human-sourced, unexpired records with a stage and time are accepted.
   * Legacy records without scope/expiry remain audit history, not authority.
   *
   * @param {Iterable<Record<string, any>>} entries
   * @returns {number} number of records restored
   */
  function restore(entries) {
    if (entries === null || entries === undefined || typeof entries[Symbol.iterator] !== 'function') {
      return 0
    }
    const nowMs = Number(now())
    const time = Number.isFinite(nowMs) ? nowMs : Date.now()
    let restored = 0
    for (const entry of entries) {
      if (entry?.confirmed !== true) continue
      const sessionId = String(entry.session ?? entry.sessionId ?? '').trim()
      const stage = String(entry.stage ?? '').trim()
      const answeredBy = String(entry.answered_by ?? entry.answeredBy ?? '').trim()
      const at = String(entry.ts ?? entry.at ?? '').trim()
      const expiresAt = String(entry.expires_at ?? entry.expiresAt ?? '').trim()
      const expiresMs = Date.parse(expiresAt)
      if (sessionId.length === 0 || stage.length === 0 || answeredBy.length === 0
          || !Number.isFinite(Date.parse(at)) || !Number.isFinite(expiresMs) || expiresMs <= time) {
        continue
      }
      const issueId = String(entry.issue_id ?? entry.issueId ?? '').trim()
      const action = String(entry.action ?? '').trim()
      if ((issueId.length > 0 && action.length === 0)
          || (issueId.length === 0 && stage.length === 0)) continue
      const contentHash = String(entry.content_hash ?? entry.contentHash ?? '').trim()
      const restoredRecord = {
        sessionId,
        stage,
        state: CONFIRMATION_STATES.CONFIRMED,
        confirmed: true,
        question: '',
        options: [],
        selected: [],
        answeredBy,
        at,
        expiresAt,
        ...(issueId ? { issueId } : {}),
        ...(action ? { action } : {}),
        ...(contentHash ? { contentHash } : {}),
        reason: String(entry.reason ?? '已从持久化确认记录恢复'),
      }
      bucket(sessionId).set(stateKey(stage, restoredRecord), restoredRecord)
      restored += 1
    }
    return restored
  }

  function answeredBySources() {
    /** @type {Record<string, string[]>} */
    const out = {}
    for (const [session, credentials] of Object.entries(confirmationCredentials())) {
      const sources = out[session] ?? (out[session] = [])
      for (const credential of credentials) {
        if (!sources.includes(credential.identity)) sources.push(credential.identity)
      }
    }
    return out
  }

  /**
   * Record a confirmation that arrived outside the question channel — the way
   * inject mode gets its answer, when the human replies in the conversation.
   *
   * With an explicit `roles` mapping the caller must be bindable through
   * `exec.agent.session.id`, and the record must already carry the human-side
   * `answeredBy` from `askTimed`. A self-reported `confirm` without either
   * credential is refused (fail-closed) and never writes `confirmed:true`.
   * The auditor's own refusal stays with the existing role guard; this module
   * does not reimplement that judgement.
   *
   * @param {string} sessionId
   * @param {string} stage
   * @param {{ exec?: any, reason?: string }} [meta] `meta.role` is never read
   * @returns {GateRecord}
   */
  function confirm(sessionId, stage, meta = {}) {
    const existing = stateOf(sessionId, stage, meta)
    const base = {
      ...(existing ?? {}),
      sessionId: String(sessionId ?? 'global'),
      stage: String(stage),
    }
    if (roleConfigured) {
      const callerRole = mappedCallerRole(meta?.exec, roleMap, true)
      const answeredBy = existing?.answeredBy
      const hasHumanSource = typeof answeredBy === 'string' && answeredBy.trim().length > 0
      if (callerRole === 'unmapped' || !hasHumanSource) {
        const reason = [
          'coderef-dsh 批准凭据拒绝：无调用者/人侧凭据，未写入「已确认」。',
          `  调用者角色：${callerRole}（只来自 exec.agent.session.id 经 options.roles 映射，不采信自述）`,
          `  人侧回答来源：${hasHumanSource ? answeredBy : '无（askTimed 未记录 answeredBy）'}`,
          '  出路：先让人通过 ctx.userQuestions.askTimed 回答这道门，再由已映射的调用者记录确认。',
        ].join('\n')
        log.warn?.(`coderef-dsh 批准凭据拒绝：无调用者/人侧凭据（session=${base.sessionId}, stage=${base.stage}）`)
        return record(sessionId, stage, {
          ...base,
          state: CONFIRMATION_STATES.PENDING,
          confirmed: false,
          reason,
        })
      }
    }
    return record(sessionId, stage, {
      ...base,
      state: CONFIRMATION_STATES.CONFIRMED,
      confirmed: true,
      reason: meta?.reason ?? '用户已确认：可以进入下一阶段',
    })
  }

  /**
   * The judgement a guard is built on: a reason to refuse, or nothing.
   *
   * @param {any} exec tool execution; carries the session
   * @param {string} stage the stage whose confirmation the call depends on
   * @returns {string | undefined} refusal reason, or undefined when confirmed
   */
  function requireConfirmed(exec, stage) {
    const session = sessionKey(exec)
    const stageId = String(stage ?? '')
    if (stageId.length === 0) {
      return deny(trace, exec, 'CONFIRM-STAGE', [
        'coderef-dsh 确认门拒绝：未指定阶段，无法判断是否已获确认。',
        '  依据：5.x 铁律「未确认不得进下一阶段」。',
        '  出路：调用方必须指明这次调用依赖哪个阶段的确认。',
      ])
    }
    const state = stateOf(session, stageId)
    if (state?.confirmed === true) return undefined

    const lines = [
      `coderef-dsh 确认门拒绝：阶段「${stageId}」未获确认。`,
      '  依据：5.x 铁律「未确认不得进下一阶段」——交付物优先，停下汇报，等用户答复。',
    ]
    const credentialDenied = typeof state?.reason === 'string' && state.reason.includes('无调用者/人侧凭据')
    if (state === undefined) {
      lines.push('  现状：这道门还没有被请求过，用户从未被问过。')
    } else if (credentialDenied) {
      lines.push(`  现状：${state.reason.split('\n')[0]}`)
    } else if (state.state === CONFIRMATION_STATES.SKIPPED) {
      lines.push('  现状：用户跳过了这道门——跳过不等于确认。')
    } else if (state.state === CONFIRMATION_STATES.PENDING) {
      lines.push('  现状：提问超时未答，问题仍可回答，但此刻未获确认。')
    } else if (state.state === CONFIRMATION_STATES.ADJUSTED) {
      lines.push('  现状：用户要求调整，尚未定稿。')
    } else if (state.state === CONFIRMATION_STATES.UNAVAILABLE) {
      lines.push('  现状：确认门不可用（宿主没有提问通道），已降级为 inject 模式。')
    }
    lines.push('  出路：先把本阶段交付物（简报 + 清单/路径）交给用户，请用户确认后再执行下一阶段的动作。')
    return deny(trace, exec, `CONFIRM-${stageId}`, lines)
  }

  /**
   * Drop a session's gate state.
   *
   * @param {string} sessionId
   */
  function forget(sessionId) {
    states.delete(String(sessionId ?? 'global'))
  }

  return {
    request, isConfirmed, requireConfirmed, stateOf,
    answeredBySources, confirmationCredentials, restore, confirm, forget,
  }
}

// ---------------------------------------------------------------------------
// Persistent mirror (stage 3 telemetry). The gate's Map stays authoritative;
// the JSONL file is only a durable copy used for cross-session measurement.
// ---------------------------------------------------------------------------

/**
 * @param {string} session
 * @returns {string} safe per-session file name
 */
function gateSessionFile(session) {
  return `${encodeURIComponent(String(session ?? 'global'))}.jsonl`
}

/**
 * @param {string} dir
 * @param {any} log
 * @param {string} session
 * @param {Record<string, any>} entry
 */
function appendGateLine(dir, log, session, entry) {
  try {
    const root = String(dir ?? '.')
    mkdirSync(root, { recursive: true })
    appendFileSync(join(root, gateSessionFile(session)), `${JSON.stringify(entry)}\n`, 'utf8')
  } catch (error) {
    log?.warn?.(`coderef-dsh: stage confirmation log write failed: ${String(error?.message ?? error)}`)
  }
}

/**
 * Wrap a confirmation gate with a JSONL mirror. Each (session, stage) gets an
 * incrementing attempt number: "验一次通过率" needs to tell a first pass from a
 * retry. Every other method is the original closure, so judgement is unchanged.
 *
 * @param {object} options
 * @param {any} options.confirmation gate returned by createConfirmationGate
 * @param {string} options.dir directory holding `<session>.jsonl`
 * @param {any} [options.log]
 * @returns {any} the gate API plus close()
 */
export function createPersistentConfirmation({ confirmation, dir, log } = {}) {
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
   * @param {any} record
   * @param {string} session
   * @param {string} stage
   * @param {number} attempt
   */
  function mirror(record, session, stage, attempt) {
    appendGateLine(dir, logger, session, {
      attempt,
      ts: typeof record?.at === 'string' && record.at.length > 0 ? record.at : new Date().toISOString(),
      session,
      stage,
      state: record?.state ?? '',
      confirmed: record?.confirmed === true,
      // 复用确认门记录里已有的 answeredBy，落盘改名 answered_by 只是 JSONL 的
      // snake_case 约定；不新增 approvedBy 之类的第二凭据字段。
      ...(typeof record?.answeredBy === 'string' && record.answeredBy.trim().length > 0
        ? { answered_by: record.answeredBy.trim() }
        : {}),
      ...(record?.issueId ? { issue_id: record.issueId } : {}),
      ...(record?.action ? { action: record.action } : {}),
      ...(record?.contentHash ? { content_hash: record.contentHash } : {}),
      ...(record?.expiresAt ? { expires_at: record.expiresAt } : {}),
      reason: record?.reason ?? '',
    })
  }

  /**
   * @param {any} input
   * @returns {any}
   */
  function request(input) {
    const session = String(input?.sessionId ?? 'global')
    const stage = String(input?.stage ?? '')
    const result = confirmation.request(input)
    const record = result => {
      mirror(result, session, stage, nextAttempt(session, stage))
      return result
    }
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      return Promise.resolve(result).then(record)
    }
    return record(result)
  }

  /**
   * @param {string} sessionId
   * @param {string} stage
   * @param {{ reason?: string }} [meta]
   * @returns {any}
   */
  function confirm(sessionId, stage, meta) {
    const session = String(sessionId ?? 'global')
    const stageId = String(stage ?? '')
    const result = confirmation.confirm(sessionId, stage, meta)
    mirror(result, session, stageId, nextAttempt(session, stageId))
    return result
  }

  /**
   * @param {string} sessionId
   */
  function forget(sessionId) {
    attempts.delete(String(sessionId ?? 'global'))
    return confirmation.forget(sessionId)
  }

  return { ...confirmation, request, confirm, forget, close() {} }
}
