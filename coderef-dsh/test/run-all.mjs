/**
 * 跑全部 test/*.mjs，逐文件输出 exit code、耗时与通过数。
 *
 *   node test/run-all.mjs
 *   TEST_TIMEOUT_MS=600000 node test/run-all.mjs
 *   node test/run-all.mjs --timeout-ms=600000
 *
 * 超时单列 TIMEOUT（不混进 FAIL），但和 FAIL 一样让本脚本以非 0 退出。
 * 退出 0 却没有可解析通过数（典型：只 print 一行 ok、0 断言的假用例）单列 NOCHECK，
 * 不混进 PASS，并同样计入非零退出（与 TIMEOUT 一致，不可被忽略）。
 */
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(TEST_DIR)
const REPO_ROOT = resolve(ROOT, '..', '..')
const KERNEL_HOME = resolve(process.env.CODEREF_HOME ?? join(REPO_ROOT, 'mods', 'coderef-ai'))
const SELF = 'run-all.mjs'

const arg = process.argv.find(a => a.startsWith('--timeout-ms='))
// 比包装层 ceiling（300_000 ms）多 30s 收尾余量：一次丢单先被包装层 300s 拒掉并
// 记 FAIL，而不是整文件被本层的 300s 杀成 TIMEOUT（D48）。
const timeoutMs = Number(arg?.split('=')[1] ?? process.env.TEST_TIMEOUT_MS ?? 330_000)

const files = readdirSync(TEST_DIR)
  .filter(name => name.endsWith('.mjs') && name !== SELF)
  .sort()

/**
 * 需要显式 flag 才做断言的文件。
 *
 * interpret-repro 默认是诊断器（打印现象、0 断言、报 skipped），
 * 不传 --assert-clean 就会被归成 SKIP；全量里应当按真断言跑，
 * 否则每次都要人肉记得加 flag。缺内核时它会如实 FAIL，和别的真内核用例一致。
 */
const FILE_ARGS = { 'interpret-repro.mjs': ['--assert-clean'] }

const displayWidth = text => [...text].reduce(
  (n, ch) => n + (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1),
  0,
)
const pad = (text, n) => text + ' '.repeat(Math.max(0, n - displayWidth(text)))
const passCount = output => {
  const all = [...output.matchAll(/(\d+)\s*(?:checks passed|passed|项通过)/g)].map(m => Number(m[1]))
  // 取最后一次而非最大值：子套件/夹具打印的「N checks passed」出现在自己的计数之前，
  // max 会把别人的大数当成本文件的通过数（假绿），末次输出才是该文件自己的合计。
  return all.length > 0 ? all[all.length - 1] : '-'
}
const tail = (text, n = 12) => text.trimEnd().split('\n').slice(-n).join('\n')
/**
 * 整文件跳过：用例打印**顶格** `skipped: <原因>` 后以 0 退出。
 * R2：旧式 `/^\s*skipped\s*:/m` 允许缩进、且 `\s` 含换行，会把行内
 * `  -- skipped:` 乃至打印在字符串里的 `skipped:` 误判成整文件跳过——
 * 一旦误判，该文件里的 FAIL 会被吞成 SKIP 且不计入退出码。
 * 现在只认行首（允许空格/Tab 缩进但不允许换行），并要求原因非空。
 */
const SKIPPED = /^[ \t]*skipped\s*:[^\n]*$/m
/**
 * R2 的第二道闸：整文件 SKIP 之后不能再打印 `N checks passed`。
 * 若两者同时出现，说明这个文件只是部分跳过，仍应按通过数判定。
 */
const hasSkipAndChecks = output => SKIPPED.test(output)
  && /(\d+)\s*(?:checks passed|passed|项通过)/.test(output)

const column = { file: Math.max(22, ...files.map(f => displayWidth(f))), result: 8, time: 10, checks: 8 }
const row = (file, result, time, checks) =>
  `${pad(file, column.file)} | ${pad(result, column.result)} | ${pad(time, column.time)} | ${pad(String(checks), column.checks)}`

console.log(`# 全量测试（超时阈值 ${timeoutMs} ms）\n`)
const kernelRel = relative(REPO_ROOT, KERNEL_HOME)
console.log(`# 实际 boot 的 kernel cwd（CODEREF_HOME）: ${KERNEL_HOME}`)
assert(!isAbsolute(kernelRel) && kernelRel !== '..' && !kernelRel.startsWith(`..${sep}`),
  `kernel cwd ${KERNEL_HOME} 不在本仓库 ${REPO_ROOT} 内（可能连到另一空间的代码）`)
console.log('  ok  kernel cwd 断言：落在本仓库内\n')
console.log(row('文件', '结果', '耗时', '通过数'))
console.log(`${'-'.repeat(column.file)}-+-${'-'.repeat(column.result)}-+-${'-'.repeat(column.time)}-+-${'-'.repeat(column.checks)}`)

const totals = { PASS: 0, FAIL: 0, SKIP: 0, TIMEOUT: 0, NOCHECK: 0, checks: 0, ms: 0 }
const problems = []

for (const file of files) {
  const started = Date.now()
  const result = spawnSync(process.execPath, [join(TEST_DIR, file), ...(FILE_ARGS[file] ?? [])], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
    env: process.env,
  })
  const elapsed = Date.now() - started
  totals.ms += elapsed
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  const timedOut = result.error?.code === 'ETIMEDOUT' || (result.signal === 'SIGTERM' && elapsed >= timeoutMs)
  const skipped = !timedOut && result.status === 0
    && SKIPPED.test(output) && !hasSkipAndChecks(output)
  const checks = passCount(output)
  // R1：PASS 必须同时满足——退出码 0、有可解析通过数**且 > 0**、无整文件 skipped:。
  // 旧式 `0 checks passed`（全违规/全跳过的用例也会打印）曾被当作 PASS，
  // 正好绕过第五态的立意；现在 0 与 '-' 同归 NOCHECK。
  const noChecks = checks === '-' || checks === 0
  const status = timedOut ? 'TIMEOUT'
    : skipped ? 'SKIP'
      : result.status !== 0 ? 'FAIL'
        : noChecks ? 'NOCHECK' : 'PASS'
  if (typeof checks === 'number') totals.checks += checks
  totals[status] += 1
  console.log(row(file, status, `${elapsed} ms`, checks))
  if (status === 'FAIL' || status === 'TIMEOUT' || status === 'NOCHECK') {
    problems.push({ file, status, output })
  }
}

console.log(`\n合计 ${files.length} 个文件：PASS ${totals.PASS} / FAIL ${totals.FAIL} / SKIP ${totals.SKIP} / TIMEOUT ${totals.TIMEOUT} / NOCHECK ${totals.NOCHECK}`)
console.log(`通过断言 ${totals.checks} 项，总耗时 ${totals.ms} ms`)

if (problems.length > 0) {
  for (const { file, status, output } of problems) {
    const note = status === 'NOCHECK' ? ' 退出 0 但无通过数，可能零断言（未记成 PASS）' : ''
    console.error(`\n--- ${file} (${status})${note} 末尾输出 ---\n${tail(output)}`)
  }
  if (totals.TIMEOUT > 0) {
    console.error('\nTIMEOUT 单列不混进 FAIL，但同样计入非零退出：冷缓存时真内核调用可能超过阈值，可用 TEST_TIMEOUT_MS 调高或分片执行。')
  }
  if (totals.NOCHECK > 0) {
    console.error('\nNOCHECK 单列不混进 PASS，但同样计入非零退出：退出码 0 却没有可解析通过数，通常说明用例零断言。')
  }
}
process.exit(totals.FAIL + totals.TIMEOUT + totals.NOCHECK > 0 ? 1 : 0)
