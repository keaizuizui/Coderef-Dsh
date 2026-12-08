/**
 * Docs-claims: every "already implemented / already fixed / PASS" claim in the
 * docs must have a machine-checkable piece of evidence, or the claim is a
 * positive conclusion on zero data — the exact failure mode this project
 * exists to prevent.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const modsRoot = dirname(here)
const claims = JSON.parse(readFileSync(join(modsRoot, 'docs-claims.json'), 'utf8'))

let passed = 0
const failures = []
/** 每条失败都把 label（含 claim 名）记账，退出码由 failures 决定。 */
const check = (label, fn) => {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push(`${label}：${error.message}`)
    process.exitCode = 1
    console.log(`  NOT OK  ${label} — ${error.message}`)
  }
}

check('the claim registry is non-empty and bounded', () => {
  assert.ok(Array.isArray(claims) && claims.length >= 5 && claims.length <= 20)
})

/** 逐条核对 claim 的证据；定位由 check 的字面量 label（含 claim 名）提供。 */
const verifyClaim = (index) => {
  const { evidence } = claims[index]
  assert.ok(evidence && typeof evidence.file === 'string' && evidence.file.length > 0,
    '证据 file 必须给出')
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
// 每条 check 都是真断言，verifyClaim 对证据做 contains / mustContain / mustNotContain 核对。
for (let index = 0; index < claims.length; index += 1) {
  check(`claim ${String(index + 1).padStart(2, '0')} — ${claims[index].claim}`, () => verifyClaim(index))
}

console.log(`\n${passed} checks passed`)
if (failures.length > 0) {
  console.log('\n不可信的声明（正文说"已"，证据说"未"）：')
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(1)
}
