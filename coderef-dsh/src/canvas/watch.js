/**
 * 画布目录的文件系统监听（Host 侧）。
 *
 * 侧栏原来只靠 30 秒轮询：新画布落盘后最长要等半分钟才出现，用户会以为
 * 「画了但没生成」。这里用 `fs.watch` 只盯 `.coderef/canvas` 这一个目录，
 * 事件到达后**先算签名再通知**：
 *
 *   - 签名只由直接 `.html` 文件的 `名字 + mtime + size` 组成；
 *   - `boards.json`、`.proposals/`、`.tmp-*` 的写入不改变签名，因此不会触发刷新；
 *   - 画布本身的写入也不会反过来触发画布生成——监听只通知"文件变了"，
 *     刷新动作是只读的清点。签名比较是第二道闸：没有真实变化就不发事件。
 *
 * 目录还不存在时沿项目根向上退化监听（项目根 → `.coderef` → `canvas`），
 * 一旦目标目录出现就重新挂到目标上。监听失败只降级为轮询，不抛异常。
 */
import { existsSync, readdirSync, statSync, watch as fsWatch } from 'node:fs'
import { join, resolve } from 'node:path'

import { CANVAS_DIR_SEGMENTS } from './manifest.js'

/**
 * 画布目录绝对路径（与 manifest / write 同口径）。
 * @param {string} projectRoot
 */
export function canvasDirOf(projectRoot) {
  return join(resolve(projectRoot), ...CANVAS_DIR_SEGMENTS)
}

/**
 * 画布签名：只统计直接 `.html` 子文件（不递归、不含隐藏文件）。
 *
 * 排序后再拼接，保证同一目录状态永远得到同一串；读不到就返回带错误标记的
 * 特殊值（仍然稳定），不让一次 EACCES 变成"每次事件都算变化"的抖动。
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string) => string[]} [options.readdir]
 * @param {(path: string) => { mtimeMs: number, size: number }} [options.stat]
 * @returns {string}
 */
export function canvasSignature({
  projectRoot, exists = existsSync, readdir = path => readdirSync(path), stat = path => statSync(path),
}) {
  const dir = canvasDirOf(projectRoot)
  if (!exists(dir)) return 'missing'
  let names
  try {
    names = readdir(dir)
  } catch (error) {
    return `unreadable:${String(error?.code ?? error?.message ?? error)}`
  }
  const rows = []
  for (const name of names) {
    if (typeof name !== 'string' || !/^[^./\\][^/\\]*\.html$/i.test(name)) continue
    try {
      const info = stat(join(dir, name))
      if (typeof info.isFile === 'function' && info.isFile() === false) continue
      rows.push(`${name}:${info.mtimeMs}:${info.size}`)
    } catch {
      // 这段时间里被删了：不计入签名（下一次检查会反映删除）。
    }
  }
  rows.sort()
  return rows.join('|')
}

/**
 * @typedef {object} CanvasWatcher
 * @property {() => void} start
 * @property {(listener: (event: { revision: number, root: string }) => void) => () => void} subscribe
 * @property {() => number} revision
 * @property {() => void} close
 */

/**
 * 为**一个**项目根建监听器。多工作区由 `watch-hub.js` 按根复用。
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {any} [options.log]
 * @param {number} [options.debounceMs]
 * @param {typeof fsWatch} [options.watch]
 * @param {(options: any) => string} [options.signature]
 * @returns {CanvasWatcher}
 */
export function createCanvasWatcher({
  projectRoot, log, debounceMs = 120, watch = fsWatch, signature = canvasSignature,
}) {
  const root = resolve(projectRoot)
  const listeners = new Set()
  /** @type {import('node:fs').FSWatcher | null} */
  let handle = null
  let watchedPath = ''
  let timer = null
  let closed = false
  let revision = 0
  let last = signature({ projectRoot: root })

  const notify = () => {
    for (const listener of listeners) {
      try {
        listener({ revision, root })
      } catch (error) {
        log?.warn?.(`coderef-dsh: 画布监听回调失败：${String(error?.message ?? error)}`)
      }
    }
  }

  /** 有变化才递增并通知：签名相同意味着「只是一次无关写入」。 */
  const check = () => {
    const next = signature({ projectRoot: root })
    if (next === last) return
    last = next
    revision += 1
    notify()
  }

  const schedule = () => {
    if (closed) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      if (closed) return
      // 目标目录可能在监听期间才出现（第一次生成画布）：换到真实目录上。
      attach()
      check()
    }, debounceMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  /** 选最接近画布目录的已存在路径挂监听；目标没出现就盯它的父级。 */
  function targetPath() {
    const canvasDir = canvasDirOf(root)
    if (existsSync(canvasDir)) return canvasDir
    const dotDir = join(root, ...CANVAS_DIR_SEGMENTS.slice(0, 1))
    if (existsSync(dotDir)) return dotDir
    return root
  }

  function attach() {
    if (closed) return
    const target = targetPath()
    if (handle !== null && target === watchedPath) return
    closeHandle()
    try {
      // 非递归：只关心这一个目录里的直接变化，避免把整个项目树都盯上。
      handle = watch(target, { persistent: false }, () => schedule())
      watchedPath = target
      handle?.on?.('error', error => {
        log?.debug?.(`coderef-dsh: 画布监听出错（降级为轮询）：${String(error?.message ?? error)}`)
        closeHandle()
      })
    } catch (error) {
      log?.debug?.(`coderef-dsh: 画布监听不可用（降级为轮询）：${String(error?.message ?? error)}`)
      handle = null
      watchedPath = ''
    }
  }

  function closeHandle() {
    if (handle === null) return
    try { handle.close() } catch { /* 已关闭 / 平台不支持：忽略 */ }
    handle = null
    watchedPath = ''
  }

  return {
    start() {
      if (closed) return
      attach()
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    revision() {
      return revision
    },
    close() {
      closed = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      listeners.clear()
      closeHandle()
    },
  }
}
