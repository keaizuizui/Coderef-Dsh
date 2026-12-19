/**
 * 画布文件清单（Host 侧）：只读真实文件，不猜、不补。
 *
 * 侧栏要列的是「这个项目里已经生成过的画布」——那是文件系统的事实，不是某次
 * 工具调用的返回值：关掉对话、重启宿主之后文件还在，列表也必须还在。
 *
 * 数据来源只有两处：
 *   1. `<项目根>/.coderef/canvas/*.html` 的真实目录项与 mtime（生成时间）；
 *   2. 每份 HTML 里嵌入的数据与指纹注释。
 *
 * 画布有三种格式，落点相同、数据块不同：
 *   - board（业务画布）：`const DATA = {...}` + `const boardById`，计板/卡/方向；
 *   - flow（流程图）：`const DATA = {...}` + `const CANVAS`，计泳道/节点/连线；
 *   - arch（架构视图）：`window.__ARCH_DATA__ = {...}`，计角色/模块/违例。
 * 三种都要认：只认 board 时，另两种会被列成「计数读不出来」，用户看不出
 * 那是架构图还是坏的。
 *
 * 读不出数据的 HTML 仍然列出，但 `parseOk:false`——文件真的存在，不能因为
 * 解析失败就假装它不存在；界面会写「计数读不出来」，而不是编一个 0。
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** 画布目录（相对项目根）。与 `canvas/write.js` 的落点一致。 */
export const CANVAS_DIR_SEGMENTS = ['.coderef', 'canvas']

const FINGERPRINT = /<!--\s*coderef-canvas:([0-9a-f]{6,64})\s*-->/

/** 三种格式的锚点。 */
const DATA_MARK = 'const DATA = '
const BOARD_MARK = 'const boardById'
const FLOW_MARK = 'const CANVAS ='
const ARCH_MARK = 'window.__ARCH_DATA__ = '

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * 从 `from` 之后第一个 `{` 起做括号配对，取出完整的 JSON 对象文本。
 *
 * 不能沿用「JSON 后面紧接某个固定分隔」的切法：三种画布的后续语句不同
 * （boardById / CANVAS / `;` + `</script>`），写死任一种都会把另一种切坏。
 * 引号内与转义字符一律不算括号——否则值里出现 `}` 就会提前截断。
 *
 * @param {string} text
 * @param {number} from
 * @returns {string | null}
 */
function extractJsonObject(text, from) {
  const start = text.indexOf('{', from)
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return null
}

/**
 * @param {string} raw
 * @returns {{ ok: true, data: any } | { ok: false, reason: string }}
 */
function parseJson(raw) {
  try {
    const data = JSON.parse(raw)
    if (!isObject(data)) return { ok: false, reason: '嵌入数据不是对象' }
    return { ok: true, data }
  } catch (error) {
    return { ok: false, reason: `嵌入数据不是合法 JSON：${String(error?.message ?? error)}` }
  }
}

/**
 * 架构视图：`window.__ARCH_DATA__ = {...};`，必填 `modules_graph` 的四个数组。
 * @param {string} html
 * @returns {{ ok: true, format: 'arch', data: any } | { ok: false, reason: string } | null}
 */
function parseArch(html) {
  const at = html.indexOf(ARCH_MARK)
  if (at < 0) return null
  const raw = extractJsonObject(html, at + ARCH_MARK.length)
  if (raw === null) return { ok: false, reason: '架构数据 __ARCH_DATA__ 的 JSON 不完整' }
  const parsed = parseJson(raw)
  if (!parsed.ok) return parsed
  const graph = parsed.data.modules_graph
  if (!isObject(graph)) return { ok: false, reason: '架构数据缺 modules_graph' }
  for (const key of ['roles', 'modules', 'violations']) {
    if (!Array.isArray(graph[key])) return { ok: false, reason: `架构数据缺少 modules_graph.${key} 数组` }
  }
  return { ok: true, format: 'arch', data: parsed.data }
}

/**
 * 板/流画布：都从 `const DATA = {...}` 起，靠后续语句区分格式。
 * @param {string} html
 * @returns {{ ok: true, format: 'board'|'flow', data: any } | { ok: false, reason: string } | null}
 */
function parseDataBlock(html) {
  const at = html.indexOf(DATA_MARK)
  if (at < 0) return null
  const raw = extractJsonObject(html, at + DATA_MARK.length)
  if (raw === null) return { ok: false, reason: '嵌入数据的 JSON 不完整' }
  const parsed = parseJson(raw)
  if (!parsed.ok) return parsed
  const data = parsed.data

  if (html.includes(BOARD_MARK)) {
    if (!Array.isArray(data.boards) || !Array.isArray(data.cards)) {
      return { ok: false, reason: '业务画布嵌入数据缺 boards/cards 数组' }
    }
    return { ok: true, format: 'board', data }
  }
  if (html.includes(FLOW_MARK)) {
    if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) {
      return { ok: false, reason: '流程图嵌入数据缺 nodes/edges 数组' }
    }
    if (data.lanes !== undefined && !Array.isArray(data.lanes)) {
      return { ok: false, reason: '流程图嵌入数据 lanes 不是数组' }
    }
    return { ok: true, format: 'flow', data }
  }
  return { ok: false, reason: '页面里有 DATA，但既不是业务画布（boardById）也不是流程图（CANVAS）' }
}

/**
 * 从一份画布 HTML 里取嵌入数据。
 * @param {string} html
 * @returns {{ ok: boolean, format?: 'board'|'flow'|'arch', data?: any, fingerprint?: string, reason?: string }}
 */
export function parseCanvasHtml(html) {
  if (typeof html !== 'string' || html.length === 0) return { ok: false, reason: '空文件' }
  const fingerprint = FINGERPRINT.exec(html)?.[1] ?? ''
  const parsed = parseArch(html) ?? parseDataBlock(html)
  if (parsed === null) return { ok: false, reason: '页面里没有嵌入数据（不是本产品生成的画布）' }
  if (!parsed.ok) return parsed
  return { ok: true, format: parsed.format, data: parsed.data, fingerprint }
}

/**
 * 按格式取出清单行要显示的计数。
 *
 * 只有该格式真正拥有的字段才出现：业务画布不给 nodes，架构视图不给 cards。
 * 这样界面不会把「这个格式没有这个计数」画成 0。
 *
 * @param {'board'|'flow'|'arch'} format
 * @param {any} data
 * @returns {Record<string, any>}
 */
export function canvasCounts(format, data) {
  if (format === 'board') {
    return {
      boards: Array.isArray(data.boards) ? data.boards.length : 0,
      cards: Array.isArray(data.cards) ? data.cards.length : 0,
      arrows: Array.isArray(data.arrows) ? data.arrows.length : 0,
      conflicts: Array.isArray(data.conflicts) ? data.conflicts.length : 0,
      unannotated: isObject(data.unannotated) && Number.isFinite(data.unannotated.count)
        ? data.unannotated.count : null,
    }
  }
  if (format === 'flow') {
    return {
      lanes: Array.isArray(data.lanes) ? data.lanes.length : 0,
      nodes: Array.isArray(data.nodes) ? data.nodes.length : 0,
      edges: Array.isArray(data.edges) ? data.edges.length : 0,
    }
  }
  const graph = isObject(data.modules_graph) ? data.modules_graph : {}
  return {
    roles: Array.isArray(graph.roles) ? graph.roles.length : 0,
    modules: Array.isArray(graph.modules) ? graph.modules.length : 0,
    violations: Array.isArray(graph.violations) ? graph.violations.length : 0,
  }
}

/**
 * 按格式取标题：业务画布有 title，流程图在 canvas.title，架构视图是 project。
 * @param {'board'|'flow'|'arch'} format
 * @param {any} data
 * @returns {string}
 */
export function canvasTitle(format, data) {
  if (format === 'flow') {
    const canvas = isObject(data.canvas) ? data.canvas : {}
    return nonEmpty(canvas.title) ? canvas.title : ''
  }
  if (format === 'arch') return nonEmpty(data.project) ? data.project : ''
  return nonEmpty(data.title) ? data.title : ''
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
    const format = parsed.format
    files.push({
      file: name,
      path,
      mtime: info.mtimeMs,
      size: Number.isFinite(info.size) ? info.size : 0,
      parseOk: true,
      format,
      fingerprint: parsed.fingerprint ?? '',
      title: canvasTitle(format, data),
      // 口径（人写 / 启发式）只有业务画布有；另两种格式不编一个 unknown 口径。
      ...(format === 'board'
        ? { mode: data.mode === 'declared' || data.mode === 'heuristic' ? data.mode : 'unknown' }
        : {}),
      ...canvasCounts(format, data),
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
