#!/usr/bin/env node
/**
 * 梦落盘（只由人跑）：先看 diff、确认、可回滚。
 *
 *   node scripts/dream-apply.mjs <草稿文件>                       # 只出 diff 预览，不写盘
 *   node scripts/dream-apply.mjs <草稿文件> --confirm             # 确认后写盘（自动快照）
 *   node scripts/dream-apply.mjs --rollback <备份文件>            # 回滚（回滚前再快照当前正文）
 *
 * 三个刻意设计：
 *   1. **不 --confirm 就不写**：默认动作是「给你看差异」，不是「替你做决定」。
 *   2. **写前快照、回滚前再快照**：回滚本身也可撤销。
 *   3. **写盘后登记生命周期**：被应用的论断从 draft 进 active（这一步是人签的，
 *      所以带 by 与 confirm），账本 append-only。
 *
 * 退出码：0 预览/成功 / 2 写入或回滚失败 / 64 参数不对（不猜）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { userInfo } from 'node:os'

import { applyDreamPlan, planDreamApply, readDreamFile, rollbackDreamApply } from '../src/dream/apply.js'
import { auditClaims, renderClaimSummary } from '../src/dream/claims.js'
import { createNoteLifecycle } from '../src/dream/lifecycle.js'

const USAGE = `用法：
  node scripts/dream-apply.mjs <草稿文件> [--target .coderef/dream/DREAM.md] [--root <项目根>] [--confirm] [--by <署名>] [--reason <原因>]
  node scripts/dream-apply.mjs --rollback <备份文件> [--target .coderef/dream/DREAM.md] [--root <项目根>]`

const argv = process.argv.slice(2)

/** @param {string} message @param {number} code */
function fail(message, code = 64) {
  console.error(`coderef-dsh 梦落盘：${message}`)
  console.error(USAGE)
  process.exit(code)
}

/** @param {string} name @param {string} fallback */
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = argv[index + 1]
  if (typeof value !== 'string' || value.startsWith('--')) fail(`--${name} 缺少取值`)
  return value
}

const root = resolve(flag('root', process.cwd()))
if (!existsSync(root)) fail(`项目根不存在：${root}`)

const target = resolve(root, flag('target', '.coderef/dream/DREAM.md'))
const snapshotDir = resolve(root, '.coderef', 'dream', 'snapshots')
const auditFile = resolve(root, '.coderef', 'dsh', 'dream-audit.jsonl')
const lifecycleFile = resolve(root, '.coderef', 'dsh', 'dream-lifecycle.jsonl')
const by = flag('by', (() => {
  try {
    return userInfo().username
  } catch {
    return 'human'
  }
})())

const rollbackIndex = argv.indexOf('--rollback')
if (rollbackIndex >= 0) {
  const backup = argv[rollbackIndex + 1]
  if (typeof backup !== 'string' || backup.startsWith('--')) fail('--rollback 需要备份文件路径')
  const result = rollbackDreamApply({ file: target, backup: resolve(root, backup), snapshotDir, auditFile, by })
  if (!result.ok) fail(result.reason ?? '回滚失败', 2)
  console.log(`已回滚：${target}`)
  if (result.undoBackup) console.log(`回滚前正文已快照：${result.undoBackup}`)
  process.exit(0)
}

const VALUE_FLAGS = new Set(['--root', '--target', '--by', '--reason'])
/** 位置参数：跳过 flag 与其取值。 */
function positional() {
  const out = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg.startsWith('--')) {
      if (VALUE_FLAGS.has(arg)) index += 1
      continue
    }
    out.push(arg)
  }
  return out
}

const draftArg = positional()[0]
if (draftArg === undefined) fail('缺少草稿文件')
const draftFile = resolve(root, draftArg)
if (!existsSync(draftFile)) fail(`草稿不存在：${draftFile}`)

const next = readFileSync(draftFile, 'utf8')
const current = readDreamFile(target)
if (!current.ok) fail(current.reason ?? '读取现状失败', 2)

const plan = planDreamApply({ current: current.text, next, file: target })
console.log(plan.preview)

const audit = auditClaims(next, { projectRoot: root })
console.log(`\n${renderClaimSummary(audit)}`)

if (!argv.includes('--confirm')) {
  console.log('\n未写盘：加上 --confirm 才会落盘（写前会自动快照，可用 --rollback 撤销）。')
  process.exit(0)
}

const applied = applyDreamPlan({
  file: target,
  plan,
  next,
  confirm: true,
  snapshotDir,
  auditFile,
  by,
  reason: flag('reason', `应用草稿 ${draftArg}`),
})
if (applied.ok !== true) fail(applied.reason ?? '写入失败', 2)

if (applied.applied !== true) {
  console.log(`\n${applied.reason ?? '没有写入'}`)
  process.exit(0)
}

const lifecycle = createNoteLifecycle({ file: lifecycleFile })
let registered = 0
for (const claim of audit.claims) {
  lifecycle.register({ id: claim.id, text: claim.text, state: 'draft' })
  if (lifecycle.stateOf(claim.id) === 'active') {
    registered += 1
    continue
  }
  const moved = lifecycle.transition({
    id: claim.id,
    to: 'active',
    by,
    confirm: true,
    reason: `应用草稿 ${draftArg}`,
  })
  if (moved.ok) registered += 1
}

console.log(`\n已写盘：${target}`)
if (applied.backup) console.log(`写前快照：${applied.backup}`)
console.log(`审计：${auditFile}`)
console.log(`生命周期：${registered} 条论断进入 active（append-only；账本 ${lifecycleFile}）`)
console.log(`撤销：node scripts/dream-apply.mjs --rollback ${applied.backup ?? '<备份文件>'}`)
