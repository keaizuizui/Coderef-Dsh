/**
 * 记忆的 episode 溯源 + 事实有效期（Graphiti 双时间语义，重写实现）。
 *
 * 要钉住的是「查得回来」这件事：
 *   1. 每条事实指向一次 episode（来源 / 时间），注入里带得出来；
 *   2. 同一主题换了值 = 旧事实失效而非删除，`asOf(旧时间)` 仍能查到当时的判断；
 *   3. 太久没被复核的事实标「过期未复核」，不装新鲜；
 *   4. 项目根不存在 / 文件坏行都不抛错，退化而不是失灵。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMemoryDigest } from '../src/memory/digest.js'
import { createEpisodeStore, factKey } from '../src/memory/episode.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-memory-episode-'))
const file = join(root, '.coderef', 'dsh', 'memory-episodes.jsonl')

/** 可拨的假时钟：有效期断言不能靠真实等待。 */
function clock(startIso) {
  let at = Date.parse(startIso)
  return {
    now: () => at,
    advance(ms) { at += ms },
  }
}

const t0 = clock('2026-12-01T00:00:00.000Z')
const store = createEpisodeStore({ file, now: t0.now })

console.log('\n# 事实身份：kind + 主题')

check('有冒号主题时用主题做身份（换值算同一条）', () => {
  assert.equal(factKey('工具', 'python: /usr/bin/python3'), factKey('工具', 'python: /opt/py'))
  assert.notEqual(factKey('工具', 'git: /usr/bin/git'), factKey('工具', 'python: /usr/bin/python3'))
})

check('没有主题时退回全文（不同的事不被误合）', () => {
  assert.notEqual(factKey('环境', '找到 3 个 python 环境'), factKey('环境', '找到 2 个 python 环境'))
})

console.log('\n# episode 溯源与失效而非删除')

const first = store.recordEpisode({
  source: 'operation_memory',
  trigger: 'refresh',
  session: 's1',
  items: [
    { kind: '工具', text: 'python: /usr/bin/python3' },
    { kind: '工具', text: 'git: /usr/bin/git' },
  ],
})
t0.advance(86_400_000)

check('一次扫描 = 一条 episode，事实都指向它', () => {
  assert.match(first.episodeId, /^[0-9a-f]{12}$/)
  const facts = store.facts()
  assert.equal(facts.length, 2)
  assert.ok(facts.every(fact => fact.episode === first.episodeId))
  assert.ok(facts.every(fact => fact.validUntil === null))
})

check('注入段带得出溯源（episode 短号 + 日期）', () => {
  const text = store.render()
  assert.match(text, /^\[记忆\] 环境事实（确定性扫描，非模型推断）/)
  assert.ok(text.includes(`来源 ${first.episodeId.slice(0, 6)} · 2026-12-01`))
  assert.ok(text.includes('- 工具：python: /usr/bin/python3'))
})

const oldSnapshot = store.facts().find(fact => fact.text.startsWith('python'))

const second = store.recordEpisode({
  source: 'operation_memory',
  trigger: 'refresh',
  session: 's1',
  items: [
    { kind: '工具', text: 'python: /opt/py311' },
    { kind: '工具', text: 'git: /usr/bin/git' },
  ],
})

check('同一主题换值：旧事实被 close（失效而非删除）', () => {
  assert.equal(second.closed, 2, 'python 与 git 都被新一次观测取代（git 同值也续期）')
  const active = store.facts()
  assert.equal(active.length, 2)
  assert.ok(!active.some(fact => fact.text === 'python: /usr/bin/python3'), '旧值不再出现在有效事实里')
  assert.ok(active.some(fact => fact.text === 'python: /opt/py311'))
})

check('当时为真：asOf 能查回旧判断的依据链', () => {
  const asOf = store.asOf('2026-12-01T12:00:00.000Z')
  assert.equal(asOf.length, 2)
  assert.ok(asOf.some(fact => fact.text === 'python: /usr/bin/python3'))
  const superseded = store.facts({ includeClosed: true }).find(fact => fact.id === oldSnapshot.id)
  assert.equal(superseded.validUntil, '2026-12-02T00:00:00.000Z')
  assert.match(superseded.supersededBy, /^[0-9a-f]{12}$/)
})

check('episode 记录倒序可读（最近一次扫描在最前）', () => {
  const episodes = store.episodes()
  assert.equal(episodes.length, 2)
  assert.equal(episodes[0].id, second.episodeId)
  assert.equal(episodes[0].source, 'operation_memory')
})

console.log('\n# 有效期：旧观测不装新鲜')

check('超过 maxAgeMs 的事实标「过期未复核」，仍然列出（不静默丢）', () => {
  t0.advance(40 * 86_400_000)
  const text = store.render({ maxAgeMs: 30 * 86_400_000 })
  assert.match(text, /过期未复核/)
  assert.match(text, /40 天前/)
  assert.ok(text.includes('python: /opt/py311'), '过期不等于删除，仍要让人看到')
})

check('新一次扫描续期后不再标过期', () => {
  store.recordEpisode({
    source: 'operation_memory',
    trigger: 'refresh',
    session: 's1',
    items: [
      { kind: '工具', text: 'python: /opt/py311' },
      { kind: '工具', text: 'git: /usr/bin/git' },
    ],
  })
  const text = store.render({ maxAgeMs: 30 * 86_400_000 })
  assert.doesNotMatch(text, /过期未复核/)
})

console.log('\n# 落盘与容错')

check('文件化存储可重新装载（跨进程仍查得回来）', () => {
  const reopened = createEpisodeStore({ file, now: t0.now })
  assert.equal(reopened.facts().length, 2)
  assert.equal(reopened.episodes().length, 3)
  assert.ok(readFileSync(file, 'utf8').split('\n').filter(Boolean).length >= 6)
})

check('坏行被跳过，不连累其它记录', () => {
  writeFileSync(file, '{bad json\n', { flag: 'a' })
  const reopened = createEpisodeStore({ file, now: t0.now })
  assert.equal(reopened.facts().length, 2)
})

check('项目根不存在时退化为进程内存储，不抛错', () => {
  const inMemory = createEpisodeStore({ file: '', now: t0.now })
  inMemory.recordEpisode({ items: [{ kind: '工具', text: 'node: /usr/bin/node' }] })
  assert.equal(inMemory.facts().length, 1)
  assert.match(inMemory.render(), /node: \/usr\/bin\/node/)
})

console.log('\n# 与 digest 接线：渲染读的是「当前有效事实」')

check('digest 调内核后记 episode，并渲染带溯源的注入段', async () => {
  const calls = []
  const backend = {
    available: true,
    async start() { return true },
    async call(name, args) {
      calls.push({ name, args })
      return {
        context: {
          memory_digest: {
            items: [
              { kind: '工具', text: 'python: /usr/bin/python3' },
              { kind: '工具', text: 'git: /usr/bin/git' },
            ],
          },
        },
      }
    },
  }
  const local = createEpisodeStore({ file: '', now: t0.now })
  const digest = createMemoryDigest({ backend, projectRoot: () => '/proj', ttlMs: 0, episodeStore: local })
  const text = await digest()
  assert.equal(calls[0].name, 'coderef_operation_memory')
  assert.match(text, /python: \/usr\/bin\/python3/)
  assert.match(text, /来源 [0-9a-f]{6}/)
  assert.equal(local.facts().length, 2)
})

check('内核失败时保留上一次的注入段（不返回空）', async () => {
  let fail = false
  const backend = {
    available: true,
    async start() { return true },
    async call() {
      if (fail) throw new Error('内核断开')
      return { memory_digest: { items: [{ kind: '工具', text: 'git: /usr/bin/git' }] } }
    },
  }
  const local = createEpisodeStore({ file: '', now: t0.now })
  const digest = createMemoryDigest({ backend, projectRoot: () => '/proj', ttlMs: 0, episodeStore: local })
  const good = await digest()
  fail = true
  const after = await digest()
  assert.equal(after, good, '失败不能让已学到的记忆消失')
})

check('episode 落盘根跟随 projectRoot 函数：父工作区下探到子项目 B 后写 B 的账本，不再写父根 A', async () => {
  const parentA = mkdtempSync(join(tmpdir(), 'coderef-memory-a-'))
  const childB = mkdtempSync(join(tmpdir(), 'coderef-memory-b-'))
  let current = parentA
  const backend = {
    available: true,
    async start() { return true },
    async call() {
      return { memory_digest: { items: [{ kind: '工具', text: 'python: /usr/bin/python3' }] } }
    },
  }
  const digest = createMemoryDigest({ backend, projectRoot: () => current, ttlMs: 0 })
  const fileA = join(parentA, '.coderef', 'dsh', 'memory-episodes.jsonl')
  const fileB = join(childB, '.coderef', 'dsh', 'memory-episodes.jsonl')
  try {
    await digest()
    assert.equal(existsSync(fileA), true, 'A 根存在时先写 A 的账本')
    assert.equal(existsSync(fileB), false)
    const ledgerA = readFileSync(fileA, 'utf8')
    // 父工作区下探到子项目 B：projectRoot 函数改指 B，之后 episode 必须落到 B
    current = childB
    await digest()
    assert.equal(existsSync(fileB), true, '切到 B 后 episode 必须写到 B，不能仍写父根 A')
    assert.equal(readFileSync(fileA, 'utf8'), ledgerA, 'A 的账本不再追加 B 的扫描')
    const ledgerB = readFileSync(fileB, 'utf8')
    assert.match(ledgerB, /operation_memory/, 'B 的账本记下这次扫描的来源')
    assert.ok(ledgerB.trim().split('\n').length >= 2, 'B 的账本同时有 episode 与事实记录')
  } finally {
    rmSync(parentA, { recursive: true, force: true })
    rmSync(childB, { recursive: true, force: true })
  }
})

console.log(`\n${passed} checks passed`)
