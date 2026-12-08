/**
 * 空值闸门：把"没有数据"和"没有问题"分开。
 *
 * 内核里有几类工具在 prerequisite 缺失时返回"正面结论 + 驱动数据 0"：
 * `arch_audit` 在图谱零边时仍给 health:10「优秀」，`gov_issues` 没跑过治理却
 * 返回 count:0，`dispatch_metrics` 没有审计日志却返回 total_calls:0。常驻层
 * 若照单全收，就会每轮注入一句"系统很健康"，而实际是"什么都没测"。
 *
 * 这个闸门不替内核修 bug，只在注入前问一个问题：**这个结论由多少数据驱动？**
 * 问不出来、或者驱动量为 0，就不放行。宁可这一轮不说，也不说错。
 *
 * 字段名刻意与 `src/tools/declarations/arch-audit.js` 的 `assertArchAudit`
 * 保持一致（`graph_stats.has_kg` / `graph_stats.calls_edges` /
 * `graph_stats.modules_in_call_graph` / `summary.health`），不另造一套。
 */
// 降级措辞与观测层共用同一个常量，不在常驻层复制第二份字符串。
import { DEGRADED_TEXT } from '../observation/empty-gate.js'

/**
 * 建一个空值闸门。
 *
 * @param {{ explain?: (result: any) => { count?: number, reason?: string, degradedText?: string, usable?: boolean } }} [config]
 *   `explain` 可以替换"驱动数据量"的读法；不传则按内核已知的结果形态读取。
 * @returns {{ inspect: (result: any) => { usable: boolean, reason: string, degradedText: string } }}
 */
export function createEmptyGate({ explain } = {}) {
  const reader = typeof explain === 'function' ? explain : readDrivingData

  return {
    /**
     * @param {any} result 内核返回体
     * @returns {{ usable: boolean, reason: string, degradedText: string }}
     */
    inspect(result) {
      const reject = (reason, degradedText = '') => ({ usable: false, reason, degradedText })

      try {
        if (!isObject(result)) return reject('内核返回的不是结构化结果，无法判断是否真的跑过')

        if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
          return reject(`内核明确报错：${String(result.error ?? '未知错误')}`)
        }

        // 很多工具没有 status 字段（arch_audit / arch_verify / change_guard）。
        // 没有 status 也没有 ok:true 时，就是"未明确成功"，不注入。
        const status = typeof result.status === 'string' ? result.status.toLowerCase() : ''
        const done = status === 'ok' || status === 'completed' || status === 'success'
          || status === 'done' || result.ok === true
        if (!done) return reject('结果未明确成功（既无 status 也无 ok=true）')

        const info = reader(result)
        if (!isObject(info)) return reject('驱动数据量不可读', DEGRADED_TEXT)
        if (info.usable === false) {
          return reject(info.reason || DEGRADED_TEXT, info.degradedText ?? DEGRADED_TEXT)
        }
        const count = toCount(info.count)
        if (count === 0) {
          return reject(info.reason || '驱动数据量为 0', info.degradedText || DEGRADED_TEXT)
        }
        return { usable: true, reason: '', degradedText: '' }
      } catch (error) {
        // 闸门自身（explain / reader）抛错：唯一允许"闸门出错"的出口，fail-closed。
        return reject(`闸门判定失败：${String(error?.message ?? error)}`, DEGRADED_TEXT)
      }
    },
  }
}

/**
 * 默认读法：从已知的内核结果形态里取出"驱动结论的数据量"。
 *
 * @param {any} result
 * @returns {{ count: number, reason?: string, degradedText?: string }}
 */
export function readDrivingData(result) {
  // 架构诊断：字段名与 assertArchAudit 完全一致，避免两套口径。
  if (isObject(result.graph_stats)) return archAuditDrivingData(result)

  // 记忆核验：checked 是内核自己报的检查条数；旧形态用 notes.total。
  if (isObject(result.notes)) {
    const count = toCount(result.notes.total) || toCount(result.checked)
      || toCount(result.notes.decayed) + toCount(result.notes.rejected) + toCount(result.notes.dropped)
    return count > 0
      ? { count }
      : { count: 0, reason: '记忆核验未报告 checked / notes.total', degradedText: DEGRADED_TEXT }
  }

  // 单维度扫描：文件数是这次结论的样本量；findings 数组也是驱动数据。
  if (isObject(result.summary) && Object.hasOwn(result.summary, 'total_files')) {
    const count = toCount(result.summary.total_files)
    return count > 0
      ? { count }
      : { count: 0, reason: '本次扫描 0 个文件', degradedText: DEGRADED_TEXT }
  }

  for (const key of ['checked', 'count', 'total_calls', 'total']) {
    if (Object.hasOwn(result, key)) {
      const count = toCount(result[key])
      return count > 0
        ? { count }
        : { count: 0, reason: `${key}=0`, degradedText: DEGRADED_TEXT }
    }
  }
  if (Array.isArray(result.findings)) {
    const count = result.findings.length
    return count > 0
      ? { count }
      : { count: 0, reason: 'findings 为空集合', degradedText: DEGRADED_TEXT }
  }

  return { count: 0, reason: '没有可识别的驱动数据量字段', degradedText: DEGRADED_TEXT }
}

/**
 * 架构诊断的驱动量。零边一律判不可评——即便 summary.health 是 10。
 * @param {any} result
 */
function archAuditDrivingData(result) {
  const stats = result.graph_stats
  if (stats.has_kg === false) {
    return { count: 0, reason: '知识图谱不存在（graph_stats.has_kg=false）', degradedText: DEGRADED_TEXT }
  }

  const edges = stats.calls_edges
  if (typeof edges !== 'number' || !Number.isFinite(edges) || edges <= 0) {
    const health = isObject(result.summary) ? result.summary.health : undefined
    const tail = typeof health === 'number' ? `，但内核给出 health=${health}` : ''
    return {
      count: 0,
      reason: `图谱零条调用边（graph_stats.calls_edges=${edges}）${tail}，健康度不可评`,
      degradedText: DEGRADED_TEXT,
    }
  }

  const inGraph = stats.modules_in_call_graph
  if (typeof inGraph === 'number' && inGraph === 0) {
    return {
      count: 0,
      reason: '模块未进入调用图（graph_stats.modules_in_call_graph=0），健康度不可评',
      degradedText: DEGRADED_TEXT,
    }
  }

  return { count: edges }
}

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value */
function toCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}
