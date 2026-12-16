/**
 * T8：分支流文本（主干 ↓ / 旁支 ├── / 结论分级 / 合法出口）。
 *
 * 这不是画布，是 `<pre>` 里的纯文本；重点在"条件不许凭空造"：
 * 状态派生的旁支只用四态，人写的条件单独一节原样列出。
 */
import assert from 'node:assert/strict'

import { branchText, declaredBranches } from '../src/canvas/branch-text.js'
import { gridLayout } from '../src/canvas/layout.js'
import { assembleModel } from '../src/canvas/merge.js'
import { fixtureFlowVerify, fixtureSemantics, fixtureTargetArch, withBranch } from './helpers/canvas-fixture.mjs'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const base = {
  mode: 'declared',
  arch: withBranch(fixtureTargetArch()),
  semantics: fixtureSemantics(),
  flowVerify: fixtureFlowVerify(),
  replayInput: { entry: 'flow_verify.FlowVerifier.verify', steps: ['analyze_project', 'verify_flow', 'render_console'] },
  projectRoot: '/tmp/fixture',
}
const model = gridLayout(assembleModel(base))
const text = branchText(model, { title: '业务流：判定一个项目' })

console.log('\n# T8 branch-text：主干 / 旁支 / 分级 / 出口')

check('1. 标题带真实入口，不写"入口未知"当已知', () => {
  assert.match(text, /^业务流：判定一个项目（真实入口：FlowVerifier\.verify \(flow_verify\.py:312\)）/)
})

check('2. 主干逐步 ↓，旁支用 ├── 条件? → 结论（带分级）', () => {
  assert.match(text, /第 1 步 analyze_project {2}✔ 确证/)
  assert.match(text, /├── 顺序也能推出来\? → 主干继续（已确证）/)
  assert.match(text, /↓/)
  assert.match(text, /├── 顺序推不出来\? → 旁支结论：只能确证「在链上」，不能确证「按序」（次优）/)
  assert.match(text, /├── 顺序推不出来\? → 旁支结论：要运行时打点或人工确认（妥协）/)
})

check('3. 结论说清"只证明覆盖、没证明按序"', () => {
  assert.match(text, /结论：这条链只证明了「覆盖」，没有证明「按序执行」。/)
})

check('4. 出口是合法终点，不是失败', () => {
  assert.match(text, /出口（合法终点，不是失败）/)
  assert.match(text, /维持「在管线」结论/)
})

check('5. 人写的条件单独一节原样列出（不合并进状态派生旁支）', () => {
  assert.match(text, /人写的条件分支（target_arch\.business_flows\[\]\.steps\[\]\.branches，不是代码推断）/)
  assert.match(text, /├── 顺序推不出来\? → 去「把判定讲成人话」/)
})

check('6. 没跑回放 → 返回 null（页面负责说"这次没有跑路径"）', () => {
  const noReplay = assembleModel({ ...base, flowVerify: null, replayInput: null })
  assert.equal(branchText(noReplay), null)
  assert.equal(branchText({ replay: { steps: [] } }), null)
})

check('7. 条件为空的人写分支被跳过，不生成"如果…"', () => {
  const arch = fixtureTargetArch()
  arch.business_flows[0].steps[1].branches = [{ to: 's3', type: 'if', condition: '' }]
  assert.deepEqual(declaredBranches(arch.business_flows[0]), [])
  const out = branchText(gridLayout(assembleModel({ ...base, arch })))
  assert.doesNotMatch(out, /如果/)
  assert.doesNotMatch(out, /人写的条件分支/)
})

check('8. 连续同状态折叠成一段，计数不丢', () => {
  const flow = fixtureFlowVerify()
  flow.steps = [
    flow.steps[0],
    { keyword: 'b', status: 'in_pipeline', reason: '', node: '', evidence: 'method:core/flow_verify:b' },
    { keyword: 'c', status: 'in_pipeline', reason: '', node: '', evidence: 'module:core/report_console' },
    { keyword: 'd', status: 'in_pipeline', reason: '', node: '', evidence: 'module:core/canvas_engine' },
  ]
  const out = branchText(gridLayout(assembleModel({ ...base, flowVerify: flow })))
  assert.match(out, /第 2–4 步（3 步：b … d）/)
})

console.log(`\n${passed} checks passed`)
