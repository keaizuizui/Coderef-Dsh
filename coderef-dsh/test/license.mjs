/**
 * 许可一致性（P1-06）：三个包只能有一个口径，且以仓库根 LICENSE 为准。
 *
 * `npm publish` 的 license 字段会被下游合规扫描当作事实；写 MIT 而实际是
 * 限制商业使用的自定义协议，等于把违约写进元数据。这里锁住：
 *   - 根 LICENSE 是《CodeRef 6.X 授权协议》；
 *   - coderef-dsh/package.json 与 coderef-ai/pyproject.toml 都用同一个 LicenseRef；
 *   - 不存在 "MIT"/"Apache"/"BSD" 之类与根协议冲突的声明；
 *   - 插件 README 说清「非 OSI、商用需授权」。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const read = path => readFileSync(path, 'utf8')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const EXPECTED = 'LicenseRef-CodeRef-DSH'
const LICENSE = read(join(REPO, 'LICENSE'))
const PKG = JSON.parse(read(join(REPO, 'coderef-dsh', 'package.json')))
const UI_PKG = JSON.parse(read(join(REPO, 'coderef-ui', 'package.json')))
const PYPKG = read(join(REPO, 'coderef-ai', 'pyproject.toml'))
const README = read(join(REPO, 'coderef-dsh', 'README.md'))

console.log('\n# 根协议是唯一真源')

check('根 LICENSE 是 CodeRef 6.X 授权协议', () => {
  assert.match(LICENSE, /CodeRef 6\.X 授权协议/)
  assert.match(LICENSE, /商业红线/)
})

check('根 LICENSE 含 NO CLAUDE 条款（排除 Anthropic / Claude 的训练与评估）', () => {
  assert.match(LICENSE, /NO CLAUDE/)
  assert.match(LICENSE, /Anthropic, PBC/)
  assert.match(LICENSE, /Claude Code/)
})

check('根 LICENSE 明确覆盖 coderef-dsh / coderef-ui / coderef-ai', () => {
  for (const dir of ['coderef-dsh', 'coderef-ui', 'coderef-ai']) {
    assert.ok(LICENSE.includes(dir), `LICENSE 应覆盖 ${dir}`)
  }
})

console.log('\n# 包元数据同口径')

check(`coderef-dsh/package.json license = ${EXPECTED}`, () => {
  assert.equal(PKG.license, EXPECTED)
})

check('coderef-ai/pyproject.toml 使用同一个 LicenseRef', () => {
  assert.match(PYPKG, new RegExp(`^license\\s*=\\s*"${EXPECTED}"`, 'm'))
})

check(`coderef-ui/package.json license = ${EXPECTED}`, () => {
  assert.equal(UI_PKG.license, EXPECTED)
})

check('不存在与根协议冲突的标准许可声明', () => {
  for (const forbidden of ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC']) {
    assert.doesNotMatch(
      JSON.stringify({ license: PKG.license }),
      new RegExp(`"${forbidden}"`),
      `package.json 不得声明 ${forbidden}`,
    )
  }
})

console.log('\n# README 说清边界')

check('插件 README 标注非 OSI 与商用需授权', () => {
  assert.match(README, /不是 OSI 开源许可|非 OSI/)
  assert.match(README, /商业授权/)
  assert.match(README, /LicenseRef-CodeRef-DSH/)
})

console.log(`\n${passed} checks passed\n`)
