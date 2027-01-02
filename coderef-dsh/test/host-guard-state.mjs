/**
 * R9 / F1（开关）：宿主侧状态桥 src/guards/host-state.js。
 *
 *  - 宿主变更守卫保护过的写入落盘后，把与内核 session_guard.git_fingerprint
 *    同口径的 head / dirty / changed_files 写进 `.coderef/session_state.json`
 *    的 host_guard_fingerprint（保留 facts 等其它键）；非 git 目录不写。
 *  - 前置闸门 block 档是显式 opt-in：默认/ warn 不碰 guard_config.json；
 *    block 合并写入并保留已有 query / gates。
 *
 * 需要本机 git；没有 git 时输出 skipped + 原因并 exit 0（不报 PASS）。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createHostGuardRecorder,
  hostGuardFingerprint,
  recordHostGuardFingerprint,
  writePreconditionMode,
} from '../src/guards/host-state.js'

let gitOk = true
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' })
} catch {
  // 没有 git：打印 skipped: 原因并显式 SKIP（不是失败，也不伪造指纹）
  console.log('\nskipped: 本机没有可用的 git（host-state 只记录真实 git 指纹，不伪造）')
  gitOk = false
}
if (!gitOk) process.exit(0)

const dirs = []
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'coderef-host-state-'))
  dirs.push(dir)
  return dir
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

function makeRepo() {
  const root = tmp()
  git(root, 'init')
  writeFileSync(join(root, 'a.txt'), 'a = 1\n', 'utf8')
  git(root, 'add', 'a.txt')
  git(root, '-c', 'user.name=CodeRef', '-c', 'user.email=coderef@local', 'commit', '-m', 'init')
  return root
}

const porcelainCount = root => git(root, 'status', '--porcelain', '--untracked-files=all')
  .split(/\r?\n/)
  .filter(line => line.trim().length > 0).length

async function main() {
  console.log('\n# R9 宿主管卫指纹写入会话状态')
  await check('脏工作区：写入 host_guard_fingerprint 与内核同口径且保留 facts', () => {
    const root = makeRepo()
    writeFileSync(join(root, 'a.txt'), 'a = 2\n', 'utf8')
    const stateFile = join(root, '.coderef', 'session_state.json')
    mkdirSync(join(root, '.coderef'), { recursive: true })
    writeFileSync(stateFile, JSON.stringify({
      facts: { memory_recovered_at: { at: '2026-01-01T00:00:00', value: null } },
      last_guard: { at: '2026-01-01T00:00:00' },
    }), 'utf8')

    const stamped = recordHostGuardFingerprint(root)
    assert.ok(stamped !== null)
    const state = JSON.parse(readFileSync(stateFile, 'utf8'))
    assert.deepEqual(state.facts, { memory_recovered_at: { at: '2026-01-01T00:00:00', value: null } })
    assert.deepEqual(state.last_guard, { at: '2026-01-01T00:00:00' })
    assert.equal(state.host_guard_fingerprint.head, git(root, 'rev-parse', 'HEAD').trim())
    assert.equal(state.host_guard_fingerprint.dirty, true)
    assert.equal(state.host_guard_fingerprint.changed_files, porcelainCount(root))
    assert.ok(!Number.isNaN(Date.parse(state.host_guard_fingerprint.at)))
    // 不冒充内核自己的记录
    assert.equal('last_guard_fingerprint' in state, false)
  })

  await check('非 git 目录：什么也不写（不伪造指纹）', () => {
    const root = tmp()
    assert.equal(hostGuardFingerprint(root), null)
    assert.equal(recordHostGuardFingerprint(root), null)
    assert.equal(existsSync(join(root, '.coderef', 'session_state.json')), false)
    assert.equal(recordHostGuardFingerprint(''), null)
  })

  await check('recorder：防抖后写入；flush 同步返回指纹；dispose 清掉待执行', async () => {
    const root = makeRepo()
    writeFileSync(join(root, 'a.txt'), 'a = 3\n', 'utf8')
    const recorder = createHostGuardRecorder({ projectRoot: () => root, delayMs: 10 })
    recorder.schedule()
    recorder.schedule() // 合并
    assert.equal(recorder.status().pending, true)
    await new Promise(resolve => setTimeout(resolve, 120))
    const status = recorder.status()
    assert.equal(status.pending, false)
    assert.ok(status.lastFingerprint !== null)
    assert.equal(status.lastFingerprint.head, git(root, 'rev-parse', 'HEAD').trim())
    assert.equal(status.lastError, '')
    const flushed = recorder.flush()
    assert.ok(flushed !== null && flushed.dirty === true)
    recorder.schedule()
    recorder.dispose()
    assert.equal(recorder.status().pending, false)
  })

  console.log('\n# F1 开关：guard_config preconditions.mode=block 只在显式 opt-in 时写')
  await check('warn / 缺省：不写 guard_config.json', () => {
    const root = tmp()
    assert.equal(writePreconditionMode(root, 'warn'), false)
    assert.equal(writePreconditionMode(root, undefined), false)
    assert.equal(existsSync(join(root, '.coderef', 'guard_config.json')), false)
  })

  await check('block：写入 preconditions.mode=block；重复调用不再改写', () => {
    const root = tmp()
    assert.equal(writePreconditionMode(root, 'block'), true)
    const file = join(root, '.coderef', 'guard_config.json')
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(cfg.preconditions.mode, 'block')
    assert.equal(writePreconditionMode(root, 'block'), false)
  })

  await check('block：合并写入，保留已有 query 与 gates 配置', () => {
    const root = tmp()
    mkdirSync(join(root, '.coderef'), { recursive: true })
    const file = join(root, '.coderef', 'guard_config.json')
    writeFileSync(file, JSON.stringify({
      query: { mode: 'block', stale_minutes: 5 },
      preconditions: { gates: { 'G-A': 'off' } },
    }), 'utf8')
    assert.equal(writePreconditionMode(root, 'block'), true)
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(cfg.preconditions.mode, 'block')
    assert.deepEqual(cfg.preconditions.gates, { 'G-A': 'off' })
    assert.deepEqual(cfg.query, { mode: 'block', stale_minutes: 5 })
  })

  await check('损坏的 guard_config.json 不覆盖用户文件，返回 false', () => {
    const root = tmp()
    mkdirSync(join(root, '.coderef'), { recursive: true })
    const file = join(root, '.coderef', 'guard_config.json')
    writeFileSync(file, '{ not json', 'utf8')
    assert.equal(writePreconditionMode(root, 'block'), false)
    assert.equal(readFileSync(file, 'utf8'), '{ not json')
  })

  console.log(`\n${passed} checks passed`)
}

main()
  .catch(error => {
    console.error(`FAIL: ${String(error?.stack ?? error)}`)
    process.exitCode = 1
  })
  .finally(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
