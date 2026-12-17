/**
 * Docs-claims 门：文档里每一条「已实现 / 已修 / PASS」都必须有**可执行**的证据。
 *
 * 为什么从「子串匹配」改成「行为断言」：旧版读证据文件、看它是否包含某段字符串。
 * 那段字符串可能出现在注释、已被删除的分支、或一句否定句里——声明是绿是红，
 * 取决于证据文件里有没有那几个字，而不是取决于系统真的那样做。
 *
 * 现在的证据有两种：
 *   1. behavior：`{ test, label, args?, requiresKernel? }`——真的把那个测试文件跑一遍，
 *      要求退出码 0，并且输出里出现该 label 的 `ok` 行。行为不改，声明就红。
 *   2. static：`{ file, contains|mustContain|mustNotContain }`——只用于源码级不变量
 *      （补丁符号、schema 禁用写法）。它本来就不是行为，继续按静态证据核对。
 *
 * 需要真内核的行为证据标 `requiresKernel`：内核不可用时明确写「未执行，不计通过」，
 * 不冒充 PASS；同一个测试文件在一次运行里只 spawn 一次。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
/** 仓库根：`docs-claims.json` 与各子包都在这一层。 */
const modsRoot = dirname(here)
const claims = JSON.parse(readFileSync(join(modsRoot, 'docs-claims.json'), 'utf8'))

/**
 * 内核定位与各测试一致：`<仓库根>/../mods/coderef-ai`（可用 CODEREF_HOME 覆盖）。
 * 不能直接用 `<仓库根>/coderef-ai`——那会让本门在宿主测试环境下误判「内核可用」，
 * 去跑一个自己也会 skip 的用例。
 */
const KERNEL_HOME = process.env.CODEREF_HOME ?? join(dirname(modsRoot), 'mods', 'coderef-ai')
const kernelReady = existsSync(join(KERNEL_HOME, 'core', 'mcp_server.py'))

let passed = 0
const failures = []
const SKIP = Symbol('skip')
/** 每条失败都把 label（含 claim 名）记账，退出码由 failures 决定。 */
const check = (label, fn) => {
  let outcome
  try {
    outcome = fn()
  } catch (error) {
    failures.push(`${label}：${error.message}`)
    process.exitCode = 1
    console.log(`  NOT OK  ${label} — ${error.message}`)
    return
  }
  if (outcome === SKIP) {
    console.log(`  --      ${label} — 内核不可用，行为断言未执行（不计通过）`)
    return
  }
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 同一测试文件只跑一次（多个 claim 可能指向同一个文件）。 */
const TEST_CACHE = new Map()
const escapeRegExp = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * @param {string} rel 相对仓库根
 * @param {string[]} args
 * @returns {{ status: number, output: string, timedOut: boolean }}
 */
function runTest(rel, args) {
  const key = `${rel} ${args.join(' ')}`
  if (TEST_CACHE.has(key)) return TEST_CACHE.get(key)
  const result = spawnSync(process.execPath, [join(modsRoot, rel), ...args], {
    cwd: here,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
    env: process.env,
  })
  const value = {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    timedOut: result.error?.code === 'ETIMEDOUT',
  }
  TEST_CACHE.set(key, value)
  return value
}

check('the claim registry is non-empty and bounded', () => {
  assert.ok(Array.isArray(claims) && claims.length >= 5 && claims.length <= 20)
})

/** 逐条核对 claim 的证据；定位由 check 的字面量 label（含 claim 名）提供。 */
const verifyClaim = (index) => {
  const { evidence } = claims[index]
  assert.ok(evidence && typeof evidence === 'object', '证据必须给出')

  // ① 行为证据：真的跑那个测试文件，并要求对应断言行出现。
  if (typeof evidence.test === 'string' && evidence.test.length > 0) {
    if (evidence.requiresKernel === true && !kernelReady) return SKIP
    const args = Array.isArray(evidence.args) ? evidence.args.map(String) : []
    const result = runTest(evidence.test, args)
    assert.ok(!result.timedOut, `${evidence.test} 超时（${args.join(' ')}）`)
    assert.equal(result.status, 0, `${evidence.test} 退出码 ${result.status}：\n${result.output.slice(-800)}`)
    if (typeof evidence.label === 'string' && evidence.label.length > 0) {
      const pattern = new RegExp(`^[ \\t]*ok[ \\t]+.*${escapeRegExp(evidence.label)}`, 'm')
      assert.ok(pattern.test(result.output),
        `${evidence.test} 输出里没有「${evidence.label}」的 ok 行，声明缺少行为证据`)
    }
    return
  }

  // ② 静态证据：源码级不变量（符号、禁用写法），不是行为。
  assert.ok(typeof evidence.file === 'string' && evidence.file.length > 0, '证据 file 必须给出')
  let text
  try {
    text = readFileSync(join(modsRoot, evidence.file), 'utf8')
  } catch (error) {
    throw new Error(`证据文件缺失 ${evidence.file}`)
  }
  if (evidence.contains !== undefined) {
    assert.ok(text.includes(evidence.contains),
      `应包含「${evidence.contains}」但 ${evidence.file} 里没有`)
  }
  if (evidence.mustContain !== undefined) {
    assert.ok(text.includes(evidence.mustContain),
      `应包含「${evidence.mustContain}」但 ${evidence.file} 里没有`)
  }
  if (evidence.mustNotContain !== undefined) {
    assert.ok(!text.includes(evidence.mustNotContain),
      `不应再出现「${evidence.mustNotContain}」但 ${evidence.file} 里仍有`)
  }
}

// 遍历注册表本身：硬编码 20 条会在注册表缩水时于模块顶层 TypeError、扩容时静默漏检。
// label 仍是 check(...) 里的模板字面量，suite-selfaudit 的 A1 正则能认这个注册点；
// 每条 check 都是真断言：行为证据跑测试并核对 ok 行，静态证据核对 contains/must*Contain。
for (let index = 0; index < claims.length; index += 1) {
  check(`claim ${String(index + 1).padStart(2, '0')} — ${claims[index].claim}`, () => verifyClaim(index))
}

console.log(`\n${passed} checks passed`)
if (failures.length > 0) {
  console.log('\n不可信的声明（正文说"已"，证据说"未"）：')
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(1)
}
