/**
 * 内核定位（P1-04）：默认 kernelCwd 绝不能落回被审计项目根。
 *
 * 这里用注入的 fs 探针覆盖优先级与"目录存在但不是内核"的边界，再检查
 * 缺失内核时的 stub 是否给出可操作报错。真实 `npm pack` 的发布物断言在
 * test/skills-manifest.mjs（会实际执行 prepack 并检查 vendor/）。
 */
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'

import { createMissingKernelBackend, resolveKernelHome } from '../src/backend/kernel-home.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const abs = value => resolve(value)
const MODULE_DIR = abs('/plugin/src')
const VENDOR = abs('/plugin/vendor/coderef-ai')
const PLUGIN = abs('/plugin/coderef-ai')
const CHECKOUT = abs('/coderef-ai')

/** @param {{ dirs?: string[], files?: string[] }} shape */
function fakeFs({ dirs = [], files = [] } = {}) {
  const dirSet = new Set(dirs.map(abs))
  const fileSet = new Set(files.map(abs))
  return {
    exists: path => fileSet.has(abs(path)) || dirSet.has(abs(path)),
    isDirectory: path => dirSet.has(abs(path)),
  }
}

const kernelAt = dir => [dir, join(dir, 'core', 'mcp_server.py')]

console.log('\n# 优先级')

await check('显式 kernelCwd 最高优先（指向真实内核时采用）', () => {
  const fs = fakeFs({ dirs: ['/custom/kernel'], files: [kernelAt('/custom/kernel')[1]] })
  const home = resolveKernelHome({
    explicit: '/custom/kernel', env: { CODEREF_HOME: '/env/kernel' }, moduleDir: MODULE_DIR, ...fs,
  })
  assert.equal(home.cwd, abs('/custom/kernel'))
  assert.equal(home.source, 'options.kernelCwd')
})

await check('显式 kernelCwd 指向非内核目录：报错，不静默改用其他候选', () => {
  const fs = fakeFs({
    dirs: ['/custom/kernel', VENDOR],
    files: [kernelAt(VENDOR)[1]],
  })
  const home = resolveKernelHome({ explicit: '/custom/kernel', moduleDir: MODULE_DIR, ...fs })
  assert.equal(home.cwd, undefined)
  assert.equal(home.source, 'options.kernelCwd')
  assert.match(home.invalid, /不是内核/)
  assert.deepEqual(home.checked, [abs('/custom/kernel')])
})

await check('CODEREF_HOME 指向非内核目录：同样报错，不回退候选', () => {
  const fs = fakeFs({ dirs: ['/env/kernel', CHECKOUT], files: [kernelAt(CHECKOUT)[1]] })
  const home = resolveKernelHome({ env: { CODEREF_HOME: '/env/kernel' }, moduleDir: MODULE_DIR, ...fs })
  assert.equal(home.cwd, undefined)
  assert.equal(home.source, 'CODEREF_HOME')
  assert.match(home.invalid, /CODEREF_HOME/)
})

await check('CODEREF_HOME 优先于包内/检出候选', () => {
  const fs = fakeFs({
    dirs: ['/env/kernel', VENDOR, CHECKOUT],
    files: [join('/env/kernel', 'core', 'mcp_server.py'), ...kernelAt(VENDOR)[1], kernelAt(CHECKOUT)[1]],
  })
  const home = resolveKernelHome({ env: { CODEREF_HOME: '/env/kernel' }, moduleDir: MODULE_DIR, ...fs })
  assert.equal(home.cwd, abs('/env/kernel'))
  assert.equal(home.source, 'CODEREF_HOME')
})

await check('未配置时优先用发布包内的 vendor/coderef-ai', () => {
  const fs = fakeFs({ dirs: [VENDOR, CHECKOUT], files: [kernelAt(VENDOR)[1], kernelAt(CHECKOUT)[1]] })
  const home = resolveKernelHome({ moduleDir: MODULE_DIR, ...fs })
  assert.equal(home.cwd, VENDOR)
  assert.equal(home.source, 'packaged vendor')
})

await check('没有 vendor 时用插件目录内的 coderef-ai', () => {
  const fs = fakeFs({ dirs: [PLUGIN], files: [kernelAt(PLUGIN)[1]] })
  const home = resolveKernelHome({ moduleDir: MODULE_DIR, ...fs })
  assert.equal(home.cwd, PLUGIN)
  assert.equal(home.source, 'plugin directory')
})

await check('开发检出回退到仓库同级的 coderef-ai', () => {
  const fs = fakeFs({ dirs: [CHECKOUT], files: [kernelAt(CHECKOUT)[1]] })
  const home = resolveKernelHome({ moduleDir: MODULE_DIR, ...fs })
  assert.equal(home.cwd, CHECKOUT)
  assert.equal(home.source, 'development checkout')
})

console.log('\n# 负向：存在但不是内核')

await check('目录存在但没有 core/mcp_server.py 时不算命中', () => {
  const fs = fakeFs({ dirs: [VENDOR, PLUGIN, CHECKOUT], files: [] })
  const home = resolveKernelHome({ moduleDir: MODULE_DIR, ...fs })
  assert.equal(home.cwd, undefined)
  assert.deepEqual(home.checked, [VENDOR, PLUGIN, CHECKOUT])
})

await check('全都没有时返回 undefined 与已检查列表，绝不回退到 projectRoot', () => {
  const home = resolveKernelHome({ moduleDir: MODULE_DIR, ...fakeFs() })
  assert.equal(home.cwd, undefined)
  assert.equal(home.source, '')
  assert.equal(home.checked.length, 3)
})

console.log('\n# 缺失内核的 stub')

await check('stub 不启动、调用报错并指出 CODEREF_HOME 与已检查目录', async () => {
  const backend = createMissingKernelBackend({ checked: [VENDOR, CHECKOUT] })
  assert.equal(backend.available, false)
  assert.equal(await backend.start(), false)
  assert.deepEqual(await backend.list(), [])
  assert.match(backend.error, /CODEREF_HOME/)
  await assert.rejects(() => backend.call('coderef_version'), /kernel unavailable/)
  await assert.rejects(() => backend.call('coderef_version'), error => {
    assert.ok(String(error?.message ?? error).includes(VENDOR))
    return true
  })
})

await check('stub 优先转述「配置指向非内核」的具体原因', async () => {
  const backend = createMissingKernelBackend({
    checked: ['/bad/kernel'],
    invalid: 'CODEREF_HOME 指向的目录不是内核（缺 core/mcp_server.py）：/bad/kernel',
  })
  assert.match(backend.error, /CODEREF_HOME 指向的目录不是内核/)
  assert.match(backend.error, /缺 core\/mcp_server.py/)
  await assert.rejects(() => backend.call('coderef_version'), /不是内核/)
})

console.log(`\n${passed} checks passed\n`)
