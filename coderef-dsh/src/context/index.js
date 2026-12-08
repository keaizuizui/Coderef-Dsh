/**
 * Context injection: the replacement for "write rules into AGENTS.md".
 *
 * Per turn the plugin has up to six things to say, and they are not equally
 * worth their tokens:
 *   - the resident line (what background consolidation just found) — freshest,
 *     and the thing a model is most likely to ignore on its own;
 *   - the dream (quoted, never paraphrased);
 *   - the confirmed intent digest plus what changed last turn;
 *   - the kernel's architecture identity signal — a structured conclusion to
 *     read, never a predicate to enforce (ownership stays with a human);
 *   - the kernel's environment digest, which is the only one that can be
 *     regenerated without loss.
 *
 * They enter as one user-role message, so they replay, compact and appear in the
 * transcript like any other context — and nothing is written into the project.
 *
 * Fitting them into `maxBytes` is therefore an allocation problem, not a slice:
 * a blind `slice(0, maxBytes)` drops whatever happens to be last, which is
 * exactly how the one line that mattered disappears.
 */
import { randomUUID } from 'node:crypto'

import { digestHash, renderDigest } from '../intent/compile.js'
import { renderTurnChanges } from '../observation/trace.js'

/** Appended to a section that had to be shortened to fit. */
const TRUNCATED_MARK = '…（已截断）'
/** Appended once to the whole injection when anything had to give way. */
const BUDGET_MARK = '…（上下文已截断，低优先级内容已让位）'
const SEPARATOR = '\n'
/**
 * At or below this importance a section is discarded whole before any section
 * is shortened: a regenerable fact is worth less than half of a hard rule.
 */
const REGENERABLE_PRIORITY = 4
/**
 * The governance-status block outranks the memory digest but yields to `[拦截]`.
 * `[拦截]` is priority 1 and atomic; memory is priority 4 and regenerable, so
 * 2 is the honest middle: it is dropped before a denial, never before memory.
 */
export const GOVERNANCE_STATUS_PRIORITY = 2
/**
 * The architecture identity block yields to governance status (2) and to
 * `[拦截]` (1), but outranks the regenerable memory (4): a verdict the kernel
 * computed once is worth more than a digest that can be rebuilt.
 *
 * It is a signal for a human, not a guard — priority only decides what
 * survives a byte budget, never what is enforced.
 */
export const ARCHITECTURE_IDENTITY_PRIORITY = 3

/**
 * Extract the *enforceable* part of an intent set: forbid patterns from
 * confirmed L0/L1 records only. The intent's title/statement are deliberately
 * not copied — the digest already carries the prose, and a second copy would
 * read as a second rule.
 * @param {import('../intent/load.js').IntentSet} set
 * @returns {{ ok: true, entries: string[] }}
 */
export function renderBansFromIntentSet(set) {
  if (set === null || typeof set !== 'object' || set.missing === true) {
    return { ok: true, entries: [] }
  }
  /** @type {string[]} */
  const entries = []
  for (const record of set.active ?? []) {
    if (record.tier !== 'L0' && record.tier !== 'L1') continue
    if (record.status !== 'confirmed') continue
    const compiled = record.compiles_to
    if (compiled === null || typeof compiled !== 'object') continue
    if (compiled.kind !== 'forbid_paths' && compiled.kind !== 'forbid_imports') continue
    const patterns = [
      ...(Array.isArray(compiled.patterns) ? compiled.patterns : []),
      ...(Array.isArray(compiled.modules) ? compiled.modules : []),
    ]
    for (const pattern of patterns) {
      if (typeof pattern === 'string' && pattern.length > 0) entries.push(`${record.id} 禁止 ${pattern}`)
    }
  }
  return { ok: true, entries }
}

/**
 * Render the two-line governance snapshot. Both toggles come from the caller's
 * live options, never from a hardcoded "enabled". A bans read that failed is
 * reported as failure rather than silently rendered as "no bans".
 *
 * 说人话：原来写「角色守卫：未启用（roleGuards=false）｜阶段门：未启用
 * （governance=false）」——配置项的转述。读的人看不出这两道防线在管什么、
 * 没开后自己多担了什么。现在每道防线一句话：它在管什么、没开时谁替你管。
 * 写文件那道保护一直在，所以「没开」不等于「什么都不拦」，这句不能说漏。
 * @param {{ roleGuards: unknown, governance: unknown, bans?: { ok: boolean, entries?: string[] } }} status
 * @returns {string} exactly two lines
 */
export function renderGovernanceStatus({ roleGuards, governance, bans }) {
  const roleLine = roleGuards === true
    ? '只有指定身份能动指定工具'
    : '不管谁能动哪些工具（写文件那层还拦着）'
  const gateLine = governance === true
    ? '进下一步必须你点头'
    : '不用你点头也能进下一步'
  const allOn = roleGuards === true && governance === true
  let banLine = '[禁令] 无生效禁令'
  if (bans?.ok === false) {
    banLine = '[禁令] 禁令读取失败'
  } else if (Array.isArray(bans?.entries) && bans.entries.length > 0) {
    banLine = `[禁令] ${bans.entries.join('；')}`
  }
  const offer = allOn ? '' : '想打开的话说一声。'
  return `[治理] ${roleLine}，${gateLine}。${offer}\n${banLine}`
}

/** Kernel text is untrusted: one ref must never turn into several prompt lines. */
function oneLine(value) {
  return String(value ?? '').replace(/[\r\n\u0000-\u001F\u007F]/gu, ' ').replace(/\s+/gu, ' ').trim()
}

/**
 * Render `arch_audit.identity` (the `_identity_briefing` list) as a *signal*.
 *
 * Only verdicts and their refs are copied — never the kernel's full report, and
 * never a bare fan_in number promoted into a verdict. Missing or empty data is
 * reported as missing; a verdict is never invented. The final ownership call
 * stays with the human reading this block, so no guard is involved.
 *
 * Both shapes are accepted: the compact `arch_audit.identity` item
 * (`class_name` + `verdicts`) and the `arch_insight.identity_insight` item
 * (`name` + `copies[].verdict` + `copies[].refs`), which is where the refs live.
 *
 * @param {unknown} identity
 * @returns {string}
 */
export function renderArchitectureIdentity(identity) {
  const items = Array.isArray(identity)
    ? identity.filter(item => item !== null && typeof item === 'object' && !Array.isArray(item))
    : []
  if (items.length === 0) return '[架构身份] 无架构身份数据'

  /** @type {string[]} */
  const lines = []
  for (const item of items.slice(0, 6)) {
    const copies = Array.isArray(item.copies)
      ? item.copies.filter(copy => copy !== null && typeof copy === 'object')
      : []
    const verdicts = [...new Set([
      ...(Array.isArray(item.verdicts) ? item.verdicts : []),
      ...copies.map(copy => copy.verdict),
    ].map(oneLine).filter(text => text.length > 0))]
    if (verdicts.length === 0) continue

    /** @type {Array<{ file: string, line: number, sym: string }>} */
    const refs = []
    for (const source of [item, ...copies]) {
      for (const ref of Array.isArray(source.refs) ? source.refs : []) {
        if (ref === null || typeof ref !== 'object') continue
        refs.push({
          file: oneLine(ref.file),
          line: Number.isFinite(ref.line) ? Number(ref.line) : 0,
          sym: oneLine(ref.sym),
        })
      }
    }
    const shown = refs.slice(0, 3)
      .map(ref => `${ref.file}:${ref.line} ${ref.sym}`.trim())
      .filter(text => text.length > 1)
      .join('；')
    const name = oneLine(item.class_name ?? item.name) || '(未命名副本组)'
    lines.push(`- ${name}：${verdicts.join(' / ')}${shown.length > 0 ? `（证据：${shown}）` : ''}`)
  }
  if (lines.length === 0) return '[架构身份] 无架构身份数据'

  return [
    '[架构身份] 内核 arch_audit.identity 结构化结论（供人参考，不代表归属已定）：',
    ...lines,
    '注：裸 fan_in 只是信号不是判据，高入度可能是正常工具模块；最终归属由人拍板。',
  ].join('\n')
}

/**
 * Shorten a digest while keeping what must not be lost: the header line and
 * every L0 record. L0 is where prohibitions live, so dropping it turns the
 * injection from a constraint into a suggestion.
 * @param {string} text
 * @param {number} room characters available for the kept prefix
 * @returns {string}
 */
function shrinkIntent(text, room) {
  const lines = text.split(SEPARATOR)
  const header = lines[0] ?? ''
  let kept = header
  for (const line of lines) {
    if (!/^L0-\d/.test(line)) continue
    const next = `${kept}${SEPARATOR}${line}`
    // The first L0 record is kept even when it overflows: a prohibition the
    // model never saw is worse than an injection that runs a line long.
    if (next.length > room && kept !== header) break
    kept = next
  }
  return kept
}

/**
 * @typedef {object} Section
 * @property {string} name
 * @property {string} text
 * @property {number} priority lower is more important
 * @property {boolean} [atomic] never shortened and never dropped
 * @property {boolean} [regenerable] discarded whole before anything is shortened
 * @property {(room: number) => string} [shrink] builds the prefix kept on truncation
 */

/**
 * Render a prefix of a section, marked as shortened, that fits `allowance`.
 * @param {Section} section
 * @param {number} allowance
 * @returns {string} empty when nothing fits
 */
function shrinkSection(section, allowance) {
  const room = allowance - TRUNCATED_MARK.length
  if (room <= 0) return ''
  const body = typeof section.shrink === 'function'
    ? section.shrink(room)
    : section.text.slice(0, room).replace(/\s+$/u, '')
  if (typeof body !== 'string' || body.length === 0) return ''
  return `${body}${TRUNCATED_MARK}`
}

/**
 * Lay sections out in the order given while honouring a character budget by
 * priority. Pure: reads nothing, remembers nothing, so it can be asserted on.
 *
 * Policy, from least to most important:
 *   1. regenerable sections are dropped whole (their content can be re-read);
 *   2. the remaining sections are truncated, least important first, keeping a
 *      prefix plus a marker;
 *   3. atomic sections are never touched, even when they alone exceed the
 *      budget — a resident finding is the reason the budget exists.
 *
 * @param {{ sections: Section[], maxBytes: number }} input
 * @returns {{ text: string, dropped: string[], truncated: string[] }}
 */
export function assembleSections({ sections, maxBytes }) {
  /** @type {Section[]} */
  const present = []
  for (const section of sections ?? []) {
    if (section === null || typeof section !== 'object') continue
    if (typeof section.text !== 'string' || section.text.trim().length === 0) continue
    present.push(section)
  }

  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.trunc(maxBytes)) : Infinity
  /** @type {Map<Section, string>} keeps insertion order, i.e. presentation order */
  const live = new Map(present.map(section => [section, section.text]))
  const measure = () => [...live.values()].join(SEPARATOR).length

  const isAtomic = section => section.atomic === true || section.name === 'resident'
  const isRegenerable = section => section.regenerable === true
    || (section.regenerable === undefined && (Number(section.priority) || 0) >= REGENERABLE_PRIORITY)

  // Least important first: that is the order in which things give way.
  const yielding = [...present].sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0))

  /** @type {string[]} */
  const dropped = []
  /** @type {string[]} */
  const truncated = []

  // Phase 1 — discard what can be re-read rather than what can only be cut.
  for (const section of yielding) {
    if (measure() <= limit) break
    if (!live.has(section) || isAtomic(section) || !isRegenerable(section)) continue
    live.delete(section)
    dropped.push(section.name)
  }

  // Phase 2 — shorten the rest, least important first, sharing what is left.
  for (const section of yielding) {
    if (measure() <= limit) break
    if (!live.has(section) || isAtomic(section)) continue
    const current = /** @type {string} */ (live.get(section))
    const others = [...live.keys()].filter(other => other !== section)
    const othersLength = others.reduce((sum, other) => sum + /** @type {string} */ (live.get(other)).length, 0)
      + SEPARATOR.length * others.length
    const next = shrinkSection(section, limit - othersLength)
    if (next.length === 0) {
      live.delete(section)
      dropped.push(section.name)
      continue
    }
    // No progress means the caller's shrinker cannot help; stop rather than loop.
    if (next.length >= current.length) break
    live.set(section, next)
    truncated.push(section.name)
  }

  let text = [...live.values()].join(SEPARATOR)
  if (dropped.length > 0 || truncated.length > 0) text = `${text}${SEPARATOR}${BUDGET_MARK}`
  return { text, dropped, truncated }
}

/** Recursively freeze a cloned value, mirroring the host's message factory. */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/**
 * Build one immutable user-role message without importing host internals.
 * Mirrors `createMessage({...input, role:'user', id})` from `@deepseek-ai/dsh-llm`.
 * @param {string} text
 * @returns {any}
 */
export function createContextMessage(text) {
  const name = 'coderef-intent'
  return deepFreeze(structuredClone({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: name, form: 'snapshot', sections: [{ name, text }] },
  }))
}

/**
 * @param {object} options
 * @param {() => import('../intent/load.js').IntentSet} options.intentSet
 * @param {number} options.maxBytes cap on the injected text
 * @param {boolean} options.oncePerTurn inject only at the first step of each turn
 * @param {any} [options.trace]
 * @param {() => Promise<string>} [options.readDream] the kernel's rendered slice
 * @param {() => Promise<string>} [options.readMemory] the kernel's environment digest
 * @param {() => Promise<string>} [options.readResident] the last background consolidation
 * @param {(sessionId: string) => Promise<string>} [options.readSkill] skill-layer notes (stage progress, dream reminder)
 * @param {() => Promise<string>} [options.readExtra] system self-evidence (gate hit rate, injection rate)
 * @param {() => Promise<string>} [options.readHealth] degraded-capability notice
 * @param {() => unknown} [options.readArchitecture] kernel arch_audit.identity signal (inject only, never a guard)
 * @param {() => { roleGuards: unknown, governance: unknown, bans?: { ok: boolean, entries?: string[] } }} [options.governanceStatus] live switch/ban snapshot
 * @returns {(payload: any, next: () => Promise<any>) => Promise<any>}
 */
export function createPreStepHandler({ intentSet, maxBytes, oncePerTurn, trace, readDream, readMemory, readResident, readHealth, readSkill, readExtra, readArchitecture, governanceStatus }) {
  /** @type {Map<string, string>} session -> turn key already injected */
  const injected = new Map()

  return async function coderefIntentPreStep(payload, next) {
    const decision = await next()
    if (decision?.kind === 'reject') return decision
    if (payload.signal?.aborted) return decision

    // Context injection is best-effort: a failure here must degrade to "no extra
    // context", never to a broken turn.
    try {
      const session = String(payload.agent?.session?.id ?? 'global')
      const digest = renderDigest(intentSet())
      const turnKey = `${payload.turn}:${digestHash(digest)}`
      if (oncePerTurn && injected.get(session) === turnKey) return decision
      injected.set(session, turnKey)

      // Consumed only when this turn actually receives an injection, so a skipped
      // turn does not silently drop the record of what changed.
      const changes = trace?.takeTurnChanges?.(session)
      const changeLine = changes === undefined ? '' : renderTurnChanges(changes)

      let dreamLine = ''
      if (readDream !== undefined) {
        // A dream that cannot be read must cost the dream, not the intent digest
        // that was already assembled next to it.
        try {
          const text = await readDream()
          // Quoted, not summarised: a paraphrase of a dream is a second dream.
          if (text.length > 0) {
            dreamLine = `[梦] .coderef/dream/DREAM.md（假设，非审计结论；引用前先核验 evidence）\n${text}`
          }
        } catch {
          dreamLine = ''
        }
      }

      let memoryLine = ''
      if (readMemory !== undefined) {
        try {
          memoryLine = await readMemory()
        } catch {
          memoryLine = ''
        }
      }

      let residentLine = ''
      if (readResident !== undefined) {
        try {
          residentLine = await readResident()
        } catch {
          residentLine = ''
        }
      }

      // Presentation order is fixed and independent from priority: a section's
      // importance decides whether it survives, not where it is read.
      // Intent stays ahead of the dream because the digest is what the guards
      // enforce; the dream is a hypothesis about it.
      // A degraded capability has to be read before anything it undermines:
      // "the graph has no edges" reframes every impact claim that follows.
      let healthLine = ''
      if (readHealth !== undefined) {
        try {
          healthLine = await readHealth()
        } catch {
          healthLine = ''
        }
      }

      // The model must see that it was just refused — a denial that only lands
      // in a JSONL file never reaches the next turn, so the same offence
      // silently repeats. This renders what trace already records in memory.
      let denialLine = ''
      if (trace !== undefined && typeof trace.denialEntries === 'function') {
        try {
          const entries = trace.denialEntries(session) ?? []
          if (entries.length > 0) {
            const listed = entries
              .slice(0, 5)
              .map(e => `${e.ruleId}×${e.count}`)
              .join('、')
            denialLine = `[拦截] 本会话已有守卫拒绝：${listed}。重复同一动作只会再次被拒；若决策本身需要变更，请提出意图修订而不是重试。`
          }
        } catch {
          denialLine = ''
        }
      }

      let governanceLine = ''
      if (governanceStatus !== undefined) {
        try {
          governanceLine = renderGovernanceStatus(governanceStatus())
        } catch {
          // A snapshot that cannot be read is reported, never guessed at.
          governanceLine = '[治理] 状态读取失败\n[禁令] 禁令读取失败'
        }
      }

      // The architecture signal is inject-only. An empty read says so plainly;
      // a failed read says so too — neither may invent a verdict.
      let architectureLine = ''
      if (readArchitecture !== undefined) {
        try {
          architectureLine = renderArchitectureIdentity(await readArchitecture())
        } catch {
          architectureLine = '[架构身份] 读取失败'
        }
      }

      let skillLine = ''
      if (readSkill !== undefined) {
        try {
          skillLine = await readSkill(session)
        } catch {
          skillLine = ''
        }
      }

      let extraLine = ''
      if (readExtra !== undefined) {
        try {
          extraLine = await readExtra()
        } catch {
          extraLine = ''
        }
      }

      const { text } = assembleSections({
        maxBytes,
        sections: [
          { name: 'health', text: healthLine, priority: 0, atomic: true },
          { name: 'resident', text: residentLine, priority: 1, atomic: true },
          { name: 'governance', text: governanceLine, priority: GOVERNANCE_STATUS_PRIORITY },
          { name: 'architecture', text: architectureLine, priority: ARCHITECTURE_IDENTITY_PRIORITY },
          {
            name: 'intent',
            text: changeLine.length > 0 ? `${digest}${SEPARATOR}${changeLine}` : digest,
            priority: 3,
            shrink: room => shrinkIntent(digest, room),
          },
          { name: 'dream', text: dreamLine, priority: 2 },
          { name: 'memory', text: memoryLine, priority: 4, regenerable: true },
          { name: 'skill', text: skillLine, priority: 5, regenerable: true },
          { name: 'denials', text: denialLine, priority: 1, atomic: true },
          { name: 'extra', text: extraLine, priority: 2 },
        ],
      })

      return { ...decision, messages: [...(decision.messages ?? []), createContextMessage(text)] }
    } catch {
      return decision
    }
  }
}
