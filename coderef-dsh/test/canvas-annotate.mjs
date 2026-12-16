/**
 * R8：标注写回（草案 → 人确认 → target_arch）。
 *
 * 断言的重点是"AI 不能自己点头"：
 *   - 草案只能落在 .proposals/，savedBy=ai；
 *   - 没有 confirmedBy / 确认门记录 / approved → 一律拒绝；
 *   - 写回只动 tech_roles / business_flows，其它顶层键保留；
 *   - 写回结果必须过 target_arch 校验。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildProposal, applyProposal, writeProposal } from '../src/canvas/annotate.js'
import { gridLayout } from '../src/canvas/layout.js'
import { assembleModel } from '../src/canvas/merge.js'
import { createCanvasAnnotateTool } from '../src/tools/declarations/canvas-annotate.js'
import { fixtureFlowVerify, fixtureSemantics, fixtureTargetArch } from './helpers/canvas-fixture.mjs'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-canvas-annotate-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))

const model = gridLayout(assembleModel({
  mode: 'declared',
  arch: fixtureTargetArch(),
  semantics: fixtureSemantics(),
  flowVerify: fixtureFlowVerify(),
  replayInput: null,
  projectRoot: root,
}))

const proposal = buildProposal({ model, projectRoot: root })
const confirmation = { id: 'gate-1', answeredBy: '张三', approved: true }

console.log('\n# R8 annotate：草案 / 确认门 / 只写两个字段')

await check('1. 草案 savedBy=ai、business_flows 留空（不替人写业务流）', () => {
  assert.equal(proposal.savedBy, 'ai')
  assert.equal(proposal.status, 'proposal')
  assert.equal(proposal.business_flows.length, 0)
  assert.equal(proposal.tech_roles.length, 3)
  assert.deepEqual(proposal.tech_roles[0].target_modules, ['core/code_knowledge_graph', 'core/graph_closure'])
  assert.match(proposal.note, /业务动作名.*需要人写/)
})

await check('2. 草案落在 .coderef/canvas/.proposals/，同内容同文件', () => {
  const first = writeProposal({ projectRoot: root, proposal })
  assert.equal(first.ok, true)
  assert.match(first.path, /\.proposals[/\\]target-arch-[0-9a-f]+\.json$/)
  assert.equal(existsSync(first.path), true)
  const second = writeProposal({ projectRoot: root, proposal })
  assert.equal(second.path, first.path)
})

await check('3. 没有 confirmedBy → 拒绝（AI 不得自确认）', () => {
  const result = applyProposal({ projectRoot: root, proposal, confirmedBy: '', confirmation })
  assert.equal(result.ok, false)
  assert.match(result.reason, /confirmedBy/)
})

await check('4. 确认门记录缺失 / answeredBy 不一致 / 未批准 → 拒绝', () => {
  assert.match(applyProposal({ projectRoot: root, proposal, confirmedBy: '张三', confirmation: {} }).reason, /确认门记录/)
  assert.match(applyProposal({
    projectRoot: root, proposal, confirmedBy: '张三', confirmation: { ...confirmation, answeredBy: '李四' },
  }).reason, /不一致/)
  assert.match(applyProposal({
    projectRoot: root, proposal, confirmedBy: '张三', confirmation: { id: 'g', answeredBy: '张三', approved: false },
  }).reason, /approved/)
})

await check('5. 非 AI 草案 / 草案路径越界 → 拒绝', () => {
  assert.match(applyProposal({
    projectRoot: root, proposal: { ...proposal, savedBy: 'human' }, confirmedBy: '张三', confirmation,
  }).reason, /savedBy=ai/)
  assert.match(applyProposal({
    projectRoot: root, proposalPath: join(root, 'elsewhere.json'), confirmedBy: '张三', confirmation,
  }).reason, /不在 \.proposals\/ 内/)
})

await check('6. 人确认后写回：只动 tech_roles / business_flows，savedBy=human', () => {
  const archPath = join(root, '.coderef', 'target_arch.json')
  mkdirSync(join(root, '.coderef'), { recursive: true })
  const existing = { ...fixtureTargetArch(), custom: 'keep-me' }
  writeFileSync(archPath, JSON.stringify(existing, null, 2))
  const result = applyProposal({ projectRoot: root, proposal, confirmedBy: '张三', confirmation })
  assert.equal(result.ok, true, result.reason)
  const written = JSON.parse(readFileSync(archPath, 'utf8'))
  assert.equal(written.savedBy, 'human')
  assert.equal(written.annotation.confirmedBy, '张三')
  assert.equal(written.annotation.confirmationId, 'gate-1')
  assert.equal(written.custom, 'keep-me', '其它顶层键必须原样保留')
  assert.equal(written.business_flows[0].id, 'judge-flow', '人写的业务流不能被草案清空')
  assert.equal(written.tech_roles.length, 3)
})

await check('7. 写回结果不合法 → 拒绝落盘（不让坏架构进仓库）', () => {
  const bad = { ...proposal, tech_roles: [{ id: '', name: 'x', target_modules: 'not-array' }] }
  const result = applyProposal({ projectRoot: root, proposal: bad, confirmedBy: '张三', confirmation })
  assert.equal(result.ok, false)
  assert.match(result.reason, /不合法|缺少/)
})

await check('8. 工具入口：propose / apply 两个动作都能用，且拒绝无效 action', async () => {
  const toolRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-annotate-tool-'))
  process.on('exit', () => rmSync(toolRoot, { recursive: true, force: true }))
  mkdirSync(join(toolRoot, '.coderef', 'canvas'), { recursive: true })
  writeFileSync(join(toolRoot, '.coderef', 'target_arch.json'), JSON.stringify(fixtureTargetArch(), null, 2))
  writeFileSync(join(toolRoot, '.coderef', 'canvas', 'boards.json'), JSON.stringify(model, null, 2))
  const tool = createCanvasAnnotateTool({ projectRoot: () => toolRoot })

  const noModel = await createCanvasAnnotateTool({ projectRoot: () => mkdtempSync(join(tmpdir(), 'empty-')) })
    .execute({ action: 'propose' })
  assert.match(noModel.report, /还没有画布产物/)

  const made = await tool.execute({ action: 'propose' })
  assert.match(made.report, /草案已生成/)
  const match = made.report.match(/(\/[^\s]+target-arch-[0-9a-f]+\.json)/)
  assert.ok(match, `报告里应带草案路径：${made.report}`)

  const applied = await tool.execute({
    action: 'apply',
    proposal_path: match[1],
    confirmed_by: '张三',
    confirmation_id: 'gate-2',
    confirmation_approved: true,
  })
  assert.match(applied.report, /目标架构已写回/)
  assert.match(applied.report, /savedBy=human/)

  const unknown = await tool.execute({ action: 'delete' })
  assert.match(unknown.report, /action 必须是 propose \/ apply/)
})

console.log(`\n${passed} checks passed`)
