/**
 * 画布文件清单（Host 侧）：只读真实文件，不猜、不补。
 *
 * 侧栏要列的是「这个项目里已经生成过的画布」——那是文件系统的事实，不是某次
 * 工具调用的返回值：关掉对话、重启宿主之后文件还在，列表也必须还在。
 *
 * 数据来源只有两处：
 *   1. `<项目根>/.coderef/canvas/*.html` 的真实目录项与 mtime（生成时间）；
 *   2. 每份 HTML 里嵌入的 `const DATA = {...}`（板/卡/方向/口径）与指纹注释。
 *
 * 读不出 DATA 的 HTML 仍然列出，但 `parseOk:false`——文件真的存在，不能因为
 * 解析失败就假装它不存在；界面会写「计数读不出来」，而不是编一个 0。
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** 画布目录（相对项目根）。与 `canvas/write.js` 的落点一致。 */
export const CANVAS_DIR_SEGMENTS = ['.coderef', 'canvas']

const FINGERPRINT = /<!--\s*coderef-canvas:([0-9a-f]{6,64})\s*-->/
/** 渲染器写出的固定分隔：JSON 之后紧接 `;\nconst boardById`。 */
const DATA_START = '\nconst DATA = '
const DATA_END = ';\nconst boardById'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * 从一份画布 HTML 里取嵌入数据。
 * @param {string} html
 * @returns {{ ok: boolean, data?: any, fingerprint?: string, reason?: string }}
 */
export function parseCanvasHtml(html) {
  if (typeof html !== 'string' || html.length === 0) return { ok: false, reason: '空文件' }
  const fingerprint = FINGERPRINT.exec(html)?.[1] ?? ''
  const start = html.indexOf(DATA_START)
  if (start < 0) return { ok: false, reason: '页面里没有嵌入数据（不是本产品生成的画布）' }
  const end = html.indexOf(DATA_END, start + DATA_START.length)
  if (end < 0) return { ok: false, reason: '嵌入数据的结束标记缺失' }
  const raw = html.slice(start + DATA_START.length, end)
  let data
  try {
    data = JSON.parse(raw)
  } catch (error) {
    return { ok: false, reason: `嵌入数据不是合法 JSON：${String(error?.message ?? error)}` }
  }
  if (!isObject(data) || !Array.isArray(data.boards) || !Array.isArray(data.cards)) {
    return { ok: false, reason: '嵌入数据缺 boards/cards 数组' }
  }
  return { ok: true, data, fingerprint }
}

/**
 * 列画布文件。
 *
 * 只列 `.coderef/canvas/` 下的直接 `.html` 子文件（不递归、不跟随子目录），
 * 按 mtime 倒序（同 mtime 按文件名升序，保证顺序稳定）。
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {(path: string) => boolean} [options.exists]
 * @param {(path: string) => string[]} [options.readdir]
 * @param {(path: string) => { mtimeMs: number, size: number }} [options.stat]
 * @param {(path: string) => string} [options.readFile]
 * @returns {{ ok: boolean, dir: string, files: any[], reason?: string }}
 */
export function listCanvases({
  projectRoot,
  exists = existsSync,
  readdir = path => readdirSync(path),
  stat = path => statSync(path),
  readFile = path => readFileSync(path, 'utf8'),
}) {
  if (!nonEmpty(projectRoot)) {
    return { ok: false, dir: '', files: [], reason: '项目根缺失，读不到画布目录' }
  }
  const dir = join(resolve(projectRoot), ...CANVAS_DIR_SEGMENTS)
  if (!exists(dir)) return { ok: true, dir, files: [] }

  // 与写路径同口径的越界判断：软链指向项目外时不列、也不回传绝对路径。
  // 读侧原来只用 statSync（跟随软链），一个 `boards.html -> /etc/passwd` 就会被
  // 当成本项目画布读进来；这里先按 realpath 判定归属。
  let realRoot
  try {
    realRoot = realpathSync(resolve(projectRoot))
  } catch (error) {
    return { ok: false, dir, files: [], reason: `项目根无法解析真实路径：${String(error?.message ?? error)}` }
  }
  const realDir = realpathIfExists(dir)
  if (realDir !== null && !isInside(realRoot, realDir)) {
    return {
      ok: false,
      dir,
      files: [],
      reason: `画布目录的真实路径跑出了项目根：${realDir}（项目根 ${realRoot}）。`
        + '`.coderef` 或 `.coderef/canvas` 很可能被软链到了项目外；为免读到项目外文件，本次不列画布。',
    }
  }

  let names
  try {
    names = readdir(dir)
  } catch (error) {
    return { ok: false, dir, files: [], reason: `画布目录读不了：${String(error?.message ?? error)}` }
  }

  const files = []
  for (const name of names) {
    // 直接子文件、非隐藏、.html：与 render/write 的落盘约定一致。
    if (typeof name !== 'string' || !/^[^./\\][^/\\]*\.html$/i.test(name)) continue
    const path = join(dir, name)
    // 软链：只认真实落点在项目根内的文件；指向项目外的直接跳过（不列、不回传路径）。
    const realFile = realpathIfExists(path)
    if (realFile === null || !isInside(realRoot, realFile)) continue
    let info
    try {
      info = stat(realFile)
    } catch {
      continue
    }
    if (!info || typeof info.mtimeMs !== 'number') continue
    if (typeof info.isFile === 'function' && info.isFile() === false) continue

    let html = ''
    try {
      html = readFile(path)
    } catch (error) {
      files.push({
        file: name,
        path,
        mtime: info.mtimeMs,
        size: Number.isFinite(info.size) ? info.size : 0,
        parseOk: false,
        reason: `读不了：${String(error?.message ?? error)}`,
      })
      continue
    }
    const parsed = parseCanvasHtml(html)
    if (!parsed.ok) {
      files.push({
        file: name,
        path,
        mtime: info.mtimeMs,
        size: Number.isFinite(info.size) ? info.size : 0,
        parseOk: false,
        reason: parsed.reason,
      })
      continue
    }
    const data = parsed.data
    files.push({
      file: name,
      path,
      mtime: info.mtimeMs,
      size: Number.isFinite(info.size) ? info.size : 0,
      parseOk: true,
      fingerprint: parsed.fingerprint ?? '',
      title: nonEmpty(data.title) ? data.title : '',
      mode: data.mode === 'declared' || data.mode === 'heuristic' ? data.mode : 'unknown',
      boards: data.boards.length,
      cards: data.cards.length,
      arrows: Array.isArray(data.arrows) ? data.arrows.length : 0,
      conflicts: Array.isArray(data.conflicts) ? data.conflicts.length : 0,
      unannotated: isObject(data.unannotated) && Number.isFinite(data.unannotated.count)
        ? data.unannotated.count : null,
    })
  }

  files.sort((a, b) => (b.mtime - a.mtime) || a.file.localeCompare(b.file))
  return { ok: true, dir, files }
}

/** @param {string} path @returns {string | null} 真实路径；不存在/断链返回 null */
function realpathIfExists(path) {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** `target` 是否落在 `root` 内（含 root 本身）；与 `canvas/write.js` 同口径。 */
function isInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}
