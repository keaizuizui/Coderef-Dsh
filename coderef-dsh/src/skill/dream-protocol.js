/**
 * Dream protocol: the 5.x "梦协议" as a mechanism.
 *
 * 5.x states the protocol in `coderef-mcp/SKILL.md`:
 *   1. 开工前先看梦 (the dream is a hypothesis, not an audit conclusion);
 *   2. 关键节点 seed (1–3 notes, each ≤200 chars);
 *   3. 不自动 run (the kernel decides when a dream is due);
 *   4. 引用梦必须标注假设;
 *   5. 冲突以工具为准，并 seed 一条「梦错了」的 pitfall;
 *   6. 草稿必须先确认.
 *
 * Rules 3, 4 and 6 belong to the kernel and to the confirmation gate; this
 * module owns rules 1 and 2 — the two that are about *when* the agent pays
 * attention, which nothing else can enforce.
 *
 * Two deliberate restraints:
 *   - `openingNote` reminds the model to look at the dream; it never copies the
 *     dream's content into a prompt. The kernel injects the dream itself, and a
 *     paraphrase of a dream is a second dream.
 *   - `onEvent` seeds at most three notes per turn. A dream that collects
 *     everything is a transcript, not a dream.
 */

/**
 * The four key moments 5.x names as seed triggers, in the order they are
 * checked. `kind` is the kernel's seed kind for that moment.
 * @type {ReadonlyArray<{ id: string, label: string, kind: string }>}
 */
export const SEED_TRIGGERS = Object.freeze([
  Object.freeze({ id: 'user-correction', label: '用户纠正', kind: 'pitfall' }),
  Object.freeze({ id: 'guard-blocked', label: '守卫拦截', kind: 'pitfall' }),
  Object.freeze({ id: 'findings-refuted', label: '论断被推翻', kind: 'pitfall' }),
  Object.freeze({ id: 'decision', label: '影响后续的决策', kind: 'association' }),
])

/** How many seed notes one turn may produce (5.x: 最多 1–3 条). */
export const MAX_SEEDS_PER_TURN = 3

/** How long one seed note may be (5.x: 每条 ≤200 字). */
export const MAX_SEED_CHARS = 200

/**
 * Patterns that identify each trigger, checked in the order of
 * {@link SEED_TRIGGERS}.
 */
const TRIGGER_PATTERNS = Object.freeze([
  Object.freeze({ id: 'user-correction', re: /correction|corrected|user[-_ ]?correct|纠正|改口|用户反馈| misunderstood|误解/ }),
  Object.freeze({ id: 'guard-blocked', re: /guard|denied|denial|blocked|intercept|拦截|拒绝|退化/ }),
  Object.freeze({ id: 'findings-refuted', re: /verify[-_ ]?findings|refuted|contradict|推翻|论断|不成立/ }),
  Object.freeze({ id: 'decision', re: /decision|decided|chose|拍板|决策|定标|取舍/ }),
])

/**
 * The fields that name the event's kind. A caller that says what happened
 * should be believed before anything is guessed from free text.
 */
const KIND_FIELDS = Object.freeze(['type', 'kind', 'trigger', 'event'])

/**
 * Classify an event into one of the four seed triggers.
 *
 * The event vocabulary is the caller's, so the classifier reads the fields that
 * name a kind first and only then scans the rest. Anything unrecognised is not
 * a seed trigger — silence is cheaper than a wrong note.
 *
 * @param {any} event
 * @returns {string | undefined} trigger id
 */
function classify(event) {
  if (event === null || typeof event !== 'object') return undefined

  /** @type {string[]} */
  const named = []
  for (const field of KIND_FIELDS) {
    const value = event[field]
    if (typeof value === 'string') named.push(value.toLowerCase().replace(/_/g, '-'))
  }
  for (const candidate of named) {
    for (const trigger of TRIGGER_PATTERNS) {
      if (candidate.includes(trigger.id)) return trigger.id
    }
  }

  /** @type {string[]} */
  const context = []
  for (const [key, value] of Object.entries(event)) {
    if (KIND_FIELDS.includes(key)) continue
    if (typeof value === 'string') context.push(value.toLowerCase())
  }
  const haystack = context.join(' ')
  if (haystack.length === 0) return undefined
  for (const trigger of TRIGGER_PATTERNS) {
    if (trigger.re.test(haystack)) return trigger.id
  }
  return undefined
}

/**
 * Trim a note to the 5.x length rule without splitting a character.
 *
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
function clamp(text, limit) {
  const characters = [...String(text ?? '')]
  if (characters.length <= limit) return characters.join('')
  return `${characters.slice(0, limit - 1).join('')}…`
}

/**
 * Create the dream protocol.
 *
 * @param {object} options
 * @param {() => string | Promise<string>} options.readDream reads the kernel's rendered dream; empty when there is none
 * @param {(note: { text: string, trigger: string, label: string, kind: string, source: string, evidence?: string[] }) => any} options.seed persists one note into the dream's seed queue
 * @param {any} [options.logger]
 * @param {string} [options.source] source tag recorded with every seed
 * @returns {{
 *   openingNote: (sessionId: string) => Promise<string>,
 *   onEvent: (event: any) => Promise<{ seeded: boolean, trigger?: string, reason?: string }>,
 *   reset: (sessionId: string, turn?: string) => void,
 * }}
 */
export function createDreamProtocol({ readDream, seed, logger, source = 'coderef-dsh' } = {}) {
  const log = logger ?? console
  /** @type {Map<string, number>} session::turn -> notes seeded so far */
  const turnCount = new Map()

  /**
   * The opening reminder: look at the dream before starting.
   *
   * It never carries the dream's content — the kernel injects the dream itself,
   * and this layer only says "go read it".
   *
   * @param {string} sessionId
   * @returns {Promise<string>} the reminder, or '' when there is no dream
   */
  async function openingNote(sessionId) {
    if (typeof readDream !== 'function') return ''
    let text = ''
    try {
      const read = readDream()
      text = typeof read === 'string' ? read : await read
    } catch (error) {
      // A dream that cannot be read costs the dream, not the turn.
      log.debug?.(`coderef-dsh 梦协议：读取梦失败：${String(error?.message ?? error)}`)
      return ''
    }
    if (typeof text !== 'string' || text.trim().length === 0) return ''
    return '[梦] 开工前先看梦：.coderef/dream/DREAM.md（梦是假设，不是审计结论；引用前先核验 evidence）'
  }

  /**
   * React to an event: seed a note when it is one of the four key moments.
   *
   * @param {any} event
   * @returns {Promise<{ seeded: boolean, trigger?: string, reason?: string }>}
   */
  async function onEvent(event) {
    const trigger = classify(event)
    if (trigger === undefined) return { seeded: false, reason: '不是关键节点，不投梦料' }

    const sessionId = String(event?.sessionId ?? 'global')
    const turn = String(event?.turn ?? 'default')
    const key = `${sessionId}::${turn}`
    const used = turnCount.get(key) ?? 0
    if (used >= MAX_SEEDS_PER_TURN) {
      return {
        seeded: false,
        trigger,
        reason: `本回合已投 ${used} 条梦料，达到 5.x 上限 ${MAX_SEEDS_PER_TURN} 条，不再投`,
      }
    }

    const definition = SEED_TRIGGERS.find(item => item.id === trigger)
    const label = definition?.label ?? trigger
    const kind = definition?.kind ?? 'association'
    const body = clamp(event?.text ?? event?.detail ?? event?.summary ?? '', MAX_SEED_CHARS)
    const note = {
      text: clamp(`[${label}] ${body}`.trim(), MAX_SEED_CHARS),
      trigger,
      label,
      kind,
      source,
      ...(Array.isArray(event?.evidence) ? { evidence: event.evidence.map(String) } : {}),
    }

    if (typeof seed !== 'function') {
      return { seeded: false, trigger, reason: '没有投梦料的通道（seed 不可用）' }
    }
    try {
      await seed(note)
    } catch (error) {
      // A seed that fails costs the note, not the turn.
      log.warn?.(`coderef-dsh 梦协议：投梦料失败：${String(error?.message ?? error)}`)
      return { seeded: false, trigger, reason: `投梦料失败：${String(error?.message ?? error)}` }
    }
    turnCount.set(key, used + 1)
    return { seeded: true, trigger }
  }

  /**
   * Start a new turn's budget for a session.
   *
   * @param {string} sessionId
   * @param {string} [turn] turn identity
   */
  function reset(sessionId, turn = 'default') {
    turnCount.delete(`${String(sessionId ?? 'global')}::${String(turn)}`)
  }

  return { openingNote, onEvent, reset }
}
