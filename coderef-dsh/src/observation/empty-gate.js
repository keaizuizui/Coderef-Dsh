/**
 * 共享空值闸门：把"没有数据"和"没有问题"分开。
 *
 * F §5 ③ 的硬约束：零数据必须输出"不可评"，不得包装成"良好"/"0% 风险"；
 * 闸门自身出问题也不放行（fail-closed）。主 AI 常驻路径与子 agent 路径
 * 共用这里唯一的一个闸门实例与同一个判定函数，不存在两份各写各的逻辑。
 *
 * "驱动数据量"的读法直接复用 resident/gates.js 的 readDrivingData——
 * 常驻层本来就用它读同一批内核结果，这里不再抄第二份口径。本模块只负责
 * 把它包成"永不抛错、抛错即不可评"的闸门，以及把判定渲染成报告文本。
 */
import { readDrivingData } from '../resident/gates.js'

/** 驱动数据为零 / 闸门异常时的统一降级措辞。 */
export const DEGRADED_TEXT = '数据不足，不可评'

/**
 * 建一个空值闸门。`explain` 可替换驱动数据读法；不传则用常驻层同一份读法。
 * inspect 永不抛错：读数据失败、explain 抛错、结果形状异常一律判不可用。
 *
 * @param {{ explain?: (result: any) => any }} [config]
 * @returns {{ inspect: (result: any) => { usable: boolean, reason: string, degradedText: string, count: number } }}
 */
export function createEmptyGate({ explain } = {}) {
  const reader = typeof explain === 'function' ? explain : readDrivingData

  return {
    inspect(result) {
      const reject = (reason, degradedText = DEGRADED_TEXT, count = 0) => ({
        usable: false, reason, degradedText, count,
      })
      try {
        if (result === null || typeof result !== 'object' || Array.isArray(result)) {
          return reject('内核返回的不是结构化结果，无法判断是否真的跑过')
        }
        if (result.status === 'error' || (typeof result.error === 'string' && result.error.length > 0)) {
          return reject(`内核明确报错：${String(result.error ?? '未知错误')}`)
        }
        const status = typeof result.status === 'string' ? result.status.toLowerCase() : ''
        const done = status === 'ok' || status === 'completed' || status === 'success'
          || status === 'done' || result.ok === true
        if (!done) return reject('结果未明确成功（既无 status 也无 ok=true）')

        const info = reader(result)
        if (info === null || typeof info !== 'object' || Array.isArray(info)) {
          return reject('驱动数据量不可读')
        }
        if (info.usable === false) {
          return reject(info.reason || DEGRADED_TEXT, info.degradedText ?? DEGRADED_TEXT)
        }
        const count = toCount(info.count)
        if (count === 0) {
          return reject(info.reason || '驱动数据量为 0', info.degradedText || DEGRADED_TEXT)
        }
        return { usable: true, reason: '', degradedText: '', count }
      } catch (error) {
        // 闸门自身抛错：不放行，降级为不可评。这是唯一允许"闸门出错"的出口。
        return reject(`闸门判定失败：${String(error?.message ?? error)}`)
      }
    },
  }
}

/** 主 AI 与子 agent 共用的唯一闸门实例。 */
export const sharedEmptyGate = createEmptyGate()

/** 主 AI 路径取闸门的入口。 */
export function gateForPrimary() {
  return sharedEmptyGate
}

/** 子 agent 路径取闸门的入口。返回同一个实例，不是新建的副本。 */
export function gateForSubagent() {
  return sharedEmptyGate
}

/**
 * 把治理类内核结果渲染成一句报告：闸门不放行时只有"不可评"，
 * 绝不带上 health_hint:"良好" 这类正面结论。
 *
 * @param {any} result
 * @returns {{ usable: boolean, verdict: string }}
 */
export function governanceReport(result) {
  let gate
  try {
    gate = sharedEmptyGate.inspect(result)
  } catch (error) {
    return { usable: false, verdict: `治理状态：${DEGRADED_TEXT}（闸门异常：${String(error?.message ?? error)}）` }
  }
  if (!gate.usable) {
    return { usable: false, verdict: `治理状态：${gate.degradedText || DEGRADED_TEXT}` }
  }
  return { usable: true, verdict: `治理状态：良好（驱动数据 ${gate.count} 项）` }
}

/** @param {unknown} value */
function toCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}
