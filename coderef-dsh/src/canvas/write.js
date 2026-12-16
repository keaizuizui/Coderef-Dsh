/**
 * R6：落盘与指纹。
 *
 * 纪律（沿用 `report/plain-page.js` 的确定性写法）：
 *   - 同一份模型 → 同一份 JSON → 同一个指纹 → 同一份 HTML 字节；
 *   - 内容没变就不碰文件（mtime 也不动，避免下游把"重写"当成"数据变了"）；
 *   - 写不出来不留半截：先写 `.tmp` 再 rename；
 *   - 路径守卫复用 `arch-canvas.js` 的 `isCanvasPath`，不另写一套。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { isCanvasPath, resolveCanvasOutput } from '../tools/declarations/arch-canvas.js'

/** 画布数据文件固定名（与 HTML 同目录）。 */
export const BOARD_DATA_FILE = 'boards.json'

/** 内容指纹：sha256 前 16 位（与原型一致）。 */
export function fingerprintOf(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 16)
}

/**
 * 确定性 JSON：固定 1 空格缩进 + 结尾换行。
 * @param {any} model
 */
export function stableJson(model) {
  return `${JSON.stringify(model, null, 1)}\n`
}

/**
 * 写画布：boards.json + HTML。
 *
 * @param {object} options
 * @param {string} options.canvasDir `<项目根>/.coderef/canvas` 的绝对路径
 * @param {string} options.output HTML 文件名（纯文件名）
 * @param {any} options.model 画布模型
 * @param {(model: any, fingerprint: string, extra: any) => string} options.render 渲染函数
 * @param {any} [options.renderExtra] 渲染附加数据（如布局、分支流文本）
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string, text: string) => void} [options.writeFile]
 * @returns {{
 *   ok: boolean, reason?: string, fingerprint: string, htmlPath: string, jsonPath: string,
 *   htmlBytes: number, jsonBytes: number, written: boolean
 * }}
 */
export function writeCanvas({
  canvasDir, output, model, render, renderExtra = null,
  exists = existsSync, writeFile = writeFileSync,
}) {
  if (typeof canvasDir !== 'string' || canvasDir.length === 0) {
    return { ok: false, reason: '未配置画布目录，拒绝写文件', fingerprint: '', htmlPath: '', jsonPath: '', htmlBytes: 0, jsonBytes: 0, written: false }
  }
  const htmlPath = resolveCanvasOutput(resolve(canvasDir, '..', '..'), output)
  if (!isCanvasPath(htmlPath, canvasDir)) {
    return { ok: false, reason: `产物路径不在 .coderef/canvas/ 内：${htmlPath}`, fingerprint: '', htmlPath, jsonPath: '', htmlBytes: 0, jsonBytes: 0, written: false }
  }
  const jsonText = stableJson(model)
  const fingerprint = fingerprintOf(jsonText)
  const html = render(model, fingerprint, renderExtra)
  const jsonPath = join(canvasDir, BOARD_DATA_FILE)

  mkdirSync(canvasDir, { recursive: true })
  const wroteHtml = writeIfChanged(htmlPath, html, { exists, writeFile })
  const wroteJson = writeIfChanged(jsonPath, jsonText, { exists, writeFile })
  const written = wroteHtml || wroteJson

  return {
    ok: true,
    fingerprint,
    htmlPath,
    jsonPath,
    htmlBytes: Buffer.byteLength(html, 'utf8'),
    jsonBytes: Buffer.byteLength(jsonText, 'utf8'),
    written,
  }
}

/** 内容相同就不写；不同则 `.tmp` → rename（不暴露半截文件）。 */
function writeIfChanged(path, text, { exists, writeFile }) {
  if (exists(path)) {
    try {
      if (readFileSync(path, 'utf8') === text) return false
    } catch {
      // 读不了就当"需要重写"，不把读错误吞成"已是最新"。
    }
  }
  const tmp = `${path}.tmp-${process.pid}`
  try {
    writeFile(tmp, text, 'utf8')
    renameSync(tmp, path)
    return true
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 清理失败不掩盖原错误 */ }
    throw error
  }
}
