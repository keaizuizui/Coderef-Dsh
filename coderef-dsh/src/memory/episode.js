/**
 * 记忆的事实有效期与 episode 溯源（Graphiti 的双时间语义，重写实现）。
 *
 * 要回答的问题：这条环境事实是**什么时候**学到的、依据哪一次扫描、有没有被
 * 后来的扫描**推翻**。原来的 `memory/digest.js` 只有一个字符串缓存：新一轮扫描
 * 直接把上一轮覆盖掉，事后查不回「当时为什么这么判」。
 *
 * 三条设计（都不引入图数据库，只用一个追加文件）：
 *   1. **episode 是溯源终点**：每次内核扫描记一条 episode，所有事实都指向它；
 *   2. **失效而非删除**：同一事实再次被看到时，旧记录被 close（validUntil +
 *      supersededBy），不删行——「当时为真」永远可查；
 *   3. **有效期是确定性的**：`validUntil` 只在被取代时写；另外按 `maxAgeMs`
 *      计算「多久没被复核」，渲染时如实标出来，不假装永远新鲜。
 *
 * 没被再次看到的旧事实**不会**被自动判为失效：没看到不等于被推翻。
 *
 * 只用 `node:` 内置。
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 环境事实多久没被复核就标「需复核」：机器级事实变化慢，给 30 天。 */
export const DEFAULT_MAX_AGE_MS = 30 * 86_400_000

/** 渲染时最多列几条；超过就只是噪音。 */
const DEFAULT_MAX_ITEMS = 8

/**
 * 事实的稳定键。
 *
 * 环境事实的形态是「主题：值」（`python: /usr/bin/python3`），所以身份用
 * **kind + 主题**：同一个主题换了值，是「旧事实被推翻」，不是两条事实并存。
 * 没有冒号主题的事实退回 kind + 全文——没有主题就没有可靠的同一性，宁可并存
 * 也不把两条不同的事误合成一条。
 *
 * @param {string} kind
 * @param {string} text
 * @returns {string}
 */
export function factKey(kind, text) {
  const normalized = String(text ?? '').replace(/\s+/gu, ' ').trim()
  const match = /^([^:：]{1,40})[:：]/u.exec(normalized)
  const subject = match === null ? normalized : match[1].trim()
  return `${String(kind ?? '')}\u0000${subject}`
}

/**
 * @param {string} seed
 * @returns {string}
 */
function shortHash(seed) {
  return createHash('sha1').update(seed, 'utf8').digest('hex').slice(0, 12)
}

/**
 * 追加式 episode 存储。
 *
 * @param {object} options
 * @param {string} options.file 追加文件（`.coderef/dsh/memory-episodes.jsonl`）
 * @param {any} [options.log]
 * @param {() => number} [options.now]
 */
export function createEpisodeStore({ file, log, now = () => Date.now() } = {}) {
  const logger = log ?? console
  const path = String(file ?? '')
  /** `file` 为空时退化为进程内存储：单测与「项目根不存在」的场合仍可工作。 */
  const memory = []

  /**
   * @param {Record<string, any>} record
   */
  function append(record) {
    memory.push(record)
    if (path.length === 0) return
    const dir = dirname(path)
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8')
    } catch (error) {
      // 账本丢一条远好过让一次注入失败；写入失败要留痕，不静默。
      logger.warn?.(`coderef-dsh: 记忆 episode 写入失败：${String(error?.message ?? error)}`)
    }
  }

  /**
   * @returns {Array<Record<string, any>>}
   */
  function readAll() {
    if (path.length === 0) return memory.slice()
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn?.(`coderef-dsh: 记忆 episode 读取失败：${String(error?.message ?? error)}`)
      }
      return []
    }
    const records = []
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      try {
        records.push(JSON.parse(line))
      } catch {
        // 撕裂的最后一行不能吞掉它前面完整的记录。
      }
    }
    return records
  }

  /**
   * 回放：得到每个事实的当前状态。只读，不改文件。
   * @returns {Map<string, Record<string, any>>} factId → fact
   */
  function replay() {
    /** @type {Map<string, Record<string, any>>} */
    const facts = new Map()
    for (const record of readAll()) {
      if (record.type === 'fact' && typeof record.id === 'string') {
        facts.set(record.id, {
          id: record.id,
          key: String(record.key ?? ''),
          kind: String(record.kind ?? ''),
          text: String(record.text ?? ''),
          episode: String(record.episode ?? ''),
          validFrom: String(record.validFrom ?? ''),
          validUntil: null,
          supersededBy: null,
        })
        continue
      }
      if (record.type === 'close' && typeof record.factId === 'string') {
        const fact = facts.get(record.factId)
        if (fact === undefined) continue
        fact.validUntil = String(record.ts ?? '')
        fact.supersededBy = String(record.supersededBy ?? '')
      }
    }
    return facts
  }

  return {
    /**
     * 记一次扫描（episode）并把这一批事实合入。
     *
     * @param {{ source?: string, trigger?: string, session?: string, items: Array<{ kind?: string, text?: string }> }} input
     * @returns {{ episodeId: string, opened: number, closed: number, skipped: number }}
     */
    recordEpisode({ source = 'unknown', trigger = 'refresh', session = 'global', items } = {}) {
      const ts = now()
      const iso = new Date(ts).toISOString()
      const list = (Array.isArray(items) ? items : [])
        .map(item => ({
          kind: String(item?.kind ?? '事实'),
          text: typeof item?.text === 'string' ? item.text.trim() : '',
        }))
        .filter(item => item.text.length > 0)
      if (list.length === 0) return { episodeId: '', opened: 0, closed: 0, skipped: 0 }

      const episodeId = shortHash(`${iso}:${source}:${trigger}:${list.length}:${list[0].text}`)
      const active = new Map()
      for (const fact of replay().values()) {
        if (fact.validUntil === null) active.set(fact.key, fact)
      }

      append({
        type: 'episode',
        id: episodeId,
        ts: iso,
        source,
        trigger,
        session,
        count: list.length,
      })

      let opened = 0
      let closed = 0
      let index = 0
      for (const item of list) {
        const key = factKey(item.kind, item.text)
        const factId = shortHash(`${episodeId}:${index}:${key}`)
        index += 1
        const previous = active.get(key)
        if (previous !== undefined) {
          // 同一事实再次被看到（或内容被改写）：旧记录 close（失效而非删除），
          // 新记录带上新 episode——「当时为真」永远可查。
          append({ type: 'close', ts: iso, factId: previous.id, supersededBy: factId })
          closed += 1
        }
        append({
          type: 'fact',
          id: factId,
          ts: iso,
          key,
          kind: item.kind,
          text: item.text,
          episode: episodeId,
          validFrom: iso,
        })
        opened += 1
        active.delete(key)
      }
      return { episodeId, opened, closed }
    },

    /**
     * @param {{ includeClosed?: boolean }} [options]
     * @returns {Array<Record<string, any>>}
     */
    facts({ includeClosed = false } = {}) {
      const all = [...replay().values()]
      return includeClosed ? all : all.filter(fact => fact.validUntil === null)
    },

    /**
     * 双时间查询：某个时刻为真的事实。
     * @param {string} iso
     * @returns {Array<Record<string, any>>}
     */
    asOf(iso) {
      const at = Date.parse(iso)
      if (!Number.isFinite(at)) return []
      return [...replay().values()].filter(fact => {
        const from = Date.parse(fact.validFrom)
        const until = fact.validUntil === null ? Infinity : Date.parse(fact.validUntil)
        return Number.isFinite(from) && from <= at && at < until
      })
    },

    /** @returns {Array<Record<string, any>>} episode 记录（倒序） */
    episodes() {
      return readAll().filter(record => record.type === 'episode').reverse()
    },

    /**
     * 渲染成注入用的记忆段。保留既有前缀与 `- ` 行形态，只在行尾补溯源与新鲜度。
     *
     * @param {{ maxItems?: number, maxAgeMs?: number }} [options]
     * @returns {string} 空字符串表示没有可用事实
     */
    render({ maxItems = DEFAULT_MAX_ITEMS, maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
      const at = now()
      const facts = [...replay().values()]
        .filter(fact => fact.validUntil === null)
        .slice(0, maxItems)
      if (facts.length === 0) return ''
      const lines = facts.map(fact => {
        const seenAt = Date.parse(fact.validFrom)
        const ageMs = Number.isFinite(seenAt) ? at - seenAt : Number.POSITIVE_INFINITY
        const stale = ageMs > maxAgeMs
        const since = Number.isFinite(seenAt) ? new Date(seenAt).toISOString().slice(0, 10) : '未知日期'
        const age = Number.isFinite(ageMs) ? Math.floor(ageMs / 86_400_000) : null
        const tag = stale
          ? `过期未复核：上次 ${since}${age === null ? '' : `（${age} 天前）`}`
          : `来源 ${fact.episode.slice(0, 6)} · ${since}`
        return `- ${fact.kind}：${fact.text}（${tag}）`
      })
      return ['[记忆] 环境事实（确定性扫描，非模型推断）', ...lines].join('\n')
    },
  }
}
