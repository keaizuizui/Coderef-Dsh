#!/usr/bin/env node
/**
 * 实验用事件消费者：验证「dsh 事件 → 外部消费者 → 触发运行中的 dsh → 执行 → 再出事件」。
 *
 * 它只做三件事：
 *   1. 在 127.0.0.1 起一个 HTTP 服务，接插件 POST 的事件（CODEREF_EVENT_WEBHOOK）；
 *   2. 按事件写触发卡到 `<root>/.coderef/dsh/triggers/`：
 *        audit.finished      → governance 触发
 *        governance.pending  → audit 触发
 *      启动时先写一张 audit 卡做闭环的起点；
 *   3. 跑满 N 轮（默认 2 轮 = 一次治理 pending 算一轮）后停，全程日志带时间戳与耗时。
 *
 * 用法：
 *   node scripts/event-consumer.mjs --root /path/to/project [--port 3011] [--rounds 2]
 *   CODEREF_CONSUMER_PORT / CODEREF_CONSUMER_ROUNDS 也可给默认值。
 *
 * 安全边界（实验性质）：
 *   - 只绑 127.0.0.1，没有鉴权、没有重试、没有持久化队列；
 *   - 触发卡写失败只记日志，不重试（下一轮事件还会来）。
 */
import { createServer } from 'node:http'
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
const triggerDir = join(root, '.coderef', 'dsh', 'triggers')

mkdirSync(triggerDir, { recursive: true })

const startedAt = Date.now()
let lastEventAt = startedAt
let counter = 0
let rounds = 0
let finished = false
/** 已处理的事件 id：webhook 投递没有重试，但服务端仍按 id 去重，避免重放写重复卡。 */
const seen = new Set()
/** 每轮的耗时记录：round → 事件链上的时间点。 */
const roundLog = []

const stamp = () => new Date().toISOString()
const since = () => Date.now() - startedAt

/**
 * 写一张触发卡。文件名就是 id，插件重启后也能按文件名去重。
 * @param {string} action
 * @param {any} params
 * @returns {string} id
 */
function writeTrigger(action, params = {}) {
  counter += 1
  const id = `exp-${action}-${counter}-${Date.now()}`
  const body = { id, action, params }
  const file = join(triggerDir, `${id}.json`)
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  console.log(`[${stamp()}] +${since()}ms 写触发卡 ${id} → ${file}`)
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
    // 在途项并如实发一条 pending（source=probe），那是背景事实，不是这一轮的
    // 结果。混在一起数会把一轮拆成两轮，闭环看起来转得比实际快。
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
  if (type === 'trigger.failed') {
    console.log(`[${stamp()}] +${since()}ms 触发失败：${String(payload?.reason ?? '')}`)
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
    console.log(`[${stamp()}] +${since()}ms 收到 #${event?.seq} ${type}（距上一事件 ${delta}ms）`)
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
  console.log(`[${stamp()}] 消费者监听 http://127.0.0.1:${port}（root=${root}，轮次=${roundsTarget}）`)
  console.log(`[${stamp()}] 触发卡目录 ${triggerDir}`)
  // 闭环起点：先要一次审计，之后由事件接力。
  writeTrigger('audit', { strategy: 'auto' })
})

process.on('SIGINT', () => finish('收到 SIGINT'))
process.on('SIGTERM', () => finish('收到 SIGTERM'))
