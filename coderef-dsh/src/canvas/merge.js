/**
 * R3：双模式合并（L1 人写 + L2 启发式 + L3 四态事实）。
 *
 * 渲染规则（12b §3.2）：
 *   主干 = L1（人写的 business_flows.steps）；
 *   每步状态 = L3（flow_verify 的四态）；
 *   板 = L1 的 tech_roles；缺 L1 时退化用 L2 的 actor，并在页面明写「板来自启发式」。
 *
 * 三者冲突时**并列展示，不自动消解**：
 *   - 人说要交接、代码里没有边 → 进 conflicts，画不成箭头（禁止悬空箭头）；
 *   - 代码里有调用、人没标交接 → 画虚线并标「未标注交接」；
 *   - 人写了分支却没写条件 → 进 conflicts，不生成判断卡（不替人编条件）。
 */
import { basename } from 'node:path'

import {
  BADGE_BY_STATUS, STATUSES, moduleOfEvidence, badgeFor, anchorOf, gradeFor,
  makeAction, makeCandidate, makeConclusion, makeHandoff, makeJudgment,
} from './model.js'
import { declaredHandoffs, describeTargetArch } from './target-arch.js'

/** 板的配色循环（与原型一致：蓝/黄/绿/紫/灰）。 */
const BOARD_COLORS = ['blue', 'yellow', 'green', 'purple', 'gray']

/** 四态的优先级：同一模块被多步命中时，取最"实"的那一个（与原型 badgeFor 一致）。 */
const STATUS_RANK = ['ordered', 'in_pipeline', 'outside', 'missing']

const unlabeledBoardId = 'board:unlabeled'
const unassignedBoardId = 'board:unassigned'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

function actorName(semantics, id) {
  const actor = (semantics.actors ?? []).find(item => item?.id === id)
  return nonEmpty(actor?.name) ? actor.name : id
}

function stageName(semantics, id) {
  const stage = (semantics.stages ?? []).find(item => item?.id === id)
  return nonEmpty(stage?.name) ? stage.name : (nonEmpty(id) ? id : '未判定')
}

/** 模块名 → 语义节点。 */
function indexNodes(semantics) {
  const map = new Map()
  for (const node of Array.isArray(semantics?.nodes) ? semantics.nodes : []) {
    if (isObject(node) && nonEmpty(node.module)) map.set(node.module, node)
  }
  return map
}

/** 每个模块在真实 flow_verify 里出现过的状态（没跑过就是空）。 */
export function statusByModule(flowVerify) {
  const map = new Map()
  const steps = Array.isArray(flowVerify?.steps) ? flowVerify.steps : []
  for (const step of steps) {
    const module = moduleOfEvidence(step?.evidence)
    if (module.length === 0) continue
    if (!STATUSES.includes(step?.status)) continue
    if (!map.has(module)) map.set(module, new Set())
    map.get(module).add(step.status)
  }
  return map
}

/** 一组模块 → 一个状态（按四态优先级取最实的一个）；没跑过返回 null。 */
function pickStatus(statusMap, modules) {
  for (const status of STATUS_RANK) {
    for (const module of modules) {
      if (statusMap.get(module)?.has(status)) return status
    }
  }
  return null
}

/** step 的 sub_module_refs → 模块列表（兼容 group 槽位）。 */
function modulesOfStep(step) {
  const modules = []
  for (const ref of Array.isArray(step?.sub_module_refs) ? step.sub_module_refs : []) {
    if (!isObject(ref)) continue
    if (nonEmpty(ref.module)) modules.push(ref.module)
    if (Array.isArray(ref.items)) {
      for (const item of ref.items) if (isObject(item) && nonEmpty(item.module)) modules.push(item.module)
    }
  }
  return modules
}

/** 一条 semantics 边 → 聚合键。 */
function edgePairs(semantics, moduleToBoard) {
  const pairs = new Map()
  let intra = 0
  for (const edge of Array.isArray(semantics?.edges) ? semantics.edges : []) {
    if (!isObject(edge)) continue
    const from = moduleToBoard.get(edge.from)
    const to = moduleToBoard.get(edge.to)
    if (from === undefined || to === undefined) continue
    if (from === to) {
      intra += 1
      continue
    }
    const key = `${from}|${to}`
    if (!pairs.has(key)) pairs.set(key, { from, to, count: 0, handoff: 0, sample: [] })
    const bucket = pairs.get(key)
    bucket.count += 1
    if (edge.handoff === true) bucket.handoff += 1
    if (bucket.sample.length < 3) bucket.sample.push(`${edge.from} → ${edge.to}`)
  }
  return { pairs, intra }
}

/**
 * 主合并函数。
 *
 * @param {object} input
 * @param {'declared'|'heuristic'} input.mode
 * @param {any} input.arch 目标架构（declared 时）
 * @param {any} input.semantics 内核 business_semantics（真实输出）
 * @param {any} input.flowVerify 内核 flow_verify 返回（可为 null：没跑回放）
 * @param {any} input.replayInput 本次请求的回放入口（entry/steps 原文）
 * @param {string} [input.flowId] 要展开的业务流 id
 * @param {string} [input.title] 画布标题
 * @param {string} [input.projectRoot] 项目根（只用于页脚显示项目名）
 * @param {string} [input.semanticsPath] 语义文件路径（展示用）
 * @param {string} [input.semanticsSource] 'file' | 'kernel'
 * @param {string} [input.semanticsAge] 语义文件 mtime（展示用，不进指纹）
 * @param {any[]} [input.candidates] 调用链候选（candidates.js 产出；只读真实符号）
 * @param {any} [input.candidateMeta] 候选收集的元信息（含空结果原因）
 * @returns {any} 画布模型（尚未排布、未落盘）
 */
export function assembleModel({
  mode, arch, semantics, flowVerify, replayInput, flowId, title, projectRoot,
  semanticsPath = '', semanticsSource = 'kernel', semanticsAge = '',
  candidates = [], candidateMeta = null,
}) {
  const nodes = indexNodes(semantics)
  const statusMap = statusByModule(flowVerify)
  const conflicts = []
  const notes = []
  const boards = []
  const cards = []
  const boardById = new Map()

  const addBoard = board => {
    if (boardById.has(board.id)) return boardById.get(board.id)
    boards.push(board)
    boardById.set(board.id, board)
    return board
  }

  const moduleToBoard = new Map()
  let flow = null
  let declaredPairLabels = new Map()

  // ── 板：L1 角色优先，缺 L1 用 L2 actor ───────────────────────────────────
  if (mode === 'declared') {
    const roles = Array.isArray(arch?.tech_roles) ? arch.tech_roles : []
    roles.forEach((role, index) => {
      const color = BOARD_COLORS[index % BOARD_COLORS.length]
      addBoard({
        id: `role:${role.id}`,
        title: role.name,
        short: role.name,
        color,
        kind: 'role',
        labeled: true,
        roleId: role.id,
        note: `${role.target_modules.length} 个目标模块${Array.isArray(role.role_keywords) && role.role_keywords.length > 0
          ? ` · 关键词：${role.role_keywords.slice(0, 4).join('、')}` : ''}`,
      })
      for (const module of role.target_modules) {
        if (!moduleToBoard.has(module)) moduleToBoard.set(module, `role:${role.id}`)
      }
    })
  } else {
    const actors = Array.isArray(semantics?.actors) ? semantics.actors : []
    const counts = new Map()
    for (const node of nodes.values()) {
      const actor = nonEmpty(node.actor) ? node.actor : 'unlabeled'
      counts.set(actor, (counts.get(actor) ?? 0) + 1)
    }
    let index = 0
    for (const actor of actors) {
      if (actor?.id === 'unlabeled') continue
      if ((counts.get(actor.id) ?? 0) === 0) continue
      addBoard({
        id: `actor:${actor.id}`,
        title: actor.name,
        short: actor.name,
        color: BOARD_COLORS[index % BOARD_COLORS.length],
        kind: 'actor',
        labeled: false,
        note: `${counts.get(actor.id)} 个模块（板来自启发式，不是业务方确认）`,
      })
      index += 1
    }
    notes.push('板来自启发式（business_semantics 的 actor），不是业务方确认：这个项目还没有 .coderef/target_arch.json。')
  }

  // ── 卡：declared = L1 业务步骤；heuristic = L2 模块 ──────────────────────
  if (mode === 'declared') {
    const flows = Array.isArray(arch?.business_flows) ? arch.business_flows : []
    flow = flows.find(item => item?.id === flowId) ?? flows[0] ?? null
    if (flow === null) notes.push('目标架构里没有 business_flows：只有角色板，没有主干业务步骤。')

    const addUnassigned = () => addBoard({
      id: unassignedBoardId,
      title: '未归属',
      short: '未归属',
      color: 'gray',
      kind: 'unassigned',
      labeled: false,
      note: '人写了业务动作，但还没写代码落点（没有 sub_module_refs）',
    })

    const steps = Array.isArray(flow?.steps) ? flow.steps : []
    for (const step of steps) {
      const modules = modulesOfStep(step)
      const roleIds = Array.isArray(step?.tech_roles) ? step.tech_roles : []
      let board = roleIds.length > 0 && boardById.has(`role:${roleIds[0]}`)
        ? `role:${roleIds[0]}`
        : (modules.map(module => moduleToBoard.get(module)).find(Boolean) ?? '')
      if (board === '') board = addUnassigned().id
      const node = modules.map(module => nodes.get(module)).find(Boolean) ?? null
      const status = pickStatus(statusMap, modules)
      const anchor = node === null ? null : anchorOf(node)
      cards.push(makeAction({
        id: `action:${flow.id}:${step.id}`,
        board,
        action: step.name,
        sub: [
          flow.name,
          step.kind === 'phase' ? '阶段' : '',
          modules.length === 0 ? '还没写代码落点' : '',
        ].filter(Boolean).join(' · '),
        module: modules[0] ?? '',
        node,
        anchor,
        stage: nonEmpty(node?.stage) ? node.stage : 'unlabeled',
        status,
        evidence: modules.join('、'),
      }))
      if (modules.length === 0) {
        conflicts.push({
          kind: 'step-no-module',
          step: step.id,
          detail: `人写了业务动作「${step.name}」，但没写 sub_module_refs：这条只能当「无代码落点」，不能当已确证。`,
        })
      }
      // 分支 → 判断卡：条件必须是人写在 target_arch 里的原文。
      for (const branch of Array.isArray(step?.branches) ? step.branches : []) {
        if (!isObject(branch)) continue
        const target = steps.find(item => item?.id === branch.to) ?? null
        const condition = typeof branch.condition === 'string' ? branch.condition.trim() : ''
        if (condition.length === 0) {
          conflicts.push({
            kind: 'branch-no-condition',
            step: step.id,
            detail: `「${step.name}」声明了分支到「${branch.to ?? '?'}」，但没写 condition：不生成判断卡，也不替人编条件。`,
          })
          continue
        }
        const targetModules = modulesOfStep(target)
        const targetStatus = pickStatus(statusMap, targetModules)
        cards.push(makeJudgment({
          id: `judgment:${flow.id}:${step.id}:${branch.to}`,
          board,
          question: `${step.name}：往哪走？`,
          condition,
          conditionSource: 'target_arch',
          sub: `${branch.type === 'loop' ? '回环' : branch.type === 'fallback' ? '退路' : '条件'} → ${target?.name ?? branch.to}`,
          outs: [{
            conclusion: `去「${target?.name ?? branch.to}」`,
            grade: targetStatus === null ? '不可评' : gradeFor(targetStatus),
          }],
          evidence: `target_arch.business_flows[${flow.id}].steps[${step.id}].branches`,
        }))
      }
    }

    // 目标模块里没有被任何业务步骤引用到的：单独成卡，标「还没有业务动作名」。
    const referenced = new Set(steps.flatMap(step => modulesOfStep(step)))
    for (const role of Array.isArray(arch?.tech_roles) ? arch.tech_roles : []) {
      for (const module of role.target_modules) {
        if (referenced.has(module)) continue
        const node = nodes.get(module) ?? null
        cards.push(makeAction({
          id: `module:${module}`,
          board: `role:${role.id}`,
          action: nonEmpty(node?.title) ? node.title : basename(module),
          sub: '目标模块 · 还没有业务动作名',
          module,
          node,
          anchor: node === null ? null : anchorOf(node),
          stage: nonEmpty(node?.stage) ? node.stage : 'unlabeled',
          status: pickStatus(statusMap, [module]),
          kind: 'module',
        }))
      }
    }

    // 人写的 handoffs 用角色 id 作键；箭头用的是画板 id（role:xxx），这里统一换算。
    // 引用了没有画板的角色（例如角色被删）就不换算——那条交接会在下面的冲突里报出来，
    // 但不会画成一条指不到板的悬空箭头。
    const rawHandoffs = declaredHandoffs(arch)
    for (const [key, label] of rawHandoffs) {
      const [fromRole, toRole] = key.split('|')
      const fromBoard = `role:${fromRole}`
      const toBoard = `role:${toRole}`
      if (!boardById.has(fromBoard) || !boardById.has(toBoard)) continue
      declaredPairLabels.set(`${fromBoard}|${toBoard}`, label)
    }
  } else {
    // 启发式：每个模块一张卡，名字只能是模块名（不冒充业务动作）。
    for (const node of nodes.values()) {
      const actor = nonEmpty(node.actor) ? node.actor : 'unlabeled'
      const board = actor === 'unlabeled' ? '' : `actor:${actor}`
      if (board === '' || !boardById.has(board)) continue
      moduleToBoard.set(node.module, board)
      cards.push(makeAction({
        id: `module:${node.module}`,
        board,
        action: nonEmpty(node.title) ? node.title : basename(node.module),
        sub: `${stageName(semantics, node.stage)}${node.value_node === true ? ' · 价值点' : ''}`,
        module: node.module,
        node,
        anchor: anchorOf(node),
        stage: nonEmpty(node.stage) ? node.stage : 'unlabeled',
        status: pickStatus(statusMap, [node.module]),
        kind: 'module',
      }))
    }
  }

  // ── 未标注板：所有没进任何业务板的真实模块，必须计数可见 ──────────────────
  const coveredModules = new Set()
  for (const card of cards) {
    // 候选不构成"业务标注"：不能让候选把模块从「未标注」里顶掉。
    if (card.kind === 'candidate') continue
    if (nonEmpty(card.module)) coveredModules.add(card.module)
  }
  const unannotated = [...nodes.keys()].filter(module => !coveredModules.has(module))
  const byActor = {}
  for (const module of unannotated) {
    const actor = nonEmpty(nodes.get(module)?.actor) ? nodes.get(module).actor : 'unlabeled'
    byActor[actor] = (byActor[actor] ?? 0) + 1
  }
  const unlabeledBoard = addBoard({
    id: unlabeledBoardId,
    title: '未标注',
    short: '未标注',
    color: 'gray',
    kind: 'unlabeled',
    labeled: false,
    note: `${unannotated.length} 个真实模块没进任何业务板（只想让你知道有多少）`,
  })
  cards.push({
    id: 'card:unlabeled-summary',
    board: unlabeledBoard.id,
    kind: 'summary',
    action: `${unannotated.length} 个模块没标注`,
    sub: `真实模块总数 ${nodes.size}`,
    detail: Object.entries(byActor).sort((a, b) => b[1] - a[1])
      .map(([actor, count]) => `${actorName(semantics, actor)} ${count}`).join(' · '),
    badge: { tone: 'none', text: '未标注' },
  })

  // ── 业务动作候选：来自知识图谱调用链，独立成板，绝不写 target_arch ──────
  const candidateList = Array.isArray(candidates) ? candidates.filter(isObject) : []
  let candidateAnchored = 0
  if (candidateList.length > 0) {
    addBoard({
      id: 'board:candidates',
      title: '业务动作候选（待确认）',
      short: '候选动作',
      color: 'purple',
      kind: 'candidate',
      labeled: false,
      note: `${candidateList.length} 条来自知识图谱调用链 · 待确认，不是业务口径`,
    })
    for (const candidate of candidateList) {
      const card = makeCandidate({
        id: nonEmpty(candidate.id) ? candidate.id : `candidate:${String(candidate.nodeId ?? candidate.symbol)}`,
        board: 'board:candidates',
        symbol: nonEmpty(candidate.symbol) ? candidate.symbol : String(candidate.action ?? ''),
        action: nonEmpty(candidate.action) ? candidate.action : String(candidate.symbol ?? ''),
        sub: [
          '调用链候选 · 待确认',
          nonEmpty(candidate.module) ? candidate.module : '',
          nonEmpty(candidate.doc) ? candidate.doc : '',
        ].filter(Boolean).join(' · '),
        anchor: String(candidate.anchor ?? ''),
        module: nonEmpty(candidate.module) ? candidate.module : '',
        doc: nonEmpty(candidate.doc) ? candidate.doc : '',
        entry: nonEmpty(candidate.entry) ? candidate.entry : '',
        order: Number.isFinite(Number(candidate.order)) ? Number(candidate.order) : 0,
      })
      if (nonEmpty(card.anchor) && card.anchorLine > 0) candidateAnchored += 1
      cards.push(card)
    }
    notes.push(`业务动作候选 ${candidateList.length} 条：来自知识图谱 CALLS 边，全部标「待确认」；`
      + '没有写进 target_arch，也没有标 declared/确证。')
  } else if (candidateMeta !== null && candidateMeta !== undefined) {
    const reason = nonEmpty(candidateMeta.reason)
      ? candidateMeta.reason
      : '知识图谱里没有可用的调用链候选'
    notes.push(`业务动作候选为空：${reason}`)
  }

  // ── 板间箭头：只画真实存在的调用边 ──────────────────────────────────────
  const { pairs, intra } = edgePairs(semantics, moduleToBoard)
  const arrows = []
  const emitted = new Set()
  for (const [key, bucket] of [...pairs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const label = declaredPairLabels.get(key) ?? ''
    const declared = label.length > 0
    arrows.push(makeHandoff({
      from: bucket.from,
      to: bucket.to,
      label: declared ? label : '未标注交接',
      count: bucket.count,
      kernelHandoff: bucket.handoff,
      sample: bucket.sample,
      kind: declared ? 'handoff' : 'call',
      resolved: declared,
    }))
    emitted.add(key)
  }
  // 人声明了交接、代码里没有边：不画箭头，进冲突（并列展示，不自动消解）。
  for (const [key, label] of [...declaredPairLabels.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (emitted.has(key)) continue
    const [from, to] = key.split('|')
    conflicts.push({
      kind: 'declared-no-edge',
      from,
      to,
      label,
      detail: `人说要交接（${from} → ${to}：${label}），但代码里没有找到这条边：不画箭头，也不删掉人的声明。`,
    })
  }
  if (arrows.some(arrow => arrow.kind === 'call')) {
    notes.push(`有 ${arrows.filter(arrow => arrow.kind === 'call').length} 个方向只有代码调用、没有人写的交接语义：画虚线并标「未标注交接」。`)
  }
  if (intra > 0) {
    notes.push(`板内调用 ${intra} 处（同一块板内部），不画成板间箭头。`)
  }

  // ── 结论卡：由 flow_verify 的事实直接得出，不调模型 ──────────────────────
  const flowSteps = Array.isArray(flowVerify?.steps) ? flowVerify.steps : []
  const replaySteps = flowSteps.map((step, index) => {
    const module = moduleOfEvidence(step.evidence)
    const card = cards.find(item => nonEmpty(item.module) && item.module === module) ?? null
    return {
      index: index + 1,
      keyword: step.keyword,
      status: step.status,
      reason: step.reason ?? '',
      node: step.node ?? '',
      module,
      card: card?.id ?? null,
      board: card?.board ?? null,
    }
  })
  const replayCounts = replaySteps.reduce((acc, step) => {
    acc[step.status] = (acc[step.status] ?? 0) + 1
    return acc
  }, {})
  const confirmedSteps = replaySteps.filter(step => step.status === 'ordered').length
  const replay = flowSteps.length > 0
    ? {
        entry: flowVerify?.entry ?? null,
        input: replayInput ?? null,
        steps: replaySteps,
        unresolved: replaySteps.filter(step => step.card === null).length,
        counts: replayCounts,
        orderConfirmed: flowVerify?.order_confirmed === true,
        ok: flowVerify?.ok === true,
      }
    : null
  // 回放跑过但没有落点、或入口没找到：如实写进 notes，不假装「没遇到问题」。
  if (replay !== null && replay.unresolved > 0) {
    notes.push(`回放有 ${replay.unresolved}/${replay.steps.length} 步在标了业务的卡里找不到落点（模块没被标注），这些步只出现在底栏，不硬连一条边。`)
  }

  if (replay !== null) {
    const entryBoard = replay.steps.find(step => step.board !== null)?.board
      ?? boards[0]?.id
    try {
      cards.push(makeConclusion({
        id: 'conclusion:replay',
        board: entryBoard,
        text: replay.orderConfirmed ? '这条链的顺序全部确证' : `这条链只能确证 ${confirmedSteps} 步`,
        sub: Object.entries(replayCounts)
          .map(([status, count]) => `${BADGE_BY_STATUS[status] ?? status} ${count} 步`).join(' / '),
        grade: replay.orderConfirmed ? '确证' : (confirmedSteps > 0 ? '次优' : '不可评'),
        evidence: `${replay.entry?.node ?? replay.entry?.spec ?? '入口未知'} · flow_verify`,
        coveredSteps: confirmedSteps,
      }))
    } catch (error) {
      conflicts.push({ kind: 'conclusion', detail: `结论卡没能生成：${String(error?.message ?? error)}` })
    }
  } else if (replayInput !== null && replayInput !== undefined) {
    notes.push('这次传了回放入口，但内核没有给出任何步骤：回放不可用，卡片一律标「未跑路径」。')
  } else {
    notes.push('这次没有跑回放：所有卡片标「未跑路径」，不写「正常」。')
  }

  // ── 汇总 ────────────────────────────────────────────────────────────────
  const boardCards = new Map(boards.map(board => [board.id, []]))
  for (const card of cards) boardCards.get(card.board)?.push(card.id)
  for (const board of boards) {
    const own = boardCards.get(board.id) ?? []
    board.cards = own.length
    board.cardIds = own
  }

  const targetSummary = describeTargetArch(arch)
  const semanticsSummary = isObject(semantics?.summary) ? semantics.summary : {}
  const graph = isObject(flowVerify?.graph_stats) ? flowVerify.graph_stats : null

  notes.unshift(`板与动作：${mode === 'declared'
    ? `来自人写的 .coderef/target_arch.json（${targetSummary.roles} 个角色 / ${targetSummary.flows} 条业务流 / ${targetSummary.steps} 个步骤）`
    : '来自内核 business_semantics 的启发式 actor 分组（未被业务方确认）'}。`)
  notes.push(`${unannotated.length} 个真实模块没有业务标注，单独放在「未标注」板并计数——没有隐藏，也没有硬凑进业务板。`)

  return {
    version: 1,
    mode,
    title: nonEmpty(title) ? title : 'CodeRef · 业务画布',
    source: {
      project: nonEmpty(projectRoot) ? basename(projectRoot) : '',
      targetArch: mode === 'declared'
        ? {
            path: '.coderef/target_arch.json',
            version: arch?.version ?? '',
            roles: targetSummary.roles,
            flows: targetSummary.flows,
            steps: targetSummary.steps,
            constraints: targetSummary.constraints,
            handoffs: declaredPairLabels.size,
            savedBy: nonEmpty(arch?.savedBy) ? arch.savedBy : 'human',
          }
        : { path: '', roles: 0, flows: 0, steps: 0, constraints: 0, handoffs: 0 },
      semantics: {
        path: semanticsPath,
        source: semanticsSource,
        age: semanticsAge,
        modules: nodes.size,
        actors: Array.isArray(semantics?.actors) ? semantics.actors.length : 0,
        stages: Array.isArray(semantics?.stages) ? semantics.stages.length : 0,
        actorLabeled: Number.isFinite(semanticsSummary.actor_labeled) ? semanticsSummary.actor_labeled : 0,
        unlabeledActor: Number.isFinite(semanticsSummary.unlabeled_actor) ? semanticsSummary.unlabeled_actor : 0,
        handoffs: Number.isFinite(semanticsSummary.handoffs) ? semanticsSummary.handoffs : 0,
        unknowns: Array.isArray(semantics?.unknowns) ? semantics.unknowns.slice(0, 5) : [],
      },
      kg: graph === null ? null : {
        nodes: Number.isFinite(graph.nodes) ? graph.nodes : 0,
        calls: Number.isFinite(graph.calls_edges) ? graph.calls_edges : 0,
      },
      // 候选是独立来源（调用链），与 L1/L2/L3 并列展示；cards 为 0 时 reason 说明原因。
      candidates: candidateMeta === null || candidateMeta === undefined
        ? null
        : {
            source: 'kg-call-graph',
            entries: Array.isArray(candidateMeta.entries) ? candidateMeta.entries.length : 0,
            cards: candidateList.length,
            anchors: candidateAnchored,
            skipped: Number.isFinite(candidateMeta?.stats?.skipped) ? candidateMeta.stats.skipped : 0,
            truncated: candidateMeta?.stats?.truncated === true,
            reason: nonEmpty(candidateMeta.reason) ? candidateMeta.reason : '',
          },
      flow: flow === null ? null : { id: flow.id, name: flow.name, steps: Array.isArray(flow.steps) ? flow.steps.length : 0 },
      replay: replay === null ? null : {
        entry: replay.entry?.node ?? replay.entry?.spec ?? '',
        steps: replay.steps.length,
      },
      annotation: {
        cards: mode === 'declared' ? targetSummary.roles + targetSummary.steps : 0,
        by: mode === 'declared' ? 'human' : 'none',
      },
    },
    boards,
    cards,
    arrows,
    conflicts,
    intraBoardEdges: intra,
    unannotated: { count: unannotated.length, byActor, total: nodes.size },
    flow,
    replay,
    notes,
    stageNames: Object.fromEntries((Array.isArray(semantics?.stages) ? semantics.stages : [])
      .filter(stage => nonEmpty(stage?.id)).map(stage => [stage.id, stage.name])),
  }
}

/** 模型里所有出现过状态的卡片数（给工具摘要用）。候选不参与确证，不计入。 */
export function countByStatus(model) {
  const counts = {}
  for (const card of Array.isArray(model?.cards) ? model.cards : []) {
    if (card?.kind === 'candidate') continue
    if (isObject(card?.badge) && card.badge.tone !== 'none' && card.badge.tone !== 'anchorless') {
      counts[card.badge.tone] = (counts[card.badge.tone] ?? 0) + 1
    }
  }
  return counts
}

/** 卡片的统一状态徽标（测试与渲染共用）。 */
export { badgeFor }
