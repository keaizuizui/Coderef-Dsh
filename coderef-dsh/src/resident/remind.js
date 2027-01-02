/**
 * Remind probe（F3）：给 5.x 的 `coderef_execute(intent=remind)` 一个常驻触发点。
 *
 * 内核的纪律复盘（core/discipline_recall.py）回答「你忘了什么」：操作记忆有
 * 没有恢复 / 变更守卫有没有覆盖工作区 / 图谱是否落后 / 审计产物是否过期。
 * 5.x 由模型主动调；6.x 精简档不保证模型会调，于是没有任何东西替它问。
 *
 * 这里只做最小、低风险的一拍：
 *   - 只在「内核已经起来」（backend.available === true）之后才动——绝不在
 *     没碰过内核的会话里为了一条提醒去拉起 Python 子进程；
 *   - 低频：两次复盘之间至少隔 intervalMs（默认 10 分钟），且同一时刻只有一拍；
 *   - 只读：`coderef_execute(intent=remind)` 的链只有一步进程内 check，不调
 *     MCP 工具、不落盘改动（内核 dispatcher 只写自己的 task trace）；
 *   - 只有在 `forgotten` 非空时才产出 `[提醒]` 一行；没有遗漏 → 空串（注入
 *     文本不受影响）。取不到结论（execute 非 completed / report 没给 forgotten
 *     列表 / 调用抛错）→ 保留上一次的结论或空串，绝不把「拿不到」写成「没问题」。
 *
 * 返回的 `summary()` 由宿主注入层（readResident）拼接，所以无提醒时不会改变
 * 任何既有注入文本。
 */

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 最多列出几项（一行注入不能变成一整段）。 */
const MAX_ITEMS = 3

/**
 * 把内核 report.forgotten[] 列表压成一行 `[提醒] …`；空列表返回空串。
 * 只使用内核实有字段：title / evidence / owner_actions。
 *
 * @param {any[]} forgotten
 * @returns {string}
 */
export function renderRemindLine(forgotten) {
  const items = (Array.isArray(forgotten) ? forgotten : [])
    .filter(isObject)
    .map(item => {
      const title = text(item.title) || text(item.id) || '未命名遗漏'
      const evidence = text(item.evidence)
      const actions = Array.isArray(item.owner_actions)
        ? item.owner_actions.map(text).filter(line => line.length > 0)
        : []
      const parts = [title]
      if (evidence.length > 0) parts.push(`（${evidence}）`)
      if (actions.length > 0) parts.push(` → ${actions.join('；')}`)
      return parts.join('')
    })
  if (items.length === 0) return ''
  const shown = items.slice(0, MAX_ITEMS)
  const more = items.length > shown.length ? `；另有 ${items.length - shown.length} 项` : ''
  return `[提醒] 纪律复盘（你忘了什么）：${shown.join('；')}${more}。`
}

/**
 * @param {object} options
 * @param {any} options.backend kernel bridge (`available` getter + `call`)
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.log]
 * @param {number} [options.intervalMs] 两次复盘的最小间隔
 * @param {number} [options.timeoutMs] 单次内核调用预算
 * @param {() => number} [options.now] 时钟（测试注入）
 */
export function createRemindProbe({
  backend,
  projectRoot,
  log,
  intervalMs = 600_000,
  timeoutMs = 30_000,
  now = () => Date.now(),
}) {
  let closed = false
  let inFlight = false
  let lastRunAt = 0
  let lastLine = ''
  let lastResult = null
  let lastError = ''

  function rootNow() {
    try {
      const root = typeof projectRoot === 'function' ? projectRoot() : projectRoot
      return typeof root === 'string' ? root : ''
    } catch {
      return ''
    }
  }

  async function run(trigger) {
    inFlight = true
    lastRunAt = now()
    try {
      if (closed || backend === null || typeof backend !== 'object') return
      // 内核没起来就不碰：不为一条提醒拉起子进程。
      if (backend.available !== true) return
      const root = rootNow()
      if (root.length === 0) return
      const executed = await backend.call(
        'coderef_execute',
        { project_path: root, intent: 'remind', background: false },
        { timeoutMs },
      )
      if (closed) return
      if (!isObject(executed) || executed.status !== 'completed') {
        lastError = `remind 链未到终态（status=${isObject(executed) ? String(executed.status) : '无返回'}）`
        return
      }
      const taskId = text(executed.task_id)
      if (taskId.length === 0) {
        lastError = 'remind 链 completed 但没有 task_id，无法取复盘报告'
        return
      }
      const report = await backend.call(
        'coderef_dispatch_report',
        { project_path: root, task_id: taskId, background: false },
        { timeoutMs },
      )
      if (closed) return
      if (!isObject(report) || !Array.isArray(report.forgotten)) {
        lastError = `remind 报告缺少 forgotten 列表（status=${isObject(report) ? String(report.status) : '无返回'}）`
        return
      }
      const forgotten = report.forgotten.filter(isObject)
      const line = renderRemindLine(forgotten)
      lastLine = line
      lastResult = { at: now(), trigger: String(trigger ?? ''), taskId, forgotten }
      lastError = ''
      if (forgotten.length > 0) {
        log?.debug?.(`coderef-dsh: remind (${trigger}) — ${forgotten.length} 项未完成`)
      }
    } catch (error) {
      lastError = String(error?.message ?? error)
      log?.debug?.(`coderef-dsh: remind failed: ${lastError}`)
    } finally {
      inFlight = false
    }
  }

  return {
    /**
     * 低频触发一次（fire-and-forget）。内核未起 / 间隔未到 / 上一拍未结束 → 跳过。
     * @param {string} [trigger]
     * @returns {boolean} 是否真的起了一拍
     */
    schedule(trigger = 'pre-step') {
      if (closed || inFlight) return false
      if (backend === null || typeof backend !== 'object' || backend.available !== true) return false
      if (lastRunAt !== 0 && now() - lastRunAt < intervalMs) return false
      void run(trigger)
      return true
    },
    /** 注入行：只有发现 forgotten 时非空。 */
    summary() {
      return lastLine
    },
    status() {
      return { lastAt: lastRunAt, lastError, inFlight, lastResult, line: lastLine }
    },
    close() {
      closed = true
    },
  }
}
