/**
 * Stage 3 telemetry tests: durable guard outcomes and stage/confirmation
 * attempt mirrors. Zero dependencies beyond node: builtins and temp dirs.
 *
 * The central assertion is that observability never changes a judgement: a
 * guard that throws is still allowed, and a mirror whose disk is unwritable
 * must leave the in-memory gate untouched.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../src/index.js'
import { createDenialLog } from '../src/observation/denial-log.js'
import { createConfirmationGate, createPersistentConfirmation } from '../src/skill/confirmation.js'
import { createStageMachine, createPersistentStageMachine } from '../src/skill/stages.js'

let passed = 0
/** @param {string} label @param {() => any} fn */
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
/** @param {string} label @param {() => any} fn */
const checkAsync = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** @type {string[]} */
const tempDirs = []
/** @returns {string} */
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-telemetry-'))
  tempDirs.push(dir)
  return dir
}

/** A logger that records warnings instead of printing them. */
const silentLog = () => {
  const warnings = []
  return { warnings, warn: message => warnings.push(String(message)), info() {}, error() {}, debug() {} }
}

/**
 * @param {string} file
 * @returns {Array<Record<string, any>>}
 */
const lines = file => readFileSync(file, 'utf8')
  .split('\n')
  .filter(line => line.trim().length > 0)
  .map(line => JSON.parse(line))

const STAGE = 'define-target'
const SESSION = 'session-1'
const exec = { agent: { session: { id: SESSION } } }

/**
 * @returns {{ ctx: any, asked: any[] }}
 */
const answeringCtx = () => {
  const asked = []
  return {
    asked,
    ctx: {
      userQuestions: {
        askTimed: async request => {
          asked.push(request)
          return { answers: [{ id: 'coderef-confirm-define-target', selected: ['确认继续'] }] }
        },
      },
    },
  }
}

console.log('\n# 埋点 1：guard denial / guard error 落盘')
{
  const dir = tempDir()
  const log = silentLog()
  const denialLog = createDenialLog({ dir, log })

  await checkAsync('guard_denial 记录字段齐全', async () => {
    denialLog.record('guard_denial', {
      session: SESSION,
      turn: 3,
      rule_id: 'L0-01',
      tool: 'write',
      intent_id: 'L0-01',
      reason: '违反意图 L0-01',
    })
    const [entry] = denialLog.read()
    assert.deepEqual(Object.keys(entry).sort(), [
      'intent_id', 'kind', 'reason', 'rule_id', 'session', 'tool', 'ts', 'turn',
    ])
    assert.equal(entry.kind, 'guard_denial')
    assert.equal(entry.session, SESSION)
    assert.equal(entry.turn, 3)
    assert.equal(entry.rule_id, 'L0-01')
    assert.equal(entry.tool, 'write')
    assert.equal(entry.intent_id, 'L0-01')
    assert.match(entry.reason, /L0-01/)
    assert.ok(!Number.isNaN(Date.parse(entry.ts)))
  })

  await checkAsync('guard_error 记录 kind 正确且字段齐全', async () => {
    denialLog.record('guard_error', { session: SESSION, rule_id: 'CHANGE-01', reason: 'boom' })
    const entries = denialLog.read({ kind: 'guard_error' })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].kind, 'guard_error')
    assert.equal(entries[0].rule_id, 'CHANGE-01')
    assert.equal(entries[0].reason, 'boom')
  })

  await checkAsync('read 可按 kind / since 过滤', async () => {
    assert.equal(denialLog.read({ kind: 'does-not-exist' }).length, 0)
    const all = denialLog.read()
    const since = new Date(Date.parse(all[0].ts) + 1).toISOString()
    assert.equal(denialLog.read({ since }).length, 1)
  })

  await checkAsync('文件不存在时 read 返回 [] 而非报错', async () => {
    const empty = createDenialLog({ dir: join(tempDir(), 'never-created'), log: silentLog() })
    assert.deepEqual(empty.read(), [])
  })

  await checkAsync('写入失败只 warn，不抛错', async () => {
    const blocked = join(tempDir(), 'not-a-directory')
    writeFileSync(blocked, 'occupied')
    const warning = silentLog()
    const broken = createDenialLog({ dir: blocked, log: warning })
    assert.doesNotThrow(() => broken.record('guard_error', { reason: 'disk full' }))
    assert.ok(warning.warnings.some(w => /write failed/.test(w)))
  })

  await checkAsync('落盘内容是合法 JSONL（一行一条）', async () => {
    const records = lines(join(dir, 'dsh-guard.jsonl'))
    assert.equal(records.length, 2)
    assert.deepEqual(records.map(r => r.kind), ['guard_denial', 'guard_error'])
  })
}

console.log('\n# 埋点 1：guarded() 异常仍放行但可度量')
{
  await checkAsync('guard 抛错 → 写 guard_error 且返回 undefined（fail-open 不变）', async () => {
    const root = tempDir()
    const guards = []
    const ctx = {
      logger: silentLog(),
      tools: { guard: fn => guards.push(fn), register() {} },
      on() {},
      effect() {},
    }
    await apply(ctx, {
      projectRoot: root,
      kernel: false,
      resident: false,
      graph: false,
      health: false,
      memory: false,
      dream: false,
      governance: false,
      auditTool: false,
      changeGuard: 'off',
    })
    assert.equal(guards.length >= 5, true)

    // A proxy argument makes the first (intent asset) guard throw while judging.
    const throwing = {
      name: 'write',
      arguments: new Proxy({}, { get() { throw new Error('guard exploded') } }),
      agent: { session: { id: 'session-error' } },
    }
    assert.equal(guards[0](throwing), undefined, 'fail-open：异常时仍放行')

    const entries = createDenialLog({ dir: join(root, '.coderef', 'audit_log'), log: silentLog() })
      .read({ kind: 'guard_error' })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].session, 'session-error')
    assert.equal(entries[0].tool, 'write')
    assert.match(entries[0].reason, /guard exploded/)
  })

  await checkAsync('guard 正常拒绝也落盘为 guard_denial', async () => {
    const root = tempDir()
    const guards = []
    const ctx = {
      logger: silentLog(),
      tools: { guard: fn => guards.push(fn), register() {} },
      on() {},
      effect() {},
    }
    await apply(ctx, {
      projectRoot: root,
      kernel: false, resident: false, graph: false, health: false,
      memory: false, dream: false, governance: false, auditTool: false,
      protectedPatterns: ['intent/**'],
    })
    const result = guards[0]({
      name: 'write',
      arguments: { file_path: 'intent/stolen.json' },
      agent: { session: { id: 'session-deny' } },
    })
    assert.match(result, /守卫拒绝/)
    const entries = createDenialLog({ dir: join(root, '.coderef', 'audit_log'), log: silentLog() })
      .read({ kind: 'guard_denial' })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].rule_id, 'INTENT-ASSET')
    assert.equal(entries[0].session, 'session-deny')
  })
}

console.log('\n# 埋点 2：confirmation / stage 持久化')
{
  await checkAsync('两次 request 同一 stage → attempt 1、2', async () => {
    const dir = tempDir()
    const { ctx } = answeringCtx()
    const gate = createPersistentConfirmation({
      confirmation: createConfirmationGate({ ctx }),
      dir,
      log: silentLog(),
    })
    for (let i = 0; i < 2; i += 1) {
      const result = await gate.request({ sessionId: SESSION, stage: STAGE, summary: `交付物 ${i + 1}` })
      assert.equal(result.state, 'confirmed')
    }
    const records = lines(join(dir, `${SESSION}.jsonl`))
    assert.deepEqual(records.map(r => r.attempt), [1, 2])
    assert.ok(records.every(r => r.state === 'confirmed' && r.confirmed === true))
    assert.ok(records.every(r => typeof r.reason === 'string' && !Number.isNaN(Date.parse(r.ts))))
    gate.close()
  })

  await checkAsync('stage enter / refused 都落盘且 kind 正确', async () => {
    const dir = tempDir()
    const { ctx } = answeringCtx()
    const confirmation = createConfirmationGate({ ctx })
    const machine = createPersistentStageMachine({
      stages: createStageMachine({
        stages: [
          { id: 'map-pipeline', title: '梳理', requiresConfirmation: false },
          { id: STAGE, title: '定标', requiresConfirmation: true },
        ],
        confirmation,
      }),
      dir,
      log: silentLog(),
    })
    assert.equal(machine.enter(SESSION, 'map-pipeline').entered, true)
    const refused = machine.enter(SESSION, 'not-a-stage')
    assert.equal(refused.entered, false)
    const records = lines(join(dir, `${SESSION}.jsonl`))
    assert.deepEqual(records.map(r => r.kind), ['stage_enter', 'stage_refused'])
    assert.equal(records[1].stage, 'not-a-stage')
    assert.match(records[1].reason, /未知阶段/)
    machine.close()
  })

  await checkAsync('confirmation 与 stage 共享同一 session 文件', async () => {
    const dir = tempDir()
    const { ctx } = answeringCtx()
    const confirmation = createPersistentConfirmation({
      confirmation: createConfirmationGate({ ctx }), dir, log: silentLog(),
    })
    await confirmation.request({ sessionId: SESSION, stage: STAGE })
    const machine = createPersistentStageMachine({
      stages: createStageMachine({ stages: [{ id: STAGE, title: '定标' }], confirmation }),
      dir,
      log: silentLog(),
    })
    machine.enter(SESSION, STAGE)
    const records = lines(join(dir, `${SESSION}.jsonl`))
    assert.deepEqual(records.map(r => r.kind), [undefined, 'stage_enter'])
    assert.equal(records.length, 2)
  })
}

console.log('\n# 包装器不改变判定语义，落盘失败也不影响内存')
{
  await checkAsync('confirmation proxy 判定与原始实例一致', async () => {
    const dir = tempDir()
    const one = answeringCtx()
    const two = answeringCtx()
    const base = createConfirmationGate({ ctx: one.ctx })
    const wrapped = createPersistentConfirmation({
      confirmation: createConfirmationGate({ ctx: two.ctx }), dir, log: silentLog(),
    })
    const input = { sessionId: SESSION, stage: STAGE, summary: '目标架构 v2 已落盘' }
    const a = await base.request(input)
    const b = await wrapped.request(input)
    assert.equal(b.state, a.state)
    assert.equal(b.confirmed, a.confirmed)
    assert.equal(b.reason, a.reason)
    assert.equal(wrapped.isConfirmed(SESSION, STAGE), base.isConfirmed(SESSION, STAGE))
    assert.equal(wrapped.requireConfirmed(exec, STAGE), base.requireConfirmed(exec, STAGE))
  })

  await checkAsync('stage proxy 判定与原始实例一致', async () => {
    const dir = tempDir()
    const { ctx } = answeringCtx()
    const chain = [
      { id: STAGE, title: '定标', requiresConfirmation: true },
      { id: 'refactor', title: '重构', requiresConfirmation: false },
    ]
    const baseConfirmation = createConfirmationGate({ ctx })
    const base = createStageMachine({ stages: chain, confirmation: baseConfirmation })
    const wrapped = createPersistentStageMachine({
      stages: createStageMachine({ stages: chain, confirmation: baseConfirmation }),
      dir,
      log: silentLog(),
    })
    assert.deepEqual(wrapped.enter(SESSION, STAGE), base.enter(SESSION, STAGE))
    assert.equal(wrapped.position(SESSION).stageId, base.position(SESSION).stageId)
    assert.equal(wrapped.canEnter(SESSION, 'refactor'), base.canEnter(SESSION, 'refactor'))
    assert.equal(wrapped.summary(SESSION), base.summary(SESSION))
  })

  await checkAsync('落盘失败不影响 confirmation 内存判定', async () => {
    const blocked = join(tempDir(), 'not-a-directory')
    writeFileSync(blocked, 'occupied')
    const { ctx } = answeringCtx()
    const warning = silentLog()
    const gate = createPersistentConfirmation({
      confirmation: createConfirmationGate({ ctx }), dir: blocked, log: warning,
    })
    const result = await gate.request({ sessionId: SESSION, stage: STAGE })
    assert.equal(result.state, 'confirmed')
    assert.equal(gate.isConfirmed(SESSION, STAGE), true)
    assert.equal(gate.requireConfirmed(exec, STAGE), undefined)
    assert.ok(warning.warnings.some(w => /write failed/.test(w)))
  })

  await checkAsync('落盘失败不影响 stage 内存判定', async () => {
    const blocked = join(tempDir(), 'not-a-directory')
    writeFileSync(blocked, 'occupied')
    const gate = createPersistentStageMachine({
      stages: createStageMachine({
        stages: [{ id: STAGE, title: '定标', requiresConfirmation: false }],
      }),
      dir: blocked,
      log: silentLog(),
    })
    assert.equal(gate.enter(SESSION, STAGE).entered, true)
    assert.equal(gate.current(SESSION), STAGE)
  })

  await checkAsync('原 Map 仍是权威：读不回写内存', async () => {
    const dir = tempDir()
    const { ctx } = answeringCtx()
    const gate = createPersistentConfirmation({
      confirmation: createConfirmationGate({ ctx }), dir, log: silentLog(),
    })
    await gate.request({ sessionId: SESSION, stage: STAGE })
    // Forge a higher attempt with a confirmed state; the gate must ignore it.
    writeFileSync(join(dir, `${SESSION}.jsonl`), JSON.stringify({
      attempt: 99, session: SESSION, stage: 'forged', state: 'confirmed', confirmed: true, ts: new Date().toISOString(), reason: '',
    }) + '\n', { flag: 'a' })
    assert.equal(gate.isConfirmed(SESSION, 'forged'), false)
    assert.equal(gate.isConfirmed(SESSION, STAGE), true)
    assert.equal(lines(join(dir, `${SESSION}.jsonl`)).length, 2)
  })
}

for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
console.log(`\ntelemetry: ${passed} checks passed`)
