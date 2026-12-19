/**
 * 内核 spill 信封解包（多个声明共用）。
 *
 * 大结果会被协议层 spill 成 `{note, file_path, chars}`：这只是信封，真正的载荷
 * 在 file_path 指向的文件里。调用方必须把载荷读回来，再走自己的白名单；否则
 * 只能让模型去读整份原始 spill 文件，正常路径过滤掉的 envelope / 错误正文
 * 就会从那里漏进上下文。
 *
 * 读不回来（路径不存在、JSON 坏掉、载荷不是对象）一律返回 null，由调用方
 * fail-closed——绝不因为信封里有个路径就宣布产物已生成。
 */
import { readFileSync } from 'node:fs'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 信封可以带的键：`{note, file_path, chars}`，外加内核偶尔一并回显的元信息
 * （status / tool / project_path / task_id）。出现任何**载荷字段**（ok、issues、
 * gaps、report、items…）就说明这是真实返回体自带 file_path，不是信封。
 */
const ENVELOPE_KEYS = new Set([
  'note', 'file_path', 'chars', 'status', 'tool', 'project_path', 'task_id',
])

/**
 * 是不是协议层的「结果较大已落盘」信封。
 *
 * 判据是「有非空 file_path，且除了信封元信息外没有载荷字段」——只看
 * 「有没有 file_path」会把真实返回体里的同名业务字段当成信封，读错文件。
 *
 * @param {any} result
 * @returns {boolean}
 */
export function isSpillEnvelope(result) {
  if (!isObject(result)) return false
  if (typeof result.file_path !== 'string' || result.file_path.length === 0) return false
  return Object.keys(result).every(key => ENVELOPE_KEYS.has(key))
}

/**
 * 信封里的落盘路径；不是信封时返回空串（用于在拒绝理由里写明路径）。
 * @param {any} result
 * @returns {string}
 */
export function spillPathOf(result) {
  return isSpillEnvelope(result) ? result.file_path : ''
}

/**
 * @param {any} result
 * @returns {any | null} 解包后的载荷；不是 spill 或读不回来时为 null
 */
export function unwrapSpill(result) {
  if (!isSpillEnvelope(result)) return null
  let payload
  try {
    payload = JSON.parse(readFileSync(result.file_path, 'utf8'))
  } catch {
    return null
  }
  return isObject(payload) ? payload : null
}

/**
 * 解包并区分三种情形，让声明不必各写一遍「信封 vs 内联 vs 读不回」。
 *
 * - `inline`：不是信封，值就是内核的原始返回体；
 * - `spill`：信封已读回，`value` 是载荷，后续判定与内联情形完全一致；
 * - `unreadable`：是信封但读不回（路径不存在 / JSON 坏 / 载荷不是对象），
 *   调用方必须 fail-closed，并把 `path` 写进理由——绝不能报成
 *   「内核没有以 ok:true 回答」（那是另一种事实）。
 *
 * @param {any} result
 * @returns {{ kind: 'inline', value: any } | { kind: 'spill', value: any } | { kind: 'unreadable', path: string, chars: number | null }}
 */
export function unpackSpill(result) {
  if (!isSpillEnvelope(result)) return { kind: 'inline', value: result }
  const payload = unwrapSpill(result)
  const chars = Number.isFinite(result?.chars) ? result.chars : null
  if (payload === null) return { kind: 'unreadable', path: result.file_path, chars }
  return { kind: 'spill', value: payload }
}

/**
 * 「已落盘但读不回」的标准理由：带上路径与字符数，并说清这不是「没有结果」。
 * @param {{ path: string, chars: number | null }} read
 * @param {string} [subject] 被 spilled 的东西，例如「治理工作项查询结果」
 * @returns {string}
 */
export function spillUnreadableReason(read, subject = '结果') {
  const chars = read.chars === null ? '' : `（${read.chars} 字符）`
  return `内核${subject}已落盘但读不回：${read.path}${chars}。`
    + '这是读取失败，不是「没有结果」，也不是「内核没有回答」；'
    + '不要把原始 spill 文件当结论，也不要凭记忆复述。'
}
