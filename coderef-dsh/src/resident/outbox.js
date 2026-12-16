/**
 * 发件箱：交付「结果」而不是「过程直播」（Anthropic always-on 的 outbox 原语）。
 *
 * 问题：常驻层每轮把同一句结论重新注入一次。`[常驻] 深检通过：未发现变更退化`
 * 连续出现十轮之后，模型和用户都会学会跳过整段注入——真正变化的那一条也就跟着
 * 被跳过了。投递节流要解决的正是这个。
 *
 * 三条纪律：
 *   1. **一条 run 只有三种结局**：发消息 / 决定不发 / 用 deferred call 要授权。
 *      不提供「又想发又不想发」的中间态，判断必须落到一个出口。
 *   2. **同一结论在 N 轮内只发一次**；状态变了（文本变了）算新结论。
 *   3. **每轮最多发 maxPerTurn 条**，按优先级从高到低取，超出的留到下一轮（丢弃，
 *      不排队——过时的提醒再发就是噪音）。
 *
 * 纯内存：会话结束即失效，与 trace 同一条纪律（不制造第二份事实）。
 */

/** run 的三种结局。 */
export const OUTCOMES = Object.freeze(['notify', 'silent', 'defer'])

/**
 * @param {{ dedupeTurns?: number, maxPerTurn?: number, now?: () => number }} [options]
 * @returns {{
 *   beginTurn: (turn: number | string) => void,
 *   offer: (item: { key: string, text: string, priority?: number }) => { delivered: boolean, reason: string },
 *   decision: (input: { hasMessage?: boolean, needsAuthorization?: boolean }) => 'notify'|'silent'|'defer',
 *   receipts: () => Array<{ key: string, turn: string, at: number }>,
 *   reset: () => void,
 * }}
 */
export function createOutbox({ dedupeTurns = 5, maxPerTurn = 1, now = () => Date.now() } = {}) {
  /** @type {Map<string, { turnSeq: number, at: number }>} key → 最近一次投递 */
  const delivered = new Map()
  /** @type {Array<{ key: string, turn: string, at: number }>} */
  const log = []
  /** 每轮的序号：turn 可能是 '12' 或任意字符串，用内部序号算「N 轮内」。 */
  let turnSeq = 0
  let turnKey = ''
  let sentThisTurn = 0

  return {
    /**
     * 开始一轮投递。
     * @param {number | string} turn
     */
    beginTurn(turn) {
      turnSeq += 1
      turnKey = String(turn ?? `seq-${turnSeq}`)
      sentThisTurn = 0
    },

    /**
     * 尝试投递一条。重复的（dedupeTurns 轮内同 key）与超额的都返回 delivered:false，
     * 并给出原因——调用方据此决定是丢掉还是降级。
     *
     * @param {{ key: string, text: string, priority?: number }} item
     * @returns {{ delivered: boolean, reason: string }}
     */
    offer(item) {
      const key = String(item?.key ?? '')
      if (key.length === 0) return { delivered: false, reason: '没有稳定的 key，无法去重' }
      if (String(item?.text ?? '').trim().length === 0) return { delivered: false, reason: '空内容不投递' }
      if (sentThisTurn >= maxPerTurn) {
        return { delivered: false, reason: `本轮已投递 ${maxPerTurn} 条，剩余留到下一轮（不排队）` }
      }
      const previous = delivered.get(key)
      if (previous !== undefined && turnSeq - previous.turnSeq < dedupeTurns) {
        return { delivered: false, reason: `同一结论 ${dedupeTurns} 轮内只发一次（上次第 ${previous.turnSeq} 轮）` }
      }
      delivered.set(key, { turnSeq, at: now() })
      log.push({ key, turn: turnKey, at: now() })
      sentThisTurn += 1
      return { delivered: true, reason: '' }
    },

    /**
     * 一次 run 的出口判断。优先级：需要授权（defer）> 有消息（notify）> 沉默。
     *
     * @param {{ hasMessage?: boolean, needsAuthorization?: boolean }} input
     * @returns {'notify'|'silent'|'defer'}
     */
    decision({ hasMessage = false, needsAuthorization = false } = {}) {
      if (needsAuthorization === true) return 'defer'
      if (hasMessage === true) return 'notify'
      return 'silent'
    },

    /**
     * 已经发过什么（给「这条说过了」提供可查依据）。
     * @returns {Array<{ key: string, turn: string, at: number }>}
     */
    receipts() {
      return log.map(entry => ({ ...entry }))
    },

    reset() {
      delivered.clear()
      log.length = 0
      turnSeq = 0
      turnKey = ''
      sentThisTurn = 0
    },
  }
}
