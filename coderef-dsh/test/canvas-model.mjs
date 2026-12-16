/**
 * R2：五类实体的不变量。
 *
 * 这些断言就是"画布不许退化成技术拓扑"的保险丝：
 *   - 没 anchor 的 Action 不许标确证；
 *   - Handoff 没有真实边 → 构造函数直接拒绝（禁止悬空箭头）；
 *   - Judgment 的条件只能来自已记录状态；
 *   - Conclusion 必须带分级与证据；
 *   - checkModel 对悬空箭头 / 指向不存在画板的卡 / 重复 id 逐条判否。
 */
import assert from 'node:assert/strict'

import {
  GRADES, anchorOf, badgeFor, checkModel, gradeFor, makeAction, makeConclusion, makeHandoff,
  makeJudgment, moduleOfEvidence,
} from '../src/canvas/model.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# R2 model：实体构造与不变量')

check('1. evidence → 模块名；取不到就返回空串（不猜）', () => {
  assert.equal(moduleOfEvidence('method:core/flow_verify:FlowVerifier.verify'), 'core/flow_verify')
  assert.equal(moduleOfEvidence('module:core/report_console'), 'core/report_console')
  assert.equal(moduleOfEvidence(''), '')
  assert.equal(moduleOfEvidence(undefined), '')
})

check('2. anchor 解析出 file/line；没有 anchor 时徽标是「无代码落点」', () => {
  assert.deepEqual(anchorOf({ anchor: 'flow_verify.py#L312', title: 'verify' }), {
    file: 'flow_verify.py', line: 312, symbol: 'verify', raw: 'flow_verify.py#L312',
  })
  const card = makeAction({ id: 'a', board: 'b', action: '验流程', sub: '', module: '', node: null, status: 'ordered' })
  assert.equal(card.badge.tone, 'anchorless')
  assert.equal(card.status, null, '没有代码落点就不许保留 ordered 状态')
})

check('3. 四态 → 徽标 / 结论分级；未知状态是「不可评」而不是留空', () => {
  assert.equal(badgeFor('ordered').text, '路径内 · 确证')
  assert.equal(badgeFor('in_pipeline').text, '路径内 · 顺序未确证')
  assert.equal(badgeFor(null).text, '未跑路径')
  assert.equal(gradeFor('outside'), '妥协')
  assert.equal(gradeFor(undefined), '不可评')
  assert.deepEqual(GRADES, ['确证', '次优', '妥协', '放弃', '不可评'])
})

check('4. Handoff 没有真实边 / 没有调用例 → 构造即拒绝（禁止悬空箭头）', () => {
  assert.throws(() => makeHandoff({ from: 'a', to: 'b', label: '交证据', count: 0, sample: [] }), /没有真实边/)
  assert.throws(() => makeHandoff({ from: 'a', to: 'b', label: '交证据', count: 2, sample: [] }), /悬空箭头/)
  const ok = makeHandoff({ from: 'a', to: 'b', label: '交证据', count: 2, sample: ['x → y'], kind: 'handoff' })
  assert.equal(ok.kind, 'handoff')
  assert.equal(ok.resolved, true)
})

check('5. Judgment 的条件来源只能是 target_arch / kernel；留空或编造都拒绝', () => {
  assert.throws(() => makeJudgment({ id: 'j', board: 'b', question: '往哪走', condition: '', conditionSource: 'target_arch', outs: [] }), /条件不能留空/)
  assert.throws(() => makeJudgment({ id: 'j', board: 'b', question: '往哪走', condition: '如果用户想…', conditionSource: 'guess', outs: [] }), /条件来源非法/)
  const ok = makeJudgment({
    id: 'j', board: 'b', question: '往哪走', condition: '顺序推不出来', conditionSource: 'target_arch',
    outs: [{ conclusion: '去下一步', grade: '次优' }],
  })
  assert.equal(ok.outs[0].grade, '次优')
})

check('6. Conclusion 必须带合法的 grade 与 evidence', () => {
  assert.throws(() => makeConclusion({ id: 'c', board: 'b', text: '只能确证 1 步', grade: '看起来不错', evidence: 'x' }), /grade 非法/)
  assert.throws(() => makeConclusion({ id: 'c', board: 'b', text: '只能确证 1 步', grade: '次优', evidence: '' }), /缺少 evidence/)
  const ok = makeConclusion({ id: 'c', board: 'b', text: '只能确证 1 步', grade: '次优', evidence: 'flow_verify' })
  assert.equal(ok.grade, '次优')
})

check('7. checkModel：悬空箭头 / 卡片指向不存在的板 / 重复 id 全部判否', () => {
  const base = {
    boards: [{ id: 'b1', title: '板' }],
    cards: [{ id: 'c1', board: 'b1', kind: 'action', action: '做事', badge: { tone: 'none' } }],
    arrows: [],
    conflicts: [],
  }
  assert.equal(checkModel(base).ok, true)
  const dangling = checkModel({
    ...base,
    arrows: [{ id: 'a1', from: 'b1', to: 'ghost', count: 2, sample: ['x'] }],
  })
  assert.equal(dangling.ok, false)
  assert.match(dangling.errors.join('\n'), /终点画板不存在.*悬空箭头/)
  const misplaced = checkModel({ ...base, cards: [{ id: 'c1', board: 'ghost', kind: 'action', action: 'x' }] })
  assert.match(misplaced.errors.join('\n'), /指向不存在的画板/)
  const duplicated = checkModel({ ...base, cards: [...base.cards, ...base.cards] })
  assert.match(duplicated.errors.join('\n'), /卡片 id 重复/)
})

check('8. checkModel：Action 标了确证却没有 anchor → 判否', () => {
  const verdict = checkModel({
    boards: [{ id: 'b1', title: '板' }],
    cards: [{ id: 'c1', board: 'b1', kind: 'action', action: 'x', anchor: '', badge: { tone: 'ordered' } }],
    arrows: [],
  })
  assert.equal(verdict.ok, false)
  assert.match(verdict.errors.join('\n'), /没有代码锚点却标了「确证」/)
})

check('9. checkModel：冲突项必须写清 detail，不许静默丢', () => {
  const verdict = checkModel({
    boards: [{ id: 'b1', title: '板' }],
    cards: [],
    arrows: [],
    conflicts: [{ kind: 'declared-no-edge' }],
  })
  assert.match(verdict.errors.join('\n'), /冲突项缺少 detail/)
})

check('10. 空画布判否（拒绝把"没有板"当产物）', () => {
  assert.match(checkModel({ boards: [], cards: [], arrows: [] }).errors.join('\n'), /没有任何画板/)
})

console.log(`\n${passed} checks passed`)
