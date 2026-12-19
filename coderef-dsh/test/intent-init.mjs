/**
 * intent 初始化入口（`scripts/intent-init.mjs`）与「意图目录缺失」提示。
 *
 * 这条链的底线只有一句：**脚本可以建草案，不能替人确认约束**。
 * 所以每个用例都在验同一件事的不同侧面：
 *   - 生成的记录是 L2 / open、没有 compiles_to（schema 也不允许）；
 *   - 文件只落在 `intent/.proposals/`，根目录不会凭空多出 `confirmed`；
 *   - 已存在的草案/生效意图一律拒绝覆盖，且内容不变；
 *   - 装载器只把草案计入 proposals，绝不当成约束。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadIntents } from '../src/intent/load.js'
import { renderDigest } from '../src/intent/compile.js'
import { validateIntent } from '../src/intent/schema.js'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(PKG, 'scripts', 'intent-init.mjs')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 造一个临时项目根（统一在进程退出时清理，避免挂满 exit 监听）。 */
const tempRoots = []
process.on('exit', () => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true })
})
function projectRoot() {
  const root = mkdtempSync(join(tmpdir(), 'coderef-intent-init-'))
  tempRoots.push(root)
  return root
}

/** 直接跑脚本（真实进程，验证退出码与 stdout）。 */
function run(root, extra = []) {
  return spawnSync(process.execPath, [SCRIPT, '--project', root, ...extra], { encoding: 'utf8' })
}

console.log('\n# intent-init：只建草案')

await check('空项目：创建 L2/open 草案，落在 .proposals/ 且通过 schema 校验', () => {
  const root = projectRoot()
  const result = run(root)
  assert.equal(result.status, 0, result.stderr)
  const proposalDir = join(root, 'intent', '.proposals')
  const files = readdirSync(proposalDir)
  assert.deepEqual(files, ['L2-0001.json'])
  const draft = JSON.parse(readFileSync(join(proposalDir, files[0]), 'utf8'))
  assert.equal(draft.tier, 'L2')
  assert.equal(draft.status, 'open')
  assert.equal('compiles_to' in draft, false, 'L2 不能写 compiles_to')
  assert.ok(Array.isArray(draft.open_questions) && draft.open_questions.length > 0)
  assert.match(draft.title, /TODO/)
  // schema 是唯一判据：脚本写出来的东西必须能被装载器接受。
  assert.doesNotThrow(() => validateIntent(draft, join(proposalDir, files[0])))
})

await check('绝不在 intent/ 根目录生成 confirmed 文件', () => {
  const root = projectRoot()
  assert.equal(run(root).status, 0)
  const rootFiles = readdirSync(join(root, 'intent')).filter(name => name.endsWith('.json'))
  assert.deepEqual(rootFiles, [], '根目录不该出现任何意图文件')
  const text = readFileSync(join(root, 'intent', '.proposals', 'L2-0001.json'), 'utf8')
  assert.doesNotMatch(text, /"confirmed"/)
})

await check('stdout 给出人工下一步，并说清草案不是约束', () => {
  const root = projectRoot()
  const result = run(root)
  const out = result.stdout
  assert.match(out, /接下来由人完成/)
  assert.match(out, /status 改成 confirmed/)
  assert.match(out, /草案不是约束/)
})

await check('已存在的草案拒绝覆盖（退出码 1，内容不变）', () => {
  const root = projectRoot()
  assert.equal(run(root).status, 0)
  const file = join(root, 'intent', '.proposals', 'L2-0001.json')
  const before = readFileSync(file, 'utf8')
  const second = run(root, ['--id', 'L2-0001'])
  assert.equal(second.status, 1)
  assert.match(second.stderr, /拒绝覆盖/)
  assert.equal(readFileSync(file, 'utf8'), before, '内容必须原样保留')
})

await check('已存在的生效意图拒绝覆盖，也不降级成草案', () => {
  const root = projectRoot()
  const intentDir = join(root, 'intent')
  mkdirSync(intentDir, { recursive: true })
  const confirmed = {
    id: 'L2-0001', tier: 'L2', status: 'confirmed', title: '已确认的课题',
    statement: '已确认', skill_hint: 'coderef-audit', open_questions: [],
  }
  const file = join(intentDir, 'L2-0001.json')
  writeFileSync(file, JSON.stringify(confirmed), 'utf8')
  const result = run(root, ['--id', 'L2-0001'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /已存在生效意图/)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'confirmed', '不得改动生效意图')
  assert.equal(existsSync(join(intentDir, '.proposals', 'L2-0001.json')), false)
})

await check('自动编号跳过已占用的 id', () => {
  const root = projectRoot()
  assert.equal(run(root).status, 0)
  assert.equal(run(root).status, 0)
  const files = readdirSync(join(root, 'intent', '.proposals')).sort()
  assert.deepEqual(files, ['L2-0001.json', 'L2-0002.json'])
})

await check('编号只接受 L2-XXXX：传 L0 会被拒绝且不落盘', () => {
  const root = projectRoot()
  const result = run(root, ['--id', 'L0-0001'])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /只接受 L2/)
  assert.equal(existsSync(join(root, 'intent', '.proposals')), false)
})

await check('未知参数直接报错，不静默忽略', () => {
  const root = projectRoot()
  const result = run(root, ['--status', 'confirmed'])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /未知参数/)
})

console.log('\n# 装载器与注入：草案不是约束')

await check('loadIntents 只把草案计入 proposals，records 里没有它', async () => {
  const root = projectRoot()
  assert.equal(run(root).status, 0)
  const set = await loadIntents(join(root, 'intent'))
  assert.equal(set.missing, false)
  assert.deepEqual(set.records, [])
  assert.equal(set.active.length, 0)
  assert.equal(set.proposals, 1)
})

await check('缺失目录的提示带下一步命令（不是只说「没有意图」）', async () => {
  const root = projectRoot()
  const set = await loadIntents(join(root, 'intent'))
  const digest = renderDigest(set)
  assert.match(digest, /intent-init\.mjs/)
  assert.match(digest, /不会生成 confirmed/)
  assert.match(digest, /不要假设存在约束/)
})

await check('目录为空时也给出下一步，并说明草案需人工确认', async () => {
  const root = projectRoot()
  mkdirSync(join(root, 'intent'), { recursive: true })
  const set = await loadIntents(join(root, 'intent'))
  const digest = renderDigest(set)
  assert.match(digest, /intent-init\.mjs/)
  assert.match(digest, /由人补全并确认/)
})

console.log(`\n${passed} checks passed`)
