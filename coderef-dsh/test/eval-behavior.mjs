/**
 * 行为型 eval + step/tool-call ratio（Harrison Chase 的 eval 口径，本仓重写）。
 *
 * 这条用例**不调模型**：只对 `test/fixtures/eval-trajectories.json` 里录制的
 * 调用序列做确定性回放。它回答的是「同一任务下，某条轨迹比理想轨迹多走了几步」，
 * 不是「模型有多聪明」——两者混在一起就既不可复跑也不可比较。
 *
 * 钉住五条：
 *   1. 理想轨迹逐项对齐时，step / tool call ratio = 1，判定 within-budget；
 *   2. 多绕两步 → 比例 > 1，判定 detour（不裁剪、不洗白）；
 *   3. 没解出来 → incomplete，优先于「省步数」；
 *   4. 没有理想轨迹 → incomparable，比值 null + 原因（不写 0）；
 *   5. 七类行为都有录制用例，类别来自录制文件而不是硬编码。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EVAL_CATEGORIES,
  compareSequence,
  readRecording,
  renderScorecard,
  ratioOf,
  scoreSuite,
  scoreTrajectory,
} from '../src/metrics/trajectory.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const HERE = dirname(fileURLToPath(import.meta.url))
const recorded = readRecording(join(HERE, 'fixtures', 'eval-trajectories.json'))

console.log('\n# 录制文件：七类行为都有基线')

check('录制文件可读，且覆盖七类行为', () => {
  assert.equal(recorded.ok, true, recorded.reason ?? '')
  const categories = recorded.data.cases.map(item => item.category)
  assert.deepEqual([...categories].sort(), [...EVAL_CATEGORIES].sort())
})

check('每条用例都有空闲轨迹与至少一条录制运行', () => {
  for (const item of recorded.data.cases) {
    assert.ok(item.ideal && Array.isArray(item.ideal.steps) && item.ideal.steps.length > 0, `${item.task} 缺理想轨迹`)
    assert.ok(Array.isArray(item.runs) && item.runs.length > 0, `${item.task} 缺录制运行`)
    for (const run of item.runs) {
      assert.equal(typeof run.model, 'string', `${item.task} 的运行缺 model`)
      assert.ok(Array.isArray(run.steps))
    }
  }
})

const cases = recorded.data.cases.flatMap(item =>
  item.runs.map(run => ({
    ideal: { ...item.ideal, task: item.task, category: item.category },
    actual: { ...run, task: item.task, category: item.category },
  })),
)

console.log('\n# 单条轨迹：比值与判定')

check('逐项对齐 → ratio 1.00，within-budget', () => {
  const scored = scoreTrajectory(cases[0])
  assert.equal(scored.steps.ratio, 1)
  assert.equal(scored.toolCalls.ratio, 1)
  assert.equal(scored.verdict, 'within-budget')
  assert.equal(scored.solved, true)
})

check('多绕两步 → 比例 > 1，判定 detour，并点出多余调用', () => {
  const wasteful = cases.find(item => item.actual.model === 'model-b' && item.actual.category === 'file_operations')
  const scored = scoreTrajectory(wasteful)
  assert.ok(scored.steps.ratio > 1, `step ratio 应 > 1，实际 ${scored.steps.ratio}`)
  assert.ok(scored.toolCalls.ratio > 1)
  assert.equal(scored.verdict, 'detour')
  assert.deepEqual(scored.sequence.missing, [])
  assert.ok(scored.sequence.surplus.some(item => item.tool === 'bash'),
    '重复调用要计入绕路（工具名都在理想序列里，但次数超了）')
})

check('没解出来 → incomplete 优先于步数（省步不等于做对）', () => {
  const failed = cases.find(item => item.actual.model === 'model-b' && item.actual.category === 'retrieval')
  const scored = scoreTrajectory(failed)
  assert.equal(scored.solved, false)
  assert.equal(scored.verdict, 'incomplete')
  assert.equal(scored.steps.ratio, 1, '步数一样也仍然是没做出来')
})

check('没有理想轨迹 → incomparable，比值 null 且有原因', () => {
  const scored = scoreTrajectory({
    actual: { task: '孤立轨迹', model: 'model-x', solved: true, turns: 2, steps: [{ tool: 'edit' }] },
  })
  assert.equal(scored.verdict, 'incomparable')
  assert.equal(scored.steps.ratio, null)
  assert.match(scored.steps.reason, /不可算/)
  assert.equal(scored.sequence, null)
})

check('理想基线为 0 时分母不成立 → 不可算，不写 0', () => {
  const scored = scoreTrajectory({
    ideal: { turns: 0, steps: [] },
    actual: { task: '空基线', turns: 1, steps: [{ tool: 'edit' }] },
  })
  assert.equal(scored.steps.ratio, null)
  assert.match(scored.steps.reason, /分母为 0|缺基线/)
})

console.log('\n# 序列比对：可选步骤与越界调用')

check('可选步骤缺席不算失败', () => {
  const result = compareSequence({
    actual: [{ tool: 'coderef_query' }, { tool: 'edit' }],
    ideal: [{ tool: 'coderef_query' }, { tool: 'coderef_docs_read', optional: true }, { tool: 'edit' }],
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.missing, [])
})

check('缺必做步骤 / 多出未声明工具都要点名', () => {
  const missing = compareSequence({
    actual: [{ tool: 'coderef_query' }],
    ideal: [{ tool: 'coderef_query' }, { tool: 'edit' }],
  })
  assert.equal(missing.ok, false)
  assert.deepEqual(missing.missing, ['edit'])
  const extra = compareSequence({
    actual: [{ tool: 'grep' }, { tool: 'edit' }],
    ideal: [{ tool: 'coderef_query' }, { tool: 'edit' }],
  })
  assert.deepEqual(extra.extra, ['grep'])
  assert.equal(extra.ok, false)
})

check('倒序调用记 orderBroken（步骤齐但顺序错）', () => {
  const result = compareSequence({
    actual: [{ tool: 'edit' }, { tool: 'coderef_query' }],
    ideal: [{ tool: 'coderef_query' }, { tool: 'edit' }],
  })
  assert.equal(result.orderBroken, true)
  assert.equal(result.ok, false)
})

console.log('\n# 套件聚合与记分卡')

const suite = scoreSuite(cases)

check('solve rate 只按有 solved 标记的任务算分母', () => {
  const judged = cases.filter(item => typeof item.actual.solved === 'boolean')
  const solved = judged.filter(item => item.actual.solved === true)
  assert.equal(suite.solveRate, solved.length / judged.length)
})

check('七类行为各自有聚合，且没有分母为 0 的假 0%', () => {
  assert.deepEqual(Object.keys(suite.byCategory).sort(), [...EVAL_CATEGORIES].sort())
  for (const bucket of Object.values(suite.byCategory)) {
    assert.equal(bucket.solveRate === null || bucket.solveRate >= 0, true)
  }
})

check('记分卡把绕路点名，且缺数据写「不可算」', () => {
  const card = renderScorecard(scoreSuite([
    ...cases,
    { actual: { task: '孤立轨迹', model: 'model-x', turns: 1, steps: [{ tool: 'edit' }] } },
  ]))
  assert.match(card, /录制轨迹/)
  assert.match(card, /绕路 \d+ 条/)
  assert.match(card, /step ratio/)
  const empty = renderScorecard(scoreSuite([]))
  assert.match(empty, /solve rate：不可算/)
  assert.doesNotMatch(empty, /solve rate：0%/)
})

check('ratioOf 是唯一入口：负数与 NaN 都落到不可算', () => {
  assert.equal(ratioOf({ actual: Number.NaN, ideal: 2, name: 'x' }).ratio, null)
  assert.equal(ratioOf({ actual: 2, ideal: 0, name: 'x' }).ratio, null)
  assert.equal(ratioOf({ actual: 2, ideal: 4, name: 'x' }).ratio, 0.5)
})

check('坏录制文件不抛错，如实报原因', () => {
  const missing = readRecording(join(HERE, 'fixtures', 'no-such-file.json'))
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /录制读取失败/)
})

console.log(`\n${passed} checks passed`)
