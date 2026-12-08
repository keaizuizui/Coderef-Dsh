/**
 * Observation layer: a per-session trace of what actually happened.
 *
 * The trace is deliberately small and in-memory. It answers three questions the
 * guards cannot answer from a single call:
 *   - how many times has this same intent already been violated?
 *   - what did the previous turn actually change?
 *   - is this mutation a repeat of one that just landed?
 *
 * Truth lives in the host's session log; this is a projection for judgement.
 * It never becomes a second source of record, so it is never persisted.
 */

/** Files tracked per session before the oldest entry is dropped. */
const DEFAULT_MAX_FILES = 64

/**
 * @typedef {object} TurnChanges
 * @property {Array<{ path: string, count: number }>} files
 * @property {number} total
 * @property {string} role 本回合写入 attributable 到的角色，未映射为 unmapped
 */

/**
 * @param {object} [options]
 * @param {number} [options.maxFiles]
 * @param {Record<string, string>} [options.roles] session id → 角色 的映射。
 *   角色的唯一来源，语义与 index.js 的 mappedRoleFor() 一致：未映射即 unmapped。
 */
export function createTrace({ maxFiles = DEFAULT_MAX_FILES, roles } = {}) {
  // 角色按记录创建时确定：写按本回合批次、拒绝按规则各存一份。
  // 不能共用一个 session→角色槽位——后发生的跨角色拒绝会把早先那次写的
  // 归属倒灌掉。读侧返回形状仍是 { files, total, role }。
  /** @type {Map<string, { files: Map<string, number>, role: string }>} */
  const pending = new Map()
  /** @type {Map<string, Map<string, { count: number, role: string }>>} */
  const denials = new Map()

  // Accept either a static mapping (tests / simple callers) or a lazy getter.
  // index.js passes a getter so the trace sees the *effective* roles — including
  // human derived from answeredBy — instead of only the raw config mapping.
  // Without this, denial records would say "unmapped" for a human session that
  // the guards themselves correctly resolved as human.
  const resolveRoles = typeof roles === 'function' ? roles : () => roles
  const roleMapFor = session => {
    const map = resolveRoles()
    return map !== null && typeof map === 'object' && !Array.isArray(map)
      && Object.prototype.hasOwnProperty.call(map, session)
      ? map[session]
      : undefined
  }

  /**
   * 角色的唯一解析入口。
   *
   * `candidate` 是调用方自带的候选角色（可能是工具参数里的 `role`，或
   * `exec.agent.role` 自述）。它只作为入参形态保留，**绝不参与判定**：
   * 工具参数和 agent 自述都不是角色来源，伪造值无法进入 trace。
   * 映射未覆盖的 session 一律写 unmapped，不编造 auditor/main_ai。
   *
   * @param {string} session
   * @param {any} [candidate] 非权威的自述角色，被明确丢弃
   * @returns {string}
   */
  const mappedRole = (session, candidate) => {
    void candidate
    const role = roleMapFor(session)
    if (typeof role === 'string' && role.trim().length > 0) return role.trim()
    return 'unmapped'
  }

  /**
   * @param {string} session
   * @param {any} [role] 非权威候选角色，创建批次时丢弃
   * @returns {{ files: Map<string, number>, role: string }}
   */
  const bucket = (session, role) => {
    let turn = pending.get(session)
    if (turn === undefined) {
      turn = { files: new Map(), role: mappedRole(session, role) }
      pending.set(session, turn)
    }
    return turn
  }

  /**
   * @param {string} session
   * @returns {Map<string, number>}
   */
  const denialBucket = (session) => {
    let map = denials.get(session)
    if (map === undefined) {
      map = new Map()
      denials.set(session, map)
    }
    return map
  }

  return {
    /**
     * Record one mutation that actually landed.
     * @param {string} session
     * @param {string} path repository-relative path
     * @param {any} [role] 非权威的候选角色；角色只用 options.roles 映射解析
     */
    recordWrite(session, path, role) {
      if (path.length === 0) return
      const { files } = bucket(session, role)
      files.set(path, (files.get(path) ?? 0) + 1)
      while (files.size > maxFiles) {
        const oldest = files.keys().next()
        if (oldest.done) break
        files.delete(oldest.value)
      }
    },

    /**
     * Record one denial so a repeat offence can escalate.
     * @param {string} session
     * @param {string} ruleId intent id or built-in judgement id
     * @param {any} [role] 非权威的候选角色；角色只用 options.roles 映射解析
     */
    recordDenial(session, ruleId, role) {
      const map = denialBucket(session)
      const record = map.get(ruleId)
      if (record === undefined) {
        map.set(ruleId, { count: 1, role: mappedRole(session, role) })
      } else {
        record.count += 1 // 同一规则的后续拒绝不改写首次记录时的角色
      }
    },

    /**
     * How many times this rule has already refused a call in this session.
     * @param {string} session
     * @param {string} ruleId
     * @returns {number}
     */
    denialCount(session, ruleId) {
      return denials.get(session)?.get(ruleId)?.count ?? 0
    },

    /**
     * How many times this file has already been written in the current turn.
     * @param {string} session
     * @param {string} path
     * @returns {number}
     */
    writeCount(session, path) {
      return pending.get(session)?.files.get(path) ?? 0
    },

    /**
     * Denials seen in this session, as `{ ruleId, count, role }` pairs.
     * The dream uses these to tell a mistake from a loop.
     * `role` 是追加字段：旧的 `{ ruleId, count }` 消费者不受影响。
     * @param {string} session
     * @returns {Array<{ ruleId: string, count: number, role: string }>}
     */
    denialEntries(session) {
      const map = denials.get(session)
      if (map === undefined) return []
      return [...map.entries()]
        .map(([ruleId, record]) => ({ ruleId, count: record.count, role: record.role }))
    },

    /**
     * Changes accumulated since the last read, cleared on read.
     * Called once per turn by the pre-step hook, which is exactly the boundary
     * between "what just happened" and "what happens next".
     * `role` 是追加字段：旧的 `{ files, total }` 消费者不受影响。
     * @param {string} session
     * @returns {TurnChanges}
     */
    takeTurnChanges(session) {
      const turn = pending.get(session)
      pending.delete(session)
      if (turn === undefined) return { files: [], total: 0, role: mappedRole(session) }
      const files = [...turn.files.entries()]
        .map(([path, count]) => ({ path, count }))
        .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
      return { files, total: files.reduce((sum, f) => sum + f.count, 0), role: turn.role }
    },

    /** Drop everything for a session. */
    forget(session) {
      pending.delete(session)
      denials.delete(session)
    },
  }
}

/**
 * The extra line a denial gets once the model keeps retrying the same thing.
 * Silence below the threshold: one refusal is normal, three is a loop.
 * @param {number} alreadyRefused
 * @returns {string}
 */
export function escalationNote(alreadyRefused) {
  if (alreadyRefused < 2) return ''
  return [
    `  ⚠ 同一意图本会话已被拒绝 ${alreadyRefused} 次。`,
    '  停止重试：这是已确认的决定，不是可以绕开的障碍。',
    '  正确做法：向用户报告冲突点，由人决定是否修改意图资产。',
  ].join('\n')
}

/**
 * One digest line summarising what the previous turn changed.
 * @param {TurnChanges} changes
 * @returns {string}
 */
export function renderTurnChanges(changes) {
  if (changes.total === 0) return ''
  const shown = changes.files.slice(0, 6).map(f => (f.count > 1 ? `${f.path}×${f.count}` : f.path))
  const more = changes.files.length > shown.length ? ` 等 ${changes.files.length} 个文件` : ''
  return `上回合改动：${shown.join('、')}${more}（共 ${changes.total} 次写入）`
}
