/**
 * 触发入口：让外部程序能叫醒运行中的插件。
 *
 * 插件本来只被「回合结束」和「文件变化」叫醒。要做推送闭环，还需要第三个入口：
 * 外部消费者把一张触发卡写进 `<project>/.coderef/dsh/triggers/`，常驻轮询
 * （1 秒一拍）读到就执行，处理完移到 `done/` 或 `failed/`。
 *
 * 三条纪律：
 *   - **按 id 去重**：同一张卡被重放（消费者重试、文件被复制）不能执行两次。
 *     去重集合在启动时从 `done/` + `failed/` 的文件名重建，进程重启也不会重跑。
 *   - **格式不对就去 failed/**：缺 id、action 不认识、params 不是对象，
 *     一律不猜、不降级执行，连事件一起记下来。
 *   - **一轮只跑一张**：动作可能要几分钟。轮询继续滴答，但上一张没结束前
 *     不并发（并发跑两次审计只会互相拖慢，还占双份 CPU）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { basename, join } from 'node:path'

/** 允许的 action：与 `trigger-actions.js` 的映射一一对应。 */
export const TRIGGER_ACTIONS = Object.freeze(['audit', 'governance', 'dream', 'recover'])

/** 缺省轮询间隔：1 秒。只读目录，成本可以忽略。 */
export const DEFAULT_TRIGGER_INTERVAL_MS = 1_000

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {object} options
 * @param {string} options.dir 待处理目录（`<project>/.coderef/dsh/triggers`）
 * @param {(task: { id: string, action: string, params: any }) => Promise<any>} options.run
 * @param {(type: string, payload?: any) => any} [options.emit] 事件出口
 * @param {any} [options.log]
 * @param {number} [options.intervalMs]
 * @param {() => number} [options.now]
 * @returns {{
 *   start: () => void,
 *   scanOnce: () => Promise<{ scanned: number, busy?: boolean }>,
 *   status: () => { processed: number, failed: number, pending: number, running: boolean, dir: string },
 *   close: () => void,
 * }}
 */
export function createTriggerWatch({
  dir,
  run,
  emit,
  log,
  intervalMs = DEFAULT_TRIGGER_INTERVAL_MS,
  now = () => Date.now(),
} = {}) {
  const logger = log ?? console
  const pend = String(dir ?? '')
  const doneDir = join(pend, 'done')
  const failedDir = join(pend, 'failed')
  const say = typeof emit === 'function' ? emit : () => {}

  let timer = null
  let scanning = false
  let processed = 0
  let failed = 0

  /**
   * 已处理过的 id。来源是 done/ 与 failed/ 的文件名：卡片的文件名就是 id，
   * 这样进程重启后仍能去重，不需要额外的状态文件。
   * @returns {Set<string>}
   */
  function resumeSeen() {
    const seen = new Set()
    for (const folder of [doneDir, failedDir]) {
      let names = []
      try {
        names = readdirSync(folder)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        seen.add(name.slice(0, -'.json'.length))
      }
    }
    return seen
  }

  const seen = resumeSeen()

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
        const stem = basename(name, '.json')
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
   * 扫一轮。上一轮还在跑就直接返回（不排队，避免审计卡住时堆一队）。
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
    const cards = names.filter(name => name.endsWith('.json') && !name.startsWith('.')).sort()
    if (cards.length === 0) return { scanned: 0 }

    scanning = true
    let scanned = 0
    try {
      for (const name of cards) {
        let raw = ''
        try {
          raw = readFileSync(join(pend, name), 'utf8')
        } catch (error) {
          // 读不到多半是消费者刚写完正在改名；下一拍再看，不算失败。
          logger.warn?.(`coderef-dsh: 触发卡读取失败（${name}）：${String(error?.message ?? error)}`)
          continue
        }
        scanned += 1
        let body
        try {
          body = JSON.parse(raw)
        } catch (error) {
          failed += 1
          const moved = settle(name, 'failed')
          say('trigger.failed', { id: name, reason: `触发卡不是合法 JSON：${String(error?.message ?? error)}`, moved })
          continue
        }

        const reason = invalidReason(body)
        const id = typeof body?.id === 'string' && body.id.trim().length > 0 ? body.id.trim() : name
        if (reason.length > 0) {
          failed += 1
          const moved = settle(name, 'failed')
          say('trigger.failed', { id, action: String(body?.action ?? ''), reason, moved })
          continue
        }
        if (seen.has(id)) {
          failed += 1
          const moved = settle(name, 'failed')
          say('trigger.failed', { id, action: body.action, reason: '重复 id：这张卡此前已处理过，本次不执行', moved })
          continue
        }
        seen.add(id)

        say('trigger.accepted', { id, action: body.action, params: body.params ?? {}, file: name })
        const started = now()
        try {
          const result = await run({ id, action: body.action, params: body.params ?? {} })
          processed += 1
          const moved = settle(name, 'done')
          say('trigger.done', {
            id,
            action: body.action,
            durationMs: now() - started,
            moved,
            result: result ?? null,
          })
        } catch (error) {
          failed += 1
          const moved = settle(name, 'failed')
          say('trigger.failed', {
            id,
            action: body.action,
            durationMs: now() - started,
            reason: String(error?.message ?? error),
            moved,
          })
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
      logger.debug?.(`coderef-dsh: 触发轮询已启动（${pend}，每 ${intervalMs}ms）`)
    },
    scanOnce,
    status() {
      let pending = 0
      try {
        pending = readdirSync(pend).filter(name => name.endsWith('.json') && !name.startsWith('.')).length
      } catch {
        pending = 0
      }
      return { processed, failed, pending, running: scanning, dir: pend }
    },
    close() {
      if (timer !== null) clearInterval(timer)
      timer = null
    },
  }
}
