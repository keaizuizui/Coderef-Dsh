/**
 * 论断生命周期五态（Synthadoc 的 draft → active → contradicted/stale → archived）。
 *
 * 为什么要有这一层：梦是假设的集合，假设会过期、会被推翻、会被归档。没有状态时，
 * 一年前的假设和今天的结论在注入里长得一模一样。五个状态各自回答一个问题：
 *
 *   draft        还没人确认，只能当提案
 *   active       在信任范围内
 *   contradicted 被新证据推翻（保留原文，不删）
 *   stale        太久没复核（仍然在信任范围内，但标「旧」）
 *   archived     归档（终态；清理链接，不再进任何推荐）
 *
 * 两条纪律：
 *   1. **append-only**：状态变更只追加 transition 记录，不覆盖历史；回滚也是追加。
 *   2. **进 active 要人签字**：`draft → active` 必须带 `by` 与 `confirm:true`。
 *      没有签字的转换被拒绝——与 `guards`「AI 不能自己改标尺」同一条原则。
 *
 * 落盘：`.coderef/dsh/dream-lifecycle.jsonl`（运行时产物，不进版本控制）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 五态。与 `dream/claims.js` 的 CLAIM_STATES 保持同一份事实。 */
export const LIFECYCLE_STATES = Object.freeze(['draft', 'active', 'contradicted', 'stale', 'archived'])

/** 允许的状态迁移。archived 是终态：只能靠回滚回到上一态。 */
export const TRANSITIONS = Object.freeze({
  draft: Object.freeze(['active', 'archived']),
  active: Object.freeze(['contradicted', 'stale', 'archived']),
  contradicted: Object.freeze(['active', 'archived']),
  stale: Object.freeze(['active', 'archived']),
  archived: Object.freeze([]),
})

/**
 * @param {string} state
 * @returns {boolean}
 */
export function isLifecycleState(state) {
  return LIFECYCLE_STATES.includes(state)
}

/**
 * 状态是否允许进注入（与 claims.js 的 INJECTABLE_STATES 同一口径）。
 * @param {string} state
 * @returns {boolean}
 */
export function isInjectable(state) {
  return state === 'active' || state === 'stale'
}

/**
 * @param {object} options
 * @param {string} options.file 追加账本
 * @param {any} [options.log]
 * @param {() => number} [options.now]
 */
export function createNoteLifecycle({ file, log, now = () => Date.now() } = {}) {
  const logger = log ?? console
  const path = String(file ?? '')
  const memory = []

  /**
   * @param {Record<string, any>} record
   */
  function append(record) {
    memory.push(record)
    if (path.length === 0) return
    try {
      const dir = dirname(path)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8')
    } catch (error) {
      logger.warn?.(`coderef-dsh: 梦生命周期写入失败：${String(error?.message ?? error)}`)
    }
  }

  /** @returns {Array<Record<string, any>>} */
  function readAll() {
    if (path.length === 0) return memory.slice()
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn?.(`coderef-dsh: 梦生命周期读取失败：${String(error?.message ?? error)}`)
      }
      return []
    }
    const records = []
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      try {
        records.push(JSON.parse(line))
      } catch {
        // 撕裂的最后一行不能吞掉它前面完整的记录。
      }
    }
    return records
  }

  /**
   * 回放全部状态：id → { state, text, history: [] }
   * @returns {Map<string, { state: string, text: string, history: Array<Record<string, any>> }>}
   */
  function replay() {
    /** @type {Map<string, any>} */
    const notes = new Map()
    for (const record of readAll()) {
      const id = typeof record?.id === 'string' ? record.id : ''
      if (id.length === 0) continue
      const entry = notes.get(id) ?? { state: 'draft', text: '', history: [] }
      if (record.type === 'register') {
        entry.text = String(record.text ?? entry.text)
        entry.state = isLifecycleState(record.state) ? record.state : 'draft'
      } else if (record.type === 'transition' && isLifecycleState(record.to)) {
        entry.state = record.to
        entry.history.push({
          from: String(record.from ?? ''),
          to: record.to,
          ts: String(record.ts ?? ''),
          by: String(record.by ?? ''),
          reason: String(record.reason ?? ''),
        })
      }
      notes.set(id, entry)
    }
    return notes
  }

  return {
    /**
     * 登记一条论断（幂等：已登记就保留原状态）。
     * @param {{ id: string, text?: string, state?: string }} input
     * @returns {{ ok: boolean, state?: string, reason?: string }}
     */
    register({ id, text = '', state = 'draft' } = {}) {
      if (typeof id !== 'string' || id.length === 0) return { ok: false, reason: 'id 不能为空' }
      if (!isLifecycleState(state)) return { ok: false, reason: `未知状态 ${JSON.stringify(state)}` }
      const existing = replay().get(id)
      if (existing !== undefined) return { ok: true, state: existing.state }
      append({ type: 'register', ts: new Date(now()).toISOString(), id, text, state })
      return { ok: true, state }
    },

    /**
     * 状态迁移。`draft → active` 必须由人签字（`by` + `confirm:true`）。
     * @param {{ id: string, to: string, by?: string, reason?: string, confirm?: boolean }} input
     * @returns {{ ok: boolean, from?: string, state?: string, reason?: string }}
     */
    transition({ id, to, by = '', reason = '', confirm = false } = {}) {
      if (typeof id !== 'string' || id.length === 0) return { ok: false, reason: 'id 不能为空' }
      if (!isLifecycleState(to)) return { ok: false, reason: `未知状态 ${JSON.stringify(to)}` }
      const notes = replay()
      const current = notes.get(id)?.state ?? 'draft'
      const allowed = TRANSITIONS[current] ?? []
      if (!allowed.includes(to)) {
        return { ok: false, from: current, reason: `不允许的迁移：${current} → ${to}（允许：${allowed.join('/') || '无'}）` }
      }
      if (to === 'active' && (confirm !== true || String(by).trim().length === 0)) {
        return { ok: false, from: current, reason: '进入 active 需要人签字：confirm=true 且 by 非空' }
      }
      if (String(reason).trim().length === 0) {
        return { ok: false, from: current, reason: '状态迁移必须写原因（可追溯）' }
      }
      const ts = new Date(now()).toISOString()
      append({ type: 'transition', ts, id, from: current, to, by: String(by), reason: String(reason) })
      return { ok: true, from: current, state: to }
    },

    /**
     * 回滚到上一态：也是追加一条 transition，不改历史。
     * @param {{ id: string, by?: string, reason?: string }} input
     * @returns {{ ok: boolean, from?: string, state?: string, reason?: string }}
     */
    rollback({ id, by = '', reason = '人工回滚' } = {}) {
      const entry = replay().get(id)
      if (entry === undefined) return { ok: false, reason: `没有这条论断的登记：${id}` }
      const previous = entry.history.length > 0 ? entry.history[entry.history.length - 1].from : 'draft'
      if (!isLifecycleState(previous)) return { ok: false, reason: `上一态不可识别：${previous}` }
      // 回滚不受 TRANSITIONS 限制（archived 也能退回），但仍要写原因。
      const ts = new Date(now()).toISOString()
      append({ type: 'transition', ts, id, from: entry.state, to: previous, by: String(by), reason: String(reason), rollback: true })
      return { ok: true, from: entry.state, state: previous }
    },

    /**
     * @param {string} id
     * @returns {string | undefined}
     */
    stateOf(id) {
      return replay().get(id)?.state
    },

    /**
     * @param {string} id
     * @returns {Array<Record<string, any>>}
     */
    history(id) {
      return replay().get(id)?.history ?? []
    },

    /**
     * 全量快照（给人看）。
     * @returns {Array<{ id: string, state: string, text: string, history: number }>}
     */
    snapshot() {
      return [...replay().entries()].map(([id, entry]) => ({
        id,
        state: entry.state,
        text: entry.text,
        history: entry.history.length,
      }))
    },
  }
}
