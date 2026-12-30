/**
 * 画布装配：把三层真实数据接进模型，并落盘。
 *
 * 数据来源（每一层都可复现，不造假）：
 *   L1  `.coderef/target_arch.json` —— 人写的角色 / 业务流 / 步骤 / 分支；
 *   L2  `.coderef/business_semantics.json` —— 内核 `business_semantics.analyze` 的落盘产物；
 *       文件不在时**实时调内核**（`coderef_arch_canvas` 的 `format=data` 分支，不调 LLM），
 *       不在这里编一份假的；
 *   L3  `coderef_flow_verify` —— 真实内核调用，四态事实；没给入口就不跑，卡片标「未跑路径」。
 *
 * 渲染时不再调内核、不再调模型（12 §〇.3）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { branchText } from './branch-text.js'
import { collectCandidates } from './candidates.js'
import { applyCardCap, applyLayout, gridLayout, readLayout } from './layout.js'
import { assembleModel, countByStatus } from './merge.js'
import { checkModel, hasAmbiguousBasename, isNonBusinessModule } from './model.js'
import { renderBoardPage } from './render.js'
import { readTargetArch } from './target-arch.js'
import { writeCanvas } from './write.js'

/** 语义文件（内核 `write_result` 的落点）。 */
export const SEMANTICS_SEGMENTS = ['.coderef', 'business_semantics.json']

/** 回放最多画多少步（12 §3.3 C）。 */
export const REPLAY_STEP_LIMIT = 30

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/** 模块路径 → 可读路径（只用于启发式草稿卡，不冒充业务动作）。 */
function readableModulePath(module) {
  return String(module ?? '').split('/').filter(Boolean).join(' / ')
}

/** 启发式卡片的标题是否只是原始模块名 / 技术 token（不是人写的业务动作）。 */
function looksLikeRawModuleName(title, module) {
  const text = typeof title === 'string' ? title.trim() : ''
  if (text.length === 0) return true
  const base = String(module ?? '').split('/').pop() ?? ''
  const normalized = base.replaceAll('_', ' ')
  if (text.toLowerCase() === base.toLowerCase() || text.toLowerCase() === normalized.toLowerCase()) return true
  return /^[A-Za-z0-9_.-]+$/.test(text)
}

/**
 * 启发式草稿的可用性判定（issue #35）：
 * 缺少 target_arch、业务动作候选为空、0 条板间关系、也没有回放/flow 关系时，
 * 画出来只是「把模块名当业务动作」的清单——不是可用的业务画布，必须拒绝生成。
 * @param {any} model
 * @returns {boolean}
 */
export function isUnusableHeuristicModel(model) {
  if (!isObject(model) || model.mode !== 'heuristic') return false
  const cards = Array.isArray(model.cards) ? model.cards : []
  const arrows = Array.isArray(model.arrows) ? model.arrows : []
  const candidates = cards.filter(card => card?.kind === 'candidate').length
  const hasReplay = model.replay !== null && model.replay !== undefined
  return candidates === 0 && arrows.length === 0 && !hasReplay
}

/**
 * 内核会把大结果"落盘"而不是塞进回包：`{note, file_path, chars}`。
 * 画布需要的是结构化数据，所以这里把落盘结果读回来；读不到就当失败（不猜内容）。
 *
 * @param {any} result 内核原样返回
 * @param {(path: string) => string} readFile
 * @returns {{ ok: boolean, value?: any, reason?: string }}
 */
export function unwrapKernelResult(result, readFile = path => readFileSync(path, 'utf8')) {
  if (!isObject(result)) return { ok: false, reason: '内核返回的不是对象' }
  const spilled = nonEmpty(result.file_path) && nonEmpty(result.note) && result.steps === undefined
    && result.semantics === undefined
  if (!spilled) return { ok: true, value: result }
  try {
    const parsed = JSON.parse(readFile(result.file_path))
    return { ok: true, value: parsed }
  } catch (error) {
    return { ok: false, reason: `内核把结果落到了 ${result.file_path}，但读不回来：${String(error?.message ?? error)}` }
  }
}

/**
 * 取 L2 语义：优先读内核落盘文件，没有就实时问内核。
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {{ call: Function, available?: boolean } | null} options.backend
 * @param {number} [options.timeoutMs]
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string) => string} [options.readFile]
 * @returns {Promise<{ ok: boolean, semantics?: any, source?: 'file'|'kernel', path?: string, mtime?: number, reason?: string }>}
 */
export async function loadSemantics({
  projectRoot, backend, timeoutMs = 300_000, exists = existsSync, readFile = path => readFileSync(path, 'utf8'),
}) {
  const path = join(resolve(projectRoot), ...SEMANTICS_SEGMENTS)
  if (exists(path)) {
    try {
      const parsed = JSON.parse(readFile(path))
      if (!isObject(parsed) || !Array.isArray(parsed.nodes)) {
        return { ok: false, reason: `语义文件结构不对（缺 nodes 数组）：${path}` }
      }
      let mtime = 0
      try { mtime = statSync(path).mtimeMs } catch { mtime = 0 }
      return { ok: true, semantics: parsed, source: 'file', path, mtime }
    } catch (error) {
      return { ok: false, reason: `语义文件读不了或不是合法 JSON：${path}（${String(error?.message ?? error)}）` }
    }
  }
  if (backend === null || backend === undefined || typeof backend.call !== 'function' || backend.available === false) {
    return {
      ok: false,
      reason: '还没建业务语义标注（.coderef/business_semantics.json 不存在），内核也不可用：'
        + '先跑 coderef_arch_canvas（默认 HTML 模式会写这份文件）再画业务画布',
    }
  }
  let result
  try {
    // format=data 只回结构化数据、不渲染 HTML、不调 LLM（handlers_arch.py:425-439）。
    result = await backend.call('coderef_arch_canvas', {
      project_path: projectRoot,
      format: 'data',
      flow_use_llm: false,
      background: false,
    }, { timeoutMs })
  } catch (error) {
    return { ok: false, reason: `内核没能给出业务语义：${String(error?.message ?? error)}` }
  }
  const unwrapped = unwrapKernelResult(result, readFile)
  if (!unwrapped.ok) return { ok: false, reason: unwrapped.reason }
  result = unwrapped.value
  const semantics = isObject(result?.semantics) ? result.semantics : null
  if (semantics === null || !Array.isArray(semantics.nodes)) {
    return { ok: false, reason: '内核没有返回可用的 business_semantics（缺 semantics.nodes）' }
  }
  return { ok: true, semantics, source: 'kernel', path: '', mtime: 0 }
}

/**
 * 取 L3 回放：只有调用方给了 entry + steps 才跑；跑就一定是真实内核调用。
 *
 * @param {object} options
 * @returns {Promise<{ ok: boolean, result?: any, reason?: string, steps?: string[] }>}
 */
export async function loadReplay({
  projectRoot, backend, entry, steps, depth, timeoutMs = 300_000,
  readFile = path => readFileSync(path, 'utf8'),
}) {
  const entryText = typeof entry === 'string' ? entry.trim() : ''
  const wanted = Array.isArray(steps) ? steps.filter(item => typeof item === 'string' && item.trim().length > 0) : []
  if (entryText.length === 0 || wanted.length === 0) {
    return { ok: false, reason: '没有给 entry/steps：本次不跑回放（卡片一律标「未跑路径」）' }
  }
  if (backend === null || backend === undefined || typeof backend.call !== 'function' || backend.available === false) {
    return { ok: false, reason: '内核不可用：回放没跑，卡片一律标「未跑路径」' }
  }
  let result
  try {
    result = await backend.call('coderef_flow_verify', {
      project_path: projectRoot,
      entry: entryText,
      steps: wanted,
      ...(Number.isFinite(depth) ? { depth } : {}),
    }, { timeoutMs })
  } catch (error) {
    return { ok: false, reason: `回放没跑成：${String(error?.message ?? error)}`, steps: wanted }
  }
  const unwrapped = unwrapKernelResult(result, readFile)
  if (!unwrapped.ok) return { ok: false, reason: unwrapped.reason, steps: wanted }
  result = unwrapped.value
  if (isObject(result?.graph_stats) && result.graph_stats.has_kg === false) {
    return { ok: false, reason: '知识图谱不存在：回放没跑，卡片一律标「未跑路径」（这是建图前置未完成）', steps: wanted }
  }
  if (isObject(result?.entry) && result.entry.found !== true) {
    return {
      ok: false,
      reason: `回放入口未找到：${result.entry.spec ?? entryText}（图谱在场，但没有这个符号）`,
      steps: wanted,
    }
  }
  if (!Array.isArray(result?.steps)) {
    return { ok: false, reason: '内核没有返回步骤：回放不可用', steps: wanted }
  }
  return { ok: true, result, steps: wanted }
}

/**
 * 生成画布。返回的对象就是工具断言看的返回体（白名单字段，不含 HTML）。
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {{ call: Function, available?: boolean } | null} options.backend
 * @param {object} [options.args] 模型参数（entry/steps/flow_id/title/output/depth）
 * @param {number} [options.timeoutMs]
 * @param {Record<string, any>} [options.deps] 测试注入（exists/readFile/writeFile）
 * @returns {Promise<any>}
 */
export async function generateBoard({ projectRoot, backend, args = {}, timeoutMs = 300_000, deps = {} }) {
  const root = typeof projectRoot === 'string' ? projectRoot : ''
  if (root.length === 0) return { ok: false, status: 'failed', error: '项目根缺失，无法生成画布' }

  const target = readTargetArch({
    projectRoot: root,
    ...(deps.exists ? { exists: deps.exists } : {}),
    ...(deps.readFile ? { readFile: deps.readFile } : {}),
  })
  if (target.mode === 'invalid') {
    return {
      ok: false,
      status: 'failed',
      error: `目标架构不合法（${target.path}），拒绝出图：\n- ${target.errors.join('\n- ')}`,
      notes: ['目标架构由人写；画布不会替人补条件或删字段。'],
    }
  }

  const semantics = await loadSemantics({
    projectRoot: root,
    backend,
    timeoutMs,
    ...(deps.exists ? { exists: deps.exists } : {}),
    ...(deps.readFile ? { readFile: deps.readFile } : {}),
  })
  if (!semantics.ok) return { ok: false, status: 'failed', error: semantics.reason }
  if (semantics.semantics.nodes.length === 0) {
    return { ok: false, status: 'failed', error: '业务语义里没有任何模块：拒绝生成空画布' }
  }

  // P0 候选层（来源 D）：只读知识图谱，不写 target_arch；失败也不拖垮画布。
  let candidateLoad
  try {
    candidateLoad = await collectCandidates({
      projectRoot: root,
      backend,
      timeoutMs: Math.min(timeoutMs, 60_000),
    })
  } catch (error) {
    candidateLoad = {
      ok: false,
      reason: `业务动作候选收集失败：${String(error?.message ?? error)}`,
      source: 'kg-call-graph',
      entries: [],
      candidates: [],
      stats: {},
      notes: [],
    }
  }

  const requestedSteps = Array.isArray(args?.steps) ? args.steps : []
  const truncated = requestedSteps.length > REPLAY_STEP_LIMIT
  const replayInput = nonEmpty(args?.entry) && requestedSteps.length > 0
    ? { entry: String(args.entry).trim(), steps: requestedSteps.slice(0, REPLAY_STEP_LIMIT) }
    : null
  const replayLoad = await loadReplay({
    projectRoot: root,
    backend,
    entry: replayInput?.entry,
    steps: replayInput?.steps,
    depth: args?.depth,
    timeoutMs,
    ...(deps.readFile ? { readFile: deps.readFile } : {}),
  })

  const mode = target.mode === 'declared' ? 'declared' : 'heuristic'

  // 启发式兜底：测试/模板/示例/文档/资产路径与「只叫 data/client」的模块不进入业务板。
  // 内核 business_semantics 已做同样的排除；这里再做一层，保证旧内核/旧语义文件也不会污染业务板。
  let semanticsForModel = semantics.semantics
  const excludedModules = []
  const ambiguousModules = []
  // 新内核在 summary.ambiguous_basename_policy='parent_context' 里声明：通用
  // basename（data/client）已按父目录上下文归类，父目录有业务语义时（如
  // src/web/client → user_ui、src/storage/client → storage）不应再按 basename
  // 一刀切降级；只有旧内核/无此标记时才走 JS 兜底（issue #35 复查）。
  const kernelHandlesAmbiguous = semantics.semantics?.summary?.ambiguous_basename_policy === 'parent_context'
  if (mode === 'heuristic') {
    const nodes = (Array.isArray(semantics.semantics.nodes) ? semantics.semantics.nodes : []).map(node => {
      if (!isObject(node) || !nonEmpty(node.module)) return node
      if (isNonBusinessModule(node.module)) {
        excludedModules.push(node.module)
        return { ...node, actor: 'unlabeled', stage: 'unlabeled', value_node: false }
      }
      if (!kernelHandlesAmbiguous && hasAmbiguousBasename(node.module)
          && (node.actor === 'user_ui' || node.actor === 'storage')) {
        ambiguousModules.push(node.module)
        return { ...node, actor: 'unlabeled', stage: 'unlabeled', value_node: false }
      }
      return node
    })
    semanticsForModel = { ...semantics.semantics, nodes }
  }

  const model = assembleModel({
    mode,
    arch: target.arch,
    semantics: semanticsForModel,
    flowVerify: replayLoad.ok ? replayLoad.result : null,
    replayInput,
    flowId: nonEmpty(args?.flow_id) ? args.flow_id : undefined,
    title: nonEmpty(args?.title) ? args.title : undefined,
    projectRoot: root,
    semanticsPath: semantics.path ? '.coderef/business_semantics.json' : '',
    semanticsSource: semantics.source,
    candidates: candidateLoad.ok ? candidateLoad.candidates : [],
    candidateMeta: candidateLoad,
  })

  if (replayLoad.ok === false && replayInput !== null) {
    model.notes.push(`回放没跑成：${replayLoad.reason}`)
  }
  if (truncated) {
    model.notes.push(`期望步骤 ${requestedSteps.length} 个，超过上限 ${REPLAY_STEP_LIMIT}：只回放前 ${REPLAY_STEP_LIMIT} 步，后面还有 ${requestedSteps.length - REPLAY_STEP_LIMIT} 步未画。`)
  }

  // 启发式草稿：卡片不得把原始模块名当业务动作；元数据明确标注草稿/不可用。
  if (mode === 'heuristic') {
    for (const card of model.cards) {
      if (card?.kind !== 'module') continue
      const module = nonEmpty(card.module) ? card.module : ''
      if (module.length > 0 && looksLikeRawModuleName(card.action, module)) {
        card.action = `未确认动作 · ${readableModulePath(module)}`
      }
      if (typeof card.sub === 'string' && !card.sub.includes('未确认动作')) {
        card.sub = `未确认动作（启发式模块，非业务口径） · ${card.sub}`
      }
    }
    if (excludedModules.length > 0 || ambiguousModules.length > 0) {
      const parts = []
      if (excludedModules.length > 0) {
        parts.push(`${excludedModules.length} 个测试/模板/示例/文档/资产路径模块已排除出业务板（只计入「未标注」）`)
      }
      if (ambiguousModules.length > 0) {
        parts.push(`${ambiguousModules.length} 个只叫 data/client 的模块没有业务上下文，已降为「未标注」`)
      }
      model.notes.push(`${parts.join('；')}。`)
    }
    model.draft = true
    model.usable = false
    model.draftReason = '缺少 .coderef/target_arch.json（人写的业务架构）：板来自启发式 actor 分组、卡片是模块而不是确认的业务动作，仅供诊断，不是正式业务画布。'
  } else {
    model.draft = false
    model.usable = true
    model.draftReason = ''
  }

  // 不可用启发式画布：拒绝生成，不写一份看似正常的 boards.html（issue #35）。
  if (isUnusableHeuristicModel(model)) {
    const moduleTotal = Number.isFinite(model?.unannotated?.total) ? model.unannotated.total : model.cards.length
    const nextSteps = [
      '先定义业务架构：调 coderef_canvas_annotate(action=propose) 生成草案，经人确认后 apply 写入 .coderef/target_arch.json（或人手写该文件），再重新调用 coderef_canvas_board。',
      '或者先跑 coderef_audit 建调用图谱以产生业务动作候选；也可以传 entry + steps 让 coderef_flow_verify 跑出真实回放后再生成。',
      '只想看架构/流程拓扑可改用 coderef_arch_canvas / coderef_flow_canvas（它们不是业务画布）。',
    ]
    return {
      ok: false,
      status: 'failed',
      tool: 'coderef_canvas_board',
      project_path: resolve(root),
      draft: true,
      usable: false,
      code: 'heuristic_canvas_unusable',
      error: [
        '拒绝生成业务画布（草稿 · 不可用）：缺少 .coderef/target_arch.json（没有业务口径），业务动作候选为空，板间关系 0 条（没有交接/调用边），也没有回放结果；',
        `当前只有 ${moduleTotal} 个源码模块的启发式归类，画出来只会是一份把模块名当业务动作的清单，不是可用的业务画布。本次没有写 boards.html / boards.json。`,
        '下一步：',
        ...nextSteps.map((step, index) => `${index + 1}) ${step}`),
      ].join('\n'),
      summary: `拒绝生成业务画布：启发式模式且候选为空、0 箭头、无回放（${moduleTotal} 个模块）；请先定义 target_arch 或提供回放/候选。`,
      next_steps: nextSteps,
      notes: model.notes,
      counts: {
        modules: moduleTotal,
        boards: model.boards.length,
        cards: model.cards.length,
        arrows: 0,
        candidates: 0,
        replay_steps: 0,
      },
    }
  }

  // 布局：确定性网格 → 人给的 layout.json（只改位置）。
  const layoutRead = readLayout({
    projectRoot: root,
    ...(deps.exists ? { exists: deps.exists } : {}),
    ...(deps.readFile ? { readFile: deps.readFile } : {}),
  })
  let laid = gridLayout(applyCardCap(model))
  let layoutApplied = null
  if (!layoutRead.ok) {
    model.notes.push(layoutRead.reason)
  } else if (layoutRead.layout !== null) {
    const applied = applyLayout(laid, layoutRead.layout)
    laid = applied.model
    layoutApplied = { applied: applied.applied, skipped: applied.skipped, skippedIds: applied.skippedIds }
    if (applied.skipped > 0) {
      laid.notes = [...laid.notes, `布局里有 ${applied.skipped} 项在数据里已不存在，已忽略（布局不能新增或删除任何板与边）。`]
    }
  }

  const verdict = checkModel(laid)
  if (!verdict.ok) {
    return { ok: false, status: 'failed', error: `画布模型没过不变量检查：\n- ${verdict.errors.join('\n- ')}` }
  }

  const flowText = branchText(laid, {
    title: laid.flow?.name ? `业务流：${laid.flow.name}` : '沿一条路径走一遍',
  })
  const output = nonEmpty(args?.output) ? args.output : 'boards.html'
  const canvasDir = join(resolve(root), '.coderef', 'canvas')
  let written
  try {
    written = writeCanvas({
      canvasDir,
      output,
      model: laid,
      render: renderBoardPage,
      renderExtra: { flowText, layoutApplied },
      ...(deps.exists ? { exists: deps.exists } : {}),
      ...(deps.writeFile ? { writeFile: deps.writeFile } : {}),
    })
  } catch (error) {
    return { ok: false, status: 'failed', error: `画布落盘失败：${String(error?.message ?? error)}` }
  }
  if (!written.ok) return { ok: false, status: 'failed', error: written.reason }

  const dataAge = semantics.mtime > 0 ? new Date(semantics.mtime).toISOString() : ''
  const statuses = countByStatus(laid)
  const candidateCards = laid.cards.filter(card => card.kind === 'candidate')
  const candidates = {
    source: 'kg-call-graph',
    count: candidateCards.length,
    anchored: candidateCards.filter(card => typeof card.anchor === 'string' && card.anchor.length > 0
      && Number(card.anchorLine) > 0).length,
    confirmed: candidateCards.filter(card => card.confirmed === true || card.status !== null).length,
    entries: candidateLoad.ok && Array.isArray(candidateLoad.entries) ? candidateLoad.entries.length : 0,
    skipped: Number.isFinite(candidateLoad?.stats?.skipped) ? candidateLoad.stats.skipped : 0,
    reason: candidateLoad.ok === false || candidateCards.length === 0
      ? (typeof candidateLoad.reason === 'string' && candidateLoad.reason.length > 0
        ? candidateLoad.reason
        : '知识图谱里没有可用的调用链候选')
      : '',
  }
  const replay = laid.replay === null
    ? { steps: 0, resolved: 0, open: 0, truncated, ran: false }
    : {
        steps: laid.replay.steps.length,
        resolved: laid.replay.steps.length - laid.replay.unresolved,
        open: laid.replay.unresolved,
        orderConfirmed: laid.replay.orderConfirmed === true,
        truncated,
        ran: true,
        counts: { ...statuses },
      }

  const draftPrefix = laid.draft === true ? '【草稿 · 不可用】' : ''
  return {
    ok: true,
    status: 'completed',
    tool: 'coderef_canvas_board',
    project_path: resolve(root),
    mode: laid.mode,
    draft: laid.draft === true,
    usable: laid.usable !== false,
    draft_reason: typeof laid.draftReason === 'string' ? laid.draftReason : '',
    result_path: written.htmlPath,
    json_path: written.jsonPath,
    fingerprint: written.fingerprint,
    boards: laid.boards.length,
    cards: laid.cards.length,
    arrows: laid.arrows.length,
    conflicts: laid.conflicts.length,
    written: written.written,
    replay,
    candidates,
    data_age: dataAge,
    layout: layoutApplied ?? { applied: 0, skipped: 0, skippedIds: [] },
    notes: laid.notes,
    message: `${draftPrefix}${laid.mode === 'declared' ? '业务口径来自人写的 target_arch' : '业务口径来自启发式（没有 target_arch，不是正式业务画布）'}：`
      + `${laid.boards.length} 块板、${laid.cards.length} 张卡、${laid.arrows.length} 个板间方向`
      + `${laid.conflicts.length > 0 ? `、${laid.conflicts.length} 条冲突并列展示` : ''}`
      + `${candidates.count > 0 ? `；业务动作候选 ${candidates.count} 条（全部待确认）` : '；业务动作候选为空'}`
      + `${replay.ran ? `；回放 ${replay.steps} 步（${replay.resolved} 步有落点）` : '；本次没跑路径'}`,
  }
}
