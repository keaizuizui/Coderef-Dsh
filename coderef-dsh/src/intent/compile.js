/**
 * Turn an IntentSet into the two runtime forms:
 *   - guards     — L0/L1 records that compiled to a decidable predicate
 *   - digest     — the compact text injected before each turn (semantic pre-activation)
 *
 * L2 records never reach `compileGuards`. They appear only in the digest, with
 * their skill hint, so an unformed question is never mistaken for a constraint.
 */
import { createHash } from 'node:crypto'

/**
 * @typedef {object} CompiledRule
 * @property {string} intentId
 * @property {string} tier
 * @property {string} title
 * @property {string} statement
 * @property {string | undefined} quote
 * @property {'forbid_paths' | 'forbid_imports'} kind
 * @property {readonly string[]} patterns
 * @property {readonly string[] | undefined} modules
 */

/**
 * @param {import('./load.js').IntentSet} set
 * @returns {CompiledRule[]}
 */
export function compileGuards(set) {
  /** @type {CompiledRule[]} */
  const rules = []
  for (const record of set.active) {
    if (record.tier === 'L2') continue
    const compiled = record.compiles_to
    if (!compiled) continue
    if (compiled.kind !== 'forbid_paths' && compiled.kind !== 'forbid_imports') continue
    rules.push({
      intentId: record.id,
      tier: record.tier,
      title: record.title,
      statement: record.statement,
      quote: record.provenance?.quote,
      kind: compiled.kind,
      patterns: compiled.patterns,
      modules: compiled.modules,
    })
  }
  return rules
}

/**
 * Rules that constrain *where* a write may land.
 * @param {import('./load.js').IntentSet} set
 * @returns {CompiledRule[]}
 */
export function pathRules(set) {
  return compileGuards(set).filter(rule => rule.kind === 'forbid_paths')
}

/**
 * Rules that constrain *what* a file may import.
 * @param {import('./load.js').IntentSet} set
 * @returns {CompiledRule[]}
 */
export function importRules(set) {
  return compileGuards(set).filter(rule => rule.kind === 'forbid_imports')
}

const TIER_LABEL = { L0: '决策', L1: '约束', L2: '课题' }

/**
 * Render the per-turn digest. Deliberately compact: it is injected every turn,
 * so every line has to earn its tokens.
 * @param {import('./load.js').IntentSet} set
 * @returns {string}
 */
export function renderDigest(set) {
  const lines = ['[coderef-dsh · 项目意图]']
  if (set.missing) {
    // 缺目录时只说「没有意图」等于把下一步藏起来：用户不知道该建在哪、该建什么。
    // 给一条能直接跑的命令，并说清它只建草案（不会替人确认约束）。
    lines.push(
      `未找到意图目录 ${set.dir}：当前没有任何已确认意图，不要假设存在约束。`
      + '要开始沉淀意图，先跑 `node scripts/intent-init.mjs`（只建 intent/.proposals/ 草案，不会生成 confirmed）。',
    )
    return lines.join('\n')
  }
  if (set.records.length === 0) {
    lines.push(
      `意图目录 ${set.dir} 为空：当前没有任何已确认意图。`
      + '可以先用 `node scripts/intent-init.mjs` 建一份课题草案，再由人补全并确认。',
    )
    return lines.join('\n')
  }

  for (const record of set.records) {
    if (record.status === 'retired') {
      lines.push(`${record.id} ${TIER_LABEL[record.tier]}【已退役·不再生效】${record.title}`)
      continue
    }
    // L2 不打 statement：课题只是一句还没定型的题目，把里面的事实性描述也注入，
    // 模型会把它当成已经查过的结论引用。标题 + 「未定型」+ skill 指路足够预热语义。
    let line = record.tier === 'L2'
      ? `${record.id} ${TIER_LABEL[record.tier]} ${record.title}`
      : `${record.id} ${TIER_LABEL[record.tier]} ${record.title} — ${record.statement}`
    if (record.tier === 'L2') {
      line += `（未定型，不得当作约束执行）→ skill: ${record.skill_hint}`
    } else if (record.compiles_to?.kind === 'verified_by') {
      line += `（验收：${record.compiles_to.check}）`
    }
    lines.push(line)
  }

  if (typeof set.proposals === 'number' && set.proposals > 0) {
    lines.push(`另外有 ${set.proposals} 条意图草案待人工确认（intent/.proposals/）——草案不是约束，不要据此改变行为。`)
  }
  lines.push('规则：写入命中 L0/L1 禁止面会被守卫直接拒绝，拒绝理由会指明意图 id；L2 只作语义预热，不作约束。')
  return lines.join('\n')
}

/**
 * Stable hash of the digest, used to skip re-injecting an unchanged one.
 * @param {string} digest
 * @returns {string}
 */
export function digestHash(digest) {
  return createHash('sha1').update(digest).digest('hex').slice(0, 12)
}
