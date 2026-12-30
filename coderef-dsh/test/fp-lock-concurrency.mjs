/**
 * fp-store 跨进程文件锁的真实并发测试：
 *   - 多个 `scripts/fp-entry.mjs add` 子进程同时登记不同条目，锁必须让全部新增
 *     都保留在 false-positives.json（不出现 last-writer-wins 覆盖丢条目）；
 *   - 锁被占用时 CLI 明确 fail(...) 非零退出（不吞），且不破坏已有 store；
 *   - 并发跑完不遗留 `.lock` 文件。
 * 用 process.execPath 起真实子进程，不依赖外部环境。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { fpLockPath, fpStorePath, loadFpStore } from '../src/report/fp-store.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const FP_ENTRY = fileURLToPath(new URL('../scripts/fp-entry.mjs', import.meta.url))
const REASON = '这里用参数数组调用，外部输入拼不进 shell 命令，判据在本项目不成立'

function project() {
  const root = mkdtempSync(join(tmpdir(), 'fp-lock-concurrency-'))
  mkdirSync(join(root, 'src'), { recursive: true })
  for (const [name, code] of [['a', 'alpha()'], ['b', 'beta()'], ['c', 'gamma()'], ['d', 'delta()']]) {
    writeFileSync(join(root, 'src', `${name}.js`), `${code}\n`, 'utf8')
  }
  return root
}

/** @param {string[]} args */
function runFpEntry(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FP_ENTRY, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ status: code, signal, stdout, stderr }))
  })
}

const root = project()
const cleanup = [root]
process.on('exit', () => {
  for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
})

console.log('\n# 真实子进程并发 add：锁保证不丢更新')
{
  const jobs = [
    ['CONC-SEC-01', 'src/a.js'],
    ['CONC-SEC-02', 'src/b.js'],
    ['CONC-SEC-03', 'src/c.js'],
    ['CONC-SEC-04', 'src/d.js'],
  ].map(([rule, file]) => runFpEntry([
    'add', '--rule', rule, '--file', file, '--line', '1',
    '--reason', REASON, '--source', 'human', '--root', root,
  ]))
  const results = await Promise.all(jobs)

  await check('4 个并发 CLI add 子进程全部成功退出且无栈崩', () => {
    for (const [index, result] of results.entries()) {
      assert.equal(result.status, 0, `第 ${index} 个子进程退出码 ${result.status}: ${result.stderr}`)
      assert.match(result.stdout, /已登记/)
      assert.ok(!/\n\s+at /.test(result.stderr), `不应栈崩：${result.stderr}`)
    }
  })

  await check('4 条登记全部保留在 store 里（没有 last-writer-wins 丢条目）', () => {
    const store = loadFpStore({ root })
    assert.equal(store.exists, true)
    assert.equal(store.entries.length, 4, `期望 4 条，实际 ${store.entries.length} 条`)
    const rules = new Set(store.entries.map(entry => entry.rule_id))
    for (const rule of ['CONC-SEC-01', 'CONC-SEC-02', 'CONC-SEC-03', 'CONC-SEC-04']) {
      assert.ok(rules.has(rule), `缺少并发写入的条目 ${rule}`)
    }
    assert.equal(new Set(store.entries.map(entry => entry.id)).size, 4, '条目 id 不得重复')
  })

  await check('并发跑完后不遗留 .lock 锁文件', () => {
    assert.equal(existsSync(fpLockPath(root)), false)
  })
}

console.log('\n# 锁被占用：CLI 明确失败（非零退出），不吞、不写盘')
{
  const blockedRoot = project()
  cleanup.push(blockedRoot)
  const lockPath = fpLockPath(blockedRoot)
  mkdirSync(join(blockedRoot, '.coderef', 'dsh'), { recursive: true })
  // 用当前（活着的）进程 pid 持锁：子进程不会按 ESRCH 把它当陈旧锁清掉。
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')

  const started = Date.now()
  const result = await runFpEntry([
    'add', '--rule', 'LOCK-SEC-01', '--file', 'src/a.js', '--line', '1',
    '--reason', REASON, '--source', 'human', '--root', blockedRoot,
  ])
  const elapsed = Date.now() - started

  await check('锁被占用：CLI 等待超时后非零退出，原因说明被占用/加锁失败，不写盘', () => {
    assert.equal(result.status, 64, `期望退出码 64，实际 ${result.status}: ${result.stderr}`)
    assert.match(result.stderr, /被占用|加锁失败/)
    assert.ok(!/\n\s+at /.test(result.stderr), `不应栈崩：${result.stderr}`)
    assert.ok(elapsed >= 1500, `应等待默认 2s 超时才失败（实际 ${elapsed}ms）`)
    assert.equal(existsSync(fpStorePath(blockedRoot)), false, '拿不到锁不得写 false-positives.json')
  })
}

console.log(`\n${passed} checks passed`)
