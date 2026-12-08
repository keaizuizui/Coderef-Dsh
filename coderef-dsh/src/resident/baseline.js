/**
 * 基线自动建立：项目第一次被审计前，后台把审计基线建好。
 *
 * 为什么需要它：全量审计的耗时是「文件数 × 90ms」，测试空间 7804 文件要 27 分钟。
 * 但建完之后 `no_change` 只要 6 秒——**270 倍差距**。所以真正的成本是"第一次"，
 * 而人工去手动跑一次 27 分钟的等待，没人愿意做第二次。
 *
 * 纪律（这三条是这个模块的全部价值，别删）：
 *  1. **绝不阻塞**：检测和建图都在后台，任何失败只记日志，不影响插件激活与对话。
 *  2. **不重复建**：已有 findings 产物且比代码新，就不建。旧的才重建。
 *  3. **一次只建一个**：同一进程内同一项目只允许一个建图任务在跑，
 *     否则多个会话同时启动会各自触发一次全量（27 分钟 × N）。
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 同一进程内正在建图的项目，防止并发重复建。 */
const inFlight = new Set()

/**
 * 找项目里最新的审计 findings 产物。
 * @param {string} projectRoot
 * @returns {{path: string, mtimeMs: number} | null}
 */
export function latestFindings(projectRoot) {
  const dir = join(projectRoot, '.coderef')
  if (!existsSync(dir)) return null
  let best = null
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('audit_findings') || !name.endsWith('.json')) continue
      const path = join(dir, name)
      const mtimeMs = statSync(path).mtimeMs
      if (best === null || mtimeMs > best.mtimeMs) best = { path, mtimeMs }
    }
  } catch {
    return null
  }
  return best
}

/**
 * 代码是否比基线新——即基线是否过期。
 *
 * 只比顶层目录的 mtime，不递归：递归一次全项目在这里反而成了新的性能问题。
 * 目录 mtime 在子文件被修改时不一定更新，所以这个判断**会漏**，
 * 但漏判的后果只是"少重建一次"，比误判"每次都重建"轻得多。
 *
 * @param {string} projectRoot
 * @param {number} baselineMs
 * @returns {boolean}
 */
export function looksStale(projectRoot, baselineMs) {
  for (const name of ['mods', 'packages', 'src', 'apps', 'core']) {
    const dir = join(projectRoot, name)
    if (!existsSync(dir)) continue
    try {
      if (statSync(dir).mtimeMs > baselineMs) return true
    } catch {
      // 单个目录 stat 失败不影响结论
    }
  }
  return false
}

/**
 * 后台建基线。
 *
 * @param {object} options
 * @param {(tool: string, args: object, opts?: object) => Promise<any>} options.call 内核调用
 * @param {() => string} options.projectRoot
 * @param {(msg: string) => void} [options.log]
 * @returns {{started: boolean, reason: string}}
 */
export function ensureBaseline({ call, projectRoot, log }) {
  const root = typeof projectRoot === 'function' ? projectRoot() : String(projectRoot ?? '')

  const say = msg => {
    try {
      log?.(`coderef-dsh: [baseline] ${msg}`)
    } catch {
      // 日志失败不影响逻辑
    }
  }

  if (root.length === 0) return { started: false, reason: '无项目根，跳过' }
  if (typeof call !== 'function') return { started: false, reason: '内核不可用，跳过' }

  const existing = latestFindings(root)
  if (existing !== null && !looksStale(root, existing.mtimeMs)) {
    return { started: false, reason: '已有新鲜基线，不重建' }
  }

  if (inFlight.has(root)) {
    return { started: false, reason: '已有建图任务在跑，不重复' }
  }

  inFlight.add(root)
  const why = existing === null ? '首次' : '基线过期'

  // 关键：不 await。调用方（apply）必须立刻返回，绝不为建图等待。
  void call('coderef_audit', {
    project_path: root,
    strategy: 'full',
    background: false,
  }, { timeoutMs: 3_600_000 })
    .then(() => say(`${why}建基线完成`))
    .catch(error => say(`${why}建基线失败：${String(error?.message ?? error)}`))
    .finally(() => { inFlight.delete(root) })

  say(`${why}，已在后台建图（不阻塞对话）`)
  return { started: true, reason: why }
}

/** 测试用：清空 in-flight 记录，避免用例之间互相污染。 */
export function resetBaselineState() {
  inFlight.clear()
}
