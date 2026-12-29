/**
 * 侧栏「画布」区块：数据解析、排序、四种状态、点击打开。
 *
 * 纪律与 Host 侧一致：
 *   - 空列表 = 「还没有画布」+ 一句怎么生成；
 *   - 读失败/没有接口 = 「读不到」/「没有接口」，绝不能写成「还没有画布」；
 *   - 文件存在但数据读不出 = 仍列出，写「计数读不出来」，不补 0。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { setElementFactory } from '../src/client/cards.js'
import {
  CANVAS_ROUTE, fetchCanvases, normalizeFiles, renderCanvasList,
} from '../src/client/canvas-list.js'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const REPO = dirname(PKG)
setElementFactory(null)

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const T_COPY = {
  'canvasList.countsBoard': '板 {boards} · 卡 {cards} · 方向 {arrows}',
  'canvasList.countsFlow': '泳道 {lanes} · 节点 {nodes} · 连线 {edges}',
  'canvasList.countsArch': '角色 {roles} · 模块 {modules} · 违规 {violations}',
  'canvasList.modeDeclared': '人写口径',
  'canvasList.modeHeuristic': '启发式',
  'canvasList.modeUnknown': '口径未知',
}
/** 与组件内的 makeT 同语义：已知 key 取译文并替换占位符，未知 key 原样返回（便于断言）。 */
const T = (key, values) => {
  const text = T_COPY[key] ?? key
  if (values === undefined) return text
  return text.replace(/\{(\w+)\}/g, (match, name) => (
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match
  ))
}
const children = element => {
  const raw = element?.props?.children
  if (raw === undefined) return []
  return Array.isArray(raw) ? raw : [raw]
}
const findAll = (element, predicate, out = []) => {
  if (element === null || typeof element !== 'object') return out
  if (predicate(element)) out.push(element)
  for (const child of children(element)) findAll(child, predicate, out)
  return out
}
const textOf = element => {
  if (typeof element === 'string') return element
  if (element === null || typeof element !== 'object') return ''
  return children(element).map(textOf).filter(Boolean).join(' ')
}

const FILES = [
  { file: 'older.html', path: '/p/.coderef/canvas/older.html', mtime: 1000, size: 10, parseOk: true, mode: 'declared', boards: 3, cards: 9, arrows: 2, conflicts: 0, fingerprint: 'aa' },
  { file: 'newest.html', path: '/p/.coderef/canvas/newest.html', mtime: 3000, size: 30, parseOk: true, mode: 'heuristic', boards: 5, cards: 35, arrows: 6, conflicts: 1, fingerprint: 'cc' },
  { file: 'broken.html', path: '/p/.coderef/canvas/broken.html', mtime: 2000, size: 20, parseOk: false, reason: '页面里没有嵌入数据' },
]

console.log('\n# 侧栏画布列表')

await check('1. 读接口：200 + ok:true → 文件列表按 mtime 倒序', async () => {
  const result = await fetchCanvases(async () => ({
    ok: true, status: 200, json: async () => ({ ok: true, project: 'p', files: FILES }),
  }))
  assert.equal(result.ok, true)
  assert.equal(result.project, 'p')
  assert.deepEqual(result.files.map(item => item.file), ['newest.html', 'broken.html', 'older.html'])
  assert.equal(result.files[0].boards, 5)
  assert.equal(result.files[0].mode, 'heuristic')
  assert.equal(result.files[1].parseOk, false)
})

await check('2. 路由 404 → missing（没有接口，不是没有画布）', async () => {
  const result = await fetchCanvases(async () => ({ ok: false, status: 404, json: async () => ({}) }))
  assert.equal(result.ok, false)
  assert.equal(result.missing, true)
})

await check('3. HTTP 失败 / 返回体不是 ok:true / 网络异常 → 都算读失败，不当空列表', async () => {
  const http = await fetchCanvases(async () => ({ ok: false, status: 500 }))
  assert.equal(http.ok, false)
  assert.match(http.reason, /500/)
  const body = await fetchCanvases(async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: '目录读不了' }) }))
  assert.equal(body.ok, false)
  assert.match(body.reason, /目录读不了/)
  const network = await fetchCanvases(async () => { throw new Error('offline') })
  assert.equal(network.ok, false)
  assert.match(network.reason, /offline/)
})

await check('4. 规范化：缺 file/path/mtime 的条目丢弃；未知 mode → unknown', () => {
  const files = normalizeFiles([
    { file: 'a.html', path: '/a', mtime: 5, mode: 'weird' },
    { file: 'b.html', mtime: 5 },
    { path: '/c', mtime: 5 },
    { file: 'd.html', path: '/d', mtime: 'x' },
    null,
  ])
  assert.equal(files.length, 1)
  assert.equal(files[0].mode, 'unknown')
  assert.equal(files[0].boards, null)
})

await check('5. ok 状态：每行显示文件名、生成时间、板/卡/方向、口径', () => {
  const element = renderCanvasList({ state: { kind: 'ok', files: normalizeFiles(FILES) }, t: T })
  const rows = findAll(element, node => node?.type === 'button' && node.props?.className === 'coderef-canvas-list__row')
  assert.equal(rows.length, 3)
  assert.match(textOf(rows[0]), /newest\.html/)
  assert.match(textOf(rows[0]), /启发式/)
  assert.match(textOf(rows[0]), /板 5 · 卡 35 · 方向 6/)
  assert.equal(rows[0].props['data-mode'], 'heuristic')
  assert.match(textOf(rows[1]), /canvasList\.parseFailed/)
  assert.equal(rows[1].props['data-parse-ok'], 'false')
})

await check('6. 点一行 → onOpen(真实绝对路径)；点刷新 → onRefresh', () => {
  const opened = []
  let refreshed = 0
  const element = renderCanvasList({
    state: { kind: 'ok', files: normalizeFiles(FILES) }, t: T,
    onOpen: path => opened.push(path),
    onRefresh: () => { refreshed += 1 },
  })
  const rows = findAll(element, node => node?.props?.className === 'coderef-canvas-list__row')
  rows[0].props.onClick()
  assert.deepEqual(opened, ['/p/.coderef/canvas/newest.html'])
  const refresh = findAll(element, node => node?.props?.className === 'coderef-canvas-list__refresh')[0]
  refresh.props.onClick()
  assert.equal(refreshed, 1)
})

await check('7. 空态：写「还没有画布」并给一句怎么生成', () => {
  const element = renderCanvasList({ state: { kind: 'empty', files: [] }, t: T })
  const text = textOf(element)
  assert.match(text, /canvasList\.empty/)
  assert.match(text, /canvasList\.emptyHint/)
  assert.equal(findAll(element, node => node?.props?.className === 'coderef-canvas-list__row').length, 0)
})

await check('8. 读失败：写「读不到」并点明不是没有画布', () => {
  const element = renderCanvasList({ state: { kind: 'error', files: [], reason: 'HTTP 500' }, t: T })
  const text = textOf(element)
  assert.match(text, /canvasList\.unreadable/)
  assert.match(text, /canvasList\.unreadableNote/)
  assert.doesNotMatch(text, /canvasList\.empty"/)
})

await check('9. 没有接口：单独一句，不混成空态或读失败', () => {
  const element = renderCanvasList({ state: { kind: 'missing', files: [] }, t: T })
  assert.match(textOf(element), /canvasList\.missing/)
})

await check('10. 打开失败：错误显示在区块里，不静默', () => {
  const element = renderCanvasList({ state: { kind: 'ok', files: normalizeFiles(FILES) }, t: T, notice: '打开失败：当前宿主不支持打开文件' })
  assert.match(textOf(element), /打开失败：当前宿主不支持打开文件/)
})

await check('11. 侧栏接线：四态之后插入画布区块，并用快照时间做刷新令牌', () => {
  const source = readFileSync(join(PKG, 'src', 'client', 'sidebar.js'), 'utf8')
  assert.match(source, /import \{ CanvasList \} from '\.\/canvas-list\.js'/)
  assert.match(source, /section\(t\('canvasList\.title'\), CanvasList\(\{/)
  assert.match(source, /refreshToken: snapshot\?\.at \?\? 0/)
  assert.match(source, /'canvasList\.title': '画布'/)
  const index = source.indexOf('stateSection,')
  const canvas = source.indexOf('CanvasList({')
  const overview = source.indexOf("section(t('assistant.overview')")
  assert.ok(index >= 0 && canvas > index && overview > canvas, '画布区块必须在四态之后、概览之前')
})

await check('12. 打开走宿主 openFile 接缝：不再出现 openWorkspacePath', () => {
  const source = readFileSync(join(PKG, 'src', 'client', 'index.js'), 'utf8')
  assert.match(source, /sidebarRight\.openResource/)
  assert.match(source, /dsh-resource:\/\/file\/session\//)
  assert.match(source, /openFile: openFileFor\(sessionId\)/)
  assert.doesNotMatch(source, /openWorkspacePath\s*\(/)
})

await check('13. 路由常量与 Host 侧一致', () => {
  const client = readFileSync(join(PKG, 'src', 'client', 'canvas-list.js'), 'utf8')
  const host = readFileSync(join(REPO, 'coderef-dsh', 'src', 'canvas', 'route.js'), 'utf8')
  assert.match(client, new RegExp(CANVAS_ROUTE.replace(/[/]/g, '\\/')))
  assert.match(host, new RegExp(CANVAS_ROUTE.replace(/[/]/g, '\\/')))
})

await check('14. 1024 宽可用：行内可换行、元信息独占一行，没有固定宽度', () => {
  const css = readFileSync(join(PKG, 'src', 'client', 'index.js'), 'utf8')
  assert.match(css, /\.coderef-canvas-list__row\{[^}]*flex-wrap:wrap/)
  assert.match(css, /\.coderef-canvas-list__meta\{[^}]*flex-basis:100%/)
  assert.doesNotMatch(css, /\.coderef-canvas-list[^}]*min-width:\s*\d{3,}px/)
})

await check('15. 会话参数：请求带上 session；返回体 source/fallbackReason 被保留', async () => {
  let seen = ''
  const result = await fetchCanvases(async url => {
    seen = String(url)
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        project: 'p',
        files: [],
        source: 'config',
        fallbackReason: '会话 s-9 没有记录工作目录',
        revision: 3,
      }),
    }
  }, 's-9')
  assert.equal(seen, `${CANVAS_ROUTE}?session=s-9`)
  assert.equal(result.ok, true)
  assert.equal(result.source, 'config')
  assert.equal(result.fallbackReason, '会话 s-9 没有记录工作目录')
  assert.equal(result.revision, 3)

  // 没有会话 id 时不拼查询串（Host 会按配置根解析并标明来源）。
  let bare = ''
  await fetchCanvases(async url => {
    bare = String(url)
    return { ok: true, status: 200, json: async () => ({ ok: true, files: [] }) }
  }, '')
  assert.equal(bare, CANVAS_ROUTE)
})

await check('16. 来源展示：会话工作区 / 配置根必须可见，配置根带退回原因 title', () => {
  const session = renderCanvasList({ state: { kind: 'ok', files: normalizeFiles(FILES), source: 'session' }, t: T })
  const sessionLine = findAll(session, node => node?.props?.className === 'coderef-canvas-list__source')[0]
  assert.ok(sessionLine, '来源行必须渲染')
  assert.equal(sessionLine.props['data-source'], 'session')
  assert.match(textOf(sessionLine), /canvasList\.sourceSession/)

  const config = renderCanvasList({
    state: { kind: 'empty', files: [], source: 'config', fallbackReason: '会话已关闭' }, t: T,
  })
  const configLine = findAll(config, node => node?.props?.className === 'coderef-canvas-list__source')[0]
  assert.ok(configLine)
  assert.equal(configLine.props['data-source'], 'config')
  assert.match(textOf(configLine), /canvasList\.sourceConfig/)
  assert.equal(configLine.props.title, '会话已关闭')
})

await check('17. 组件接线：按 sessionId 读清单并订阅 SSE，轮询仍保留为兜底', () => {
  const source = readFileSync(join(PKG, 'src', 'client', 'canvas-list.js'), 'utf8')
  assert.match(source, /fetchCanvases\(undefined, sessionId\)/)
  assert.match(source, /new globalThis\.EventSource\(withSession\(CANVAS_EVENTS_ROUTE, sessionId\)\)/)
  assert.match(source, /addEventListener\('canvas'/)
  assert.match(source, /setInterval\(\(\) => \{ void load\(\) \}, POLL_MS\)/)
})

await check('18. 三种格式各用各的计数标签，不把「没有板」画成板 0', () => {
  const files = normalizeFiles([
    { file: 'biz.html', path: '/p/biz.html', mtime: 3000, parseOk: true, format: 'board', mode: 'declared', boards: 4, cards: 10, arrows: 3 },
    { file: 'flow.html', path: '/p/flow.html', mtime: 2000, parseOk: true, format: 'flow', lanes: 2, nodes: 7, edges: 9 },
    { file: 'arch.html', path: '/p/arch.html', mtime: 1000, parseOk: true, format: 'arch', roles: 3, modules: 12, violations: 2 },
  ])
  assert.deepEqual(files.map(item => item.format), ['board', 'flow', 'arch'])

  const element = renderCanvasList({ state: { kind: 'ok', files }, t: T })
  const rows = findAll(element, node => node?.props?.className === 'coderef-canvas-list__row')
  assert.equal(rows.length, 3)

  assert.match(textOf(rows[0]), /板 4 · 卡 10 · 方向 3/)
  assert.equal(rows[0].props['data-format'], 'board')
  assert.equal(rows[0].props['data-mode'], 'declared')

  assert.match(textOf(rows[1]), /泳道 2 · 节点 7 · 连线 9/)
  assert.doesNotMatch(textOf(rows[1]), /板 0/)
  assert.equal(rows[1].props['data-format'], 'flow')
  assert.equal(rows[1].props['data-mode'], undefined, '流程图不画口径标签')

  assert.match(textOf(rows[2]), /角色 3 · 模块 12 · 违规 2/)
  assert.doesNotMatch(textOf(rows[2]), /板 0|卡 0/)
  assert.equal(rows[2].props['data-format'], 'arch')
  assert.equal(rows[2].props['data-mode'], undefined)
})

await check('19. 老 Host 不带 format：有 boards 的按业务画布渲染（不丢计数）', () => {
  const files = normalizeFiles([
    { file: 'old.html', path: '/p/old.html', mtime: 1, parseOk: true, mode: 'heuristic', boards: 2, cards: 3, arrows: 1 },
  ])
  assert.equal(files[0].format, 'board')
  const element = renderCanvasList({ state: { kind: 'ok', files }, t: T })
  assert.match(textOf(element), /板 2 · 卡 3 · 方向 1/)
})

await check('20. locale 与组件用同一组 key（没有残留的 canvasList.counts）', () => {
  for (const locale of ['zh.json', 'en.json']) {
    const text = readFileSync(join(PKG, 'locale', locale), 'utf8')
    assert.match(text, /"canvasList\.countsBoard"/, `${locale} 缺 countsBoard`)
    assert.match(text, /"canvasList\.countsFlow"/, `${locale} 缺 countsFlow`)
    assert.match(text, /"canvasList\.countsArch"/, `${locale} 缺 countsArch`)
    assert.doesNotMatch(text, /"canvasList\.counts"/, `${locale} 还留着旧的单一 counts`)
  }
})

await check('21. 侧栏梦文案如实说明：自动梦默认关闭、需 dreamAutoRun，不再声称后台定时运行', () => {
  const source = readFileSync(join(PKG, 'src', 'client', 'sidebar.js'), 'utf8')
  const line = source.split('\n').find(text => text.includes("'assistant.dreamStandingBy'"))
  assert.ok(line, '侧栏梦文案必须存在')
  // 宿主 dream runner 默认不启动（仅 dreamAutoRun === true 才开），后台 DREAM.md 也没接到侧栏：
  // 文案只能如实说「默认关闭、需手动触发」，不能再说「后台自己醒着 / 每 2 小时整理一次」。
  assert.match(line, /默认关闭/)
  assert.match(line, /dreamAutoRun/)
  assert.match(line, /coderef_dream/)
  assert.match(line, /coderef_operation_memory/)
  assert.doesNotMatch(line, /后台自己醒着/)
  assert.doesNotMatch(line, /每 2 小时|每 6 小时|默认每/)
  assert.doesNotMatch(line, /dreamAutoIntervalMs/)
  assert.doesNotMatch(line, /就会出现在这里/)
})

console.log(`\n${passed} checks passed`)
