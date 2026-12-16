#!/usr/bin/env node
/**
 * Copy the Python judgment layer into the npm package before packing.
 *
 * `coderef-ai/` lives next to `coderef-dsh/` in the repository, so `npm pack`
 * from the plugin directory would otherwise ship a plugin that cannot find its
 * kernel. The package now carries the snapshot at `vendor/coderef-ai`, which is
 * exactly where `src/backend/kernel-home.js` looks first.
 *
 * `vendor/` is generated, not source: it is gitignored and rebuilt by `prepack`.
 */
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(scriptDir, '..')
const repoRoot = resolve(pluginRoot, '..')
const source = resolve(process.env.CODEREF_VENDOR_SOURCE ?? join(repoRoot, 'coderef-ai'))
const vendorRoot = join(pluginRoot, 'vendor')
const dest = join(vendorRoot, 'coderef-ai')

if (!existsSync(join(source, 'core', 'mcp_server.py'))) {
  console.error(
    `[vendor-kernel] 找不到内核：${join(source, 'core', 'mcp_server.py')}\n`
    + '请在仓库检出内运行 npm pack，或用 CODEREF_VENDOR_SOURCE 指定内核目录。',
  )
  process.exit(1)
}

/** 运行内核所需的文件；测试/缓存/虚拟环境不进发布物。 */
const KEEP = [
  'core', 'config', '__init__.py', 'LICENSE',
  'pyproject.toml', 'requirements.txt', 'requirements-test.txt', 'requirements-dev.txt',
]
const EXCLUDE = /(^|[\\/])(\.venv|venv|__pycache__|\.pytest_cache|tests?|data|cache|node_modules|\.git|\.coderef)([\\/]|$)|\.py[co]$/

rmSync(vendorRoot, { recursive: true, force: true })
mkdirSync(dest, { recursive: true })
for (const name of KEEP) {
  const from = join(source, name)
  if (!existsSync(from)) continue
  cpSync(from, join(dest, name), {
    recursive: statSync(from).isDirectory(),
    filter: path => !EXCLUDE.test(path),
  })
}

// 写 stderr：`npm pack --json` 的 stdout 只能有 npm 自己的 JSON。
console.error(`[vendor-kernel] 已写入 ${dest}`)
