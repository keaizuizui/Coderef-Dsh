/**
 * `scripts/verify-dsh-030.mjs` 的诚实性：没装宿主时必须说 SKIP，不许说 PASS。
 *
 * 这个脚本是给「手上有一份 dsh 0.3 发行」的人用的手工验证，跑不进 run-all 的
 * 自动矩阵。它唯一的风险是变成一声不响的成功：缺环境时退出码 0，如果输出里
 * 又出现「checks passed」，看日志的人就会以为 0.3 接缝已验证过。
 *
 * 所以这里锁住两件事：缺环境时输出「skipped」且**不出现**「checks passed」；
 * 脚本文件本身必须还在（被误删时这条会红，而不是悄无声息地少一个入口）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(PKG, 'scripts', 'verify-dsh-030.mjs')

let passed = 0
const failures = []

function check(label, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push(label)
    process.exitCode = 1
    console.log(`  NOT OK  ${label}\n    ${String(error?.message ?? error).replace(/\n/g, '\n    ')}`)
  }
}

console.log('\n# 0.3 手工验证脚本的降级语义')
{
  check('脚本存在', () => {
    assert.ok(existsSync(SCRIPT), '缺少 scripts/verify-dsh-030.mjs：0.3 接缝就没有可复跑的入口')
  })

  check('没有 DSH_030_ROOT 时明确 SKIP，且不冒充通过', () => {
    const env = { ...process.env }
    delete env.DSH_030_ROOT
    // spawnSync 不抛：退出码与输出都拿得到，无需 try/catch 吞异常。
    const run = spawnSync(process.execPath, [SCRIPT], { cwd: PKG, env, encoding: 'utf8' })
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
    assert.equal(run.status, 0, `缺环境应当以 0 退出（SKIP 不是失败），实际 ${run.status}\n${output.slice(0, 300)}`)
    assert.match(output, /skipped/i, `缺环境没写 skipped：${output.slice(0, 200)}`)
    assert.match(output, /不是 PASS/, '缺环境时必须写明「这不是 PASS」')
    assert.ok(!/checks passed/.test(output), '缺环境却打出了 checks passed：这会把没跑算成跑过')
  })
}

console.log(`\n合计：通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) process.exitCode = 1
console.log(`\n${passed} checks passed`)
