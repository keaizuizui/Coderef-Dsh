/**
 * 宿主侧状态桥：把 dsh 宿主已经发生的事实写给内核读（R9），以及可选地
 * 打开内核前置闸门的 block 档（F1 开关，默认不写）。
 *
 * 1) 变更守卫覆盖指纹（R9）
 *    6.x 宿主的变更守卫（src/guards/change.js）拦在每次写入之前，但它只往
 *    `.coderef/audit_log/dsh-guard.jsonl` 记「拒绝」，不写内核会话状态；内核
 *    `core/discipline_recall.py::_guard_state` 只看 `last_guard_fingerprint`
 *    （只在内核 `guard_if_needed` 跑过之后才有），于是 `coderef_execute(intent=remind)`
 *    在宿主保护过的工作区上仍可能报「没有 change_guard 运行记录」。
 *
 *    这里在改动落盘后（toolObserver 的 onMutation，已防抖）用 git 取与内核
 *    `session_guard.git_fingerprint` 同口径的三个字段（head / dirty /
 *    changed_files），写进 `<project>/.coderef/session_state.json` 的
 *    `host_guard_fingerprint`（独立键，不冒充内核的 `last_guard_fingerprint`，
 *    并保留文件里其它键）。内核 discipline_recall 认这份宿主指纹。
 *
 *    非 git 仓库 / git 不可用 → 什么都不写（不猜、不伪造）。
 *
 * 2) 前置闸门 block 档（F1，opt-in）
 *    内核 `guard_config.json` 缺省 `preconditions.mode = warn`。本模块只在宿主
 *    显式要求 `block` 时合并写入 `preconditions.mode = "block"`（保留 query 与
 *    gates 配置），默认调用路径完全不碰这个文件。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SESSION_STATE_REL = join('.coderef', 'session_state.json')
const GUARD_CONFIG_REL = join('.coderef', 'guard_config.json')

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 跑一条 git 命令；失败/超时返回 null（绝不抛）。
 * @param {string[]} args
 * @param {string} cwd
 * @param {string} gitBin
 * @param {number} timeoutMs
 * @returns {string | null}
 */
function runGit(args, cwd, gitBin, timeoutMs) {
  try {
    return execFileSync(gitBin, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
  } catch {
    return null
  }
}

/**
 * 与内核 `core/session_guard.git_fingerprint` 同口径的轻量指纹
 * （discipline_recall 只比对 head / dirty / changed_files）。
 *
 * @param {string} projectRoot
 * @param {{ gitBin?: string, timeoutMs?: number }} [options]
 * @returns {{ head: string, dirty: boolean, changed_files: number } | null}
 */
export function hostGuardFingerprint(projectRoot, { gitBin = 'git', timeoutMs = 5_000 } = {}) {
  const root = typeof projectRoot === 'string' ? projectRoot : ''
  if (root.length === 0) return null
  const head = runGit(['rev-parse', 'HEAD'], root, gitBin, timeoutMs)
  if (head === null) return null
  const status = runGit(['status', '--porcelain', '--untracked-files=all'], root, gitBin, timeoutMs)
  if (status === null) return null
  const lines = status.split(/\r?\n/).filter(line => line.trim().length > 0)
  return { head: head.trim(), dirty: lines.length > 0, changed_files: lines.length }
}

/**
 * 读宿主会话状态文件（不存在/损坏按空对象处理）。
 * @param {string} root
 * @returns {Record<string, any>}
 */
function readSessionState(root) {
  const file = join(root, SESSION_STATE_REL)
  try {
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 原子写（tmp + rename）；失败返回 false。
 * @param {string} file
 * @param {string} content
 * @returns {boolean}
 */
function writeAtomic(file, content) {
  const tmp = `${file}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch { /* 清理失败不影响返回值 */ }
    return false
  }
}

/**
 * 把当前工作区的宿主守卫覆盖事实写入内核会话状态（保留其它键）。
 * 非 git / git 不可用时不写任何东西，返回 null。
 *
 * @param {string} projectRoot
 * @param {{ gitBin?: string, timeoutMs?: number, now?: () => Date }} [options]
 * @returns {{ head: string, dirty: boolean, changed_files: number, at: string } | null}
 */
export function recordHostGuardFingerprint(projectRoot, options = {}) {
  const root = typeof projectRoot === 'string' ? projectRoot : ''
  if (root.length === 0) return null
  const fingerprint = hostGuardFingerprint(root, options)
  if (fingerprint === null) return null
  const now = typeof options.now === 'function' ? options.now() : new Date()
  const stamped = {
    head: fingerprint.head,
    dirty: fingerprint.dirty,
    changed_files: fingerprint.changed_files,
    at: (now instanceof Date ? now : new Date()).toISOString(),
  }
  const state = readSessionState(root)
  state.host_guard_fingerprint = stamped
  const written = writeAtomic(join(root, SESSION_STATE_REL), `${JSON.stringify(state, null, 2)}\n`)
  return written ? stamped : null
}

/**
 * 防抖记录器：改动落盘后不立刻起 git，而是在 quiet 窗口后记一次最终状态。
 * 非 git 目录 / git 缺失时静默跳过（best-effort，绝不影响工具调用）。
 *
 * @param {object} options
 * @param {() => string} options.projectRoot
 * @param {number} [options.delayMs]
 * @param {string} [options.gitBin]
 * @param {any} [options.log]
 */
export function createHostGuardRecorder({
  projectRoot,
  delayMs = 1_200,
  gitBin = 'git',
  timeoutMs = 5_000,
  log,
} = {}) {
  let timer = null
  let lastAt = ''
  let lastError = ''
  let lastFingerprint = null

  function clear() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function flush() {
    clear()
    try {
      const root = typeof projectRoot === 'function' ? projectRoot() : projectRoot
      const stamped = recordHostGuardFingerprint(root, { gitBin, timeoutMs })
      if (stamped === null) {
        lastFingerprint = null
        return null
      }
      lastFingerprint = stamped
      lastAt = stamped.at
      lastError = ''
      return stamped
    } catch (error) {
      lastError = String(error?.message ?? error)
      log?.debug?.(`coderef-dsh: host guard fingerprint failed: ${lastError}`)
      return null
    }
  }

  return {
    /** 安排一次防抖记录（已有待执行的就合并）。 */
    schedule() {
      if (timer !== null) return
      timer = setTimeout(() => {
        timer = null
        flush()
      }, delayMs)
      timer.unref?.()
    },
    flush,
    dispose: clear,
    status() {
      return { pending: timer !== null, lastAt, lastError, lastFingerprint }
    },
  }
}

/**
 * 前置闸门 block 档（opt-in）：合并写 `<project>/.coderef/guard_config.json`
 * 的 `preconditions.mode = "block"`，保留已有 query / gates。
 * 只有显式传 `mode === 'block'` 才写；其它值一律不碰文件。
 *
 * @param {string} projectRoot
 * @param {unknown} mode
 * @param {{ log?: any }} [options]
 * @returns {boolean} 是否写入
 */
export function writePreconditionMode(projectRoot, mode, { log } = {}) {
  if (mode !== 'block') return false
  const root = typeof projectRoot === 'string' ? projectRoot : ''
  if (root.length === 0) return false
  const file = join(root, GUARD_CONFIG_REL)
  let cfg = {}
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (isObject(parsed)) cfg = parsed
    }
  } catch (error) {
    // 配置损坏不覆盖用户文件：交给内核按默认 warn 处理，并说明原因。
    log?.warn?.(`coderef-dsh: guard_config 读取失败，未启用闸门 block（${String(error?.message ?? error)}）`)
    return false
  }
  const pre = isObject(cfg.preconditions) ? { ...cfg.preconditions } : {}
  if (pre.mode === 'block') return false
  pre.mode = 'block'
  cfg.preconditions = pre
  const ok = writeAtomic(file, `${JSON.stringify(cfg, null, 2)}\n`)
  if (ok) log?.info?.('coderef-dsh: 已在 .coderef/guard_config.json 打开前置闸门 block 档（preconditions.mode=block）')
  return ok
}
