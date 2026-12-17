/**
 * R6：落盘与指纹。
 *
 * 纪律（沿用 `report/plain-page.js` 的确定性写法）：
 *   - 同一份模型 → 同一份 JSON → 同一个指纹 → 同一份 HTML 字节；
 *   - 内容没变就不碰文件（mtime 也不动，避免下游把"重写"当成"数据变了"）；
 *   - 写不出来不留半截：先写 `.tmp` 再 rename；
 *   - 输出名由 `arch-canvas.js` 的 `resolveCanvasOutput` 校验（越界抛异常），
 *     目录落点由本文件按 realpath 校验（软链越界返回 ok:false，不落盘）。
 */
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { resolveCanvasOutput } from '../tools/declarations/arch-canvas.js'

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
 * 约定（与实现一致）：
 *   - `output` 不是 `.coderef/canvas/` 下的纯 `.html` 文件名时，`resolveCanvasOutput`
 *     **抛异常**（越界是调用方的错，不静默改名）；
 *   - `.coderef` 或 `.coderef/canvas` 被软链到项目外时，**返回 ok:false** 并且
 *     不在项目外落任何文件（含空目录）；这类是运行时环境问题，用原因字段说明。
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
 * @throws {Error} `output` 越界或文件名非法时（来自 resolveCanvasOutput）
 */
export function writeCanvas({
  canvasDir, output, model, render, renderExtra = null,
  exists = existsSync, writeFile = writeFileSync,
}) {
  if (typeof canvasDir !== 'string' || canvasDir.length === 0) {
    return { ok: false, reason: '未配置画布目录，拒绝写文件', fingerprint: '', htmlPath: '', jsonPath: '', htmlBytes: 0, jsonBytes: 0, written: false }
  }
  // output 的校验由 resolveCanvasOutput 负责（越界抛异常），返回的一定是
  // `.coderef/canvas/` 下的纯文件名——这里不再做一次同义复查。
  const htmlPath = resolveCanvasOutput(resolve(canvasDir, '..', '..'), output)
  const jsonText = stableJson(model)
  const fingerprint = fingerprintOf(jsonText)
  const html = render(model, fingerprint, renderExtra)
  const jsonPath = join(canvasDir, BOARD_DATA_FILE)

  const prepared = ensureCanvasDir(canvasDir, { exists })
  if (!prepared.ok) {
    return {
      ok: false,
      reason: prepared.reason,
      fingerprint: '',
      htmlPath,
      jsonPath: '',
      htmlBytes: 0,
      jsonBytes: 0,
      written: false,
    }
  }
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

/**
 * 准备画布目录：**先校验父目录真实落点，再 mkdir**。
 *
 * 原来的顺序是 mkdir 之后再 realpath，于是 `.coderef` 是软链时，
 * `mkdirSync` 先在项目外建出了 `canvas/`，校验才发现越界——痕迹已经留在外面了。
 * 现在按「父目录（`.coderef`）→ 目标目录（`canvas`）」两步先验后建，
 * 真建过又在最后一步失败时，把本次新建的空目录删掉。
 *
 * @param {string} canvasDir
 * @param {{ exists?: (path: string) => boolean }} [io]
 * @returns {{ ok: boolean, reason?: string }}
 */
function ensureCanvasDir(canvasDir, { exists = existsSync } = {}) {
  const projectRoot = resolve(canvasDir, '..', '..')
  let realRoot
  try {
    realRoot = realpathSync(projectRoot)
  } catch (error) {
    return {
      ok: false,
      reason: `画布目录无法解析项目根真实路径：${projectRoot}（${String(error?.message ?? error)}）。`
        + '请确认项目根可读，且不是断链。',
    }
  }

  // ① 父目录（.coderef）已存在：它的真实落点必须在项目根内。
  const parent = dirname(canvasDir)
  const parentReal = realpathIfExists(parent)
  if (parentReal !== null && !isInside(realRoot, parentReal)) {
    return { ok: false, reason: escapeReason(canvasDir, realRoot, parentReal) }
  }
  // ② 目标目录已存在（可能是软链）：同样先验真实落点。
  const existingReal = realpathIfExists(canvasDir)
  if (existingReal !== null && !isInside(realRoot, existingReal)) {
    return { ok: false, reason: escapeReason(canvasDir, realRoot, existingReal) }
  }

  let created = false
  if (!exists(canvasDir)) {
    try {
      mkdirSync(canvasDir, { recursive: true })
      created = true
    } catch (error) {
      return { ok: false, reason: `画布目录创建失败：${canvasDir}（${String(error?.message ?? error)}）` }
    }
  }

  // ③ mkdir 之后复核一次真实落点（防御 TOCTOU 与新建路径中的意外软链）。
  const escape = canvasDirEscapeReason(canvasDir, realRoot)
  if (escape !== null) {
    if (created) {
      try { rmdirSync(canvasDir) } catch { /* 非空或已被占用：清理失败不掩盖原原因 */ }
    }
    return { ok: false, reason: escape }
  }
  return { ok: true }
}

/** @param {string} path @returns {string | null} 真实路径；不存在/断链返回 null */
function realpathIfExists(path) {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** `target` 是否落在 `root` 内（含 root 本身）。 */
function isInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** @param {string} canvasDir @param {string} realRoot @param {string} realCanvas */
function escapeReason(canvasDir, realRoot, realCanvas) {
  return `画布目录的真实路径跑出了项目根：${realCanvas}（项目根 ${realRoot}；配置为 ${canvasDir}）。`
    + '`.coderef` 或 `.coderef/canvas` 很可能被软链到了项目外（例如集中缓存）。'
    + '请删掉该软链，让画布写回项目内的 `.coderef/canvas/`；'
    + '如确实需要集中缓存，请在项目内生成后再由你自己同步——工具不会替你写到项目外。'
}

/**
 * 目标目录的真实路径是否还在项目根内。
 *
 * 词法前缀比较挡不住软链：`.coderef/canvas` 可以是一个指向项目外的目录软链，
 * `resolve()` 仍会得到「项目内」的样子。这里在 mkdir 之后、写任何文件之前
 * 做 realpath，按真实落点判断。
 *
 * @param {string} canvasDir `<项目根>/.coderef/canvas` 的绝对路径
 * @param {string} [realRoot] 已解析的项目根真实路径（可省，省了再算一次）
 * @returns {string | null} 越界原因；在项目内返回 null
 */
function canvasDirEscapeReason(canvasDir, realRoot) {
  const projectRoot = resolve(canvasDir, '..', '..')
  let root = realRoot
  let realCanvas
  try {
    if (root === undefined) root = realpathSync(projectRoot)
    realCanvas = realpathSync(canvasDir)
  } catch (error) {
    return `画布目录无法解析真实路径：${canvasDir}（${String(error?.message ?? error)}）。`
      + '请确认 `.coderef/canvas` 是项目内的真实目录，而不是断链或指向不可读位置的软链。'
  }
  return isInside(root, realCanvas) ? null : escapeReason(canvasDir, root, realCanvas)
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
