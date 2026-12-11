/**
 * 内核 Python 可移植性自检：
 *   1. test/** 里不得再出现作者机器的 Windows 解释器默认路径；
 *   2. resolveKernelPython 在 env / .venv / yilai pyenv / PATH / 全部缺失
 *      五种场景下的行为正确，缺失时给出明确提示且返回 null（调用方 SKIP）。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { kernelPythonHint, resolveKernelPython } from './helpers/kernel-python.mjs'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const HELPER = join(TEST_DIR, 'helpers', 'kernel-python.mjs')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

function* mjsFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* mjsFiles(path)
    else if (entry.name.endsWith('.mjs')) yield path
  }
}

console.log('\n# 硬路径静态检查')
// 拼装而非写字面量，避免本文件自己命中禁令。
const OLD_DEFAULT = ['join(repoRoot, ', "'yilai', 'pyenv', 'coderef', 'Scripts', 'python.exe')"].join('')
const OLD_ENV_DEFAULT = ['process.env.', 'CODEREF_PYTHON ?? join('].join('')
for (const path of mjsFiles(TEST_DIR)) {
  if (path === HELPER) continue // helper 的候选清单里允许出现 yilai/pyenv（自动探测，不是默认值）
  const src = readFileSync(path, 'utf8')
  const label = relative(TEST_DIR, path)
  check(`${label} 不含硬路径默认值`, () => {
    assert.ok(!src.includes(OLD_DEFAULT), `${label} 仍含作者机器 Windows 解释器默认路径`)
    assert.ok(!src.includes(OLD_ENV_DEFAULT), `${label} 仍直接以 CODEREF_PYTHON ?? join(...) 兜底`)
    assert.ok(!/D:[\/\\]CodeRef-Dsh[\/\\]yilai/.test(src), `${label} 仍含作者绝对路径`)
  })
}

const fakeExists = paths => path => paths.includes(path)
const root = resolve('/repo') // Windows 下 resolve('/repo') 会带盘符，和 helper 的 resolve 保持一致

console.log('\n# 解析场景')
check('CODEREF_PYTHON 绝对路径优先于所有探测候选', () => {
  const custom = '/custom/python'
  const result = resolveKernelPython({
    env: { CODEREF_PYTHON: custom },
    repoRoot: root,
    platform: 'linux',
    pathValue: '/usr/bin',
    exists: fakeExists([custom, join(root, '.venv', 'bin', 'python3')]),
  })
  assert.equal(result.python, custom)
  assert.equal(result.source, 'CODEREF_PYTHON')
})

check('POSIX 下自动探测仓库 .venv/bin/python3', () => {
  const expected = join(root, '.venv', 'bin', 'python3')
  const result = resolveKernelPython({
    env: {}, repoRoot: root, platform: 'linux', pathValue: '/usr/bin', exists: fakeExists([expected]),
  })
  assert.equal(result.python, expected)
  assert.equal(result.source, 'repo .venv')
})

check('Windows 下自动探测 yilai pyenv 的 Scripts/python.exe', () => {
  const expected = join(root, 'yilai', 'pyenv', 'coderef', 'Scripts', 'python.exe')
  const result = resolveKernelPython({
    env: {}, repoRoot: root, platform: 'win32', pathValue: join(resolve('/'), 'Tools'), exists: fakeExists([expected]),
  })
  assert.equal(result.python, expected)
  assert.equal(result.source, 'yilai pyenv/coderef')
})

check('仓库内没有 venv 时回退到 PATH 上的 python3', () => {
  const expected = join('/usr/bin', 'python3')
  const result = resolveKernelPython({
    env: {}, repoRoot: root, platform: 'linux', pathValue: '/usr/bin', exists: fakeExists([expected]),
  })
  assert.equal(result.python, expected)
  assert.equal(result.source, 'PATH')
})

check('CODEREF_PYTHON 命令名沿 PATH 解析为绝对路径', () => {
  const expected = join('/opt/bin', 'python3')
  const result = resolveKernelPython({
    env: { CODEREF_PYTHON: 'python3' },
    repoRoot: root,
    platform: 'linux',
    pathValue: '/opt/bin',
    exists: fakeExists([expected]),
  })
  assert.equal(result.python, expected)
  assert.equal(result.source, 'CODEREF_PYTHON via PATH')
})

check('CODEREF_PYTHON 指向不存在的路径时返回 null 并给出明确提示', () => {
  const explicit = join(root, 'missing-python')
  const result = resolveKernelPython({
    env: { CODEREF_PYTHON: explicit },
    repoRoot: root,
    platform: 'linux',
    pathValue: '/usr/bin',
    exists: fakeExists([]),
  })
  assert.equal(result.python, null)
  assert.equal(result.explicit, explicit)
  assert.match(kernelPythonHint(result), /CODEREF_PYTHON 指定的解释器不存在/)
})

check('全部候选缺失时返回 null 且提示设置 CODEREF_PYTHON', () => {
  const result = resolveKernelPython({
    env: {}, repoRoot: root, platform: 'linux', pathValue: '/usr/bin', exists: fakeExists([]),
  })
  assert.equal(result.python, null)
  assert.equal(result.source, null)
  assert.match(kernelPythonHint(result), /CODEREF_PYTHON/)
  assert.match(kernelPythonHint(result), /不报 PASS/)
})

console.log(`\n${passed} checks passed\n`)
