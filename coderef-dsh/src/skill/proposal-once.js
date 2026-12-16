/**
 * 「每轮只提议一次」——同一会话里同一个提议只出现一次，被拒后不再提。
 *
 * 出处（Koin Skills）：*"propose once per conversation, whichever skill made the
 * offer (not again after a decline) … Never change it unasked."*
 *
 * 为什么需要它：插件现在会提两类事——技能包落后了、内核版本和插件不一致。
 * 这两件事都是「建议动作」，不是「每轮都必须复述的状态」。每轮重复一次的结果
 * 是模型和用户都学会忽略注入里的话，真正重要的拦截反而被淹掉。
 *
 * 三层语义：
 *   1. 同一 (session, kind) 只 offer 一次；
 *   2. 被显式拒绝（decline）后，本会话永不再提——即使状态又变回可提议；
 *   3. 显式 `rearm(session, kind)` 才允许重新提（留给「用户主动问了」的场合）。
 *
 * 纯内存，不落盘：会话结束即失效，与 `trace` 同一条纪律（不制造第二份事实）。
 */

/** 提议种类白名单：新增一种必须显式登记，避免拼写错误悄悄绕过门。 */
export const PROPOSAL_KINDS = Object.freeze([
  'skill-update',
  'kernel-version',
  'governance-enable',
])

/**
 * @param {{ kinds?: readonly string[] }} [options]
 */
export function createProposalOnce({ kinds = PROPOSAL_KINDS } = {}) {
  /** @type {Map<string, Map<string, { offered: number, declined: boolean, lastSignature: string }>>} */
  const sessions = new Map()

  /**
   * @param {string} session
   * @param {string} kind
   * @returns {{ offered: number, declined: boolean, lastSignature: string }}
   */
  function slot(session, kind) {
    const key = String(session ?? 'global')
    let map = sessions.get(key)
    if (map === undefined) {
      map = new Map()
      sessions.set(key, map)
    }
    let entry = map.get(kind)
    if (entry === undefined) {
      entry = { offered: 0, declined: false, lastSignature: '' }
      map.set(kind, entry)
    }
    return entry
  }

  return {
    /**
     * 现在能不能提议。`signature` 用来区分「同一状态的重复」与「状态变了」：
     * 状态变化时允许再提一次，但总数仍然是每会话一次。
     *
     * @param {string} session
     * @param {string} kind
     * @param {string} [signature]
     * @returns {boolean}
     */
    shouldOffer(session, kind, signature = '') {
      if (!kinds.includes(kind)) return false
      const entry = slot(session, kind)
      if (entry.declined) return false
      if (entry.offered === 0) return true
      // 已经提过一次：只有状态签名变了才允许再提。
      return signature.length > 0 && signature !== entry.lastSignature
    },

    /**
     * 记一次已提议。
     * @param {string} session
     * @param {string} kind
     * @param {string} [signature]
     */
    markOffered(session, kind, signature = '') {
      if (!kinds.includes(kind)) return
      const entry = slot(session, kind)
      entry.offered += 1
      entry.lastSignature = signature
    },

    /**
     * 用户拒绝：本会话不再提这类提议。
     * @param {string} session
     * @param {string} kind
     */
    decline(session, kind) {
      if (!kinds.includes(kind)) return
      slot(session, kind).declined = true
    },

    /**
     * 用户主动问了：允许重新提一次。
     * @param {string} session
     * @param {string} kind
     */
    rearm(session, kind) {
      if (!kinds.includes(kind)) return
      slot(session, kind).declined = false
      slot(session, kind).offered = 0
      slot(session, kind).lastSignature = ''
    },

    /**
     * @param {string} session
     * @returns {Record<string, { offered: number, declined: boolean }>}
     */
    status(session) {
      const map = sessions.get(String(session ?? 'global'))
      if (map === undefined) return {}
      return Object.fromEntries(
        [...map.entries()].map(([kind, entry]) => [kind, { offered: entry.offered, declined: entry.declined }]),
      )
    },

    /** 会话结束：丢掉它的提议状态。 */
    forget(session) {
      sessions.delete(String(session ?? 'global'))
    },
  }
}
