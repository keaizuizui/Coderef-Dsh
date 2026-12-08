/**
 * 度量快照（阶段五批次 J）：把一次采集到的全部指标落盘成可追溯的 JSON。
 *
 * 定位：快照是证据，不是门面。
 *   - 零分母的指标照抄 value:null + reason，绝不转 0；
 *   - trustworthy:false 的项原样保留（含不可信原因）；
 *   - 同日重写 = 覆盖为当天最新（文件名即日期，天然幂等）。
 *
 * 写失败只 warn 不抛：快照锦上添花，绝不能因为写不下而弄坏一次工具调用。
 *
 * 路径：<project>/.coderef/dsh/metrics/<YYYY-MM-DD>.json
 * 内容：{ written_at, indicators, sample_sizes, unbound_sessions, notes }
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DEFAULT_DAYS, createMetricsCollector } from './collector.js'
import { computeApproximations, computeIndicators } from './indicators.js'
import { diffIndicators, renderDiff } from './diff.js'

export { diffIndicators, renderDiff }

/** 快照文件名：本地日期 YYYY-MM-DD。 */
const SNAPSHOT_NAME = /^\d{4}-\d{2}-\d{2}\.json$/

/** 本地时区的日期戳（不是 UTC：快照的「一天」应该跟用户的日历一致）。 */
function dateStamp(at = new Date()) {
  const year = at.getFullYear()
  const month = String(at.getMonth() + 1).padStart(2, '0')
  const day = String(at.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * @param {object} options
 * @param {string} options.dir 快照目录（约定 <project>/.coderef/dsh/metrics）
 * @param {{ warn?: (msg: string) => void }} [options.log]
 */
export function createSnapshotWriter({ dir, log } = {}) {
  const base = String(dir ?? '')
  let lastWritten = null

  /** @param {string} date */
  function pathFor(date) {
    return join(base, `${date}.json`)
  }

  /** 目录里现有的快照日期，升序。目录不存在/不可读 = 空列表。 */
  function dates() {
    try {
      return readdirSync(base)
        .filter(name => SNAPSHOT_NAME.test(name))
        .map(name => name.slice(0, -'.json'.length))
        .sort()
    } catch (error) {
      if (error?.code !== 'ENOENT') log?.warn?.(`度量快照：列目录 ${base} 失败：${String(error?.message ?? error)}`)
      return []
    }
  }

  /**
   * 组装快照内容。指标原样收录——value:null、reason、trustworthy:false 都是证据。
   * @param {Array<Record<string, any>>} indicators 全部指标（本名 4 + 近似 4）
   * @param {{ raw?: any, notes?: string[], writtenAt?: Date }} [options]
   */
  function buildSnapshot(indicators, { raw, notes, writtenAt } = {}) {
    const list = Array.isArray(indicators) ? indicators : []
    const drift = list.find(metric => Array.isArray(metric?.unboundSessions))
    return {
      written_at: (writtenAt ?? new Date()).toISOString(),
      indicators: list,
      sample_sizes: raw === null || raw === undefined ? {} : {
        guard_events: (raw?.guardEvents ?? []).length,
        stage_events: (raw?.stageEvents ?? []).length,
        bindings: (raw?.bindings ?? []).length,
        audit_records: (raw?.auditRecords ?? []).length,
        git_files: (raw?.gitFiles ?? []).length,
        dispatcher_total: Number(raw?.dispatcher?.total ?? 0),
      },
      unbound_sessions: drift?.unboundSessions ?? [],
      notes: (Array.isArray(notes) ? notes : []).map(String),
    }
  }

  /**
   * 写当天快照（同日覆盖）。
   * @param {Array<Record<string, any>>} indicators
   * @param {{ raw?: any, notes?: string[], at?: Date }} [options] raw 传入采集器
   *   输出时同时记录各数据源行数；缺省则只有指标本身。
   * @returns {{ ok: true, path: string, snapshot: any } | { ok: false, error: string }}
   */
  function write(indicators, { raw, notes, at } = {}) {
    try {
      const snapshot = buildSnapshot(indicators, { raw, notes, writtenAt: at })
      mkdirSync(base, { recursive: true })
      const file = pathFor(dateStamp(at instanceof Date ? at : undefined))
      writeFileSync(file, JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
      lastWritten = snapshot
      return { ok: true, path: file, snapshot }
    } catch (error) {
      const reason = String(error?.message ?? error)
      log?.warn?.(`度量快照：写入失败：${reason}`)
      return { ok: false, error: reason }
    }
  }

  /**
   * 最新一份快照；文件全部损坏时逐份回退，仍没有则 null（不造空快照）。
   * @returns {any}
   */
  function latest() {
    const all = dates()
    for (let index = all.length - 1; index >= 0; index -= 1) {
      try {
        return JSON.parse(readFileSync(pathFor(all[index]), 'utf8'))
      } catch (error) {
        log?.warn?.(`度量快照：读取 ${all[index]}.json 失败：${String(error?.message ?? error)}`)
      }
    }
    return null
  }

  /**
   * 当前指标与上一份快照的五类对比。current 缺省用本进程最后一次 write 的指标。
   * @param {any} previous 快照对象（可 null = 没有上一份）
   * @param {Array<Record<string, any>>} [current]
   */
  function diffWith(previous, current) {
    return diffIndicators(previous?.indicators ?? [], current ?? lastWritten ?? [])
  }

  return { write, latest, diffWith, dates, dir: base }
}

/**
 * 一份快照的人读摘要。
 * @param {any} snapshot
 */
export function renderSnapshot(snapshot) {
  if (snapshot === null || snapshot === undefined) return '度量快照：尚无快照'
  const lines = [`【度量快照 ${String(snapshot.written_at ?? '')}】`]
  for (const metric of Array.isArray(snapshot.indicators) ? snapshot.indicators : []) {
    const value = metric?.value === null || metric?.value === undefined
      ? '不可算'
      : `${Math.round(Number(metric.value) * 100)}%`
    const proxy = metric?.isApproximation ? '（近似口径）' : ''
    const distrust = metric?.trustworthy === false ? ` [不可信：${String(metric?.reason ?? '')}]` : ''
    const reason = (metric?.value === null || metric?.value === undefined) && metric?.reason
      ? `：${metric.reason}`
      : ''
    lines.push(`- ${String(metric?.name ?? '')}${proxy}：${value}${reason}（分子 ${Number(metric?.numerator ?? 0)} / 分母 ${Number(metric?.denominator ?? 0)}）${distrust}`)
  }
  const sizes = snapshot.sample_sizes
  if (sizes !== null && typeof sizes === 'object') {
    lines.push(`样本量：guard ${Number(sizes.guard_events ?? 0)}、stage ${Number(sizes.stage_events ?? 0)}、绑定 ${Number(sizes.bindings ?? 0)}、审计 ${Number(sizes.audit_records ?? 0)}、git 文件 ${Number(sizes.git_files ?? 0)}、调度任务 ${Number(sizes.dispatcher_total ?? 0)}`)
  }
  const unbound = Array.isArray(snapshot.unbound_sessions) ? snapshot.unbound_sessions : []
  if (unbound.length > 0) lines.push(`无绑定会话（不进跑偏率分母）：${unbound.join('、')}`)
  const notes = Array.isArray(snapshot.notes) ? snapshot.notes : []
  for (const note of notes) lines.push(`备注：${note}`)
  return lines.join('\n')
}

/**
 * 显式快照工具（默认开启）：write=落盘当天快照；latest=只读查询最新；diff=与最新快照对比。
 * 不改任何判定，只消费已经落盘的证据。
 * @param {object} options
 * @param {string | (() => string)} options.root 项目根目录
 * @param {number} [options.days] 统计窗口（与采集器一致）
 * @param {{ info?: (msg: string) => void, warn?: (msg: string) => void }} [options.log]
 */
export function createSnapshotToolDefinition({ root, days = DEFAULT_DAYS, log } = {}) {
  return {
    name: 'coderef_metrics_snapshot',
    description: [
      '度量快照（只读查询 + 显式写入）：write=把当前全部 8 个指标写入 .coderef/dsh/metrics/<日期>.json（同日覆盖）；',
      'latest=只读查看最新快照；diff=当前采集结果与最新快照对比，退化为不可算会显著标注。',
      '零分母的指标一律是 value:null + 原因，绝不转 0；快照是证据，不是门面。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'write=写入当天快照；latest=查看最新快照；diff=与最新快照对比。默认 latest。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { report: { type: 'string' } },
        required: ['report'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.report ?? '') }],
    },
    async execute(args) {
      const resolved = typeof root === 'function' ? root() : root
      const dir = join(resolved, '.coderef', 'dsh', 'metrics')
      const writer = createSnapshotWriter({ dir, log })
      const action = String(args?.action ?? 'latest')

      if (action === 'write') {
        const collector = createMetricsCollector({ root: resolved, days, log })
        const raw = collector.collectRaw()
        const indicators = [...computeIndicators(raw), ...computeApproximations(raw)]
        const result = writer.write(indicators, { raw })
        if (!result.ok) return { report: `度量快照：写入失败：${result.error}` }
        log?.info?.(`coderef-dsh: metrics snapshot written: ${result.path}`)
        return { report: `已写入快照：${result.path}\n${renderSnapshot(result.snapshot)}` }
      }

      if (action === 'diff') {
        const previous = writer.latest()
        const collector = createMetricsCollector({ root: resolved, days, log })
        const raw = collector.collectRaw()
        const current = [...computeIndicators(raw), ...computeApproximations(raw)]
        const diff = diffIndicators(previous?.indicators ?? [], current)
        const previousDate = previous?.written_at ? String(previous.written_at) : null
        return { report: renderDiff(diff, { previousDate }) }
      }

      const snapshot = writer.latest()
      return { report: renderSnapshot(snapshot) }
    },
  }
}
