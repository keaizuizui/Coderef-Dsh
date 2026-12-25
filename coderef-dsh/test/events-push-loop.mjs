/**
 * 推送闭环的四个新接缝：事件出口、触发入口、HTTP 端点、持久去重。
 *
 * 钉住的事（与 6.6.0 契约一一对应）：
 *   1. 事件落盘字段固定，`correlation_id` 全带，`trigger.*` 带 trigger_id，
 *      `audit.finished` 带 run_id；seq 跨实例续号；
 *   2. webhook 签名：HMAC-SHA256 over 原始 body，头 `X-CodeRef-Signature`；
 *      未配 secret 拒绝投递，`INSECURE=1` 才放行；
 *   3. 投递失败按退避重试，最多 5 次后进死信，主流程从不阻塞；
 *   4. 触发卡：签名、state.json 持久去重、串行队列上限、HTTP Bearer 鉴权；
 *   5. 默认关闭：不设环境变量时既不建事件文件也不轮询触发。
 *
 * 全部用本机临时目录、假 backend 与本地 HTTP 服务，不碰真内核、不碰外网。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { EVENTS_FILE, createEventBus, signPayload } from '../src/events/bus.js'
import { apply } from '../src/index.js'
import { createTriggerActions } from '../src/resident/trigger-actions.js'
import { createTriggerHttp } from '../src/resident/trigger-http.js'
import { STATE_FILE, createTriggerWatch, signCard } from '../src/resident/trigger-watch.js'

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

/** 等一个条件成立；超时就抛，避免用例挂死。 */
async function waitFor(fn, { timeoutMs = 3_000, stepMs = 20 } = {}) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await fn()) return
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  throw new Error('waitFor 超时')
}

/** 起一个本地 webhook 接收器；handler 返回 false 表示这次故意失败。 */
async function hookServer(handler) {
  const received = []
  const server = createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      received.push({ raw, headers: req.headers, body: JSON.parse(raw) })
      const ok = handler === undefined ? true : handler(received.length, raw)
      res.writeHead(ok ? 200 : 500, { 'content-type': 'application/json' })
      res.end(ok ? '{"ok":true}' : '{"ok":false}')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    received,
    url: `http://127.0.0.1:${server.address().port}/events`,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(resolve)
    }),
  }
}

console.log('\n# 事件出口')

await check('落盘字段固定；correlation_id 全带，trigger_id / run_id 各就各位', () => {
  const dir = temp()
  const bus = createEventBus({ dir, log: { warn() {} } })
  const accepted = bus.emit('trigger.accepted', { action: 'audit' }, { correlation_id: 'trig-1', trigger_id: 'trig-1' })
  const audit = bus.emit('audit.finished', { ok: true }, { correlation_id: 'trig-1', run_id: 'run-1' })
  assert.deepEqual(Object.keys(accepted), ['ts', 'seq', 'type', 'id', 'correlation_id', 'payload', 'trigger_id'])
  assert.equal(accepted.trigger_id, 'trig-1')
  assert.equal(accepted.correlation_id, 'trig-1')
  assert.equal(audit.run_id, 'run-1')
  assert.equal(audit.correlation_id, 'trig-1')
  const lines = readLines(join(dir, EVENTS_FILE))
  assert.deepEqual(lines.map(line => line.seq), [1, 2])
  assert.ok(lines.every(line => typeof line.correlation_id === 'string' && line.correlation_id.length > 0))
})

await check('seq 跨实例续号；坏事件与写盘失败都不抛', () => {
  const dir = temp()
  const first = createEventBus({ dir, log: { warn() {} } })
  first.emit('resident.ready', {})
  assert.equal(createEventBus({ dir, log: { warn() {} } }).emit('trigger.accepted', {}).seq, 2)

  const bad = createEventBus({ dir, log: { warn() {} } })
  assert.equal(bad.emit('', {}), null)

  const blocked = temp()
  mkdirSync(join(blocked, EVENTS_FILE), { recursive: true })
  const warnings = []
  const broken = createEventBus({ dir: blocked, log: { warn: line => warnings.push(line) } })
  assert.doesNotThrow(() => broken.emit('audit.finished', {}))
  assert.equal(warnings.length, 1)
})

await check('未配 secret 时拒绝投递（只落盘），warn 一次且不回显地址', async () => {
  const server = await hookServer()
  const warnings = []
  const bus = createEventBus({ dir: temp(), webhook: `${server.url}?token=secret-token`, log: { warn: line => warnings.push(line) } })
  bus.emit('audit.finished', {})
  bus.emit('audit.finished', {})
  await bus.flush()
  assert.equal(server.received.length, 0, '没有密钥时不允许投递')
  assert.equal(bus.status().webhook, 'rejected')
  assert.equal(bus.status().refused, 2)
  assert.equal(warnings.length, 1, '只提醒一次，不刷屏')
  assert.ok(!warnings[0].includes('secret-token'))
  await server.close()
})

await check('INSECURE=1 才允许无签名投递', async () => {
  const server = await hookServer()
  const bus = createEventBus({ dir: temp(), webhook: server.url, insecure: true, log: { warn() {} } })
  bus.emit('audit.finished', { ok: true })
  await bus.flush()
  assert.equal(server.received.length, 1)
  assert.equal(server.received[0].headers['x-coderef-signature'], undefined)
  assert.equal(bus.status().webhook, 'insecure')
  await server.close()
})

await check('签名投递：HMAC 覆盖原始 body，消费方可按字节验签', async () => {
  const server = await hookServer()
  const secret = 'unit-secret'
  const bus = createEventBus({ dir: temp(), webhook: server.url, secret, log: { warn() {} } })
  bus.emit('governance.pending', { open: 2 }, { correlation_id: 'trig-9' })
  await bus.flush()
  assert.equal(server.received.length, 1)
  const { raw, headers, body } = server.received[0]
  assert.equal(headers['x-coderef-signature'], signPayload(secret, raw))
  assert.equal(body.type, 'governance.pending')
  assert.equal(body.correlation_id, 'trig-9')
  assert.equal(bus.status().webhook, 'signed')
  await server.close()
})

await check('投递失败按退避重试，恢复后补投成功', async () => {
  // 前两次 500，第三次 200。
  const server = await hookServer(count => count >= 3)
  const bus = createEventBus({
    dir: temp(),
    webhook: server.url,
    secret: 'k',
    backoffMs: [10],
    log: { warn() {} },
  })
  bus.emit('audit.finished', { ok: true })
  await bus.flush()
  assert.equal(bus.status().failed, 1)
  assert.equal(bus.status().pending, 1)
  await waitFor(() => bus.status().delivered === 1)
  assert.equal(bus.status().pending, 0)
  assert.ok(bus.status().retried >= 1)
  assert.equal(server.received.length, 3)
  bus.close()
  await server.close()
})

await check('超过重试上限进死信，不再重投', async () => {
  const server = await hookServer(() => false)
  const dir = temp()
  const bus = createEventBus({ dir, webhook: server.url, secret: 'k', backoffMs: [10], log: { warn() {} } })
  bus.emit('audit.finished', { ok: true }, { correlation_id: 'dead-1' })
  await bus.flush()
  await waitFor(() => bus.status().dead === 1)
  assert.equal(bus.status().pending, 0)
  const deadFiles = readdirSync(join(dir, 'events', 'dead'))
  assert.equal(deadFiles.length, 1)
  const dead = JSON.parse(readFileSync(join(dir, 'events', 'dead', deadFiles[0]), 'utf8'))
  assert.equal(dead.entry.correlation_id, 'dead-1')
  assert.ok(dead.attempts >= 1)
  bus.close()
  await server.close()
})

console.log('\n# 触发入口')

await check('合法卡执行一次、移 done、事件带 correlation_id 与 trigger_id', async () => {
  const dir = temp()
  const events = []
  const calls = []
  const watch = createTriggerWatch({
    dir,
    emit: (type, payload, meta) => events.push({ type, payload, meta }),
    run: async task => { calls.push(task); return { ok: true } },
    log: { debug() {}, warn() {} },
  })
  writeFileSync(join(dir, 't1.json'), JSON.stringify({ id: 't1', action: 'audit', params: { strategy: 'auto' } }))
  const result = await watch.scanOnce()
  assert.equal(result.scanned, 1)
  await waitFor(() => calls.length === 1)
  assert.equal(calls[0].correlation_id, 't1')
  assert.ok(!existsSync(join(dir, 't1.json')))
  assert.ok(existsSync(join(dir, 'done', 't1.json')))
  const types = events.map(item => item.type)
  assert.deepEqual(types, ['trigger.accepted', 'trigger.done'])
  assert.equal(events[0].meta.correlation_id, 't1')
  assert.equal(events[0].meta.trigger_id, 't1')
  const state = JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8'))
  assert.equal(state.ids.t1.status, 'done')
})

await check('state.json 持久去重：换一个实例也不重跑同一 id', async () => {
  const dir = temp()
  let runs = 0
  const watchA = createTriggerWatch({
    dir,
    emit: () => {},
    run: async () => { runs += 1; return {} },
    log: { debug() {}, warn() {} },
  })
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ id: 'same-id', action: 'audit' }))
  await watchA.scanOnce()
  await waitFor(() => runs === 1)

  // 模拟进程重启：新实例只读 state.json，不看 done/ 的文件名。
  const eventsB = []
  const watchB = createTriggerWatch({
    dir,
    emit: (type, payload) => eventsB.push({ type, payload }),
    run: async () => { runs += 1; return {} },
    log: { debug() {}, warn() {} },
  })
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ id: 'same-id', action: 'audit' }))
  await watchB.scanOnce()
  await waitFor(() => eventsB.some(item => item.type === 'trigger.rejected'))
  assert.equal(runs, 1, '持久去重后不能再执行')
  assert.ok(existsSync(join(dir, 'failed', 'b.json')))
})

await check('执行中的卡不会被下一拍误判为重复 id', async () => {
  const dir = temp()
  const events = []
  let runs = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const watch = createTriggerWatch({
    dir,
    emit: (type, payload) => events.push({ type, payload }),
    run: async () => { runs += 1; await gate; return {} },
    log: { debug() {}, warn() {} },
  })
  writeFileSync(join(dir, 'slow.json'), JSON.stringify({ id: 'slow', action: 'audit' }))
  await watch.scanOnce()
  await waitFor(() => runs === 1)
  // 长审计跑着的时候，轮询会一拍拍继续；这张卡还没完成，文件也还在原地。
  await watch.scanOnce()
  assert.equal(events.filter(item => item.type === 'trigger.rejected').length, 0)
  assert.ok(existsSync(join(dir, 'slow.json')), '执行中的卡不能被移走')
  release()
  await waitFor(() => existsSync(join(dir, 'done', 'slow.json')))
  assert.equal(watch.status().failed, 0)
})

await check('签名卡：非法签名记 trigger.rejected、不执行、不进去重表', async () => {
  const dir = temp()
  const events = []
  let runs = 0
  const watch = createTriggerWatch({
    dir,
    secret: 'card-secret',
    emit: (type, payload) => events.push({ type, payload }),
    run: async () => { runs += 1; return {} },
    log: { debug() {}, warn() {} },
  })
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ id: 'bad', action: 'audit' }))
  await watch.scanOnce()
  await waitFor(() => events.some(item => item.type === 'trigger.rejected'))
  assert.equal(runs, 0)
  assert.ok(existsSync(join(dir, 'failed', 'bad.json')))
  const state = existsSync(join(dir, STATE_FILE))
    ? JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8'))
    : { ids: {} }
  assert.equal(state.ids.bad, undefined, '被伪造的 id 不能占掉真 id')

  const card = { id: 'good', action: 'audit', params: {} }
  card.signature = signCard('card-secret', card)
  writeFileSync(join(dir, 'good.json'), JSON.stringify(card))
  await watch.scanOnce()
  await waitFor(() => runs === 1)
})

await check('串行队列：并发 1、排队上限生效，超限记 trigger.rejected', async () => {
  const dir = temp()
  const events = []
  let running = 0
  let peak = 0
  const release = []
  const watch = createTriggerWatch({
    dir,
    maxQueue: 1,
    emit: (type, payload) => events.push({ type, payload }),
    run: async () => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise(resolve => release.push(resolve))
      running -= 1
      return {}
    },
    log: { debug() {}, warn() {} },
  })
  const first = watch.submit({ id: 'q1', action: 'audit' }, { source: 'call' })
  const second = watch.submit({ id: 'q2', action: 'audit' }, { source: 'call' })
  const third = watch.submit({ id: 'q3', action: 'audit' }, { source: 'call' })
  assert.equal(first.code, 202)
  assert.equal(second.code, 202)
  assert.equal(third.code, 429)
  assert.equal(third.ok, false)
  await waitFor(() => events.some(item => item.type === 'trigger.rejected' && item.payload.trigger_id === 'q3'))
  await waitFor(() => release.length === 1)
  release.shift()()
  await waitFor(() => release.length === 1)
  release.shift()()
  await waitFor(() => watch.status().processed === 2)
  assert.equal(peak, 1, '并发必须恒为 1')
})

await check('同 id 重入：执行中再 submit 幂等不重跑，完成后再次 submit 记重复拒绝', async () => {
  const dir = temp()
  const events = []
  let calls = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const watch = createTriggerWatch({
    dir,
    emit: (type, payload) => events.push({ type, payload }),
    run: async () => { calls += 1; await gate; return {} },
    log: { debug() {}, warn() {} },
  })
  const first = watch.submit({ id: 'same', action: 'audit' }, { source: 'call' })
  assert.equal(first.code, 202)
  await waitFor(() => calls === 1)

  // 正在执行时同一 id 再来：幂等返回 duplicate，不再次入队、不记拒绝（同一张卡不是伪造）。
  const again = watch.submit({ id: 'same', action: 'audit' }, { source: 'call' })
  assert.equal(again.ok, true)
  assert.equal(again.code, 202)
  assert.equal(again.duplicate, true)
  assert.equal(events.filter(item => item.type === 'trigger.rejected').length, 0)
  assert.equal(calls, 1, '执行中的同 id 卡不能重入队')

  release()
  await waitFor(() => watch.status().processed === 1)

  // 已处理完再提交同一 id：仍不重跑，这次记一次「重复 id」拒绝。
  const after = watch.submit({ id: 'same', action: 'audit' }, { source: 'call' })
  assert.equal(after.ok, true)
  assert.equal(after.duplicate, true)
  const rejected = events.filter(item => item.type === 'trigger.rejected')
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].payload.trigger_id, 'same')
  assert.match(rejected[0].payload.reason, /重复 id/)
  assert.equal(calls, 1, '已处理过的 id 不得重跑')
})

await check('HTTP 端点：Bearer 鉴权、坏 JSON 400、合法 202', async () => {
  const dir = temp()
  const calls = []
  const watch = createTriggerWatch({
    dir,
    emit: () => {},
    run: async task => { calls.push(task); return {} },
    log: { debug() {}, warn() {} },
  })
  const port = 34000 + Math.floor(Math.random() * 1000)
  const http = createTriggerHttp({ watch, spec: `127.0.0.1:${port}`, token: 'tok-1', log: { info() {}, warn() {} } })
  const started = http.start()
  assert.equal(started.started, true)
  await new Promise(resolve => setTimeout(resolve, 30))
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${port}/trigger`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  })
  const noAuth = await post(JSON.stringify({ id: 'h1', action: 'audit' }))
  assert.equal(noAuth.status, 401)
  const badJson = await post('{bad', { authorization: 'Bearer tok-1' })
  assert.equal(badJson.status, 400)
  const badAction = await post(JSON.stringify({ id: 'h2', action: 'deploy' }), { authorization: 'Bearer tok-1' })
  assert.equal(badAction.status, 400)
  const good = await post(JSON.stringify({ id: 'h3', action: 'recover', params: {} }), { authorization: 'Bearer tok-1' })
  assert.equal(good.status, 202)
  await waitFor(() => calls.length === 1)
  assert.equal(calls[0].id, 'h3')
  http.close()
})

await check('HTTP 端点：地址不是 127.0.0.1 或缺 token 时不启动', () => {
  const watch = createTriggerWatch({ dir: temp(), emit: () => {}, run: async () => ({}), log: { debug() {}, warn() {} } })
  const noToken = createTriggerHttp({ watch, spec: '127.0.0.1:34567', token: '', log: { info() {}, warn() {} } })
  assert.equal(noToken.start().started, false)
  const wrongHost = createTriggerHttp({ watch, spec: '0.0.0.0:34567', token: 't', log: { info() {}, warn() {} } })
  assert.equal(wrongHost.start().started, false)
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

await check('audit → coderef_audit，出 audit.finished 并带 run_id', async () => {
  const backend = fakeBackend({
    coderef_audit: { status: 'ok', evidence: { scan_ts: '2026-12-19 10:00:00' }, summary: { findings: 7, high: 2 } },
  })
  const events = []
  const run = createTriggerActions({
    backend,
    projectRoot: '/proj',
    log: { info() {} },
    emit: (type, payload, meta) => events.push({ type, payload, meta }),
    newRunId: () => 'run-fixed',
  })
  const summary = await run({ id: 'a', action: 'audit', params: {}, correlation_id: 'a' })
  assert.equal(backend.calls[0].name, 'coderef_audit')
  assert.equal(backend.calls[0].args.background, false)
  assert.equal(summary.findings, 7)
  assert.equal(events[0].type, 'audit.finished')
  assert.equal(events[0].meta.run_id, 'run-fixed')
  assert.equal(events[0].meta.correlation_id, 'a')
})

await check('governance / dream / recover 各自发事件并带触发关联', async () => {
  const backend = fakeBackend({
    coderef_gov_issues: { ok: true, view: 'open', count: 3, status_counts: { Detected: 3 }, issues: [] },
    coderef_dream: { status: 'SKIP', reason: '没有可复核的笔记' },
    coderef_operation_memory: { status: 'ok', env_tools: [{ name: 'git' }] },
  })
  const events = []
  const run = createTriggerActions({
    backend,
    projectRoot: '/proj',
    emit: (type, payload, meta) => events.push({ type, payload, meta }),
  })
  await run({ id: 'g', action: 'governance', params: {}, correlation_id: 'g' })
  await run({ id: 'd', action: 'dream', params: {}, correlation_id: 'd' })
  await run({ id: 'r', action: 'recover', params: {}, correlation_id: 'r' })
  assert.deepEqual(events.map(item => item.type), ['governance.pending', 'dream.finished', 'recover.finished'])
  assert.equal(events[0].payload.source, 'trigger')
  assert.equal(events[0].meta.trigger_id, 'g')
  assert.equal(events[2].payload.items, 1)
  await assert.rejects(() => run({ id: 'z', action: 'deploy', params: {} }), /未知动作/)
})

console.log('\n# 默认关闭')

await check('不设环境变量时：不建事件文件、不轮询触发、不发事件', async () => {
  const root = temp()
  const saved = {
    events: process.env.CODEREF_EVENTS,
    hook: process.env.CODEREF_EVENT_WEBHOOK,
    triggers: process.env.CODEREF_TRIGGERS,
    http: process.env.CODEREF_TRIGGER_HTTP,
  }
  delete process.env.CODEREF_EVENTS
  delete process.env.CODEREF_EVENT_WEBHOOK
  delete process.env.CODEREF_TRIGGERS
  delete process.env.CODEREF_TRIGGER_HTTP
  try {
    // kernel:false 让它离线；这条检查只看「默认不启动任何新出口」。
    await apply(fakeContext(), { projectRoot: root, kernel: false })
    assert.equal(existsSync(join(root, '.coderef', 'dsh', 'events.jsonl')), false)
    assert.equal(existsSync(join(root, '.coderef', 'dsh', 'triggers')), false)
  } finally {
    if (saved.events !== undefined) process.env.CODEREF_EVENTS = saved.events
    if (saved.hook !== undefined) process.env.CODEREF_EVENT_WEBHOOK = saved.hook
    if (saved.triggers !== undefined) process.env.CODEREF_TRIGGERS = saved.triggers
    if (saved.http !== undefined) process.env.CODEREF_TRIGGER_HTTP = saved.http
  }
})

console.log(`\n${passed} checks passed`)
