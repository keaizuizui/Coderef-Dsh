/**
 * R3：双模式合并（L1 target_arch + L2 semantics + L3 flow_verify）。
 *
 * 断言的是"三层各自说话、冲突并列"：
 *   - declared：板 = tech_roles，卡 = 业务动作名（不是模块名）；
 *   - heuristic：没有 target_arch 时板/卡退化为 actor/模块，并明写"启发式"；
 *   - 人声明了交接但代码里没有边 → 进 conflicts，不画箭头；
 *   - 未标注模块计数必须进 unannotated 与 notes，不隐藏。
 */
import assert from 'node:assert/strict'

import { assembleModel, statusByModule } from '../src/canvas/merge.js'
import { checkModel } from '../src/canvas/model.js'
import {
  fixtureFlowVerify, fixtureSemantics, fixtureTargetArch, withBranch,
} from './helpers/canvas-fixture.mjs'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const semantics = fixtureSemantics()

function declared(overrides = {}) {
  return assembleModel({
    mode: 'declared',
    arch: overrides.arch ?? withBranch(fixtureTargetArch()),
    semantics,
    flowVerify: 'flowVerify' in overrides ? overrides.flowVerify : fixtureFlowVerify(),
    replayInput: 'replayInput' in overrides
      ? overrides.replayInput
      : { entry: 'flow_verify.FlowVerifier.verify', steps: ['analyze_project', 'verify_flow', 'render_console'] },
    projectRoot: '/tmp/fixture-project',
    semanticsPath: '.coderef/business_semantics.json',
    semanticsSource: 'file',
    ...overrides.extra,
  })
}

console.log('\n# R3 merge：declared / heuristic / 冲突并列')

check('1. declared：板 = 技术角色（人写的），卡 = 业务动作名', () => {
  const model = declared()
  const titles = model.boards.map(board => board.title)
  assert.deepEqual(titles, ['记住这个项目', '判定这个项目', '讲给人听', '未标注'])
  const actions = model.cards.filter(card => card.kind === 'action').map(card => card.action)
  assert.deepEqual(actions, ['建调用图谱', '验流程在不在链上', '把判定讲成人话'])
  assert.equal(model.mode, 'declared')
  assert.equal(model.boards.find(board => board.id === 'role:judge').labeled, true)
})

check('2. declared：每张业务动作卡都带真实 anchor（来自 semantics 节点）', () => {
  const model = declared()
  const judge = model.cards.find(card => card.action === '验流程在不在链上')
  assert.equal(judge.module, 'core/flow_verify')
  assert.equal(judge.anchor, 'flow_verify.py#L312')
  assert.equal(judge.badge.tone, 'in_pipeline')
  assert.match(judge.sub, /判定一个项目/)
})

check('3. declared：未标注模块单独成板并计数，不混进业务板', () => {
  const model = declared()
  assert.equal(model.unannotated.count, 2)
  assert.equal(model.unannotated.total, 8)
  const unlabeled = model.boards.find(board => board.id === 'board:unlabeled')
  assert.match(unlabeled.note, /2 个真实模块/)
  assert.ok(model.notes.some(note => note.includes('2 个真实模块没有业务标注')))
  const summary = model.cards.find(card => card.id === 'card:unlabeled-summary')
  assert.equal(summary.action, '2 个模块没标注')
})

check('4. declared：人写交接 = 实线，且带业务文字；没写的是虚线「未标注交接」', () => {
  const model = declared()
  const memoryToJudge = model.arrows.find(arrow => arrow.from === 'role:memory' && arrow.to === 'role:judge')
  assert.equal(memoryToJudge.label, '交证据')
  assert.equal(memoryToJudge.kind, 'handoff')
  assert.equal(memoryToJudge.count, 2)
  const judgeToDeliver = model.arrows.find(arrow => arrow.from === 'role:judge' && arrow.to === 'role:deliver')
  assert.equal(judgeToDeliver.label, '交结论')
  assert.equal(judgeToDeliver.kind, 'handoff')
})

check('5. 人说要交接但代码里没有边 → conflicts，不画悬空箭头', () => {
  const model = declared()
  assert.equal(model.arrows.some(arrow => arrow.from === 'role:deliver' && arrow.to === 'role:judge'), false)
  const conflict = model.conflicts.find(item => item.kind === 'declared-no-edge')
  assert.ok(conflict, '必须把「声明了但没找到证据」并列写出来')
  assert.match(conflict.detail, /人说要交接/)
  assert.equal(model.arrows.every(arrow => arrow.count > 0 && arrow.sample.length > 0), true)
})

check('6. 分支 → 判断卡：条件来自 target_arch 原文，出口分级来自四态', () => {
  const model = declared()
  const judgeCard = model.cards.find(card => card.kind === 'judgment')
  assert.ok(judgeCard)
  assert.equal(judgeCard.condition, '顺序推不出来')
  assert.equal(judgeCard.conditionSource, 'target_arch')
  assert.equal(judgeCard.outs[0].grade, '妥协', '目标步骤 outside → 妥协')
})

check('7. 分支没写条件 → 进 conflicts，不生成判断卡（不替人编条件）', () => {
  const arch = fixtureTargetArch()
  arch.business_flows[0].steps[1].branches = [{ to: 's3', type: 'if', condition: '' }]
  const model = declared({ arch })
  assert.equal(model.cards.some(card => card.kind === 'judgment'), false)
  assert.ok(model.conflicts.some(item => item.kind === 'branch-no-condition'))
})

check('8. 结论卡：由 flow_verify 事实直接得出，带分级与证据', () => {
  const model = declared()
  const conclusion = model.cards.find(card => card.kind === 'conclusion')
  assert.equal(conclusion.text, '这条链只能确证 1 步')
  assert.equal(conclusion.grade, '次优')
  assert.match(conclusion.evidence, /flow_verify/)
  assert.equal(model.replay.steps.length, 3)
  assert.deepEqual(model.replay.counts, { ordered: 1, in_pipeline: 1, outside: 1 })
  assert.equal(model.replay.unresolved, 0)
})

check('9. 回放没跑：卡片一律「未跑路径」，不写「正常」', () => {
  const model = declared({ flowVerify: null, replayInput: undefined })
  assert.equal(model.replay, null)
  assert.equal(model.cards.find(card => card.action === '验流程在不在链上').badge.text, '未跑路径')
  assert.ok(model.notes.some(note => note.includes('没有跑回放')))
})

check('10. heuristic：没有 L1 时板来自 actor，卡是模块名，并明写「不是业务方确认」', () => {
  const model = assembleModel({
    mode: 'heuristic',
    arch: null,
    semantics,
    flowVerify: fixtureFlowVerify(),
    replayInput: null,
    projectRoot: '/tmp/fixture-project',
  })
  assert.equal(model.mode, 'heuristic')
  assert.equal(model.boards.filter(board => board.kind === 'actor').length, 3)
  assert.ok(model.notes.some(note => note.includes('板来自启发式')))
  assert.equal(model.source.annotation.by, 'none')
  const card = model.cards.find(item => item.module === 'core/flow_verify')
  assert.equal(card.action, 'flow verify', '启发式只能用模块名，不冒充业务动作')
})

check('11. 模型整体过不变量检查（悬空箭头/无锚点确证都不存在）', () => {
  const verdict = checkModel(declared())
  assert.deepEqual(verdict.errors, [])
})

check('12. 状态索引：同一模块多状态时按四态优先级取最实的一个', () => {
  const map = statusByModule({
    steps: [
      { status: 'in_pipeline', evidence: 'method:core/flow_verify:a' },
      { status: 'ordered', evidence: 'method:core/flow_verify:b' },
    ],
  })
  assert.equal(map.get('core/flow_verify').has('ordered'), true)
  assert.equal(map.get('core/flow_verify').has('in_pipeline'), true)
})

console.log(`\n${passed} checks passed`)
