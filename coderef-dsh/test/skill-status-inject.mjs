/**
 * 技能包状态的 pre-step 注入：说该说的话，不多说一个字。
 *
 * 三条口径必须同时成立，缺一条就会变成噪音或漏报：
 *   1. missing 静默——还没装是常见起点，不是错误；
 *   2. outdated / drift 注入 `[技能] ...`，并给出可执行的下一步；
 *   3. 10 分钟节流——这条判断要读盘，不能每轮都做；但 `--check` 仍然随时看真值。
 *
 * 最后一条用例走真的 `createPreStepHandler`：证明这行确实进得了上下文，
 * 而不是只在一个没人调用的函数里返回字符串。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createPreStepHandler } from '../src/context/index.js'
import { LOCK_NAME, SKILL_PACKAGE_DIR, createSkillStatus, sha256File } from '../src/skill/package.js'

const SKILL_REL = 'coderef/SKILL.md'
const pkgText = readFileSync(join(SKILL_PACKAGE_DIR, ...SKILL_REL.split('/')), 'utf8')
const manifest = JSON.parse(readFileSync(join(SKILL_PACKAGE_DIR, 'manifest.json'), 'utf8'))

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-skill-status-'))
const skills = join(root, '.dsh', 'skills')
const installed = join(skills, ...SKILL_REL.split('/'))
const lockPath = join(skills, LOCK_NAME)
const quiet = { debug() {}, info() {}, warn() {}, error() {} }

/** 假时钟：节流边界只有用假时钟才测得准。 */
let clock = Date.UTC(2026, 11, 15, 3, 0, 0)
const now = () => clock

/** 写一份「我们装下的」文件 + 安装记录。 */
function installCurrent() {
  mkdirSync(dirname(installed), { recursive: true })
  writeFileSync(installed, pkgText)
  writeFileSync(lockPath, JSON.stringify({
    skillVersion: manifest.skillVersion,
    files: { [SKILL_REL]: sha256File(installed) },
  }, null, 2))
}

function status() {
  return createSkillStatus({ projectRoot: () => root, now })
}

console.log('\n# 三态的口径')

await check('missing：一个字都不说（还没装不是错误）', () => {
  assert.equal(status().summary(), '')
})

await check('clean：安装态与包一致时也不说话', () => {
  installCurrent()
  assert.equal(status().summary(), '')
})

await check('outdated：说清楚落后了多少，并给出 --update', () => {
  // 文件还是「我们装下的」那一版，但包已经往前走了（清单哈希与文件不同）。
  const old = `${pkgText}\n<!-- older release -->\n`
  writeFileSync(installed, old)
  writeFileSync(lockPath, JSON.stringify({
    skillVersion: manifest.skillVersion,
    files: { [SKILL_REL]: sha256File(installed) },
  }, null, 2))
  // 让清单「认为」当前内容更新：直接拿包内文本 + 安装记录指向旧内容即可，
  // 判定会看到 文件哈希 != 清单哈希 且 == 安装记录 → outdated。
  const text = status().summary()
  assert.match(text, /^\[技能\]/)
  assert.match(text, /落后/)
  assert.match(text, /--update/)
  assert.doesNotMatch(text, /--force/)
})

await check('drift：说清楚是本地改动，并给出 --force（会备份）', () => {
  installCurrent()
  writeFileSync(installed, `${pkgText}\n我改的\n`)
  const text = status().summary()
  assert.match(text, /^\[技能\]/)
  assert.match(text, /本地改动/)
  assert.match(text, /--force/)
  assert.match(text, /备份/)
})

console.log('\n# 10 分钟节流')

await check('节流窗口内不重新判定：修好了也不会立刻改口', () => {
  const watcher = status()
  writeFileSync(installed, `${pkgText}\n又改了一行\n`)
  assert.match(watcher.summary(), /本地改动/)
  // 把状态修好，但时间只走了 1 分钟：应继续沿用上一次的判定。
  installCurrent()
  clock += 60_000
  assert.match(watcher.summary(), /本地改动/, '1 分钟内不该重新读盘')
})

await check('窗口到点后重新判定，状态变了就如实改口', () => {
  const watcher = status()
  writeFileSync(installed, `${pkgText}\n改了\n`)
  assert.match(watcher.summary(), /本地改动/)
  installCurrent()
  clock += 10 * 60_000
  assert.equal(watcher.summary(), '', '过了节流窗口应重新判定并回到静默')
})

console.log('\n# 真的进上下文（走 createPreStepHandler）')

await check('drift 时 pre-step 注入里出现 [技能] 行', async () => {
  installCurrent()
  writeFileSync(installed, `${pkgText}\n本地改动\n`)
  const watcher = status()
  const handler = createPreStepHandler({
    // 这一段只需要一个能让 digest 渲染出来的最小意图集。
    intentSet: () => ({
      dir: 'intent',
      missing: false,
      proposals: 0,
      byId: new Map(),
      active: [],
      records: [{ id: 'L0-0001', tier: 'L0', status: 'active', title: '最小权限', statement: '只读访问' }],
    }),
    maxBytes: 4000,
    oncePerTurn: true,
    readSkill: async () => watcher.summary(),
  })
  const decision = await handler(
    { agent: { session: { id: 'skill-1' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  const text = decision.messages[0].content[0].text
  assert.match(text, /\[技能\]/)
  assert.match(text, /本地改动/)
})

await check('missing 时 pre-step 注入里没有 [技能] 行（不制造噪音）', async () => {
  rmSync(skills, { recursive: true, force: true })
  const watcher = status()
  const handler = createPreStepHandler({
    intentSet: () => ({
      dir: 'intent',
      missing: false,
      proposals: 0,
      byId: new Map(),
      active: [],
      records: [{ id: 'L0-0001', tier: 'L0', status: 'active', title: '最小权限', statement: '只读访问' }],
    }),
    maxBytes: 4000,
    oncePerTurn: true,
    readSkill: async () => watcher.summary(),
  })
  const decision = await handler(
    { agent: { session: { id: 'skill-2' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  const text = decision.messages[0].content[0].text
  assert.doesNotMatch(text, /\[技能\]/)
})

await check('状态判定零写入（只读项目，不改任何文件）', () => {
  installCurrent()
  const before = `${statSync(installed).mtimeMs}:${statSync(lockPath).mtimeMs}`
  const watcher = status()
  watcher.refresh(true)
  const after = `${statSync(installed).mtimeMs}:${statSync(lockPath).mtimeMs}`
  assert.equal(after, before)
})

await check('没有项目根时静默（不猜路径）', () => {
  assert.equal(createSkillStatus({ projectRoot: () => '', now }).summary(), '')
})

await check('读不到技能清单时静默降级，不抛错也不改口', () => {
  const watcher = createSkillStatus({ packageDir: join(root, 'not-here'), projectRoot: () => root, now })
  assert.equal(watcher.refresh(true), '')
})

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
