/**
 * Durable task claims/leases across queue instances.
 * Local-only: controlled clock and a real no-op binding service.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createIntentBinding } from '../src/intent/binding.js'
import { createTaskQueue } from '../src/skill/task-queue.js'

let passed = 0
const only = process.env.CODEREF_TEST_ONLY
const check = async (label, fn) => {
  if (only && !label.includes(only)) {
    console.log(`  --  skip ${label}`)
    return
  }
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-task-lease-'))
const log = { info() {}, warn() {}, error() {}, debug() {} }
const cards = [{ work_item_id: 'WI-LEASE', tier: 'L0', intent_id: 'INT-LEASE' }]
const binding = {
  async bind(session, input) {
    return {
      ok: true,
      idempotent: false,
      binding: {
        session,
        work_item_id: input.workItemId,
        intent_id: input.intentId,
        tier: input.tier,
      },
    }
  },
}
const execFor = session => ({ agent: { session: { id: session } } })
const claimFile = join(root, '.coderef', 'dsh', 'task-queue', 'claims.json')
const start = Date.parse('2026-12-12T10:00:00.000Z')
let now = start
const options = extra => ({
  cards,
  intentBinding: binding,
  dir: root,
  log,
  leaseMs: 30 * 60_000,
  now: () => now,
  ...extra,
})

try {
  console.log('\n# durable task claim leases')

  const first = createTaskQueue(options())
  const claimed = await first.claimFor('owner-A', 'WI-LEASE')
  assert.equal(claimed.ok, true, JSON.stringify(claimed))

  await check('claim file is atomically written with owner/times and no temp file remains', () => {
    assert.equal(existsSync(claimFile), true)
    const payload = JSON.parse(readFileSync(claimFile, 'utf8'))
    const claim = payload.claims['WI-LEASE']
    assert.equal(claim.ownerSession, 'owner-A')
    assert.equal(claim.claimedAt, new Date(start).toISOString())
    assert.equal(claim.expiresAt, new Date(start + 30 * 60_000).toISOString())
    const files = readdirSync(join(root, '.coderef', 'dsh', 'task-queue'))
    assert.equal(files.includes('claims.json'), true)
    assert.equal(files.some(name => name.endsWith('.tmp')), false)
  })

  await check('new instance restores claim: same owner idempotent, different owner refused', async () => {
    const restored = createTaskQueue(options())
    assert.equal(restored.claimedBy('WI-LEASE'), 'owner-A')
    assert.equal(restored.assertClaimed(execFor('owner-A'), 'WI-LEASE'), undefined)

    const same = await restored.claimFor('owner-A', 'WI-LEASE')
    assert.equal(same.ok, true, JSON.stringify(same))
    const other = await restored.claimFor('owner-B', 'WI-LEASE')
    assert.equal(other.ok, false)
    assert.equal(other.conflict, true)
    assert.match(other.reason, /租约|尚未过期/)
    assert.equal(restored.claimedBy('WI-LEASE'), 'owner-A')
  })

  await check('expired lease can be taken over and predecessor is recorded', async () => {
    now = start + 30 * 60_000
    const takeover = await createTaskQueue(options()).claimFor('owner-B', 'WI-LEASE')
    assert.equal(takeover.ok, true, JSON.stringify(takeover))
    assert.equal(takeover.predecessor, 'owner-A')
    const payload = JSON.parse(readFileSync(claimFile, 'utf8'))
    assert.equal(payload.claims['WI-LEASE'].ownerSession, 'owner-B')
    assert.equal(payload.claims['WI-LEASE'].predecessor, 'owner-A')

    const oldOwner = createTaskQueue(options()).assertClaimed(execFor('owner-A'), 'WI-LEASE')
    assert.match(oldOwner, /owner-B/)
  })

  await check('explicit release clears persisted claim and another owner may claim', async () => {
    const queue = createTaskQueue(options())
    assert.equal(queue.release('owner-B', 'WI-LEASE'), true)
    assert.equal(queue.claimedBy('WI-LEASE'), undefined)
    const released = JSON.parse(readFileSync(claimFile, 'utf8'))
    assert.equal(Object.prototype.hasOwnProperty.call(released.claims, 'WI-LEASE'), false)

    const liveBeforeClaim = createTaskQueue(options())
    const next = await createTaskQueue(options()).claimFor('owner-C', 'WI-LEASE')
    assert.equal(next.ok, true, JSON.stringify(next))
    assert.equal(next.predecessor, undefined)

    const staleInstanceOtherOwner = await liveBeforeClaim.claimFor('owner-D', 'WI-LEASE')
    assert.equal(staleInstanceOtherOwner.ok, false)
    assert.equal(staleInstanceOtherOwner.conflict, true)
    assert.equal(liveBeforeClaim.claimedBy('WI-LEASE'), 'owner-C')
    assert.match(liveBeforeClaim.assertClaimed(execFor('owner-D'), 'WI-LEASE'), /owner-C/)
  })

  await check('claim with missing/invalid expiry is not treated as a permanent lease', async () => {
    writeFileSync(claimFile, JSON.stringify({
      version: 1,
      claims: {
        'WI-LEASE': { ownerSession: 'owner-corrupt', claimedAt: 'not-a-date' },
      },
    }))
    const queue = createTaskQueue(options())
    assert.equal(queue.claimedBy('WI-LEASE'), undefined)
    const taken = await queue.claimFor('owner-E', 'WI-LEASE')
    assert.equal(taken.ok, true, JSON.stringify(taken))
    assert.equal(taken.predecessor, 'owner-corrupt')
  })

  await check('real task-scoped binding remains idempotent across expired takeover', async () => {
    // This mirrors src/index.js taskScopedBinding: the binding key is the card,
    // not the owner session. Same intent/work item must stay idempotent.
    const realBinding = createIntentBinding({ dir: root, log })
    const taskScoped = {
      bind(_session, input) {
        return realBinding.bind('task-WI-TAKEOVER', input)
      },
      clear() { return realBinding.clear('task-WI-TAKEOVER') },
    }
    const scopedCards = [{ work_item_id: 'WI-TAKEOVER', tier: 'L0', intent_id: 'INT-TAKEOVER' }]
    const q1 = createTaskQueue(options({ cards: scopedCards, intentBinding: taskScoped }))
    assert.equal((await q1.claimFor('owner-A', 'WI-TAKEOVER')).ok, true)
    now += 30 * 60_000
    const q2 = createTaskQueue(options({ cards: scopedCards, intentBinding: taskScoped }))
    const taken = await q2.claimFor('owner-B', 'WI-TAKEOVER')
    assert.equal(taken.ok, true, JSON.stringify(taken))
    assert.equal(taken.predecessor, 'owner-A')
  })

  await check('slow stale claim cannot overwrite a lease published while bind() was awaiting', async () => {
    let notifyFirstStarted
    const firstStarted = new Promise(resolve => { notifyFirstStarted = resolve })
    let releaseFirst
    const firstGate = new Promise(resolve => { releaseFirst = resolve })
    const racingBinding = {
      async bind(session, input) {
        if (session === 'owner-F') {
          notifyFirstStarted()
          await firstGate
        }
        return {
          ok: true,
          idempotent: false,
          binding: { session, work_item_id: input.workItemId, intent_id: input.intentId, tier: input.tier },
        }
      },
    }
    const raceCards = [{ work_item_id: 'WI-RACE', tier: 'L0', intent_id: 'INT-RACE' }]
    const slow = createTaskQueue(options({ cards: raceCards, intentBinding: racingBinding }))
    const fast = createTaskQueue(options({ cards: raceCards, intentBinding: racingBinding }))
    const pending = slow.claimFor('owner-F', 'WI-RACE')
    await firstStarted
    const won = await fast.claimFor('owner-G', 'WI-RACE')
    assert.equal(won.ok, true, JSON.stringify(won))
    releaseFirst()
    const lost = await pending
    assert.equal(lost.ok, false, JSON.stringify(lost))
    assert.equal(lost.conflict, true)
    assert.equal(slow.claimedBy('WI-RACE'), 'owner-G')
    assert.equal(fast.claimedBy('WI-RACE'), 'owner-G')
  })

  await check('stateDir can be project root while dir keeps the legacy audit location', async () => {
    const auditRoot = mkdtempSync(join(tmpdir(), 'coderef-claim-audit-'))
    try {
      const queue = createTaskQueue(options({ dir: auditRoot, stateDir: root }))
      assert.equal((await queue.claimFor('owner-E', 'WI-LEASE')).ok, true)
      assert.equal(existsSync(join(root, '.coderef', 'dsh', 'task-queue', 'claims.json')), true)
      assert.equal(existsSync(join(auditRoot, '.coderef', 'dsh', 'task-queue', 'owner-E.jsonl')), true)
      assert.equal(existsSync(join(auditRoot, '.coderef', 'dsh', 'task-queue', 'claims.json')), false)
    } finally {
      rmSync(auditRoot, { recursive: true, force: true })
    }
  })

  await check('write failure rolls back memory and later execution fails closed', async () => {
    const caseRoot = mkdtempSync(join(tmpdir(), 'coderef-claim-write-fail-'))
    try {
      const script = `
        import { createTaskQueue } from ${JSON.stringify(new URL('../src/skill/task-queue.js', import.meta.url).href)}
        const binding = { async bind(session, input) {
          return { ok: true, binding: { work_item_id: input.workItemId } }
        } }
        const q = createTaskQueue({
          cards: [{ work_item_id: 'WI-WRITE-FAIL', tier: 'L0', intent_id: 'INT-WRITE-FAIL' }],
          intentBinding: binding, stateDir: ${JSON.stringify(caseRoot)}, log: { warn() {} },
        })
        try {
          await q.claimFor('owner-write-fail', 'WI-WRITE-FAIL')
          console.error('claim unexpectedly succeeded')
          process.exit(2)
        } catch (error) {
          if (!/持久化(写入)?失败/.test(String(error?.message ?? error))) {
            console.error('wrong claim error:', error)
            process.exit(3)
          }
        }
        const denial = q.assertClaimed({ agent: { session: { id: 'owner-write-fail' } } }, 'WI-WRITE-FAIL')
        if (typeof denial !== 'string' || denial.length === 0 || !/尚未被领取|读取|恢复|持久|失败/.test(denial)) {
          console.error('assertClaimed did not fail closed:', denial)
          process.exit(4)
        }
        console.log('WRITE_FAILURE_OK')
      `
      const result = spawnSync('bash', ['-c', `ulimit -f 0; exec node --input-type=module -e "$1"`, 'bash', script], {
        encoding: 'utf8', timeout: 30_000,
      })
      assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`)
      assert.match(result.stdout, /WRITE_FAILURE_OK/)
    } finally {
      rmSync(caseRoot, { recursive: true, force: true })
    }
  })

  await check('claims.json path being a directory fails closed for claim and execution', async () => {
    const caseRoot = mkdtempSync(join(tmpdir(), 'coderef-claim-path-dir-'))
    const caseCards = [{ work_item_id: 'WI-PATH-DIR', tier: 'L0', intent_id: 'INT-PATH-DIR' }]
    try {
      const dir = join(caseRoot, '.coderef', 'dsh', 'task-queue')
      mkdirSync(join(dir, 'claims.json'), { recursive: true })
      const q = createTaskQueue({ ...options(), cards: caseCards, stateDir: caseRoot })
      await assert.rejects(() => q.claimFor('owner-path-dir', 'WI-PATH-DIR'), /读取|claims\.json/)
      const denial = q.assertClaimed(execFor('owner-path-dir'), 'WI-PATH-DIR')
      assert.match(denial, /无法从持久化租约核验|读取|claims\.json/)
    } finally {
      rmSync(caseRoot, { recursive: true, force: true })
    }
  })

  await check('stale instance release/forget/claimedBy refresh and cannot delete new owner', async () => {
    const caseRoot = mkdtempSync(join(tmpdir(), 'coderef-claim-stale-release-'))
    const caseCards = [{ work_item_id: 'WI-STALE', tier: 'L0', intent_id: 'INT-STALE' }]
    try {
      const make = () => createTaskQueue({ ...options(), cards: caseCards, stateDir: caseRoot })
      const oldA = make()
      assert.equal((await oldA.claimFor('owner-A', 'WI-STALE')).ok, true)
      now += 30 * 60_000
      const newB = make()
      const takeover = await newB.claimFor('owner-B', 'WI-STALE')
      assert.equal(takeover.ok, true, JSON.stringify(takeover))

      assert.equal(oldA.release('owner-A', 'WI-STALE'), false)
      assert.equal(oldA.claimedBy('WI-STALE'), 'owner-B')
      assert.match(oldA.assertClaimed(execFor('owner-B'), 'WI-STALE') ?? '', /^$/)
      oldA.forget('owner-A')
      assert.equal(JSON.parse(readFileSync(join(caseRoot, '.coderef', 'dsh', 'task-queue', 'claims.json'), 'utf8'))
        .claims['WI-STALE'].ownerSession, 'owner-B')

      // A stale B handle also cannot erase C's later takeover by forgetting B.
      now += 30 * 60_000
      const newC = make()
      assert.equal((await newC.claimFor('owner-C', 'WI-STALE')).ok, true)
      newB.forget('owner-B')
      assert.equal(oldA.claimedBy('WI-STALE'), 'owner-C')
    } finally {
      rmSync(caseRoot, { recursive: true, force: true })
    }
  })

  await check('stale forget alone refreshes before deleting only its own current claims', async () => {
    const caseRoot = mkdtempSync(join(tmpdir(), 'coderef-claim-stale-forget-'))
    const caseCards = [{ work_item_id: 'WI-FORGET', tier: 'L0', intent_id: 'INT-FORGET' }]
    try {
      const make = () => createTaskQueue({ ...options(), cards: caseCards, stateDir: caseRoot })
      const oldA = make()
      assert.equal((await oldA.claimFor('owner-A', 'WI-FORGET')).ok, true)
      now += 30 * 60_000
      const newB = make()
      assert.equal((await newB.claimFor('owner-B', 'WI-FORGET')).ok, true)
      oldA.forget('owner-A') // deliberately no claimedBy/release before forget
      const payload = JSON.parse(readFileSync(join(caseRoot, '.coderef', 'dsh', 'task-queue', 'claims.json'), 'utf8'))
      assert.equal(payload.claims['WI-FORGET'].ownerSession, 'owner-B')
    } finally {
      rmSync(caseRoot, { recursive: true, force: true })
    }
  })

  await check('corrupt claims JSON blocks claim and execution instead of becoming empty', async () => {
    const caseRoot = mkdtempSync(join(tmpdir(), 'coderef-claim-corrupt-'))
    const caseCards = [{ work_item_id: 'WI-CORRUPT', tier: 'L0', intent_id: 'INT-CORRUPT' }]
    try {
      const dir = join(caseRoot, '.coderef', 'dsh', 'task-queue')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'claims.json')
      writeFileSync(file, '{ this is not json\n', 'utf8')
      const q = createTaskQueue({ ...options(), cards: caseCards, stateDir: caseRoot })
      await assert.rejects(() => q.claimFor('owner-corrupt', 'WI-CORRUPT'), /读取|解析|恢复|claims\.json/)
      const denial = q.assertClaimed(execFor('owner-corrupt'), 'WI-CORRUPT')
      assert.match(denial, /读取|解析|恢复|claims\.json/)
      assert.throws(() => q.claimedBy('WI-CORRUPT'), /读取|解析|恢复|claims\.json/)
      assert.match(readFileSync(file, 'utf8'), /this is not json/)
    } finally {
      rmSync(caseRoot, { recursive: true, force: true })
    }
  })

  await check('two queue instances serialize publish under local lock', async () => {
    const caseRoot = mkdtempSync(join(tmpdir(), 'coderef-claim-publish-lock-'))
    const caseCards = [{ work_item_id: 'WI-LOCK', tier: 'L0', intent_id: 'INT-LOCK' }]
    const dir = join(caseRoot, '.coderef', 'dsh', 'task-queue')
    const lockFile = join(dir, 'claims.json.lock')
    try {
      const make = () => createTaskQueue({
        ...options(), cards: caseCards, stateDir: caseRoot,
        lockTimeoutMs: 2_000, lockRetryMs: 10,
      })
      const first = make()
      const second = make()
      mkdirSync(dir, { recursive: true })
      // Simulate another live publisher holding the lock. Both calls finish
      // bind() first, then wait for the same publish critical section.
      const { closeSync, openSync } = await import('node:fs')
      const fd = openSync(lockFile, 'wx')
      let firstDone = false
      const p1 = first.claimFor('owner-1', 'WI-LOCK').then(result => { firstDone = true; return result })
      const p2 = second.claimFor('owner-2', 'WI-LOCK')
      let waitedForLock = false
      try {
        await new Promise(resolve => setTimeout(resolve, 80))
        waitedForLock = !firstDone
      } finally {
        closeSync(fd)
        unlinkSync(lockFile)
      }
      const [r1, r2] = await Promise.all([p1, p2])
      assert.equal(waitedForLock, true, 'publish should wait for the local lock')
      const results = [r1, r2]
      assert.equal(results.filter(result => result.ok === true).length, 1, JSON.stringify(results))
      assert.equal(results.filter(result => result.conflict === true).length, 1, JSON.stringify(results))
      assert.equal(existsSync(lockFile), false)
      const onDisk = JSON.parse(readFileSync(join(dir, 'claims.json'), 'utf8')).claims['WI-LOCK']
      const winner = r1.ok ? 'owner-1' : 'owner-2'
      assert.equal(onDisk.ownerSession, winner)
    } finally {
      rmSync(caseRoot, { recursive: true, force: true })
    }
  })

  await check('lock wait timeout fails explicitly and leaves no successful lease', async () => {
    const caseRoot = mkdtempSync(join(tmpdir(), 'coderef-claim-lock-timeout-'))
    const caseCards = [{ work_item_id: 'WI-LOCK-TIMEOUT', tier: 'L0', intent_id: 'INT-LOCK-TIMEOUT' }]
    const dir = join(caseRoot, '.coderef', 'dsh', 'task-queue')
    const lockFile = join(dir, 'claims.json.lock')
    let fd
    try {
      const q = createTaskQueue({
        ...options(), cards: caseCards, stateDir: caseRoot, lockTimeoutMs: 60, lockRetryMs: 5,
      })
      mkdirSync(dir, { recursive: true })
      const { openSync, closeSync } = await import('node:fs')
      fd = openSync(lockFile, 'wx')
      await assert.rejects(() => q.claimFor('owner-lock-timeout', 'WI-LOCK-TIMEOUT'), /锁|lock/i)
      assert.equal(existsSync(join(dir, 'claims.json')), false)
      assert.equal(q.claimedBy('WI-LOCK-TIMEOUT'), undefined)
    } finally {
      if (fd !== undefined) {
        const { closeSync } = await import('node:fs')
        try { closeSync(fd) } catch { /* already closed */ }
      }
      rmSync(caseRoot, { recursive: true, force: true })
    }
  })

  await check('forget keeps existing explicit revoke semantics and persists removal', () => {
    const queue = createTaskQueue(options())
    queue.forget('owner-E')
    assert.equal(queue.claimedBy('WI-LEASE'), undefined)
    const payload = JSON.parse(readFileSync(claimFile, 'utf8'))
    assert.equal(Object.prototype.hasOwnProperty.call(payload.claims, 'WI-LEASE'), false)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
