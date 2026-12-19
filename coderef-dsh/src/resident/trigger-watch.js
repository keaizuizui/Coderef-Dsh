/**
 * 触发入口：让外部程序能叫醒运行中的插件。
 *
 * 三条入口，共用一条串行队列（并发 1，排队上限 32）：
 *   1. 文件：`<project>/.coderef/dsh/triggers/*.json`，1 秒轮询；
 *   2. HTTP：`CODEREF_TRIGGER_HTTP=127.0.0.1:<port>` + `CODEREF_TRIGGER_TOKEN`，
 *      POST `/trigger`（Bearer），默认关闭，只绑 127.0.0.1（见 trigger-http.js）；
 *   3. 进程内调用（测试）。
 *
 * 纪律：
 *   - **持久去重**：`.coderef/dsh/triggers/state.json` 记已处理 id 与状态，
 *     原子写；重启后同一 id 不会再执行。done/failed 只做归档。
 *   - **签名**：配了 `CODEREF_TRIGGER_SECRET` 就必须带合法签名，否则记
 *     `trigger.rejected` 且不执行、不入去重表（免得被伪造 id 污染）。
 *   - **格式不对就去 failed/**：缺 id、action 不认识、params 不是对象，一律不猜。
 *   - **队列满就拒**：超过排队上限记 `trigger.rejected`，不排队、不执行。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createHmac } from 'node:crypto'

/** 允许的 action：与 `trigger-actions.js` 的映射一一对应。 */
export const TRIGGER_ACTIONS = Object.freeze(['audit', 'governance', 'dream', 'recover'])

/** 缺省轮询间隔：1 秒。只读目录，成本可以忽略。 */
export const DEFAULT_TRIGGER_INTERVAL_MS = 1_000

/** 排队上限：并发 1 + 最多 32 张等待。再多就拒，不给「一卡就排一队」。 */
export const MAX_QUEUE = 32

/** 去重表最多记多少 id：超过按时间淘汰最旧的，避免状态文件无限增长。 */
export const MAX_REMEMBERED = 5_000

/** 状态文件名（与 done/、failed/ 同目录）。 */
export const STATE_FILE = 'state.json'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 触发卡的签名原文：固定字段顺序，避免两端 JSON 序列化差异导致验签失败。
 * @param {{ id: string, action: string, params?: any }} card
 * @returns {string}
 */
export function cardSignaturePayload(card) {
  return JSON.stringify({
    id: String(card?.id ?? ''),
    action: String(card?.action ?? ''),
    params: card?.params ?? {},
  })
}

/**
 * @param {string} secret
 * @param {{ id: string, action: string, params?: any }} card
 * @returns {string} `sha256=<hex>`
 */
export function signCard(secret, card) {
  return `sha256=${createHmac('sha256', String(secret)).update(cardSignaturePayload(card)).digest('hex')}`
}

/**
 * 定长比较，避免把「长度不同」当成提前返回的普通 false。
 * @param {string} expected
 * @param {string} received
 * @returns {boolean}
 */
function signatureMatches(expected, received) {
  const a = String(expected ?? '')
  const b = String(received ?? '')
  if (a.length === 0 || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/**
 * @param {string} secret
 * @param {any} card
 * @returns {boolean}
 */
export function verifyCardSignature(secret, card) {
  if (!isObject(card)) return false
  return signatureMatches(signCard(secret, card), String(card.signature ?? ''))
}

/** 原子写：读的人永远看不到半截 JSON。 */
function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text, 'utf8')
  renameSync(temp, file)
}

/**
 * @param {object} options
 * @param {string} options.dir 待处理目录（`<project>/.coderef/dsh/triggers`）
 * @param {(task: { id: string, action: string, params: any, correlation_id: string }) => Promise<any>} options.run
 * @param {(type: string, payload?: any, meta?: any) => any} [options.emit] 事件出口
 * @param {any} [options.log]
 * @param {number} [options.intervalMs]
 * @param {() => number} [options.now]
 * @param {string} [options.secret] 配了就必须验签
 * @param {number} [options.maxQueue]
 * @returns {any}
 */
export function createTriggerWatch({
  dir,
  run,
  emit,
  log,
  intervalMs = DEFAULT_TRIGGER_INTERVAL_MS,
  now = () => Date.now(),
  secret,
  maxQueue = MAX_QUEUE,
} = {}) {
  const logger = log ?? console
  const pend = String(dir ?? '')
  const doneDir = join(pend, 'done')
  const failedDir = join(pend, 'failed')
  const stateFile = join(pend, STATE_FILE)
  const key = typeof secret === 'string' && secret.trim().length > 0 ? secret.trim() : ''
  const say = typeof emit === 'function' ? emit : () => {}

  let timer = null
  let scanning = false
  let processed = 0
  let failed = 0
  let rejected = 0

  /** @type {{ version: number, updatedAt: string, ids: Record<string, { status: string, action: string, at: string }> }} */
  let state = { version: 1, updatedAt: '', ids: {} }

  /** 队列：串行执行，最多排 maxQueue 张。 */
  /** @type {Array<{ source: 'file'|'http'|'call', name?: string, card: any, correlation_id: string }>} */
  const queue = []
  /** 正在执行或已入队未完成的 id：防止轮询把同一张卡重复入队。 */
  const pendingIds = new Set()
  let active = false

  /**
   * 读状态文件。坏文件按空表处理，但保留原文件不覆盖——坏掉的事实不该被静默抹掉。
   * @returns {any}
   */
  function loadState() {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (isObject(parsed) && isObject(parsed.ids)) return { version: 1, updatedAt: String(parsed.updatedAt ?? ''), ids: parsed.ids }
    } catch {
      // 第一次运行没有状态文件；坏文件同样退化为空表。
    }
    return { version: 1, updatedAt: '', ids: {} }
  }

  /** 落盘去重状态（原子写）。失败只 warn：去重退化为进程内，但不阻断执行。 */
  function saveState() {
    try {
      mkdirSync(pend, { recursive: true })
      const ids = Object.entries(state.ids)
      if (ids.length > MAX_REMEMBERED) {
        ids.sort((a, b) => String(a[1]?.at ?? '').localeCompare(String(b[1]?.at ?? '')))
        const keep = ids.slice(ids.length - MAX_REMEMBERED)
        state.ids = Object.fromEntries(keep)
      }
      state.updatedAt = new Date(now()).toISOString()
      writeAtomic(stateFile, `${JSON.stringify(state)}\n`)
    } catch (error) {
      logger.warn?.(`coderef-dsh: 触发去重状态写入失败：${String(error?.message ?? error)}`)
    }
  }

  /**
   * 记住一个 id 的结局。
   * @param {string} id @param {'done'|'failed'} status @param {string} action
   */
  function remember(id, status, action) {
    state.ids[id] = { status, action, at: new Date(now()).toISOString() }
    saveState()
  }

  state = loadState()

  /**
   * 把卡片移走。目标同名时加时间戳，绝不覆盖既有证据。
   * @param {string} name @param {'done' | 'failed'} to
   * @returns {string} 最终文件名
   */
  function settle(name, to) {
    const folder = to === 'done' ? doneDir : failedDir
    try {
      mkdirSync(folder, { recursive: true })
      let target = join(folder, name)
      if (existsSync(target)) {
        const stem = name.endsWith('.json') ? name.slice(0, -'.json'.length) : name
        target = join(folder, `${stem}-${now()}.json`)
      }
      renameSync(join(pend, name), target)
      return basename(target)
    } catch (error) {
      logger.warn?.(`coderef-dsh: 触发卡移入 ${to}/ 失败（${name}）：${String(error?.message ?? error)}`)
      return name
    }
  }

  /**
   * 一张卡的格式检查。返回 '' 表示可以执行。
   * @param {any} body
   * @returns {string}
   */
  function invalidReason(body) {
    if (!isObject(body)) return '触发卡不是 JSON 对象'
    if (typeof body.id !== 'string' || body.id.trim().length === 0) return '触发卡缺少 id'
    if (typeof body.action !== 'string' || !TRIGGER_ACTIONS.includes(body.action)) {
      return `action 不受支持：${String(body.action ?? '缺失')}（可用：${TRIGGER_ACTIONS.join(' / ')}）`
    }
    if (body.params !== undefined && !isObject(body.params)) return 'params 必须是 JSON 对象'
    return ''
  }

  /**
   * 记一次拒绝（签名/重复/队列满）。拒绝不进去重表：伪造的 id 不能把真 id 占掉。
   * @param {string} id @param {string} action @param {string} reason @param {string} source
   */
  function reject(id, action, reason, source) {
    rejected += 1
    say('trigger.rejected', { trigger_id: id, action, reason, source }, { correlation_id: id, trigger_id: id })
  }

  /**
   * 入队。超限返回 false。
   * @param {{ source: string, name?: string, card: any, correlation_id: string }} task
   * @returns {boolean}
   */
  function enqueue(task) {
    if (queue.length >= maxQueue) return false
    queue.push(task)
    pendingIds.add(task.card.id)
    void pump()
    return true
  }

  /** 串行执行：一次只有一张卡在跑。 */
  async function pump() {
    if (active) return
    const task = queue.shift()
    if (task === undefined) return
    active = true
    const id = String(task.card.id)
    const action = String(task.card.action)
    const started = now()
    try {
      say('trigger.accepted', {
        trigger_id: id,
        action,
        params: task.card.params ?? {},
        source: task.source,
        file: task.name ?? '',
      }, { correlation_id: task.correlation_id, trigger_id: id })
      const result = await run({
        id,
        action,
        params: task.card.params ?? {},
        correlation_id: task.correlation_id,
      })
      processed += 1
      remember(id, 'done', action)
      const moved = task.name === undefined ? '' : settle(task.name, 'done')
      say('trigger.done', {
        trigger_id: id,
        action,
        source: task.source,
        durationMs: now() - started,
        moved,
        result: result ?? null,
      }, { correlation_id: task.correlation_id, trigger_id: id })
    } catch (error) {
      failed += 1
      remember(id, 'failed', action)
      const moved = task.name === undefined ? '' : settle(task.name, 'failed')
      say('trigger.failed', {
        trigger_id: id,
        action,
        source: task.source,
        durationMs: now() - started,
        reason: String(error?.message ?? error),
        moved,
      }, { correlation_id: task.correlation_id, trigger_id: id })
    } finally {
      pendingIds.delete(id)
      active = false
      // 队列还有就继续；这一步不递归 await，避免深栈。
      if (queue.length > 0) void pump()
    }
  }

  /**
   * HTTP / 进程内提交：校验 → 验签 → 去重 → 入队。
   * @param {any} card
   * @param {{ source?: 'http'|'call' }} [options]
   * @returns {{ ok: boolean, code: number, reason?: string, trigger_id?: string, duplicate?: boolean }}
   */
  function submit(card, { source = 'http' } = {}) {
    const invalid = invalidReason(card)
    if (invalid.length > 0) {
      return { ok: false, code: 400, reason: invalid }
    }
    const id = String(card.id).trim()
    const action = String(card.action)
    if (key.length > 0 && !verifyCardSignature(key, card)) {
      reject(id, action, '签名缺失或不合法', source)
      return { ok: false, code: 401, reason: '签名缺失或不合法' }
    }
    if (state.ids[id] !== undefined) {
      reject(id, action, '重复 id：该 id 已处理或正在执行', source)
      return { ok: true, code: 202, duplicate: true, trigger_id: id }
    }
    if (pendingIds.has(id)) {
      // 已入队/正在执行：幂等返回，不记拒绝（同一张卡不是「伪造」）。
      return { ok: true, code: 202, duplicate: true, trigger_id: id }
    }
    const accepted = enqueue({
      source,
      card: { id, action, params: card.params ?? {} },
      correlation_id: id,
    })
    if (!accepted) {
      reject(id, action, `队列已满（上限 ${maxQueue}）`, source)
      return { ok: false, code: 429, reason: `队列已满（上限 ${maxQueue}）` }
    }
    return { ok: true, code: 202, trigger_id: id }
  }

  /** 由 id 生成 correlation：HTTP 卡片也必须能被事件串起来。 */
  function fallbackId(name) {
    return name.endsWith('.json') ? name.slice(0, -'.json'.length) : name
  }

  /**
   * 扫一轮文件。上一轮还在扫就直接返回（不并发读目录）。
   * @returns {Promise<{ scanned: number, busy?: boolean }>}
   */
  async function scanOnce() {
    if (scanning) return { scanned: 0, busy: true }
    let names = []
    try {
      names = readdirSync(pend)
    } catch {
      return { scanned: 0 }
    }
    const cards = names.filter(name => name.endsWith('.json') && name !== STATE_FILE && !name.startsWith('.')).sort()
    if (cards.length === 0) return { scanned: 0 }

    scanning = true
    let scanned = 0
    try {
      for (const name of cards) {
        let raw = ''
        try {
          raw = readFileSync(join(pend, name), 'utf8')
        } catch (error) {
          logger.warn?.(`coderef-dsh: 触发卡读取失败（${name}）：${String(error?.message ?? error)}`)
          continue
        }
        scanned += 1
        let body
        try {
          body = JSON.parse(raw)
        } catch (error) {
          // 消费者可能正在写这一张：太新的文件下一拍再看，不急着判死。
          let age = Number.POSITIVE_INFINITY
          try { age = now() - statSync(join(pend, name)).mtimeMs } catch { /* 文件刚消失 */ }
          if (age < intervalMs) continue
          failed += 1
          const moved = settle(name, 'failed')
          const id = fallbackId(name)
          say('trigger.failed', {
            trigger_id: id,
            action: '',
            source: 'file',
            durationMs: 0,
            reason: `触发卡不是合法 JSON：${String(error?.message ?? error)}`,
            moved,
          }, { correlation_id: id, trigger_id: id })
          continue
        }

        const invalid = invalidReason(body)
        const id = typeof body?.id === 'string' && body.id.trim().length > 0 ? body.id.trim() : fallbackId(name)
        if (invalid.length > 0) {
          failed += 1
          const moved = settle(name, 'failed')
          say('trigger.failed', {
            trigger_id: id,
            action: String(body?.action ?? ''),
            source: 'file',
            durationMs: 0,
            reason: invalid,
            moved,
          }, { correlation_id: id, trigger_id: id })
          continue
        }
        if (key.length > 0 && !verifyCardSignature(key, body)) {
          const moved = settle(name, 'failed')
          reject(id, String(body.action), '签名缺失或不合法', 'file')
          logger.warn?.(`coderef-dsh: 触发卡签名不合法，已拒绝（${name}，移到 ${moved}）`)
          continue
        }
        if (state.ids[id] !== undefined) {
          settle(name, 'failed')
          reject(id, String(body.action), '重复 id：该 id 已处理或正在执行', 'file')
          continue
        }
        if (pendingIds.has(id)) {
          // 卡已经入队/正在跑，文件还在原地等它完成：下一拍不能再判一次重复，
          // 更不能把它移进 failed/——那会让真正的 trigger.done 找不到文件。
          continue
        }
        const accepted = enqueue({
          source: 'file',
          name,
          card: { id, action: String(body.action), params: body.params ?? {} },
          correlation_id: id,
        })
        if (!accepted) {
          settle(name, 'failed')
          reject(id, String(body.action), `队列已满（上限 ${maxQueue}）`, 'file')
        }
      }
    } finally {
      scanning = false
    }
    return { scanned }
  }

  return {
    /** 立即扫一次并开始 1 秒一拍；重复调用是空操作。 */
    start() {
      if (timer !== null) return
      void scanOnce()
      timer = setInterval(() => { void scanOnce() }, intervalMs)
      // 插件不该成为宿主退不出的原因：轮询只是「顺手看看」。
      timer.unref?.()
      logger.debug?.(`coderef-dsh: 触发轮询已启动（${pend}，每 ${intervalMs}ms，队列上限 ${maxQueue}）`)
    },
    scanOnce,
    submit,
    /** @returns {any} */
    status() {
      let pendingFiles = 0
      try {
        pendingFiles = readdirSync(pend).filter(name => name.endsWith('.json') && name !== STATE_FILE && !name.startsWith('.')).length
      } catch {
        pendingFiles = 0
      }
      return {
        processed,
        failed,
        rejected,
        pending: pendingFiles,
        queue: queue.length,
        running: active,
        known: Object.keys(state.ids).length,
        signed: key.length > 0,
        dir: pend,
      }
    },
    close() {
      if (timer !== null) clearInterval(timer)
      timer = null
    },
  }
}
