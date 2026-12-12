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
 * 状态持久化：dir 可选；没有 dir 时是纯内存队列。传入 stateDir/dir 时
 * claims.json 是权威索引，内存只是最近一次成功读取/发布的快照；发布由
 * claims.json.lock 的 open('wx') 短临界区串行化，临时文件 + rename 原子更新。
 */
import { randomUUID } from 'node:crypto'
import {
  appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { deny, sessionKey } from '../guards/deny.js'

/** tier 顺序沿用现有 L0/L1/L2；未知 tier 排到末尾而不是报错吞卡。 */
const TIER_RANK = { L0: 0, L1: 1, L2: 2 }
const RANK_UNKNOWN = 3
const DEFAULT_LEASE_MS = 30 * 60_000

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
 * @param {string} [options.dir] 可选：领取审计 JSONL 目录；单独传入时也兼容作为持久化项目根
 * @param {string} [options.stateDir] 可选：项目根；优先用于 .coderef/dsh/task-queue/claims.json
 * @param {number} [options.leaseMs] 领取租约，默认 30 分钟
 * @param {() => number} [options.now] 测试/宿主时钟
 * @param {any} [options.log]
 * @param {any} [options.trace] 观察 trace，让连续拒领像其他守卫一样升级
 * @returns {{
 *   list: () => Array<{ work_item_id: string, tier: string, intent_id: string, claimedBy?: string }>,
 *   claimFor: (session: string, workItemId?: string) => Promise<any>,
 *   assertClaimed: (exec: any, workItemId: string) => string | undefined,
 *   claimedBy: (workItemId: string) => string | undefined,
 *   release: (session: string, workItemId: string) => boolean,
 *   forget: (session: string) => void,
 *   close: () => void,
 * }}
 */
export function createTaskQueue({
  cards, intentBinding, dir, stateDir, leaseMs = DEFAULT_LEASE_MS, now = () => Date.now(), log, trace,
  lockTimeoutMs = 5_000, lockRetryMs = 20,
} = {}) {
  const logRef = log ?? console
  const clock = () => {
    const value = Number(now())
    return Number.isFinite(value) ? value : Date.now()
  }
  const leaseDuration = Number.isFinite(Number(leaseMs)) && Number(leaseMs) > 0
    ? Number(leaseMs)
    : DEFAULT_LEASE_MS
  const projectStateRoot = typeof stateDir === 'string' && stateDir.trim().length > 0
    ? stateDir
    : dir
  const persistenceDir = typeof projectStateRoot === 'string' && projectStateRoot.trim().length > 0
    ? join(projectStateRoot, '.coderef', 'dsh', 'task-queue')
    : null
  const claimsFile = persistenceDir === null ? null : join(persistenceDir, 'claims.json')
  const lockFile = persistenceDir === null ? null : join(persistenceDir, 'claims.json.lock')
  const lockTimeout = Number.isFinite(Number(lockTimeoutMs)) && Number(lockTimeoutMs) > 0
    ? Number(lockTimeoutMs)
    : 5_000
  const lockRetry = Number.isFinite(Number(lockRetryMs)) && Number(lockRetryMs) > 0
    ? Number(lockRetryMs)
    : 20
  let storageError = null

  /** @type {Array<{ work_item_id: string, tier: string, intent_id: string }>} */
  const ordered = (Array.isArray(cards) ? cards : [])
    .map(normalizeCard)
    .filter(card => card.work_item_id.length > 0)
    .sort((a, b) => {
      const rank = (TIER_RANK[a.tier] ?? RANK_UNKNOWN) - (TIER_RANK[b.tier] ?? RANK_UNKNOWN)
      return rank !== 0 ? rank : a.work_item_id.localeCompare(b.work_item_id)
    })
  const byId = new Map(ordered.map(card => [card.work_item_id, card]))

  /** @type {Map<string, { ownerSession: string, claimedAt: string, expiresAt: string, predecessor?: string }>} */
  const claims = new Map()

  function storageFailure(action, error) {
    const wrapped = new Error(`任务领取租约${action}失败（${claimsFile}）：${String(error?.message ?? error)}`)
    wrapped.code = 'TASK_CLAIM_STORAGE_ERROR'
    wrapped.cause = error
    storageError = wrapped
    return wrapped
  }

  function parseClaims(text) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw storageFailure('读取/解析', error)
    }
    const stored = parsed?.claims
    if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) {
      throw storageFailure('读取/解析', new Error('claims.json 缺少对象类型的 claims 字段'))
    }
    const restored = new Map()
    for (const [id, claim] of Object.entries(stored)) {
      const ownerSession = String(claim?.ownerSession ?? claim?.session ?? '').trim()
      if (ownerSession.length === 0) continue
      restored.set(id, {
        ownerSession,
        claimedAt: String(claim.claimedAt ?? claim.at ?? ''),
        expiresAt: String(claim.expiresAt ?? ''),
        ...(claim.predecessor ? { predecessor: String(claim.predecessor) } : {}),
      })
    }
    return restored
  }

  function readPersistedClaims() {
    if (claimsFile === null) return new Map(claims)
    let text
    try {
      text = readFileSync(claimsFile, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return new Map()
      throw storageFailure('读取', error)
    }
    return parseClaims(text)
  }

  function replaceClaims(next) {
    claims.clear()
    for (const [id, claim] of next) claims.set(id, claim)
    storageError = null
    return claims
  }

  function refreshPersistedClaims() {
    if (claimsFile === null) return claims
    let next
    try {
      next = readPersistedClaims()
    } catch (error) {
      // Keep the last good snapshot for diagnostics, but do not use it to
      // authorize execution when the durable authority cannot be refreshed.
      storageError = error
      throw error
    }
    return replaceClaims(next)
  }

  function persistClaims(nextClaims) {
    if (claimsFile === null) return
    let temporary
    try {
      mkdirSync(persistenceDir, { recursive: true })
      const payload = {
        version: 1,
        claims: Object.fromEntries([...nextClaims.entries()].map(([id, claim]) => [id, claim])),
      }
      temporary = `${claimsFile}.${process.pid}.${randomUUID()}.tmp`
      writeFileSync(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      renameSync(temporary, claimsFile)
    } catch (error) {
      if (temporary) {
        try { unlinkSync(temporary) } catch { /* best-effort cleanup */ }
      }
      // Durable mode must fail closed if the lease cannot be saved. The caller
      // publishes memory only after rename succeeds.
      throw storageFailure('持久化写入', error)
    }
  }

  function requireHealthy() {
    if (claimsFile !== null && storageError !== null) throw storageError
  }

  function tryOpenLock() {
    mkdirSync(persistenceDir, { recursive: true })
    return openSync(lockFile, 'wx')
  }

  function closeLock(fd) {
    if (fd === undefined || fd === null) return
    try { closeSync(fd) } catch { /* already closed */ }
    try { unlinkSync(lockFile) } catch (error) {
      if (error?.code !== 'ENOENT') {
        logRef.warn?.(`coderef-dsh: task queue lock cleanup failed: ${String(error?.message ?? error)}`)
      }
    }
  }

  async function withLockAsync(operation) {
    if (claimsFile === null) return operation()
    const deadline = Date.now() + lockTimeout
    let fd
    let lastError
    while (fd === undefined) {
      try {
        fd = tryOpenLock()
      } catch (error) {
        if (error?.code !== 'EEXIST') throw storageFailure('获取锁', error)
        lastError = error
        if (Date.now() >= deadline) {
          throw storageFailure('获取锁等待超时；如确认无进程仍在发布，请人工检查陈旧锁文件', lastError)
        }
        await delay(lockRetry)
      }
    }
    try {
      return await operation()
    } finally {
      closeLock(fd)
    }
  }

  function sleepSync(milliseconds) {
    // Atomics.wait gives synchronous release/forget the same short local-lock
    // wait semantics without spawning an event-loop-dependent busy loop.
    const buffer = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(buffer, 0, 0, milliseconds)
  }

  function withLockSync(operation) {
    if (claimsFile === null) return operation()
    const deadline = Date.now() + lockTimeout
    let fd
    let lastError
    while (fd === undefined) {
      try {
        fd = tryOpenLock()
      } catch (error) {
        if (error?.code !== 'EEXIST') throw storageFailure('获取锁', error)
        lastError = error
        if (Date.now() >= deadline) {
          throw storageFailure('获取锁等待超时；如确认无进程仍在发布，请人工检查陈旧锁文件', lastError)
        }
        sleepSync(Math.min(lockRetry, Math.max(1, deadline - Date.now())))
      }
    }
    try {
      return operation()
    } finally {
      closeLock(fd)
    }
  }

  try {
    replaceClaims(readPersistedClaims())
  } catch (error) {
    // Construction must not crash the whole plugin. Every later durable
    // operation observes storageError and refuses until a successful refresh.
    storageError = error
  }

  function activeClaim(id, atMs = clock()) {
    const claim = claims.get(id)
    if (claim === undefined) return undefined
    const expires = Date.parse(claim.expiresAt)
    // Missing/invalid expiry (including hand-edited or partially migrated
    // state) must not become a permanent exclusive lease.
    if (!Number.isFinite(expires) || expires <= atMs) return { ...claim, expired: true }
    return { ...claim, expired: false }
  }

  function makeLease(ownerSession, predecessor) {
    const atMs = clock()
    return {
      ownerSession,
      claimedAt: new Date(atMs).toISOString(),
      expiresAt: new Date(atMs + leaseDuration).toISOString(),
      ...(predecessor ? { predecessor } : {}),
    }
  }

  function publishClaims(nextClaims) {
    // Persist first. Memory is published only after the atomic rename, so a
    // failed write cannot leave a claim that assertClaimed would accept.
    persistClaims(nextClaims)
    replaceClaims(nextClaims)
  }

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
    refreshPersistedClaims()
    requireHealthy()
    return ordered.map(card => {
      const claim = activeClaim(card.work_item_id)
      return { ...card, ...(claim === undefined || claim.expired ? {} : { claimedBy: claim.ownerSession }) }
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
    refreshPersistedClaims()
    requireHealthy()
    const ownerSession = String(session ?? 'global')
    let card
    if (workItemId === undefined || workItemId === null || String(workItemId).trim().length === 0) {
      card = ordered.find(item => {
        const current = activeClaim(item.work_item_id)
        return (current === undefined || current.expired) && !pendingClaims.has(item.work_item_id)
      })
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
    const existing = activeClaim(id)
    const holder = existing?.ownerSession
    const expired = existing?.expired === true
    if (existing !== undefined && !expired && holder !== ownerSession) {
      const reason = `任务卡 ${id} 已被 session ${holder} 领取且租约尚未过期（至 ${existing.expiresAt}），session ${ownerSession} 不能改领（未覆盖已有领取）`
      appendClaimLine(dir, logRef, ownerSession, {
        kind: 'claim_refused', at: new Date().toISOString(),
        session: ownerSession, work_item_id: id, tier: card.tier, holder, reason,
      })
      return { ok: false, conflict: true, reason, work_item_id: id, card }
    }
    // An expired same-owner lease is replaced only by the locked publish. Do
    // not delete it from memory before bind()/persistence succeeds.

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

      // bind() is deliberately outside the lock. Only the short final
      // reread → owner check → atomic snapshot write is serialized.
      const publication = await withLockAsync(() => {
        const latest = readPersistedClaims()
        const beforePublish = latest.get(id)
        const atMs = clock()
        const latestExpiry = Date.parse(String(beforePublish?.expiresAt ?? ''))
        const latestActive = beforePublish !== undefined
          && Number.isFinite(latestExpiry) && latestExpiry > atMs
        if (latestActive && beforePublish.ownerSession !== ownerSession) {
          return {
            conflict: {
              holder: beforePublish.ownerSession,
              expiresAt: beforePublish.expiresAt,
            },
          }
        }
        const predecessor = beforePublish !== undefined
          && beforePublish.ownerSession !== ownerSession
          ? beforePublish.ownerSession
          : undefined
        const lease = makeLease(ownerSession, predecessor)
        const next = new Map(latest)
        next.set(id, lease)
        publishClaims(next)
        return { lease, predecessor }
      })

      if (publication.conflict) {
        const current = publication.conflict
        const reason = `领取未覆盖：绑定期间任务卡 ${id} 已被 session ${current.holder} 领取（至 ${current.expiresAt}），session ${ownerSession} 的领取被拒绝`
        appendClaimLine(dir, logRef, ownerSession, {
          kind: 'claim_refused', at: new Date().toISOString(),
          session: ownerSession, work_item_id: id, tier: card.tier,
          holder: current.holder, reason,
        })
        return { ok: false, conflict: true, reason, work_item_id: id, card }
      }

      const { lease, predecessor } = publication
      appendClaimLine(dir, logRef, ownerSession, {
        kind: predecessor ? 'lease_takeover' : 'claimed', at: new Date().toISOString(),
        session: ownerSession, work_item_id: id, tier: card.tier,
        idempotent: result.idempotent === true,
        ...(predecessor ? { predecessor } : {}),
        expires_at: lease.expiresAt,
      })
      return {
        ...result, work_item_id: id, card, lease,
        ...(predecessor ? { predecessor } : {}),
      }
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
    let current
    try {
      refreshPersistedClaims()
      requireHealthy()
      current = activeClaim(id)
    } catch (error) {
      return deny(trace, exec, `CLAIM-STORAGE-${id}`, [
        `coderef-dsh 任务队列拒绝：无法从持久化租约核验任务卡 ${id} 的领取状态，不能执行。`,
        `  原因：${String(error?.message ?? error)}`,
        '  依据：claims.json 读取/解析失败或本地发布锁不可用时，旧内存快照不得作为放行凭据。',
        '  出路：修复 claims.json/目录权限或等待锁释放后重试；不要删除损坏文件来绕过审计。',
      ])
    }
    if (current === undefined || current.expired) {
      const expiredNote = current?.expired
        ? `  现状：原 session ${current.ownerSession} 的租约已于 ${current.expiresAt} 过期，需重新领取。`
        : `  现状：session ${session} 没有该卡的领取记录；领取不等于执行完成，执行也不能代替领取。`
      return deny(trace, exec, `CLAIM-${id}`, [
        `coderef-dsh 任务队列拒绝：任务卡 ${id} ${current?.expired ? '的领取租约已过期' : '尚未被领取'}，不能执行。`,
        '  依据：领取即绑定，未领取/失效租约不能执行。',
        expiredNote,
        `  出路：先由当前 session 调用 claimFor(session, '${id}') 完成有效租约绑定，再执行。`,
      ])
    }
    const holder = current.ownerSession
    if (holder !== session) {
      return deny(trace, exec, `CLAIM-${id}`, [
        `coderef-dsh 任务队列拒绝：任务卡 ${id} 已由 session ${holder} 领取，session ${session} 不能执行。`,
        '  依据：一卡一有效租约，领取互斥，不静默改领。',
        `  租约：至 ${current.expiresAt}；过期并重新领取时会记录 predecessor。`,
        `  出路：由 ${holder} 执行，或等租约过期后显式重新领取/释放。`,
      ])
    }
    return undefined
  }

  /**
   * @param {string} workItemId
   * @returns {string | undefined} 当前领取该卡的 session
   */
  function claimedBy(workItemId) {
    const id = String(workItemId ?? '')
    refreshPersistedClaims()
    requireHealthy()
    const current = activeClaim(id)
    return current === undefined || current.expired ? undefined : current.ownerSession
  }

  /**
   * Explicitly release one owned lease. A different owner cannot release it.
   * Binding files are intentionally left to intentBinding.clear().
   * @param {string} session
   * @param {string} workItemId
   * @returns {boolean} whether an active/owned claim was removed
   */
  function release(session, workItemId) {
    const ownerSession = String(session ?? 'global')
    const id = String(workItemId ?? '')
    return withLockSync(() => {
      const latest = readPersistedClaims()
      const current = latest.get(id)
      if (current === undefined || current.ownerSession !== ownerSession) {
        replaceClaims(latest)
        return false
      }
      const next = new Map(latest)
      next.delete(id)
      publishClaims(next)
      appendClaimLine(dir, logRef, ownerSession, {
        kind: 'released', at: new Date().toISOString(), session: ownerSession, work_item_id: id,
      })
      return true
    })
  }

  /**
   * 丢弃一个 session 持有的领取记录（不清 bind() 的落盘绑定；那是 binding 的职责）。
   * @param {string} session
   */
  function forget(session) {
    const key = String(session ?? 'global')
    withLockSync(() => {
      const latest = readPersistedClaims()
      const next = new Map(latest)
      let changed = false
      for (const [id, claim] of latest) {
        if (claim.ownerSession === key) {
          next.delete(id)
          changed = true
        }
      }
      // Never write an old whole-map snapshot. If disk changed underneath
      // this stale instance, only entries currently owned by key are removed.
      if (changed) publishClaims(next)
      else replaceClaims(latest)
    })
  }

  return { list, claimFor, assertClaimed, claimedBy, release, forget, close() {} }
}
