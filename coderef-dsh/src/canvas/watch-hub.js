/**
 * 多工作区画布监听的复用层。
 *
 * 会话可以切到不同工作区，路由每次请求都会解析出一个根；监听器必须按根复用，
 * 不能每来一个请求就多挂一个 `fs.watch`（否则切几次工作区就泄漏几个句柄）。
 * 这里按根缓存：第一个订阅者创建并启动，最后一个退订后关闭并移除。
 */
import { createCanvasWatcher } from './watch.js'

/**
 * @param {object} [options]
 * @param {any} [options.log]
 * @param {typeof createCanvasWatcher} [options.create]
 * @returns {{
 *   subscribe: (root: string, listener: (event: { revision: number, root: string }) => void) => () => void,
 *   revision: (root: string) => number,
 *   close: () => void,
 * }}
 */
export function createCanvasWatchHub({ log, create = createCanvasWatcher } = {}) {
  /** @type {Map<string, { watcher: any, count: number }>} */
  const entries = new Map()

  return {
    subscribe(root, listener) {
      if (typeof root !== 'string' || root.length === 0 || typeof listener !== 'function') {
        return () => {}
      }
      let entry = entries.get(root)
      if (entry === undefined) {
        const watcher = create({ projectRoot: root, log })
        watcher.start()
        entry = { watcher, count: 0 }
        entries.set(root, entry)
      }
      entry.count += 1
      const unsubscribe = entry.watcher.subscribe(listener)
      let done = false
      return () => {
        if (done) return
        done = true
        try { unsubscribe() } catch { /* 已关闭 */ }
        const current = entries.get(root)
        if (current === undefined) return
        current.count -= 1
        if (current.count > 0) return
        try { current.watcher.close() } catch { /* 已关闭 */ }
        entries.delete(root)
      }
    },
    revision(root) {
      return entries.get(root)?.watcher.revision() ?? 0
    },
    close() {
      for (const entry of entries.values()) {
        try { entry.watcher.close() } catch { /* 已关闭 */ }
      }
      entries.clear()
    },
  }
}
