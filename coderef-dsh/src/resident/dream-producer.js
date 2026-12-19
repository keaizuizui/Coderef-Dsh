/**
 * Dream, production side.
 *
 * `resident/dream.js` 回答的是「要不要补一条 pitfall 笔记」——那是梦的主线，
 * 一轮一条、按新材料判断。它还留下两件事没人做：
 *   - **草稿链（P2）**：`review_draft` / `refactor_draft` / `asset_candidate` /
 *     `noise_proposal` 四种 job 平时没人叫，草稿目录永远是空的，而模型侧
 *     `coderef_dream(action=drafts)` 又只能读到空；
 *   - **评估回放（P3）**：`eval_replay` 是**确定性指标**（有 Key 时只多一段
 *     软摘要），不需要模型参与，却也没人按周期跑。
 *
 * 这个模块就是这两件事的常驻生产者。四条边界，每一条都对应一个会失控的点：
 *
 * 1. **与主 runner 双跑**：两条路径都可能在同一个时刻决定动手，而一次梦是
 *    一笔真实账单。共用 `dream-lock.js` 的文件锁，谁先拿到谁跑。
 * 2. **草稿生成会越攒越多**：草稿要人确认才能落地，没人确认时它只会堆积。
 *    超过 50 份就暂停生成（只暂停，**绝不删文件**——那是用户的待办）。
 * 3. **失败重试会变成死循环**：连续失败 2 次就退避 2 个间隔；`SKIP`（没有
 *    LLM Key）不是失败，不触发退避，也不该被记成错误。
 * 4. **预算**：草稿 6 小时一次、每会话 1 次、当日 2 次；`eval_replay` 24 小时
 *    最多 1 次。预算是硬的——「今天已经跑过了」不能靠模型自觉。
 *
 * 它只决定「跑哪个 job、什么时候跑」；梦怎么做仍然是内核的事。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { createDreamLock } from './dream-lock.js'

/** 草稿类 job，按这个顺序轮转：一轮一种，四种都轮到再从头。 */
export const DRAFT_JOBS = Object.freeze([
  'review_draft',
  'refactor_draft',
  'asset_candidate',
  'noise_proposal',
])

/** 维护类 job：确定性指标，LLM 只是可选的软摘要。 */
export const EVAL_JOB = 'eval_replay'

/**
 * 草稿生成间隔：6 小时。比主 runner 的 2 小时保守，因为草稿要人确认，
 * 半天一份已经超过大多数人的消化速度。
 */
const DEFAULT_DRAFT_INTERVAL_MS = 6 * 3600_000
/** 每会话（本插件进程）最多生成 1 份草稿。 */
const DEFAULT_MAX_PER_SESSION = 1
/** 当日最多 2 份：重启会开新会话，这条是跨重启的硬上限。 */
const DEFAULT_MAX_PER_DAY = 2
/** 评估回放 24 小时最多一次。 */
const DEFAULT_EVAL_INTERVAL_MS = 24 * 3600_000
/** 草稿堆积上限：超过就暂停生成（不删）。 */
const DEFAULT_MAX_DRAFTS = 50
/** 连续失败几次开始退避、退避几个间隔。 */
const DEFAULT_FAILURE_THRESHOLD = 2
const DEFAULT_BACKOFF_INTERVALS = 2
/** 一次 job 的截止时间：比主 runner 长一点，草稿类要读完上下文。 */
const DEFAULT_DEADLINE_MS = 300_000
/** 后台节拍：只是本地判断该不该跑，不调模型，可以短。 */
const DEFAULT_POLL_MS = 30 * 60_000
/** 启动后先等内核就绪。 */
const DEFAULT_WARMUP_MS = 60_000

/**
 * 本地日期键（`YYYY-MM-DD`）。用本地时区：用户说的「今天」是本地的今天。
 * @param {number} at
 * @returns {string}
 */
function dayKeyOf(at) {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * @param {any} value
 * @returns {any}
 */
function parse(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/**
 * 梦生产的两个开关怎么落到生产器上——宿主只调这一个函数决定「要不要构造生产器」。
 *
 * 三条口径（顺序不能换）：
 *   1. `dreamAutoRun` 不是 true → 返回 null，生产器根本不构造（草稿与评估都不跑）；
 *   2. 总开关开、`dreamAutoDraft` 不是 true → 只跑评估回放（确定性指标），不生产草稿；
 *   3. 两个都 true → 草稿 + 评估回放。
 *
 * `dreamAutoDraft: true` 而没有 `dreamAutoRun` 时**不生效**：它不是绕过总开关的旁路。
 *
 * @param {{ dreamAutoRun?: boolean, dreamAutoDraft?: boolean, dreamAutoReplay?: boolean }} [options]
 * @returns {{ drafts: boolean, evalReplay: boolean } | null}
 */
export function producerGates({ dreamAutoRun, dreamAutoDraft, dreamAutoReplay } = {}) {
  if (dreamAutoRun !== true) return null
  return { drafts: dreamAutoDraft === true, evalReplay: dreamAutoReplay !== false }
}

/**
 * @typedef {object} DreamProducerOptions
 * @property {boolean} [drafts] 是否生产草稿（`dreamAutoDraft`；只在 dreamAutoRun 下才可能为 true）
 * @property {boolean} [evalReplay] 是否跑评估回放（默认 true：它不依赖 LLM）
 * @property {number} [draftIntervalMs]
 * @property {number} [evalIntervalMs]
 * @property {number} [maxPerSession]
 * @property {number} [maxPerDay]
 * @property {number} [maxDrafts]
 * @property {number} [deadlineMs]
 * @property {number} [pollMs]
 * @property {number} [warmupMs]
 * @property {string | null} [statePath] 生产状态落点；null 表示不落盘（单测用）
 * @property {() => number} [now]
 * @property {(record: object) => void | null} [recordRun]
 * @property {() => string} [busy] 忙碌门：宿主自动审计/常驻扫描/建图在跑时返回原因
 */

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.log]
 * @param {DreamProducerOptions} [options.options]
 * @returns {{
 *   due: () => { job: string, kind: 'draft' | 'eval' } | null,
 *   maybeProduce: (trigger?: string) => Promise<boolean>,
 *   startBackground: () => { started: boolean, timer: any },
 *   stop: () => void,
 *   dispose: () => void,
 *   status: () => object,
 *   summary: () => string,
 * }}
 */
export function createDreamProducer({ backend, projectRoot, log, options } = {}) {
  const {
    drafts = false,
    evalReplay = true,
    draftIntervalMs = DEFAULT_DRAFT_INTERVAL_MS,
    evalIntervalMs = DEFAULT_EVAL_INTERVAL_MS,
    maxPerSession = DEFAULT_MAX_PER_SESSION,
    maxPerDay = DEFAULT_MAX_PER_DAY,
    maxDrafts = DEFAULT_MAX_DRAFTS,
    failureThreshold = DEFAULT_FAILURE_THRESHOLD,
    backoffIntervals = DEFAULT_BACKOFF_INTERVALS,
    deadlineMs = DEFAULT_DEADLINE_MS,
    pollMs = DEFAULT_POLL_MS,
    warmupMs = DEFAULT_WARMUP_MS,
    statePath,
    now = () => Date.now(),
    recordRun,
    busy,
  } = options ?? {}

  const root = () => (typeof projectRoot === 'function' ? projectRoot() : projectRoot) ?? ''
  const statePathOf = () => (statePath === null
    ? ''
    : (typeof statePath === 'string' && statePath.length > 0
      ? statePath
      : join(root(), '.coderef', 'dsh', 'dream-producer.json')))

  /** @type {{ cursor: number, lastDraftAt: number, lastEvalAt: number, dayKey: string, dayDrafts: number, failures: number, backoffUntil: number }} */
  let state = {
    cursor: 0,
    lastDraftAt: 0,
    lastEvalAt: 0,
    dayKey: dayKeyOf(now()),
    dayDrafts: 0,
    failures: 0,
    backoffUntil: 0,
  }

  // 状态要跨重启：否则每次重启都会把「今日 2 次」和轮转位置忘掉，
  // 结果变成「谁重启谁先跑 review_draft」。
  try {
    const file = statePathOf()
    if (file.length > 0 && existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      if (saved !== null && typeof saved === 'object') {
        state = {
          cursor: Number.isFinite(Number(saved.cursor)) ? Number(saved.cursor) : 0,
          lastDraftAt: Number(saved.lastDraftAt) || 0,
          lastEvalAt: Number(saved.lastEvalAt) || 0,
          dayKey: typeof saved.dayKey === 'string' ? saved.dayKey : dayKeyOf(now()),
          dayDrafts: Number(saved.dayDrafts) || 0,
          failures: Number(saved.failures) || 0,
          backoffUntil: Number(saved.backoffUntil) || 0,
        }
      }
    }
  } catch (error) {
    // 坏状态文件只让它「今天重新算」，不能让生产停摆。
    log?.debug?.(`coderef-dsh: dream-producer 状态读不出来：${String(error?.message ?? error)}`)
  }

  function persist() {
    const file = statePathOf()
    if (file.length === 0) return
    const dir = root()
    if (typeof dir !== 'string' || dir.length === 0 || !existsSync(dir)) return
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`)
    } catch (error) {
      log?.debug?.(`coderef-dsh: dream-producer 状态写不进去：${String(error?.message ?? error)}`)
    }
  }

  // 跨进程/跨模块互斥：与 resident/dream.js 共用同一把锁。
  const lock = createDreamLock({ path: join(root(), '.coderef', 'dsh', 'dream.lock'), now })

  /** 每会话（本进程）已经跑过的草稿数；不落盘，重启即新会话。 */
  let sessionDrafts = 0
  let inFlight = false
  let paused = false
  let lastJob = ''
  let lastStatus = ''
  let lastError = ''
  let lastSummary = ''

  function today() {
    const key = dayKeyOf(now())
    if (state.dayKey !== key) {
      state.dayKey = key
      state.dayDrafts = 0
      persist()
    }
    return state.dayDrafts
  }

  /**
   * 只做本地判断：现在该跑哪个 job、或者什么都不该跑。
   * 不调内核（那要花钱/花时间），所以可以在每拍无条件调用。
   *
   * @returns {{ job: string, kind: 'draft' | 'eval' } | null}
   */
  function due() {
    const at = now()
    if (state.backoffUntil > at) return null
    if (evalReplay && at - state.lastEvalAt >= evalIntervalMs) {
      return { job: EVAL_JOB, kind: 'eval' }
    }
    if (!drafts) return null
    if (sessionDrafts >= maxPerSession) return null
    if (today() >= maxPerDay) return null
    if (at - state.lastDraftAt < draftIntervalMs) return null
    const job = DRAFT_JOBS[state.cursor % DRAFT_JOBS.length]
    return { job, kind: 'draft' }
  }

  /**
   * 问内核「现在有多少份草稿」。用模型侧同一个只读入口（`action=status`），
   * 这样上限判据与用户看到的数字永远是同一份。
   *
   * @returns {Promise<number | null>} 读不到时返回 null（不猜 0）
   */
  async function draftCount() {
    try {
      const body = parse(await backend.call(
        'coderef_dream',
        { action: 'status', project_path: root() },
        { timeoutMs: 30_000 },
      ))
      const total = Number(body?.drafts?.total)
      return Number.isFinite(total) && total >= 0 ? Math.floor(total) : null
    } catch (error) {
      log?.debug?.(`coderef-dsh: dream-producer 读草稿数失败：${String(error?.message ?? error)}`)
      return null
    }
  }

  const record = recordRun === undefined
    ? (entry) => {
      const dir = root()
      if (typeof dir !== 'string' || dir.length === 0 || !existsSync(dir)) return
      const file = join(dir, '.coderef', 'dsh', 'dream-runs.jsonl')
      try {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, `${JSON.stringify(entry)}\n`, { flag: 'a' })
      } catch (error) {
        log?.debug?.(`coderef-dsh: dream-producer 记录写不进去：${String(error?.message ?? error)}`)
      }
    }
    : recordRun
  const note = (status, extra = {}) => record?.({
    ts: new Date(now()).toISOString(),
    trigger: 'producer',
    job: lastJob,
    status,
    ...extra,
  })

  /** 成功/跳过都算「这一轮用掉了」，只有失败才累积退避。 */
  function consume(plan, status) {
    if (plan.kind === 'draft') {
      state.lastDraftAt = now()
      state.dayDrafts += 1
      sessionDrafts += 1
      if (status === 'ok') state.cursor += 1
    } else {
      state.lastEvalAt = now()
    }
  }

  /**
   * 失败：累积次数、必要时退避，但**不消耗预算**。
   *
   * 不写 lastDraftAt / lastEvalAt 是关键：写了就等于「这次算跑过了」，
   * 一次内核抖动会让下一轮草稿推迟一整个间隔（6h/24h），预算从「今天该做
   * 的事」变成「今天已经做过的事」。真正的预算只由 ok/SKIP 消耗（consume）。
   */
  function failed(plan, error) {
    state.failures += 1
    lastStatus = 'error'
    lastError = error
    if (state.failures >= failureThreshold) {
      // 退避按这一类 job 自己的间隔算：草稿 6 小时 → 退 12 小时；
      // 评估回放 24 小时 → 退 48 小时。用错间隔会让重试比预算还频繁。
      const interval = plan.kind === 'draft' ? draftIntervalMs : evalIntervalMs
      state.backoffUntil = now() + backoffIntervals * interval
      state.failures = 0
    }
    lastSummary = `[梦·生产] ${plan.job} 失败：${error}`
    log?.warn?.(`coderef-dsh: dream-producer ${plan.job} 失败：${error}`)
    note('error', { error })
  }

  /**
   * 跑一次生产（草稿或评估回放）。永不抛出：一次生产失败只损失一次生产。
   * @param {string} [trigger]
   * @returns {Promise<boolean>} 是否真的跑了一次内核 job
   */
  async function maybeProduce(trigger = 'background') {
    if (!drafts && !evalReplay) return false
    if (inFlight) return false
    // 忙碌门放在 due() 之前：due 只是本地判断，free；但拿锁之后就要问内核
    // （草稿数 / run），那时宿主正忙就该整拍让位，而不是排队等资源。
    const busyNow = typeof busy === 'function' ? String(busy() ?? '') : ''
    if (busyNow.length > 0) {
      log?.info?.(`coderef-dsh: dream-producer 让位（${busyNow}），这一拍不生产`)
      return false
    }
    const plan = due()
    if (plan === null) return false

    inFlight = true
    try {
      // 先拿锁再问内核：没拿到锁的那一方连一次 status 都不该发。
      if (!lock.acquire()) {
        log?.debug?.(`coderef-dsh: dream-producer 让位（锁被 ${lock.path} 的另一个梦占用）`)
        return false
      }

      // 草稿堆积：只暂停，不删。删掉的是用户的待确认清单。
      if (plan.kind === 'draft') {
        const total = await draftCount()
        if (total === null) {
          failed(plan, '读不到草稿数量，无法核对上限，本轮不生成')
          persist()
          return false
        }
        if (total >= maxDrafts) {
          paused = true
          lastJob = plan.job
          lastStatus = 'paused'
          lastError = ''
          lastSummary = `[梦·生产] 已有 ${total} 份草稿，暂停生成（不会删除任何草稿）`
          log?.info?.(`coderef-dsh: ${lastSummary}`)
          state.lastDraftAt = now()
          note('paused', { drafts: total })
          persist()
          return false
        }
        paused = false
      }

      lastJob = plan.job
      const body = parse(await backend.call(
        'coderef_dream',
        { action: 'run', project_path: root(), job: plan.job, background: false },
        { timeoutMs: deadlineMs },
      ))

      if (body === null || typeof body !== 'object') {
        failed(plan, '内核返回了非结构化结果')
        persist()
        return false
      }

      const status = String(body.status ?? '')
      if (status === 'ok') {
        consume(plan, 'ok')
        state.failures = 0
        lastStatus = 'ok'
        lastError = ''
        lastSummary = plan.kind === 'draft'
          ? `[梦·生产] ${plan.job} 草稿已生成（待人工确认）`
          : `[梦·生产] ${EVAL_JOB} 评估回放已更新`
        log?.info?.(`coderef-dsh: dream-producer ${plan.job} ok（${trigger}）`)
        note('ok')
        persist()
        return true
      }

      if (status === 'SKIP') {
        // 没有 LLM Key 是事实，不是故障：不累积失败，也不再每拍重试。
        consume(plan, 'SKIP')
        lastStatus = 'SKIP'
        lastError = ''
        lastSummary = `[梦·生产] ${plan.job} 跳过：${String(body.reason ?? '无有效 LLM 配置')}`
        log?.info?.(`coderef-dsh: dream-producer ${plan.job} skipped`)
        note('SKIP', { reason: String(body.reason ?? '') })
        persist()
        return true
      }

      failed(plan, String(body.error ?? `未知状态：${status || '空'}`))
      persist()
      return false
    } catch (error) {
      failed(plan, String(error?.message ?? error))
      persist()
      return false
    } finally {
      lock.release()
      inFlight = false
    }
  }

  /** 一条定时器链：上一拍结束才安排下一拍，不会叠。 */
  let timer = null
  let running = false

  async function tick() {
    try {
      await maybeProduce('background')
    } catch (error) {
      // `maybeProduce` 已吞异常；这一层防的是以后改成「忘了吞」。
      log?.debug?.(`coderef-dsh: dream-producer tick 失败：${String(error?.message ?? error)}`)
    } finally {
      if (running) {
        timer = setTimeout(() => { void tick() }, pollMs)
        timer.unref?.()
      }
    }
  }

  /**
   * 打开后台生产。没开 `dreamAutoRun` 时调用方根本不会构造本对象；
   * 这里再挡一次，避免以后有人直接 new 出对象就默认开始花钱。
   * @returns {{ started: boolean, timer: any }}
   */
  function startBackground() {
    if (running) return { started: false, timer }
    if (!drafts && !evalReplay) return { started: false, timer: null }
    running = true
    timer = setTimeout(() => { void tick() }, warmupMs)
    timer.unref?.()
    log?.info?.(
      `coderef-dsh: dream-producer 已启动（草稿 ${drafts ? '开' : '关'}，评估回放 ${evalReplay ? '开' : '关'}，每 ${Math.round(pollMs / 60000)} 分钟看一次）`,
    )
    return { started: true, timer }
  }

  function stop() {
    running = false
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  return {
    due,
    maybeProduce,
    startBackground,
    stop,
    dispose: stop,

    /** 一行状态，供日志与调试；注入不走它（梦的只读入口是 coderef_dream）。 */
    summary() {
      return lastSummary
    },

    status() {
      return {
        drafts,
        evalReplay,
        paused,
        sessionDrafts,
        draftsToday: today(),
        maxPerDay,
        maxPerSession,
        maxDrafts,
        cursor: state.cursor,
        lastJob,
        lastStatus,
        lastError,
        failures: state.failures,
        backoffUntil: state.backoffUntil,
        running: inFlight,
      }
    },
  }
}
