/**
 * Locate the Python judgment layer (`coderef-ai`, `-m core.mcp_server`).
 *
 * Why this is not `options.kernelCwd ?? CODEREF_HOME ?? projectRoot`: falling
 * back to `projectRoot` points the kernel at the *user's* project. The spawn
 * then either fails to import `core.mcp_server` or, worse, runs a kernel found
 * in the audited project. The project being audited is never the kernel.
 *
 * Order (first hit wins):
 *   1. `options.kernelCwd` — explicit config, trusted as written;
 *   2. `CODEREF_HOME` — the documented deployment override;
 *   3. `<plugin>/vendor/coderef-ai` — the snapshot shipped inside the npm pack;
 *   4. `<plugin>/coderef-ai` — a kernel placed inside the plugin directory;
 *   5. `<repo>/coderef-ai` — a development checkout (`coderef-dsh/` sibling).
 *
 * Candidates 3–5 must actually contain `core/mcp_server.py`; a directory that
 * merely exists is not a kernel. When nothing matches, `cwd` is undefined and
 * the caller must report the checked locations instead of spawning in `cwd`.
 */
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * @param {object} [options]
 * @param {string} [options.explicit] `options.kernelCwd`
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string} options.moduleDir directory of the running module (`src/`)
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string) => boolean} [options.isDirectory]
 * @returns {{ cwd: string | undefined, source: string, checked: string[] }}
 */
export function resolveKernelHome({
  explicit,
  env = {},
  moduleDir,
  exists = existsSync,
  isDirectory,
} = {}) {
  const isDir = isDirectory ?? (path => {
    try {
      return statSync(path).isDirectory()
    } catch {
      return false
    }
  })
  const hasKernel = dir => isDir(dir) && exists(join(dir, 'core', 'mcp_server.py'))
  const accept = (dir, source) => ({ cwd: resolve(dir), source, checked: [] })

  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return accept(explicit.trim(), 'options.kernelCwd')
  }
  const fromEnv = env.CODEREF_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return accept(fromEnv.trim(), 'CODEREF_HOME')
  }

  const checked = []
  const candidates = [
    ['packaged vendor', join(moduleDir, '..', 'vendor', 'coderef-ai')],
    ['plugin directory', join(moduleDir, '..', 'coderef-ai')],
    ['development checkout', join(moduleDir, '..', '..', 'coderef-ai')],
  ]
  for (const [source, dir] of candidates) {
    checked.push(dir)
    if (hasKernel(dir)) return { ...accept(dir, source), checked }
  }
  return { cwd: undefined, source: '', checked }
}

/**
 * A stand-in backend for "the judgment layer is not installed".
 *
 * It keeps the same shape as `createBackend` so every tool, resident line and
 * capability probe reports one honest, actionable error instead of spawning a
 * kernel in the wrong directory.
 *
 * @param {{ checked: string[] }} home
 */
export function createMissingKernelBackend(home) {
  const checked = home.checked.length > 0 ? home.checked.join('、') : '无候选目录'
  const reason = '未找到内嵌判定层 coderef-ai（需要含 core/mcp_server.py 的目录）：'
    + '请设置 CODEREF_HOME，或安装包含 vendor/coderef-ai 的发行包；'
    + `已检查：${checked}`
  return {
    available: false,
    error: reason,
    async start() { return false },
    async call() { throw new Error(`kernel unavailable: ${reason}`) },
    async list() { return [] },
    close() {},
  }
}
