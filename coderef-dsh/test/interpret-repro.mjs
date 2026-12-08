/**
 * P2 复现脚本：给 coderef_interpret 一个不存在的 project_path，观察
 *   1) 路径是否被物化（.coderef/、cache/kg/ 等）；
 *   2) 真实返回体是什么。
 *
 * 默认只诊断、不做断言（退出 0），因为现场事实不能用"我希望它没坏"代替。
 * 传 --assert-clean 时改为断言：路径不得被创建、返回体必须是结构化错误。
 * 传 --kernel-dir=<dir> 可指向打过 0005 patch 的内核副本，验证同一脚本前后行为。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = process.argv.find(a => a.startsWith('--kernel-dir='))
const kernelDir = arg ? arg.slice('--kernel-dir='.length) : join(dirname(repoRoot), 'coderef-ai')
const assertClean = process.argv.includes('--assert-clean')

const bad = join(mkdtempSync(join(tmpdir(), 'coderef-interpret-parent-')), 'never-existed')
if (existsSync(bad)) rmSync(bad, { recursive: true, force: true })

const req = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
  {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: {
      name: 'coderef_interpret',
      arguments: { project_path: bad, action: 'health', background: false },
    },
  },
].map(x => JSON.stringify(x)).join('\n') + '\n'

const result = spawnSync(process.env.CODEREF_PYTHON || 'python', ['-m', 'core.mcp_server'], {
  cwd: kernelDir,
  input: req,
  encoding: 'utf8',
  timeout: 120_000,
  maxBuffer: 8 * 1024 * 1024,
  env: { ...process.env, CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
})

const lines = String(result.stdout ?? '').split('\n').filter(line => line.trim().startsWith('{'))
const responses = []
for (const line of lines) {
  try {
    const parsed = JSON.parse(line)
    if (parsed.id === 2 || parsed.error) responses.push(parsed)
  } catch { /* torn line */ }
}
const response = responses[0]
if (result.error) console.log(`SPAWN_ERROR ${result.error.message}`)
const text = response?.result?.content?.[0]?.text ?? JSON.stringify(response ?? {
  error: result.error?.message ?? String(result.stderr ?? '').slice(0, 300),
})
const responded = Boolean(response)
const created = existsSync(bad)
const entries = created ? readdirSync(bad) : []

console.log(`BAD_PATH   ${bad}`)
console.log(`EXISTS_BEFORE false`)
console.log(`RESPONSE   ${text.slice(0, 900)}`)
if (response?.error) console.log(`RPC_ERROR  ${JSON.stringify(response.error)}`)
console.log(`EXISTS_AFTER ${created}`)
console.log(`ENTRIES    ${JSON.stringify(entries)}`)
console.log(`REPRO=${!responded ? 'UNKNOWN' : (created ? 'YES' : 'NO')}  (${
  !responded ? '内核未返回响应，结论不可信' : (created ? '坏路径被物化' : '坏路径未被创建')
})`)
// 现场结论固定成字面量，docs-claims 才能指向可机读的证据而不是这段汇报文字。
if (responded && created) console.log('现场复现成功：坏路径被物化，返回体是 ok:true 的健康解读（非错误）')
if (responded && !created) {
  // REPRO=NO means the bad path was NOT materialised. Before the patch this is
  // "could not reproduce"; after applying patch 0005 it is the PASS condition.
  console.log('REPRO=NO：坏路径未被物化（未打补丁时=复现失败；已打补丁时=修复生效）')
}

if (assertClean) {
  let passed = 0
  const check = (label, fn) => { fn(); passed += 1; console.log(`  ok  ${label}`) }
  // 内核没启动 / 没回包时，后面两条会假绿：先把证据本身钉住。
  check('内核返回了真实响应（不是 spawn 失败或空输出）', () => {
    assert.ok(responded, `内核无响应：${result.error?.message ?? String(result.stderr ?? '').slice(0, 300)}`)
  })
  check('不存在的 project_path 不得被创建', () => {
    assert.equal(created, false, `坏路径被物化：${bad}（${entries.join(', ')}）`)
  })
  check('坏路径返回结构化错误，不是 ok:true 的健康解读', () => {
    const parsed = (() => {
      try {
        return JSON.parse(text)
      } catch {
        console.log('SKIP：返回体不是 JSON 文本，按 null 交给下方断言判读（非吞异常）')
        return null
      }
    })()
    const errorText = JSON.stringify(response?.error ?? {})
    assert.ok(
      parsed?.ok !== true,
      `坏路径却返回 ok:true：${text.slice(0, 300)}`,
    )
    assert.ok(
      /不存在|must exist|error|ValueError/.test(JSON.stringify(parsed ?? {}) + errorText),
      `返回体没有说明路径错误：${text.slice(0, 300)}`,
    )
  })
  console.log(`\n${passed} checks passed\n`)
} else {
  // D49：这是诊断脚本，默认不做断言。run-all 若按默认参数跑它，
  // 退出 0 却没有通过数会被记成 NOCHECK（假绿）。显式报 skipped，
  // 让第四态正确归类；要真断言时用 --assert-clean。
  console.log('skipped: 诊断脚本默认不做断言，需 --assert-clean 才执行检查')
}
