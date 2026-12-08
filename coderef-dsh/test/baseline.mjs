/**
 * 基线自动建立的验证。
 *
 * 这个模块的价值全在三条纪律上，所以测试也锁这三条：
 * 不阻塞、不重复建、不误判新鲜度。
 * 这里全部用注入的假 call / 真临时目录，不碰真内核、不跑真审计。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, utimesSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { latestFindings, looksStale, ensureBaseline, resetBaselineState } from '../src/resident/baseline.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 造一个带 .coderef/audit_findings 的临时项目。 */
function makeProject({ findings = true, ageMs = 60_000 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'baseline-test-'))
  const meta = join(root, '.coderef')
  mkdirSync(meta, { recursive: true })
  if (findings) {
    const file = join(meta, 'audit_findings_abc.json')
    writeFileSync(file, '{"findings":[]}')
    const t = (Date.now() - ageMs) / 1000
    utimesSync(file, t, t)
  }
  // 造一个 mods 目录，用来判断是否过期
  mkdirSync(join(root, 'mods'), { recursive: true })
  return root
}

check('latestFindings：没有产物时返回 null', () => {
  const root = mkdtempSync(join(tmpdir(), 'bl-empty-'))
  assert.equal(latestFindings(root), null)
})

check('latestFindings：多份产物取最新的', () => {
  const root = makeProject({ findings: false })
  const dir = join(root, '.coderef')
  const old = join(dir, 'audit_findings_old.json')
  const fresh = join(dir, 'audit_findings_new.json')
  writeFileSync(old, '{}')
  writeFileSync(fresh, '{}')
  const oldT = (Date.now() - 120_000) / 1000
  utimesSync(old, oldT, oldT)
  assert.equal(latestFindings(root).path, fresh)
})

check('latestFindings：忽略非 findings 文件', () => {
  const root = makeProject({ findings: false })
  const dir = join(root, '.coderef')
  writeFileSync(join(dir, 'scope.json'), '{}')
  writeFileSync(join(dir, 'peer_summary.json'), '{}')
  assert.equal(latestFindings(root), null)
})

check('looksStale：基线比代码新时不 stale', () => {
  const root = makeProject()
  const baseline = latestFindings(root)
  const t = (Date.now() - 300_000) / 1000
  utimesSync(join(root, 'mods'), t, t)
  assert.equal(looksStale(root, baseline.mtimeMs), false)
})

check('looksStale：代码比基线新时 stale', () => {
  const root = makeProject({ ageMs: 300_000 })
  const baseline = latestFindings(root)
  utimesSync(join(root, 'mods'), new Date(), new Date())
  assert.equal(looksStale(root, baseline.mtimeMs), true)
})

check('ensureBaseline：已有新鲜基线时不起任务', () => {
  resetBaselineState()
  const root = makeProject()
  const t = (Date.now() - 300_000) / 1000
  utimesSync(join(root, 'mods'), t, t)
  let called = 0
  const result = ensureBaseline({ call: () => { called += 1; return Promise.resolve({}) }, projectRoot: () => root })
  assert.equal(result.started, false)
  assert.match(result.reason, /已有新鲜基线/)
  assert.equal(called, 0)
})

check('ensureBaseline：无基线时后台启动，且不阻塞（返回时 call 未完成）', () => {
  resetBaselineState()
  const root = makeProject({ findings: false })
  let args = null
  let finished = false
  const result = ensureBaseline({
    call: (tool, a) => {
      args = a
      return new Promise(() => {}).finally(() => { finished = true })
    },
    projectRoot: () => root,
  })
  // 关键：函数已返回，而 call 还挂着 —— 证明没阻塞
  assert.equal(result.started, true)
  assert.match(result.reason, /首次/)
  assert.equal(finished, false)
  assert.equal(args.strategy, 'full')
})

check('ensureBaseline：同一项目并发只建一次', () => {
  resetBaselineState()
  const root = makeProject({ findings: false })
  const first = ensureBaseline({ call: () => new Promise(() => {}), projectRoot: () => root })
  const second = ensureBaseline({ call: () => new Promise(() => {}), projectRoot: () => root })
  assert.equal(first.started, true)
  assert.equal(second.started, false)
  assert.match(second.reason, /已有建图任务在跑/)
})

check('ensureBaseline：无项目根或内核不可用时安全跳过', () => {
  resetBaselineState()
  assert.equal(ensureBaseline({ call: () => Promise.resolve({}), projectRoot: () => '' }).started, false)
  assert.equal(ensureBaseline({ call: null, projectRoot: () => '/x' }).started, false)
})

check('ensureBaseline：建图失败不抛，只记日志', async () => {
  resetBaselineState()
  const root = makeProject({ findings: false })
  const messages = []
  const result = ensureBaseline({
    call: () => Promise.reject(new Error('kernel down')),
    projectRoot: () => root,
    log: msg => messages.push(msg),
  })
  assert.equal(result.started, true)
  await new Promise(resolve => setTimeout(resolve, 30))
  const joined = messages.join('\n')
  assert.match(joined, /建基线失败/)
  assert.match(joined, /kernel down/)
})

console.log(`\n  ${passed} checks passed`)
