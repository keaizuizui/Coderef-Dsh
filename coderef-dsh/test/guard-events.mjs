/**
 * 守卫判定事件 `guard_decision`（6.7.8，补 6.6.41 悬空项「事件日志覆盖守卫判定」）：
 *
 * 钉住：
 *   - guard-event：fingerprintArgs 与键顺序无关、不同参数不同指纹、循环/Proxy 参数 → ''（不抛）；
 *     buildGuardDecisionEvent 只带安全字段（decision/ruleId/tool/argsSha1），不带原文/路径/理由；
 *   - replay：合法 guard_decision → checked++、mismatched=0；畸形（decision 非法 / deny 缺 ruleId /
 *     allow 带 ruleId / argsSha1 非 40 位 hex）→ skipped；不伪造 diff；
 *   - 真实接线：经插件 guarded() 触发一次守卫拒绝（写 mcp_server 路径）→ 事件日志出现
 *     guard_decision（decision=deny、ruleId=L0-0001、tool=write、argsSha1=40 位 sha1），
 *     事件文件里不含用户写入的原文/路径/拒绝理由；放行不落事件；守卫抛错 → decision=error；
 *     CLI `scripts/replay-events.mjs --json` 正常退出 0、checked>0。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'
import { buildGuardDecisionEvent, fingerprintArgs } from '../src/guards/guard-event.js'
import { listEventFiles, readEventFiles } from '../src/replay/event-log.js'
import { replayEvents } from '../src/replay/replay.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'replay-events.mjs')
const tempDirs = []
const makeTemp = prefix => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
process.on('exit', () => { for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 已删 */ } } })

console.log('\n# 1. guard-event（指纹与事件形状）')

await check('fingerprintArgs：键顺序无关、值变则变；循环/Proxy 参数 → 空串不抛', () => {
  const a = fingerprintArgs({ file_path: 'a.js', content: 'x' })
  const b = fingerprintArgs({ content: 'x', file_path: 'a.js' })
  assert.match(a, /^[0-9a-f]{40}$/)
  assert.equal(a, b, '对象键顺序不同但参数相同 → 同一指纹')
  assert.notEqual(a, fingerprintArgs({ file_path: 'a.js', content: 'y' }))
  assert.equal(fingerprintArgs(undefined), '')
  const cyclic = { x: 1 }
  cyclic.self = cyclic
  assert.equal(fingerprintArgs(cyclic), '', '循环引用不抛 → 空串')
  const proxy = new Proxy({}, { get() { throw new Error('boom') }, ownKeys() { throw new Error('boom') } })
  assert.equal(fingerprintArgs(proxy), '', 'Proxy 抛错不抛 → 空串')
  assert.doesNotThrow(() => buildGuardDecisionEvent({ decision: 'deny', ruleId: 'X', tool: 't', args: proxy }))
})

await check('buildGuardDecisionEvent：只含安全字段；deny/error 必有 ruleId，allow 强制空 ruleId', () => {
  const evt = buildGuardDecisionEvent({ decision: 'deny', ruleId: 'L0-0001', tool: 'write', args: { content: 'SECRET-BODY' }, session: 's1' })
  assert.deepEqual(Object.keys(evt).sort(), ['kind', 'payload', 'session'])
  assert.equal(evt.kind, 'guard_decision')
  assert.deepEqual(Object.keys(evt.payload).sort(), ['argsSha1', 'decision', 'ruleId', 'tool'])
  assert.equal(JSON.stringify(evt).includes('SECRET-BODY'), false, '参数原文不进事件')
  assert.match(evt.payload.argsSha1, /^[0-9a-f]{40}$/)
  assert.equal(buildGuardDecisionEvent({ decision: 'deny', tool: 'x' }).payload.ruleId, 'GUARD')
  assert.equal(buildGuardDecisionEvent({ decision: 'error', tool: 'x' }).payload.ruleId, 'GUARD-ERROR')
  assert.equal(buildGuardDecisionEvent({ decision: 'allow', ruleId: 'IGNORED', tool: 'x' }).payload.ruleId, '')
  assert.equal(buildGuardDecisionEvent({}).session, 'global')
})

console.log('\n# 2. replay：只做结构自洽校验')

const GOOD = { kind: 'guard_decision', session: 's1', payload: { decision: 'deny', ruleId: 'L0-0001', tool: 'write', argsSha1: 'a'.repeat(40) } }

await check('合法 guard_decision → checked=1、skipped=0、mismatched=0', () => {
  const r = replayEvents([GOOD])
  assert.equal(r.checked, 1)
  assert.equal(r.skipped, 0)
  assert.equal(r.mismatched, 0)
  assert.deepEqual(r.diffs, [])
  // allow / error 同样结构合法；argsSha1 允许空串（参数不可取指纹）
  const r2 = replayEvents([
    { kind: 'guard_decision', payload: { decision: 'allow', ruleId: '', tool: 'read', argsSha1: '' } },
    { kind: 'guard_decision', payload: { decision: 'error', ruleId: 'GUARD-ERROR', tool: 'bash', argsSha1: '' } },
  ])
  assert.equal(r2.checked, 2)
  assert.equal(r2.mismatched, 0)
})

await check('畸形 guard_decision → skipped（不计 checked、不计 mismatched）', () => {
  const bad = [
    { kind: 'guard_decision' },
    { kind: 'guard_decision', payload: null },
    { kind: 'guard_decision', payload: { decision: 'maybe', ruleId: 'X', tool: 't', argsSha1: '' } },
    { kind: 'guard_decision', payload: { decision: 'deny', ruleId: '', tool: 't', argsSha1: '' } },
    { kind: 'guard_decision', payload: { decision: 'deny', tool: 't', argsSha1: '' } },
    { kind: 'guard_decision', payload: { decision: 'deny', ruleId: 'X', tool: 42, argsSha1: '' } },
    { kind: 'guard_decision', payload: { decision: 'deny', ruleId: 'X', tool: 't', argsSha1: 'not-a-sha' } },
    { kind: 'guard_decision', payload: { decision: 'deny', ruleId: 'X', tool: 't' } },
    { kind: 'guard_decision', payload: { decision: 'allow', ruleId: 'SHOULD-BE-EMPTY', tool: 't', argsSha1: '' } },
  ]
  const r = replayEvents(bad)
  assert.equal(r.checked, 0)
  assert.equal(r.skipped, bad.length)
  assert.equal(r.mismatched, 0, '无法重算的判定不伪造 diff')
})

console.log('\n# 3. 真实接线：守卫拒绝 → guard_decision 事件')

const fakeContext = () => {
  const guards = []
  return {
    tools: { guard: fn => { guards.push(fn) }, register: () => {} },
    on: () => {},
    effect: () => {},
    logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    guards,
  }
}

const boot = async () => {
  const root = makeTemp('coderef-guard-events-')
  const ctx = fakeContext()
  await apply(ctx, {
    projectRoot: root,
    intentDir: join(ROOT, 'intent'), // L0-0001 forbids **/*mcp_server*
    kernel: false,
    dream: false,
    auditTool: false,
    metricsTool: false,
    metricsSnapshotTool: false,
  })
  return { root, ctx }
}

const readEvents = root => {
  const files = listEventFiles(join(root, '.coderef', 'dsh', 'events'))
  const { events } = readEventFiles(files)
  return { files, events }
}

await check('写 mcp_server 被意图守卫拒绝 → 事件日志出现 guard_decision（安全字段齐全、无原文/路径）', async () => {
  const { root, ctx } = await boot()
  const intentGuard = ctx.guards[1]
  const secret = 'SUPER-SECRET-USER-BODY-7f3a'
  const target = join(root, 'src', 'mcp_server.js')
  const reason = intentGuard({
    name: 'write',
    arguments: { file_path: target, content: secret },
    agent: { session: { id: 's-guard-evt' } },
  })
  assert.equal(typeof reason, 'string', '必须被拒绝')
  const { events } = readEvents(root)
  const gd = events.filter(e => e.kind === 'guard_decision')
  assert.equal(gd.length, 1, '一次拒绝写一条 guard_decision')
  const evt = gd[0]
  assert.equal(evt.payload.decision, 'deny')
  assert.equal(evt.payload.ruleId, 'L0-0001')
  assert.equal(evt.payload.tool, 'write')
  assert.match(evt.payload.argsSha1, /^[0-9a-f]{40}$/)
  assert.deepEqual(Object.keys(evt.payload).sort(), ['argsSha1', 'decision', 'ruleId', 'tool'], '只落安全字段')
  const raw = JSON.stringify(events)
  assert.equal(raw.includes(secret), false, '不得落参数/文件内容原文')
  assert.equal(raw.includes('mcp_server'), false, '不得落文件路径')
  assert.equal(raw.includes('守卫拒绝'), false, '不得落拒绝理由全文（可能含用户 quote）')
  // 回放：checked ≥ 1（含 guard_decision）、零漂移
  const r = replayEvents(events)
  assert.ok(r.checked >= 1)
  assert.equal(r.mismatched, 0)
  // CLI 同一结论
  const cli = spawnSync(process.execPath, [SCRIPT, root, '--json'], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  const parsed = JSON.parse(cli.stdout)
  assert.ok(parsed.checked >= 1)
  assert.equal(parsed.mismatched, 0)
})

await check('守卫放行不落事件（不打爆日志）；守卫抛错 → decision=error（fail-open 仍放行）', async () => {
  const { root, ctx } = await boot()
  const intentAssetGuard = ctx.guards[0]
  const shellGuard = ctx.guards[4]
  // 放行：读 README 之类不触发任何规则
  assert.equal(intentAssetGuard({ name: 'read', arguments: { file_path: 'README.md' }, agent: { session: { id: 's-allow' } } }), undefined)
  assert.equal(readEvents(root).events.filter(e => e.kind === 'guard_decision').length, 0, '放行不写事件')
  // 抛错：Proxy 参数让 shell guard 判定读 command 时抛错 → guarded() fail-open 但记 error 事件
  const proxyArgs = new Proxy({}, { get() { throw new Error('proxy exploded') } })
  const reason = shellGuard({ name: 'bash', arguments: proxyArgs, agent: { session: { id: 's-err' } } })
  assert.equal(reason, undefined, 'guarded() fail-open 语义不变')
  const gd = readEvents(root).events.filter(e => e.kind === 'guard_decision')
  assert.equal(gd.length, 1)
  assert.equal(gd[0].payload.decision, 'error')
  assert.equal(gd[0].payload.ruleId, 'GUARD-ERROR')
  assert.equal(gd[0].payload.tool, 'bash')
  assert.equal(gd[0].payload.argsSha1, '', '取不到指纹时如实空串')
  assert.equal(replayEvents(readEvents(root).events).mismatched, 0)
  assert.equal(replayEvents(readEvents(root).events).checked, 1)
})

console.log(`\n${passed} checks passed`)
