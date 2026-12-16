/**
 * 版本门槛 + 「每次会话只提议一次」（Koin 的两条纪律）。
 *
 * 钉住：
 *   1. 内核版本取自 core/version.py；读不到就是 known:false，不猜兼容；
 *   2. 主版本不一致 → 提议一次；次/补丁差异不打扰；任何情况都不拦调用；
 *   3. 同一 (会话, 提议种类) 只 offer 一次；拒绝后本会话永不再提；
 *   4. 技能包状态接上提议门后：同一状态第二次静默，状态变了才再提一次。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createProposalOnce, PROPOSAL_KINDS } from '../src/skill/proposal-once.js'
import { createSkillStatus, LOCK_NAME, SKILL_PACKAGE_DIR, sha256File } from '../src/skill/package.js'
import { KERNEL_VERSION_FILE, readKernelVersion, versionGate } from '../src/skill/version-gate.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# 内核版本：读唯一真源')

check('从 core/version.py 读出 __version__', () => {
  const home = mkdtempSync(join(tmpdir(), 'coderef-kernel-version-'))
  mkdirSync(join(home, 'core'), { recursive: true })
  writeFileSync(join(home, KERNEL_VERSION_FILE), '__version__ = "6.0.1"\n')
  const read = readKernelVersion(home)
  assert.equal(read.known, true)
  assert.equal(read.version, '6.0.1')
})

check('读不到时 known:false + 原因，不编版本', () => {
  const empty = readKernelVersion(mkdtempSync(join(tmpdir(), 'coderef-kernel-none-')))
  assert.equal(empty.known, false)
  assert.match(empty.reason, /读不到/)
  assert.equal(readKernelVersion('').known, false)
})

console.log('\n# 版本门槛：提议而不是拦截')

check('同主版本：不提议', () => {
  const gate = versionGate({ plugin: '6.0.1', kernel: '6.0.1' })
  assert.equal(gate.relation, 'same')
  assert.equal(gate.compatible, true)
  assert.equal(gate.shouldPropose, false)
  assert.equal(gate.message, '')
})

check('内核主版本更老 / 更新：都提议一次，且文案不拦调用', () => {
  for (const [kernel, relation] of [['5.21.22', 'kernel-older'], ['7.1.0', 'kernel-newer']]) {
    const gate = versionGate({ plugin: '6.0.1', kernel })
    assert.equal(gate.relation, relation)
    assert.equal(gate.shouldPropose, true)
    assert.match(gate.message, /主版本不一致/)
    assert.match(gate.message, /不因此拒绝任何调用/)
    assert.doesNotMatch(gate.message, /已阻止|拒绝调用/)
  }
})

check('次/补丁差异不打扰（常规演进）', () => {
  const minor = versionGate({ plugin: '6.0.1', kernel: '6.1.3' })
  assert.equal(minor.shouldPropose, false)
  assert.equal(minor.message, '')
})

check('版本读不出来时不提议、不报错', () => {
  const gate = versionGate({ plugin: '6.0.1', kernel: '' })
  assert.equal(gate.known, false)
  assert.equal(gate.shouldPropose, false)
  assert.equal(gate.message, '')
})

console.log('\n# 提议门：每会话一次、拒绝即沉默')

check('种类白名单外的提议一律不允许', () => {
  const gate = createProposalOnce()
  assert.equal(gate.shouldOffer('s', 'no-such-kind'), false)
  assert.equal(PROPOSAL_KINDS.includes('skill-update'), true)
})

check('同一会话同一状态只 offer 一次', () => {
  const gate = createProposalOnce()
  assert.equal(gate.shouldOffer('s1', 'skill-update', 'sig-a'), true)
  gate.markOffered('s1', 'skill-update', 'sig-a')
  assert.equal(gate.shouldOffer('s1', 'skill-update', 'sig-a'), false, '同一状态不许重复提')
  assert.equal(gate.shouldOffer('s1', 'skill-update', 'sig-b'), true, '状态变了允许再提一次')
})

check('拒绝后本会话永不再提（即使状态又变了）', () => {
  const gate = createProposalOnce()
  gate.markOffered('s2', 'kernel-version', 'sig-a')
  gate.decline('s2', 'kernel-version')
  assert.equal(gate.shouldOffer('s2', 'kernel-version', 'sig-b'), false)
  gate.rearm('s2', 'kernel-version')
  assert.equal(gate.shouldOffer('s2', 'kernel-version', 'sig-b'), true, '用户主动问了才重新允许')
})

check('会话之间互不影响', () => {
  const gate = createProposalOnce()
  gate.markOffered('a', 'skill-update', 'sig')
  assert.equal(gate.shouldOffer('a', 'skill-update', 'sig'), false)
  assert.equal(gate.shouldOffer('b', 'skill-update', 'sig'), true)
  assert.deepEqual(gate.status('a'), { 'skill-update': { offered: 1, declined: false } })
  gate.forget('a')
  assert.equal(gate.shouldOffer('a', 'skill-update', 'sig'), true)
})

console.log('\n# 接上技能包状态：第一次提议，第二次静默')

const pkgText = readFileSync(join(SKILL_PACKAGE_DIR, 'coderef', 'SKILL.md'), 'utf8')
const manifest = JSON.parse(readFileSync(join(SKILL_PACKAGE_DIR, 'manifest.json'), 'utf8'))
const REL = 'coderef/SKILL.md'

/** 造一个「装了但被本地改过」的根。 */
function driftedRoot() {
  const root = mkdtempSync(join(tmpdir(), 'coderef-skill-offer-'))
  const target = join(root, '.dsh', 'skills')
  const file = join(target, ...REL.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  // 先装下「当前版本」，再把内容改成手写 —— 这才是 drift（不是 outdated）。
  writeFileSync(file, pkgText)
  const installedHash = sha256File(file)
  writeFileSync(file, `${pkgText}\n本地改动\n`)
  writeFileSync(join(target, LOCK_NAME), JSON.stringify({
    skillVersion: manifest.skillVersion,
    files: { [REL]: installedHash },
  }, null, 2))
  return root
}

check('第一次说话，第二次同一状态闭嘴（不再每轮提醒）', () => {
  const root = driftedRoot()
  const gate = createProposalOnce()
  const watcher = createSkillStatus({ projectRoot: () => root, proposals: gate })
  const first = watcher.summary('s1')
  assert.match(first, /\[技能\]/)
  assert.match(first, /本地改动/)
  assert.equal(watcher.summary('s1'), '', '同一状态第二次必须静默')
  assert.match(watcher.summary('s2'), /\[技能\]/, '换会话仍可提一次')
})

check('用户拒绝后，同一会话即使状态变化也不再提', () => {
  const root = driftedRoot()
  const gate = createProposalOnce()
  const watcher = createSkillStatus({ projectRoot: () => root, proposals: gate })
  assert.match(watcher.summary('s3'), /\[技能\]/)
  gate.decline('s3', 'skill-update')
  assert.equal(watcher.summary('s3'), '')
})

check('不传提议门时行为不变（向后兼容，既有调用不需要改）', () => {
  const root = driftedRoot()
  const watcher = createSkillStatus({ projectRoot: () => root })
  assert.match(watcher.summary(), /\[技能\]/)
  assert.match(watcher.summary(), /\[技能\]/, '没有门时每次调用都返回判定结果')
})

console.log(`\n${passed} checks passed`)
