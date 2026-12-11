/**
 * 真内核 Python 解释器解析（可移植）。
 *
 * 优先级：CODEREF_PYTHON > 仓库内 .venv / venv / yilai pyenv > PATH 上的 python/python3。
 * 解析不到时返回 python: null，由调用方明确 SKIP / 失败，绝不假装 PASS。
 *
 * 注入 env / exists / pathValue / platform 是为了让 test/python-resolver.mjs 能
 * 在不同探测场景下做纯逻辑断言，不需要真的在磁盘上造解释器。
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** helpers/ -> test/ -> coderef-dsh/ -> mods/ -> repo root */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')

const venvRelativePaths = platform => (platform === 'win32'
  ? [join('Scripts', 'python.exe'), join('Scripts', 'python3.exe')]
  : [join('bin', 'python3'), join('bin', 'python')])

const pathNames = platform => (platform === 'win32'
  ? ['python.exe', 'python3.exe', 'python', 'python3']
  : ['python3', 'python'])

/**
 * @param {{env?: object, repoRoot?: string, platform?: string, pathValue?: string,
 *          exists?: (path: string) => boolean}} options
 * @returns {{python: string|null, source: string|null, candidates: Array<{label:string,path:string}>, tried: string}}
 */
export function resolveKernelPython(options = {}) {
  const {
    env = process.env,
    repoRoot = REPO_ROOT,
    platform = process.platform,
    pathValue = env.PATH ?? env.Path ?? '',
    exists = existsSync,
  } = options

  const candidates = []
  const add = (label, path) => {
    if (!candidates.some(candidate => candidate.path === path)) candidates.push({ label, path })
  }
  const sep = platform === 'win32' ? ';' : ':'
  const pathDirs = String(pathValue).split(sep).filter(Boolean)

  const configured = env.CODEREF_PYTHON
  if (configured) {
    add('CODEREF_PYTHON', configured)
    if (exists(configured)) {
      return { python: configured, source: 'CODEREF_PYTHON', candidates, tried: configured }
    }
    // 允许 CODEREF_PYTHON=python 这种命令名：沿 PATH 找它的绝对路径，
    // 这样下游的 existsSync(command) 断言不会把可用解释器误判成缺失。
    if (!configured.includes('/') && !configured.includes('\\')) {
      for (const dir of pathDirs) add('CODEREF_PYTHON via PATH', join(dir, configured))
    }
    const fromPath = candidates.find(candidate => candidate.label === 'CODEREF_PYTHON via PATH' && exists(candidate.path))
    if (fromPath) {
      return { python: fromPath.path, source: fromPath.label, candidates, tried: fromPath.path }
    }
    // 显式值无效时必须返回 null，让调用方明确 SKIP / 失败，而不是拿一个
    // 不存在的路径去 spawn 后在堆栈里炸掉，更不能假装 PASS。
    return { python: null, source: null, candidates, tried: configured, explicit: configured }
  }

  const bases = [
    ['.venv', 'repo .venv'],
    ['venv', 'repo venv'],
    [join('yilai', 'pyenv', 'coderef'), 'yilai pyenv/coderef'],
    [join('yilai', 'pyenv', 'kev'), 'yilai pyenv/kev'],
  ]
  for (const [relative, label] of bases) {
    const base = resolve(repoRoot, relative)
    for (const exe of venvRelativePaths(platform)) add(label, join(base, exe))
  }
  for (const name of pathNames(platform)) {
    for (const dir of pathDirs) add('PATH', join(dir, name))
  }

  const found = candidates.find(candidate => exists(candidate.path))
  if (found) {
    return { python: found.path, source: found.label, candidates, tried: found.path }
  }
  return {
    python: null,
    source: null,
    candidates,
    tried: candidates.map(candidate => candidate.path).join(', '),
  }
}

/** 统一的缺失提示：明确告诉用户怎么指定，以及已经探测过哪些位置。 */
export function kernelPythonHint(result) {
  return [
    result.explicit
      ? `CODEREF_PYTHON 指定的解释器不存在：${result.explicit}；请改成有效路径（kernel not installed）。`
      : `未找到内核 Python 解释器；请设置 CODEREF_PYTHON=<Python 可执行文件路径>（kernel not installed）。`,
    `已探测：${result.tried || '（无候选）'}`,
    '不执行真内核断言，也不报 PASS。',
  ].join('\n  ')
}
