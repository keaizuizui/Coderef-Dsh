/**
 * 规则账本：单条判据的命中 / 误报 / 退役，补 `metrics/` 与 `whitelist` 之间的空档。
 *
 * 为什么需要它：6.X 原来只有「别再报」白名单与整体指标，没有**单条规则**粒度的
 * 账。判据库只增不减是这类工具的通病（条数好看，报出来的东西没人信），这一层
 * 就是给它装一个删除键（weakreferee 的生命周期四件套）：
 *
 *   - 观察期：新判据先 warn；攒到 10 次真实触发才进候选（同一条 120 秒内反复
 *     触发只算一次）。
 *   - 转正：误报比例 ≤ 10%，且**有人核过**——没人判过就是不给升级资格，不是默认没错。
 *   - 降级：已生效却误报超一成 → 建议退回只提醒。
 *   - 退役：观察满 30 天零触发 → 建议撤掉；零命中不算「准确率 100%」，记「未观测」。
 *
 * 三条职责边界（每一条都是纪律）：
 *   1. 账本只读 + 追加；**误报登记必须有人拍板**：人跑 `scripts/rule-verdict.mjs` /
 *      `scripts/fp-entry.mjs`，或 AI 在用户明确授权后经 `coderef_whitelist(action=add)`
 *      登记具体位置（source=agent-authorized，随条目落盘授权原文/会话）；无授权的
 *      AI 推断不能自行豁免——「让 AI 自己改标尺，它就能自己给自己开路」。
 *   2. 引擎只出结论，不改判据；升级/退役要人签字。
 *   3. 时间只用于聚合（120 秒去重、30 天观察期），不写进任何发布物。
 *
 * 落盘两个追加文件（都在 `.coderef/dsh/`，运行时产物，不进版本控制）：
 *   rule-events.jsonl    warn / skip 事件（block 已在 dsh-guard.jsonl 里）
 *   rule-verdicts.jsonl  人对某条判据的判定（true_positive / false_positive）
 *
 * 与 `report/known-false-positives.js` / `report/fp-store.js` 的关系：
 *   - `known-false-positives.js` 只是随发布物走的**种子**；
 *   - 运行时误报归属以项目内 `.coderef/dsh/false-positives.json`（fp-store）为准，
 *     由人跑 `scripts/fp-entry.mjs` 登记，或由 AI 在用户明确授权后经
 *     `coderef_whitelist(action=add)` 登记具体位置（source=agent-authorized）；
 *   - 本账本记录的是「单条判据被触发/被判错」的历史，用来出「该降/该撤/该留」，
 *     不参与过滤。三者互相引用，各管一段：账本管生命周期，fp-store 管放过什么。
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 真实触发的去重窗口：同一条 120 秒内反复触发只算一次。 */
export const DEDUPE_WINDOW_MS = 120_000
/** 进候选需要的真实触发次数。 */
export const PROMOTE_MIN_HITS = 10
/** 误报比例上限（含）。 */
export const MAX_FALSE_POSITIVE_RATE = 0.1
/** 观察满这么多天零触发 → 建议退役。 */
export const RETIRE_AFTER_DAYS = 30

/** 人对一条判据的两种判定。`unknown` 只是「还没判」，不落盘。 */
export const HUMAN_VERDICTS = Object.freeze(['true_positive', 'false_positive'])

const EVENTS_FILE = 'rule-events.jsonl'
const VERDICTS_FILE = 'rule-verdicts.jsonl'

/**
 * @param {object} [options]
 * @param {string} [options.dir] `.coderef/dsh`
 * @param {any} [options.log]
 * @param {() => Array<Record<string, any>>} [options.readDenials] 读 dsh-guard.jsonl 的函数
 * @param {() => number} [options.now]
 */
export function createRuleLedger({ dir, log, readDenials, now = () => Date.now() } = {}) {
  const logger = log ?? console
  const base = String(dir ?? '.')
  const eventsFile = join(base, EVENTS_FILE)
  const verdictsFile = join(base, VERDICTS_FILE)

  /**
   * @param {string} file
   * @param {Record<string, any>} entry
   */
  function append(file, entry) {
    try {
      mkdirSync(base, { recursive: true })
      appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch (error) {
      logger.warn?.(`coderef-dsh: 规则账本写入失败：${String(error?.message ?? error)}`)
    }
  }

  /**
   * @param {string} file
   * @returns {Array<Record<string, any>>}
   */
  function readLines(file) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        logger.warn?.(`coderef-dsh: 规则账本读取失败：${String(error?.message ?? error)}`)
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

  return {
    /**
     * 记一条 warn / skip。block 不在这里记：它已经在 dsh-guard.jsonl 里，
     * 两处都记会让同一次命中被数两遍。
     *
     * @param {{ ruleId: string, action: 'warn'|'skip', tool?: string, session?: string, reason?: string }} event
     */
    record({ ruleId, action, tool, session, reason } = {}) {
      if (typeof ruleId !== 'string' || ruleId.length === 0) return
      if (action !== 'warn' && action !== 'skip') return
      append(eventsFile, {
        ts: new Date(now()).toISOString(),
        ruleId,
        action,
        tool: String(tool ?? ''),
        session: String(session ?? 'global'),
        reason: String(reason ?? ''),
      })
    },

    /**
     * 人对一条判据的判定。只由 `scripts/rule-verdict.mjs` 调用；模型侧不暴露写入口。
     * @param {{ ruleId: string, verdict: 'true_positive'|'false_positive', note?: string, by?: string }} input
     * @returns {{ ok: boolean, reason?: string }}
     */
    recordHumanVerdict({ ruleId, verdict, note, by } = {}) {
      if (typeof ruleId !== 'string' || ruleId.length === 0) return { ok: false, reason: 'ruleId 不能为空' }
      if (!HUMAN_VERDICTS.includes(verdict)) {
        return { ok: false, reason: `verdict 只能是 ${HUMAN_VERDICTS.join(' / ')}` }
      }
      append(verdictsFile, {
        ts: new Date(now()).toISOString(),
        ruleId,
        verdict,
        note: String(note ?? ''),
        by: String(by ?? 'human'),
      })
      return { ok: true }
    },

    /** @returns {Array<Record<string, any>>} */
    events() {
      return readLines(eventsFile)
    },

    /** @returns {Array<Record<string, any>>} */
    verdicts() {
      return readLines(verdictsFile)
    },

    /**
     * 单条判据的账 + 生命周期结论。
     * @returns {Array<{
     *   ruleId: string, blocks: number, warns: number, skips: number, hits: number,
     *   firstSeenAt: string|null, lastSeenAt: string|null, ageDays: number|null,
     *   reviewed: boolean, falsePositiveRate: number|null,
     *   health: 'promote'|'hold'|'demote'|'retire'|'unobserved', reason: string,
     * }>}
     */
    snapshot() {
      /** @type {Map<string, { blocks: number, warns: number, skips: number, ts: number[], all: number[] }>} */
      const byRule = new Map()
      const bucketOf = ruleId => {
        const entry = byRule.get(ruleId) ?? { blocks: 0, warns: 0, skips: 0, ts: [], all: [] }
        byRule.set(ruleId, entry)
        return entry
      }

      /**
       * 两份账本（dsh-guard.jsonl 的 block、rule-events.jsonl 的 warn/skip）
       * 必须**先按时间合并再数**。旧实现先数完全部 block、再数 warn，于是：
       * 一条 10:00 的 warn 排在一条 10:10 的 block 之后被处理时，
       * `ts - previous` 是负数，落在 120 秒窗口内被当成重复丢掉——
       * 两次真实触发只记一次，观察期永远攒不满 10 次，转正被无限推迟。
       * 这不是精度问题，是「漏触发」。
       *
       * @type {Array<{ ruleId: string, at: number, kind: 'block'|'warn'|'skip' }>}
       */
      const merged = []
      for (const record of typeof readDenials === 'function' ? readDenials() : []) {
        if (record?.kind !== 'guard_denial') continue
        const ruleId = String(record.rule_id ?? record.ruleId ?? '')
        if (ruleId.length === 0) continue
        const ts = Date.parse(String(record.ts ?? ''))
        merged.push({ ruleId, kind: 'block', at: Number.isFinite(ts) ? ts : now() })
      }
      for (const event of readLines(eventsFile)) {
        const ruleId = String(event?.ruleId ?? '')
        if (ruleId.length === 0) continue
        const ts = Date.parse(String(event?.ts ?? ''))
        const kind = event.action === 'warn' ? 'warn' : event.action === 'skip' ? 'skip' : ''
        if (kind === '') continue
        merged.push({ ruleId, kind, at: Number.isFinite(ts) ? ts : now() })
      }
      // 稳定排序：同一毫秒的事件保持来源顺序，不影响「窗口内只算一次」。
      merged.sort((a, b) => a.at - b.at)

      /** 真实触发去重：同一条规则 120 秒内反复触发只算一次（滑动窗口）。 */
      const lastCounted = new Map()
      const countHit = (ruleId, ts) => {
        const previous = lastCounted.get(ruleId)
        if (previous !== undefined && ts - previous < DEDUPE_WINDOW_MS) return
        lastCounted.set(ruleId, ts)
        const entry = bucketOf(ruleId)
        entry.ts.push(ts)
      }

      for (const event of merged) {
        const entry = bucketOf(event.ruleId)
        entry.all.push(event.at)
        if (event.kind === 'block') {
          entry.blocks += 1
          countHit(event.ruleId, event.at)
        } else if (event.kind === 'warn') {
          entry.warns += 1
          countHit(event.ruleId, event.at)
        } else {
          entry.skips += 1
        }
      }

      /** @type {Map<string, { tp: number, fp: number }>} */
      const human = new Map()
      for (const verdict of readLines(verdictsFile)) {
        const ruleId = String(verdict?.ruleId ?? '')
        if (ruleId.length === 0) continue
        const entry = human.get(ruleId) ?? { tp: 0, fp: 0 }
        if (verdict.verdict === 'false_positive') entry.fp += 1
        else if (verdict.verdict === 'true_positive') entry.tp += 1
        human.set(ruleId, entry)
      }

      const at = now()
      const rows = []
      for (const [ruleId, entry] of [...byRule.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const hits = entry.ts.length
        const stamps = entry.ts.slice().sort((a, b) => a - b)
        const allStamps = entry.all.slice().sort((a, b) => a - b)
        const first = allStamps[0] ?? null
        const last = stamps.length > 0 ? stamps[stamps.length - 1] : null
        const ageDays = first === null ? null : Math.floor((at - first) / 86_400_000)
        const reviewed = human.has(ruleId)
        const judged = human.get(ruleId) ?? { tp: 0, fp: 0 }
        const judgedTotal = judged.tp + judged.fp
        const falsePositiveRate = judgedTotal === 0 ? null : judged.fp / judgedTotal

        const { health, reason } = classify({
          hits,
          ageDays,
          reviewed,
          falsePositiveRate,
          judgedTotal,
        })

        rows.push({
          ruleId,
          blocks: entry.blocks,
          warns: entry.warns,
          skips: entry.skips,
          hits,
          firstSeenAt: first === null ? null : new Date(first).toISOString(),
          lastSeenAt: last === null ? null : new Date(last).toISOString(),
          ageDays,
          reviewed,
          falsePositiveRate,
          health,
          reason,
        })
      }
      return rows
    },

    /**
     * 人读报告。只出结论，不改判据。
     * @returns {string}
     */
    report() {
      const rows = this.snapshot()
      if (rows.length === 0) {
        return [
          '【规则账本】还没有任何命中或误报记录。',
          '这不是「判据都正确」——是「还没观测」。零命中记未观测，既不转正也不退役。',
          '误报由人登记：node scripts/rule-verdict.mjs <规则ID> false_positive --note "为什么是误报"',
        ].join('\n')
      }
      const label = {
        promote: '可转正候选',
        hold: '再观察',
        demote: '建议降为只提醒',
        retire: '建议撤掉',
        unobserved: '未观测',
      }
      const lines = ['【规则账本】按规则列账（120 秒内重复触发只算一次）']
      for (const row of rows) {
        const fp = row.falsePositiveRate === null
          ? '误报率不可算（还没人核过）'
          : `误报率 ${Math.round(row.falsePositiveRate * 100)}%`
        lines.push(
          `- ${row.ruleId}：${label[row.health]}｜命中 ${row.hits}（拦 ${row.blocks} / 提醒 ${row.warns} / 判不了 ${row.skips}）｜${fp}｜${row.reason}`,
        )
      }
      lines.push('说明：引擎只出结论，不改判据；转正、降级、退役都要人签字。')
      return lines.join('\n')
    },
  }
}

/**
 * 生命周期分类。纯函数，方便单测钉住每条阈值。
 *
 * @param {{ hits: number, ageDays: number|null, reviewed: boolean, falsePositiveRate: number|null, judgedTotal: number }} input
 * @returns {{ health: 'promote'|'hold'|'demote'|'retire'|'unobserved', reason: string }}
 */
export function classify({ hits, ageDays, reviewed, falsePositiveRate, judgedTotal }) {
  if (hits === 0) {
    if (ageDays !== null && ageDays >= RETIRE_AFTER_DAYS) {
      return { health: 'retire', reason: `观察满 ${ageDays} 天零触发，没有存在感` }
    }
    return { health: 'unobserved', reason: '零命中：不算准确率，是还没观测' }
  }
  if (falsePositiveRate !== null && falsePositiveRate > MAX_FALSE_POSITIVE_RATE) {
    return {
      health: 'demote',
      reason: `误报 ${judgedTotal} 条里超一成（${Math.round(falsePositiveRate * 100)}%），建议退回只提醒`,
    }
  }
  if (!reviewed || judgedTotal === 0) {
    return { health: 'hold', reason: '没人核过：没有升级资格，不是默认没错' }
  }
  if (hits < PROMOTE_MIN_HITS) {
    return { health: 'hold', reason: `真实触发 ${hits} 次，不足 ${PROMOTE_MIN_HITS} 次观察门槛` }
  }
  return { health: 'promote', reason: `命中 ${hits} 次且误报 ≤ ${Math.round(MAX_FALSE_POSITIVE_RATE * 100)}%，人工已核` }
}
