/**
 * Dream, trigger side.
 *
 * The kernel already knows how to dream; what the old host could not do was
 * start one without the model asking. This runner is that missing trigger: at a
 * quiet moment it asks the kernel whether a dream is due, and only then spends
 * an LLM call on one.
 *
 * Three rules, all learned from running an LLM-backed job from a host hook:
 *   - never block or throw into the caller; a failed dream costs a dream, not a turn;
 *   - never re-enter; two hooks can fire close together and both think it is time;
 *   - never run unbounded; a session gets `maxRuns` real dreams, not one per turn.
 *
 * The kernel owns the dream. This module owns only the decision to ask.
 *
 * Why there is a background path at all: the only trigger was the host's
 * `pre-step` hook, and a hook fires when someone speaks. That makes the
 * observer a chat feature — no conversation, no `pre-step`, no dream, which is
 * exactly how a project's DREAM.md sat unchanged for ten days. A resident
 * observer has to look when nobody is looking, so `startBackground()` arms a
 * timer that asks `due()` on its own clock. It is off by default and needs
 * `background:true`: a timer that spends the user's LLM credit at 3 a.m. must
 * be opted into, never inherited from a default.
 *
 * 12-08 补的两个窟窿（都是「有代码但没生效」）：
 *   1. 外部材料原来只有「静默够久」一条路。埋头写代码时每写一次就刷新
 *      `lastExternalAt`，静默永远不满足；而兜底用的 `activeSince` 只在
 *      `markActivity`（有人说话）时置位，于是「只写不说」等于一次都不醒。
 *      现在外部材料有自己的连续起点 `externalSince`，超过 `maxActiveMs`
 *      强制整理一次——与对话那条路径同一条规矩，不是新规矩。
 *   2. 内核的 MCP 处理函数把 trigger 写死成 "manual"（coderef-ai/core/
 *      handlers_misc.py 的 `_dream`），所以无论谁触发，内核运行记录都写着
 *      manual。宿主侧因此自己留一份记录：`.coderef/dsh/dream-runs.jsonl`，
 *      外加 summary 的 `[梦·自动]` 前缀，让「自动醒的」可被核对。
 */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { createDreamLock } from './dream-lock.js'
import { createWakeGate } from './triggers.js'

/** Below this gap between runs, another dream would mostly repeat the last one. */
const DEFAULT_MIN_INTERVAL_MS = 2 * 3600_000
/** Real dreams cost an LLM call, so a session gets one unless told otherwise. */
const DEFAULT_MAX_RUNS = 1
/** The kernel's default job: pitfalls are the notes most worth having unprompted. */
const DEFAULT_JOB = 'pitfall'
/** A dream still running after this long is abandoned rather than awaited forever. */
const DEFAULT_DEADLINE_MS = 240_000
/** Let the kernel finish starting before the first background check knocks. */
const DEFAULT_BACKGROUND_WARMUP_MS = 30_000
/**
 * 轮询节拍：只是本地判断有没有新材料，不调模型，所以可以短。
 * 这是「多久看一眼」的节拍，不是「多久梦一次」的间隔——后者由内核 due + minIntervalMs 决定。
 */
const DEFAULT_BACKGROUND_POLL_MS = 600_000
/**
 * 静默期：最后一次活动之后多久才算「这一轮干完了」。
 * 太短会在连续编码中途叫醒（整理半成品）；太长则新结论迟迟不沉淀。
 */
const DEFAULT_QUIET_MS = 30 * 60_000
/**
 * 连续活动上限：高强度编程时活动不断、静默期永远不满足，
 * 若无此上限，梦会一整天不醒（材料越攒越多，反而更值得整理一次）。
 */
const DEFAULT_MAX_ACTIVE_MS = 4 * 3600_000
/**
 * 内核状态读不出来时的短退避：60 秒起、指数增长。
 *
 * 为什么要短：读 status 只是一次本地调用，内核还在启动时失败几秒很正常；
 * 用 2 小时的 minInterval 去挡，等于一次启动抖动就让梦半天不醒。
 */
const DEFAULT_UNKNOWN_BACKOFF_MS = 60_000
/** 短退避最多累计 5 次（60s → 960s），之后按 960s 稳定重试，不再翻倍。 */
const DEFAULT_MAX_UNKNOWN_ATTEMPTS = 5

/**
 * @typedef {object} DreamRunnerOptions
 * @property {number} [minIntervalMs] minimum gap between real runs
 * @property {number} [maxRuns] real runs allowed in this session
 * @property {string} [job] kernel dream job name
 * @property {number} [deadlineMs] per-run kernel timeout
 * @property {boolean} [enabled] master switch, so a host can turn dreaming off
 * @property {boolean} [background] opt in to the timer that wakes the dream with no conversation
 * @property {number} [backgroundIntervalMs] how often the background path asks `due()`
 * @property {number} [backgroundWarmupMs] delay before the first background check
 * @property {(record: object) => void | null} [recordRun] 每醒一次写一条记录；
 *   默认写 `<projectRoot>/.coderef/dsh/dream-runs.jsonl`，传 null 可关掉
 * @property {() => string} [busy] 忙碌门：返回非空字符串表示「现在别发内核请求」
 *   （宿主自动审计/常驻扫描/建图在跑），返回值只用于日志
 * @property {number} [unknownBackoffMs] 状态读不出时的首次退避（默认 60s，指数增长）
 * @property {number} [maxUnknownAttempts] 短退避最多累计几次（默认 5）
 */

/**
 * @param {object} options
 * @param {any} options.backend kernel client (`call` is all that is used)
 * @param {string | (() => string)} options.projectRoot governed project
 * @param {any} [options.log]
 * @param {DreamRunnerOptions} [options.options]
 * @returns {{
 *   due: () => Promise<boolean>,
 *   maybeRun: (trigger?: string) => Promise<boolean>,
 *   startBackground: () => { started: boolean, timer: any },
 *   stop: () => void,
 *   dispose: () => void,
 *   summary: () => string,
 *   status: () => object,
 * }}
 */
export function createDreamRunner({ backend, projectRoot, log, options } = {}) {
  const {
    minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
    maxRuns = DEFAULT_MAX_RUNS,
    job = DEFAULT_JOB,
    deadlineMs = DEFAULT_DEADLINE_MS,
    enabled = true,
    // Off unless a host says so: an unattended dream spends real LLM credit.
    background = false,
    // A second path to the same cost never runs tighter than the run gap.
    backgroundIntervalMs = Math.max(DEFAULT_MIN_INTERVAL_MS, minIntervalMs),
    backgroundWarmupMs = Math.min(DEFAULT_BACKGROUND_WARMUP_MS, backgroundIntervalMs),
    // 「有没有新材料」的三段判断，见 hasFreshMaterial()。
    // 轮询节拍远小于 dream 间隔：它只是本地判断，几毫秒，不调模型。
    // 取两者的较小值：调用方若显式给了更紧的 backgroundIntervalMs（例如测试），
    // 轮询就跟上它；否则用默认 10 分钟。
    backgroundPollMs = Math.min(DEFAULT_BACKGROUND_POLL_MS, backgroundIntervalMs),
    quietMs = DEFAULT_QUIET_MS,
    maxActiveMs = DEFAULT_MAX_ACTIVE_MS,
    // 时钟可注入：拿真实 setTimeout 卡毫秒阈值在负载下必然 flaky，
    // 测试用假时钟才能把「静默期」「连续活动上限」这两条边界测准。
    now = () => Date.now(),
    // 记录入口可注入：单测用回调断言「自动醒留下了 trigger=background 的痕迹」，
    // 不去碰真实磁盘；生产默认写项目内的 jsonl（见 defaultRecordRun）。
    recordRun,
    // 忙碌门：宿主有别的重活（自动审计、常驻扫描、建图）时不发内核请求。
    busy,
    unknownBackoffMs = DEFAULT_UNKNOWN_BACKOFF_MS,
    maxUnknownAttempts = DEFAULT_MAX_UNKNOWN_ATTEMPTS,
    // 事件出口（实验用，默认无）：每次「醒过」都发一条 dream.finished，
    // 成功 / SKIP / 失败都算一次结局，外部消费者据此判断闭环走到哪一步。
    onEvent,
  } = options ?? {}

  let runs = 0
  let lastAt = 0
  let lastStatus = ''
  let lastError = ''
  let lastSummary = ''
  /** Reserved before the first await so two concurrent callers cannot both run. */
  let inFlight = false
  /** 状态读不出来的连续次数与「这之前别再问」的时刻。 */
  let unknownAttempts = 0
  let unknownUntil = 0

  /**
   * 活动信号：什么时候有新材料需要整理。
   *
   * 内核的 `_is_due` 只看时间（core/dream.py:790，min_interval_hours 默认 6），
   * 完全不问「有没有新东西」。所以插件侧必须自己判一层，否则：
   *   - 长期不编程 → 时间一到就空转一次 LLM（纯烧钱）
   *   - 高强度编程 → 干到一半被叫醒，整理的是半成品
   *
   * 判据本身抽到 `resident/triggers.js` 的 `createWakeGate`：巡检与图谱两条线
   * 也要用同一份，避免各写一套间隔后出现「只写代码不说话就永远不醒」的分叉。
   */
  const wake = createWakeGate({ quietMs, maxActiveMs, now })

  /** Sibling modules pass a getter; a plain string is accepted for direct use. */
  function root() {
    return typeof projectRoot === 'function' ? projectRoot() : projectRoot
  }

  /**
   * 与生产器（`resident/dream-producer.js`）共用的锁：两条路径都可能在同一个
   * 时刻决定动手，而一次梦是一笔真实的 LLM 账单。谁先拿到锁谁跑，另一个让位。
   */
  const lock = createDreamLock({ path: join(root(), '.coderef', 'dsh', 'dream.lock'), now })

  /**
   * 默认的宿主侧记录：`<projectRoot>/.coderef/dsh/dream-runs.jsonl`，一行一次。
   *
   * 为什么必须由宿主自己记：内核的 `_dream` 处理函数把 trigger 写死成
   * "manual"，改它要动 coderef-ai（不在本模块的修改范围），所以内核那边的
   * 运行记录永远分不出「自动醒」和「人叫醒」。这条 jsonl 是宿主能提供的、
   * 可核对的那一份：trigger 字段如实写 background。
   *
   * 三条克制：项目根不存在（单测的 '/proj'）就什么也不写；写失败只留 debug，
   * 记录丢一次远好过让一次梦因为 IO 失败而报错。
   * @param {object} record
   */
  function defaultRecordRun(record) {
    const dir = root()
    if (typeof dir !== 'string' || dir.length === 0 || !existsSync(dir)) return
    const file = join(dir, '.coderef', 'dsh', 'dream-runs.jsonl')
    try {
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    } catch (error) {
      log?.debug?.(`coderef-dsh: dream 运行记录写不进去：${String(error?.message ?? error)}`)
    }
  }

  /** `recordRun: null` 表示显式关掉；undefined 用默认落盘。 */
  const record = recordRun === undefined ? defaultRecordRun : recordRun

  /**
   * The client already parses JSON text blocks, but a future kernel may return a
   * raw string; parse defensively instead of trusting one shape.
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

  /** A count that is safe to print: never NaN, never negative. */
  function count(value) {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }

  /**
   * Ask the kernel whether a dream is worth running.
   *
   * 三态而不是布尔：内核答 `due:false`（没事可做）与「根本读不到内核状态」
   * 是两件不同的事。合成一个 false 会让后者被当成「不due」，于是内核启动抖动
   * 一次，梦就按 minInterval（默认 2 小时）沉默；反过来把 unknown 当 due，
   * 又会在内核还没起来时硬发一次 run。
   *
   * 所以 unknown 走自己的短退避：60s 起、指数增长、最多累计 5 次；期间直接
   * 回 `not_due`（不再追问内核）。读到一次正常应答就清零。
   *
   * @returns {Promise<'due' | 'not_due' | 'unknown'>}
   */
  async function due() {
    if (unknownUntil !== 0 && now() < unknownUntil) return 'not_due'
    try {
      const body = parse(
        await backend.call('coderef_dream', { action: 'status', project_path: root() }),
      )
      if (body === null || typeof body !== 'object') {
        return noteUnknown('内核返回了非结构化的状态')
      }
      unknownAttempts = 0
      unknownUntil = 0
      if (body.due === true) return 'due'
      return count(body?.seeds?.pending) > 0 ? 'due' : 'not_due'
    } catch (error) {
      log?.debug?.(`coderef-dsh: dream status unavailable: ${String(error?.message ?? error)}`)
      return noteUnknown(String(error?.message ?? error))
    }
  }

  /**
   * 记一次「读不到状态」并按次数安排短退避。
   * @param {string} reason
   * @returns {'unknown'}
   */
  function noteUnknown(reason) {
    unknownAttempts = Math.min(unknownAttempts + 1, maxUnknownAttempts)
    const delay = unknownBackoffMs * 2 ** (unknownAttempts - 1)
    unknownUntil = now() + delay
    log?.debug?.(
      `coderef-dsh: dream 状态读不到（第 ${unknownAttempts}/${maxUnknownAttempts} 次），`
      + `${Math.round(delay / 1000)}s 后再问：${reason}`,
    )
    return 'unknown'
  }

  /**
   * 宿主此刻忙不忙。返回非空字符串 = 忙，字符串只用于日志。
   * @returns {string}
   */
  function busyReason() {
    if (typeof busy !== 'function') return ''
    try {
      const reason = busy()
      return typeof reason === 'string' ? reason : ''
    } catch (error) {
      log?.debug?.(`coderef-dsh: dream 忙碌门判断失败（按不忙处理）：${String(error?.message ?? error)}`)
      return ''
    }
  }

  /**
   * Run one dream if every gate allows it. Never throws: a thrown dream is
   * recorded as `lastError` and reported as "did not run".
   * @param {string} [trigger] where the request came from, for logs
   * @returns {Promise<boolean>} true when a kernel run was actually performed
   */
  async function maybeRun(trigger = 'manual') {
    if (!enabled) return false
    if (inFlight) return false
    if (runs >= maxRuns) return false
    if (now() - lastAt < minIntervalMs) return false

    // 忙碌门：宿主正在自动审计/常驻扫描/建图时，梦不发任何内核请求。
    // 为什么要在这里（发请求之前）：一次梦是一笔真实 LLM 账单，和建图抢
    // CPU/磁盘还会互相拖慢；错开一拍的成本远低于两边都慢。
    const busyNow = busyReason()
    if (busyNow.length > 0) {
      log?.info?.(`coderef-dsh: dream 让位（${busyNow}），这一拍不发内核请求`)
      return false
    }

    // Reserved synchronously, before `due()` awaits, or concurrent callers pass
    // the check together and two LLM jobs start.
    // 自动醒要一眼看得出来：注入里的这一行会跟着 summary 进入下一轮。
    const tag = trigger === 'background' ? '[梦·自动]' : '[梦]'
    /** 一次醒只留一条记录：成功、SKIP、失败都算「醒过」，只是结果不同。 */
    const note = (status, extra = {}) => {
      const entry = {
        ts: new Date(now()).toISOString(),
        trigger,
        job,
        status,
        ...extra,
      }
      record?.(entry)
      // 事件与记录同源：同一份结局说给外部听，不另算一遍，避免两处口径不一致。
      onEvent?.('dream.finished', { source: 'runner', ...entry })
    }
    inFlight = true
    try {
      const availability = await due()
      if (availability !== 'due') {
        if (availability === 'unknown') {
          log?.debug?.('coderef-dsh: dream 状态未知，本轮不跑（短退避中）')
        }
        return false
      }

      // due 通过了才去抢锁：抢不到说明生产器正在跑，这一轮让位——不记 runs、
      // 不动 lastAt，下一次（或对方结束后）还有机会。
      if (!lock.acquire()) {
        log?.debug?.(`coderef-dsh: dream 让位（锁被 ${lock.path} 的另一个梦占用）`)
        return false
      }

      lastAt = now()

      // `background:false` is deliberate: the kernel defaults `action=run` to a
      // task id, and a background task would outlive the deadline we enforce here.
      const body = parse(
        await backend.call(
          'coderef_dream',
          { action: 'run', project_path: root(), job, background: false },
          { timeoutMs: deadlineMs },
        ),
      )

      if (body === null || typeof body !== 'object') {
        lastStatus = 'error'
        lastError = '内核返回了非结构化结果'
        lastSummary = `${tag} 补梦失败：${lastError}`
        note('error', { error: lastError })
        return false
      }

      lastStatus = String(body.status ?? '')

      if (body.status === 'ok') {
        const notes = body?.notes ?? {}
        const added = count(notes.added)
        const verified = count(notes.verified)
        const rejected = count(notes.rejected)
        // 预算是「真的做成了一次梦」才扣：失败与 SKIP 都不该消耗 maxRuns，
        // 否则一次内核抖动就会把本会话唯一一次梦用掉。
        runs += 1
        lastError = ''
        lastSummary = `${tag} 补梦完成：新增 ${added} 条（已验证 ${verified}，拒绝 ${rejected}）`
        log?.info?.(`coderef-dsh: dream ran (${trigger}) — ${lastSummary}`)
        note('ok', { added, verified, rejected })
        // 材料已整理：清掉活动标记，免得下一拍把同一批再整理一遍（重复烧钱）。
        wake.reset()
        return true
      }

      if (body.status === 'SKIP') {
        // SKIP is an honest fact ("no LLM key"), not a failure. Recording it as
        // an error would make a correctly-configured-off kernel look broken.
        // 也不算「做成了一次梦」：不扣 runs，否则没配 Key 的会话第一次 SKIP
        // 就把预算用光，配好 Key 之后反而不会再醒。
        lastError = ''
        lastSummary = `${tag} 无有效 LLM 配置，跳过`
        log?.info?.(`coderef-dsh: dream skipped (${trigger}): no usable LLM config`)
        note('SKIP', { reason: String(body.reason ?? '') })
        return true
      }

      lastError = String(body.error ?? `未知状态：${lastStatus || '空'}`)
      lastSummary = `${tag} 补梦失败：${lastError}`
      log?.warn?.(`coderef-dsh: dream failed (${trigger}): ${lastError}`)
      note('error', { error: lastError })
      return false
    } catch (error) {
      lastStatus = 'error'
      lastError = String(error?.message ?? error)
      lastSummary = `${tag} 补梦失败：${lastError}`
      log?.warn?.(`coderef-dsh: dream failed (${trigger}): ${lastError}`)
      note('error', { error: lastError })
      return false
    } finally {
      lock.release()
      inFlight = false
    }
  }

  /** One timer at a time, rescheduled only after the previous check settled. */
  let bgTimer = null
  let bgRunning = false

  function clearBackgroundTimer() {
    if (!bgTimer) return
    clearTimeout(bgTimer)
    bgTimer = null
  }

  /**
   * A chain of timeouts, not `setInterval`: an interval keeps firing behind a
   * 40-second dream and every tick would just bounce off `inFlight`.
   * @param {number} delayMs
   * @returns {any} the armed timer, or null when the background path is off
   */
  function scheduleBackground(delayMs) {
    if (!bgRunning) return null
    const delay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0
    const timer = setTimeout(() => { void backgroundTick() }, delay)
    // The host owns the process lifetime. A dream must never be the reason dsh
    // will not exit, so the timer is deliberately unreferenced.
    timer.unref?.()
    bgTimer = timer
    return timer
  }

  /** Never awaited by the host: a background check that throws is a missed dream. */
  async function backgroundTick() {
    try {
      if (hasFreshMaterial()) await maybeRun('background')
    } catch (error) {
      // `maybeRun` already swallows; this guards a future edit that forgets to.
      log?.debug?.(`coderef-dsh: background dream tick failed: ${String(error?.message ?? error)}`)
    } finally {
      scheduleBackground(backgroundPollMs)
    }
  }

  /**
   * 有新材料要整理吗？
   *
   * 四种情形各有明确答案（这是用户追问过的核心）：
   *   - 长期不编程、内核也说没东西：一次都不跑，零 LLM 成本
   *   - 高强度编程：活动不断 → 静默期不满足，不打断；超过 maxActiveMs 强制整理一次
   *   - 正常节奏：每轮结束后静默 quietMs，整理一次
   *   - **有对话之外的动手**：内核说 `due` 或有待处理 seeds，也跑
   *     （scribe 吃的是**项目里发生的事**，不是「有人说话」。只靠对话置位
   *      意味着：用户埋头写代码不说话，梦就一次都不醒——这正是盘点抓到的
   *      「梦十天没更新」的成因。）
   *
   * 外部材料的两个出口，缺一个就会出现「一直写代码就永远不醒」：
   *   - 写完停手满 quietMs → 整理这一轮；
   *   - 一直在写、静默永远不满足 → 从这段连续动手的起点算满 maxActiveMs
   *     强制整理一次。第二出口原来错用了 `activeSince`（只在有人说话时置位），
   *     所以对「只写不说」恒为假——这次改成 `externalSince`。
   *
   * @returns {boolean} 该不该去问内核 `due()`
   */
  function hasFreshMaterial() {
    return wake.shouldWake()
  }

  /**
   * 记一次活动：有对话就有新材料。
   *
   * pre-step 每轮调它，比直接调 `maybeRun` 便宜且更准——只记时间戳，
   * 判断集中在后台一处，避免「每轮都问内核 due」。
   * @param {string} [kind] 来源，只用于日志
   */
  function markActivity(kind = 'turn') {
    wake.markActivity(kind)
    log?.debug?.(`coderef-dsh: dream activity (${kind})`)
  }

  /**
   * 记一次「对话之外的材料变化」。写文件、提交、外部工具改动都走这里。
   *
   * 为什么不能只靠 markActivity：那条路径只在**有人说话**时被调，
   * 所以用户埋头写代码十个钟头，梦一次都不醒——DREAM.md 十天没更新就是这么来的。
   * @param {string} [kind] 来源，只用于日志
   */
  function markExternal(kind = 'write') {
    wake.markExternal(kind)
    log?.debug?.(`coderef-dsh: dream external material (${kind})`)
  }

  /**
   * Arm the observer. No-op unless the host opted in with `background:true`,
   * and idempotent so two activation paths cannot arm two timers.
   * @returns {{ started: boolean, timer: any }} `started` means this call armed it
   */
  function startBackground() {
    if (bgRunning) return { started: false, timer: bgTimer }
    if (!enabled || !background) {
      log?.debug?.('coderef-dsh: background dream off (needs enabled:true and background:true)')
      return { started: false, timer: null }
    }
    bgRunning = true
    const timer = scheduleBackground(backgroundWarmupMs)
    log?.info?.(
      `coderef-dsh: background dream started (first check in ${Math.round(backgroundWarmupMs / 1000)}s, then every ${Math.round(backgroundIntervalMs / 1000)}s)`,
    )
    return { started: true, timer }
  }

  /** Stop the timer. A check already in flight finishes; nothing is rescheduled. */
  function stopBackground() {
    bgRunning = false
    clearBackgroundTimer()
  }

  return {
    due,
    maybeRun,
    markActivity,
    markExternal,
    hasFreshMaterial,
    startBackground,
    stop: stopBackground,
    dispose: stopBackground,

    /** One line for the next turn's injection, or '' before anything happened. */
    summary() {
      return lastSummary
    },

    /**
     * 形状不动：`test/dream-runner.mjs` 把 status() 的键钉成了契约。
     * 「自动醒过没有」由 summary 的 `[梦·自动]` 前缀与 dream-runs.jsonl 回答，
     * 不在这里加字段。
     * @returns {{ runs: number, lastAt: number, lastStatus: string, lastError: string, running: boolean }}
     */
    status() {
      return { runs, lastAt, lastStatus, lastError, running: inFlight }
    },
  }
}
