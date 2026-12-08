/**
 * 专项改造的落盘适配器。
 *
 * 为什么需要它：`createRetrofitChain` 的状态默认在内存闭包里，
 * 进程重启就回到 0/4。而专项改造是**跨多轮对话**才走得完的事
 * （反推需求 → 对照做成 → 人签 → 形成结论），
 * 状态丢了等于每次都得从第一步重来——那就永远走不到第 4 步。
 *
 * 两条刻意的设计：
 *
 *  1. **忽略 sessionId**：专项改造针对的是**项目**，不是某次会话。
 *     按会话存会让每个新会话看到 0/4（这也是之前「永远 0/4」的成因之一）。
 *     落盘位置 `<projectRoot>/.coderef/retrofit/journal.json`，一个项目一份。
 *
 *  2. **读失败就当空**：文件损坏、权限不足、格式变了，
 *     都退回「没有记录」而不是抛错——宁可让用户重走一遍，
 *     也不能让一个坏文件把插件激活搞崩。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * @param {string | (() => string)} projectRoot
 * @param {{ debug?: Function, warn?: Function }} [log]
 * @returns {{ load: (sessionId?: string) => { items: any[], pending: any[] } | null, save: (sessionId: string, state: any) => void }}
 */
export function createRetrofitJournal(projectRoot, log) {
  const fileOf = () => join(
    typeof projectRoot === 'function' ? projectRoot() : projectRoot,
    '.coderef', 'retrofit', 'journal.json',
  )

  return {
    /** 忽略 sessionId：状态属于项目，不属于会话。 */
    load() {
      const path = fileOf()
      if (!existsSync(path)) return null
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8'))
        // 兼容两种历史形状：{items,pending} 或裸 items 数组
        if (Array.isArray(raw)) return { items: raw, pending: [] }
        if (raw !== null && typeof raw === 'object') {
          return {
            items: Array.isArray(raw.items) ? raw.items : [],
            pending: Array.isArray(raw.pending) ? raw.pending : [],
          }
        }
        return null
      } catch (error) {
        // 坏文件不能让激活失败：当空处理，并留一条能查的日志。
        log?.warn?.(`coderef-dsh: 专项改造记录读不出来，按空处理：${String(error?.message ?? error)}`)
        return null
      }
    },

    /** 写失败只记日志：丢一次记录是重走一遍，抛错会拖垮一轮对话。 */
    save(_sessionId, state) {
      const path = fileOf()
      try {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, JSON.stringify({
          items: Array.isArray(state?.items) ? state.items : [],
          pending: Array.isArray(state?.pending) ? state.pending : [],
          saved_at: new Date().toISOString(),
        }, null, 2), 'utf8')
      } catch (error) {
        log?.warn?.(`coderef-dsh: 专项改造记录写不进去：${String(error?.message ?? error)}`)
      }
    },
  }
}
