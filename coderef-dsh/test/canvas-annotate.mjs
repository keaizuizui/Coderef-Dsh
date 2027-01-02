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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildProposal, applyProposal, writeProposal } from '../src/canvas/annotate.js'
import { gridLayout } from '../src/canvas/layout.js'
import { assembleModel } from '../src/canvas/merge.js'
import { createCanvasConfirmGuard } from '../src/guards/canvas-confirm.js'
import { createConfirmationGate } from '../src/skill/confirmation.js'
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

await check('7b. 候选板不进草案：待确认动作永远不会被 apply 写进 target_arch', () => {
  const withCandidates = gridLayout(assembleModel({
    mode: 'heuristic',
    arch: null,
    semantics: fixtureSemantics(),
    flowVerify: null,
    replayInput: null,
    projectRoot: root,
    candidates: [{
      id: 'candidate:func:app/main:run_job', symbol: 'run_job', action: 'run_job',
      module: 'app/main', anchor: 'app/main.py#L15', doc: '', entry: 'main', depth: 1, order: 2,
    }],
    candidateMeta: { ok: true, entries: [{ name: 'main' }], reason: '', stats: { skipped: 0 } },
  }))
  const draft = buildProposal({ model: withCandidates, projectRoot: root })
  assert.equal(draft.tech_roles.some(role => role.name.includes('候选')), false)
  assert.equal(draft.tech_roles.some(role => role.target_modules.includes('app/main')), false)
  const withoutCandidates = gridLayout(assembleModel({
    mode: 'heuristic', arch: null, semantics: fixtureSemantics(), flowVerify: null,
    replayInput: null, projectRoot: root,
  }))
  assert.equal(
    draft.basis.modules,
    buildProposal({ model: withoutCandidates, projectRoot: root }).basis.modules,
    '候选符号不能被算成已标注模块',
  )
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
  // 草案路径按目录实际落盘文件取（报告里的路径在 Windows 是反斜杠，不靠正则猜）。
  const proposalFiles = readdirSync(join(toolRoot, '.coderef', 'canvas', '.proposals'))
    .filter(name => /^target-arch-[0-9a-f]+\.json$/.test(name))
  assert.equal(proposalFiles.length, 1, `应恰好一份草案：${made.report}`)
  const proposalPath = join(toolRoot, '.coderef', 'canvas', '.proposals', proposalFiles[0])
  assert.equal(made.report.includes(proposalPath), true, `报告里应带草案路径：${made.report}`)
  const match = [null, proposalPath]

  // apply 只收 confirmation_id：模型自填确认人/批准不算数。
  const selfSigned = await tool.execute({
    action: 'apply',
    proposal_path: match[1],
    confirmed_by: '张三',
    confirmation_id: 'gate-2',
    confirmation_approved: true,
  }, { agent: { session: { id: 's-canvas' } } })
  assert.match(selfSigned.report, /确认门没有接上/)

  const unknown = await tool.execute({ action: 'delete' })
  assert.match(unknown.report, /action 必须是 propose \/ template \/ ask \/ apply/)
})

/** 造一套真实确认门：人侧来源只从 askTimed 记录进 answeredBy。 */
async function gateWith(selected, session = 's-canvas', stage = 'canvas-annotate') {
  const log = { info() {}, warn() {}, debug() {}, error() {} }
  const ctx = {
    logger: log,
    effect() {},
    userQuestions: {
      async askTimed(payload) {
        const question = payload?.questions?.[0]
        return { answers: [{ id: question?.id, selected }], answeredBy: '张三' }
      },
    },
  }
  const gate = createConfirmationGate({ ctx, log, roles: {} })
  const record = await gate.request({
    sessionId: session,
    stage,
    title: '画布标注写回',
    summary: '草案已生成，等待确认',
    timeoutMs: 1000,
  })
  return { gate, record }
}

/** 从 propose 报告里取草案路径（Windows 盘符路径与 POSIX 路径都认）/ 确认 stage（stage 绑定草案指纹）。 */
const proposalPathOf = report => report.match(/([A-Za-z]:[\\/][^\s]+target-arch-[0-9a-f]+\.json|[\\/][^\s]+target-arch-[0-9a-f]+\.json)/)?.[1]
const stageOf = report => report.match(/确认 stage：(\S+)/)?.[1]

await check('9. 自填 confirmed_by / approved 必须被拒：apply 只认确认门记录', async () => {
  const toolRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-annotate-apply-'))
  process.on('exit', () => rmSync(toolRoot, { recursive: true, force: true }))
  mkdirSync(join(toolRoot, '.coderef', 'canvas'), { recursive: true })
  const archPath = join(toolRoot, '.coderef', 'target_arch.json')
  writeFileSync(archPath, JSON.stringify(fixtureTargetArch(), null, 2))
  writeFileSync(join(toolRoot, '.coderef', 'canvas', 'boards.json'), JSON.stringify(model, null, 2))

  const proposer = createCanvasAnnotateTool({ projectRoot: () => toolRoot })
  const proposed = await proposer.execute({ action: 'propose' })
  const proposalPath = proposalPathOf(proposed.report)
  assert.ok(proposalPath)
  const stage = stageOf(proposed.report)
  assert.match(stage, /^canvas-annotate:[0-9a-f]{16}$/)

  // 真人确认必须发生在「这份草案的指纹 stage」上。
  const human = await gateWith(['确认继续'], 's-canvas', stage)
  const tool = createCanvasAnnotateTool({ projectRoot: () => toolRoot, confirmation: human.gate })

  // ① 只填 confirmed_by + confirmation_approved（没有确认门记录 id）→ 拒
  const noId = await tool.execute({
    action: 'apply',
    proposal_path: proposalPath,
    confirmed_by: '张三',
    confirmation_approved: true,
  }, { agent: { session: { id: 's-canvas' } } })
  assert.match(noId.report, /confirmation_id/)
  assert.equal(JSON.parse(readFileSync(archPath, 'utf8')).annotation, undefined, '被拒时不得写 annotation')

  // ② 拼一个自造 id（或旧格式常量 stage）→ 与草案指纹 stage 不一致，拒
  const forgedId = await tool.execute({
    action: 'apply',
    proposal_path: proposalPath,
    confirmation_id: 'canvas-annotate',
    confirmed_by: '张三',
    confirmation_approved: true,
  }, { agent: { session: { id: 's-canvas' } } })
  assert.match(forgedId.report, /不一致/)
  assert.match(forgedId.report, /旧确认不能用于新草案/)
  assert.equal(JSON.parse(readFileSync(archPath, 'utf8')).annotation, undefined)

  // ③ 记录存在但不属于本会话 → 拒
  const otherSession = await tool.execute({
    action: 'apply',
    proposal_path: proposalPath,
    confirmation_id: stage,
  }, { agent: { session: { id: 's-other' } } })
  assert.match(otherSession.report, /未获确认/)

  // ④ 跳过 ≠ 确认 → 拒
  const skipped = await gateWith(['跳过'], 's-skip', stage)
  const skipTool = createCanvasAnnotateTool({ projectRoot: () => toolRoot, confirmation: skipped.gate })
  const afterSkip = await skipTool.execute({
    action: 'apply',
    proposal_path: proposalPath,
    confirmation_id: stage,
  }, { agent: { session: { id: 's-skip' } } })
  assert.match(afterSkip.report, /跳过了这道门/)
  assert.equal(JSON.parse(readFileSync(archPath, 'utf8')).annotation, undefined)

  // ⑤ 真人确认过 → 写回，确认人来自确认门记录（不是模型参数）
  const applied = await tool.execute({
    action: 'apply',
    proposal_path: proposalPath,
    confirmation_id: stage,
    // 故意填另一名字：必须被忽略，不能盖过确认门记录里的 answeredBy。
    confirmed_by: '冒名者',
  }, { agent: { session: { id: 's-canvas' } } })
  assert.match(applied.report, /目标架构已写回/)
  assert.match(applied.report, /确认人：张三/)
  const written = JSON.parse(readFileSync(archPath, 'utf8'))
  assert.equal(written.annotation.confirmedBy, '张三', '确认人只来自确认门记录')
  assert.equal(written.annotation.confirmationId, stage)
})

await check('10. 旧确认绑在旧草案上：拿它写新草案必须被拒', async () => {
  const toolRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-annotate-stale-'))
  process.on('exit', () => rmSync(toolRoot, { recursive: true, force: true }))
  mkdirSync(join(toolRoot, '.coderef', 'canvas'), { recursive: true })
  const archPath = join(toolRoot, '.coderef', 'target_arch.json')
  writeFileSync(archPath, JSON.stringify(fixtureTargetArch(), null, 2))
  const boardsPath = join(toolRoot, '.coderef', 'canvas', 'boards.json')
  writeFileSync(boardsPath, JSON.stringify(model, null, 2))

  const proposer = createCanvasAnnotateTool({ projectRoot: () => toolRoot })
  const first = await proposer.execute({ action: 'propose' })
  const firstPath = proposalPathOf(first.report)
  const firstStage = stageOf(first.report)
  assert.ok(firstPath && firstStage)

  // 人确认的是「第一份草案」。确认人记录所在的 gate 只认这个 stage。
  const human = await gateWith(['确认继续'], 's-stale', firstStage)
  const tool = createCanvasAnnotateTool({ projectRoot: () => toolRoot, confirmation: human.gate })

  // 改了画布数据 → 草案内容变 → 指纹 stage 跟着变。
  const changed = JSON.parse(JSON.stringify(model))
  const anchor = changed.cards.find(card => card.board !== 'board:unlabeled' && card.board !== 'board:unassigned' && card.module)
  assert.ok(anchor, '夹具里应有带模块的已标注卡')
  changed.cards.push({ ...anchor, id: 'card:changed', module: 'core/changed_module' })
  writeFileSync(boardsPath, JSON.stringify(changed, null, 2))

  const second = await proposer.execute({ action: 'propose' })
  const secondPath = proposalPathOf(second.report)
  const secondStage = stageOf(second.report)
  assert.ok(secondPath && secondStage)
  assert.notEqual(secondPath, firstPath, '草案内容变了，落盘名（指纹）应不同')
  assert.notEqual(secondStage, firstStage, '草案指纹变了，确认 stage 也必须不同')

  // 拿旧确认写新草案 → 拒，且不得落 any annotation。
  const stale = await tool.execute({
    action: 'apply',
    proposal_path: secondPath,
    confirmation_id: firstStage,
  }, { agent: { session: { id: 's-stale' } } })
  assert.match(stale.report, /不一致/)
  assert.match(stale.report, /旧确认不能用于新草案/)
  assert.equal(JSON.parse(readFileSync(archPath, 'utf8')).annotation, undefined, '旧确认不得写新草案')

  // 新 stage 没被问过，也不放行。
  const unasked = await tool.execute({
    action: 'apply',
    proposal_path: secondPath,
    confirmation_id: secondStage,
  }, { agent: { session: { id: 's-stale' } } })
  assert.match(unasked.report, /未获确认/)
  assert.equal(JSON.parse(readFileSync(archPath, 'utf8')).annotation, undefined)

  // 对新草案重新过门后，才能写回。
  await human.gate.request({
    sessionId: 's-stale',
    stage: secondStage,
    title: '画布标注写回（新草案）',
    summary: '草案已更新，等待确认',
    timeoutMs: 1000,
  })
  const fresh = await tool.execute({
    action: 'apply',
    proposal_path: secondPath,
    confirmation_id: secondStage,
  }, { agent: { session: { id: 's-stale' } } })
  assert.match(fresh.report, /目标架构已写回/)
  assert.equal(JSON.parse(readFileSync(archPath, 'utf8')).annotation.confirmationId, secondStage)
})

await check('11b. ask：确认门真的问了人，拿到 id 才能 apply；没有提问通道/跳过都拿不到', async () => {
  const toolRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-annotate-ask-'))
  process.on('exit', () => rmSync(toolRoot, { recursive: true, force: true }))
  mkdirSync(join(toolRoot, '.coderef', 'canvas'), { recursive: true })
  writeFileSync(join(toolRoot, '.coderef', 'canvas', 'boards.json'), JSON.stringify(model, null, 2))

  const asked = []
  const gate = createConfirmationGate({
    ctx: {
      logger: { info() {}, warn() {}, debug() {}, error() {} },
      effect() {},
      userQuestions: {
        async askTimed(payload) {
          asked.push(payload)
          const question = payload?.questions?.[0]
          return { answers: [{ id: question?.id, selected: ['确认继续'] }], answeredBy: '张三' }
        },
      },
    },
    roles: {},
  })
  const tool = createCanvasAnnotateTool({ projectRoot: () => toolRoot, confirmation: gate })
  const exec = { agent: { session: { id: 's-ask' } } }

  const proposed = await tool.execute({ action: 'propose' }, exec)
  const proposalPath = proposalPathOf(proposed.report)
  const stage = stageOf(proposed.report)
  assert.ok(proposalPath && stage)

  const askedResult = await tool.execute({ action: 'ask', proposal_path: proposalPath }, exec)
  assert.match(askedResult.report, /确认门已记录人的确认/)
  assert.match(askedResult.report, new RegExp(`confirmation_id：${stage}`))
  assert.equal(asked.length, 1, 'ask 必须真的走一次 askTimed')
  assert.ok(
    asked[0].questions[0].options.some(option => option.label === '确认继续'),
    '三选一里必须有「确认继续」（另外两个是调整/跳过）',
  )
  assert.match(asked[0].questions[0].question, /target-arch-[0-9a-f]+\.json/, '交付物必须是草案文件路径')

  const applied = await tool.execute({ action: 'apply', proposal_path: proposalPath, confirmation_id: stage }, exec)
  assert.match(applied.report, /目标架构已写回/)

  // 没有 ctx.userQuestions：ask 如实失败，拿不到 id，也不许落 savedBy=human。
  const noChannelRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-annotate-nochannel-'))
  process.on('exit', () => rmSync(noChannelRoot, { recursive: true, force: true }))
  mkdirSync(join(noChannelRoot, '.coderef', 'canvas'), { recursive: true })
  writeFileSync(join(noChannelRoot, '.coderef', 'canvas', 'boards.json'), JSON.stringify(model, null, 2))
  const noChannel = createCanvasAnnotateTool({
    projectRoot: () => noChannelRoot,
    confirmation: createConfirmationGate({ ctx: { logger: { warn() {} }, effect() {} }, roles: {} }),
  })
  const noChannelExec = { agent: { session: { id: 's-ask' } } }
  const noChannelProposal = await noChannel.execute({ action: 'propose' }, noChannelExec)
  const noChannelAsk = await noChannel.execute({
    action: 'ask', proposal_path: proposalPathOf(noChannelProposal.report),
  }, noChannelExec)
  assert.match(noChannelAsk.report, /state=unavailable/)
  assert.equal(
    existsSync(join(noChannelRoot, '.coderef', 'target_arch.json')),
    false,
    '没有确认就不得写 target_arch',
  )

  // 人跳过：ask 不产出可用的 confirmation_id。
  const skipGate = createConfirmationGate({
    ctx: {
      logger: { warn() {} }, effect() {},
      userQuestions: {
        async askTimed(payload) {
          const question = payload?.questions?.[0]
          return { answers: [{ id: question?.id, selected: ['跳过'] }], answeredBy: '张三' }
        },
      },
    },
    roles: {},
  })
  const skipTool = createCanvasAnnotateTool({ projectRoot: () => toolRoot, confirmation: skipGate })
  const skipped = await skipTool.execute({ action: 'ask', proposal_path: proposalPath }, { agent: { session: { id: 's-skip-ask' } } })
  assert.match(skipped.report, /state=skipped/)
  assert.doesNotMatch(skipped.report, /confirmation_id：/)
})

await check('11. 角色闸：AI 调 action=apply 被拒，人放行；propose 不拦', () => {
  const asAgent = () => 'agent'
  const asHuman = () => 'human'
  const withRoles = () => true
  const call = (args, role) => ({
    name: 'coderef_canvas_annotate',
    arguments: args,
    agent: { session: { id: 's1' }, role },
  })

  const agentGuard = createCanvasConfirmGuard({ mappedRoleFor: asAgent, hasRoleSystem: withRoles })
  const denial = agentGuard(call({ action: 'apply', confirmation_id: 'canvas-annotate' }, 'agent'))
  assert.equal(typeof denial, 'string')
  assert.match(denial, /必须由你（人）决定/)
  assert.match(denial, /savedBy=human/)

  const humanGuard = createCanvasConfirmGuard({ mappedRoleFor: asHuman, hasRoleSystem: withRoles })
  assert.equal(humanGuard(call({ action: 'apply', confirmation_id: 'x' }, 'human')), undefined)
  // propose 只出草案，不拦。
  assert.equal(agentGuard(call({ action: 'propose' })), undefined)
  // 别的工具完全不归它管。
  assert.equal(agentGuard({ name: 'coderef_gov_transition', arguments: { action: 'apply' } }), undefined)
  // 没配角色体系：review 下不生效，strict 下拒绝。
  const noRoles = createCanvasConfirmGuard({ mappedRoleFor: () => null, hasRoleSystem: () => false })
  assert.equal(noRoles(call({ action: 'apply' })), undefined)
  const strict = createCanvasConfirmGuard({
    mappedRoleFor: () => null, hasRoleSystem: () => false, forbidSelfSign: true,
  })
  assert.match(String(strict(call({ action: 'apply' }))), /strict/)
})

console.log(`\n${passed} checks passed`)
