/**
 * issue #35：无 target_arch 时业务画布不得退化成「模块名平铺」的正常画布。
 *
 * 场景：17 个混合源码模块（含 skills/.../assets/templates/playwright-*、*.test.ts、
 * 测试/文档/示例/fixtures、名为 data / client 的模块），无 target_arch、0 回放、0 候选。
 *
 * 断言：
 *   1. heuristic 且 0 候选 / 0 箭头 / 无回放 → 拒绝生成（不写 boards.html），
 *      给出明确原因与下一步（先定义 target_arch / 跑回放 / 建候选）；
 *   2. 有真实关系（箭头/候选/回放）时仍出启发式诊断页，但必须带
 *      「草稿 · 不可用」横幅与 draft/usable 元数据；测试/模板资产不进入 user_ui 等业务板；
 *      卡片不把原始模块名当业务动作（标「未确认动作」）；无回放时回放/分支流按钮禁用；
 *   3. 有 target_arch 的正式流程不回归；工具断言不会把未标注草稿的启发式画布当正常。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { gridLayout } from '../src/canvas/layout.js'
import { assembleModel } from '../src/canvas/merge.js'
import { hasAmbiguousBasename, isNonBusinessModule } from '../src/canvas/model.js'
import { generateBoard } from '../src/canvas/pipeline.js'
import { renderBoardPage } from '../src/canvas/render.js'
import {
  assertCanvasBoard, canvasBoardToolSpec, renderCanvasBoard,
} from '../src/tools/declarations/canvas-board.js'
import { createKernelTool } from '../src/tools/factory.js'
import { makeFakeBackend, makeFakeGraphQuery, makeFixtureProject } from './helpers/canvas-fixture.mjs'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const leftovers = []
process.on('exit', () => {
  for (const dir of leftovers) rmSync(dir, { recursive: true, force: true })
})
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'coderef-heuristic-draft-'))
  leftovers.push(root)
  return root
}

/** 17 个混合源码模块（actor 故意按旧内核的坏启发式标注，验证管线仍能兜住）。 */
const MIXED_MODULES = [
  // 10 个资产 / 模板 / 测试 / 文档 / 示例 / fixtures
  'dsh-traeskill/skills/build-web-data-visualization/pack/assets/templates/playwright-pdf-starter/src/index.ts',
  'dsh-traeskill/skills/build-web-data-visualization/pack/assets/templates/playwright-pdf-starter/tests/smoke.spec.ts',
  'dsh-traeskill/skills/ui-kit/assets/templates/playwright-visual-regression-starter/visual.test.ts',
  'tools/playwright-starters.test.ts',
  'tools/playwright-visual-regression-starter/index.ts',
  'docs/guide/getting-started.ts',
  'tests/integration/flow.test.ts',
  'src/__tests__/button.test.tsx',
  'fixtures/sample-data.ts',
  'examples/demo-app/main.ts',
  // 2 个通用名模块：不能仅凭 basename 进数据存储 / 用户界面
  'dsh-opencode-dashboard/data',
  'dsh-skill-center/client',
  // 5 个真实业务模块
  'apps/dashboard/web/pages/overview.ts',
  'services/order-service/index.ts',
  'services/payment-service/charge.ts',
  'storage/order_repository.ts',
  'utils/format.ts',
]
const EXCLUDED = MIXED_MODULES.slice(0, 10)
const AMBIGUOUS = ['dsh-opencode-dashboard/data', 'dsh-skill-center/client']
const LEGIT = MIXED_MODULES.slice(12)

function mixedSemantics(edges = []) {
  const actors = ['user_ui', 'user_ui', 'user_ui', 'user_ui', 'user_ui', 'user_ui', 'user_ui', 'user_ui', 'user_ui', 'user_ui',
    'storage', 'user_ui',
    'user_ui', 'core_logic', 'payment', 'storage', 'infra']
  return {
    stages: [{ id: 'execute', name: '执行' }, { id: 'unlabeled', name: '未归类阶段' }],
    actors: [
      { id: 'user_ui', name: '用户界面' },
      { id: 'core_logic', name: '业务执行' },
      { id: 'payment', name: '支付结算' },
      { id: 'storage', name: '数据存储' },
      { id: 'infra', name: '基础设施' },
      { id: 'unlabeled', name: '未归类' },
    ],
    nodes: MIXED_MODULES.map((module, index) => ({
      module,
      title: module.split('/').pop(),
      actor: actors[index],
      stage: 'execute',
      anchor: `${module}#L1`,
      value_node: false,
    })),
    edges,
    summary: {},
    unknowns: [],
  }
}

function writeSemantics(root, semantics) {
  mkdirSync(join(root, '.coderef'), { recursive: true })
  writeFileSync(join(root, '.coderef', 'business_semantics.json'), `${JSON.stringify(semantics)}\n`, 'utf8')
}

const draftHtmlChecks = html => {
  assert.match(html, /【草稿 · 不可用】/)
  assert.match(html, /不是正式业务画布/)
  assert.match(html, /这个项目还没有业务定义/)
  assert.match(html, /toggleFlow\.disabled = !hasReplay/)
  assert.match(html, /路径回放（不可用）/)
}

console.log('\n# issue #35：启发式业务画布不得伪装正常（拒绝 / 草稿标注 / 资产排除）')

await check('1. 路径判定：测试/模板/资产/文档/示例均属非业务；data/client 是通用 basename', () => {
  for (const module of EXCLUDED) assert.equal(isNonBusinessModule(module), true, module)
  for (const module of LEGIT) assert.equal(isNonBusinessModule(module), false, module)
  assert.equal(isNonBusinessModule('dsh-opencode-dashboard/data'), false)
  assert.equal(isNonBusinessModule('dsh-skill-center/client'), false)
  assert.equal(hasAmbiguousBasename('dsh-opencode-dashboard/data'), true)
  assert.equal(hasAmbiguousBasename('dsh-skill-center/client'), true)
  assert.equal(hasAmbiguousBasename('services/order-service/index.ts'), false)
  assert.equal(isNonBusinessModule('apps/dashboard/web/pages/overview.test.ts'), true)
  assert.equal(isNonBusinessModule('tools/playwright.config.ts'), true)
})

await check('2. 17 模块 / 无 target_arch / 0 回放 / 0 候选 → 拒绝生成，不写 boards.html，并给原因与下一步', async () => {
  const root = tempRoot()
  writeSemantics(root, mixedSemantics([]))
  const before = makeFakeBackend()
  const result = await generateBoard({ projectRoot: root, backend: before, args: {} })
  assert.equal(result.ok, false)
  assert.equal(result.status, 'failed')
  assert.equal(result.code, 'heuristic_canvas_unusable')
  assert.equal(result.draft, true)
  assert.equal(result.usable, false)
  assert.match(result.error, /拒绝生成业务画布/)
  assert.match(result.error, /草稿 · 不可用/)
  assert.match(result.error, /target_arch\.json/)
  assert.match(result.error, /业务动作候选为空/)
  assert.match(result.error, /0 条/)
  assert.match(result.error, /没有写 boards\.html/)
  assert.match(result.error, /下一步/)
  assert.match(result.error, /coderef_canvas_annotate/)
  assert.ok(Array.isArray(result.next_steps) && result.next_steps.length >= 2)
  assert.match(result.summary, /拒绝生成业务画布/)
  assert.equal(existsSync(join(root, '.coderef', 'canvas', 'boards.html')), false, '拒绝时不得产出可误认的 boards.html')
  assert.equal(existsSync(join(root, '.coderef', 'canvas', 'boards.json')), false)
})

await check('3. 工具层：拒绝返回 isError=true，摘要直说拒绝原因与下一步', async () => {
  const root = tempRoot()
  writeSemantics(root, mixedSemantics([]))
  const { call } = createKernelTool(canvasBoardToolSpec({ backend: makeFakeBackend(), projectRoot: root }))
  const outcome = await call({})
  assert.equal(outcome.isError, true)
  const text = outcome.content[0].text
  assert.match(text, /拒绝生成业务画布/)
  assert.match(text, /target_arch\.json/)
  assert.match(text, /coderef_canvas_annotate/)
  assert.equal(existsSync(join(root, '.coderef', 'canvas', 'boards.html')), false)
})

await check('4. 有真实关系时出草稿诊断页：draft/usable 元数据齐全；资产/测试不进 user_ui；卡片不拿模块名当业务动作', async () => {
  const root = tempRoot()
  writeSemantics(root, mixedSemantics([
    { from: 'apps/dashboard/web/pages/overview.ts', to: 'services/order-service/index.ts', handoff: true, cross_actor: true, cross_stage: false },
    { from: 'services/order-service/index.ts', to: 'storage/order_repository.ts', handoff: true, cross_actor: true, cross_stage: false },
    // 资产模块的边不应把资产带进业务板
    { from: EXCLUDED[0], to: 'apps/dashboard/web/pages/overview.ts', handoff: false, cross_actor: false, cross_stage: false },
  ]))
  const result = await generateBoard({ projectRoot: root, backend: makeFakeBackend(), args: {} })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.status, 'completed')
  assert.equal(result.mode, 'heuristic')
  assert.equal(result.draft, true)
  assert.equal(result.usable, false)
  assert.match(result.draft_reason, /target_arch\.json/)
  assert.match(result.message, /^【草稿 · 不可用】/)
  assert.match(result.message, /不是正式业务画布/)
  assert.equal(result.arrows, 2, `箭头应只来自真实业务模块：${result.arrows}`)
  const model = JSON.parse(readFileSync(result.json_path, 'utf8'))
  assert.equal(model.draft, true)
  assert.equal(model.usable, false)
  assert.match(model.draftReason, /缺少 \.coderef\/target_arch\.json/)
  assert.equal(model.unannotated.total, 17)
  assert.equal(model.unannotated.count, 12, `10 个资产/测试 + data/client 都应只进未标注：${model.unannotated.count}`)
  const boardCards = id => model.cards.filter(card => card.board === id)
  const actorBoards = model.boards.filter(board => board.kind === 'actor')
  assert.ok(actorBoards.length >= 4)
  for (const board of actorBoards) {
    for (const card of boardCards(board.id)) {
      assert.equal(isNonBusinessModule(card.module), false, `${card.module} 不应进入业务板 ${board.title}`)
      assert.equal(EXCLUDED.includes(card.module), false)
      assert.equal(AMBIGUOUS.includes(card.module), false, `${card.module} 仅因通用 basename 不得进入业务板 ${board.title}`)
    }
  }
  const userUi = model.boards.find(board => board.id === 'actor:user_ui')
  assert.ok(userUi)
  assert.deepEqual(boardCards('actor:user_ui').map(card => card.module), ['apps/dashboard/web/pages/overview.ts'])
  assert.equal(boardCards('actor:storage').some(card => card.module === 'dsh-opencode-dashboard/data'), false)
  const moduleCards = model.cards.filter(card => card.kind === 'module')
  for (const card of moduleCards) {
    const rawBase = card.module.split('/').pop()
    assert.notEqual(card.action, rawBase, `启发式卡片不得把原始模块名当业务动作：${card.action}`)
    assert.notEqual(card.action, 'data')
    assert.notEqual(card.action, 'client')
    assert.match(card.action, /^未确认动作 · /, card.action)
    assert.match(card.sub, /未确认动作（启发式模块，非业务口径）/)
  }
  const notes = model.notes.join('\n')
  assert.match(notes, /10 个测试\/模板\/示例\/文档\/资产路径模块已排除出业务板/)
  assert.match(notes, /2 个只叫 data\/client 的模块没有业务上下文/)
  // 页面横幅与按钮状态（沿用现有样式/组件，不引入新主题）
  const html = readFileSync(result.result_path, 'utf8')
  draftHtmlChecks(html)
  assert.match(html, /未确认动作/)
  assert.match(html, /data-tone="none"/)
  // 工具断言：草稿状态被如实承认，但仍不是错误信封；摘要明说草稿/不可用
  const asserted = assertCanvasBoard(result, join(root, '.coderef', 'canvas'))
  assert.equal(asserted.ok, true, asserted.reason)
  assert.match(asserted.summary, /^【草稿 · 不可用】/)
})

await check('5. 有真实业务动作候选时：不拒绝，但明确是草稿/不可用，候选仍待确认', async () => {
  const root = tempRoot()
  writeSemantics(root, mixedSemantics([]))
  const result = await generateBoard({ projectRoot: root, backend: makeFakeBackend({ query: makeFakeGraphQuery() }), args: {} })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.mode, 'heuristic')
  assert.equal(result.draft, true)
  assert.equal(result.usable, false)
  assert.equal(result.candidates.count, 4)
  assert.match(result.message, /^【草稿 · 不可用】/)
  assert.match(result.message, /业务动作候选 4 条/)
  const model = JSON.parse(readFileSync(result.json_path, 'utf8'))
  assert.equal(model.cards.filter(card => card.kind === 'candidate').length, 4)
  assert.ok(model.cards.filter(card => card.kind === 'candidate').every(card => card.badge.text === '待确认'))
  assert.equal(existsSync(result.result_path), true)
})

await check('6. 有 target_arch 的正式流程不回归：declared / draft=false / usable=true', async () => {
  const root = makeFixtureProject({ declared: true, semantics: true })
  const result = await generateBoard({ projectRoot: root, backend: makeFakeBackend(), args: {} })
  assert.equal(result.ok, true, result.error)
  assert.equal(result.mode, 'declared')
  assert.equal(result.draft, false)
  assert.equal(result.usable, true)
  assert.doesNotMatch(result.message, /草稿 · 不可用/)
  const model = JSON.parse(readFileSync(result.json_path, 'utf8'))
  assert.equal(model.mode, 'declared')
  assert.equal(model.draft, false)
  assert.equal(model.usable, true)
  const html = readFileSync(result.result_path, 'utf8')
  assert.match(html, /"mode":"declared"/)
  assert.match(html, /"draft":false/)
  assert.match(html, /"usable":true/)
  assert.match(html, /业务口径：人写/)
})

await check('7. 断言层拒绝「启发式但未标注草稿/不可用」的伪装返回体', () => {
  const canvasDir = join(tempRoot(), '.coderef', 'canvas')
  const fake = {
    status: 'completed', mode: 'heuristic', result_path: join(canvasDir, 'boards.html'),
    boards: 3, cards: 11, arrows: 0, conflicts: 0, fingerprint: 'abc', notes: ['板来自启发式'],
    replay: { ran: false },
    candidates: { count: 0, anchored: 0, confirmed: 0, reason: '没有图谱' },
    message: '业务口径来自启发式（没有 target_arch）：3 块板、11 张卡',
  }
  assert.equal(assertCanvasBoard(fake, canvasDir).ok, false)
  assert.match(assertCanvasBoard(fake, canvasDir).reason, /draft=true \/ usable=false/)
  assert.equal(assertCanvasBoard({ ...fake, draft: true, usable: false }, canvasDir).ok, false, '摘要没写草稿/不可用仍要判否')
  assert.equal(assertCanvasBoard({ ...fake, draft: true, usable: false, message: '【草稿 · 不可用】启发式' }, canvasDir).ok, true)
  const text = renderCanvasBoard({ ...fake, draft: true, usable: false, message: '【草稿 · 不可用】启发式', written: false })[0].text
  assert.match(text, /【草稿 · 不可用】/)
  assert.match(text, /不是正式业务画布/)
  assert.match(text, /不能当正式业务画布使用/)
})

await check('8. 直接渲染启发式模型（有回放）也保留横幅与草稿语义，不破坏现有布局样式', () => {
  const model = gridLayout({
    ...assembleModel({
      mode: 'heuristic', arch: null, semantics: mixedSemantics([]), flowVerify: null,
      replayInput: null, projectRoot: '/tmp/mixed',
    }),
    draft: true,
    usable: false,
    draftReason: '缺少 .coderef/target_arch.json',
  })
  const html = renderBoardPage(model, 'fp', { flowText: '' })
  draftHtmlChecks(html)
  assert.match(html, /\.board\[data-color="blue"\] \.board__title/)
  assert.match(html, /id="play"/)
})

await check('9. 新内核声明 parent_context 后：有父目录上下文的 src/web/client 与 src/storage/client 不再被按 basename 降级', async () => {
  const root = tempRoot()
  writeSemantics(root, {
    stages: [{ id: 'execute', name: '执行' }, { id: 'unlabeled', name: '未归类阶段' }],
    actors: [
      { id: 'user_ui', name: '用户界面' },
      { id: 'storage', name: '数据存储' },
      { id: 'unlabeled', name: '未归类' },
    ],
    nodes: [
      { module: 'src/web/client', title: 'client', actor: 'user_ui', stage: 'execute', anchor: 'src/web/client.ts#L1', value_node: false },
      { module: 'src/storage/client', title: 'client', actor: 'storage', stage: 'execute', anchor: 'src/storage/client.ts#L1', value_node: false },
    ],
    edges: [{ from: 'src/web/client', to: 'src/storage/client', handoff: true, cross_actor: true, cross_stage: false }],
    summary: { ambiguous_basename_policy: 'parent_context' },
    unknowns: [],
  })
  const result = await generateBoard({ projectRoot: root, backend: makeFakeBackend(), args: {} })
  assert.equal(result.ok, true, result.error)
  const model = JSON.parse(readFileSync(result.json_path, 'utf8'))
  const cardsIn = id => model.cards.filter(card => card.board === id).map(card => card.module)
  assert.ok(cardsIn('actor:user_ui').includes('src/web/client'), '父目录 web 提供业务上下文，用户界面的 client 不应被降级')
  assert.ok(cardsIn('actor:storage').includes('src/storage/client'), '父目录 storage 提供业务上下文，数据存储的 client 不应被降级')
  assert.doesNotMatch((result.notes || []).join('\n'), /只叫 data\/client/)
})

console.log(`\n${passed} checks passed`)
