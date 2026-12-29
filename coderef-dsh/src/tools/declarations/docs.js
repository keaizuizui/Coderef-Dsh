/**
 * `coderef_docs`：项目文档探查 / 结构化 Wiki 生成（重型后台工具）。
 *
 * 历史（issue #25）：本声明原来强制 `background:false` 同步等待，超时预算沿用
 * 宿主通用值 600s（index.js 的 auditTimeoutMs）。但 docs 是 3–20 分钟的重型任务：
 * 600s 一到调用方只收到 `内核调用失败（kernel request timed out after 600000ms）`，
 * 内核里的同步调用却没有任何取消点，继续跑并写盘；调用方没了 task_id，状态分裂。
 *
 * 现在的语义（两层都以内核后台任务为准，不再让一个长 MCP 请求悬着）：
 *   1. 默认同步：声明层先以 `background:true` 让内核立刻建任务拿 task_id，再轮询
 *      `coderef_task_status` 直到终态。等待预算默认 30 分钟（1_800_000ms，覆盖
 *      docs 声明的 3–20 分钟），不再被 600s 卡死；可用 options.budgetMs 覆盖
 *      （timeoutMs 大于默认预算时也取其大值）。预算耗尽时调用
 *      `coderef_task_cancel` 并返回带 task_id/最后状态的 `status:'timeout'`，
 *      不再只给一句"内核调用失败"。
 *   2. 调用方显式后台：`background:true` 且 `wait` 非 true（如 `wait:false`）时
 *      立即返回内核的 `{status:'running', task_id}`，不再阻塞；assert/render
 *      放行这种"调用方显式要求后台"的启动回执（带 background:true 标记），
 *      但默认同步路径下的 `running` 仍然不是终态、照样拒绝。
 *
 * 终态枚举扩展为 completed / partial_failed / error / cancelled / timeout。
 * cancelled 来自内核任务取消（协作式收尾，未完成）；timeout 是声明层等待预算
 * 耗尽的终态。两者都不是成功：assert 拒绝并给出 task_id/状态，形参渲染也写明
 * "未完成，不能当成文档已就绪"。
 *
 * 仍信任终态、不读阶段计数：completed 却 0 篇文档 = 静默空，拒绝；partial_failed
 * 是"部分成功"的终态，按 errors 排查后再用。
 */
import { createKernelTool } from '../factory.js'

/**
 * docs 等待预算默认值（毫秒）：30 分钟，覆盖文档声明的 3–20 分钟重型区间，
 * 不再沿用宿主通用 600s 上限。
 */
export const DOCS_DEFAULT_BUDGET_MS = 1_800_000

/** 轮询 coderef_task_status 的默认间隔（毫秒）。 */
export const DOCS_POLL_INTERVAL_MS = 2_000

/**
 * 单次 MCP 请求（启动任务 / 查状态 / 请求取消）的超时上限。
 * 后台任务启动与状态查询都应秒回，不需要挂 600s。
 */
const DOCS_CALL_CAP_MS = 60_000

/** 取消请求的等待上限（毫秒）。 */
const DOCS_CANCEL_TIMEOUT_MS = 20_000

/** 声明层内部标记：调用方显式要求"后台立即返回"（symbol 不会被序列化进内核参数）。 */
const DOCS_ASYNC = Symbol('coderef.docs.async')

/**
 * 内核 coderef_docs 的终态（完成后不再自行推进）。
 * - completed：全部阶段无 error（mcp_server.py 的 status 判定）。
 * - partial_failed：有 errors 但已落盘部分产物，是终态不是中间态。
 * - error：参数枚举非法等结构化错误，没执行。
 * - cancelled：内核后台任务被取消（协作式收尾），未完成，不是成功。
 * - timeout：声明层等待预算耗尽、已请求取消内核任务，未完成，不是成功。
 * 与 execute.js 的 EXECUTE_TERMINAL_STATUSES 同一思路，但取 docs 实际枚举。
 */
export const DOCS_TERMINAL_STATUSES = Object.freeze([
  'completed', 'partial_failed', 'error', 'cancelled', 'timeout',
])

/** 内核 wiki_style 枚举（与 tools_manifest 同源）。 */
export const DOCS_WIKI_STYLES = Object.freeze([
  'comprehensive', 'reference', 'tutorial', 'plain',
])

/** 内核 mode 枚举（与 tools_manifest 同源）。 */
export const DOCS_MODES = Object.freeze(['auto', 'full', 'incremental'])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function positiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function describeError(error) {
  if (error instanceof Error) return error.message
  if (isObject(error) && typeof error.message === 'string') return error.message
  try {
    return String(error)
  } catch {
    return '未知错误'
  }
}

/** 内核有时把结果放进字符串 content 里；能解析成对象就解析，否则 null。 */
function parseContent(content) {
  if (isObject(content)) return content
  if (typeof content !== 'string' || content.trim().length === 0) return null
  try {
    const parsed = JSON.parse(content)
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function formatSeconds(ms) {
  const seconds = ms / 1000
  if (Number.isInteger(seconds)) return `${seconds} 秒`
  return `${(Math.round(seconds * 10) / 10)} 秒`
}

function summarizeSnapshot(snapshot) {
  if (!isObject(snapshot)) return 'unknown'
  const bits = []
  if (typeof snapshot.status === 'string' && snapshot.status.length > 0) bits.push(snapshot.status)
  if (typeof snapshot.progress_text === 'string' && snapshot.progress_text.length > 0) {
    bits.push(snapshot.progress_text)
  } else if (isObject(snapshot.progress)) {
    const p = snapshot.progress
    if (typeof p.stage === 'string' && p.stage.length > 0) {
      bits.push(`${p.done ?? '?'}/${p.total ?? '?'} ${p.stage}`)
    }
  }
  return bits.length > 0 ? bits.join(' · ') : 'unknown'
}

/**
 * 把 `coderef_task_status` 的快照翻成 docs 结果对象。
 * 仍在中途（running / partial 兜底快照）返回 null；终态返回结果对象。
 * @param {any} snapshot
 * @param {string} taskId
 * @returns {any | null}
 */
function settleSnapshot(snapshot, taskId) {
  if (!isObject(snapshot)) return null
  const status = typeof snapshot.status === 'string' ? snapshot.status : ''

  // 内核超长任务兜底：status=partial 只代表"还在跑 + 有部分进度"，不是终态。
  if (status === 'running' || status === 'queued' || status === 'partial') return null

  if (status === 'completed') {
    const parsed = parseContent(snapshot.content)
    if (parsed !== null) {
      const out = { ...parsed }
      if (typeof out.task_id !== 'string' || out.task_id.length === 0) out.task_id = taskId
      if (out.elapsed === undefined && snapshot.elapsed !== undefined) out.elapsed = snapshot.elapsed
      return out
    }
    // content 为空/非 JSON：给 assert 一个可读的"静默空"结果，而不是伪造成功。
    return {
      status: 'completed',
      tool: 'coderef_docs',
      task_id: taskId,
      ...(snapshot.elapsed !== undefined ? { elapsed: snapshot.elapsed } : {}),
      wiki: { documents: [] },
      errors: [],
    }
  }

  if (status === 'cancelled') {
    const parsed = parseContent(snapshot.content)
    const out = parsed !== null ? { ...parsed } : {}
    delete out.content
    out.status = 'cancelled'
    if (typeof out.task_id !== 'string' || out.task_id.length === 0) out.task_id = taskId
    if (typeof out.message !== 'string' || out.message.length === 0) {
      out.message = typeof snapshot.message === 'string' && snapshot.message.length > 0
        ? snapshot.message
        : '内核任务已取消（未完成）'
    }
    if (out.partial === undefined) out.partial = true
    if (snapshot.elapsed !== undefined && out.elapsed === undefined) out.elapsed = snapshot.elapsed
    return out
  }

  if (status === 'error' || status === 'failed') {
    const detail = typeof snapshot.error === 'string' && snapshot.error.length > 0
      ? snapshot.error
      : (typeof snapshot.message === 'string' && snapshot.message.length > 0
        ? snapshot.message
        : '内核后台任务失败（未说明原因）')
    return { status: 'error', tool: 'coderef_docs', task_id: taskId, error: detail }
  }

  if (typeof snapshot.error === 'string' && snapshot.error.length > 0) {
    // 例如 coderef_task_status 回 {"error":"不存在: <tid>"}：任务丢了要如实说，带 task_id。
    return {
      status: 'error',
      tool: 'coderef_docs',
      task_id: taskId,
      error: `后台任务不可查询：${snapshot.error}`,
    }
  }

  if (status.length === 0) return null

  // 未知 status：原样交给 assert（未知 status 会被拒绝）。
  return { ...snapshot, task_id: typeof snapshot.task_id === 'string' && snapshot.task_id.length > 0 ? snapshot.task_id : taskId }
}

/** 向内核请求取消任务；失败也返回可读对象，不吞掉 task_id。 */
async function requestCancel(backend, projectPath, taskId) {
  try {
    const response = await backend.call(
      'coderef_task_cancel',
      { project_path: projectPath, task_id: taskId },
      { timeoutMs: DOCS_CANCEL_TIMEOUT_MS },
    )
    return isObject(response) ? response : { raw: response }
  } catch (error) {
    return { error: describeError(error) }
  }
}

/**
 * 同步等待内核 docs 后台任务到终态；预算耗尽则请求取消并返回带 task_id 的
 * `status:'timeout'` 结果。
 */
async function waitForTask({ backend, started, taskId, projectPath, callTimeoutMs, budgetMs, pollEvery, now, sleep }) {
  const startedAt = now()
  const deadline = startedAt + budgetMs
  let last = started
  let lastPollError = ''

  while (now() < deadline) {
    const remaining = deadline - now()
    const timeoutMs = Math.max(1, Math.min(callTimeoutMs, remaining))
    let snapshot
    try {
      snapshot = await backend.call(
        'coderef_task_status',
        { project_path: projectPath, task_id: taskId },
        { timeoutMs },
      )
    } catch (error) {
      lastPollError = describeError(error)
      snapshot = null
    }
    if (isObject(snapshot)) {
      last = snapshot
      const settled = settleSnapshot(snapshot, taskId)
      if (settled !== null) return settled
      if (typeof snapshot.error === 'string' && snapshot.error.length > 0) {
        return { status: 'error', tool: 'coderef_docs', task_id: taskId, error: `后台任务不可查询：${snapshot.error}` }
      }
    }
    const left = deadline - now()
    if (left <= 0) break
    await sleep(Math.max(1, Math.min(pollEvery, left)))
  }

  const cancel = await requestCancel(backend, projectPath, taskId)
  const cancelStatus = isObject(cancel) && typeof cancel.status === 'string' && cancel.status.length > 0
    ? cancel.status
    : (isObject(cancel) && typeof cancel.error === 'string' ? `请求失败：${cancel.error}` : 'unknown')
  const lastStatus = summarizeSnapshot(last)
  const message = [
    `等待 ${formatSeconds(budgetMs)}（预算 ${budgetMs}ms）后 Wiki 仍未完成`,
    `task_id=${taskId}`,
    `最后状态=${lastStatus}`,
    `取消请求=${cancelStatus}`,
    lastPollError.length > 0 ? `最近查询错误=${lastPollError}` : '',
  ].filter(part => part.length > 0).join('；')

  return {
    status: 'timeout',
    tool: 'coderef_docs',
    project_path: projectPath,
    task_id: taskId,
    budget_ms: budgetMs,
    elapsed_ms: Math.max(0, now() - startedAt),
    partial: true,
    message,
    last_status: summarizeSnapshot(last),
    cancel,
    hint: `任务未完成，已请求内核取消（协作式，在下一个阶段检查点收尾）。`
      + `可用 coderef_task_status(task_id="${taskId}") 查询最终状态；`
      + `稍后可用 coderef_docs(mode="incremental") 续跑（mode 合法值为 ${DOCS_MODES.join('/')}）。`,
  }
}

/**
 * 包装真实 backend：docs 一律以内核后台任务启动（background:true），
 * 默认同步路径在声明层轮询 task_status 到终态/预算耗尽；显式后台直接返回 task_id。
 */
function createDocsBackend({ backend, timeoutMs, budgetMs, pollIntervalMs, now, sleep }) {
  const callTimeoutMs = positiveNumber(timeoutMs) ? Math.min(timeoutMs, DOCS_CALL_CAP_MS) : DOCS_CALL_CAP_MS
  const pollEvery = positiveNumber(pollIntervalMs) ? pollIntervalMs : DOCS_POLL_INTERVAL_MS
  return {
    get available() {
      return backend?.available
    },
    async call(name, rawArgs, options) {
      if (name !== 'coderef_docs') return backend.call(name, rawArgs, options)
      const { [DOCS_ASYNC]: asyncRequested, ...rest } = rawArgs ?? {}
      const kernelArgs = { ...rest, background: true }
      const started = await backend.call('coderef_docs', kernelArgs, { timeoutMs: callTimeoutMs })

      // 调用方显式要求后台：立即回启动回执（带 background/wait 标记供 assert 识别）。
      if (asyncRequested === true) {
        if (isObject(started) && started.status === 'running') {
          return { ...started, background: true, wait: false }
        }
        return started
      }

      // 内核没走后台任务（已是终态 / 结构化错误）就原样交给 assert。
      if (!isObject(started)) return started
      const taskId = typeof started.task_id === 'string' ? started.task_id : ''
      if (started.status !== 'running' && started.status !== 'queued') return started
      if (taskId.length === 0) return started

      return waitForTask({
        backend,
        started,
        taskId,
        projectPath: typeof kernelArgs.project_path === 'string' ? kernelArgs.project_path : '',
        callTimeoutMs,
        budgetMs,
        pollEvery,
        now,
        sleep,
      })
    },
  }
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs] 单次内核请求超时（会被 60s 上限截断，不再是 docs 的等待预算）
 * @param {number} [options.budgetMs] docs 等待预算覆盖（毫秒）
 * @param {number} [options.pollIntervalMs] 轮询间隔覆盖（毫秒）
 * @returns {any} a factory spec
 */
export function createDocsToolDefinition(options) {
  return createKernelTool(docsToolSpec(options)).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @param {number} [options.budgetMs]
 * @param {number} [options.pollIntervalMs]
 * @param {() => number} [options.now] 测试注入时钟
 * @param {(ms: number) => Promise<void>} [options.sleep] 测试注入等待
 * @returns {any} a factory spec
 */
export function docsToolSpec({
  backend,
  projectRoot,
  timeoutMs = 300_000,
  budgetMs,
  pollIntervalMs,
  now = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  // 有效预算：显式 budgetMs 优先；否则取默认 30 分钟与 timeoutMs 的较大值
  // （timeoutMs 来自宿主通用配置，默认 600s 不得把 docs 卡在 10 分钟）。
  const effectiveBudget = positiveNumber(budgetMs)
    ? budgetMs
    : Math.max(DOCS_DEFAULT_BUDGET_MS, positiveNumber(timeoutMs) ? timeoutMs : 0)
  const docsBackend = createDocsBackend({ backend, timeoutMs, budgetMs: effectiveBudget, pollIntervalMs, now, sleep })
  return {
    name: 'coderef_docs',
    description: [
      '用户要「给项目生成文档 / 写一份 Wiki / README+架构+安装+使用+API 结构化说明」时调用本工具。',
      '生成或更新项目 Wiki：AST 元数据 → 归纳 → 编校验证，产物落在磁盘。',
      `本工具默认在声明层轮询内核后台任务到终态（等待预算默认 ${Math.round(DOCS_DEFAULT_BUDGET_MS / 60_000)} 分钟，覆盖 3-20 分钟的重型生成），返回 completed / partial_failed / error 之一的终态；partial_failed 表示部分文档失败、已落盘的可用，不是全量成功。`,
      '若调用方需要立即返回（不想同步等），传 background=true、wait=false：本工具会立刻返回 {status:"running", task_id}，之后用 coderef_task_status(task_id) 查询进度/终态；这时的 running 只是启动回执，不是生成结论。',
      '等待到预算上限仍未完成时，本工具会请求取消内核任务并返回 status=timeout 与 task_id/最后状态；任务被取消返回 status=cancelled——二者都不是成功，不能当成文档已就绪。',
      '要判断「文档到底生成好没有 / 生成了多少篇」就调用它（同步模式）看 status 与 wiki.documents；不要凭阶段数字回答。',
      '正文不在返回值里：拿到终态后用 coderef_docs_read 读某篇文档正文。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（相对项目根或绝对路径）。省略则用项目根。' },
        output_dir: { type: 'string', description: 'Wiki 输出目录（默认 txt/）。' },
        wiki_style: {
          type: 'string',
          enum: [...DOCS_WIKI_STYLES],
          description: 'comprehensive/reference/tutorial/plain；非法值内核会结构化拒绝，不静默回落。',
        },
        mode: {
          type: 'string',
          enum: [...DOCS_MODES],
          description: 'auto=有状态且变更少则增量；full=强制全量；incremental=强制增量（不可行回退全量）。',
        },
        include_subprojects: { type: 'boolean', description: '是否同时为子项目生成独立 Wiki。' },
        enable_agent_pointer: { type: 'boolean', description: '是否在项目根维护 AGENTS.md 的 Wiki 指针区块。' },
        cross_verify: { type: 'boolean', description: '是否对模块描述做静态交叉验证。' },
        cross_entry_spec: { type: 'string', description: '交叉验证入口（class:pipeline_runner:Pipe）。' },
        background: {
          type: 'boolean',
          description: 'true=立即以后台任务启动并返回 task_id（配合 wait:false）；false/省略=由本工具轮询到终态。',
        },
        wait: {
          type: 'boolean',
          description: '仅 background:true 时有意义：false（默认）立即返回 task_id；true 等价于同步等待终态。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_docs',
    timeoutMs,
    ctx: { backend: docsBackend, projectRoot },
    buildArgs: (args, ctx) => {
      /** @type {Record<string, any>} */
      const mapped = {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        // 内核侧一律以后台任务启动：长 MCP 请求一旦超时无法取消，还会和 task_id 状态分裂。
        background: true,
      }
      // 显式后台：background=true 且 wait 非 true（例如 issue 里的 background:true, wait:false）。
      if (args?.background === true && args?.wait !== true) {
        mapped[DOCS_ASYNC] = true
      }
      if (typeof args?.output_dir === 'string' && args.output_dir.length > 0) {
        mapped.output_dir = args.output_dir
      }
      // 枚举非空才透传；非法值交给内核返回结构化错误，不在声明里静默改默认值。
      if (typeof args?.wiki_style === 'string' && args.wiki_style.length > 0) {
        mapped.wiki_style = args.wiki_style
      }
      if (typeof args?.mode === 'string' && args.mode.length > 0) mapped.mode = args.mode
      if (typeof args?.include_subprojects === 'boolean') mapped.include_subprojects = args.include_subprojects
      if (typeof args?.enable_agent_pointer === 'boolean') mapped.enable_agent_pointer = args.enable_agent_pointer
      if (typeof args?.cross_verify === 'boolean') mapped.cross_verify = args.cross_verify
      if (typeof args?.cross_entry_spec === 'string' && args.cross_entry_spec.length > 0) {
        mapped.cross_entry_spec = args.cross_entry_spec
      }
      return mapped
    },
    assert: assertDocsResult,
    render: result => [{ type: 'text', text: shapeDocs(result) }],
  }
}

/** 拼出"已取消"的可读原因（带 task_id，不伪装成完成）。 */
function cancelledReason(result, hasTaskId) {
  const taskId = hasTaskId ? `task_id=${result.task_id}` : 'task_id=?'
  const detail = typeof result.message === 'string' && result.message.length > 0 ? `：${result.message}` : ''
  return `Wiki 生成已取消（status=cancelled, ${taskId}${detail}）。任务未完成，不能当成文档已就绪；`
    + '已落盘的部分文档不是完整产物。可用 coderef_task_status 确认最终状态，或稍后重试 coderef_docs(mode="incremental")。'
}

/** 拼出"等待预算耗尽"的可读原因（带 task_id / 最后状态 / 取消请求结果）。 */
function timeoutReason(result, hasTaskId) {
  const taskId = hasTaskId ? `task_id=${result.task_id}` : 'task_id=?'
  const detail = typeof result.message === 'string' && result.message.length > 0 ? `：${result.message}` : ''
  const cancel = isObject(result.cancel)
    ? (typeof result.cancel.status === 'string' ? result.cancel.status : (typeof result.cancel.error === 'string' ? `失败(${result.cancel.error})` : 'unknown'))
    : 'unknown'
  const hint = typeof result.hint === 'string' && result.hint.length > 0
    ? `${result.hint}`
    : `可用 coderef_task_status(task_id="${result.task_id ?? ''}") 查询最终状态。`
  return `等待 Wiki 生成达到预算上限仍未完成（status=timeout, ${taskId}${detail}）。`
    + `已请求内核取消（取消应答=${cancel}）；未完成，不能当成文档已就绪。${hint}`
}

/**
 * 内容断言：只放行已知终态；默认同步路径下 running / 只有 task_id / 无 status / 静默空
 * 一律拒绝。唯一例外：调用方显式要求后台（结果带 background:true 标记 + task_id）时，
 * running 是"启动回执"，放行并标明"尚未完成"。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertDocsResult(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断 Wiki 是否生成完成' }
  }
  const status = result.status
  const hasTaskId = typeof result.task_id === 'string' && result.task_id.length > 0

  // 显式后台（background:true, wait:false）：声明层包装器加的标记，不是内核字段。
  // 启动回执可放行，但摘要必须写清"尚未完成"；没有 task_id 的 running 仍拒绝。
  if (result.background === true && status === 'running') {
    if (!hasTaskId) {
      return {
        ok: false,
        reason: '调用方要求后台执行，但内核只回了 running 而没有 task_id，无法追踪任务',
      }
    }
    return { ok: true, summary: `Wiki 已转入后台生成（task_id=${result.task_id}），尚未完成` }
  }

  // 终态闸：running 或「有 task_id 却没给终态」都只是进度，不是结论。
  if (status === 'running' || (hasTaskId && !DOCS_TERMINAL_STATUSES.includes(status))) {
    return {
      ok: false,
      reason: `Wiki 尚未给出终态（status=${JSON.stringify(status)}${hasTaskId ? `, task_id=${result.task_id}` : ''}）。`
        + 'running / 阶段计数只是进度，不是生成结论；本工具要求同步拿终态，'
        + '不能把运行中当成已完成。要立即返回请由调用方显式传 background:true, wait:false。',
    }
  }
  if (!DOCS_TERMINAL_STATUSES.includes(status)) {
    return { ok: false, reason: `内核返回未知 status=${JSON.stringify(status)}，无法判断 Wiki 生成结局` }
  }

  if (status === 'error') {
    const detail = typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : ''
    if (detail.length === 0) {
      return { ok: false, reason: '内核报 error 却没有说明原因，无法判断 Wiki 为何未生成' }
    }
    return { ok: true, summary: `Wiki 未生成：${detail}` }
  }

  // cancelled / timeout 是"明确的未完成终态"：绝不当作成功，但原因里必须带 task_id 与状态。
  if (status === 'cancelled') {
    return { ok: false, reason: cancelledReason(result, hasTaskId) }
  }
  if (status === 'timeout') {
    return { ok: false, reason: timeoutReason(result, hasTaskId) }
  }

  // partial_failed 是终态，但必须带 errors 才可信；否则是伪装的失败态。
  if (status === 'partial_failed' && !Array.isArray(result.errors)) {
    return { ok: false, reason: '内核报 partial_failed 却没有 errors 明细，无法判断哪些文档失败' }
  }

  // completed / partial_failed 都要看真实产物：0 篇文档 = 静默空，拒绝。
  const wiki = isObject(result.wiki) ? result.wiki : null
  const documents = wiki !== null && Array.isArray(wiki.documents) ? wiki.documents : []
  if (documents.length === 0) {
    return {
      ok: false,
      reason: `Wiki 报 ${status} 但 wiki.documents 为空，没有生成任何文档——这是静默空，不能当成"文档已就绪"。`,
    }
  }

  if (status === 'partial_failed') {
    return {
      ok: true,
      summary: `Wiki 部分生成：${documents.length} 篇文档已落盘，但 ${result.errors.length} 项失败`,
    }
  }
  return { ok: true, summary: `Wiki 生成完成：${documents.length} 篇文档` }
}

/**
 * 把终态渲染成人话。即便被直接调用，running 也不许被写成结论，
 * cancelled/timeout 也不许被写成完成。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeDocs(result) {
  if (!isObject(result)) return 'Wiki 生成未返回结果。'

  // 显式后台的启动回执：这是"已转后台"，不是生成结论。
  if (result.status === 'running' && result.background === true) {
    return `Wiki 已转入后台生成（task_id=${result.task_id ?? '?'}，status=running）。`
      + '这是启动回执，不是生成结论，也未完成；'
      + `用 coderef_task_status(task_id="${result.task_id ?? ''}") 查询进度/终态，`
      + '完成后用 coderef_docs_read 读文档正文。'
  }

  // 独立防线：running 即使直接渲染也不写成完成。
  if (result.status === 'running') {
    return `Wiki 仍在生成（task_id=${result.task_id ?? '?'}），尚无可交付的结论。`
      + '不要用阶段计数（如 3/3）当完成标志；要终态请让本工具同步拿结果。'
  }

  const status = result.status
  const lines = [`Wiki 生成状态：${status}`]

  if (status === 'error') {
    lines.push(`未生成：${result.error ?? '内核未说明原因'}。`)
    return lines.join('\n')
  }

  if (status === 'cancelled' || status === 'timeout') {
    if (typeof result.task_id === 'string' && result.task_id.length > 0) {
      lines.push(`对应任务：${result.task_id}（未完成，不是生成结论）`)
    }
    if (typeof result.message === 'string' && result.message.length > 0) lines.push(result.message)
    if (status === 'timeout' && isObject(result.cancel)) {
      const cancel = result.cancel
      const cancelText = typeof cancel.status === 'string'
        ? cancel.status
        : (typeof cancel.error === 'string' ? `请求失败：${cancel.error}` : 'unknown')
      lines.push(`取消请求应答：${cancelText}`)
    }
    const wiki = isObject(result.wiki) ? result.wiki : null
    const documents = wiki !== null && Array.isArray(wiki.documents) ? wiki.documents : []
    if (documents.length > 0) {
      lines.push(`已落盘 ${documents.length} 个文件，但任务未完成，不可视为完整产物，不能当成"文档已就绪"。`)
    } else {
      lines.push('没有可交付的完整文档集，不能当成"文档已就绪"。')
    }
    if (typeof result.hint === 'string' && result.hint.length > 0) lines.push(result.hint)
    return lines.join('\n')
  }

  const wiki = isObject(result.wiki) ? result.wiki : null
  const documents = wiki !== null && Array.isArray(wiki.documents) ? wiki.documents : []
  if (documents.length === 0) {
    lines.push('没有生成任何文档，不可评——不要据此说"文档已就绪"。')
    return lines.join('\n')
  }

  lines.push(`已生成 ${documents.length} 篇文档。`)
  if (wiki.output_dir) lines.push(`输出目录：${wiki.output_dir}`)
  if (Number.isInteger(wiki.module_count)) lines.push(`覆盖模块 ${wiki.module_count} 个。`)
  lines.push(`要看某篇正文请用 coderef_docs_read（如 ${documents[0]}）。`)

  if (status === 'partial_failed') {
    const errors = Array.isArray(result.errors) ? result.errors : []
    lines.push(`注意：这是部分成功，不是全量完成——有 ${errors.length} 项失败：${errors.join('；')}`)
    lines.push('已落盘的文档可以用；失败部分请按 errors 排查后重跑（mode=incremental）。')
  } else {
    lines.push('以上只是生成状态；文档内容请用 coderef_docs_read 读取后再评估。')
  }
  return lines.join('\n')
}
