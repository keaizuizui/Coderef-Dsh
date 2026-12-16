/**
 * 行为型 eval：按「测什么」分类的模型能力评分，用**录制轨迹**回放，不联网。
 *
 * 背景（Harrison Chase《How we build evals for Deep Agents》）：
 *   - 每个 eval 都是一股压力，所以 eval 要少而准；
 *   - 分类按「测什么」（file_operations / retrieval / tool_use / memory /
 *     conversation / summarization / unit_tests），不是按「从哪来」；
 *   - SDK 单元/集成测试与「模型能力 eval」分开：任何模型都能过的前者没有信号；
 *   - 指标：Correctness 优先，随后 step ratio / tool call ratio / latency ratio /
 *     solve rate，基线是「理想轨迹」。
 *
 * 这里的纪律（本仓口径）：
 *   1. **不调模型**：只对录制下来的轨迹做确定性计分，可复跑、零成本、不漂移；
 *   2. **算不出就不可算**：没有理想轨迹、分母为 0 一律 null + 原因，不写 0；
 *   3. **比值不做褒贬**：小于 1 是常态（比理想更省），不裁剪也不奖励；
 *   4. **轨迹与契约测试分开跑**：`test/eval-behavior.mjs` 是唯一入口，
 *      不进 `test/*.mjs` 的契约断言口径。
 *
 * 只用 `node:` 内置。
 */
import { readFileSync } from 'node:fs'

/** 按「测什么」分类（原样采用 Chase 的分类法）。 */
export const EVAL_CATEGORIES = Object.freeze([
  'file_operations',
  'retrieval',
  'tool_use',
  'memory',
  'conversation',
  'summarization',
  'unit_tests',
])

/**
 * 轨迹里的一步（一次工具调用）。
 * @typedef {{ tool: string, ok?: boolean }} TrajectoryStep
 * @typedef {{
 *   task: string,
 *   category?: string,
 *   model?: string,
 *   solved?: boolean,
 *   turns?: number,
 *   latencyMs?: number,
 *   steps: TrajectoryStep[],
 * }} Trajectory
 */

/**
 * 计分用的比值。分母 0 / 缺数据一律 null，并给原因。
 * @param {{ actual?: number, ideal?: number, name: string }} input
 * @returns {{ actual: number|null, ideal: number|null, ratio: number|null, reason?: string }}
 */
export function ratioOf({ actual, ideal, name }) {
  const a = Number(actual)
  const i = Number(ideal)
  const hasActual = Number.isFinite(a)
  const hasIdeal = Number.isFinite(i) && i > 0
  if (!hasActual) {
    return { actual: null, ideal: hasIdeal ? i : null, ratio: null, reason: `${name}：轨迹缺失，不可算` }
  }
  if (!hasIdeal) {
    return { actual: a, ideal: null, ratio: null, reason: `${name}：没有理想基线（分母为 0 或缺基线），不可算` }
  }
  return { actual: a, ideal: i, ratio: a / i }
}

/**
 * 轨迹序列比对：实际调用是否落在理想序列的允许范围内。
 *
 * 理想序列里的 `optional` 项可以缺席；实际序列里多出来的项记 extra。
 * 顺序按「理想序列的子序列」判定（允许跳过 optional，不允许倒序）。
 *
 * @param {{ actual: TrajectoryStep[], ideal: TrajectoryStep[] }} input
 * @returns {{ ok: boolean, missing: string[], extra: string[], surplus: Array<{ tool: string, extra: number }>, orderBroken: boolean }}
 */
export function compareSequence({ actual, ideal }) {
  const actualTools = (Array.isArray(actual) ? actual : []).map(step => String(step?.tool ?? ''))
  const idealSteps = (Array.isArray(ideal) ? ideal : []).map(step => ({
    tool: String(step?.tool ?? ''),
    optional: step?.optional === true,
  }))
  const missing = []
  // 按次数消耗：理想里 query→edit，实际里 edit 出现过也要算「query 之后没有 edit」。
  /** @type {Map<string, number>} */
  const available = new Map()
  for (const tool of actualTools) available.set(tool, (available.get(tool) ?? 0) + 1)
  for (const step of idealSteps) {
    if (step.optional) continue
    const left = available.get(step.tool) ?? 0
    if (left > 0) available.set(step.tool, left - 1)
    else missing.push(step.tool)
  }

  const idealTools = new Set(idealSteps.map(step => step.tool))
  const extra = [...new Set(actualTools.filter(tool => !idealTools.has(tool)))]

  // 重复调用也是绕路：理想轨迹里 bash 一次、实际三次，就不是「同一件事」。
  /** @type {Map<string, number>} */
  const idealCount = new Map()
  for (const tool of actualTools) idealCount.set(tool, (idealCount.get(tool) ?? 0) + 1)
  for (const step of idealSteps) {
    const remaining = idealCount.get(step.tool) ?? 0
    if (remaining > 0) idealCount.set(step.tool, remaining - 1)
  }
  const surplus = [...idealCount.entries()]
    .filter(([, extraCount]) => extraCount > 0)
    .map(([tool, extraCount]) => ({ tool, extra: extraCount }))

  // 顺序：必做步骤在**实际序列里的首次出现位置**必须递增。
  // 少了必做步骤时顺序已经无意义，所以只在 missing 为空时判。
  const firstIndex = new Map()
  for (const [index, tool] of actualTools.entries()) {
    if (!firstIndex.has(tool)) firstIndex.set(tool, index)
  }
  let orderBroken = false
  if (missing.length === 0) {
    let last = -1
    for (const step of idealSteps) {
      if (step.optional) continue
      const index = firstIndex.get(step.tool)
      if (index === undefined) continue
      if (index < last) {
        orderBroken = true
        break
      }
      last = index
    }
  }

  return { ok: missing.length === 0 && extra.length === 0 && surplus.length === 0 && !orderBroken, missing, extra, surplus, orderBroken }
}

/**
 * 给一条轨迹打分。
 *
 * @param {{ actual: Trajectory, ideal?: Trajectory }} input
 * @returns {{
 *   task: string,
 *   category: string,
 *   model: string,
 *   solved: boolean | null,
 *   steps: ReturnType<typeof ratioOf>,
 *   toolCalls: ReturnType<typeof ratioOf>,
 *   latency: ReturnType<typeof ratioOf>,
 *   sequence: ReturnType<typeof compareSequence> | null,
 *   verdict: 'within-budget'|'detour'|'incomplete'|'incomparable',
 * }}
 */
export function scoreTrajectory({ actual, ideal } = {}) {
  const run = actual ?? {}
  const base = ideal ?? null
  const actualSteps = Array.isArray(run.steps) ? run.steps.length : null
  const idealSteps = base === null ? null : (Array.isArray(base.steps) ? base.steps.length : null)
  const actualTurns = Number(run.turns)
  const idealTurns = base === null ? null : Number(base.turns)

  const steps = ratioOf({ actual: actualTurns, ideal: idealTurns, name: 'step ratio（回合数 / 理想回合数）' })
  const toolCalls = ratioOf({ actual: actualSteps, ideal: idealSteps, name: 'tool call ratio（工具调用数 / 理想调用数）' })
  const latency = ratioOf({ actual: run.latencyMs, ideal: base?.latencyMs, name: 'latency ratio（时延 / 理想时延）' })

  const sequence = base === null ? null : compareSequence({ actual: run.steps, ideal: base.steps })
  const solved = typeof run.solved === 'boolean' ? run.solved : null

  /** @type {'within-budget'|'detour'|'incomplete'|'incomparable'} */
  let verdict = 'incomparable'
  if (base !== null) {
    if (solved === false) verdict = 'incomplete'
    else if (sequence !== null && sequence.ok) verdict = 'within-budget'
    else verdict = 'detour'
  }

  return {
    task: String(run.task ?? base?.task ?? '(未命名任务)'),
    category: String(run.category ?? base?.category ?? 'unknown'),
    model: String(run.model ?? 'unknown'),
    solved,
    steps,
    toolCalls,
    latency,
    sequence,
    verdict,
  }
}

/**
 * 聚合一套轨迹（按行为分类）。solve rate 只用「有 solved 标记」的任务做分母，
 * 分母 0 记 null；各类比值按任务等权平均，缺值的任务不进分子也不进分母。
 *
 * @param {Array<{ actual: Trajectory, ideal?: Trajectory }>} cases
 * @returns {{
 *   tasks: number,
 *   byCategory: Record<string, { tasks: number, solved: number|null, solveRate: number|null }>,
 *   solveRate: number|null,
 *   stepRatio: number|null,
 *   toolCallRatio: number|null,
 *   latencyRatio: number|null,
 *   scored: Array<ReturnType<typeof scoreTrajectory>>,
 * }}
 */
export function scoreSuite(cases) {
  const scored = (Array.isArray(cases) ? cases : []).map(scoreTrajectory)
  const mean = key => {
    const values = scored
      .map(item => item[key]?.ratio)
      .filter(value => typeof value === 'number' && Number.isFinite(value))
    if (values.length === 0) return null
    return values.reduce((sum, value) => sum + value, 0) / values.length
  }

  const judged = scored.filter(item => item.solved !== null)
  const solveRate = judged.length === 0
    ? null
    : judged.filter(item => item.solved === true).length / judged.length

  /** @type {Record<string, { tasks: number, solved: number|null, solveRate: number|null }>} */
  const byCategory = {}
  for (const item of scored) {
    const bucket = byCategory[item.category] ?? { tasks: 0, solved: null, solveRate: null, judged: 0 }
    bucket.tasks += 1
    if (item.solved !== null) {
      bucket.judged += 1
      bucket.solved = (bucket.solved ?? 0) + (item.solved === true ? 1 : 0)
    }
    byCategory[item.category] = bucket
  }
  for (const bucket of Object.values(byCategory)) {
    bucket.solveRate = bucket.judged === 0 ? null : bucket.solved / bucket.judged
    delete bucket.judged
  }

  return {
    tasks: scored.length,
    byCategory,
    solveRate,
    stepRatio: mean('steps'),
    toolCallRatio: mean('toolCalls'),
    latencyRatio: mean('latency'),
    scored,
  }
}

/**
 * 人读记分卡。缺数据的指标写「不可算」，不写 0 或「良好」。
 * @param {ReturnType<typeof scoreSuite>} suite
 * @returns {string}
 */
export function renderScorecard(suite) {
  const pct = value => (value === null ? '不可算' : `${Math.round(value * 100)}%`)
  const ratio = value => (value === null ? '不可算' : value.toFixed(2))
  const lines = [
    `【行为 eval 记分卡】${suite.tasks} 条录制轨迹（确定性回放，不是模型测量）`,
    `- solve rate：${pct(suite.solveRate)}`,
    `- step ratio：${ratio(suite.stepRatio)}（1.00 = 与理想轨迹同回合数）`,
    `- tool call ratio：${ratio(suite.toolCallRatio)}（1.00 = 与理想轨迹同调用数）`,
    `- latency ratio：${ratio(suite.latencyRatio)}`,
  ]
  const categories = Object.entries(suite.byCategory).sort((a, b) => a[0].localeCompare(b[0]))
  for (const [category, bucket] of categories) {
    lines.push(`  · ${category}：${bucket.tasks} 条，solve rate ${pct(bucket.solveRate)}`)
  }
  const detours = suite.scored.filter(item => item.verdict === 'detour')
  if (detours.length > 0) {
    lines.push(`- 绕路 ${detours.length} 条：${detours.map(item => item.task).join('、')}`)
  }
  return lines.join('\n')
}

/**
 * 读一个录制文件（JSON）。坏文件不抛，返回 ok:false + 原因。
 * @param {string} file
 * @returns {{ ok: true, data: any } | { ok: false, reason: string }}
 */
export function readRecording(file) {
  try {
    return { ok: true, data: JSON.parse(readFileSync(file, 'utf8')) }
  } catch (error) {
    return { ok: false, reason: `录制读取失败 ${file}：${String(error?.message ?? error)}` }
  }
}
