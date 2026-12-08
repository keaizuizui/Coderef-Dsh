/**
 * Multi-card task queue: 多张任务卡排队、按优先级领取、领取即绑定 session。
 *
 * 卡身份就是治理里已有的 `work_item_id`，优先级就是已有的 `tier`（L0/L1/L2）。
 * 这里不发明 task_card_id / queue_id / status，也不把"领取"写成"执行完成"：
 * 领取只把一个 work_item_id 绑到一个 session，执行与否由调用方另行判定。
 *
 * 幂等 / 冲突语义完全交给 `intentBinding.bind()`：本模块不重写那套判断。
 * 它自己只多持有一张 `work_item_id -> session` 的领取索引，因为 bind() 的
 * 粒度是"一个 session 一个绑定"，无法单独回答"这张卡是否已被别人领走"。
 *
 * 状态持久化：内存 Map 为准，dir 可选；没有 dir 时是纯内存队列，测试无需磁盘。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { deny, sessionKey } from '../guards/deny.js'

/** tier 顺序沿用现有 L0/L1/L2；未知 tier 排到末尾而不是报错吞卡。 */
const TIER_RANK = { L0: 0, L1: 1, L2: 2 }
const RANK_UNKNOWN = 3

/**
 * @param {any} card
 * @returns {{ work_item_id: string, tier: string, intent_id: string }}
 */
function normalizeCard(card) {
  const workItemId = String(card?.work_item_id ?? '').trim()
  const tier = String(card?.tier ?? '').trim().toUpperCase()
  // intent_id 是 binding.js 已有字段；缺省时沿用 work_item_id，不新造字段。
  const intentId = String(card?.intent_id ?? workItemId).trim()
  return { work_item_id: workItemId, tier, intent_id: intentId }
}

/**
 * 领取台账的可选 JSONL 镜像。和 stages.js / confirmation.js 一样：Map 权威，
 * 文件只是可选副本；写失败只告警，不影响判定。
 *
 * @param {string | undefined} dir
 * @param {any} log
 * @param {string} session
 * @param {Record<string, any>} entry
 */
function appendClaimLine(dir, log, session, entry) {
  if (typeof dir !== 'string' || dir.length === 0) return
  try {
    const root = join(dir, '.coderef', 'dsh', 'task-queue')
    mkdirSync(root, { recursive: true })
    appendFileSync(
      join(root, `${encodeURIComponent(String(session ?? 'global'))}.jsonl`),
      `${JSON.stringify(entry)}\n`,
      'utf8',
    )
  } catch (error) {
    log?.warn?.(`coderef-dsh: task queue log write failed: ${String(error?.message ?? error)}`)
  }
}

/**
 * Create the queue.
 *
 * @param {object} options
 * @param {any[]} [options.cards] 任务卡；每张至少要有 work_item_id 与 tier
 * @param {{ bind: (session: string, input: any) => any }} [options.intentBinding] 绑定服务，唯一幂等/冲突来源
 * @param {string} [options.dir] 可选落盘目录；不传就纯内存
 * @param {any} [options.log]
 * @param {any} [options.trace] 观察 trace，让连续拒领像其他守卫一样升级
 * @returns {{
 *   list: () => Array<{ work_item_id: string, tier: string, intent_id: string, claimedBy?: string }>,
 *   claimFor: (session: string, workItemId?: string) => Promise<any>,
 *   assertClaimed: (exec: any, workItemId: string) => string | undefined,
 *   claimedBy: (workItemId: string) => string | undefined,
 *   forget: (session: string) => void,
 *   close: () => void,
 * }}
 */
export function createTaskQueue({ cards, intentBinding, dir, log, trace } = {}) {
  const logRef = log ?? console

  /** @type {Array<{ work_item_id: string, tier: string, intent_id: string }>} */
  const ordered = (Array.isArray(cards) ? cards : [])
    .map(normalizeCard)
    .filter(card => card.work_item_id.length > 0)
    .sort((a, b) => {
      const rank = (TIER_RANK[a.tier] ?? RANK_UNKNOWN) - (TIER_RANK[b.tier] ?? RANK_UNKNOWN)
      return rank !== 0 ? rank : a.work_item_id.localeCompare(b.work_item_id)
    })
  const byId = new Map(ordered.map(card => [card.work_item_id, card]))

  /** @type {Map<string, string>} work_item_id -> session；只是领取索引，不做幂等/冲突判断 */
  const claims = new Map()

  /**
   * 在途领取占位（work_item_id 集合）。bind() 是异步的；而 taskScopedBinding
   * 的 key 由 work_item_id 派生而非 session，两人同时领同一张卡时 bind() 只会
   * 幂等返回，挡不住并发。因此在 await 之前同步占位，让第二个人立刻 conflict，
   * 杜绝「两人都以为自己领了」。bind 失败或落盘不一致时在 finally 里释放。
   */
  const pendingClaims = new Set()

  /**
   * 按 tier 排序后的队列快照，附当前领取者。
   * @returns {Array<{ work_item_id: string, tier: string, intent_id: string, claimedBy?: string }>}
   */
  function list() {
    return ordered.map(card => {
      const owner = claims.get(card.work_item_id)
      return { ...card, ...(owner === undefined ? {} : { claimedBy: owner }) }
    })
  }

  /**
   * 领取。显式给出 workItemId 就领那张卡；不给出就按优先级领第一张未领取的卡。
   *
   * 冲突分三层，互不替代：
   *   - 在途层：pendingClaims 显示这张卡正在被另一领取流程占用 → 拒绝并发重复领取；
   *   - 卡层：claims 显示这张卡已被别的 session 领走 → 拒绝，不静默覆盖；
   *   - 会话层：交给 bind()，同一 session 已有别的绑定时由它返回 conflict。
   * 幂等/冲突措辞沿用 bind() 的结果，不在这里重写。
   *
   * @param {string} session
   * @param {string} [workItemId]
   * @returns {Promise<any>} 透传 bind() 的结果形状，附 work_item_id / card
   */
  async function claimFor(session, workItemId) {
    const ownerSession = String(session ?? 'global')
    let card
    if (workItemId === undefined || workItemId === null || String(workItemId).trim().length === 0) {
      card = ordered.find(item => !claims.has(item.work_item_id) && !pendingClaims.has(item.work_item_id))
      if (card === undefined) {
        return { ok: false, conflict: true, reason: '队列已无可领取的任务卡', work_item_id: '' }
      }
    } else {
      const id = String(workItemId)
      card = byId.get(id)
      if (card === undefined) {
        return { ok: false, conflict: true, reason: `未知任务卡（work_item_id=${id}）`, work_item_id: id }
      }
    }

    const id = card.work_item_id
    const holder = claims.get(id)
    if (holder !== undefined && holder !== ownerSession) {
      const reason = `任务卡 ${id} 已被 session ${holder} 领取，session ${ownerSession} 不能改领（未覆盖已有领取）`
      appendClaimLine(dir, logRef, ownerSession, {
        kind: 'claim_refused', at: new Date().toISOString(),
        session: ownerSession, work_item_id: id, tier: card.tier, holder, reason,
      })
      return { ok: false, conflict: true, reason, work_item_id: id, card }
    }

    // 并发占位：check 与 await bind() 之间必须同步互斥。占位发生在任何 await
    // 之前，JS 单线程保证第二个并发调用一定看到它并 conflict。
    if (pendingClaims.has(id)) {
      const reason = `任务卡 ${id} 正在被另一领取流程占用（并发领取），session ${ownerSession} 本次领取拒绝（未覆盖已有领取）`
      appendClaimLine(dir, logRef, ownerSession, {
        kind: 'claim_refused', at: new Date().toISOString(),
        session: ownerSession, work_item_id: id, tier: card.tier, reason,
      })
      return { ok: false, conflict: true, reason, work_item_id: id, card }
    }
    pendingClaims.add(id)
    try {
      if (intentBinding === null || typeof intentBinding?.bind !== 'function') {
        throw new TypeError('coderef-dsh 任务队列：缺少 intentBinding.bind()，领取必须复用绑定服务')
      }
      // 唯一入口：bind() 决定幂等 / 会话级冲突 / 不覆盖。
      const result = await intentBinding.bind(ownerSession, {
        intentId: card.intent_id,
        tier: card.tier,
        workItemId: id,
      })

      if (result?.ok !== true) {
        // bind() 拒绝 → 不写领取索引，绝不静默覆盖。
        appendClaimLine(dir, logRef, ownerSession, {
          kind: 'claim_refused', at: new Date().toISOString(),
          session: ownerSession, work_item_id: id, tier: card.tier,
          reason: String(result?.reason ?? 'bind() 返回 ok:false'),
        })
        return { ...result, work_item_id: id, card }
      }

      // 落盘绑定必须与领取的卡一致；沿用 binding 的 work_item_id 字段，不新造字段。
      if ((result.binding?.work_item_id ?? '') !== id) {
        const reason = `领取未成立：session ${ownerSession} 的已有绑定指向 ${String(result.binding?.work_item_id ?? '')}，不是 ${id}（沿用原绑定，未覆盖）`
        appendClaimLine(dir, logRef, ownerSession, {
          kind: 'claim_refused', at: new Date().toISOString(),
          session: ownerSession, work_item_id: id, tier: card.tier, reason,
        })
        return { ok: false, conflict: true, reason, work_item_id: id, card }
      }

      claims.set(id, ownerSession)
      appendClaimLine(dir, logRef, ownerSession, {
        kind: 'claimed', at: new Date().toISOString(),
        session: ownerSession, work_item_id: id, tier: card.tier,
        idempotent: result.idempotent === true,
      })
      return { ...result, work_item_id: id, card }
    } finally {
      pendingClaims.delete(id)
    }
  }

  /**
   * 执行前的判定：未领取 / 被别人领取都返回拒绝理由；本 session 已领取才放行。
   * 和 confirmation.js 的 requireConfirmed 一样返回 `string | undefined`。
   *
   * @param {any} exec 工具执行体，携带 exec.agent.session.id
   * @param {string} workItemId
   * @returns {string | undefined} 拒绝理由；undefined 表示可以执行
   */
  function assertClaimed(exec, workItemId) {
    const id = String(workItemId ?? '')
    const session = sessionKey(exec)
    if (id.length === 0) {
      return deny(trace, exec, 'CLAIM', [
        'coderef-dsh 任务队列拒绝：未指定 work_item_id，无法判断是否已领取。',
        '  依据：领取即绑定，未领取不能执行。',
        "  出路：调用方必须指明这次执行依赖哪张已领取的卡。",
      ])
    }
    const holder = claims.get(id)
    if (holder === undefined) {
      return deny(trace, exec, `CLAIM-${id}`, [
        `coderef-dsh 任务队列拒绝：任务卡 ${id} 尚未被领取，不能执行。`,
        '  依据：领取即绑定，未领取不能执行。',
        `  现状：session ${session} 没有该卡的领取记录；领取不等于执行完成，执行也不能代替领取。`,
        `  出路：先由持有该卡的 session 调用 claimFor(session, '${id}') 完成绑定，再执行。`,
      ])
    }
    if (holder !== session) {
      return deny(trace, exec, `CLAIM-${id}`, [
        `coderef-dsh 任务队列拒绝：任务卡 ${id} 已由 session ${holder} 领取，session ${session} 不能执行。`,
        '  依据：一卡一领取，领取互斥，不静默改领。',
        `  出路：由 ${holder} 执行，或经人清除旧绑定后重新领取。`,
      ])
    }
    return undefined
  }

  /**
   * @param {string} workItemId
   * @returns {string | undefined} 当前领取该卡的 session
   */
  function claimedBy(workItemId) {
    return claims.get(String(workItemId ?? ''))
  }

  /**
   * 丢弃一个 session 持有的领取记录（不清 bind() 的落盘绑定；那是 binding 的职责）。
   * @param {string} session
   */
  function forget(session) {
    const key = String(session ?? 'global')
    for (const [id, owner] of claims) {
      if (owner === key) claims.delete(id)
    }
  }

  return { list, claimFor, assertClaimed, claimedBy, forget, close() {} }
}
