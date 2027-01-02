/**
 * coderef-dsh — governance shell around the CodeRef kernel.
 *
 * Division of labour, and it is not negotiable:
 *   - the Python kernel keeps every detector, the graph, the audit reports and
 *     the dream pipeline; it is the source of facts;
 *   - this plugin adds only what the kernel's old host could not offer: guards
 *     that can refuse a call, context injected before each turn, and observation
 *     of what actually executed.
 *
 * Deliberately free of `@deepseek-ai/dsh-*` imports at runtime, so upstream
 * pre-stable churn cannot reach it. The kernel is reached over a pipe.
 */
import { createHash, randomUUID } from 'node:crypto'
import { watch, existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from './backend/client.js'
import { createMissingKernelBackend, resolveKernelHome } from './backend/kernel-home.js'
import { sessionKey } from './guards/deny.js'
import { createPreStepHandler, renderBansFromIntentSet } from './context/index.js'
import { gateInputFromStatus } from './context/evidence-gate.js'
import { createWorkDirectionGate } from './work-direction.js'
import { resolveToolPolicy } from './tools/tool-policy.js'
import { appendEvent } from './replay/event-log.js'
import { readDream } from './dream/read.js'
import { bindCoderefAuxiliary, resolveLlmForHost } from './llm-model.js'
import { createDreamProducer, producerGates } from './resident/dream-producer.js'
import { createCapabilityProbe } from './health/capability.js'
import { probeHost } from './health/host.js'
import { createMemoryDigest } from './memory/digest.js'
import {
  createChangeGuard,
  createImportGuard,
  createIntentAssetGuard,
  createIntentGuard,
  createShellGuard,
} from './guards/index.js'
import { createGovConfirmGuard } from './guards/gov-confirm.js'
import { createCanvasConfirmGuard } from './guards/canvas-confirm.js'
import { createCallHistory, createParamRuleGuard, loadRulePack } from './guards/evaluate.js'
import { buildGuardDecisionEvent } from './guards/guard-event.js'
import { buildRetrofitSignTool } from './tools/declarations/retrofit-sign.js'
import { buildGovConfirmTool } from './tools/declarations/gov-confirm-tool.js'
import { createCanvasAnnotateTool } from './tools/declarations/canvas-annotate.js'
import { CANVAS_ROUTE_PATH, registerCanvasRoute } from './canvas/route.js'
import { ARTIFACTS_ROUTE_PATH, registerArtifactsRoute } from './artifacts/route.js'
import { createWorkspaceScope, sessionIdOf, workspaceKey } from './workspace-root.js'
import { CONFIG_ROUTE_PATH, registerConfigRoute } from './config-route.js'
import { readSettings } from './config-store.js'
import { buildAssetChainTool } from './tools/declarations/asset-chain-tool.js'
import { touchedPaths } from './guards/patch.js'
import { loadIntents } from './intent/load.js'
import { createDenialLog } from './observation/denial-log.js'
import { createRuleLedger } from './observation/rule-ledger.js'
import { createToolObserver } from './observation/observe.js'
import { createMetricsToolDefinition } from './metrics/indicators.js'
import { createSnapshotToolDefinition } from './metrics/snapshot.js'
import { createGraphKeeper } from './graph/keeper.js'
import { createDreamRunner } from './resident/dream.js'
import { createGovernanceProbe } from './resident/governance.js'
import { ensureBaseline } from './resident/baseline.js'
import { createMetricsProbe } from './resident/metrics.js'
import { createScanProbe } from './resident/scan-probe.js'
import { createResident } from './resident/index.js'
import { createRemindProbe } from './resident/remind.js'
import { createHostGuardRecorder, writePreconditionMode } from './guards/host-state.js'
import { createTriggerActions } from './resident/trigger-actions.js'
import { createTriggerHttp } from './resident/trigger-http.js'
import { createTriggerWatch } from './resident/trigger-watch.js'
import { createEventBus } from './events/bus.js'
import { createTrace } from './observation/trace.js'
import {
  assertSubagentPrerequisites,
  createAuditorGuard,
  createReviewerGuard,
  createRoleGuard,
  createWriteScopeGuard,
  resolveEffectiveRoles,
  SUB_ROLE,
} from './roles/index.js'
import { govIssuesDigest } from './tools/declarations/gov-issues.js'
import { createIntentBinding } from './intent/binding.js'
import { createKernelToolDefinitions } from './tools/registry.js'
import { createStageToolDefinition, GOVERNANCE_STAGES } from './tools/stage.js'
import { createConfirmationGate, createPersistentConfirmation } from './skill/confirmation.js'
import { createDreamProtocol } from './skill/dream-protocol.js'
import { createStageMachine, createPersistentStageMachine } from './skill/stages.js'
import { createTaskQueue } from './skill/task-queue.js'
import { createProbeChain, PROBE_STAGES, probeNote } from './skill/probe.js'
import { createSkillStatus } from './skill/package.js'
import { createProposalOnce } from './skill/proposal-once.js'
import { readKernelVersion, versionGate } from './skill/version-gate.js'
// 工具声明里的 probe 默认自建一条链；宿主必须把真链绑上去，
// 否则模型调 coderef_probe 看到的是另一条链的进度——和注入里说的对不上。
import { bindProbeChain } from './tools/declarations/probe.js'
import { createAssetChain, ASSET_STAGES, assetNote } from './skill/asset.js'
// 别名：guards/index.js 已有同名 createIntentGuard（写入拒绝守卫），
// 这里是 resident 侧的意图盘查，两者职责不同，不能覆盖。
import { createIntentGuard as createResidentIntentGuard } from './resident/intent-guard.js'
import { auditStateFromResident, renderFourStates } from './context/four-states.js'
import { auditConclusion } from './context/audit-conclusion.js'
import { auditOneLine, auditTally } from './report/tech-plain.js'
import { buildStateDetail } from './context/state-detail.js'
import { renderReportDetail } from './context/report-detail.js'
import { createInnovationProbe, unavailableInnovationStatus } from './report/innovation-digest.js'
import { createPlainReportWriter } from './report/plain-page.js'
import { criteriaDigest } from './report/criteria-fingerprint.js'
import { createRetrofitChain, RETROFIT_STAGES, renderRetrofit, renderRetrofitPending } from './skill/retrofit.js'
import { createRetrofitJournal } from './skill/retrofit-journal.js'
import { createReportProbe } from './resident/report-probe.js'
import { normalizeConfig, needsHumanConfirm, forbidsSelfSign, describePolicy, shouldAutoAudit, describeAuditPolicy, DEFAULTS } from './config.js'

export const name = 'coderef-dsh'

/** `tools` for guards, `agents` for the pre-step hook (same pair time-context injects). */
export const inject = ['tools', 'agents']

/**
 * Readable degradation for governance switches left off by default. Both off
 * means the plugin looks governed while enforcing only the path guards.
 * @param {{ roleGuards: unknown, governance: unknown }} switches
 * @returns {string | null} null when both switches are explicitly on
 */
export function governanceDegradation({ roleGuards, governance }) {
  /** @type {string[]} */
  const off = []
  if (roleGuards !== true) off.push('不管谁能动哪些工具')
  if (governance !== true) off.push('不用你点头也能进下一步')
  if (off.length === 0) return null
  // 原来这行直接露变量名（roleGuards=false / governance=false），用户看不懂；
  // 而且它与 [治理] 那一行说的是同一件事。这里只说「配置决定、结论没变」，
  // 具体两道防线是什么由 [治理] 那行讲（见 context/index.js）。
  return `治理的两道防线默认没开（${off.join('、')}）：这是配置决定，不是出错，本轮的结论没因此改变。想开的话说一声`
}

/** 与报告页 plain-page.js 同口径：1 秒容差，避免同一次审计的秒级时间差被判旧。 */
const SCORECARD_STALE_TOLERANCE_MS = 1000

/**
 * 记分卡是否需要刷新。
 *
 * 为什么不用「文件 mtime」：报告页比的是记分卡里的 generated_at 与审计产物里的
 * scan_ts，两边都是内容自述的时间；拿 mtime 会在复制/恢复产物时得出相反结论。
 * 这里必须和渲染层同口径，否则「刷新成功」但页面仍判旧，问题会被掩盖成页面 bug。
 *
 * @param {any} card 记分卡 JSON（读不到传 null）
 * @param {string} auditTs 本轮审计的 scan_ts
 * @returns {boolean}
 */
export function scorecardNeedsRefresh(card, auditTs) {
  const scanTs = String(auditTs ?? '')
  if (scanTs.length === 0) return false
  const generatedAt = String(card?.generated_at ?? '')
  // 文件缺失/坏 JSON 也算需要补一次：一次便宜的确定性聚合就能从「证据不足」
  // 变成真实分项，且只在缺文件时发生，不会每轮都跑。
  if (generatedAt.length === 0) return true
  const a = Date.parse(generatedAt)
  // scan_ts 是无时区本地时间，generated_at 带 +08:00；补上同一个时区再比。
  const zone = /(?:Z|[+-]\d{2}:\d{2})$/.exec(generatedAt)?.[0] ?? ''
  let scanText = scanTs.replace(' ', 'T')
  if (zone && !/(?:Z|[+-]\d{2}:\d{2})$/.test(scanText)) scanText += zone
  const b = Date.parse(scanText)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return a + SCORECARD_STALE_TOLERANCE_MS < b
}

/**
 * 后台审计任务状态归类。
 *
 * 单独抽出来是为了让「什么算结束、什么算成功」可测：刷新记分卡只能在真完成后做，
 * error/unknown 也算结束，但只能如实记一笔，不能假装审计成功。
 * @param {any} status coderef_task_status 的回包
 * @returns {'running'|'completed'|'error'|'unknown'}
 */
export function auditTaskOutcome(status) {
  const state = String(status?.status ?? '').trim().toLowerCase()
  if (state === 'completed' || state === 'error' || state === 'unknown') return state
  return 'running'
}

/**
 * 记分卡刷新器（只在 auditAuto=auto 下生效）。
 *
 * 为什么挂在「审计更新后」而不是定时器/每轮对话：记分卡是审计产物的确定性
 * 聚合，审计没变时重算一百次也得到同样的数据（除了 generated_at），纯烧 IO。
 * 实测内核 compute() 约 0.19s，很便宜；便宜不等于可以每轮跑。
 *
 * 为什么由插件判断新旧、由内核生成：插件没有计算能力，硬拼分数就是编造；
 * 但插件知道「什么时候该问」，且能在报告页生成前把这一问做完。
 *
 * @param {{
 *   projectRoot: string | (() => string),
 *   backend: any,
 *   autoAudit: boolean,
 *   scanTs: string | (() => string),
 *   io?: any,
 *   log?: any,
 *   timeoutMs?: number,
 * }} config
 */
export function createScorecardRefresher({ projectRoot, backend, autoAudit, scanTs, io = { readFileSync }, log, timeoutMs = 60_000 }) {
  // 根按每次刷新解析（可能跟随当前会话工作区）；不把启动时的值锁死在闭包里。
  const baseRoot = () => {
    const value = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof value === 'string' ? value : ''
  }
  const cardPath = () => join(baseRoot(), '.coderef', 'scorecard.json')
  let inFlight = false
  /** 上次失败时间：失败后先歇一会儿，别让每轮 pre-step 都去撞一个坏内核。 */
  let lastFailedAt = 0
  const SCORECARD_RETRY_MS = 5 * 60_000

  function readCard() {
    try {
      if (typeof io?.readFileSync !== 'function') return null
      return JSON.parse(io.readFileSync(cardPath(), 'utf8'))
    } catch {
      return null
    }
  }

  /**
   * 需要时刷新一次，返回结构化结果（不抛异常，失败只降级日志）。
   * @returns {Promise<{status: string, reason?: string, generatedAt?: string}>}
   */
  async function refresh() {
    // manual 模式下用户明确不要后台自动动项目文件，连这 0.2 秒也不该替他花。
    if (autoAudit !== true) return { status: 'skipped', reason: 'auditAuto=manual' }
    if (backend === null || typeof backend?.call !== 'function') {
      return { status: 'skipped', reason: '内核不可用' }
    }
    // 并发保护：pre-step 与自动审计可能同时想刷新，只允许一个在飞。
    if (inFlight) return { status: 'skipped', reason: '正在刷新' }
    // 失败退避：和审计限频同一个理由——坏掉的内核不该被每轮对话反复敲。
    if (lastFailedAt !== 0 && Date.now() - lastFailedAt < SCORECARD_RETRY_MS) {
      return { status: 'skipped', reason: '刷新刚失败过，暂不重试' }
    }
    let auditTs = ''
    try {
      auditTs = typeof scanTs === 'function' ? scanTs() : scanTs
    } catch { /* 拿不到审计时间就不猜 */ }
    if (typeof auditTs !== 'string' || auditTs.length === 0) {
      return { status: 'skipped', reason: '没有审计时间' }
    }
    if (!scorecardNeedsRefresh(readCard(), auditTs)) {
      return { status: 'skipped', reason: '记分卡不比审计旧' }
    }
    inFlight = true
    try {
      // action=scorecard 只走确定性聚合+原子落盘，不跑 health 的图谱/合规解读。
      // background=false 必须显式给：该工具默认后台化，否则拿到的是 task_id。
      const answer = await backend.call('coderef_interpret', {
        project_path: baseRoot(),
        action: 'scorecard',
        background: false,
      }, { timeoutMs })
      let parsed = answer
      if (typeof parsed === 'string') {
        try { parsed = JSON.parse(parsed) } catch { /* 下面按失败处理 */ }
      }
      if (parsed?.ok !== true) {
        throw new Error(String(parsed?.error ?? parsed?.status ?? '内核未返回成功'))
      }
      // 验在生成端：内核说成功还不够，必须真的读到一份不比审计旧的快照。
      const after = readCard()
      if (!after || scorecardNeedsRefresh(after, auditTs)) {
        throw new Error('记分卡已落盘但时间仍比审计旧')
      }
      return { status: 'refreshed', generatedAt: String(after.generated_at) }
    } catch (error) {
      // 失败不写任何文件：落盘是内核 _atomic_write_json 的事，失败它自己清临时文件。
      // 插件这边只记日志，绝不拿旧数据伪造一份新记分卡。
      log?.debug?.(`coderef-dsh: 记分卡刷新失败：${String(error?.message ?? error)}`)
      lastFailedAt = Date.now()
      return { status: 'failed', reason: String(error?.message ?? error) }
    } finally {
      inFlight = false
    }
  }

  return { refresh }
}

/** @typedef {object} Config */

/**
 * Identify which rule produced a refusal, from the refusal text alone. Logging
 * only: it never feeds back into whether the call is allowed.
 * @param {string} reason
 * @returns {{ ruleId: string, intentId: string }}
 */
function denialIds(reason) {
  const intent = /违反意图\s+([A-Za-z0-9_.-]+)/.exec(reason)?.[1] ?? ''
  if (intent.length > 0) return { ruleId: intent, intentId: intent }
  if (/意图资产只由人维护/.test(reason)) return { ruleId: 'INTENT-ASSET', intentId: '' }
  const builtin = /(CHANGE-0\d)/.exec(reason)?.[1] ?? ''
  return { ruleId: builtin, intentId: '' }
}

/**
 * 任务卡领取专用的绑定 key。`binding.js` 的 safeSession 只接受
 * `[A-Za-z0-9._-]{1,128}`，而建议的 `task:<id>` 里的冒号会被它拒绝，
 * 所以这里把非字母数字字符编码成 `_<hex>_`，再套 `task-` 前缀。
 *
 * 绝不能把主会话 session 直接交给 bind()：那会写进主 AI 的
 * `<session>.json`，污染它的任务范围绑定。key 只由 work_item_id 派生。
 * 超长 id 退化为 sha256，既满足 128 字符上限，也不会因截断而撞名。
 */
function taskBindingKey(workItemId) {
  const id = String(workItemId ?? '')
  const encoded = id.replace(/[^A-Za-z0-9]/g, ch => `_${ch.codePointAt(0).toString(16)}_`)
  const key = `task-${encoded}`
  return key.length <= 128 ? key : `task-${createHash('sha256').update(id).digest('hex')}`
}

/**
 * 只替换 bind() 的 key，其他一切（幂等 / 冲突 / 不覆盖）仍由原 binding 决定。
 * 传入的 session 刻意丢弃：领取写的是 task:<id> 的绑定，不是 <session>.json。
 */
function taskScopedBinding(binding) {
  return {
    bind(session, input) {
      return binding.bind(taskBindingKey(input?.workItemId), input)
    },
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<Config>} config
 */
export async function apply(ctx, config = {}) {
  const options = /** @type {any} */ (config)

  // 配置归一放在最前面：后面每一处判断都读 cfg，不再各自 `options.xxx ?? 默认`。
  // 配错了不抛异常（见 config.js 的说明），只把 warning 打出来——
  // 免得一个拼错的开关让整个宿主起不来。
  // 注意：这里**不能打日志**——`log` 在下面才从 ctx 取到（用了会在 TDZ 里报
  // 「Cannot access 'log' before initialization」）。日志在 log 定义之后补。
  const cfg = normalizeConfig(options)
  /** 运行时策略：左侧配置页保存后原地更新，下面所有判断都读这个对象（动态生效）。 */
  const runtime = { confirm: cfg.confirm, auditAuto: cfg.auditAuto }
  const askHuman = () => needsHumanConfirm(runtime.confirm)
  /**
   * 工作方向网关（issue #38）：在下面 `log` 就绪且插件未被禁用时创建。
   * 声明在这里是为了让 autoAuditOn 能读到它（调用点都在创建之后）。
   * @type {ReturnType<typeof createWorkDirectionGate> | null}
   */
  let directionGate = null
  // 方向为非编程（writing）时自动审计一并停掉：停用期间不该还在后台替用户扫代码。
  const autoAuditOn = () => shouldAutoAudit(runtime.auditAuto) && (directionGate === null || directionGate.active())

  /** @type {ReturnType<typeof createTaskQueue> | null} 默认不启用，opt-in 才创建 */
  let taskQueue = null
  const projectRoot = resolve(options.projectRoot ?? process.cwd())
  // 统一工作区根：优先当前会话 header.cwd，解析不到退回配置根；作用域外按最近活跃
  // 会话，仍没有则配置根。四态/报告页/画布工具/画布列表共用这一份口径。
  const workspaces = createWorkspaceScope({ ctx, projectRoot })
  /** 当前生效的工作区根（在 pre-step / 工具调用作用域内跟随该会话）。 */
  const activeRoot = () => workspaces.activeRoot()
  /**
   * 给工具定义的 execute 套上工作区作用域：执行期间 `projectRoot()` 取到的是
   * 本次调用会话的工作区（取不到就是配置根），声明无需感知会话。
   */
  function scopedDefinition(definition) {
    if (definition === null || typeof definition !== 'object' || typeof definition.execute !== 'function') {
      return definition
    }
    return {
      ...definition,
      execute(args, exec) {
        return workspaces.run(exec, () => definition.execute.call(definition, args, exec))
      },
    }
  }
  // 项目级配置优先于 profile patch 里的静态 config；文件不存在时保持原值。
  const savedSettings = readSettings(projectRoot)
  if (savedSettings.source === 'settings') {
    runtime.confirm = savedSettings.confirm
    runtime.auditAuto = savedSettings.auditAuto
  }

  /**
   * 总纲：用户最先要的那句「有没有事、几件非我不可」。
   *
   * 为什么单独成函数：它要在 readHealth 里出（第一段注入），
   * 而「几件」的数据来自治理台账与专项改造 journal。
   * 这两处都不贵：台账 status() 是内存快照，journal 读一个小 json。
   * 所以现场算，不依赖「上一轮算好」——否则第一轮会误报「没事」。
   *
   * 拿不到就返回空串：宁可这轮没有总纲，也不能编一句「没有事」。
   *
   * @returns {string}
   */
  function overviewOf() {
    /** @type {string[]} */
    const where = []
    let total = 0
    // 总纲里的「治理 N 件」按当前工作区（作用域内即当前会话）的治理探针取，
    // 不再固定读启动根上的那一份台账。
    const activeGovernance = workspaceContextFor(workspaces.active()).governance
    try {
      const gov = activeGovernance?.status?.()
      const open = Number(gov?.open)
      if (Number.isFinite(open) && open > 0) {
        total += open
        where.push(`治理 ${open} 件`)
      }
    } catch { /* 读不到就不算这一项 */ }
    try {
      // readHealth 没有 sessionId：专项改造本来就按项目记，不按会话。
      const retro = retrofitChain?.status?.('')
      const pending = Array.isArray(retro?.pending) ? retro.pending.length : 0
      if (pending > 0) {
        total += pending
        where.push(`改造 ${pending} 件`)
      }
    } catch { /* 同上 */ }

    if (total > 0) {
      // 两种策略，说法必须不同——这是「配置有没有真的生效」最容易被看出来的地方。
      // 若 auto 下仍说「非要你拿主意」，用户会以为开关没起作用；
      // 若 review 下说「你自己决定」，AI 会绕过人把事办了。
      if (askHuman()) {
        return `[现在] 有 ${total} 件事非要你拿主意（${where.join('、')}），其余都不用管。`
      }
      return `[现在] 有 ${total} 件事（${where.join('、')}）。当前 confirm=${runtime.confirm}：**不用问人，你自己判断往前走**，`
        + '把结论和依据留在台账里就行；人想看随时能翻。'
    }
    // 只有真的问过两个数据源才敢说「没事」；两个都读不到就不要下这个结论。
    const govKnown = activeGovernance !== null
    const retroKnown = retrofitChain !== null && retrofitChain !== undefined
    if (govKnown || retroKnown) {
      return askHuman()
        ? '[现在] 没有非要你拿主意的事，下面都是背景。'
        : '[现在] 没有等你决定的事，下面都是背景。'
    }
    return ''
  }

  const intentDir = options.intentDir ? resolve(options.intentDir) : join(projectRoot, 'intent')
  const protectedPatterns = options.protectedPatterns ?? ['intent/**']
  const proposalPatterns = options.proposalPatterns ?? ['intent/.proposals/**']
  const maxDigestBytes = Number(options.maxDigestBytes ?? 4000)
  const log = ctx.logger ?? console
  // 配置解析在函数最开头（那时还没有 log），日志在这里补发一次。
  // 作用：用户改完 confirm 之后，能在日志里确认「我的设置真的被读到了」——
  // 否则开关是否生效只能靠猜行为，而行为又常常要等很久才出现。
  for (const warning of cfg.warnings) log.warn?.(`coderef-dsh 配置：${warning}`)
  log.info?.(`coderef-dsh: confirm=${runtime.confirm}（${describePolicy(runtime.confirm)}）`)
  log.info?.(`coderef-dsh: auditAuto=${runtime.auditAuto}（${describeAuditPolicy(runtime.auditAuto)}）`)

  // 前置闸门档位（F1 回植）：内核缺省 `preconditions.mode = warn`（只附
  // gate_warnings 不拦），dsh 默认不写 `.coderef/guard_config.json`，行为与接入前
  // 一致。只有显式配置 `preconditionMode: 'block'` 或环境变量
  // `CODEREF_PRECONDITION_MODE=block` 才合并写入 block 档（保留已有 query/gates）；
  // 默认 warn 绝不触碰项目里的守护配置，避免突然把老用户的调用拦住。
  const preconditionMode = (
    typeof options.preconditionMode === 'string'
      ? options.preconditionMode
      : String(process.env.CODEREF_PRECONDITION_MODE ?? '')
  ).trim().toLowerCase()
  if (preconditionMode === 'block') {
    writePreconditionMode(projectRoot, 'block', { log })
  } else if (preconditionMode.length > 0 && preconditionMode !== 'warn') {
    log.warn?.(`coderef-dsh 配置：preconditionMode=${JSON.stringify(preconditionMode)} 不认识，按默认 warn（不写 guard_config.json）`)
  }

  // 事件出口（默认关闭）。
  //   CODEREF_EVENTS=1                    → 落盘 `.coderef/dsh/events.jsonl`
  //   CODEREF_EVENT_WEBHOOK=<url>         → 额外 POST 同一份事件（3 秒超时，失败重试）
  //   CODEREF_EVENT_WEBHOOK_SECRET=<key>  → HMAC-SHA256 签名（未配则拒绝投递）
  //   CODEREF_EVENT_WEBHOOK_INSECURE=1    → 本地调试：无密钥也投递
  // 只设 webhook 也算要事件：没有落盘只投递是很别扭的组合，且无法复盘。
  // 不读配置文件、不新增模型可见能力——它只是把已经发生的事实说出去。
  const eventWebhook = typeof process.env.CODEREF_EVENT_WEBHOOK === 'string'
    ? process.env.CODEREF_EVENT_WEBHOOK.trim()
    : ''
  const eventSecret = typeof process.env.CODEREF_EVENT_WEBHOOK_SECRET === 'string'
    ? process.env.CODEREF_EVENT_WEBHOOK_SECRET.trim()
    : ''
  const eventsEnabled = process.env.CODEREF_EVENTS === '1' || eventWebhook.length > 0
  const events = eventsEnabled
    ? createEventBus({
      dir: join(projectRoot, '.coderef', 'dsh'),
      webhook: eventWebhook,
      secret: eventSecret,
      insecure: process.env.CODEREF_EVENT_WEBHOOK_INSECURE === '1',
      log,
    })
    : null
  /** 本进程的关联 id：非触发事件（启动、探针、后台梦/记忆）都挂在这条链上。 */
  const bootCorrelation = `boot:${randomUUID()}`
  /** 没有开事件出口时是空操作，调用点不必到处判空。 */
  const emitEvent = (type, payload, meta) => events?.emit(type, payload, {
    correlation_id: bootCorrelation,
    ...(meta ?? {}),
  })
  if (events !== null) {
    const mode = events.status().webhook
    log.info?.(`coderef-dsh: 事件出口已开（落盘 events.jsonl；webhook=${mode}）`)
    if (mode === 'rejected') {
      log.warn?.('coderef-dsh: webhook 已配置但缺少 CODEREF_EVENT_WEBHOOK_SECRET，投递被拒绝（仅落盘）')
    }
    // 重试定时器 unref 过，不会拦住退出；这里只是把它们收干净。
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { events.close() })
  }
  // 触发入口（默认关闭）：文件卡片与可选 HTTP 端点共用同一条串行队列。
  const triggerHttpSpec = typeof process.env.CODEREF_TRIGGER_HTTP === 'string'
    ? process.env.CODEREF_TRIGGER_HTTP.trim()
    : ''
  const triggerSecret = typeof process.env.CODEREF_TRIGGER_SECRET === 'string'
    ? process.env.CODEREF_TRIGGER_SECRET.trim()
    : ''
  const triggersEnabled = process.env.CODEREF_TRIGGERS === '1' || triggerHttpSpec.length > 0

  // The two switches are read once from the real options. Every status line and
  // every degradation below is derived from these, so an off switch cannot be
  // reported as on.
  const roleGuardsEnabled = options.roleGuards === true
  const governanceEnabled = options.governance === true
  // Write scope is opt-in: an empty/unconfigured scope means every role stays
  // read-only, so registering it by default would freeze normal development.
  const writeScopes = options.writeScopes !== null && typeof options.writeScopes === 'object'
    && !Array.isArray(options.writeScopes) && Object.keys(options.writeScopes).length > 0
    ? options.writeScopes
    : null

  if (options.enabled === false) {
    log.info?.('coderef-dsh: disabled by config')
    if (typeof ctx.get === 'function') return
    return { taskQueue: null, taskQueueEnabled: false, assertClaimed: undefined }
  }

  // 工作方向（issue #38）：宿主 dsh-skill-center 通过可选服务 `workDirection` 告知当前方向。
  // 非编程方向（writing）下 CodeRef 整体停用——工具与守卫都经网关登记，停用时逐个调用宿主
  // 返回的 disposer 注销、停用期间的新登记只缓存；切回 coding/all 时按原注册顺序重挂。
  // 服务缺失时退回 options.workDirection（默认 coding），行为与接入前完全一致。
  // 必须建在下面第一处守卫登记之前：所有 ctx.tools.register / ctx.tools.guard 都走它。
  directionGate = createWorkDirectionGate({ ctx, options, log })
  /** 经工作方向网关登记工具（返回是否已真正注册到宿主）。 */
  const registerTool = definition => directionGate.registerTool(definition)
  /** 经工作方向网关登记守卫（返回是否已真正注册到宿主）。 */
  const registerGuard = guard => directionGate.registerGuard(guard)

  // 工具按需暴露（6.6.38）：full（默认，全部工具，与之前一致）/ core（核心 14 条）/
  // auto（开了治理闭环或配了角色体系 → full，否则 core）。只作用于工具，不改守卫；
  // writing 方向仍由方向网关把工具数变 0（优先级更高）。
  const toolPolicy = resolveToolPolicy({
    policy: options.toolPolicy,
    governance: governanceEnabled,
    hasRoles: options.roles !== null && typeof options.roles === 'object' && !Array.isArray(options.roles)
      && Object.keys(options.roles).length > 0,
  })
  if (toolPolicy.warning.length > 0) log.warn?.(`coderef-dsh: ${toolPolicy.warning}`)
  if (toolPolicy.requested !== 'full') {
    log.info?.(`coderef-dsh: ${toolPolicy.reason}`)
    directionGate.setToolFilter(name => toolPolicy.allows(name))
  }

  /** The live set. Guards are synchronous, so this must never await. */
  let current = { dir: intentDir, missing: true, records: [], active: [], byId: new Map(), proposals: 0 }
  /** Derived ban list; `ok:false` is sticky until a clean reload, never guessed. */
  let bansState = { ok: true, entries: [] }

  async function reload(reason) {
    try {
      const next = await loadIntents(intentDir)
      current = next
      bansState = renderBansFromIntentSet(next)
      if (next.missing) {
        log.warn?.(`coderef-dsh: intent directory not found: ${intentDir}`)
      } else {
        log.info?.(`coderef-dsh: ${next.active.length} active intent(s) from ${intentDir} (${reason})`)
      }
    } catch (error) {
      // A broken intent file must keep the previous set in force and be loud:
      // silently dropping every guard reads to the model as "nothing is wrong".
      log.error?.(`coderef-dsh: intent reload failed, keeping previous set: ${String(error?.message ?? error)}`)
      bansState = { ok: false, entries: [] }
    }
  }

  await reload('startup')

  // Watch, do not poll: a human edits an intent file and the guards follow.
  let watcher
  try {
    watcher = watch(intentDir, { persistent: false }, () => {
      void reload('filesystem change')
    })
    watcher.on?.('error', error => {
      log.warn?.(`coderef-dsh: intent watch stopped: ${String(error?.message ?? error)}`)
    })
  } catch (error) {
    log.warn?.(`coderef-dsh: cannot watch ${intentDir}: ${String(error?.message ?? error)}`)
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { watcher?.close?.() })
  }

  // Durable guard outcomes: the trace below stays in memory, but a refusal or
  // a guard that threw must leave evidence for the next session to measure.
  const denialLog = createDenialLog({ dir: join(projectRoot, '.coderef', 'audit_log'), log })

  // M1：宿主 pipeline 不注入 exec.agent.role，角色只能来自这里的显式配置映射。
  // 模型写在工具参数里的 role 自述、或消息里的"我是审计者"，都不是角色来源；
  // 映射未覆盖的 session 一律不设角色，角色守卫按设计跳过并 warn 出 session id。
  const roleMap = options.roles !== null && typeof options.roles === 'object' && !Array.isArray(options.roles)
    ? options.roles
    : null
  // roles 里的 `human` 值声明的是人侧身份（answeredBy 取值），不是会话 id；
  // 没有命中确认门记录里 answeredBy 的会话不会得到 human。
  // The trace needs the same mapping as the guards, otherwise every in-memory
  // trace entry would read "unmapped" even for a configured auditor session.
  // Pass a getter, not the raw map: effectiveRoles() includes human derived
  // from answeredBy, so denial records and guards resolve the same role.
  const trace = createTrace({ roles: () => effectiveRoles() })

  // Task-scope binding. Unbound sessions stay unbound: no default L0, so a
  // drift-rate denominator cannot be fabricated from nothing.
  const intentBinding = createIntentBinding({ dir: projectRoot, log })

  // 多卡队列默认关闭：日常调用不冻结、不写任何新文件。opt-in 后领取绑的是
  // task:<work_item_id>，不是主会话的 <session>.json —— 主 AI 的任务范围
  // 绑定绝不被任务卡领取覆盖。这里只接线，不修改 R3 的判定逻辑。
  const taskQueueOption = options.taskQueue
  const taskQueueEnabled = taskQueueOption === true
    || (taskQueueOption !== null && typeof taskQueueOption === 'object' && !Array.isArray(taskQueueOption))
  if (taskQueueEnabled) {
    const queueConfig = taskQueueOption === true ? {} : taskQueueOption
    const cards = Array.isArray(queueConfig.cards)
      ? queueConfig.cards
      : (Array.isArray(options.taskQueueCards) ? options.taskQueueCards : [])
    taskQueue = createTaskQueue({
      cards,
      intentBinding: taskScopedBinding(intentBinding),
      dir: typeof queueConfig.dir === 'string' ? queueConfig.dir : options.taskQueueDir,
      log,
      trace,
    })
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { taskQueue?.close() })
    log.info?.('coderef-dsh: task queue enabled (bindings under task:<work_item_id>)')
  }

  /** @type {Set<string>} */
  const warnedSessions = new Set()

  /**
   * 当前有效角色映射：普通角色只来自 roles 配置，human 只来自确认门记录里的
   * answeredBy 命中 roles 中声明的人侧身份。confirmation 在下方创建，guard 都是调用时
   * 才执行，闭包读取时它已初始化。
   * @returns {Record<string, string>}
   */
  function effectiveRoles() {
    return resolveEffectiveRoles({
      roles: roleMap,
      answeredBy: typeof confirmation?.answeredBySources === 'function'
        ? confirmation.answeredBySources()
        : {},
    })
  }

  /**
   * 拒绝日志里记录的角色，只能是配置映射 / 人侧凭据映射的结果。
   * 工具参数 / agent 自述里的 role 一律不参与，未映射就是 unmapped。
   * @param {any} exec
   * @returns {string}
   */
  function mappedRoleFor(exec) {
    const map = effectiveRoles()
    if (Object.keys(map).length === 0) return 'unmapped'
    const sid = exec?.agent?.session?.id
    const key = typeof sid === 'string' && sid.length > 0 ? sid : 'global'
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      const role = map[key]
      if (typeof role === 'string' && role.trim().length > 0) return role.trim()
    }
    return 'unmapped'
  }

  /**
   * @param {any} exec
   * @returns {any} 带配置角色的执行上下文（永不读取 exec.arguments.role）
   */
  function withMappedRole(exec) {
    const map = effectiveRoles()
    if (Object.keys(map).length === 0) return exec // 未配置映射：保持既有宿主行为不变
    const sid = exec?.agent?.session?.id
    const key = typeof sid === 'string' && sid.length > 0 ? sid : 'global'
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      const role = map[key]
      if (typeof role === 'string' && role.trim().length > 0) {
        // 覆盖 exec 上任何自述角色：配置映射 / 人侧凭据是唯一来源。
        return { ...exec, agent: { ...(exec?.agent ?? {}), role } }
      }
      log.warn?.(`coderef-dsh: session ${key} 的 roles 映射值非法，按未映射处理`)
    }
    if (!warnedSessions.has(key)) {
      warnedSessions.add(key)
      log.warn?.(`coderef-dsh: session ${key} 未配置 roles 映射，角色守卫跳过（不读取工具参数里的 role 自述）`)
    }
    const agent = exec?.agent
    if (agent === null || typeof agent !== 'object' || !('role' in agent)) return exec
    const stripped = { ...agent }
    delete stripped.role
    return { ...exec, agent: stripped }
  }

  /**
   * 记录 guard 判定时已知的文件路径：只取工具参数里静态给出的被拒文件，
   * 不推断、不发明 trace_id 之类的关联语义。shell 命令没有静态路径 → 空串。
   * 参数可能是会抛错的 Proxy（见 test/telemetry.mjs），提取必须 fail-open：
   * 任何异常都吞成空串，绝不打断 guard 的判定与放行。
   * @param {any} exec
   * @returns {string}
   */
  function deniedPath(exec) {
    try {
      const paths = touchedPaths(String(exec?.name ?? ''), exec?.arguments)
      return paths.length > 0 ? String(paths[0]) : ''
    } catch {
      return ''
    }
  }

  // 事件溯源统一写入口（6.7.8）：pre-step 判定（inject_relevance / evidence_gate）与
  // 守卫判定（guard_decision）共用同一条落盘路径：<生效根>/.coderef/dsh/events/。
  // 按会话工作区落盘（解析不到退回配置根）；写失败只吞掉，绝不影响主流程。
  function recordReplayEvent(event) {
    try {
      let root = projectRoot
      try {
        if (typeof event?.session === 'string' && event.session.length > 0 && event.session !== 'global') {
          const ctxRoot = contextOf(event.session)?.context?.root
          if (typeof ctxRoot === 'string' && ctxRoot.length > 0) root = ctxRoot
        }
      } catch { /* 退回配置根 */ }
      appendEvent({ dir: join(root, '.coderef', 'dsh', 'events'), event })
      return true
    } catch {
      return false
    }
  }

  // 守卫决策事件（6.7.8，补 6.6.41 悬空项）：只记安全字段（decision / ruleId / tool / argsSha1），
  // 不落参数原文、文件路径、用户原话、拒绝理由全文（理由里可能带用户 quote）。写失败静默，
  // 绝不改变守卫的返回值（放行/拒绝语义原样保持）。
  function recordGuardDecision({ decision, ruleId, tool, args, session }) {
    try {
      recordReplayEvent(buildGuardDecisionEvent({ decision, ruleId, tool, args, session }))
    } catch { /* 记录失败不影响守卫判定 */ }
  }

  // One wrapper for all guards: a guard that throws would otherwise fail the
  // tool call it was only supposed to judge. Fail open, loudly, never break a
  // call — but record the exception so fail-open is measurable, not invisible.
  const guarded = guard => (exec) => {
    const resolved = withMappedRole(exec)
    /** @type {{ session: string, role: string, turn: any, tool: string, path: string }} */
    const event = {
      session: sessionKey(resolved),
      role: mappedRoleFor(exec),
      turn: resolved?.turn ?? null,
      tool: String(resolved?.name ?? ''),
      path: deniedPath(resolved),
    }
    try {
      const result = guard(resolved)
      if (typeof result === 'string' && result.length > 0) {
        const ids = denialIds(result)
        denialLog.record('guard_denial', {
          ...event,
          rule_id: ids.ruleId,
          intent_id: ids.intentId,
          reason: result,
        })
        // 判定事件（只记规则 id / 工具名 / 参数指纹；不记 reason 全文与路径）
        recordGuardDecision({
          decision: 'deny',
          ruleId: ids.ruleId || 'GUARD',
          tool: event.tool,
          args: resolved?.arguments,
          session: event.session,
        })
      }
      return result
    } catch (error) {
      const reason = String(error?.message ?? error)
      log.warn?.(`coderef-dsh: guard threw, call allowed: ${reason}`)
      denialLog.record('guard_error', { ...event, reason })
      recordGuardDecision({ decision: 'error', ruleId: 'GUARD-ERROR', tool: event.tool, args: undefined, session: event.session })
      return undefined
    }
  }

  // 角色 guard 不经 guarded()：它 fail-closed，判定异常不能放宽成"放行"。
  // 但拒绝同样要落盘成 dsh-guard.jsonl 证据，否则守卫生效过却没有可审计痕迹。
  const roleGuarded = guard => (exec) => {
    const resolved = withMappedRole(exec)
    /** @type {{ session: string, role: string, turn: any, tool: string, path: string }} */
    const event = {
      session: sessionKey(resolved),
      role: mappedRoleFor(exec),
      turn: resolved?.turn ?? null,
      tool: String(resolved?.name ?? ''),
      path: deniedPath(resolved),
    }
    /** @type {any} */
    let result
    try {
      result = guard(resolved)
    } catch (error) {
      const reason = String(error?.message ?? error)
      denialLog.record('guard_error', { ...event, rule_id: 'ROLE-GUARD', reason })
      recordGuardDecision({ decision: 'error', ruleId: 'ROLE-GUARD', tool: event.tool, args: undefined, session: event.session })
      return `coderef-dsh 角色 guard 拒绝：角色判定失败，拒绝操作（fail-closed）\n  原因：${reason}`
    }
    if (typeof result === 'string' && result.length > 0) {
      denialLog.record('guard_denial', { ...event, rule_id: 'ROLE-GUARD', reason: result })
      recordGuardDecision({
        decision: 'deny',
        ruleId: 'ROLE-GUARD',
        tool: event.tool,
        args: resolved?.arguments,
        session: event.session,
      })
    }
    return result
  }

  registerGuard(guarded(createIntentAssetGuard({ patterns: () => protectedPatterns, allow: () => proposalPatterns, projectRoot: () => projectRoot, trace })))
  registerGuard(guarded(createIntentGuard({ intentSet: () => current, projectRoot: () => projectRoot, trace })))
  registerGuard(guarded(createImportGuard({ intentSet: () => current, projectRoot: () => projectRoot, trace })))
  registerGuard(guarded(createChangeGuard({
    projectRoot: () => projectRoot,
    mode: options.changeGuard ?? 'all',
    trace,
    // 角色放行（对称 gov-confirm 的 humanRoles）：配了 roles 且调用者被映射为 human 时，
    // CHANGE-01～05 这些启发式软门不拦；未配角色体系时恒为 false，行为不变。
    isHuman: exec => mappedRoleFor(exec) === 'human',
  })))
  if (options.shellGuard !== false) registerGuard(guarded(createShellGuard({ intentSet: () => current, trace })))

  // Kernel bridge. Constructing it never spawns anything; the first call does.
  // A missing runtime therefore costs one unavailable tool, not a failed boot.
  //
  // The kernel is located by resolveKernelHome, never by projectRoot: the
  // audited project is not the judgment layer. If no kernel is installed the
  // bridge stays a stub whose error names what to set, instead of spawning
  // `python -m core.mcp_server` inside the user's repository.
  // LLM 模型来自 DSH 辅助模型体系（6.7.11）：向宿主声明任务 `coderef`，由用户在
  // DSH 设置里选模型（默认辅助模型 / 任务模型控件），插件不再保存偏好。
  // 只有解析出的 provider 在支持表里、且能从宿主 credentials 解析到凭据时才产出 env；
  // 任何失败/旧宿主缺服务都退化成 env=null（内核走自己的 env / ~/.coderef/config.json /
  // 默认），绝不影响启动。凭据只进 spawn env（内存），不打日志、不落盘。
  // auxSlot 同时供配置页的 llmView 复用（同一任务槽）。
  const auxSlot = bindCoderefAuxiliary(ctx)
  let llmHost = null
  try {
    llmHost = await resolveLlmForHost({ ctx, slot: auxSlot })
  } catch {
    llmHost = null
  }
  const llmEnv = llmHost?.env && typeof llmHost.env === 'object' ? llmHost.env : null

  const kernelHome = resolveKernelHome({
    explicit: options.kernelCwd,
    env: process.env,
    moduleDir: dirname(fileURLToPath(import.meta.url)),
  })
  const backend = options.kernel === false
    ? null
    : kernelHome.cwd === undefined
      ? createMissingKernelBackend(kernelHome)
      : createBackend({
        command: options.kernelCommand ?? process.env.CODEREF_PYTHON ?? 'python',
        args: options.kernelArgs ?? ['-m', 'core.mcp_server'],
        cwd: kernelHome.cwd,
        env: {
          // 工具面由宿主 toolPolicy（full/core/auto）决定；内核这个 env 只过滤 tools/list
          // 且宿主按名调用不经过它——默认 full 对齐，避免 5.x「lite」口径误导（6.7.7）。
          CODEREF_TOOL_PROFILE: options.kernelProfile ?? 'full',
          CODEREF_AUTO_SETUP: '0',
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
          // 判定层跑在用户项目旁的快照里：不要往它的目录写 __pycache__，
          // 否则每次启动都在被审计项目/插件目录里留下新文件（也会被审计扫到）。
          PYTHONDONTWRITEBYTECODE: '1',
          // 宿主模型覆盖（展开在后：CODEREF_MODEL/BASE_URL/PROVIDER/API_KEY 覆盖同名值；
          // 为 null 时保持上面原样）。
          ...(llmEnv ?? {}),
        },
        timeoutMs: Number(options.kernelTimeoutMs ?? 120_000),
        onStderr: options.kernelStderr === 'log' ? line => log.debug?.(`coderef: ${line}`) : undefined,
      })
  if (llmEnv !== null && llmHost?.view?.effective) {
    // 只打模型与来源；凭据值绝不进日志。
    log.info?.(`coderef-dsh: kernel LLM ← ${llmEnv.CODEREF_MODEL} @ ${llmEnv.CODEREF_BASE_URL}（来源 ${llmHost.view.effective.source}）`)
  } else if (typeof llmHost?.view?.effective?.warning === 'string' && llmHost.view.effective.warning.length > 0) {
    log.debug?.(`coderef-dsh: kernel LLM 未覆盖：${llmHost.view.effective.warning}`)
  }
  // 审计后的记分卡刷新器已按工作区根实例化（见 workspaceContextFor）。

  // Resident: consolidates after a turn instead of waiting to be called.
  const resident = backend === null || options.resident === false
    ? null
    : createResident({
      backend,
      projectRoot: activeRoot,
      trace,
      log,
      minIntervalMs: Number(options.residentIntervalMs ?? 180_000),
      debounceMs: Number(options.residentDebounceMs ?? 8_000),
      // 两条常驻线各自的内核任务上限：change_guard 与记忆复核的慢任务不能
      // 无限期挂着。数值与 createResident 的缺省一致（90s / 120s），这里透出
      // 成配置只是为了部署期可调，不改变默认行为。
      jobDeadlineMs: Number(options.residentJobDeadlineMs ?? process.env.CODEREF_RESIDENT_JOB_DEADLINE_MS ?? 90_000),
      memoryCheckDeadlineMs: Number(options.residentMemoryCheckDeadlineMs ?? process.env.CODEREF_RESIDENT_MEMORY_CHECK_DEADLINE_MS ?? 120_000),
      // Deterministic audit: costs no model call, so it is on by default. The
      // jobs that do cost money stay behind dreamAutoRun.
      memoryCheck: options.memoryCheck !== false,
      memoryCheckIntervalMs: Number(options.memoryCheckIntervalMs ?? 3_600_000),
    })
  if (resident !== null && typeof ctx.effect === 'function') ctx.effect(() => () => { resident.close() })

  // F3：给 5.x 的 remind（纪律复盘）一个常驻触发点。只在后端已就绪时低频跑
  // execute(intent=remind)+dispatch_report；有 forgotten 时把一行 `[提醒]` 拼进
  // 常驻注入段（readResident），无 forgotten 时 summary() 为空串，既有注入逐字不变。
  const remindProbe = backend === null || options.remindProbe === false
    ? null
    : createRemindProbe({
      backend,
      projectRoot: activeRoot,
      log,
      intervalMs: Number(options.remindIntervalMs ?? process.env.CODEREF_REMIND_INTERVAL_MS ?? 600_000),
    })
  if (remindProbe !== null && typeof ctx.effect === 'function') ctx.effect(() => () => { remindProbe.close() })

  // R9：宿主写入前变更守卫保护过的工作区，在改动落盘后（防抖）把与内核同口径的
  // git 指纹写进 `.coderef/session_state.json` 的 host_guard_fingerprint，供内核
  // `discipline_recall` 判定「变更守卫已覆盖」，不再误报「没有 change_guard 记录」。
  const hostGuardRecorder = backend === null
    ? null
    : createHostGuardRecorder({ projectRoot: activeRoot, log })
  if (hostGuardRecorder !== null && typeof ctx.effect === 'function') ctx.effect(() => () => { hostGuardRecorder.dispose() })

  // The graph keeps itself fresh from filesystem events; the kernel does the
  // incremental work (mtime+size snapshots), so this is cheap enough to leave on.
  const graph = backend === null || options.graph === false
    ? null
    : createGraphKeeper({
      backend,
      projectRoot: activeRoot,
      log,
      options: {
        minIntervalMs: Number(options.graphIntervalMs ?? 120_000),
        debounceMs: Number(options.graphDebounceMs ?? 5_000),
      },
    })
  if (graph !== null) {
    graph.start()
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { graph.close() })
  }

  // A dream costs a model call, which costs money the user did not authorize.
  // Off unless asked for, capped at one run per process.
  // Capability probe: says out loud when the kernel is degraded, instead of
  // letting a zero-edge graph read as "no impact found".
  const health = backend === null || options.health === false
    ? null
    : createCapabilityProbe({ backend, projectRoot: activeRoot })
  if (health !== null) void health.probe()

  // System self-evidence: the gate hit rate and injection rate, so "everything
  // looks configured" can be checked against "it is actually running".
  const metrics = backend === null
    ? null
    : createMetricsProbe({ backend, projectRoot: () => projectRoot, log })

  // Governance digest: in-flight work items, and nothing at all when the
  // governance ledger was never opened.
  const governanceDigest = backend === null
    ? null
    : createGovernanceProbe({ backend, projectRoot: () => projectRoot, log, digest: govIssuesDigest, askHuman: askHuman(), onEvent: emitEvent })
  if (governanceDigest !== null) void governanceDigest.refresh('startup')

  // Incremental scan: only newly-seen high findings are injected, and a wrong
  // project path never reaches the kernel (backend rejects it above).
  const scanProbe = backend === null
    ? null
    : createScanProbe({ backend, projectRoot: () => projectRoot, log })
  if (metrics !== null) void metrics.refresh('startup')

  // 技能包安装态：`skills/` 随插件发布，但 dsh 读的是项目里装下的那一份。
  // 只在「装了但落后 / 被人改过」时说话（missing 静默），判定 10 分钟一次。
  //
  // 提议纪律：同一会话只提议一次（Koin 的 "propose once per conversation"）。
  // 状态没变就不重复；状态变了（文件数/漂移类型）才允许再提一次。
  const proposals = createProposalOnce()
  const skillStatus = createSkillStatus({ projectRoot: activeRoot, proposals })

  // 版本门槛：内核版本取自 core/version.py（唯一真源）。读不到就 known:false，
  // 不猜兼容。主版本不一致时只提议一次对齐，不拒绝任何调用。
  const pluginVersion = (() => {
    try {
      return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version ?? ''
    } catch {
      return ''
    }
  })()
  const kernelVersion = kernelHome.cwd === undefined
    ? { version: '', known: false, reason: 'kernel not installed' }
    : readKernelVersion(kernelHome.cwd)

  // 常驻已就绪：这是外部消费者最需要的第一个事实（「插件真的在这个进程里」）。
  // 只在常驻线确实建起来时发；内核缺失时发 ready 会让消费者以为闭环可用。
  if (resident !== null) {
    emitEvent('resident.ready', {
      version: pluginVersion,
      kernel: {
        version: kernelVersion.version ?? '',
        known: kernelVersion.known === true,
        source: kernelHome.source,
        home: kernelHome.cwd ?? '',
      },
      projectRoot,
      confirm: runtime.confirm,
      auditAuto: runtime.auditAuto,
      events: events !== null ? events.status().webhook : 'off',
      triggers: triggersEnabled,
      triggerHttp: triggerHttpSpec.length > 0,
    }, { correlation_id: bootCorrelation })
  }

  // 外部触发：读 `.coderef/dsh/triggers/*.json`，动作固定四种（audit/governance/
  // dream/recover），按 id 去重（state.json 持久），处理完移进 done/ 或 failed/。
  // 默认关闭：它允许项目目录里的一个文件叫内核干活，这是能力面扩大，
  // 必须显式开（CODEREF_TRIGGERS=1）或配 CODEREF_TRIGGER_HTTP，不能被默认带进来。
  //
  // 放在 resident.ready 之后：轮询一启动就会立刻取走待处理卡，若排在前面，
  // 外部看到的第一条事件会是 trigger.accepted，而「插件已就绪」反而晚到。
  const triggerWatch = backend === null || !triggersEnabled
    ? null
    : createTriggerWatch({
      dir: join(projectRoot, '.coderef', 'dsh', 'triggers'),
      log,
      emit: emitEvent,
      secret: triggerSecret,
      run: createTriggerActions({ backend, projectRoot: () => projectRoot, log, emit: emitEvent }),
    })
  if (triggerWatch !== null) {
    triggerWatch.start()
    const signed = triggerSecret.length > 0 ? '，需签名' : ''
    log.info?.(`coderef-dsh: 触发入口已开（${join(projectRoot, '.coderef', 'dsh', 'triggers')}${signed}）`)
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { triggerWatch.close() })
  }

  // 可选 HTTP 触发端点：默认关闭；只绑 127.0.0.1，且必须有 Bearer token。
  const triggerHttp = triggerWatch === null || triggerHttpSpec.length === 0
    ? null
    : createTriggerHttp({
      watch: triggerWatch,
      spec: triggerHttpSpec,
      token: process.env.CODEREF_TRIGGER_TOKEN,
      log,
    })
  if (triggerHttp !== null) {
    const started = triggerHttp.start()
    if (started.started !== true) {
      log.warn?.(`coderef-dsh: HTTP 触发端点未启动：${String(started.reason ?? '未知原因')}`)
    }
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { triggerHttp.close() })
  }

  /**
   * 梦的忙碌门：宿主有别的重活时不发内核请求。
   *
   * 为什么要有：梦是一次真实 LLM 调用，而自动审计/常驻扫描/建图都要读全项目
   * 文件。两边同时跑只会互相拖慢，模型那边还要为空转买单。返回非空字符串
   * 就是「忙」，字符串进日志（用户能看到梦为什么这一拍没醒）。
   *
   * 引用的是稍后才赋值的 autoAuditRunning（let 声明在后面），但调用点都在
   * 异步定时器与 pre-step 里，那时 apply() 早已走完，不存在 TDZ。
   * @returns {string}
   */
  function dreamBusyReason() {
    if (autoAuditRunning === true) return '自动审计正在跑'
    if (resident?.status?.().running === true) return '常驻扫描正在跑'
    if (graph?.status?.().pending === true) return '知识图谱构建中'
    return ''
  }

  const dreamRunner = backend === null || options.dreamAutoRun !== true
    ? null
    : createDreamRunner({
      backend,
      projectRoot: activeRoot,
      log,
      options: {
        maxRuns: Number(options.dreamAutoRuns ?? 1),
        minIntervalMs: Number(options.dreamAutoIntervalMs ?? 7_200_000),
        // 后台常驻：没有对话也要醒。原来只挂在 pre-step 上，
        // 结果是「有人才看」——而观察者应该「没人也看」（DREAM.md 曾 10 天没更新）。
        // 仍然是 opt-in（要 dreamAutoRun 才走到这里），不替用户半夜花钱。
        background: true,
        busy: dreamBusyReason,
        // 每次「醒过」（成功 / SKIP / 失败）都发一条，事件消费者据此知道梦的结局。
        onEvent: emitEvent,
      },
    })
  if (dreamRunner !== null) {
    // 先等内核起来再敲第一次，别在插件刚激活时撞上去。
    const started = dreamRunner.startBackground?.()
    // 启动成功用 info：用户需要知道「梦现在会自己醒」这件事已经生效；
    // 没开就只留 debug，免得默认配置下每会话打一行噪音。
    if (started?.started === true) log.info?.('coderef-dsh: dream 后台常驻已启动（按有无新材料判断，不按钟点）')
    else log.debug?.('coderef-dsh: dream 后台未启动（dreamAutoRun 未开或内核不可用）')
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { dreamRunner.dispose?.() })
  }

  // 梦的生产侧：草稿链（P2）与评估回放（P3）。门控收在 `producerGates` 一处：
  // `dreamAutoRun` 没开就不构造生产器；`dreamAutoDraft` 只在它开着时才有效果。
  const dreamGates = backend === null ? null : producerGates(options)
  const dreamProducer = dreamGates === null
    ? null
    : createDreamProducer({
      backend,
      projectRoot: activeRoot,
      log,
      options: { ...dreamGates, busy: dreamBusyReason },
    })
  if (dreamProducer !== null) {
    const started = dreamProducer.startBackground?.()
    if (started?.started === true) log.info?.('coderef-dsh: 梦生产已启动（草稿 / 评估回放按预算轮转）')
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { dreamProducer.dispose?.() })
  }

  // Observation: around-dispatch, never mutating the result.
  const toolObserver = createToolObserver({
    trace,
    projectRoot: activeRoot,
    onMutation: () => {
      resident?.markDirty()
      // 宿主变更守卫已让这次写入落盘：防抖记录覆盖指纹（非 git 目录静默跳过）。
      hostGuardRecorder?.schedule()
      // 项目文件真的变了，梦也该知道——它整理的是「项目里发生的事」，
      // 不是「有人说话」。只让对话置位的话，用户埋头写代码时梦永远不醒
      // （DREAM.md 十天没更新的成因就是这个）。
      dreamRunner?.markExternal?.('write')
      // 审计也看到了：代码变了，那份审计结论开始过期。按本次调用所属工作区排一次。
      scheduleAutoAudit()
    },
  })
  // 观察者整条中间件跑在 exec 对应的工作区作用域里：写入路径的归属与后续自动审计
  // 都落到这次调用所在的会话工作区，而不是启动根或上一个会话。
  ctx.on('tools/execute', (exec, next) => workspaces.run(exec, () => toolObserver(exec, next)))

  /**
   * 自动审计的调度器（auditAuto=auto 才生效）。
   *
   * 为什么需要它：原来只有「标注过期」的能力，没有「让它不过期」的。
   * 侧栏天天写着「数据 12-06 已过期」，而没有任何东西会去更新它——
   * 一个常驻助理连自己的数据都不维护，那是它最说不通的地方。
   *
   * 三条约束（缺一条都会失控）：
   * 1. **必须有真实改动**才跑。不靠定时器空转——没人动代码就一次都不跑。
   * 2. **防抖**：同一批改动（连续保存 10 个文件）只扫一次，而不是 10 次。
   * 3. **限频**：两次自动扫描至少间隔 minIntervalMs，避免来回改文件把 CPU 占满。
   *
   * 为什么用「增量」而不是「全量」：实测全量 27 分钟（7804 文件），
   * 增量 6 秒。全量只在基线没建立时跑一次，由 ensureBaseline 负责。
   */
  let autoAuditTimer = null
  let autoAuditLastAt = 0
  let autoAuditRunning = false
  /** 连续改动攒到这么多秒就认为「这一批改完了」，可以扫了。 */
  const AUTO_AUDIT_DEBOUNCE_MS = 15_000
  /** 两次自动扫描之间的最小间隔。改得太勤也不该每 15 秒扫一次。 */
  const AUTO_AUDIT_MIN_INTERVAL_MS = 5 * 60_000
  /** 后台审计完成后，隔多久看一眼任务状态。审计可能跑很久，这里是轻量轮询。 */
  const AUTO_AUDIT_WATCH_INTERVAL_MS = 10_000
  /** 最多跟多久；超时只记日志，不让一个卡死的任务无限占着轮询。 */
  const AUTO_AUDIT_WATCH_TIMEOUT_MS = 45 * 60_000
  /** 同一 task_id 只派一个观察者，避免重复刷新记分卡。 */
  const autoAuditWatchTasks = new Set()

  /**
   * 记一笔「代码变了」。防抖 + 限频，到点才真扫。
   * @param {any} [sessionLike] 明确的会话/工作区；省略时按当前活跃（或最近）会话，再退回配置根
   * @returns {void}
   */
  function scheduleAutoAudit(sessionLike) {
    if (!autoAuditOn()) return
    if (backend === null) return
    if (autoAuditRunning) return
    // 限频：距上次不足最小间隔就不排队。不是「推迟」，是这次直接不排——
    // 反正下一批改动会再触发一次。
    if (autoAuditLastAt !== 0 && Date.now() - autoAuditLastAt < AUTO_AUDIT_MIN_INTERVAL_MS) return
    if (autoAuditTimer !== null) clearTimeout(autoAuditTimer)
    // 记下发起时的目标工作区：防抖计时器到点时会话可能已经切走，不能到点再解析。
    let target
    try {
      target = sessionLike === undefined ? workspaces.active() : workspaces.resolve(sessionLike)
    } catch {
      target = workspaces.resolve('')
    }
    autoAuditTimer = setTimeout(() => {
      autoAuditTimer = null
      void runAutoAudit(target)
    }, AUTO_AUDIT_DEBOUNCE_MS)
    // 不能让这个计时器把进程粘着不退出（它只是「稍后再说」，不是「等任务完成」）。
    autoAuditTimer.unref?.()
  }

  /**
   * 真扫一次。
   *
   * 用 coderef_audit 而不是 coderef_scan：audit 会一次跑完 11 个检测器并落盘
   * 审计产物（四态和报告页读的就是它）。scan 只回答「这一批文件有什么」，
   * 不产出 sidecar 文件，落不了盘。
   *
   * @param {any} [target] 解析好的工作区（含 root/source/sessionId）；省略时按当前活跃会话
   * @returns {Promise<void>}
   */
  async function runAutoAudit(target = workspaces.active()) {
    if (autoAuditRunning) return
    autoAuditRunning = true
    autoAuditLastAt = Date.now()
    // 自动审计只跑一个工作区：作用域内按会话，作用域外按最近活跃会话，都没有才是配置根。
    const context = workspaceContextFor(target)
    const sessionId = target?.source === 'session' && typeof target.sessionId === 'string' ? target.sessionId : ''
    try {
      // 先让本工作区的报告探针认一下当前产物，避免拿旧结论当新结果。
      context.probe.refresh(sessionId)
      const started = await backend.call('coderef_audit', {
        project_path: context.root,
        // 后台跑：审计是重活，不该卡住用户当前这一轮对话。
        background: true,
      })
      // 后台任务只回 task_id。这里**不在调度器里等它**——等它会让调度器占着
      // 线程 27 分钟。但也不能「等下一轮」：没人说话时下一轮永远不会来，
      // 记分卡就会一直停在上一轮。改成单独派一个轻量观察者，完成后当轮补刷。
      const taskId = started?.task_id
      if (typeof taskId === 'string' && taskId.length > 0) {
        log.debug?.(`coderef-dsh: 自动审计已在后台跑（${taskId}），完成后补刷记分卡`)
        void watchAutoAuditTask(taskId, target)
      } else if (started?.ok === true) {
        log.debug?.('coderef-dsh: 自动审计同步完成，产物已更新')
        emitEvent('audit.finished', { source: 'auto', ok: true, taskId: null, reason: '' }, { run_id: randomUUID() })
        context.probe.refresh(sessionId)
        // 审计刚落盘，记分卡还是上一轮的：同步链路里顺手补一次（内部仍有新旧判断）。
        void context.refresher?.refresh?.()
      } else {
        const reason = String(started?.error ?? started?.status ?? '未知')
        log.debug?.(`coderef-dsh: 自动审计没跑成：${reason}`)
        emitEvent('audit.finished', { source: 'auto', ok: false, taskId: null, reason }, { run_id: randomUUID() })
      }
    } catch (error) {
      log.debug?.(`coderef-dsh: 自动审计失败：${String(error?.message ?? error)}`)
    } finally {
      autoAuditRunning = false
    }
  }

  /** Anything that should have been available and is not. Surfaced to the model. */
  const degradations = []

  // 宿主版本探针：engines 只在插件管理器的市场路径上被校验，`file:` 安装、
  // 手改 profile、从别的机器搬来的 profile 都会绕过它。插件自己问一次，
  // 读不到版本就如实说「读不到」——不把「没能判断」冒充成「匹配」。
  // 支持的版本注入空串：每轮都报告「一切正常」只会训练用户忽略真正的告警。
  const host = probeHost({ ctx })
  /** 会话 → 已提示过宿主版本问题；只在首次 pre-step 注入，避免每轮重复。 */
  const hostNoticeSessions = new Set()
  if (host.supported === false) log.warn?.(`coderef-dsh ${host.line}`)
  else log.debug?.(`coderef-dsh: host ${host.version || 'unknown'} (${host.source})`)

  // 默认关闭的治理开关不是"功能缺失"，而是"看起来有、实际没开"。和工具注册
  // 失败一样进 degradations，让 [能力] 段把它们说出来，不阻断、不抛错。
  const governanceGap = governanceDegradation({ roleGuards: roleGuardsEnabled, governance: governanceEnabled })
  // 治理开关的说明只由 [治理] 那一行讲（context/index.js 的治理段）。
  // 这里再进 [能力] 就是同一件事说两遍——用户读到两行几乎一样的话，
  // 只会以为「是不是出了两个问题」。
  if (governanceGap !== null) log.debug?.(`coderef-dsh ${governanceGap}`)

  if (backend !== null) {
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { backend.close() })
    if (options.auditTool !== false) {
      // Register each declaration on its own: one bad schema must not take the
      // rest of the tools down with it, and a failure must not vanish into a log
      // line the model never reads. (The audit tool's own schema was rejected by
      // the host once, and the refusal was swallowed here.)
      for (const definition of createKernelToolDefinitions({
        backend,
        projectRoot: activeRoot,
        // coderef_report 读人话报告页要用「生效根」：父工作区下探到子项目 B 时
        // 报告写在 B，工具也必须去 B 找，不能仍按会话根 A 报「尚未生成」。
        reportRoot: reportRootForCurrentWorkspace,
        intentBinding,
        // coderef_task_list reads the opt-in queue; null means not configured
        // and its assert fails closed instead of claiming an empty queue.
        taskQueue,
        // gov_schedule's human gate needs the effective role map; human is
        // derived from answeredBy at call time, never from tool arguments.
        roleResolver: exec => {
          const map = effectiveRoles()
          const sid = String(exec?.agent?.session?.id ?? 'global')
          return map[sid] ?? null
        },
        timeoutMs: Number(options.auditTimeoutMs ?? 600_000),
      })) {
        try {
          // 经工作方向网关：writing 下只缓存不注册；恢复时按原顺序重挂。
          if (registerTool(scopedDefinition(definition))) {
            log.info?.(`coderef-dsh: ${definition.name} registered (kernel on demand)`)
          }
        } catch (error) {
          const reason = String(error?.message ?? error)
          log.warn?.(`coderef-dsh: ${definition.name} registration failed: ${reason}`)
          degradations.push(`${definition.name} 工具未注册成功：${reason}`)
        }
      }
    }
  }

  // 画布清单路由（侧栏「画布」区块的唯一数据源）：只读 `.coderef/canvas/` 下的真实文件。
  // 宿主没有 webServer（CLI/TUI）时如实不注册，侧栏会显示「读不到画布列表」而
  // 不是「还没有画布」——后者会把"没有接口"误报成"没有产物"。
  try {
    // 画布列表与四态/报告页/画布工具共用同一个工作区解析器（按 sessionId → header.cwd）。
    const route = registerCanvasRoute({ ctx, projectRoot: () => projectRoot, log, sessionRoot: workspaces.resolve })
    if (route.registered === true) {
      log.info?.(`coderef-dsh: canvas list route registered (${CANVAS_ROUTE_PATH})`)
      if (typeof route.dispose === 'function' && typeof ctx.effect === 'function') {
        ctx.effect(() => () => route.dispose())
      }
    } else {
      log.debug?.(`coderef-dsh: canvas list route not registered: ${String(route.reason ?? '未知原因')}`)
    }
  } catch (error) {
    log.warn?.(`coderef-dsh: 画布清单路由接线失败：${String(error?.message ?? error)}`)
  }

  // 成果清单路由（前端「成果」页签的唯一数据源）：只读项目根下已知位置的真实产物
  // （人话报告/审计发现/Wiki/画布/架构与知识图谱/操作记忆/意图规则/治理台账）。
  // 与画布清单共用同一个工作区解析器（按 sessionId → header.cwd），只读不写盘。
  // 宿主没有 webServer（CLI/TUI）时如实不注册，前端会显示「读不到成果清单」。
  try {
    const artifactsRoute = registerArtifactsRoute({
      ctx,
      projectRoot: () => projectRoot,
      log,
      // 只有宿主显式配置了 intentDir 才覆盖；否则由收集器按解析到的项目根用 <root>/intent
      // （会话工作区与配置根不同时，不能把配置根的意图目录套到会话项目上）。
      intentDir: options.intentDir ? resolve(options.intentDir) : '',
      sessionRoot: workspaces.resolve,
    })
    if (artifactsRoute.registered === true) {
      log.info?.(`coderef-dsh: artifacts route registered (${ARTIFACTS_ROUTE_PATH})`)
      if (typeof artifactsRoute.dispose === 'function' && typeof ctx.effect === 'function') {
        ctx.effect(() => () => artifactsRoute.dispose())
      }
    } else {
      log.debug?.(`coderef-dsh: artifacts route not registered: ${String(artifactsRoute.reason ?? '未知原因')}`)
    }
  } catch (error) {
    log.warn?.(`coderef-dsh: 成果清单路由接线失败：${String(error?.message ?? error)}`)
  }

  // 左侧「CodeRef 配置」页的读写接缝：保存后原地更新 runtime，立即生效。
  try {
    const cfgRoute = registerConfigRoute({
      ctx,
      projectRoot: () => projectRoot,
      log,
      runtime,
      // GET / POST 响应里的 `llm` 段：每次现场向宿主要（不缓存），只回 view + options，
      // 绝不回 env / 凭据值。
      llmView: async () => {
        const resolvedLlm = await resolveLlmForHost({ ctx, slot: auxSlot })
        return {
          ...resolvedLlm.view,
          options: resolvedLlm.options,
          ...(resolvedLlm.warning ? { warning: resolvedLlm.warning } : {}),
        }
      },
    })
    if (cfgRoute.registered === true) {
      log.info?.(`coderef-dsh: config route registered (${CONFIG_ROUTE_PATH})`)
      if (typeof cfgRoute.dispose === 'function' && typeof ctx.effect === 'function') {
        ctx.effect(() => () => cfgRoute.dispose())
      }
    } else {
      log.debug?.(`coderef-dsh: config route not registered: ${String(cfgRoute.reason ?? '未知原因')}`)
    }
  } catch (error) {
    log.warn?.(`coderef-dsh: 配置路由接线失败：${String(error?.message ?? error)}`)
  }

  // 只读度量报告：默认开启（不改动任何判定，只查询已落盘证据）。
  // 分母为 0 时输出「不可算」；近似口径改名，不冒充本名指标。
  if (options.metricsTool !== false) {
    try {
      const definition = createMetricsToolDefinition({ root: activeRoot })
      if (registerTool(scopedDefinition(definition))) {
        log.info?.(`coderef-dsh: ${definition.name} registered (read-only metrics)`)
      }
    } catch (error) {
      const reason = String(error?.message ?? error)
      log.warn?.(`coderef-dsh: metrics report registration failed: ${reason}`)
      degradations.push(`coderef_metrics_report 工具未注册成功：${reason}`)
    }
  }

  // 度量快照工具：只读查询 + 显式写入，不改任何判定逻辑。
  // 默认开启；写失败只 warn，绝不影响工具调用本身。
  if (options.metricsSnapshotTool !== false) {
    try {
      const definition = createSnapshotToolDefinition({ root: activeRoot, log })
      if (registerTool(scopedDefinition(definition))) {
        log.info?.(`coderef-dsh: ${definition.name} registered (metrics snapshot)`)
      }
    } catch (error) {
      const reason = String(error?.message ?? error)
      log.warn?.(`coderef-dsh: metrics snapshot registration failed: ${reason}`)
      degradations.push(`coderef_metrics_snapshot 工具未注册成功：${reason}`)
    }
  }

  // 治理主链的阶段门。默认关闭：它会改变"能不能继续"的判定，属于会改变
  // 日常协作节奏的东西，不该在用户没要求时生效。
  const governance = governanceEnabled
  const stageDir = join(projectRoot, '.coderef', 'dsh', 'stage')
  const confirmation = createPersistentConfirmation({
    confirmation: createConfirmationGate({ ctx, log, roles: roleMap }),
    dir: stageDir,
    log,
  })

  // 角色 guard 是显式开启才注册的新一层，单调叠加在上面五道路径 guard 之上：
  // 不改它们的 fail-open 语义，也不经过 `guarded()`（而经 roleGuarded 记录拒绝）。
  // 角色 guard 一律 fail-closed，角色来源只能是上面的 roles 映射。
  // 默认不注册——没有配置映射时不能把日常调用全拦死。
  if (roleGuardsEnabled) {
    registerGuard(roleGuarded(createAuditorGuard({ projectRoot: () => projectRoot, log })))
    if (writeScopes !== null) {
      // fail-closed by construction; do not route through `guarded()` (fail-open).
      registerGuard(roleGuarded(createWriteScopeGuard({
        projectRoot: () => projectRoot,
        roles: roleMap,
        scopes: writeScopes,
        log,
      })))
    }
    // sub 不是默认角色：只有显式映射到 SUB_ROLE 的会话才会被这道守卫命中；
    // 未映射会话的自述 role 会被 withMappedRole 剥掉，日常调用不被冻结。
    registerGuard(roleGuarded(createRoleGuard({
      role: SUB_ROLE,
      rule: 'SUBAGENT-PREREQUISITES',
      log,
      decide: exec => {
        try {
          assertSubagentPrerequisites({
            agent: exec?.agent,
            tools: exec?.tools,
            confirmation,
            trace,
          })
          return undefined
        } catch (error) {
          // 把「缺哪几条」原样作为拒绝理由，不让 fail-closed 的通用文案盖掉它。
          return String(error?.message ?? error)
        }
      },
    })))
    // 评审角色工具面（reviewer-guard）：只读 + 只能写自己的评审报告目录，
    // 并在重放 coderef_whitelist(action=add) 这类「读工具里的写动作」时直接拒绝
    // （评审只判、不改评估标尺）。与上面两道一样默认不命中：只有 roles 映射
    // 显式把某个会话映射为 reviewer 角色时才生效，未映射会话行为不变。
    // 注册在 sub 之后，保持既有 guard 下标（approval-credential 等按索引取闸）不动。
    registerGuard(roleGuarded(createReviewerGuard({ projectRoot: () => projectRoot, log })))
    log.info?.('coderef-dsh: role guards enabled (fail-closed)')
  }

  // 执行前断言：只有显式列入 taskQueue.guardedTools 的工具才会被拦。名单默认空，
  // 因此 opt-in 开启队列也不会注册守卫，既有工具/守卫行为保持不变。名单非空时
  // 才把 R3 的 assertClaimed 真正接进工具执行路径（经 guarded() 与其他守卫同构）。
  const guardedToolNames = taskQueueOption !== null && typeof taskQueueOption === 'object'
    && Array.isArray(taskQueueOption.guardedTools)
    ? taskQueueOption.guardedTools.map(name => String(name))
    : []
  if (taskQueue !== null && guardedToolNames.length > 0) {
    const guardedTools = new Set(guardedToolNames)
    registerGuard(guarded(exec => {
      if (!guardedTools.has(String(exec?.name ?? ''))) return undefined
      const workItemId = exec?.arguments?.work_item_id ?? exec?.work_item_id
      return taskQueue.assertClaimed(exec, workItemId)
    }))
    log.info?.('coderef-dsh: task-claim guard enabled for listed tools')
  }

  // 治理确认的人闸：把问题标成「已确认」/ 判定误报，必须是人的决定。
  //
  // 实测发现 coderef_gov_transition 原本没有任何角色检查，AI 能自己把
  // 「发现」标成「已确认」——那张台账的全部意义（人看过、认可这个判断）就没了。
  //
  // 为什么挂在这（链尾）而不是靠前：既有测试用 `guards[N]` 取具体那一道闸，
  // 插在中途会把索引全部错位（我先插在角色守卫之前，四个测试连锁失败）。
  // 放最后，前面的位置不动。
  //
  // 用 guarded() 而非 roleGuarded()：这是「业务规则」不是「安全边界」，
  // 拒绝要落到 dsh-guard.jsonl 可查，但不该 fail-closed 到崩掉工具。
  // 这道闸要不要挂，由「要不要人看一眼」决定：
  //   confirm=auto（默认）→ 不挂。AI 自己推进，记录照留，只是不拦。
  //   confirm=review / strict → 挂上，推进状态必须人签。
  // 显式写 govConfirmGate 时以它为准（老配置不会被新默认值悄悄改掉行为）：
  //   govConfirmGate: true  → 强制挂（等同 review）
  //   govConfirmGate: false → 强制不挂
  const gateByOption = options.govConfirmGate
  const gateOn = gateByOption === true ? true
    : gateByOption === false ? false
    : askHuman()
  if (gateOn) {
    registerGuard(guarded(createGovConfirmGuard({
      mappedRoleFor: exec => mappedRoleFor(exec),
      humanRoles: ['human'],
      // strict 下 AI 连「代签」都不许；review 下允许带人签字的路径。
      // 两者的差别交给守卫和提示去表达，这里只把策略传下去。
      forbidSelfSign: () => forbidsSelfSign(runtime.confirm),
      enabled: askHuman,
      // 没配角色映射时这道闸不生效：否则「谁是人都判不出来」，
      // 会把人也一起拒掉，治理工具彻底没法用。代价（默认下 AI 仍能自签）
      // 已写进 [治理] 提示与已知限制。
      hasRoleSystem: () => Object.keys(effectiveRoles()).length > 0,
    })))
    // 画布标注写回的人闸（R8）：apply 会落 savedBy=human，等同人签字。
    // 与治理人闸同一套策略、同一个角色来源；只认 action=apply，propose 放行。
    registerGuard(guarded(createCanvasConfirmGuard({
      mappedRoleFor: exec => mappedRoleFor(exec),
      humanRoles: ['human'],
      forbidSelfSign: () => forbidsSelfSign(runtime.confirm),
      enabled: askHuman,
      hasRoleSystem: () => Object.keys(effectiveRoles()).length > 0,
    })))
  } else if (askHuman() === false) {
    log.info?.('coderef-dsh: 治理人闸未启用（confirm=auto，AI 自己推进）')
  }

  // 参数形态判据（判据即数据）。挂在链尾：既有测试用 `guards[N]` 取具体那一道闸，
  // 插在中途会把索引错位；链尾只影响「同时命中时先报哪一条」。
  //
  // 判据包是随包发布的 JSON（src/guards/rules/），坏判据在装载期被拒装并说明原因，
  // 一条坏判据不会让整包失效，也不会让插件启动失败。
  // 账本只读 + 追加；误报登记只由人跑 scripts/rule-verdict.mjs。
  let paramRules = { version: 0, rules: [], rejected: [] }
  if (options.paramRules !== false) {
    paramRules = loadRulePack()
    for (const rejected of paramRules.rejected) {
      log.warn?.(`coderef-dsh: 判据拒装 ${rejected.id || '(无 id)'} —— ${rejected.reason}`)
    }
    if (typeof paramRules.error === 'string') log.warn?.(`coderef-dsh: ${paramRules.error}`)
    const ruleHistory = createCallHistory()
    const ruleLedger = createRuleLedger({
      dir: join(projectRoot, '.coderef', 'dsh'),
      log,
      readDenials: () => denialLog.read(),
    })
    registerGuard(guarded(createParamRuleGuard({
      pack: paramRules,
      trace,
      ledger: ruleLedger,
      history: ruleHistory,
      projectRoot: () => projectRoot,
    })))
    log.info?.(`coderef-dsh: 参数判据 ${paramRules.rules.length} 条（拒装 ${paramRules.rejected.length}）`)
  }

  const stageMachine = createPersistentStageMachine({
    stages: createStageMachine({ stages: GOVERNANCE_STAGES, confirmation }),
    dir: stageDir,
    log,
  })
  const dreamProtocol = createDreamProtocol({
    // 作用域内取当前会话工作区，作用域外退回配置根。
    readDream: () => readDream(activeRoot()),
    seed: async note => {
      if (backend === null) return
      await backend.call('coderef_dream', {
        action: 'seed',
        // 按当前工作区根落盘：会话工作区是 B 时写到 B，不再固定写启动根。
        project_path: activeRoot(),
        text: note.text,
        kind: note.kind,
      })
    },
    log,
  })
  if (governance) {
    if (registerTool(scopedDefinition(createStageToolDefinition({ stageMachine, confirmation })))) {
      log.info?.('coderef-dsh: governance stage gate enabled')
    }
  }

  // L1/L3 编排链的常驻可见：只把状态投影进 pre-step，不注册工具、不接 guard。
  // README:176-184 说"刻意不接成模型工具"——接成工具会变成又一层没人遵守的文档；
  // 这里接的是 readSkill 注入：状态每轮可见，但绝不拒绝动作。
  const probeChain = createProbeChain({
    stages: createStageMachine({ stages: PROBE_STAGES }),
    backend,
    projectRoot: activeRoot,
    log,
  })
  // 绑定到真链：模型用 coderef_probe 查进度/推进时，看到的就是注入里那条链。
  bindProbeChain(probeChain)
  const assetChain = createAssetChain({
    stages: createStageMachine({ stages: ASSET_STAGES }),
    backend,
    projectRoot: activeRoot,
    log,
  })

  // 把「写文件」事件喂给探查链。
  //
  // 探查链原来**根本没接线**：`onChange` 全库 0 处调用，所以它永远停在第一步，
  // 注入里那行提示永远说同一句话——等于装饰。
  // 它的推进一步是「被动观察」：真的动了代码，链就往前走，不需要人手动点。
  //
  // 只喂探查链。资产链（assess / normalize / replicate）是「人登记设计资产」的
  // 主动工具，压根没有 onChange——它不是被事件推进的，喂事件没有意义。
  //
  // 挂在这里而不是靠前，是因为 probeChain 在这才创建好；
  // 且在 observer 之后注册，保证「写成功」才喂事件（失败的不算一步）。
  if (typeof ctx.on === 'function') {
    // 工具 → 它能证明「哪一步做过了」。
    //
    // 关键约束（读 probe.js:478-486 得到的）：onChange 的 step 事件**只认当前阶段**，
    // 传一个超前或落后的 stage 会被判「不可跳级」直接拒绝。所以这里不能按工具名
    // 硬指某个阶段，只能问链「你现在停在哪」——工具能证明那一步，就推那一步；
    // 证明不了就只把证据记下、不推进。按顺序前进是阶段机的事，不是这里的事。
    const TOOL_EVIDENCE = new Map([
      // 这几个工具各自能证明「我干的活属于哪一类」，用于判断证据是否对口。
      ['coderef_audit_advisor', new Set(['probe-route', 'probe-scan'])],
      ['coderef_scan', new Set(['probe-scan', 'probe-route'])],
      ['coderef_verify_findings', new Set(['probe-verify'])],
      ['coderef_audit', new Set(['probe-route', 'probe-scan', 'probe-verify'])],
      ['coderef_whitelist', new Set(['probe-denoise'])],
    ])
    ctx.on('tools/execute', async (exec, next) => {
      const result = await next()
      // 记账失败绝不影响调用本身：这条链只是观察者，不能成为新的故障点。
      try {
        if (result?.isError === true) return result
        const toolName = String(exec?.name ?? '')
        // 两条推进通路，证据形状不同：
        //   ① 工具跑完 → 推进到它对应的那一步（按 step 事件，不按「变更触发」）
        //   ② 真落盘的写操作 → 只要链还没开始，就记「变更触发」并起步
        // 以前只有 ②，于是「只查不改」的场景永远停在第一步——
        // 而那恰恰是最常见的情形：先看看有什么问题，还没动手改。
        const targetStages = TOOL_EVIDENCE.get(toolName)
        if (targetStages !== undefined) {
          // 问链现在停在哪一步，只在「这个工具能证明当前这一步」时才推进。
          const current = String(probeChain.status(sessionKey(exec))?.stage ?? '')
          if (targetStages.has(current)) {
            await probeChain.onChange({
              type: 'step',
              stage: current,
              status: 'ok',
              session: sessionKey(exec),
              tool: toolName,
              // 用真实返回摘要当证据：onChange 会判「静默空」，空证据会被拒。
              summary: String(
                result?.content?.[0]?.text
                ?? result?.summary
                ?? result?.text
                ?? `已跑完 ${toolName}`,
              ).slice(0, 400),
            })
            return result
          }
          // 能被证明、但当前步骤还没走到那一步：只记下工具跑过，不推进。
          // 这里刻意不「预支」后面的步骤——那正是 12-08 版本不肯硬造的东西。
          log.debug?.(`coderef-dsh: ${toolName} 跑完，但链停在「${current}」，不推进`)
          return result
        }
        const paths = touchedPaths(exec?.name, exec?.arguments)
        if (paths.length === 0) return result
        await probeChain.onChange({
          type: 'pre-change',
          session: sessionKey(exec),
          tool: toolName,
          paths,
        })
      } catch (error) {
        log.debug?.(`coderef-dsh: 探查链推进失败（${String(error?.message ?? error)}）`)
      }
      return result
    })
  }
  // 专项改造链：四阶段、人确认不可由 AI 替代。只投影状态，不落地改码。
  //
  // 之前是「空转」的：状态只在内存闭包里，而 `record` 全仓 0 处调用——
  // 没有任何入口写入内容，所以注入里永远是「未闭环（0/4 步）」。
  // 现在两件事补上：contentContract 强制每阶段带可核验证据，
  // journal 落盘让状态跨会话、跨重启存活（否则每次重启回到 0/4）。
  const retrofitJournal = createRetrofitJournal(projectRoot, log)
  const retrofitChain = createRetrofitChain({
    stages: createStageMachine({ stages: RETROFIT_STAGES }),
    log,
    contentContract: true,
    journal: retrofitJournal,
  })

  // 「等你点头」必须真的点得到。
  //
  // 盘点发现的死结：系统每轮说「2 件事等你拿主意」，但既没有工具也没有按钮，
  // 用户照做不了——提示是对的，路是断的。这个工具就是那条路。
  //
  // 它是宿主侧工具（不走内核）：签字是人做的动作，不该混进「模型能调」的内核工具表。
  try {
    if (typeof ctx.tools?.register === 'function') {
      if (registerTool(scopedDefinition(buildRetrofitSignTool({ retrofitChain, journal: retrofitJournal, confirmation })))) {
        log.info?.('coderef-dsh: coderef_retrofit_sign registered')
      }
    }
  } catch (error) {
    const reason = String(error?.message ?? error)
    log.warn?.(`coderef-dsh: 签字工具注册失败：${reason}`)
    degradations.push(`coderef_retrofit_sign 工具未注册成功：${reason}`)
  }

  // 治理那边的签字入口。缺了它，同一句「等你拿主意」就一半能办、一半办不了。
  try {
    if (typeof ctx.tools?.register === 'function') {
      if (registerTool(scopedDefinition(buildGovConfirmTool({ backend, projectRoot: activeRoot, confirmation })))) {
        log.info?.('coderef-dsh: coderef_gov_confirm registered')
      }
    }
  } catch (error) {
    const reason = String(error?.message ?? error)
    log.warn?.(`coderef-dsh: 治理签字工具注册失败：${reason}`)
    degradations.push(`coderef_gov_confirm 工具未注册成功：${reason}`)
  }

  // 画布标注写回（R8）：草案 → 人确认 → 写 target_arch。AI 不得自确认，
  // 所以它必须是独立入口，不能混在「生成画布」里顺手改配置。
  try {
    if (typeof ctx.tools?.register === 'function') {
      if (registerTool(scopedDefinition(createCanvasAnnotateTool({ projectRoot: activeRoot, confirmation })))) {
        log.info?.('coderef-dsh: coderef_canvas_annotate registered (host-side)')
      }
    }
  } catch (error) {
    const reason = String(error?.message ?? error)
    log.warn?.(`coderef-dsh: 画布标注工具注册失败：${reason}`)
    degradations.push(`coderef_canvas_annotate 工具未注册成功：${reason}`)
  }

  // 资产链的入口：注入里说「哪些做法值得留下来，还没记下一条」，
  // 但原来没有工具能登记——话说得对，路是断的。
  try {
    if (typeof ctx.tools?.register === 'function') {
      if (registerTool(scopedDefinition(buildAssetChainTool({ assetChain, projectRoot: activeRoot })))) {
        log.info?.('coderef-dsh: coderef_asset_chain registered')
      }
    }
  } catch (error) {
    const reason = String(error?.message ?? error)
    log.warn?.(`coderef-dsh: 资产链工具注册失败：${reason}`)
    degradations.push(`coderef_asset_chain 工具未注册成功：${reason}`)
  }
  // 意图守卫：拿现成的意图集合与梦摘要，逐条盘查有无证据。
  const residentIntentGuard = createResidentIntentGuard({
    intentSet: () => current,
    readDream: () => readDream(activeRoot()),
    log,
  })
  /** 当前记分口径指纹（读内核的 scorecard_weights.json 算）：报告页读旧记分卡时
   * 用它比对，口径变过就把旧分数标「按旧口径、需重算」，不当现行结论读。 */
  function criteriaDigestNow() {
    try {
      if (kernelHome?.cwd === undefined) return null
      const weights = readFileSync(join(kernelHome.cwd, 'core', 'scorecard_weights.json'), 'utf8')
      return criteriaDigest(JSON.parse(weights))
    } catch {
      return null // 读不到口径文件：不比，不装作比过
    }
  }
  /**
   * 每个工作区根一套侧栏数据源：报告探针（四态/报告页）、记分卡刷新器、治理探针、
   * 自证指标、巡检、记忆摘要与报告页写入器。按需懒创建并缓存。
   *
   * 为什么按根隔离而不是全局一份：这些对象各自带 cache / lastAt / lastKey 等状态。
   * 多工作区共用一份时，切到 B 会话会先读到 A 的缓存（甚至因限频不再刷新），
   * 正是 issue #23 里「四态留在旧项目」的成因。
   */
  const workspaceContexts = new Map()
  /**
   * 上下文上限：每套上下文各带探针/缓存，会话开得再多也不能无限增长。
   * 超过上限按最近最少使用淘汰最旧的，并释放它名下的探针（见 disposeWorkspaceContext）。
   */
  const MAX_WORKSPACE_CONTEXTS = 12

  /** 释放一个工作区上下文名下的探针（只关本上下文自建的那些，共享单例不在此列）。 */
  function disposeWorkspaceContext(context) {
    if (context === null || context === undefined) return
    const owned = Array.isArray(context.ownedProbes) ? context.ownedProbes : []
    for (const probe of owned) {
      try { probe?.close?.() } catch { /* 关闭失败不影响其它资源释放 */ }
    }
  }

  // 插件卸载时释放所有工作区上下文名下仍存活的探针（待定轮询不能拖住宿主退出）。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const context of workspaceContexts.values()) disposeWorkspaceContext(context)
      workspaceContexts.clear()
    })
  }
  /**
   * @param {{ root: string, source?: 'session'|'config', sessionId?: string }} resolved 已解析的工作区
   */
  function workspaceContextFor(resolved) {
    const resolvedRoot = typeof resolved?.root === 'string' && resolved.root.length > 0 ? resolved.root : projectRoot
    // 同一工作区只有一套上下文：Windows 下 header.cwd 与配置根仅大小写/分隔符不同也归一。
    const isConfigRoot = workspaceKey(resolvedRoot) === workspaceKey(projectRoot)
    // 命中配置根时用配置根原样路径，保持下方 root === projectRoot 的共享单例判断成立。
    const root = isConfigRoot ? projectRoot : resolvedRoot
    const key = isConfigRoot ? workspaceKey(projectRoot) : workspaceKey(root)
    const existing = workspaceContexts.get(key)
    if (existing !== undefined) {
      // LRU：命中的上下文挪到队尾（Map 按插入顺序迭代）。
      workspaceContexts.delete(key)
      workspaceContexts.set(key, existing)
      return existing
    }
    const source = resolved?.source === 'session' ? 'session' : 'config'
    // 四态数据源：report 读落盘产物（纯本地 IO），按根实例化，避免缓存跨工作区串味。
    const probe = createReportProbe({
      projectRoot: root,
      // 与画布路由同一口径：来源是会话时保持 session 措辞，退回配置根时不冒充会话。
      sessionRoot: () => ({ root, source }),
      log,
    })
    /**
     * 报告上下文实际生效的项目根（issue #24）：会话工作区是父目录、探针自动下探到
     * 子项目 B 后就是 B；没有下探时仍是会话根 A。必须在 probe.refresh() 之后取，
     * 刷新前退回 A。记分卡刷新、架构取数、报告页写入与页面标注全部用它，
     * 保证同一份人话报告只来自一个项目根（不能 A 的架构拼 B 的 findings）。
     */
    const effectiveRoot = () => {
      try {
        const value = typeof probe.activeRoot === 'function' ? probe.activeRoot() : ''
        return typeof value === 'string' && value.length > 0 ? value : root
      } catch {
        return root
      }
    }
    const refresher = createScorecardRefresher({
      // 跟生效根走：B 的 findings 要配 B 的记分卡，不能拿 A 的 scorecard 当 B 的。
      projectRoot: effectiveRoot,
      backend,
      autoAudit: autoAuditOn(),
      scanTs: () => {
        const st = probe.status()
        return st?.available === true ? String(st.scanTs ?? '') : ''
      },
      log,
    })
    // 配置根复用启动期那套单例（保留启动刷新与事件行为），其它根按需另建。
    const governanceProbe = root === projectRoot && governanceDigest !== null
      ? governanceDigest
      : backend === null
        ? null
        : createGovernanceProbe({
            backend, projectRoot: () => root, log, digest: govIssuesDigest, askHuman: askHuman(), onEvent: emitEvent,
          })
    const metricsProbe = root === projectRoot && metrics !== null
      ? metrics
      : backend === null ? null : createMetricsProbe({ backend, projectRoot: () => root, log })
    const scan = root === projectRoot && scanProbe !== null
      ? scanProbe
      : backend === null ? null : createScanProbe({ backend, projectRoot: () => root, log })
    // 本上下文自建、需要在淘汰/卸载时 close 的探针（共享单例 metrics/governanceDigest/scanProbe 不在此列）。
    /** @type {any[]} */
    const ownedProbes = []
    // 创新传播四态的数据源：内核 inn 检测器（coderef_scan tool="inn"）。
    // 按工作区根各建一条探针，自带 10 分钟限频；refresh 在后台非阻塞触发。
    // 同一时刻进程内至多一个 inn 扫描（探针内有跨工作区闸门），这里只在淘汰/卸载时关掉它。
    const innovationProbe = backend === null
      ? null
      : createInnovationProbe({
          backend,
          projectRoot: () => root,
          log,
          intervalMs: Number(options.innovationIntervalMs ?? 600_000),
          timeoutMs: Number(options.innovationTimeoutMs ?? 300_000),
        })
    if (innovationProbe !== null) ownedProbes.push(innovationProbe)
    if (scan !== null && scan !== scanProbe) ownedProbes.push(scan)
    if (metricsProbe !== null && metricsProbe !== metrics) ownedProbes.push(metricsProbe)
    const context = {
      root,
      source,
      // 报告对象实际生效的根：下探到子项目后是子项目根（见 effectiveRoot 说明）。
      effectiveRoot,
      probe,
      refresher,
      governance: governanceProbe,
      metrics: metricsProbe,
      scan,
      innovation: innovationProbe,
      // 架构汇报取数的缓存（5 分钟）：数据来自审计产物，本来就不会比这更新。
      // root 记录这份健康分是给哪个生效根取的（同一上下文可能从父根 A 切到子项目 B）。
      archCache: /** @type {{ at: number, health: any, pending: boolean, root: string }} */ ({ at: 0, health: null, pending: false, root: '' }),
      /** 报告页刷新是否在进行中（防止每轮重入）。 */
      regenInFlight: false,
      // 记忆 episode 的落盘根跟报告对象走：父工作区下探子项目 B 时 episode 写 B/.coderef/dsh，
      // 不再写进父根 A。传函数而不是值：构造后再调用，拿到的是当下生效根而不是建上下文时的旧值。
      memoryDigest: backend === null || options.memory === false
        ? null
        : createMemoryDigest({ backend, projectRoot: effectiveRoot, onEvent: emitEvent }),
      writer: null,
      ownedProbes,
    }
    // 报告页的生成器：数据指纹变了才重写；拿不到审计数据就不生成（不产空报告冒充结论）。
    context.writer = createPlainReportWriter({
      // 报告对象 = 生效根：下探到子项目 B 时，meta.project、记分卡分项、误报登记、
      // 输出目录（B/.coderef/report/plain）与页面标注全部切到 B。
      projectRoot: effectiveRoot,
      probe,
      // 架构汇报的健康分来自内核 coderef_interpret；取数由 ensureArchHealth 在
      // regenerate 之前 await 完成，这里只读本工作区的缓存。dimensions 不传
      // （内核 health 不返回五方面分项，不拿审计分级冒充）。
      // 缓存必须是当前生效根那一份：根切了（A↔B）就不能拿旧健康分充数。
      archData: () => ({
        health: context.archCache.root === effectiveRoot() ? context.archCache.health : null,
        askHuman: askHuman(),
      }),
      chains: () => ({
        probe: probeChain.status(''),
        asset: assetChain.status(''),
        retrofit: retrofitChain.status(''),
        governance: typeof context.governance?.status === 'function' ? context.governance.status() : {},
      }),
      criteriaDigestNow: () => criteriaDigestNow(),
      log,
    })
    workspaceContexts.set(key, context)
    // 有界缓存：超过上限按最久未使用淘汰，并关掉被淘汰上下文自建的探针（释放待定轮询）。
    while (workspaceContexts.size > MAX_WORKSPACE_CONTEXTS) {
      const oldestKey = workspaceContexts.keys().next().value
      if (oldestKey === key) break
      const oldest = workspaceContexts.get(oldestKey)
      workspaceContexts.delete(oldestKey)
      disposeWorkspaceContext(oldest)
    }
    return context
  }
  /**
   * `coderef_report` 读取/报告人话报告页时用的「生效根」，与常驻报告生成同一口径。
   *
   * 为什么不能直接用 activeRoot()：它给会话根 A；父工作区 A 自己没有审计产物时，
   * 常驻层（probe/writer/refresher）已整体切到自动下探到的子项目 B，报告落在 B。
   * 这里让当前工作区的报告探针先刷新一次（纯本地只读 IO，不写任何文件），
   * 再取它的 activeRoot()：会话工作区是父目录 → B；A 自己有产物/无会话 → A/配置根。
   * 探针不可用时退回 activeRoot()，绝不猜路径。
   * @returns {string}
   */
  function reportRootForCurrentWorkspace() {
    try {
      const target = workspaces.active()
      const context = workspaceContextFor(target)
      const sessionId = target?.source === 'session' && typeof target.sessionId === 'string' ? target.sessionId : ''
      context.probe.refresh(sessionId)
      const effective = context.effectiveRoot()
      if (typeof effective === 'string' && effective.length > 0) return effective
    } catch { /* 探针自己会降级；这里退回会话根 */ }
    return activeRoot()
  }
  /**
   * 按会话（id / 工具 exec / pre-step payload）取工作区上下文。
   * 旧调用方在没有会话时传 'global'，这里按“没有会话”处理，退回配置根。
   */
  function contextOf(sessionLike) {
    const id = sessionIdOf(sessionLike)
    const resolved = workspaces.resolve(id === 'global' ? '' : sessionLike)
    return { resolved, context: workspaceContextFor(resolved) }
  }
  /**
   * 保证某个工作区的架构汇报取数已完成（缓存有效就直接返回）。
   *
   * 为什么单独成函数而不塞进 archData：archData 是同步回调，
   * 而这里要 await 内核。把「取数」与「读缓存」分开，顺序才可控。
   *
   * 失败不抛：报告页降级为「没拿到健康分」，但不影响其余内容生成。
   * @param {{ root: string, effectiveRoot?: () => string, archCache: { at: number, health: any, pending: boolean, root: string } }} context 工作区上下文
   * @returns {Promise<void>}
   */
  async function ensureArchHealth(context) {
    if (backend === null) return
    const archCache = context.archCache
    // 健康分按「当前生效根」取：父工作区下探到子项目 B 后，要的是 B 的架构健康分，
    // 不能把 A 的分数贴到讲 B 的报告里。根变了就作废旧缓存。
    const target = typeof context.effectiveRoot === 'function' ? context.effectiveRoot() : context.root
    if (archCache.root !== target) {
      archCache.root = target
      archCache.health = null
      archCache.at = 0
    }
    if (archCache.at !== 0 && Date.now() - archCache.at < 300_000) return
    if (archCache.pending === true) return
    archCache.pending = true
    try {
      let answer = await backend.call('coderef_interpret', {
        action: 'health',
        // 用生效根取数：会话 cwd=B 时健康分来自 B，父工作区下探到子项目时来自子项目。
        project_path: target,
        // 显式 false：不指定时内核按「重型工具」默认后台化，返回 task_id 而不是分数。
        background: false,
      })
      // 即使显式 false 也可能被转后台（重型工具的既有策略），此时 answer 是
      // { task_id, status:'running' }。必须轮询到出结果，否则这一轮等于白问一次——
      // 之前就是这样：以为拿不到分，其实是「问了但没等答案」。
      if (answer !== null && typeof answer === 'object' && typeof answer.task_id === 'string') {
        answer = await awaitKernelTask(answer.task_id)
      }
      // 分数可能是 0：0 分是有效结论（这项目很差），不能因为假值就丢掉。
      const score = answer?.score
      if (answer?.ok === true && (typeof score === 'number' || typeof score === 'string') && score !== '') {
        // 取数期间生效根变了（例如父根刚补了自己的审计，不再下探）：这份分不属于
        // 当前报告对象，宁可丢掉也不写进缓存冒充新根的结论。
        if (context.effectiveRoot() !== target) {
          archCache.root = ''
          archCache.health = null
          archCache.at = 0
          log.debug?.('coderef-dsh: 取健康分期间报告对象已切换，本次分数丢弃')
        } else {
          archCache.health = answer
          // dimensions 刻意不填：内核 health 不返回「五方面分项」，
          // 把 tally（高危/中危/低危）摊成五个方面是错的——那是审计分级，不是架构维度。
          // 宁可让那节照实说没拿到，也不编。
          archCache.at = Date.now()
          log.debug?.(`coderef-dsh: 健康分 ${String(score)}/100 已取到`)
        }
      } else {
        log.debug?.(`coderef-dsh: 健康分没拿到：${String(answer?.error ?? answer?.status ?? '内核未返回分数')}`)
      }
    } catch (error) {
      log.debug?.(`coderef-dsh: 健康分取数失败：${String(error?.message ?? error)}`)
    } finally {
      archCache.pending = false
    }
  }

  /**
   * 等一个内核后台任务出结果（`coderef_task_status` 轮询）。
   *
   * 为什么不复用 resident/index.js 的 awaitTask：那个绑定在 resident 的
   * closed 语义和它自己的 deadline 上。这里是独立一次取数，不该因为
   * resident 被关掉而连健康分也拿不到。
   *
   * @param {string} taskId
   * @param {number} [deadlineMs]
   * @returns {Promise<any>}
   */
  async function awaitKernelTask(taskId, deadlineMs = 60_000) {
    const until = Date.now() + deadlineMs
    while (Date.now() < until) {
      // 这里**不能** unref：unref 的语义是「这个计时器不阻止进程退出」，
      // 而我们在等一个真实任务完成。unref 之后若宿主恰好没有别的活动
      // （例如只是挂着页面），进程可能在等待期间被回收，轮询无声中断。
      // 常驻服务场景下未必触发，但这是不必要的风险，且语义正好相反。
      await new Promise(resolve => { setTimeout(resolve, 1500) })
      let status
      try {
        status = await backend.call('coderef_task_status', { task_id: taskId }, { timeoutMs: 20_000 })
      } catch (error) {
        throw new Error(`查任务状态失败：${String(error?.message ?? error)}`)
      }
      if (status?.status === 'completed' || status?.status === 'error' || status?.status === 'unknown') {
        return status
      }
    }
    throw new Error(`内核任务 ${taskId} 超过 ${deadlineMs}ms 仍未结束`)
  }

  /**
   * 后台审计完成后补刷一次记分卡。
   *
   * 为什么不放进 runAutoAudit 里 await：后台审计可能跑几十分钟，调度器要立刻释放，
   * 否则这期间所有后续改动都进不来。观察者是独立的一条轻量轮询，不占自动审计的
   * 运行位；失败/超时只记日志，绝不去伪造一份新记分卡。
   *
   * @param {string} taskId
   * @param {any} [target] 发起这次自动审计时解析好的工作区（root/source/sessionId）
   * @returns {Promise<void>}
   */
  async function watchAutoAuditTask(taskId, target = workspaces.active()) {
    if (!autoAuditOn() || autoAuditWatchTasks.has(taskId)) return
    autoAuditWatchTasks.add(taskId)
    const until = Date.now() + AUTO_AUDIT_WATCH_TIMEOUT_MS
    const context = workspaceContextFor(target)
    const sessionId = target?.source === 'session' && typeof target.sessionId === 'string' ? target.sessionId : ''
    try {
      while (Date.now() < until) {
        // 这里不 unref：我们确实在等一个任务结束，不能让进程悄悄丢掉轮询。
        await new Promise(resolve => setTimeout(resolve, AUTO_AUDIT_WATCH_INTERVAL_MS))
        let status
        try {
          status = await backend.call('coderef_task_status', { task_id: taskId }, { timeoutMs: 20_000 })
        } catch (error) {
          log.debug?.(`coderef-dsh: 查自动审计任务失败：${String(error?.message ?? error)}`)
          return
        }
        const outcome = auditTaskOutcome(status)
        if (outcome === 'running') continue
        if (outcome !== 'completed') {
          log.debug?.(`coderef-dsh: 自动审计任务 ${outcome}（${taskId}），不刷新记分卡`)
          emitEvent('audit.finished', { source: 'auto', ok: false, taskId, reason: `任务状态 ${outcome}` }, { run_id: randomUUID() })
          return
        }
        // 任务完成后才认新产物：早读会把上一轮 scan_ts 当成这一轮的。
        context.probe.refresh(sessionId)
        emitEvent('audit.finished', { source: 'auto', ok: true, taskId, reason: '' }, { run_id: randomUUID() })
        const result = await context.refresher?.refresh?.()
        if (result?.status === 'refreshed') {
          log.info?.(`coderef-dsh: 自动审计完成，记分卡已刷新（${result.generatedAt}）`)
        } else {
          log.debug?.(`coderef-dsh: 自动审计完成，记分卡未刷新：${String(result?.reason ?? '未知')}`)
        }
        return
      }
      log.debug?.(`coderef-dsh: 自动审计任务 ${taskId} 超过观察时限，停止轮询`)
    } finally {
      autoAuditWatchTasks.delete(taskId)
    }
  }

  // 报告页写入器已按工作区根建在 workspaceContextFor 里：probe 下探到子项目后，
  // writer / refresher / archCache 都跟随 probe.activeRoot()（生效根），不与会话父根混用。
  // 创新传播四态的真相来源是内核 inn 检测器（coderef_scan tool="inn"），
  // 由 workspaceContextFor 里的常驻探针限频取数（见 four-states 段）；
  // 不再从审计 findings 的 suggestion 数量推算。

  // 基线自动建立：启动时检测，没有或过期就在后台建（不阻塞任何交互）。
  // 全量一次 27 分钟（7804 文件），但建完 no_change 只要 6 秒——这 270 倍差距
  // 值得放后台自动做，而不是等人去手动跑。failure 只记日志，绝不抛。
  if (backend !== null && options.autoBaseline !== false) {
    try {
      ensureBaseline({
        call: (tool, args, opts) => backend.call(tool, args, opts),
        projectRoot: () => projectRoot,
        log: message => log.debug?.(message),
      })
    } catch (error) {
      log.warn?.(`coderef-dsh: 基线检测失败（不影响启动）：${String(error?.message ?? error)}`)
    }
  }

  const preStepHandler = createPreStepHandler({
      intentSet: () => current,
      maxBytes: maxDigestBytes,
      oncePerTurn: options.oncePerTurn !== false,
      injectMode: options.injectMode,
      // 工作方向门（issue #38）：writing 等非编程方向下整段跳过注入（0 字节、不调用 reader）。
      // 读 state 不重复 sync：agent/pre-step 入口已先 sync 过一次（6.7.1 去重）。
      isActive: () => directionGate.status().active,
      trace,
      // 梦的引用核验与生命周期账本按当前会话工作区定位（无会话时退回配置根）。
      projectRoot: activeRoot,
      governanceStatus: () => ({
        roleGuards: roleGuardsEnabled,
        governance: governanceEnabled,
        // 注入与守卫必须同一套判据：confirm 说明「要不要人点头」，roleSystem
        // 说明「判不判得出谁是人」。只报开关会让 review（未配 roles）被写成
        // 「必须你点头」——实际那道闸放行，等同 auto。
        confirm: runtime.confirm,
        roleSystem: Object.keys(effectiveRoles()).length > 0,
        bans: bansState,
      }),
      readDream: options.dream === false ? undefined : () => readDream(activeRoot()),
      // 架构身份是「读」不是「守卫」；YAML 配置里传不了函数，所以必须给默认 reader。
      // 用户显式传函数时优先用用户的（向后兼容）；默认只读内核落盘的 identity 列表。
      // 文件不存在/坏了都返回空数组：渲染层会如实说「无架构身份数据」，绝不编造 verdict。
      readArchitecture: typeof options.readArchitecture === 'function'
        ? options.readArchitecture
        : () => {
            // 按当前会话工作区读；无会话时 activeRoot() 退回配置根。
            const file = join(activeRoot(), '.coderef', 'arch', 'identity.json')
            try {
              if (!existsSync(file)) return []
              const parsed = JSON.parse(readFileSync(file, 'utf8'))
              // 只认渲染层消费的 identity 数组；内核字段名也允许包一层。
              // 形状不对就当没有，不能把别的字段当结论注入。
              if (Array.isArray(parsed)) return parsed
              if (Array.isArray(parsed?.identity)) return parsed.identity
              log.warn?.(`coderef-dsh: 架构身份文件形状不对（${file}），按无数据处理`)
              return []
            } catch (error) {
              // 坏 JSON / 权限问题只记日志并降级，不能让 pre-step 挂掉。
              log.warn?.(`coderef-dsh: 架构身份读取失败（${file}）：${String(error?.message ?? error)}`)
              return []
            }
          },
      // Reading is also the scheduling point: a turn is starting, so whatever the
      // previous turn left dirty gets consolidated in the background, and this
      // turn reports the result from the run before it.
      readResident: async (payload) => {
        const payloadSession = sessionIdOf(payload)
        const sessionKey = payloadSession === 'global' ? '' : payloadSession
        const { context } = contextOf(sessionKey)
        const lines = [
          resident?.summary?.(payload?.turn),
          graph?.summary?.(),
          dreamRunner?.summary?.(),
          // 只有纪律复盘发现遗漏（forgotten 非空）时这一行才非空。
          remindProbe?.summary?.(),
        ].filter(line => typeof line === 'string' && line.length > 0)
        // 报告页的取数与生成挪到这里（按当前会话工作区的报告探针/写入器）。
        //
        // 为什么不在 readSkill 里做：那条链路依赖会话走到「读 skill」那一步，
        // 实测不可靠（探针零命中，页面停在旧时间）。readResident 是每轮
        // pre-step 都会走的段，拿它做「给下一轮备好数据」名正言顺。
        //
        // 顺序仍然是「先取数、再生成」，所以生成时手里已经有健康分。
        // 失败各自隔离：取不到分不该让 resident 那几行也消失。
        //
        // regenInFlight：这一轮已经有刷新在跑时就不再起第二个（按工作区各自防重入）。
        // 没有它会怎样：每轮都起一个异步任务，多个任务 await 完会同时调
        // regenerate。它内部有 lastKey 和原子写，最坏只是重复写同样内容，
        // 不损坏文件——但没必要，白占 IO。挡在这里成本为零。
        if (context.regenInFlight !== true) {
          context.regenInFlight = true
          void (async () => {
            try {
              // 先把本会话工作区的审计产物读进来：不能拿上一个会话的缓存生成报告页。
              try { context.probe.refresh(sessionKey) } catch { /* 探针自己降级 */ }
              await ensureArchHealth(context)
              // 报告页读的是 scorecard.json 快照。若它比本轮审计旧，先让内核
              // 确定性重算一次，再生成页面；否则页面只能照实说「比本轮检查旧」。
              await context.refresher?.refresh?.()
              const made = context.writer?.regenerate?.()
              if (made && made.ok !== true) {
                log.debug?.(`coderef-dsh: 报告页没更新：${made.reason ?? '未知原因'}`)
              }
            } catch (error) {
              log.debug?.(`coderef-dsh: 报告页刷新失败：${String(error?.message ?? error)}`)
            } finally {
              context.regenInFlight = false
            }
          })()
        }
        // Queue the next rounds without waiting for them: a slow kernel must not
        // delay the turn that is about to start.
        resident?.schedule?.('pre-step')
        // 低频纪律复盘：内核未就绪 / 间隔未到 / 上一拍未完时内部直接跳过。
        remindProbe?.schedule?.('pre-step')
        void graph?.refresh?.('pre-step')
        // 只记活动，不在 pre-step 里直接跑梦：判断集中在 dream 的后台一拍里。
        // 直接跑的话每轮都要问内核 due（而且内核只看时间，不看有没有新材料）。
        dreamRunner?.markActivity?.('pre-step')
        return lines.join('\n')
      },
      // Always wired: degradations (including the default-off governance
      // switches) must be visible even when there is no kernel backend to
      // produce a capability line.
      readHealth: async (session) => {
        const lines = []
        // 总纲必须是整段注入的第一行。
        //
        // 用户最先想问的只有一句：「这项目现在有没有事、几件非我不可」。
        // 之前这句挂在 readSkill 里，而 readSkill 是第 5 段注入——
        // 结果它落在第 29 行，被 [能力]、[禁令]、意图、梦全压在下面。
        // 总纲里的治理数按本会话工作区取：先让该工作区的治理探针刷新一次（自带限频）。
        const healthContext = contextOf(session).context
        if (healthContext.governance !== null && typeof healthContext.governance.refresh === 'function') {
          try { await healthContext.governance.refresh('pre-step') } catch { /* 读不到就不算这一项 */ }
        }
        const overview = overviewOf()
        if (overview.length > 0) lines.push(overview)
        if (health !== null) {
          const capability = health.summary()
          if (capability.length > 0) lines.push(capability)
        }
        if (degradations.length > 0) lines.push(`[能力] ${degradations.join('；')}`)
        // 宿主版本读不到是「环境事实」，不是每轮都要复述的告警：同一会话只提示
        // 一次，避免把真正会变化的注入行挤出预算。读到版本时 host.line 为 ''，
        // 本分支本来就不会进。
        if (host.line.length > 0) {
          const key = String(session ?? 'global')
          if (!hostNoticeSessions.has(key)) {
            hostNoticeSessions.add(key)
            lines.push(host.line)
          }
        }
        return lines.join('\n')
      },
      readExtra: async sessionId => {
        // 常驻探针按当前会话工作区刷新（各自缓存按根隔离，切会话不会复用旧项目的限频结果）。
        const { context } = contextOf(sessionId)
        const lines = []
        if (context.metrics !== null && context.metrics !== undefined) {
          await context.metrics.refresh('pre-step')
          const line = context.metrics.summary()
          if (line.length > 0) lines.push(line)
        }
        if (context.governance !== null && context.governance !== undefined) {
          await context.governance.refresh('pre-step')
          const line = context.governance.summary()
          if (line.length > 0) lines.push(line)
        }
        if (context.scan !== null && context.scan !== undefined) {
          await context.scan.refresh('pre-step')
          const line = context.scan.summary()
          if (line.length > 0) lines.push(line)
        }
        return lines.join('\n')
      },
      // 证据门槛（6.6.37）：用当前会话工作区的报告探针状态喂给门槛判定；
      // 探针没刷新/读不到都不猜——auditRan=false 或字段 null 会如实判成「证据不足/部分」。
      // 这里抛错由 context 侧的熔断兜底（连续失败就跳过，不拖慢每轮）。
      readEvidenceGate: async sessionId => {
        const { context } = contextOf(sessionId)
        const status = typeof context.probe?.status === 'function' ? context.probe.status() : null
        return gateInputFromStatus(status)
      },
      // 事件溯源（6.6.41 / 6.7.1 收紧）：可回放的判定事件写入 <生效根>/.coderef/dsh/events/events-YYYYMMDD.jsonl。
      //   - 独立目录：不放在 audit_log/ 里（那里会被 metrics 当内核审计记录读走）；
      //   - 按会话工作区落盘（与 pre-step 的其它读者同根；解析不到退回配置根）；
      //   - 写失败绝不打断 pre-step（try/catch 吞掉）。
      // 6.7.8：与守卫判定事件共用 recordReplayEvent（同一目录/同一条落盘路径）。
      onEvent: event => { recordReplayEvent(event) },
      readSkill: async sessionId => {
        // 本会话工作区对应的报告探针/治理探针/根路径（切会话时随之切换）。
        const { context } = contextOf(sessionId)
        const reportProbe = context.probe
        const parts = []
        // 每段独立降级：一处失败只丢那一行，不能让整段 skill 静默消失
        // （此前四态/探查链从未进过注入，就是因为一个异常把整段吞了）。
        const safe = async (label, fn) => {
          try {
            const value = await fn()
            if (typeof value === 'string' && value.length > 0) parts.push(value)
          } catch (error) {
            log.warn?.(`coderef-dsh readSkill[${label}] 失败：${String(error?.message ?? error)}`)
          }
        }
        if (governance) await safe('governance', () => stageMachine.summary(sessionId))
        // openingNote 是 async：不 await 时 Promise.length === undefined，提醒从不进 context。
        await safe('dream-opening', () => dreamProtocol.openingNote(sessionId))

        // 技能包落后/被改过才说话：模型拿着一份过期的说明书编排工具，
        // 比没有说明书更糟。missing 静默——还没装是常见起点，不是错误。
        // 同一会话只提议一次：状态没变就不重复（proposals 门）。
        await safe('skill-package', () => skillStatus.summary(sessionId))

        // 版本门槛：主版本不一致只提议一次，不拦任何调用。
        await safe('kernel-version', () => {
          if (kernelVersion.known !== true || pluginVersion.length === 0) return ''
          const gate = versionGate({ plugin: pluginVersion, kernel: kernelVersion.version })
          if (gate.shouldPropose !== true) return ''
          const signature = `${kernelVersion.version}->${pluginVersion}`
          if (!proposals.shouldOffer(sessionId, 'kernel-version', signature)) return ''
          proposals.markOffered(sessionId, 'kernel-version', signature)
          return gate.message
        })

        // 编排链常驻投影：只报状态与人话结论，不拒绝任何动作。
        await safe('chains', () => {
          const probe = probeChain.status(sessionId)
          const asset = assetChain.status(sessionId)
          // 两行都说人话：原来的「未闭环（0/7 步）」「未登记设计」是内部状态，
          // 用户读到只会问「闭环是什么」「设计是什么」。改后说清这件事是干嘛的、要不要往下走。
          return `${probeNote(probe)}\n${assetNote(asset)}`
        })

        // 四态投影：只喂真实存在的常驻数据；没有数据源/还没跑过的态如实标 unknown，
        // 不编造"健康"结论。report 读本地产物，便宜；每轮刷新以跟上审计落盘。
        // innovation 走内核 inn 检测器探针（见 workspaceContextFor）。
        //
        // 这里只做「刷新四态用的那份数据」。报告页的取数与生成已挪到
        // readResident（那条段每轮必走，可靠）——两件事分开，各自不受对方成败影响。
        await safe('report-refresh', () => {
          reportProbe.refresh(sessionId)
          return ''
        })
        await safe('four-states', async () => {
          // 治理四态按本会话工作区的治理探针取：先刷新一次（探针自带 120s 限频，
          // 不会每轮敲内核），避免切会话后四态里的治理行还是上一个项目的缓存。
          if (context.governance !== null && typeof context.governance.refresh === 'function') {
            try { await context.governance.refresh('pre-step') } catch { /* 状态由探针降级表达 */ }
          }
          // 数字口径统一：侧栏这句和报告标题段必须用同一套算法。
          // 以前侧栏数的是内核原始分级（含已核实误报），报告数的是降噪后的三分类，
          // 于是同一个「15」在两边含义不同、总数还差 1（4+15=19 vs 15+5=20）。
          // 现在统一由 auditTally 算，侧栏直接把它的结果贴出来。
          const rawState = reportProbe.status()
          const reportState = rawState.available === true
            ? { ...rawState, tally: auditTally(reportProbe.allFindings(), reportProbe.fpMatcher()) }
            : rawState
          // 创新传播：数据源是内核 inn 检测器（coderef_scan tool="inn"），
          // 不是审计 findings 的 suggestion 计数（旧 mineInnovation 已停用）。
          // 扫描要遍历项目 Python 文件做 AST：这里只非阻塞触发一次带限频的刷新，
          // 本轮直接用探针最近一次真实结论；没跑过/失败由探针如实标 unknown。
          // 探针内另有跨工作区闸门（进程内同一时刻至多一个 inn 扫描），已有扫描在跑时
          // 本轮直接跳过、不排队不堆积，因此每轮触发不会叠出一串后台任务。
          if (context.innovation !== null && typeof context.innovation.refresh === 'function') {
            void context.innovation.refresh('pre-step')
          }
          const innovationState = context.innovation !== null
            ? context.innovation.status()
            : unavailableInnovationStatus('内核不可用，做不了创新传播扫描，无法判断有没有缺口')
          // resident 关掉（resident:false）时没有深检结果，审计态退回报告产物结论；
          // 深检结果属于别的工作区根时同样不采用（不能把 A 的常驻结论贴到 B 会话）。
          const residentStatus = resident?.status?.()
          const residentRaw = residentStatus?.last ?? null
          const residentState = residentRaw !== null
            && (typeof residentStatus.lastRoot !== 'string' || residentStatus.lastRoot.length === 0
              || residentStatus.lastRoot === context.root)
            ? residentRaw
            : null
          // 治理四态取台账实况，不是阶段机开关：
          // 「阶段机开没开」只说明工具能不能用，「台账里有多少条待确认」才是用户关心的现状。
          const governanceState = context.governance === null
            ? { status: 'unknown', summary: '内核不可用，看不到治理台账' }
            : context.governance.status()
          // 审计态：本轮深检结论优先；没有深检就退回审计产物的结论，
          // 不再写「无法判断」——那是状态词，用户要的是"现在有什么值得我管"。
          const fourLines = renderFourStates({
            audit: residentState === null
              ? {
                  status: reportState.available ? 'attention' : 'unknown',
                  // 优先用统一口径（和报告标题段同源）；拿不到才退回旧结论函数。
                  summary: auditOneLine(reportState.tally, askHuman()) || auditConclusion(reportState, askHuman()),
                  fresh: reportState.fresh !== false,
                }
              : (() => {
                  // 未执行/未确认/degraded 不得显示为「正常」；正文仍用内核原文。
                  const state = auditStateFromResident(residentState)
                  return {
                    status: state.status,
                    summary: state.summary,
                    fresh: Date.now() - residentState.at < 300_000,
                  }
                })(),
            report: reportState.available
              ? {
                  status: reportState.high > 0 ? 'attention' : 'ok',
                  // 不再写「高危 4 / 中危 15 / 低危 1」三档堆砌——那是给人看的报表，
                  // 不是给人说的话。这里只说两件用户关心的事：看了多少、发现多少。
                  summary: (() => {
                    const files = Number(reportState.totalFiles)
                    const total = ['high', 'medium', 'low']
                      .map(key => Number(reportState[key]))
                      .filter(n => Number.isFinite(n))
                      .reduce((sum, n) => sum + n, 0)
                    if (!Number.isFinite(files)) return `发现 ${total} 个能改进的地方`
                    return total > 0
                      ? `看了 ${files} 个文件，${total} 个地方能改进`
                      : `看了 ${files} 个文件，没发现问题`
                  })(),
                  fresh: reportState.fresh,
                }
              : { status: 'unknown', summary: reportState.reason ?? '还没出报告' },
            governance: {
              status: governanceState.status ?? 'unknown',
              summary: governanceState.summary ?? stageMachine.summary(sessionId),
            },
            innovation: {
              status: innovationState.status ?? 'unknown',
              summary: innovationState.summary,
            },
          })
          // 同一份事实再给一行结构化明细，供侧栏卡片展开第二三层。
          // 必须与上面四行**同源**：四行说什么，明细就只能说什么，不许另算一套。
          // 缺字段就是「没有那一层」——宁可少一层，不可造一层。
          let retrofitSignable = []
          try {
            const retroState = retrofitChain.status(sessionId)
            const pending = Array.isArray(retroState?.pending) ? retroState.pending : []
            retrofitSignable = pending
              .map(item => {
                const id = String(item?.stage ?? '').trim()
                if (id.length === 0) return null
                const title = RETROFIT_STAGES.find(stage => String(stage?.id ?? '') === id)?.title ?? id
                return { id, title }
              })
              .filter(Boolean)
              // 签字工具一次只签当前待签的那一步，多给没用。
              .slice(0, 1)
          } catch {
            // 状态读不到就不下发入口；不要因为 UI 明细把整段注入弄坏。
          }
          const detail = buildStateDetail({
            resident: residentState,
            report: reportState,
            governance: governanceState,
            innovation: innovationState,
            retrofitSignable,
            // 前端要用它判断要不要画签字按钮：auto 下不画。
            confirmMode: runtime.confirm,
          })
          return detail === null ? fourLines : `${fourLines}\n四态明细：${detail}`
        })
        // 人话报告下钻：只报「有没有高危 + 去哪儿取当次证据」。
        // 不列标题/文件名，也不写件数：这里的降噪口径与 `coderef_audit` 的
        // 原始分级不是同一把尺子（见 context/report-detail.js 的注释）。
        await safe('report-detail', () => renderReportDetail(reportProbe.status()))
        await safe('report-page', () => {
          const st = reportProbe.status()
          return st.htmlPath ? `报告页：${st.htmlPath}` : ''
        })
        await safe('retrofit', () => {
          const state = retrofitChain.status(sessionId)
          // 有待确认的内容时，顺手落一份人能读的清单：注入里放不下六条详情，
          // 但用户得能看到「到底发现了什么」才有资格点头。
          const pending = Array.isArray(state?.pending) ? state.pending : []
          if (pending.length > 0) {
            try {
              const dir = join(context.root, '.coderef', 'retrofit')
              mkdirSync(dir, { recursive: true })
              writeFileSync(join(dir, '待确认清单.md'), renderRetrofitPending(state), 'utf8')
            } catch (error) {
              log.warn?.(`coderef-dsh: 专项改造待确认清单写不出来：${String(error?.message ?? error)}`)
            }
          }
          return renderRetrofit(state)
        })
        await safe('intent-guard', () => residentIntentGuard.summary({ sessionId }))

        // 只留 debug：注入内容每轮都变，info 级会把日志刷满。
        log.debug?.(`coderef-dsh readSkill(${sessionId}) ${parts.length} 段 / ${parts.join('\n').length} 字符`)
        return parts.join('\n')
      },
      readMemory: backend === null || options.memory === false
        ? undefined
        : sessionId => contextOf(sessionId).context.memoryDigest?.(),
  })
  // 每次 pre-step 绑定当前会话工作区：作用域内四态/报告页/梦/常驻探针都按该会话解析，
  // 解析不到（无会话 / 无 cwd / 目录失效）退回配置根。监听器签名仍是 (payload, next)。
  // 入口先同步一次工作方向（issue #38）：服务可能在 apply 之后才出现/改值，且没发通知事件；
  // 每轮入口重算一次，保证本轮的工具/守卫可见性与注入都按最新方向执行。
  ctx.on(
    'agent/pre-step',
    (payload, next) => {
      try { directionGate.sync() } catch { /* 同步失败保持上一状态，不影响本轮 */ }
      return workspaces.run(payload, () => preStepHandler(payload, next))
    },
    { prepend: true },
  )

  // Cordis apply() 只能返回 void 或 Disposable——返回对象会被 fiber 判为 Invalid effect，
  // 使整个插件不激活、三个 coderef 工具都不注册。
  // 但独立调用方（task-queue-wiring / verify-*）直接 await apply() 取状态做断言。
  // 真实 Cordis ctx 有 get() 服务解析方法，独立 mock ctx 没有——据此区分：
  // 宿主环境严格遵守 void 契约，测试环境保留既有返回值形状。
  if (typeof ctx.get === 'function') return
  return {
    taskQueue,
    taskQueueEnabled,
    assertClaimed: taskQueue === null ? undefined : taskQueue.assertClaimed,
    // 测试环境附带：coderef_report 读取人话报告页用的生效根解析器（与生成端同源）。
    reportRoot: reportRootForCurrentWorkspace,
    // 测试环境附带：按工作区根（归一化键）缓存的有界上下文表，供验证 LRU 淘汰与键归一。
    workspaceContexts,
  }
}
