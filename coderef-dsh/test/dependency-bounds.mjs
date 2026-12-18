/**
 * 依赖上限断言：openai 不得跨过 2.x。
 *
 * 为什么需要：`openai>=1.10.0` 没有上限时，pip 会装到 3.x；内核
 * `core/llm_integration.py` 传的是 `httpx.Timeout`，3.x 的客户端在初始化时
 * 直接报 `Invalid timeout … got httpx.Timeout`（`dream-draft-e2e.mjs` 已实证）。
 * 实测可用的是 1.109.1，因此声明固定为 `>=1.10.0,<2`。
 *
 * 断言范围：内核依赖清单（requirements.txt）、继承清单（requirements-test.txt）
 * 与打包元数据（pyproject.toml）必须说同一件事；三处任一漂移都判 FAIL。
 *
 * 运行：node test/dependency-bounds.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = dirname(HERE)

/** 内核位置：优先 CODEREF_HOME；否则在仓库布局里探测。 */
function findKernelHome() {
  const candidates = [
    process.env.CODEREF_HOME,
    resolve(PLUGIN_ROOT, '..', 'coderef-ai'),
    resolve(PLUGIN_ROOT, '..', '..', 'mods', 'coderef-ai'),
  ].filter(item => typeof item === 'string' && item.length > 0)
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'core', 'mcp_server.py'))) return candidate
  }
  return ''
}

const KERNEL_HOME = findKernelHome()

let passed = 0
const failures = []
function check(label, fn) {
  try {
    fn()
  } catch (error) {
    failures.push(label)
    process.exitCode = 1
    console.log(`  NOT OK  ${label}\n    ${String(error?.message ?? error).replace(/\n/g, '\n    ')}`)
    return
  }
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 从一行依赖里取包名与版本约束。 */
function parseRequirement(line) {
  const text = line.replace(/#.*$/, '').trim()
  if (text.length === 0) return null
  const match = /^([A-Za-z0-9._-]+)\s*(.*)$/.exec(text)
  if (match === null) return null
  return { name: match[1].toLowerCase(), spec: match[2].replace(/\s+/g, '') }
}

/** requirements 文本里的某个包。 */
function findRequirement(text, name) {
  for (const line of text.split('\n')) {
    const parsed = parseRequirement(line)
    if (parsed !== null && parsed.name === name) return parsed.spec
  }
  return ''
}

console.log(`# 依赖上限（内核源 ${KERNEL_HOME || '缺失'}）\n`)

if (KERNEL_HOME.length === 0) {
  console.log('  --  skipped: 找不到内核目录（缺 core/mcp_server.py）')
  process.exit(0)
}

const requirements = readFileSync(join(KERNEL_HOME, 'requirements.txt'), 'utf8')
const testRequirements = readFileSync(join(KERNEL_HOME, 'requirements-test.txt'), 'utf8')
const pyprojectPath = join(KERNEL_HOME, 'pyproject.toml')
const pyproject = existsSync(pyprojectPath) ? readFileSync(pyprojectPath, 'utf8') : ''

check('requirements.txt 给 openai 声明了 <2 上限（3.x 会让 LLMIntegration 初始化失败）', () => {
  const spec = findRequirement(requirements, 'openai')
  assert.ok(spec.length > 0, 'requirements.txt 没有 openai 声明')
  assert.match(spec, />=\s*1\.10\.0/, `openai 下限不是 >=1.10.0：${spec}`)
  assert.match(spec, /<\s*2(?:\.0)?(?:\.0)?\b/, `openai 没有 <2 上限：${spec}`)
})

check('requirements-test.txt 继承同一份清单（不另写一个无上限的 openai）', () => {
  const direct = findRequirement(testRequirements, 'openai')
  const inherits = /^[ \t]*-r[ \t]+requirements\.txt[ \t]*$/m.test(testRequirements)
  assert.ok(inherits || direct.length > 0, 'requirements-test.txt 既没 -r requirements.txt 也没 openai 声明')
  if (direct.length > 0) {
    assert.match(direct, /<\s*2(?:\.0)?(?:\.0)?\b/, `requirements-test.txt 的 openai 没有 <2 上限：${direct}`)
  }
})

check('pyproject.toml 与 requirements.txt 的 openai 约束一致（打包安装也不能跨大版本）', () => {
  if (pyproject.length === 0) {
    assert.fail('缺 pyproject.toml：无法确认 pip install . 的依赖声明')
  }
  const block = /dependencies\s*=\s*\[([\s\S]*?)\]/.exec(pyproject)?.[1] ?? ''
  const spec = /"openai\s*([^"]*)"/.exec(block)?.[1]?.replace(/\s+/g, '') ?? ''
  assert.ok(spec.length > 0, 'pyproject.toml 的 dependencies 里没有 openai')
  assert.match(spec, />=\s*1\.10\.0/, `pyproject openai 下限不是 >=1.10.0：${spec}`)
  assert.match(spec, /<\s*2(?:\.0)?(?:\.0)?\b/, `pyproject openai 没有 <2 上限：${spec}`)
})

check('三处声明是同一个字符串（一个事实一个家）', () => {
  const inRequirements = findRequirement(requirements, 'openai')
  const inTest = findRequirement(testRequirements, 'openai')
  const block = /dependencies\s*=\s*\[([\s\S]*?)\]/.exec(pyproject)?.[1] ?? ''
  const inPyproject = /"openai\s*([^"]*)"/.exec(block)?.[1]?.replace(/\s+/g, '') ?? ''
  const normalize = spec => spec.replace(/^openai/i, '')
  if (inTest.length > 0) {
    assert.equal(normalize(inTest), normalize(inRequirements),
      `requirements-test.txt 与 requirements.txt 不一致：${inTest} vs ${inRequirements}`)
  }
  assert.equal(normalize(inPyproject), normalize(inRequirements),
    `pyproject.toml 与 requirements.txt 不一致：${inPyproject} vs ${inRequirements}`)
})

console.log(`\n${passed} checks passed`)
