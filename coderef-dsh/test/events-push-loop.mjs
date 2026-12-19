/**
 * 推送闭环的两个新接缝：事件出口 + 触发入口（实验性质）。
 *
 * 钉住四件事：
 *   1. 事件落盘字段固定 `{ts, seq, type, id, payload}`，seq 跨实例续号；
 *   2. webhook 投递：配了才发，失败只 warn 且不回显地址；
 *   3. 触发卡：合法 → 执行 / 移 done / 出事件；坏卡与重复 id → 不执行、移 failed；
 *   4. 动作映射：audit/governance/dream/recover 各自调对内核工具、发出对应事件。
 *
 * 全部用本机临时目录与假 backend，不碰真内核、不碰网络。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { EVENTS_FILE, createEventBus } from '../src/events/bus.js'
import { apply } from '../src/index.js'
import { createTriggerActions } from '../src/resident/trigger-actions.js'
import { createTriggerWatch } from '../src/resident/trigger-watch.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const temp = () => mkdtempSync(join(tmpdir(), 'coderef-events-'))
const readLines = file => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))

/** 最小 Cordis 替身（与 test/guard-behavior.mjs 同形）。 */
function fakeContext() {
  return {
    tools: { guard: () => {}, register: () => {} },
    on: () => {},
    effect: () => {},
    logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
  }
}

console.log('\n# 事件出口')

await check('落盘字段固定，seq 单调；新实例续号', () => {
  const dir = temp()
  const bus = createEventBus({ dir, log: { warn() {} } })
  const first = bus.emit('resident.ready', { version: '6.5.3' })
  const second = bus.emit('audit.finished', { ok: true })
  assert.equal(first.seq, 1)
  assert.equal(second.seq, 2)
  const lines = readLines(join(dir, EVENTS_FILE))
  assert.deepEqual(Object.keys(lines[0]), ['ts', 'seq', 'type', 'id', 'payload'])
  assert.equal(lines[0].type, 'resident.ready')
  assert.equal(lines[1].payload.ok, true)
  assert.ok(lines.every(line => typeof line.id === 'string' && line.id.length > 0))
  // 新实例必须从 3 开始，否则外部按 seq 排序会错。
  const resumed = createEventBus({ dir, log: { warn() {} } })
  assert.equal(resumed.emit('trigger.accepted', {}).seq, 3)
})

await check('坏事件与写盘失败都不抛：只返回 null / warn 一行', () => {
  const dir = temp()
  const bus = createEventBus({ dir, log: { warn() {} } })
  assert.equal(bus.emit('', {}), null)
  // 把事件文件变成目录，appendFileSync 必然失败；emit 不许抛。
  const blocked = temp()
  mkdirSync(join(blocked, EVENTS_FILE), { recursive: true })
  const warnings = []
  const broken = createEventBus({ dir: blocked, log: { warn: line => warnings.push(line) } })
  assert.doesNotThrow(() => broken.emit('audit.finished', {}))
  assert.equal(warnings.length, 1)
})

await check('webhook 配了才发；失败 warn 不回显地址', async () => {
  const received = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      received.push(JSON.parse(raw))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const dir = temp()
  const bus = createEventBus({ dir, webhook: `http://127.0.0.1:${port}/hook?token=abc`, log: { warn() {} } })
  bus.emit('audit.finished', { ok: true })
  await bus.flush()
  assert.equal(received.length, 1)
  assert.equal(received[0].type, 'audit.finished')
  assert.equal(bus.status().delivered, 1)
  await new Promise(resolve => server.close(resolve))

  // 端口关掉后投递失败：warn 里不许出现地址（它带 token）。
  const warnings = []
  const offline = createEventBus({
    dir: temp(),
    webhook: 'http://127.0.0.1:1/hook?token=secret-token',
    log: { warn: line => warnings.push(line) },
  })
  offline.emit('audit.finished', { ok: true })
  await offline.flush()
  assert.equal(offline.status().failed, 1)
  assert.equal(warnings.length, 1)
  assert.ok(!warnings[0].includes('secret-token'), 'warn 里不能回显 webhook 明文')
  assert.ok(!warnings[0].includes('127.0.0.1'), 'warn 里不能回显地址')
})

console.log('\n# 触发入口')

await check('合法卡执行一次、移 done、出 accepted/done 事件', async () => {
  const dir = temp()
  const events = []
  const calls = []
  const watch = createTriggerWatch({
    dir,
    emit: (type, payload) => events.push({ type, payload }),
    run: async task => { calls.push(task); return { ok: true } },
    log: { debug() {}, warn() {} },
  })
  writeFileSync(join(dir, 't1.json'), JSON.stringify({ id: 't1', action: 'audit', params: { strategy: 'auto' } }))
  const result = await watch.scanOnce()
  assert.equal(result.scanned, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 't1')
  assert.ok(!existsSync(join(dir, 't1.json')))
  assert.ok(existsSync(join(dir, 'done', 't1.json')))
  assert.deepEqual(events.map(item => item.type), ['trigger.accepted', 'trigger.done'])
  assert.equal(events[1].payload.durationMs >= 0, true)
})

await check('重复 id 不执行第二次；坏 JSON / 未知 action 进 failed 并出 trigger.failed', async () => {
  const dir = temp()
  const events = []
  let runs = 0
  const watch = createTriggerWatch({
    dir,
    emit: (type, payload) => events.push({ type, payload }),
    run: async () => { runs += 1; return {} },
    log: { debug() {}, warn() {} },
  })
  writeFileSync(join(dir, 't1.json'), JSON.stringify({ id: 'dup', action: 'audit' }))
  await watch.scanOnce()
  writeFileSync(join(dir, 't2.json'), JSON.stringify({ id: 'dup', action: 'audit' }))
  await watch.scanOnce()
  assert.equal(runs, 1, '同一 id 只能跑一次')
  assert.ok(existsSync(join(dir, 'failed', 't2.json')))

  writeFileSync(join(dir, 't3.json'), '{bad json')
  writeFileSync(join(dir, 't4.json'), JSON.stringify({ id: 't4', action: 'deploy' }))
  writeFileSync(join(dir, 't5.json'), JSON.stringify({ action: 'audit' }))
  await watch.scanOnce()
  assert.equal(runs, 1)
  const failedNames = readdirSync(join(dir, 'failed')).sort()
  assert.deepEqual(failedNames, ['t2.json', 't3.json', 't4.json', 't5.json'])
  assert.equal(events.filter(item => item.type === 'trigger.failed').length, 4)
})

await check('动作失败也移 failed，并把原因写进事件', async () => {
  const dir = temp()
  const events = []
  const watch = createTriggerWatch({
    dir,
    emit: (type, payload) => events.push({ type, payload }),
    run: async () => { throw new Error('内核不可用') },
    log: { debug() {}, warn() {} },
  })
  writeFileSync(join(dir, 'x.json'), JSON.stringify({ id: 'x', action: 'dream' }))
  await watch.scanOnce()
  assert.ok(existsSync(join(dir, 'failed', 'x.json')))
  const failed = events.find(item => item.type === 'trigger.failed')
  assert.match(failed.payload.reason, /内核不可用/)
})

console.log('\n# 动作映射')

const fakeBackend = answers => {
  const calls = []
  return {
    calls,
    available: true,
    async start() { return true },
    async call(name, args) {
      calls.push({ name, args })
      const answer = answers[name]
      if (answer === undefined) throw new Error(`没有为 ${name} 准备答案`)
      return typeof answer === 'function' ? answer(args) : answer
    },
  }
}

await check('audit → coderef_audit，同步跑，出 audit.finished', async () => {
  const backend = fakeBackend({
    coderef_audit: { status: 'ok', scan_ts: '2026-12-19 10:00:00', summary: { findings: 7, high: 2 } },
  })
  const events = []
  const run = createTriggerActions({
    backend,
    projectRoot: '/proj',
    log: { info() {} },
    emit: (type, payload) => events.push({ type, payload }),
  })
  const summary = await run({ id: 'a', action: 'audit', params: {} })
  assert.equal(backend.calls[0].name, 'coderef_audit')
  assert.equal(backend.calls[0].args.background, false)
  assert.equal(summary.findings, 7)
  assert.equal(events[0].type, 'audit.finished')
  assert.equal(events[0].payload.source, 'trigger')
})

await check('governance → 读 open 视图；有在途才发 pending', async () => {
  const backend = fakeBackend({
    coderef_gov_issues: { ok: true, view: 'open', count: 3, status_counts: { Detected: 3 }, issues: [] },
  })
  const events = []
  const run = createTriggerActions({ backend, projectRoot: '/proj', emit: (t, p) => events.push({ type: t, payload: p }) })
  const summary = await run({ id: 'g', action: 'governance', params: {} })
  assert.equal(summary.open, 3)
  assert.equal(events[0].type, 'governance.pending')
  assert.equal(events[0].payload.open, 3)

  const empty = fakeBackend({
    coderef_gov_issues: { ok: true, view: 'open', count: 0, status_counts: { Detected: 0 }, issues: [] },
  })
  const none = []
  const runEmpty = createTriggerActions({ backend: empty, projectRoot: '/proj', emit: (t, p) => none.push({ type: t, payload: p }) })
  await runEmpty({ id: 'g2', action: 'governance', params: {} })
  assert.equal(none.length, 0, '0 件不是 pending')
})

await check('dream → 默认 false_memory_check；recover → operation_memory', async () => {
  const backend = fakeBackend({
    coderef_dream: { status: 'ok', notes: { added: 2, verified: 1, rejected: 0 } },
    coderef_operation_memory: { status: 'ok', env_tools: [{ name: 'git' }] },
  })
  const events = []
  const run = createTriggerActions({ backend, projectRoot: '/proj', emit: (t, p) => events.push({ type: t, payload: p }) })
  await run({ id: 'd', action: 'dream', params: {} })
  assert.equal(backend.calls[0].args.job, 'false_memory_check')
  assert.equal(events[0].type, 'dream.finished')
  await run({ id: 'r', action: 'recover', params: {} })
  assert.equal(backend.calls[1].name, 'coderef_operation_memory')
  assert.equal(events[1].type, 'recover.finished')
  assert.equal(events[1].payload.items, 1)
  await assert.rejects(() => run({ id: 'z', action: 'deploy', params: {} }), /未知动作/)
})

console.log('\n# 默认关闭')

await check('不设环境变量时：不建事件文件、不轮询触发、不发事件', async () => {
  const root = temp()
  const saved = {
    events: process.env.CODEREF_EVENTS,
    hook: process.env.CODEREF_EVENT_WEBHOOK,
    triggers: process.env.CODEREF_TRIGGERS,
  }
  delete process.env.CODEREF_EVENTS
  delete process.env.CODEREF_EVENT_WEBHOOK
  delete process.env.CODEREF_TRIGGERS
  try {
    // kernel:false 让它离线；这条检查只看「默认不启动任何新出口」。
    await apply(fakeContext(), { projectRoot: root, kernel: false })
    assert.equal(existsSync(join(root, '.coderef', 'dsh', 'events.jsonl')), false)
    assert.equal(existsSync(join(root, '.coderef', 'dsh', 'triggers')), false)
  } finally {
    if (saved.events !== undefined) process.env.CODEREF_EVENTS = saved.events
    if (saved.hook !== undefined) process.env.CODEREF_EVENT_WEBHOOK = saved.hook
    if (saved.triggers !== undefined) process.env.CODEREF_TRIGGERS = saved.triggers
  }
})

console.log(`\n${passed} checks passed`)
