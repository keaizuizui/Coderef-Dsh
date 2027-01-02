/**
 * R6：`coderef_canvas_annotate(action=template)` —— 目标架构模板初稿
 * （hexagonal / modular_monolith / detect），只产草案进 `.proposals/`，绝不直接写
 * `.coderef/target_arch.json`；人走后 ask → apply 才生效。
 *
 * 模板算法与内核 `core/arch_templates.py` 同口径（目录关键词匹配 + 模块级路径展开 +
 * 主干业务流骨架），这里钉住真实可观察行为：
 *   - detect 按顶层目录/依赖识别；识别不了如实失败；
 *   - 草案 savedBy=ai/status=proposal、带模板与依据、过 target_arch 校验；
 *   - 空 target_modules 的角色被剔除（不给 apply 埋雷），保留角色/步骤引用自洽；
 *   - template 动作永不写 target_arch.json；同一项目重复生成同文件（指纹命名）；
 *   - 草案能被现有 ask/apply 通道消费：无确认拒绝、带确认写回成功。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyProposal, confirmationStageFor, loadProposal } from '../src/canvas/annotate.js'
import { validateTargetArch } from '../src/canvas/target-arch.js'
import {
  createCanvasAnnotateTool,
  detectTemplate,
} from '../src/tools/declarations/canvas-annotate.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const roots = []
const tempProject = name => {
  const root = mkdtempSync(join(tmpdir(), `coderef-canvas-template-${name}-`))
  roots.push(root)
  return root
}
process.on('exit', () => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const HEX_PROJECT = {
  dirs: ['domain/order', 'domain/user', 'application', 'adapters/web', 'tests', 'docs'],
  files: {
    'domain/order/entity.py': 'class Order:\n    pass\n',
    'domain/order/repository.py': 'class OrderRepo:\n    pass\n',
    'application/place_order.py': 'def place():\n    pass\n',
    'adapters/web/controller.py': 'def handle():\n    pass\n',
    'requirements.txt': 'fastapi==0.110.0\n',
    'tests/test_order.py': 'def test_x():\n    pass\n',
    'docs/readme.md': 'docs\n',
  },
}

const MODULAR_PROJECT = {
  dirs: ['shared', 'auth', 'billing', 'orders', 'web'],
  files: {
    'shared/logger.py': 'def log():\n    pass\n',
    'auth/login.py': 'def login():\n    pass\n',
    'billing/invoice.py': 'def invoice():\n    pass\n',
    'orders/cart.py': 'def cart():\n    pass\n',
    'web/app.py': 'def app():\n    pass\n',
  },
}

function materialize(project) {
  const root = tempProject(project.dirs[0].replace(/\//g, '-'))
  for (const dir of project.dirs) mkdirSync(join(root, dir), { recursive: true })
  for (const [rel, text] of Object.entries(project.files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), text, 'utf8')
  }
  return root
}

const proposalDir = root => join(root, '.coderef', 'canvas', '.proposals')
const targetArchPath = root => join(root, '.coderef', 'target_arch.json')
const listProposals = root => (existsSync(proposalDir(root)) ? readdirSync(proposalDir(root)) : [])

async function runTemplate(root, args) {
  const tool = createCanvasAnnotateTool({ projectRoot: root })
  return tool.execute({ action: 'template', ...args }, {})
}

console.log('\n# R6：detectTemplate（与内核 arch_templates.detect_template 同口径）')

const hexRoot = materialize(HEX_PROJECT)
const modularRoot = materialize(MODULAR_PROJECT)
const bareRoot = tempProject('bare')
mkdirSync(join(bareRoot, 'docs'), { recursive: true })
mkdirSync(join(bareRoot, 'foo'), { recursive: true })

await check('detect：六边形布局（≥2 特征目录 + fastapi）→ hexagonal', () => {
  assert.equal(detectTemplate(hexRoot), 'hexagonal')
})

await check('detect：shared + ≥3 业务目录 → modular_monolith', () => {
  assert.equal(detectTemplate(modularRoot), 'modular_monolith')
})

await check('detect：无特征 → null（不瞎猜）', () => {
  assert.equal(detectTemplate(bareRoot), null)
})

console.log('\n# R6：action=template（只产草案，不写 target_arch.json）')

let hexProposalPath = ''
let hexProposal = null

await check('template=detect（六边形项目）：草案落 .proposals/、带模板与依据、不落 target_arch.json', async () => {
  const out = await runTemplate(hexRoot, { template: 'detect' })
  assert.match(out.report, /模板初稿已生成（savedBy=ai，未生效）/)
  assert.match(out.report, /模板：hexagonal（六边形单体）——由 detect 自动识别/)
  assert.match(out.report, /\.coderef[\\/]canvas[\\/]\.proposals[\\/]target-arch-[0-9a-f]+\.json/)
  assert.match(out.report, /\.coderef\/target_arch\.json 未被写入或修改/)
  assert.match(out.report, /确认 stage：canvas-annotate:[0-9a-f]+/)

  assert.equal(existsSync(targetArchPath(hexRoot)), false, 'template 动作不得写 target_arch.json')
  const files = listProposals(hexRoot)
  assert.equal(files.length, 1)
  assert.match(files[0], /^target-arch-[0-9a-f]+\.json$/)
  hexProposalPath = join(proposalDir(hexRoot), files[0])
  hexProposal = JSON.parse(readFileSync(hexProposalPath, 'utf8'))

  assert.equal(hexProposal.savedBy, 'ai')
  assert.equal(hexProposal.status, 'proposal')
  assert.equal(hexProposal.template, 'hexagonal')
  assert.equal(hexProposal.basis.mode, 'template')
  assert.equal(hexProposal.basis.template, 'hexagonal')
  assert.equal(hexProposal.basis.requested, 'detect')
  assert.equal(hexProposal.basis.detected, true)

  // 角色与模块：domain → domain_core，adapters → outbound_adapter，application → use_case
  const byId = Object.fromEntries(hexProposal.tech_roles.map(role => [role.id, role]))
  assert.deepEqual(Object.keys(byId).sort(), ['domain_core', 'outbound_adapter', 'use_case'])
  assert.equal(byId.domain_core.target_modules.includes('domain'), true)
  assert.equal(byId.domain_core.target_modules.includes('domain/order'), true)
  assert.equal(byId.domain_core.target_modules.includes('domain/order/entity'), true, '模块级路径展开（含 .py 去后缀）')
  assert.equal(byId.use_case.target_modules.includes('application'), true)
  assert.equal(byId.outbound_adapter.target_modules.includes('adapters'), true)
  assert.deepEqual(byId.domain_core.role_keywords, ['domain', 'model', 'entity', 'event', 'value_object', '领域', '领域服务', '实体'])
  // 测试目录/tests、公共目录 docs 不应进入业务角色
  const allModules = hexProposal.tech_roles.flatMap(role => role.target_modules)
  assert.equal(allModules.some(m => m.startsWith('tests')), false)
  assert.equal(allModules.some(m => m.startsWith('docs')), false)

  // 主干业务流：只引用保留下来的角色
  assert.equal(hexProposal.business_flows.length, 1)
  assert.equal(hexProposal.business_flows[0].id, 'main_flow')
  for (const step of hexProposal.business_flows[0].steps) {
    assert.equal(step.tech_roles.every(rid => rid in byId), true)
  }
  // 草案必须过 target_arch 校验（apply 之前的前置）
  assert.equal(validateTargetArch(hexProposal).ok, true)
})

await check('同一项目重复生成同内容同文件（内容指纹命名，不堆积）', async () => {
  const out = await runTemplate(hexRoot, { template: 'detect' })
  assert.match(out.report, /模板初稿已生成/)
  assert.equal(listProposals(hexRoot).length, 1)
})

await check('空 target_modules 的角色被剔除并如实说明（api_entry 无匹配目录）', async () => {
  // 该六边形项目没有 controller/api 等顶层目录名 → api_entry 匹配不到，剔除
  assert.deepEqual(hexProposal.basis.roles_dropped, ['api_entry'])
  assert.equal(hexProposal.tech_roles.some(role => role.id === 'api_entry'), false)
})

await check('template=modular_monolith：业务模块/共享底座/入口层各归其位，骨架流只用保留角色', async () => {
  const out = await runTemplate(modularRoot, { template: 'modular_monolith' })
  assert.match(out.report, /模板：modular_monolith（模块化单体）——人工指定/)
  const files = listProposals(modularRoot)
  assert.equal(files.length, 1)
  const proposal = JSON.parse(readFileSync(join(proposalDir(modularRoot), files[0]), 'utf8'))
  const byId = Object.fromEntries(proposal.tech_roles.map(role => [role.id, role]))
  assert.equal(byId.business_modules.target_modules.includes('auth'), true)
  assert.equal(byId.business_modules.target_modules.includes('billing'), true)
  assert.equal(byId.business_modules.target_modules.includes('orders'), true)
  assert.equal(byId.business_modules.target_modules.includes('shared'), false, '共享底座不归业务模块')
  assert.equal(byId.shared_base.target_modules.includes('shared'), true)
  assert.equal(byId.entry_point.target_modules.includes('web'), true)
  assert.equal(validateTargetArch(proposal).ok, true)
  assert.equal(existsSync(targetArchPath(modularRoot)), false)
})

await check('template=hexagonal 显式指定（无需 detect）；detect 识别不了 / 模板无匹配模块时如实失败', async () => {
  const explicit = await runTemplate(hexRoot, { template: 'hexagonal' })
  assert.match(explicit.report, /——人工指定/)

  const unknown = await runTemplate(bareRoot, { template: 'detect' })
  assert.match(unknown.report, /detect 未能识别项目类型/)
  assert.match(unknown.report, /template=hexagonal \/ template=modular_monolith/)

  const noMatch = await runTemplate(bareRoot, { template: 'hexagonal' })
  assert.match(noMatch.report, /没有匹配到任何模块/)
  assert.match(noMatch.report, /提不出有效初稿/)
  assert.equal(existsSync(proposalDir(bareRoot)), false, '失败不产草案')
  assert.equal(existsSync(targetArchPath(bareRoot)), false)
})

await check('非法 template 值 / 缺 template → 明确报错，不产草案', async () => {
  const bad = await runTemplate(hexRoot, { template: 'layered' })
  assert.match(bad.report, /template 必须是 hexagonal \/ modular_monolith \/ detect/)
  const missing = await runTemplate(hexRoot, {})
  assert.match(missing.report, /template 必须是/)
  // 不产生额外草案
  assert.equal(listProposals(bareRoot).length, 0)
})

console.log('\n# R6：草案走同一条人闸（ask → apply），AI 不能自确认')

await check('loadProposal 认这份草案，stage 绑内容指纹；apply 仍需人工确认记录', () => {
  const loaded = loadProposal({ projectRoot: hexRoot, proposalPath: hexProposalPath })
  assert.equal(loaded.ok, true)
  assert.equal(loaded.stage, confirmationStageFor(hexProposal))
  assert.match(loaded.stage, /^canvas-annotate:[0-9a-f]+$/)

  // 没有 confirmedBy → 拒绝（AI 不得自确认）
  const refused = applyProposal({
    projectRoot: hexRoot,
    proposalPath: hexProposalPath,
    confirmedBy: '',
    confirmation: { id: 'g-1', answeredBy: '张三', approved: true, stage: loaded.stage },
  })
  assert.equal(refused.ok, false)
  assert.match(refused.reason, /confirmedBy/)
  assert.equal(existsSync(targetArchPath(hexRoot)), false, '未确认不得落 target_arch.json')

  // 人确认后写回成功
  const applied = applyProposal({
    projectRoot: hexRoot,
    proposalPath: hexProposalPath,
    confirmedBy: '张三',
    confirmation: { id: 'g-1', answeredBy: '张三', approved: true, stage: loaded.stage },
  })
  assert.equal(applied.ok, true, applied.reason)
  assert.equal(existsSync(targetArchPath(hexRoot)), true)
  const written = JSON.parse(readFileSync(targetArchPath(hexRoot), 'utf8'))
  assert.equal(written.savedBy, 'human')
  assert.equal(written.tech_roles.length, hexProposal.tech_roles.length)
  assert.equal(written.business_flows.length, 1)
  assert.equal(validateTargetArch(written).ok, true)
  // 写回只动 tech_roles / business_flows：模板草案的辅助键（savedBy/status/template/basis）不落盘到 target_arch
  assert.equal('template' in written, false)
  assert.equal('basis' in written, false)
})

console.log(`\n${passed} passed\n`)
