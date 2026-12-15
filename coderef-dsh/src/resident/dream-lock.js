/**
 * 梦的共享锁：一个文件，谁先建谁跑。
 *
 * 为什么需要它：梦现在有两条触发路径——常驻 runner（`resident/dream.js`）和
 * 生产器（`resident/dream-producer.js`）。两边都可能在同一个时刻认为「该醒了」，
 * 而一次梦是一笔真实的 LLM 账单；同时跑两份既贵又会让笔记重复。
 *
 * 四条口径：
 *   - `wx` 建文件是原子的，所以两个进程也只有一个人拿到；
 *   - 进程崩了没人删锁，超过 `staleMs` 视为陈旧并接管（否则梦永久停摆）；
 *   - `release()` 只删自己拿到的锁，没拿到就不动别人的；
 *   - **锁建不出来（只读项目 / 沙箱），不算「被别人占着」**。那条路径上梦本来
 *     也写不了 DREAM.md，但把它判成「忙」会让梦永久停摆；退回进程内互斥
 *     （两处调用方各自已有 inFlight）仍能挡住同进程双跑。
 */
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 一次梦的截止时间（4 分钟）远小于它；超过这个时长还挂着，只能是进程崩了。 */
const DEFAULT_STALE_MS = 30 * 60_000

/**
 * @param {object} options
 * @param {string} options.path 锁文件路径（放在项目内，跨进程可见）
 * @param {() => number} [options.now]
 * @param {number} [options.staleMs]
 * @returns {{ path: string, acquired: () => boolean, degraded: () => boolean, acquire: () => boolean, release: () => boolean }}
 */
export function createDreamLock({ path, now = () => Date.now(), staleMs = DEFAULT_STALE_MS } = {}) {
  let owned = false
  let degraded = false

  /** @returns {'ok' | 'busy' | 'unavailable'} */
  const take = () => {
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, String(process.pid), { flag: 'wx' })
      owned = true
      return 'ok'
    } catch (error) {
      return error?.code === 'EEXIST' ? 'busy' : 'unavailable'
    }
  }

  return {
    path,
    acquired: () => owned,
    /** 是否降级成「进程内互斥」（锁文件建不出来）。 */
    degraded: () => degraded,
    acquire() {
      if (owned) return true
      const first = take()
      if (first === 'ok') return true
      if (first === 'unavailable') {
        degraded = true
        return true
      }
      // 已存在：只有在陈旧时接管。接管是「删掉再建」，所以仍可能被别人抢到，
      // 抢不到就老老实实让位。
      try {
        if (now() - statSync(path).mtimeMs < staleMs) return false
        rmSync(path, { force: true })
      } catch {
        return false
      }
      return take() === 'ok'
    },
    release() {
      if (!owned) return false
      owned = false
      try {
        rmSync(path, { force: true })
        return true
      } catch {
        return false
      }
    },
  }
}
