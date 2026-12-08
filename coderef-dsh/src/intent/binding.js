/**
 * 任务范围声明（intent binding）。
 *
 * 一个会话同一时间只能有一个任务范围。绑定必须由调用方**显式**给出——本模块
 * 不猜"当前任务"，也没有"默认 L0"：没有绑定就是 `null`，否则跑偏率的分母会被
 * 一个伪造的范围污染（见 mods/design/H-跑偏检测与度量.md §1、§4）。
 *
 * 落盘位置：`<project>/.coderef/dsh/intent/<session>.json`，字段：
 *   intent_id / tier (L0|L1|L2) / work_item_id / bound_at / session
 *
 * 内存与磁盘双读：current() 以内存为准但会核对磁盘；read() 只读磁盘。
 * 两者不一致时**以磁盘为准**并 warn（磁盘是追溯证据，内存只是本轮缓存）。
 */
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const TIERS = new Set(['L0', 'L1', 'L2'])

/** session 用作文件名：只接受安全字符，禁止路径穿越。 */
function safeSession(session) {
  if (typeof session !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(session)
      || session === '.' || session === '..' || session.includes('..')) {
    throw new TypeError(`intent binding: 非法 session ${JSON.stringify(session)}`)
  }
  return session
}

function nonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`intent binding: ${field} 必须是非空字符串`)
  }
  return value
}

/**
 * @param {object} options
 * @param {string} options.dir 项目根目录（落盘在其 `.coderef/dsh/intent/` 下）
 * @param {{ warn?: (msg: string) => void }} [options.log]
 */
export function createIntentBinding({ dir, log } = {}) {
  if (typeof dir !== 'string' || dir.length === 0) {
    throw new TypeError('intent binding: dir 必须是非空字符串（项目根目录）')
  }
  const bindingDir = join(dir, '.coderef', 'dsh', 'intent')
  /** @type {Map<string, Record<string, any>>} */
  const memory = new Map()

  const warn = message => log?.warn?.(message)
  const fileFor = session => join(bindingDir, `${session}.json`)

  /** 只从磁盘读；无绑定返回 null（不是"默认 L0"）。 */
  async function read(session) {
    const key = safeSession(session)
    let text
    try {
      text = await readFile(fileFor(key), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`intent binding: ${fileFor(key)} 不是合法 JSON（${error?.message ?? error}）`)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  }

  function same(a, b) {
    return a.intent_id === b.intent_id && a.tier === b.tier
      && a.work_item_id === b.work_item_id
  }

  /**
   * 从内存读，但用磁盘核对。不一致时以磁盘为准并 warn。
   * 两边都没有绑定时返回 null——绝不返回"默认 L0"。
   */
  async function current(session) {
    const key = safeSession(session)
    const mem = memory.get(key) ?? null
    const disk = await read(key)

    if (disk === null) {
      if (mem !== null) {
        warn(`intent binding: session ${key} 内存有绑定但磁盘文件缺失，以磁盘为准（清除内存绑定）`)
        memory.delete(key)
      }
      return null
    }
    if (mem === null) {
      warn(`intent binding: session ${key} 内存无绑定但磁盘有绑定，以磁盘为准（回填内存）`)
      memory.set(key, disk)
      return disk
    }
    if (!same(mem, disk)) {
      warn(`intent binding: session ${key} 内存与磁盘绑定不一致（内存 ${mem.intent_id} / 磁盘 ${disk.intent_id}），以磁盘为准`)
      memory.set(key, disk)
      return disk
    }
    return mem
  }

  /**
   * 显式绑定任务范围。
   * - 同一 intent 重复 bind：幂等，返回已有绑定（bound_at 不变）。
   * - 不同 intent：冲突，返回 `ok:false` 与原因，**不覆盖**已有绑定。
   *
   * @returns {Promise<{ ok: true, binding: Record<string, any>, idempotent: boolean }
   *   | { ok: false, conflict: true, reason: string, binding: Record<string, any> }>}
   */
  async function bind(session, { intentId, tier, workItemId } = {}) {
    const key = safeSession(session)
    const id = nonEmptyString(intentId, 'intentId')
    if (!TIERS.has(tier)) {
      throw new TypeError(`intent binding: tier 必须是 L0/L1/L2 之一（显式给出，不默认 L0），收到 ${JSON.stringify(tier)}`)
    }
    const work = workItemId === undefined || workItemId === null
      ? ''
      : nonEmptyString(workItemId, 'workItemId')

    // 先核对磁盘：内存可能是过期缓存，冲突判定必须以落盘事实为准。
    const existing = await read(key)
    if (existing !== null) {
      memory.set(key, existing)
      if (existing.intent_id === id && existing.tier === tier
          && (existing.work_item_id ?? '') === work) {
        return { ok: true, binding: existing, idempotent: true }
      }
      if (existing.intent_id !== id) {
        return {
          ok: false,
          conflict: true,
          reason: `session ${key} 已绑定 intent ${existing.intent_id}（${existing.tier}），不能改绑 ${id}；请先 clear(session)`,
          binding: existing,
        }
      }
      // 同一 intent 但 tier / work_item_id 变了：仍视为同一任务的重复声明，保持原样。
      return { ok: true, binding: existing, idempotent: true }
    }

    const binding = {
      intent_id: id,
      tier,
      work_item_id: work,
      bound_at: new Date().toISOString(),
      session: key,
    }
    await mkdir(bindingDir, { recursive: true })
    await writeFile(fileFor(key), `${JSON.stringify(binding, null, 2)}\n`, 'utf8')
    memory.set(key, binding)
    return { ok: true, binding, idempotent: false }
  }

  /** 清除绑定（内存 + 磁盘），可重复调用。 */
  async function clear(session) {
    const key = safeSession(session)
    memory.delete(key)
    try {
      await unlink(fileFor(key))
      return true
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
  }

  return { bind, current, clear, read }
}
