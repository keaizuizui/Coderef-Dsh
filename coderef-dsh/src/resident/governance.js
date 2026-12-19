/**
 * Governance digest: the in-flight governance work, as one honest line.
 *
 * The kernel answers `coderef_gov_issues` with `count: 0` both when a cycle was
 * never opened (all status counts zero) and when it ran and found nothing to
 * confirm. Those are two different facts, and "not applicable" tells the user
 * neither which one happened nor what to do next. This probe separates them:
 *
 *   - never started  → say so, and offer a next step in plain words;
 *   - ran, nothing   → say the cycle ran and there is nothing to confirm;
 *   - N pending      → say how many are open and how many are already confirmed;
 *   - unreadable     → say it cannot be read (never "no problems").
 *
 * 工作项多时内核会把整份答案 spill 成 `{note,file_path,chars}`。这里是每轮
 * 注入的取数点，信封必须先读回载荷：不读回就只剩一句「内核没有以 ok:true
 * 回答」——那是错的事实（内核答了，只是答案在磁盘上）。读不回时按 failed
 * 处理，并把路径写进理由，绝不降级成「没有问题」。
 *
 * The probe is called from every pre-step injection, so a read is bounded by a
 * short deadline; a slow kernel keeps the previous conclusion instead of
 * delaying the conversation.
 */
import { spillUnreadableReason, unpackSpill } from '../tools/declarations/spill.js'

/** How often the governance state may be re-read. */
const DEFAULT_INTERVAL_MS = 120_000
/** How long one read may take. A ledger read is local; 4s is already generous. */
const DEFAULT_DEADLINE_MS = 4_000

const LABEL = '[治理] '
/** Next step offered when governance has never run — plain words, no tool names. */
const OFFER_SCAN = '要我先扫一批吗？'

/** Kernel status enum → the words a user reads. */
const STATUS_WORDS = Object.freeze({
  Detected: '发现',
  Confirmed: '已确认',
  Fixing: '修复中',
  Verified: '已核验',
  Archived: '已归档',
  Rejected: '已豁免',
})

/**
 * @param {object} options
 * @param {any} options.backend
 * @param {() => string} options.projectRoot
 * @param {any} [options.log]
 * @param {any} [options.digest] legacy renderer, accepted for call-site compatibility; the probe now renders every state itself
 * @param {number} [options.intervalMs]
 * @param {number} [options.deadlineMs]
 * @param {boolean} [options.askHuman] 推进治理是否要人点头（confirm 策略）；默认 true = 沿用旧文案
 * @param {(type: string, payload?: any) => any} [options.onEvent] 事件出口；默认无
 */
export function createGovernanceProbe({ backend, projectRoot, log, digest, intervalMs = DEFAULT_INTERVAL_MS, deadlineMs = DEFAULT_DEADLINE_MS, askHuman = true, onEvent }) {
  let lastLine = ''
  let lastAt = 0
  let lastError = ''
  let running = false
  /** 上一次已经发过事件的「待确认」签名：同一件事只发一次，不当心跳。 */
  let lastPendingKey = ''
  /** @type {'idle' | 'not_started' | 'clear' | 'pending' | 'failed'} */
  let kind = 'idle'
  /** @type {{ open: number | null, confirmed: number | null, total: number | null, counts: Record<string, number> | null }} */
  let facts = { open: null, confirmed: null, total: null, counts: null }
  let reason = '尚未读取治理状态'
  let stale = false
  /** @type {any} the raw answer behind `facts`, used to name the pending items */
  let lastResult = null

  /**
   * Short, human sentence for the sidebar (no '[治理]' prefix, no technical names).
   * @returns {string}
   */
  /**
   * 侧栏那一句话。
   *
   * 给「听不懂的人」看：每句都要能回答「所以呢、我现在该干嘛」。
   * 「已确认 0」是行话（确认什么？谁确认？），改成「你还没回复」这类说法。
   * 「体检周期」也是内部词，直接说「还没查过」。
   */
  function headline() {
    if (kind === 'not_started') return '还没查过代码里的老问题。要我查一遍吗？'
    if (kind === 'clear') {
      return askHuman
        ? '老问题查过了，没有需要你拿主意的'
        : '老问题查过了，没有遗留的'
    }
    if (kind === 'pending') {
      const open = facts.open
      // confirm=auto：这些不是「等你的决定」，只是「手上还有没处理的老问题」。
      // 说成「等你拿主意」会让用户以为有活要干，而去点它又什么都点不了。
      if (!askHuman) {
        return open === 1
          ? '有 1 个老问题在手上，我按判定往下走'
          : `有 ${open} 个老问题在手上，我按判定往下走`
      }
      // 一件和几件，说法不一样；「待你确认」换成更直白的「等你拿主意」
      return open === 1
        ? '有 1 件事等你拿主意，你还没回复'
        : `有 ${open} 件事等你拿主意，你还没回复`
    }
    if (kind === 'failed') return '这个状态暂时读不到，可能文件坏了'
    return '还没读到状态'
  }

  /**
   * Counts breakdown for the sidebar detail line; '' when there is none to show.
   * @returns {string}
   */
  function detail() {
    if (facts.counts === null) return ''
    const entries = Object.keys(facts.counts)
      .filter(key => Number.isFinite(facts.counts[key]))
      .map(key => `${STATUS_WORDS[key] ?? key} ${facts.counts[key]}`)
    return entries.join(' / ')
  }

  /**
   * 注入这一轮的那一行（'' 表示这轮不说话）。
   *
   * 与 headline() 同口径：说人话，说清「跟你什么关系、现在能做什么」。
   * 原来的写法有三个毛病：一是「体检周期」是内部词；二是「条待你确认」不知道确认什么；
   * 三是「这也不等于项目没问题」这种自我辩解放在侧栏里只会让人更糊涂。
   */
  function render() {
    if (kind === 'not_started') {
      return `${LABEL}这项目还没查过代码里的老问题。${OFFER_SCAN}`
    }
    if (kind === 'clear') {
      // auto 下连「没有需要你拿主意的」也不该说——那句仍然暗示「本来可能有」，
      // 而 auto 的意思是这件事根本不归人管。说「没有遗留老问题」就够。
      return askHuman
        ? `${LABEL}老问题查过了，没有需要你拿主意的（累计查过 ${facts.total} 项）`
        : `${LABEL}老问题查过了，没有遗留的（累计查过 ${facts.total} 项）`
    }
    if (kind === 'pending') {
      const head = !askHuman
        ? (facts.open === 1
            ? `${LABEL}有 1 个老问题在手上（confirm=auto，不用你点头，我按判定往下走）`
            : `${LABEL}有 ${facts.open} 个老问题在手上（confirm=auto，不用你点头，我按判定往下走）`)
        : (facts.open === 1
            ? `${LABEL}有 1 件事等你拿主意，你还没回复`
            : `${LABEL}有 ${facts.open} 件事等你拿主意，你还没回复`)
      const top = topTitles(lastResult)
      return top ? `${head}：${top}` : head
    }
    // 失败也要把「为什么读不到」带出去：spill 信封读不回时理由里有路径，
    // 只说「可能文件坏了」会让人去查错地方。
    if (kind === 'failed') {
      return reason.length > 0
        ? `${LABEL}这个状态暂时读不到：${reason}`
        : `${LABEL}这个状态暂时读不到，可能文件坏了`
    }
    return ''
  }

  /**
   * @param {string} [trigger]
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<string>}
   */
  async function refresh(trigger = 'manual', { force = false } = {}) {
    if (running) return lastLine
    if (!force && lastAt !== 0 && Date.now() - lastAt < intervalMs) return lastLine
    if (backend === null || typeof backend?.call !== 'function') {
      kind = 'failed'
      reason = '内核不可用，读不到治理台账'
      lastError = reason
      lastLine = render()
      return lastLine
    }
    running = true
    try {
      const result = await backend.call(
        'coderef_gov_issues',
        { project_path: projectRoot(), view: 'open', background: false },
        { timeoutMs: deadlineMs },
      )
      const verdict = classify(result)
      kind = verdict.kind
      facts = { open: verdict.open, confirmed: verdict.confirmed, total: verdict.total, counts: verdict.counts }
      reason = verdict.reason
      // 记账的是解包后的载荷：信封里没有 issues，靠它画不出可签字的条目。
      lastResult = verdict.payload ?? null
      lastLine = render()
      lastAt = Date.now()
      lastError = verdict.kind === 'failed' ? verdict.reason : ''
      stale = false
      log?.debug?.(`coderef-dsh: 治理摘要已刷新（${trigger}）${lastLine ? ` — ${lastLine}` : '（无可注入内容）'}`)
      // 「有 N 件待你确认」是新事实；同一个 N 重复读到只是同一件事。
      // 事件按签名去重，否则 120 秒一次的心跳会把消费者刷满。
      const pendingKey = kind === 'pending' ? `pending:${facts.open}` : ''
      if (pendingKey.length > 0 && pendingKey !== lastPendingKey) {
        lastPendingKey = pendingKey
        onEvent?.('governance.pending', {
          source: 'probe',
          open: facts.open,
          total: facts.total,
          counts: facts.counts === null ? null : { ...facts.counts },
        })
      } else if (pendingKey.length === 0) {
        lastPendingKey = ''
      }
    } catch (error) {
      lastError = String(error?.message ?? error)
      // A transient read failure keeps the previous conclusion rather than
      // replacing it with a guess; status().stale tells the caller it is old.
      stale = lastLine !== ''
      if (!stale) {
        kind = 'failed'
        facts = { open: null, confirmed: null, total: null, counts: null }
        reason = `读取失败：${lastError}`
        lastLine = render()
      }
      log?.warn?.(`coderef-dsh: 治理摘要采集失败：${lastError}`)
    } finally {
      running = false
    }
    return lastLine
  }

  return {
    refresh,
    /** One line for the next turn, or '' when there is nothing true to say. */
    summary: () => lastLine,
    /** @returns {{ kind: string, status: string, summary: string, detail: string, line: string, open: number | null, confirmed: number | null, total: number | null, counts: Record<string, number> | null, nextStep: string, reason: string, stale: boolean, lastAt: number, lastError: string, pending: boolean }} */
    status: () => ({
      kind,
      // 四态渲染直接可用的状态词：未启动是"不适用"之外的诚实区分由 kind 承担。
      status: kind === 'not_started' ? 'not_applicable'
        : kind === 'pending' ? 'attention'
          : kind === 'clear' ? 'ok'
            : 'unknown',
      summary: headline(),
      detail: detail(),
      line: lastLine,
      open: facts.open,
      confirmed: facts.confirmed,
      total: facts.total,
      counts: facts.counts === null ? null : { ...facts.counts },
      nextStep: kind === 'not_started' ? OFFER_SCAN : '',
      reason,
      stale,
      lastAt,
      lastError,
      pending: running,
      // 可签字条目：只给 id + title，且只给 Detected（等人确认）的。
      // 前端靠这个才画确认按钮——没有 id 就不画，不能让人点一个签不了的按钮。
      // Confirmed/Fixing 已在途，Archived/Rejected 是终态，都不该再等人签。
      signable: Array.isArray(lastResult?.issues)
        ? lastResult.issues
          .filter(issue => issue?.status === 'Detected' && String(issue?.id ?? '').trim() !== '')
          .map(issue => ({
            id: String(issue.id).trim(),
            title: String(issue.title ?? '').trim(),
          }))
          .filter(item => item.title !== '')
        : [],
    }),
  }
}

/**
 * Read a kernel answer into one of four honest states.
 *
 * All-zero counts mean the ledger has never held an item — "never started",
 * not "clean". A non-zero history with an empty open view means the cycle ran
 * and nothing is waiting. Anything malformed is reported as unreadable.
 *
 * 先解包再判：协议层 spill 信封（`{note,file_path,chars}`）里没有 ok / count /
 * status_counts，不解包就会把一份正常答案判成「内核没有以 ok:true 回答」。
 * 信封读不回时同样按 failed 处理，理由里写明路径——那是「读不回」，不是
 * 「治理库为空」。
 *
 * @param {any} result
 * @returns {{ kind: 'not_started' | 'clear' | 'pending' | 'failed', open: number | null, confirmed: number | null, total: number | null, counts: Record<string, number> | null, reason: string, payload: any }}
 */
function classify(raw) {
  const empty = { open: null, confirmed: null, total: null, counts: null, payload: null }
  const read = unpackSpill(raw)
  if (read.kind === 'unreadable') {
    return { kind: 'failed', ...empty, reason: spillUnreadableReason(read, '治理台账') }
  }
  const result = read.value
  const payload = result
  if (!isObject(result)) {
    return { kind: 'failed', ...empty, reason: '内核没有返回治理台账（返回值不是对象）' }
  }
  if (result.ok !== true) {
    const why = typeof result.error === 'string' && result.error.length > 0 ? result.error : '内核没有以 ok:true 回答'
    return { kind: 'failed', ...empty, payload, reason: why }
  }
  if (!Array.isArray(result.issues)) {
    return { kind: 'failed', ...empty, payload, reason: '返回体缺少工作项列表' }
  }
  if (!Number.isInteger(result.count) || result.count < 0) {
    return { kind: 'failed', ...empty, payload, reason: '返回体缺少在途条数' }
  }
  if (!isObject(result.status_counts)) {
    return { kind: 'failed', ...empty, payload, reason: '返回体缺少状态分布' }
  }

  /** @type {Record<string, number>} */
  const counts = {}
  let total = 0
  for (const [key, value] of Object.entries(result.status_counts)) {
    const n = Number(value)
    if (!Number.isFinite(n)) continue
    counts[key] = n
    total += n
  }
  // An empty distribution is not "never started" — it is an answer we cannot read.
  if (Object.keys(counts).length === 0) {
    return { kind: 'failed', ...empty, payload, reason: '状态分布是空的，无法判断治理是否启动过' }
  }
  const confirmed = Number.isFinite(counts.Confirmed) ? counts.Confirmed : null

  if (total === 0) {
    return { kind: 'not_started', open: 0, confirmed: 0, total: 0, counts, payload, reason: '治理库没有任何工作项：体检周期从未建立过' }
  }
  if (result.count === 0) {
    return { kind: 'clear', open: 0, confirmed, total, counts, payload, reason: '治理跑过了，本视图内没有待确认项' }
  }
  return {
    kind: 'pending',
    open: result.count,
    confirmed,
    total,
    counts,
    payload,
    reason: `${result.count} 条待确认`,
  }
}

/**
 * Up to three pending titles, so the injected line says what is waiting —
 * without a status-count dump the user cannot act on.
 * @param {any} result
 * @returns {string}
 */
function topTitles(result) {
  if (!isObject(result) || !Array.isArray(result.issues)) return ''
  // 原来拼成「medium|同构重复（孪生）: 符号 isObject 在 context,resident」——
  // 用户不知道 medium 是什么、也不知道「孪生」在说什么。改成：先说这事的后果，再点名。
  return result.issues.slice(0, 3).map(issue => explainIssue(issue)).filter(Boolean).join('；')
}

/** 一条治理问题的人话解释：说清「会有什么后果」，而不是报等级。 */
function explainIssue(issue) {
  const title = String(issue?.title ?? '').trim()
  if (title.length === 0) return ''
  // 「同构重复（孪生）」= 同一段逻辑抄了两份，改一处漏一处
  if (/同构重复|孪生|duplicat/i.test(title)) {
    const where = String(issue?.title ?? '').match(/在\s*([\w,./\s]+)$/)?.[1]?.trim() ?? ''
    return where.length > 0
      ? `同一段代码抄了两份（${where.slice(0, 30)}），改一处会漏另一处`
      : '同一段代码抄了两份，改一处会漏另一处'
  }
  // 「异常规模模块」= 一个文件太胖，什么都往里塞
  if (/规模|过大|god|上帝/i.test(title)) {
    const name = String(issue?.title ?? '').match(/模块\s*([\w./-]+)/)?.[1] ?? ''
    return name.length > 0
      ? `有一块特别大（${name.slice(0, 30)}），什么都往里塞，改起来容易牵连别处`
      : '有一块特别大，什么都往里塞，改起来容易牵连别处'
  }
  // 其余：原样给标题，但不带等级前缀
  return title.length > 40 ? `${Array.from(title).slice(0, 39).join('')}…` : title
}

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
