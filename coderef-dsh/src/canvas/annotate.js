/**
 * R8：标注写回（只写 target_arch 的 `tech_roles` / `business_flows`）。
 *
 * 两条硬规则：
 *   1. **AI 只能产草案**：草案落在 `.coderef/canvas/.proposals/`，永远不直接改
 *      `target_arch.json`；草案上写死 `savedBy:'ai'`，导入时按这个字段拒绝。
 *   2. **生效必须带人的确认**：`applyProposal` 要求 `savedBy` 是 human 的确认记录
 *      （confirmedBy + confirmation.id/answeredBy 一致），否则整份拒绝。
 *
 * 草案只从**已有事实**里提角色与目标模块（业务动作名、条件、结论仍然要人写）：
 * 这一步不替用户拍板"业务上应该怎样"。写回后的文件仍要过 `target_arch_schema`
 * 同名字段的校验，不合法就不落盘。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { TARGET_ARCH_SEGMENTS, validateTargetArch } from './target-arch.js'
import { fingerprintOf, stableJson } from './write.js'

/** 草案目录（相对项目根）。 */
export const PROPOSAL_SEGMENTS = ['.coderef', 'canvas', '.proposals']

/** 确认门 stage 前缀：草案指纹并入门内键，旧确认不能用于新草案。 */
export const CANVAS_ANNOTATE_STAGE_PREFIX = 'canvas-annotate'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * 草案内容指纹（与 writeProposal 落盘名同源）。
 * @param {any} proposal
 * @returns {string}
 */
export function proposalFingerprint(proposal) {
  return fingerprintOf(stableJson(proposal))
}

/**
 * 草案 → 确认门 stage：`canvas-annotate:<内容指纹>`。
 *
 * 确认门只按 stage 记账；若 stage 保持常量，人确认过的旧草案会替新草案开门。
 * 把指纹并进 stage 后，草案内容一变 stage 就变，旧确认自然不再命中。
 *
 * @param {any} proposal
 * @returns {string}
 */
export function confirmationStageFor(proposal) {
  return `${CANVAS_ANNOTATE_STAGE_PREFIX}:${proposalFingerprint(proposal)}`
}

/**
 * 解析草案（对象或 `.proposals/` 下的文件），并给出内容指纹与确认 stage。
 *
 * 路径与来源校验由 applyProposal 与本函数共用，避免两处判断漂移。
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {any} [options.proposal]
 * @param {string} [options.proposalPath]
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string) => string} [options.readFile]
 * @returns {{ ok: true, draft: any, fingerprint: string, stage: string } | { ok: false, reason: string }}
 */
export function loadProposal({
  projectRoot, proposal, proposalPath,
  exists = existsSync, readFile = path => readFileSync(path, 'utf8'),
} = {}) {
  const root = typeof projectRoot === 'string' && projectRoot.length > 0 ? resolve(projectRoot) : ''
  if (root.length === 0) return { ok: false, reason: '项目根缺失，无法读取草案' }
  let draft = proposal
  if (draft === undefined && nonEmpty(proposalPath)) {
    const dir = join(root, ...PROPOSAL_SEGMENTS)
    const path = resolve(proposalPath)
    if (!path.startsWith(dir + (dir.endsWith('/') ? '' : '/')) && !path.startsWith(dir + '\\')) {
      return { ok: false, reason: `草案路径不在 .proposals/ 内：${path}` }
    }
    if (!exists(path)) return { ok: false, reason: `草案文件不存在：${path}` }
    try { draft = JSON.parse(readFile(path)) } catch (error) {
      return { ok: false, reason: `草案文件不是合法 JSON：${String(error?.message ?? error)}` }
    }
  }
  if (!isObject(draft)) return { ok: false, reason: '缺少草案（proposal / proposalPath）' }
  if (draft.savedBy !== 'ai' || draft.status !== 'proposal') {
    return { ok: false, reason: '草案必须带 savedBy=ai 且 status=proposal（防止把未确认的产物当生效配置）' }
  }
  return {
    ok: true,
    draft,
    fingerprint: proposalFingerprint(draft),
    stage: confirmationStageFor(draft),
  }
}

/**
 * 从画布模型里提草案：只提 `tech_roles`（板 + 目标模块），业务流留空。
 *
 * 为什么 business_flows 留空：业务动作名、判断条件、结论都必须有人来写；
 * 从模块名自动生成一套"业务流程"就是替用户拍板，也正是 5.X 反复画成
 * 技术拓扑的根因。
 *
 * @param {object} options
 * @param {any} options.model 画布模型（declared/heuristic 都行）
 * @param {string} options.projectRoot
 * @param {string} [options.note]
 * @returns {any} 草案对象（未落盘）
 */
export function buildProposal({ model, projectRoot, note = '' }) {
  const boards = Array.isArray(model?.boards) ? model.boards : []
  const cards = Array.isArray(model?.cards) ? model.cards : []
  const techRoles = []
  for (const board of boards) {
    if (board.id === 'board:unlabeled' || board.id === 'board:unassigned') continue
    // 候选是「待确认」的代码符号，不是业务角色：绝不进草案（否则会被 apply 写进 target_arch）。
    if (board.kind === 'candidate') continue
    const modules = [...new Set(cards
      .filter(card => card.board === board.id && card.kind !== 'candidate' && nonEmpty(card.module))
      .map(card => card.module))]
    if (modules.length === 0) continue
    techRoles.push({
      id: String(board.roleId ?? board.id).replace(/^(role|actor):/, ''),
      name: board.title,
      target_modules: modules,
    })
  }
  return {
    version: '1',
    savedBy: 'ai',
    status: 'proposal',
    project: nonEmpty(projectRoot) ? resolve(projectRoot).split(/[/\\]/).pop() : '',
    basis: {
      mode: model?.mode ?? 'heuristic',
      boards: boards.filter(board => board.kind !== 'candidate').length,
      modules: cards.filter(card => card.kind !== 'candidate' && nonEmpty(card.module)).length,
      unannotated: model?.unannotated?.count ?? 0,
    },
    tech_roles: techRoles,
    // 不替人写主干与条件：这一步只能由人（或受约束模型初稿 + 人逐条确认）完成。
    business_flows: [],
    note: nonEmpty(note) ? note : '草案只提角色与目标模块；业务动作名、判断条件、结论需要人写。AI 不得自确认。',
  }
}

/**
 * 草案落盘：文件名由内容指纹决定（同内容同文件，不产生堆积）。
 * @param {object} options
 * @returns {{ ok: boolean, path: string, fingerprint: string, reason?: string }}
 */
export function writeProposal({ projectRoot, proposal, exists = existsSync, writeFile = writeFileSync }) {
  if (!isObject(proposal) || proposal.savedBy !== 'ai') {
    return { ok: false, path: '', fingerprint: '', reason: '草案必须是 savedBy=ai 的对象' }
  }
  const text = stableJson(proposal)
  const fingerprint = fingerprintOf(text)
  const dir = join(resolve(projectRoot), ...PROPOSAL_SEGMENTS)
  const path = join(dir, `target-arch-${fingerprint}.json`)
  try {
    mkdirSync(dir, { recursive: true })
    atomicWrite(path, text, { exists, writeFile })
  } catch (error) {
    return { ok: false, path, fingerprint, reason: `草案没写下去：${String(error?.message ?? error)}` }
  }
  return { ok: true, path, fingerprint }
}

/**
 * 应用一份**人确认过**的草案。
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {any} [options.proposal] 草案对象（与 proposalPath 二选一）
 * @param {string} [options.proposalPath] 草案文件路径（必须落在 `.proposals/` 内）
 * @param {string} options.confirmedBy 确认人（人，不是模型）
 * @param {{ id?: string, answeredBy?: string, approved?: boolean }} options.confirmation 确认门记录
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string) => string} [options.readFile]
 * @param {(path: string, text: string) => void} [options.writeFile]
 * @returns {{ ok: boolean, path?: string, roles?: number, flows?: number, reason?: string }}
 */
export function applyProposal({
  projectRoot, proposal, proposalPath, confirmedBy, confirmation,
  exists = existsSync, readFile = path => readFileSync(path, 'utf8'), writeFile = writeFileSync,
}) {
  const root = typeof projectRoot === 'string' && projectRoot.length > 0 ? resolve(projectRoot) : ''
  if (root.length === 0) return { ok: false, reason: '项目根缺失，无法写回目标架构' }

  // ① 确认门：没有人的确认，一律不写。
  if (!nonEmpty(confirmedBy)) {
    return { ok: false, reason: '缺少 confirmedBy：AI 不得自确认，写回必须由人确认' }
  }
  if (!isObject(confirmation) || !nonEmpty(confirmation.id) || !nonEmpty(confirmation.answeredBy)) {
    return { ok: false, reason: '缺少确认门记录（confirmation.id / answeredBy）：写回必须带可追溯的人工确认' }
  }
  if (confirmation.answeredBy !== confirmedBy) {
    return { ok: false, reason: `确认门记录的 answeredBy（${confirmation.answeredBy}）与 confirmedBy（${confirmedBy}）不一致` }
  }
  if (confirmation.approved !== true) {
    return { ok: false, reason: '确认门没有批准（approved !== true）：拒绝写回' }
  }

  // ② 草案来源：对象或文件，二者都必须明确是 AI 草案。
  //    同时算内容指纹与绑定了指纹的确认 stage：旧草案的确认不能替新草案开门。
  const loaded = loadProposal({ projectRoot: root, proposal, proposalPath, exists, readFile })
  if (!loaded.ok) return { ok: false, reason: loaded.reason }
  const draft = loaded.draft
  if (nonEmpty(confirmation.stage) && confirmation.stage !== loaded.stage) {
    return {
      ok: false,
      reason: `确认门记录 stage（${confirmation.stage}）与这份草案的指纹 stage（${loaded.stage}）不一致：旧确认不能用于新草案`,
    }
  }

  // ③ 现有目标架构：读不到就新建；读得到但坏了就拒绝（不覆盖人写的内容）。
  const archPath = join(root, ...TARGET_ARCH_SEGMENTS)
  let current = { version: '1', tech_roles: [], business_flows: [], constraints: [] }
  if (exists(archPath)) {
    try {
      current = JSON.parse(readFile(archPath))
    } catch (error) {
      return { ok: false, reason: `现有 target_arch.json 读不了，拒绝覆盖：${String(error?.message ?? error)}` }
    }
    const verdict = validateTargetArch(current)
    if (!verdict.ok) {
      return { ok: false, reason: `现有 target_arch.json 不合法，拒绝在此基础上写回：\n- ${verdict.errors.join('\n- ')}` }
    }
  }

  // ④ 合并：只动 tech_roles / business_flows，其它键原样保留。
  //    草案里的角色先逐条校验：非法条目必须报错，不能"静默丢掉坏的、留下好的"。
  const draftRoles = Array.isArray(draft.tech_roles) ? draft.tech_roles : []
  const roleProblems = []
  draftRoles.forEach((role, index) => {
    if (!isObject(role)) {
      roleProblems.push(`草案 tech_roles[${index}] 不是对象`)
      return
    }
    if (!nonEmpty(role.id)) roleProblems.push(`草案 tech_roles[${index}].id 必须是非空字符串`)
    if (!nonEmpty(role.name)) roleProblems.push(`草案 tech_roles[${index}].name 必须是非空字符串`)
    if (!Array.isArray(role.target_modules) || role.target_modules.length === 0
      || !role.target_modules.every(nonEmpty)) {
      roleProblems.push(`草案 tech_roles[${index}].target_modules 必须是非空字符串数组`)
    }
  })
  if (roleProblems.length > 0) {
    return { ok: false, reason: `草案不合法，拒绝写回：\n- ${roleProblems.join('\n- ')}` }
  }
  // 业务流同样逐条校验：按 id 合并会跳过坏条目，不先报错就等于静默丢掉人写的内容。
  const draftFlows = Array.isArray(draft.business_flows) ? draft.business_flows : []
  const flowProblems = []
  draftFlows.forEach((flow, index) => {
    if (!isObject(flow)) {
      flowProblems.push(`草案 business_flows[${index}] 不是对象`)
      return
    }
    if (!nonEmpty(flow.id)) flowProblems.push(`草案 business_flows[${index}].id 必须是非空字符串`)
    if (!nonEmpty(flow.name)) flowProblems.push(`草案 business_flows[${index}].name 必须是非空字符串`)
    if (!Array.isArray(flow.steps)) flowProblems.push(`草案 business_flows[${index}].steps 必须是数组`)
  })
  if (flowProblems.length > 0) {
    return { ok: false, reason: `草案不合法，拒绝写回：\n- ${flowProblems.join('\n- ')}` }
  }
  const merged = {
    ...current,
    tech_roles: Array.isArray(draft.tech_roles) && draft.tech_roles.length > 0
      ? mergeRoles(current.tech_roles, draft.tech_roles)
      : (current.tech_roles ?? []),
    // 业务流按 id 合并，不整份替换：草案只能补/改自己带来的那几条，
    // 不能把文件里人写的其它流程一次性抹掉（「整份替换」没有任何二次确认）。
    business_flows: Array.isArray(draft.business_flows) && draft.business_flows.length > 0
      ? mergeFlows(current.business_flows, draft.business_flows)
      : (current.business_flows ?? []),
    savedBy: 'human',
    annotation: {
      savedBy: 'human',
      confirmedBy,
      confirmationId: confirmation.id,
      source: 'coderef_canvas_annotate',
    },
  }
  const verdict = validateTargetArch(merged)
  if (!verdict.ok) {
    return { ok: false, reason: `写回后的目标架构不合法，拒绝落盘：\n- ${verdict.errors.join('\n- ')}` }
  }

  try {
    mkdirSync(dirname(archPath), { recursive: true })
    atomicWrite(archPath, stableJson(merged), { exists, writeFile })
  } catch (error) {
    return { ok: false, reason: `目标架构没写下去：${String(error?.message ?? error)}` }
  }
  return {
    ok: true,
    path: archPath,
    roles: merged.tech_roles.length,
    flows: merged.business_flows.length,
    confirmedBy,
    confirmationId: confirmation.id,
  }
}

/** 按 id 覆盖/追加角色；目标模块取并集（人不写会丢已确认的模块）。 */
function mergeRoles(current, incoming) {
  const byId = new Map()
  for (const role of Array.isArray(current) ? current : []) {
    if (isObject(role) && nonEmpty(role.id)) byId.set(role.id, { ...role })
  }
  for (const role of incoming) {
    if (!isObject(role) || !nonEmpty(role.id)) continue
    const existing = byId.get(role.id)
    if (existing === undefined) {
      byId.set(role.id, {
        id: role.id,
        name: role.name,
        target_modules: Array.isArray(role.target_modules) ? [...role.target_modules] : [],
      })
      continue
    }
    const modules = new Set([
      ...(Array.isArray(existing.target_modules) ? existing.target_modules : []),
      ...(Array.isArray(role.target_modules) ? role.target_modules : []),
    ])
    byId.set(role.id, {
      ...existing,
      ...(nonEmpty(role.name) ? { name: role.name } : {}),
      target_modules: [...modules],
    })
  }
  return [...byId.values()]
}

/**
 * 按 id 合并业务流：同 id 整条替换（流程是一个整体，步骤不逐条拼），
 * 新 id 追加；没出现在草案里的现有流程原样保留。
 */
function mergeFlows(current, incoming) {
  const byId = new Map()
  for (const flow of Array.isArray(current) ? current : []) {
    if (isObject(flow) && nonEmpty(flow.id)) byId.set(flow.id, flow)
  }
  for (const flow of incoming) {
    if (!isObject(flow) || !nonEmpty(flow.id)) continue
    byId.set(flow.id, flow)
  }
  return [...byId.values()]
}

/** 原子写：`.tmp` → rename，失败清理临时文件。 */
function atomicWrite(path, text, { exists, writeFile }) {
  if (exists(path)) {
    try {
      if (readFileSync(path, 'utf8') === text) return
    } catch {
      // 读不了就重写，不把读错误当成"已是最新"。
    }
  }
  const tmp = `${path}.tmp-${process.pid}`
  try {
    writeFile(tmp, text, 'utf8')
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 清理失败不掩盖原错误 */ }
    throw error
  }
}
