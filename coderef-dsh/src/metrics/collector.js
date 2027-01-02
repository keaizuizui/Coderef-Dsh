/**
 * 度量采集器（阶段四批次 D）：把已经落盘的证据变成可以计算的数字。
 *
 * 只读白名单数据源，绝不新增埋点：
 *   - .coderef/audit_log/dsh-guard.jsonl     guard 判定（denial-log.js 落盘）
 *   - .coderef/dsh/stage/<session>.jsonl     阶段 / 确认的 attempt 镜像
 *   - .coderef/dsh/intent/<session>.json     任务范围绑定
 *   - .coderef/audit_log/YYYYMMDD.jsonl      内核审计日志（含调度终态块）
 *   - git 历史（git log）                     文件级多轮修改的旁证
 *
 * 任何数据源缺失都返回空集合，由 indicators 层输出「不可算」，
 * 绝不把「没有数据」伪装成「数据为零 / 一切健康」。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 默认统计窗口（天），与 dispatch-metrics.js / resident/metrics.js 一致。 */
export const DEFAULT_DAYS = 7

/** guard 判定日志的文件名（或 .coderef/audit_log/ 下唯一非日期 JSONL）。 */
const GUARD_FILE = 'dsh-guard.jsonl'

/**
 * @param {object} options
 * @param {string} options.root 项目根目录
 * @param {number} [options.days] 窗口天数
 * @param {(args: string[], cwd: string) => string} [options.gitRunner] git 执行器（测试可注入）
 * @param {{ warn?: (msg: string) => void }} [options.log]
 */
export function createMetricsCollector({ root, days = DEFAULT_DAYS, gitRunner, log } = {}) {
  const base = String(root ?? process.cwd())
  const auditDir = join(base, '.coderef', 'audit_log')
  const stageDir = join(base, '.coderef', 'dsh', 'stage')
  const intentDir = join(base, '.coderef', 'dsh', 'intent')

  const windowDays = Number.isFinite(Number(days)) && Number(days) > 0 ? Math.trunc(Number(days)) : DEFAULT_DAYS
  const sinceMs = Date.now() - windowDays * 24 * 60 * 60 * 1000

  /**
   * 逐行解析 JSONL；坏行跳过，绝不吞掉同一文件里其余完整记录。
   * @param {string} file
   * @returns {Array<Record<string, any>>}
   */
  function readJsonl(file) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') log?.warn?.(`度量采集：读取 ${file} 失败：${String(error?.message ?? error)}`)
      return []
    }
    const out = []
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      try {
        const parsed = JSON.parse(line)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed)
      } catch {
        // 截断的末行不能盖掉前面的完整记录。
      }
    }
    return out
  }

  /**
   * @param {string} dir
   * @returns {string[]}
   */
  function filesIn(dir) {
    try {
      return readdirSync(dir).sort()
    } catch (error) {
      if (error?.code !== 'ENOENT') log?.warn?.(`度量采集：列目录 ${dir} 失败：${String(error?.message ?? error)}`)
      return []
    }
  }

  /** @returns {boolean} 是否落在窗口内；无 ts 的记录保留（不伪造时间）。 */
  function inWindow(record) {
    const ts = Date.parse(String(record?.ts ?? ''))
    if (!Number.isFinite(ts)) return true
    return ts >= sinceMs
  }

  /** guard 判定事件：deny 与 guard 抛错两类。 */
  function guardEvents() {
    return readJsonl(join(auditDir, GUARD_FILE)).filter(inWindow)
  }

  /** 阶段 / 确认镜像：文件名即 session，摊平成带 session 的事件。 */
  function stageEvents() {
    const out = []
    for (const name of filesIn(stageDir)) {
      if (!name.endsWith('.jsonl')) continue
      let session
      try {
        session = decodeURIComponent(name.slice(0, -'.jsonl'.length))
      } catch {
        session = name.slice(0, -'.jsonl'.length)
      }
      for (const record of readJsonl(join(stageDir, name))) {
        if (inWindow(record)) out.push({ ...record, session: String(record.session ?? session) })
      }
    }
    return out
  }

  /** 已确认意图绑定：按 session 索引。 */
  function bindings() {
    /** @type {Array<Record<string, any>>} */
    const out = []
    for (const name of filesIn(intentDir)) {
      if (!name.endsWith('.json')) continue
      const session = name.slice(0, -'.json'.length)
      let parsed
      try {
        parsed = JSON.parse(readFileSync(join(intentDir, name), 'utf8'))
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          log?.warn?.(`度量采集：绑定 ${name} 解析失败：${String(error?.message ?? error)}`)
        }
        continue
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      if (!inWindow(parsed)) continue
      out.push({ ...parsed, session: String(parsed.session ?? session) })
    }
    return out
  }

  /**
   * 内核审计记录（6.7.1 收紧：只认内核按天写的 `YYYYMMDD.jsonl`）。
   * 以前只排除 `dsh-guard.jsonl`、其余 `.jsonl` 全收——任何新塞进 audit_log/ 的
   * 插件日志（例如 events-*.jsonl）都会被当成审计记录，灌水「规范遵守率」等指标。
   */
  function auditRecords() {
    const out = []
    for (const name of filesIn(auditDir)) {
      if (!/^\d{8}\.jsonl$/.test(name)) continue
      for (const record of readJsonl(join(auditDir, name))) {
        if (inWindow(record)) out.push(record)
      }
    }
    return out
  }

  /**
   * 调度终态：只读内核审计日志里已经落盘的 dispatcher 聚合块，
   * 不读白名单外的 .coderef/dispatch/**。没有就是不可算。
   * @param {Array<Record<string, any>>} records
   */
  function dispatcherFrom(records) {
    let found = null
    for (const record of records) {
      const block = record?.dispatcher
      if (block !== null && typeof block === 'object' && Number.isFinite(Number(block.total))) {
        found = { total: Math.trunc(Number(block.total)), by_status: { ...(block.by_status ?? {}) } }
      }
    }
    return found
  }

  /**
   * git 历史里被改过的文件序列（同一路径多次出现 = 多轮修改）。
   * git 不可用 / 不是仓库时返回空数组，调用方据此输出「不可算」。
   */
  function gitFiles() {
    const run = gitRunner ?? ((args, cwd) => execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }))
    try {
      const text = String(run(['log', '--name-only', '--pretty=format:'], base) ?? '')
      return text.split('\n').map(line => line.trim()).filter(line => line.length > 0)
    } catch (error) {
      log?.warn?.(`度量采集：git log 不可用：${String(error?.message ?? error)}`)
      return []
    }
  }

  /** 一次采集：所有原始证据 + 可核对的字段清单。 */
  function collectRaw() {
    const audit = auditRecords()
    return {
      window: `${windowDays}d`,
      since: new Date(sinceMs).toISOString(),
      sources: [
        '.coderef/audit_log/dsh-guard.jsonl',
        '.coderef/dsh/stage/<session>.jsonl',
        '.coderef/dsh/intent/<session>.json',
        '.coderef/audit_log/*.jsonl',
        'git log',
      ],
      guardEvents: guardEvents(),
      stageEvents: stageEvents(),
      bindings: bindings(),
      auditRecords: audit,
      dispatcher: dispatcherFrom(audit),
      gitFiles: gitFiles(),
    }
  }

  return { collectRaw, guardEvents, stageEvents, bindings, auditRecords, gitFiles }
}
