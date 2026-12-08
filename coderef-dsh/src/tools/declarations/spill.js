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
 * @param {any} result
 * @returns {any | null} 解包后的载荷；不是 spill 或读不回来时为 null
 */
export function unwrapSpill(result) {
  const path = result?.file_path
  if (typeof path !== 'string' || path.length === 0) return null
  let payload
  try {
    payload = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  return isObject(payload) ? payload : null
}
