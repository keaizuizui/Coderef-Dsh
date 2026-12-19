#!/usr/bin/env node
/**
 * 实验/示例用事件消费者：验证「dsh 事件 → 外部消费者 → 触发运行中的 dsh → 执行 → 再出事件」。
 *
 * 它只做三件事：
 *   1. 在 127.0.0.1 起一个 HTTP 服务，接插件 POST 的事件（CODEREF_EVENT_WEBHOOK）；
 *      配了 CODEREF_EVENT_WEBHOOK_SECRET 时按 `X-CodeRef-Signature` 验签，验不过 401；
 *   2. 按事件写触发卡到 `<root>/.coderef/dsh/triggers/`：
 *        audit.finished      → governance 触发
 *        governance.pending  → audit 触发（只认 source=trigger 的，探针报告不算一轮）
 *      配了 CODEREF_TRIGGER_SECRET 时给卡加 `signature`；
 *   3. 跑满 N 轮（默认 2 轮 = 一次触发的治理 pending 算一轮）后停，全程日志带时间戳与耗时。
 *
 * 用法：
 *   node scripts/event-consumer.mjs --root /path/to/project [--port 3011] [--rounds 2]
 *   CODEREF_CONSUMER_PORT / CODEREF_CONSUMER_ROUNDS 也可给默认值。
 *
 * 安全边界（示例）：
 *   - 只绑 127.0.0.1；验签用原始请求体字节；
 *   - 没有持久队列：进程挂了这一轮就丢；生产消费者应自己落盘。
 */
import { createServer } from 'node:http'
import { createHmac } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const argOf = name => {
  const hit = process.argv.find(item => item.startsWith(`--${name}=`))
  if (hit) return hit.slice(name.length + 3)
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const root = argOf('root') ?? process.cwd()
const port = Number(argOf('port') ?? process.env.CODEREF_CONSUMER_PORT ?? 3011)
const roundsTarget = Number(argOf('rounds') ?? process.env.CODEREF_CONSUMER_ROUNDS ?? 2)
const webhookSecret = String(process.env.CODEREF_EVENT_WEBHOOK_SECRET ?? '').trim()
const triggerSecret = String(process.env.CODEREF_TRIGGER_SECRET ?? '').trim()
const triggerDir = join(root, '.coderef', 'dsh', 'triggers')

mkdirSync(triggerDir, { recursive: true })

const startedAt = Date.now()
let lastEventAt = startedAt
let counter = 0
let rounds = 0
let finished = false
/** 已处理的事件 id：webhook 投递没有重试，但服务端仍按 id 去重，避免重放写重复卡。 */
const seen = new Set()
/** 每轮的耗时记录。 */
const roundLog = []

const stamp = () => new Date().toISOString()
const since = () => Date.now() - startedAt

/** 触发卡签名：与插件 `cardSignaturePayload` 同口径（字段顺序固定）。 */
function signCard(card) {
  const payload = JSON.stringify({ id: card.id, action: card.action, params: card.params ?? {} })
  return `sha256=${createHmac('sha256', triggerSecret).update(payload).digest('hex')}`
}

/**
 * 写一张触发卡。文件名就是 id，插件按 id 持久去重。
 * @param {string} action
 * @param {any} params
 * @returns {string} id
 */
function writeTrigger(action, params = {}) {
  counter += 1
  const id = `exp-${action}-${counter}-${Date.now()}`
  const card = { id, action, params }
  if (triggerSecret.length > 0) card.signature = signCard(card)
  const file = join(triggerDir, `${id}.json`)
  writeFileSync(file, `${JSON.stringify(card, null, 2)}\n`, 'utf8')
  console.log(`[${stamp()}] +${since()}ms 写触发卡 ${id}${card.signature ? '（已签名）' : ''} → ${file}`)
  return id
}

/**
 * @param {string} type
 * @param {any} payload
 * @param {string} id
 */
function react(type, payload, id) {
  if (type === 'audit.finished') {
    if (rounds >= roundsTarget) return
    writeTrigger('governance', { view: 'open' })
    return
  }
  if (type === 'governance.pending') {
    // 只有「本次触发卡跑出来的」pending 才算一轮：启动时治理探针也会读到同一批
    // 在途项并如实发一条 pending（source=probe），那是背景事实，不是这一轮的结果。
    if (String(payload?.source ?? '') !== 'trigger') {
      console.log(`[${stamp()}] +${since()}ms 治理探针报告 pending（source=${payload?.source ?? '未知'}），不计入轮次`)
      return
    }
    rounds += 1
    roundLog.push({
      round: rounds,
      at: new Date().toISOString(),
      elapsedMs: since(),
      open: Number(payload?.open ?? 0),
      eventId: id,
    })
    console.log(`[${stamp()}] +${since()}ms 第 ${rounds}/${roundsTarget} 轮完成（在途 ${payload?.open ?? '?'} 件）`)
    if (rounds < roundsTarget) {
      writeTrigger('audit', { strategy: 'auto' })
      return
    }
    finish('跑满轮次')
    return
  }
  if (type === 'trigger.failed' || type === 'trigger.rejected') {
    console.log(`[${stamp()}] +${since()}ms ${type}：${String(payload?.reason ?? '')}`)
  }
}

/** 收尾：打一份小结再退出，让外部拿到可粘贴的证据。 */
function finish(reason) {
  if (finished) return
  finished = true
  const summary = {
    reason,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date().toISOString(),
    totalMs: since(),
    rounds,
    events: seen.size,
    roundLog,
  }
  console.log(`[${stamp()}] 停止：${reason}`)
  console.log(`SUMMARY ${JSON.stringify(summary)}`)
  server.close(() => { process.exit(0) })
  // 没有连接在等时 close 回调可能不触发，兜一个上限。
  setTimeout(() => process.exit(0), 1500).unref()
}

/** 验签：对原始字节做 HMAC-SHA256，与插件同口径。 */
function signatureValid(raw, header) {
  if (webhookSecret.length === 0) return true
  const expected = `sha256=${createHmac('sha256', webhookSecret).update(raw).digest('hex')}`
  const given = String(header ?? '')
  if (expected.length !== given.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i)
  return diff === 0
}

const server = createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json' })
    res.end('{"ok":false,"error":"only POST"}')
    return
  }
  let raw = ''
  req.setEncoding('utf8')
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    if (!signatureValid(raw, req.headers['x-coderef-signature'])) {
      console.log(`[${stamp()}] 收到未通过验签的事件，已拒绝`)
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"ok":false,"error":"bad signature"}')
      return
    }
    let event
    try {
      event = JSON.parse(raw)
    } catch (error) {
      console.log(`[${stamp()}] 收到坏 JSON：${String(error?.message ?? error)}`)
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end('{"ok":false}')
      return
    }
    const type = String(event?.type ?? '')
    const delta = Date.now() - lastEventAt
    lastEventAt = Date.now()
    if (seen.has(event?.id)) {
      console.log(`[${stamp()}] 重复事件 ${event.id}（${type}），忽略`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true,"duplicate":true}')
      return
    }
    seen.add(event?.id)
    const corr = String(event?.correlation_id ?? '')
    console.log(`[${stamp()}] +${since()}ms 收到 #${event?.seq} ${type}${corr ? `（corr=${corr}）` : ''}（距上一事件 ${delta}ms）`)
    try {
      react(type, event?.payload, String(event?.id ?? ''))
    } catch (error) {
      console.log(`[${stamp()}] 处理事件出错：${String(error?.message ?? error)}`)
    }
    // 先回 200 再干活会丢日志顺序；这里同步写完卡再回，3 秒超时足够。
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
})

server.listen(port, '127.0.0.1', () => {
  console.log(`[${stamp()}] 消费者监听 http://127.0.0.1:${port}（root=${root}，轮次=${roundsTarget}，验签=${webhookSecret ? '开' : '关'}）`)
  console.log(`[${stamp()}] 触发卡目录 ${triggerDir}（签名=${triggerSecret ? '开' : '关'}）`)
  // 闭环起点：先要一次审计，之后由事件接力。
  writeTrigger('audit', { strategy: 'auto' })
})

process.on('SIGINT', () => finish('收到 SIGINT'))
process.on('SIGTERM', () => finish('收到 SIGTERM'))
