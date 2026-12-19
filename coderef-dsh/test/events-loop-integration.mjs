/**
 * 集成测试：两轮推送闭环（真模块，假内核）。
 *
 * 链路与真宿主一致：
 *   触发卡 → trigger-watch（串行队列/持久去重）→ trigger-actions（假 backend 回审计与治理）
 *   → events/bus（落盘 + HMAC webhook）→ 消费者（验签、写下一张签名卡）→ 再触发。
 *
 * 不冒充「真跑」的部分：这里用的就是生产模块，只有内核后端是替身（只回答固定的
 * 审计计数与治理在途数，不参与判定）。真宿主复验见 artifacts/push-loop-6.6.0。
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEventBus, signPayload } from '../src/events/bus.js'
import { createTriggerActions } from '../src/resident/trigger-actions.js'
import { createTriggerWatch, signCard } from '../src/resident/trigger-watch.js'

const WEBHOOK_SECRET = 'integration-webhook-secret'
const CARD_SECRET = 'integration-card-secret'
const root = mkdtempSync(join(tmpdir(), 'coderef-loop-'))
const triggerDir = join(root, '.coderef', 'dsh', 'triggers')
mkdirSync(triggerDir, { recursive: true })

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

async function waitFor(fn, { timeoutMs = 5_000, stepMs = 20 } = {}) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await fn()) return
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  throw new Error('waitFor 超时')
}

/** 假内核：只回答两件固定事实。 */
function fakeBackend() {
  return {
    available: true,
    async start() { return true },
    async call(name) {
      if (name === 'coderef_audit') {
        return {
          status: 'completed',
          evidence: { scan_ts: '2026-12-19 10:00:00' },
          summary: { findings: 5, high: 1 },
          report_path: join(root, '.coderef', 'report', 'fake.md'),
        }
      }
      if (name === 'coderef_gov_issues') {
        return { ok: true, view: 'open', count: 1, status_counts: { Detected: 1 }, issues: [] }
      }
      throw new Error(`假内核不回答 ${name}`)
    },
  }
}

const events = []
let counter = 0
let rounds = 0
let resolveDone
const done = new Promise(resolve => { resolveDone = resolve })

function writeCard(action, params) {
  counter += 1
  const card = { id: `it-${action}-${counter}`, action, params }
  card.signature = signCard(CARD_SECRET, card)
  writeFileSync(join(triggerDir, `${card.id}.json`), `${JSON.stringify(card)}\n`, 'utf8')
  return card.id
}

const consumer = createServer((req, res) => {
  let raw = ''
  req.setEncoding('utf8')
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    // 先验签：消费者不接受未签名的事件。
    const expected = signPayload(WEBHOOK_SECRET, raw)
    if (expected !== req.headers['x-coderef-signature']) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"ok":false}')
      return
    }
    const event = JSON.parse(raw)
    events.push(event)
    if (event.type === 'audit.finished') {
      if (rounds < 2) writeCard('governance', { view: 'open' })
    } else if (event.type === 'governance.pending' && event.payload?.source === 'trigger') {
      rounds += 1
      if (rounds < 2) writeCard('audit', { strategy: 'auto' })
      else resolveDone()
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
})

await new Promise(resolve => consumer.listen(0, '127.0.0.1', resolve))
const port = consumer.address().port

const bus = createEventBus({
  dir: join(root, '.coderef', 'dsh'),
  webhook: `http://127.0.0.1:${port}/events`,
  secret: WEBHOOK_SECRET,
  log: { warn() {} },
})

const watch = createTriggerWatch({
  dir: triggerDir,
  secret: CARD_SECRET,
  intervalMs: 20,
  emit: (type, payload, meta) => bus.emit(type, payload, meta),
  run: createTriggerActions({
    backend: fakeBackend(),
    projectRoot: root,
    emit: (type, payload, meta) => bus.emit(type, payload, meta),
    newRunId: () => `run-${counter}`,
  }),
  log: { debug() {}, warn() {} },
})

const timeout = new Promise((_, reject) => {
  const timer = setTimeout(() => reject(new Error('两轮闭环超时')), 10_000)
  timer.unref?.()
})

try {
  console.log('\n# 两轮闭环')

  await check('触发 → 审计 → 事件 → 消费者 → 治理 → 事件 → 再触发，跑满两轮', async () => {
    watch.start()
    writeCard('audit', { strategy: 'auto' })
    await Promise.race([done, timeout])
    // governance.pending 到达时 trigger.done 还没发（它在 run 返回之后），等它补齐。
    await waitFor(() => events.filter(item => item.type === 'trigger.done').length === 4)
    await bus.flush()
    assert.equal(rounds, 2)

    const types = events.map(item => item.type)
    assert.equal(types.filter(type => type === 'audit.finished').length, 2)
    assert.equal(types.filter(type => type === 'governance.pending').length, 2)
    assert.equal(types.filter(type => type === 'trigger.accepted').length, 4)
    assert.equal(types.filter(type => type === 'trigger.done').length, 4)
    assert.equal(types.filter(type => type === 'trigger.failed').length, 0)
  })

  await check('关联 id：一次触发的所有事件能按 correlation_id 串起来', () => {
    const triggers = events.filter(item => item.type === 'trigger.accepted')
    for (const accepted of triggers) {
      const id = accepted.trigger_id
      const chain = events.filter(item => item.correlation_id === id)
      assert.ok(chain.length >= 3, `${id} 的链路事件不足：${chain.map(item => item.type).join(',')}`)
      assert.equal(chain[0].type, 'trigger.accepted')
      assert.equal(chain[chain.length - 1].type, 'trigger.done')
    }
    const audits = events.filter(item => item.type === 'audit.finished')
    assert.ok(audits.every(item => typeof item.run_id === 'string' && item.run_id.length > 0))
    assert.ok(events.every(item => typeof item.correlation_id === 'string' && item.correlation_id.length > 0))
  })

  await check('去重状态落盘，事件文件存在且队列已排空', () => {
    const state = JSON.parse(readFileSync(join(triggerDir, 'state.json'), 'utf8'))
    assert.equal(Object.values(state.ids).filter(item => item.status === 'done').length, 4)
    assert.ok(existsSync(join(root, '.coderef', 'dsh', 'events.jsonl')))
    const status = watch.status()
    assert.equal(status.processed, 4)
    assert.equal(status.failed, 0)
    assert.equal(status.queue, 0)
  })

  console.log(`\n${passed} checks passed`)
} finally {
  watch.close()
  bus.close()
  await new Promise(resolve => {
    consumer.closeAllConnections?.()
    consumer.close(resolve)
  })
}
