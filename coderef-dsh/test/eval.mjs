/**
 * 阶段十三 M5：`coderef_eval` 的语义评估声明测试。
 *
 * 内核是 LLM-as-judge：分数是另一个 AI 的判断，不是测量值。本文件证明
 * 工具面没有把它伪装成客观判据：
 *   1. description 与 render 每一条分支都带「语义评估非确定性」标注；
 *   2. running（后台化的空答案）被断言拒绝，不会冒充一次评估结论；
 *   3. verdict 与 score / threshold / hard_failed 自相矛盾的答案被挡掉。
 *
 * 零新依赖：node: 内置模块 + 假 backend，返回体抄自 core/output_evaluator.py。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import {
  assertEvalResult,
  createEvalToolDefinition,
  EVAL_DISCLAIMER,
  EVAL_METRICS,
  evalToolSpec,
  normalizeMetric,
  normalizeText,
  shapeEval,
} from '../src/tools/declarations/eval.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

/** core/output_evaluator.py 多指标 PASS 的真实返回体。 */
const EVAL_PASS = {
  status: 'completed',
  metric: ['answer_relevancy', 'faithfulness'],
  score: 0.82,
  avg_score: 0.82,
  threshold: 0.7,
  verdict: 'PASS',
  hard_failed: false,
  metrics: {
    answer_relevancy: { status: 'ok', score: 0.85, reason: '高度相关' },
    faithfulness: { status: 'ok', score: 0.79, reason: '陈述有据' },
  },
  note: 'AI 判断，非确定性事实；语义评分仅软门禁',
  tool: 'coderef_eval',
  project_path: '/project',
}

const EXEC = { agent: { session: { id: 'human-1' } } }

function tool(answer, options = {}) {
  const calls = []
  const backend = {
    available: true,
    async call(name, args, opts) {
      calls.push({ name, args, opts })
      if (options.throws) throw options.throws
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
  const built = createKernelTool(evalToolSpec({ backend, projectRoot: '/project', ...options.spec }))
  return { ...built, calls }
}

console.log('\n# 声明：name / kernelTool / 非确定性描述')
const spec = evalToolSpec({})
const definition = createEvalToolDefinition({})

await check('name 与 kernelTool 都是 coderef_eval', () => {
  assert.equal(spec.name, 'coderef_eval')
  assert.equal(spec.kernelTool, 'coderef_eval')
  assert.equal(definition.name, 'coderef_eval')
})
await check('description 首句范围内写清「语义评估，不是确定性结论」', () => {
  assert.match(spec.description, /语义评估，不是确定性结论/)
  assert.match(definition.description, /语义评估，不是确定性结论/)
  assert.match(spec.description, /不是客观判据/)
})
await check('指标枚举与内核 VALID_METRICS 同源', () => {
  assert.deepEqual([...EVAL_METRICS], ['answer_relevancy', 'faithfulness', 'hallucination', 'coherence'])
  assert.deepEqual(spec.parameters.properties.metric.items.enum, [...EVAL_METRICS])
})

console.log('\n# buildArgs：强制同步，避免 running 冒充结论')
await check('buildArgs 映射参数且 background=false', () => {
  const mapped = spec.buildArgs({
    action: 'score',
    metric: ['faithfulness', 'coherence'],
    text: ['产出 A', '产出 B'],
    context: '源材料',
    threshold: 0.8,
  }, { projectRoot: () => '/project' })
  assert.deepEqual(mapped, {
    project_path: '/project',
    action: 'score',
    metric: ['faithfulness', 'coherence'],
    text: ['产出 A', '产出 B'],
    background: false,
    context: '源材料',
    threshold: 0.8,
  })
})
await check('default action=assert，缺省 threshold/context 不下发空值', () => {
  const mapped = spec.buildArgs({ metric: 'coherence', text: '一段文本' }, { projectRoot: '/project' })
  assert.deepEqual(mapped, {
    project_path: '/project',
    action: 'assert',
    metric: 'coherence',
    text: '一段文本',
    background: false,
  })
})
await check('非法/缺失 metric 与 text 直接拒绝，不让内核错误冒充成功', () => {
  assert.throws(() => normalizeMetric('not_a_metric'), /未知指标/)
  assert.throws(() => normalizeMetric([]), /metric 必须/)
  assert.throws(() => normalizeText('', 'assert'), /text 不能为空/)
  assert.throws(() => normalizeText(['a', 'b'], 'assert'), /action=assert/)
  assert.throws(() => spec.buildArgs({ metric: 'coherence' }, { projectRoot: '/project' }), /text/)
  assert.throws(() => spec.buildArgs({ text: 'x' }, { projectRoot: '/project' }), /metric/)
})

console.log('\n# 断言：running 不是结论，分数与 verdict 必须自洽')
await check('assert 接受真实 PASS 返回体', () => {
  const verdict = assertEvalResult(EVAL_PASS)
  assert.equal(verdict.ok, true, verdict.reason)
  assert.match(verdict.summary, /AI 判断，非确定性/)
})
await check('assert 拒绝 running 当结论', () => {
  const verdict = assertEvalResult({ status: 'running', task_id: 't-9' })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /running 只是中间状态，不是语义评估结论/)
})
await check('工厂路径下 running 也到不了模型（强制 background=false 也挡不住伪造回包）', async () => {
  const { call, calls } = tool({ status: 'running', task_id: 't-9' })
  const outcome = await call({ metric: 'coherence', text: 'x' }, EXEC)
  assert.equal(outcome.isError, true)
  assert.equal(calls[0].args.background, false)
  assert.match(outcome.content[0].text, /running 只是中间状态，不是语义评估结论/)
})
await check('低分 PASS 被拒（分数被当成客观判据的典型形态）', () => {
  const verdict = assertEvalResult({ ...EVAL_PASS, score: 0.2, avg_score: 0.2 })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /自相矛盾/)
})
await check('硬指标挂掉却 PASS 被拒（一票否决不能被平均分稀释）', () => {
  const verdict = assertEvalResult({ ...EVAL_PASS, hard_failed: true })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /自相矛盾/)
})
await check('高分 FAIL 且没有硬指标否决也被拒', () => {
  const verdict = assertEvalResult({ ...EVAL_PASS, verdict: 'FAIL' })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /自相矛盾/)
})
await check('缺 verdict / score / threshold 都判为未通过', () => {
  for (const key of ['verdict', 'score', 'threshold']) {
    const broken = { ...EVAL_PASS }
    delete broken[key]
    assert.equal(assertEvalResult(broken).ok, false, key)
  }
})
await check('SKIP 是诚实边界：通过断言但明确「未执行」', () => {
  const verdict = assertEvalResult({ status: 'SKIP', verdict: 'SKIP', reason: 'LLM API key 未配置（硬阻断，不降级编造）' })
  assert.equal(verdict.ok, true)
  assert.match(verdict.summary, /SKIP.*未配置/)
})
await check('内核 error 回包是诚实的失败，不是一次评估', () => {
  const verdict = assertEvalResult({ status: 'error', error: '未知指标 x' })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /内核返回错误：未知指标 x/)
  assert.match(verdict.reason, /内核返回原文：.*未知指标 x/)
})

console.log('\n# 渲染：每一条分支都带「语义评估非确定性」标注')
await check('工厂渲染的 PASS 输出带非确定性标注', async () => {
  const { call } = tool(EVAL_PASS)
  const outcome = await call({ metric: 'answer_relevancy', text: '一段产出物' }, EXEC)
  assert.equal(outcome.isError, false)
  const text = outcome.content[0].text
  assert.match(text, /语义评估，不是确定性结论|语义评估非确定性/)
  assert.match(text, /语义评估非确定性结论：分数仅为 AI 判断，不是客观判据/)
  assert.match(text, /verdict=PASS/)
  assert.match(text, /0\.82 \/ 阈值 0\.7/)
})
await check('渲染不把分数说成客观判据或确定性依据', () => {
  const text = shapeEval(EVAL_PASS)
  assert.doesNotMatch(text, /客观证据/)
  assert.match(text, /不能作为确定性依据/)
  assert.match(text, /确定性核验请用 coderef_verify_findings/)
})
await check('error / SKIP / running / 非对象 四条分支都带标注', () => {
  for (const result of [
    { status: 'error', error: '未知指标 x' },
    { status: 'SKIP', verdict: 'SKIP', reason: '缺 API key' },
    { status: 'running', task_id: 't-1' },
    null,
  ]) {
    const text = shapeEval(result)
    assert.match(text, /语义评估非确定性/, JSON.stringify(result))
    assert.match(text, /不是客观判据/, JSON.stringify(result))
  }
})
await check('硬指标一票否决在渲染里说清', () => {
  const text = shapeEval({ ...EVAL_PASS, hard_failed: true, verdict: 'FAIL', score: 0.4 })
  assert.match(text, /硬指标挂掉，一票否决/)
})
await check('降级的指标被披露，不被静默排除', () => {
  const text = shapeEval({ ...EVAL_PASS, degraded_metrics: ['coherence'] })
  assert.match(text, /降级的指标：coherence/)
})

console.log(`\n${passed} checks passed\n`)
