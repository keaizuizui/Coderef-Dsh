/**
 * 声明收紧（P0）：工具参数 schema 的「不可表达优于不可违反」。
 *
 * 理念来自 ClearAI 的机制纪律（本身是我们的既有原则「机制优于劝告」）：
 * 只写在提示词里的约束不算机制。落到工具声明上，两条必须由 schema 硬性写死：
 *
 *   1. 任何带 `parameters` 的工具声明都必须 `additionalProperties: false`
 *      —— 让模型「塞一个未声明的参数」在协议层就写不出来（而不是靠它自觉）。
 *      （`tool-contract-matrix.mjs` 的 M3 只查「存在这个字段」，这里收紧到
 *      必须是 false。）
 *   2. 凡有 `action` 参数的工具，`action` 必须带 `enum` 非空
 *      —— 让模型「自造一个动作」在协议层写不出来。
 *
 * 说明：无 `parameters` 的声明（如 blocked / spill 这类纯透传）不在此列。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..')
const DECL_DIR = join(PKG, 'src', 'tools', 'declarations')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const files = readdirSync(DECL_DIR).filter(name => name.endsWith('.js')).sort()
const texts = new Map(files.map(name => [name, readFileSync(join(DECL_DIR, name), 'utf8')]))

console.log(`# 扫描 ${files.length} 个声明文件`)

check('所有带 parameters 的声明都写死了 additionalProperties: false', () => {
  const offenders = []
  for (const [name, text] of texts) {
    // 只在声明里出现 parameters：{ ... type: 'object' ... properties ... } 的才算。
    const hasParams = /parameters:\s*\{[\s\S]{0,80}?type:\s*'object'/.test(text)
    if (!hasParams) continue
    if (!/additionalProperties:\s*false/.test(text)) offenders.push(name)
  }
  assert.deepEqual(offenders, [], `这些声明的 parameters 缺 additionalProperties: false（模型可塞未声明参数）：${offenders.join(', ')}`)
})

check('所有带 parameters 的声明都有 properties（且不是空对象）', () => {
  const offenders = []
  for (const [name, text] of texts) {
    const hasParams = /parameters:\s*\{[\s\S]{0,80}?type:\s*'object'/.test(text)
    if (!hasParams) continue
    if (!/properties:\s*\{/.test(text)) offenders.push(name)
  }
  assert.deepEqual(offenders, [], `parameters.type=object 却无 properties：${offenders.join(', ')}`)
})

check('凡有 action 参数的声明，action 必须带非空 enum（自造动作写不出来）', () => {
  const offenders = []
  for (const [name, text] of texts) {
    const hasAction = /properties:\s*\{[\s\S]*?\baction:\s*\{[\s\S]*?\}/.test(text)
    if (!hasAction) continue
    const actionBlock = /action:\s*\{([\s\S]*?)\n\s{0,8}\}/.exec(text)
    if (!actionBlock) continue
    if (!/enum:\s*\[[^\]]+\]/.test(actionBlock[1])) {
      // 有些声明把 action 的 enum 指向常量数组（如 WHITELIST_READ_ACTIONS），
      // 这同样算「协议层写死」，只需确认该常量确实是一个固定数组。
      const refsConst = /enum:\s*[A-Z_][A-Z0-9_]*\b/.test(actionBlock[1])
      if (!refsConst) offenders.push(name)
      continue
    }
  }
  assert.deepEqual(offenders, [], `action 无 enum（模型可自造动作）：${offenders.join(', ')}`)
})

check('无 parameters 的声明确实是「不要参数」的那类（不塞空 parameters 绕过本检查）', () => {
  const noParams = files.filter(name => !/parameters:/.test(texts.get(name)))
  // 允许清单：这三类本来就无参数声明。新增无参数声明需要显式加到这里（防悄悄绕过）。
  const allowed = new Set(['blocked.js', 'spill.js', 'host-tool-output.js'])
  const unexpected = noParams.filter(name => !allowed.has(name))
  assert.deepEqual(unexpected, [], `这些文件没有 parameters（若确实无参请加入允许清单并说明）：${unexpected.join(', ')}`)
})

console.log(`\n${passed} checks passed`)
