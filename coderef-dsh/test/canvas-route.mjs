/**
 * 侧栏画布列表的 Host 侧：清单扫描与只读路由。
 *
 * 重点：
 *   1. 只列 `.coderef/canvas/` 下真实存在的直接 `.html` 文件（不递归、不列隐藏文件）；
 *   2. 排序按真实 mtime 倒序；
 *   3. 读不出嵌入数据的文件仍然列出（parseOk:false），不伪造 0，也不隐藏；
 *   4. 路由只读、不接受路径参数，非 GET 一律 405。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listCanvases, parseCanvasHtml } from '../src/canvas/manifest.js'
import {
  CANVAS_EVENTS_PATH, CANVAS_ROUTE_PATH, createCanvasEventsHandler, createCanvasRouteHandler, registerCanvasRoute,
} from '../src/canvas/route.js'
import { createCanvasWatchHub } from '../src/canvas/watch-hub.js'
import { createSessionRootResolver } from '../src/canvas/session-root.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-canvas-list-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const canvasDir = join(root, '.coderef', 'canvas')
mkdirSync(canvasDir, { recursive: true })

/** 造一份"本产品生成的那种" HTML：指纹注释 + 单行 DATA + 固定分隔。 */
function canvasHtml({ title = 'CodeRef · 业务画布', mode = 'declared', boards = 3, cards = 9, arrows = 2, conflicts = 0, fingerprint = 'abcdef0123456789' } = {}) {
  const data = {
    version: 1,
    mode,
    title,
    boards: Array.from({ length: boards }, (_, i) => ({ id: `b${i}` })),
    cards: Array.from({ length: cards }, (_, i) => ({ id: `c${i}` })),
    arrows: Array.from({ length: arrows }, (_, i) => ({ id: `a${i}` })),
    conflicts: Array.from({ length: conflicts }, (_, i) => ({ id: `x${i}`, detail: '冲突' })),
    unannotated: { count: 115 },
  }
  return `<!DOCTYPE html><html><head><!-- coderef-canvas:${fingerprint} --></head><body>`
    + `\n<script>\nconst DATA = ${JSON.stringify(data)};\nconst boardById = new Map(DATA.boards.map(b => [b.id, b]));\n</script></body></html>`
}

console.log('\n# 画布清单：真实文件 / 排序 / 容错 / 只读路由')

await check('1. 目录不存在 → 空列表且 ok（不是错误，也不是伪造条目）', () => {
  const emptyRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-empty-'))
  process.on('exit', () => rmSync(emptyRoot, { recursive: true, force: true }))
  const result = listCanvases({ projectRoot: emptyRoot })
  assert.equal(result.ok, true)
  assert.deepEqual(result.files, [])
})

await check('2. 解析嵌入数据：板/卡/方向/冲突/口径/指纹', () => {
  const parsed = parseCanvasHtml(canvasHtml({ boards: 5, cards: 35, arrows: 6, conflicts: 1, mode: 'heuristic' }))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.data.mode, 'heuristic')
  assert.equal(parsed.data.boards.length, 5)
  assert.equal(parsed.fingerprint, 'abcdef0123456789')
})

await check('3. 只列直接 .html：隐藏文件、非 html、子目录一律不列', () => {
  writeFileSync(join(canvasDir, 'boards.html'), canvasHtml({ cards: 9 }))
  writeFileSync(join(canvasDir, '.hidden.html'), canvasHtml())
  writeFileSync(join(canvasDir, 'notes.txt'), 'x')
  mkdirSync(join(canvasDir, 'nested'))
  writeFileSync(join(canvasDir, 'nested', 'inner.html'), canvasHtml())
  const result = listCanvases({ projectRoot: root })
  assert.equal(result.ok, true)
  assert.deepEqual(result.files.map(item => item.file), ['boards.html'])
})

await check('4. 排序按真实 mtime 倒序；同 mtime 按文件名升序', () => {
  writeFileSync(join(canvasDir, 'old.html'), canvasHtml({ boards: 2, cards: 3 }))
  writeFileSync(join(canvasDir, 'new.html'), canvasHtml({ mode: 'heuristic', boards: 4, cards: 12 }))
  utimesSync(join(canvasDir, 'old.html'), new Date('2026-12-01T10:00:00Z'), new Date('2026-12-01T10:00:00Z'))
  utimesSync(join(canvasDir, 'new.html'), new Date('2026-12-16T10:00:00Z'), new Date('2026-12-16T10:00:00Z'))
  utimesSync(join(canvasDir, 'boards.html'), new Date('2026-12-10T10:00:00Z'), new Date('2026-12-10T10:00:00Z'))
  const files = listCanvases({ projectRoot: root }).files
  assert.deepEqual(files.map(item => item.file), ['new.html', 'boards.html', 'old.html'])
  assert.equal(files[0].mode, 'heuristic')
  assert.equal(files[0].cards, 12)
  assert.equal(files[0].mtime, new Date('2026-12-16T10:00:00Z').getTime())
})

await check('5. 读不出数据的 HTML 仍然列出（parseOk:false + 原因），不隐藏、不编 0', () => {
  writeFileSync(join(canvasDir, 'broken.html'), '<!doctype html><html><body>不是画布</body></html>')
  utimesSync(join(canvasDir, 'broken.html'), new Date('2026-12-05T10:00:00Z'), new Date('2026-12-05T10:00:00Z'))
  const item = listCanvases({ projectRoot: root }).files.find(entry => entry.file === 'broken.html')
  assert.ok(item, '真实存在的文件必须出现在列表里')
  assert.equal(item.parseOk, false)
  assert.match(item.reason, /没有嵌入数据/)
  assert.equal('boards' in item, false, '解析失败不许补一个假的 0')
})

await check('6. 路由：GET 返回真实列表；非 GET → 405 且带 Allow', async () => {
  const handler = createCanvasRouteHandler({ projectRoot: root })
  const get = await callRoute(handler, 'GET')
  assert.equal(get.status, 200)
  assert.equal(get.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(get.headers['cache-control'], 'no-store')
  assert.equal(get.body.ok, true)
  assert.equal(get.body.project, root.split(/[/\\]/).pop())
  assert.equal(get.body.files[0].file, 'new.html')
  const post = await callRoute(handler, 'POST')
  assert.equal(post.status, 405)
  assert.equal(post.headers.allow, 'GET, HEAD')
})

await check('7. 路由：项目根缺失 → 500 并说明原因（不返回空列表冒充"没有画布"）', async () => {
  const handler = createCanvasRouteHandler({ projectRoot: '   ' })
  const response = await callRoute(handler, 'GET')
  assert.equal(response.status, 500)
  assert.equal(response.body.ok, false)
  assert.match(response.body.error, /项目根缺失/)
})

await check('8. 注册：宿主没有 webServer 时如实不注册', () => {
  const result = registerCanvasRoute({ ctx: {}, projectRoot: root })
  assert.equal(result.registered, false)
  assert.match(result.reason, /webServer/)
})

await check('9. 注册：有 webServer 时注册 exact 路由，默认要求已登录 Peer', () => {
  const routes = []
  const ctx = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => { routes.pop() }
      },
    },
  }
  const result = registerCanvasRoute({ ctx, projectRoot: root })
  assert.equal(result.registered, true)
  assert.equal(routes.length, 2, '清单 + 变更事件两条路由')
  assert.deepEqual(routes.map(route => route.path).sort(), [CANVAS_ROUTE_PATH, CANVAS_EVENTS_PATH].sort())
  for (const route of routes) {
    assert.equal(route.kind, 'exact')
    assert.equal(route.auth, 'required')
    assert.equal(typeof route.handler, 'function')
  }
  result.dispose()
  assert.equal(routes.length, 0)
})

await check('10. 路由：HEAD 与 GET 同形（200 + 同一组头），405 带 Allow', async () => {
  const handler = createCanvasRouteHandler({ projectRoot: root })
  const head = await callRoute(handler, 'HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(head.headers['cache-control'], 'no-store')
  assert.equal(head.body.ok, true)
  const put = await callRoute(handler, 'PUT')
  assert.equal(put.status, 405)
  assert.equal(put.headers.allow, 'GET, HEAD')
})

await check('11. 路由：清单读取抛错 → 500 并说明原因（不冒充满分列表）', async () => {
  const handler = createCanvasRouteHandler({
    projectRoot: root,
    list: () => { throw new Error('EACCES: 画布目录不可读') },
  })
  const response = await callRoute(handler, 'GET')
  assert.equal(response.status, 500)
  assert.equal(response.body.ok, false)
  assert.match(response.body.error, /画布目录读取异常/)
  assert.match(response.body.error, /EACCES/)
})

await check('12. 路由：清单返回 ok:false → 500 并转述理由', async () => {
  const handler = createCanvasRouteHandler({
    projectRoot: root,
    list: () => ({ ok: false, dir: '', files: [], reason: '画布目录的真实路径跑出了项目根' }),
  })
  const response = await callRoute(handler, 'GET')
  assert.equal(response.status, 500)
  assert.match(response.body.error, /跑出了项目根/)
})

await check('13. manifest：目录读失败 → ok:false + 原因，不当成「没有画布」', () => {
  const result = listCanvases({
    projectRoot: root,
    readdir: () => { throw new Error('EACCES: permission denied') },
  })
  assert.equal(result.ok, false)
  assert.deepEqual(result.files, [])
  assert.match(result.reason, /画布目录读不了/)
  assert.match(result.reason, /EACCES/)
})

await check('14. manifest：HTML 软链指向项目外 → 不列、不回传绝对路径', () => {
  const outside = mkdtempSync(join(tmpdir(), 'coderef-canvas-outside-'))
  process.on('exit', () => rmSync(outside, { recursive: true, force: true }))
  writeFileSync(join(outside, 'secret.html'), canvasHtml({ title: '项目外页面' }))
  const linkPath = join(canvasDir, 'linked.html')
  let linked = false
  try {
    symlinkSync(join(outside, 'secret.html'), linkPath, 'file')
    linked = true
  } catch (error) {
    console.log(`    （文件符号链接不可创建，跳过该子项：${String(error?.message ?? error)}）`)
  }
  if (linked) {
    const result = listCanvases({ projectRoot: root })
    assert.equal(result.ok, true)
    assert.equal(result.files.some(item => item.file === 'linked.html'), false, '项目外 HTML 不得被列出')
    assert.doesNotMatch(JSON.stringify(result.files), /coderef-canvas-outside-/, '不得回传项目外绝对路径')
  }
})

await check('15. manifest：.coderef/canvas 目录软链到项目外 → ok:false，不列也不读', () => {
  const realRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-link-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'coderef-canvas-link-out-'))
  process.on('exit', () => {
    rmSync(realRoot, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })
  writeFileSync(join(outside, 'page.html'), canvasHtml())
  mkdirSync(join(realRoot, '.coderef'), { recursive: true })
  const linkedCanvas = join(realRoot, '.coderef', 'canvas')
  let linked = false
  try {
    symlinkSync(outside, linkedCanvas, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch (error) {
    console.log(`    （目录符号链接不可创建，跳过该子项：${String(error?.message ?? error)}）`)
  }
  if (linked) {
    const result = listCanvases({ projectRoot: realRoot })
    assert.equal(result.ok, false)
    assert.deepEqual(result.files, [])
    assert.match(result.reason, /项目根/)
    assert.doesNotMatch(JSON.stringify(result.files), /page\.html/)
  }
})

await check('16. 会话根：请求带 session → 按 ctx.sessions 解析出的工作区列，来源标 session', async () => {
  const sessionRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-session-'))
  process.on('exit', () => rmSync(sessionRoot, { recursive: true, force: true }))
  const sessionCanvas = join(sessionRoot, '.coderef', 'canvas')
  mkdirSync(sessionCanvas, { recursive: true })
  writeFileSync(join(sessionCanvas, 'from-session.html'), canvasHtml({ title: 'B 工作区' }))

  const resolveRoot = id => (id === 'session-b'
    ? { root: sessionRoot, source: 'session', sessionId: id }
    : { root, source: 'config', sessionId: id, reason: `会话 ${id} 没有记录工作目录（header.cwd）` })
  const handler = createCanvasRouteHandler({ projectRoot: root, sessionRoot: resolveRoot })

  const fromSession = await callRoute(handler, 'GET', `${CANVAS_ROUTE_PATH}?session=session-b`)
  assert.equal(fromSession.body.ok, true)
  assert.equal(fromSession.body.source, 'session')
  assert.equal(fromSession.body.project, sessionRoot.split(/[/\\]/).pop())
  assert.deepEqual(fromSession.body.files.map(item => item.file), ['from-session.html'])

  const fallback = await callRoute(handler, 'GET', `${CANVAS_ROUTE_PATH}?session=session-x`)
  assert.equal(fallback.body.source, 'config')
  assert.equal(fallback.body.project, root.split(/[/\\]/).pop())
  assert.match(fallback.body.fallbackReason, /没有记录工作目录/)
  assert.equal(fallback.body.files.some(item => item.file === 'from-session.html'), false, '不得混入别的工作区画布')

  const noSession = await callRoute(handler, 'GET', CANVAS_ROUTE_PATH)
  assert.equal(noSession.body.source, 'config')
  assert.equal(noSession.body.session, undefined)
})

await check('17. 变更事件：新画布落盘推 canvas；boards.json 等无关写入不推', async () => {
  const watchRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-sse-'))
  process.on('exit', () => rmSync(watchRoot, { recursive: true, force: true }))
  mkdirSync(join(watchRoot, '.coderef', 'canvas'), { recursive: true })
  const hub = createCanvasWatchHub({ log: { debug() {}, warn() {} } })
  const handler = createCanvasEventsHandler({ projectRoot: watchRoot, watchHub: hub, heartbeatMs: 60_000 })
  const res = fakeStreamResponse()
  await handler({ method: 'GET', url: CANVAS_EVENTS_PATH, on() {} }, res)
  assert.equal(res.statusCode, 200)
  assert.match(res.headers['content-type'], /text\/event-stream/)
  assert.match(res.text(), /event: ready/)
  assert.match(res.text(), /"source":"config"/)

  // 无关写入：boards.json / .proposals 都不改变画布签名。
  writeFileSync(join(watchRoot, '.coderef', 'canvas', 'boards.json'), '{}')
  await delay(400)
  assert.doesNotMatch(res.text(), /event: canvas/, 'boards.json 写入不得触发刷新（避免自触发循环）')

  writeFileSync(join(watchRoot, '.coderef', 'canvas', 'fresh.html'), canvasHtml({ title: '新画布' }))
  const seen = await waitFor(() => /event: canvas/.test(res.text()), 4000)
  assert.equal(seen, true, `新画布应即时推送，实际收到：${res.text().slice(-300)}`)
  assert.match(res.text(), /"revision":1/)
  hub.close()
})

await check('18. 会话根解析器：读 ctx.sessions 的 header.cwd；缺失/失效退回配置根并带原因', () => {
  const localRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-session-resolver-'))
  process.on('exit', () => rmSync(localRoot, { recursive: true, force: true }))
  const ctx = {
    sessions: {
      get(id) {
        if (id === 'live') return { header: { cwd: localRoot } }
        if (id === 'no-cwd') return { header: {} }
        if (id === 'gone') return { header: { cwd: join(localRoot, 'removed-dir') } }
        return undefined
      },
    },
  }
  const resolve = createSessionRootResolver({ ctx, projectRoot: root })

  const live = resolve('live')
  assert.equal(live.source, 'session')
  assert.equal(live.root, localRoot)

  const noCwd = resolve('no-cwd')
  assert.equal(noCwd.source, 'config')
  assert.equal(noCwd.root, root)
  assert.match(noCwd.reason, /没有记录工作目录/)

  const gone = resolve('gone')
  assert.equal(gone.source, 'config')
  assert.match(gone.reason, /不存在/)

  const unknown = resolve('not-live')
  assert.equal(unknown.source, 'config')
  assert.match(unknown.reason, /不在当前宿主/)

  const noId = resolve('')
  assert.equal(noId.source, 'config')
  assert.match(noId.reason, /没有带会话 id/)
})

console.log('\n# 三种画布格式：board / flow / arch')
{
  /** 流程图：`const DATA` + `const CANVAS`（内核 canvas_engine 的真实产物形状）。 */
  const flowHtml = ({ lanes = 2, nodes = 7, edges = 9, title = 'CodeRef · 流程图' } = {}) => {
    const data = {
      canvas: { type: 'flow', title, width: 3000, height: 2000 },
      nodes: Array.from({ length: nodes }, (_, i) => ({ id: `n${i}` })),
      edges: Array.from({ length: edges }, (_, i) => ({ id: `e${i}` })),
      lanes: Array.from({ length: lanes }, (_, i) => ({ id: `l${i}`, name: `泳道${i}` })),
      meta: {},
    }
    return `<!DOCTYPE html><html><head><!-- coderef-canvas:feedfacefeedface --></head><body>`
      + `\n<script>\nconst DATA = ${JSON.stringify(data)};\nconst CANVAS = DATA.canvas || {};\n</script></body></html>`
  }

  /** 架构视图：`window.__ARCH_DATA__`，计数在 modules_graph 里。 */
  const archHtml = ({ roles = 3, modules = 12, violations = 2 } = {}) => {
    const data = {
      project: 'demo-project',
      summary: {},
      framework: {},
      modules_graph: {
        roles: Array.from({ length: roles }, (_, i) => ({ id: `r${i}` })),
        flows: [],
        modules: Array.from({ length: modules }, (_, i) => ({ id: `m${i}` })),
        violations: Array.from({ length: violations }, (_, i) => ({ from: 'a', to: 'b' })),
        gaps: [],
      },
      meta: { generated_at: '2026-12-19 10:00:00' },
    }
    return `<!DOCTYPE html><html><body>`
      + `<script>window.__ARCH_DATA__ = ${JSON.stringify(data)};</script>`
      + `<script>const data = window.__ARCH_DATA__ || devData;</script></body></html>`
  }

  await check('19. 业务画布：认 boardById，返回 format=board 与板/卡/方向', () => {
    const parsed = parseCanvasHtml(canvasHtml({ boards: 5, cards: 35, arrows: 6 }))
    assert.equal(parsed.ok, true)
    assert.equal(parsed.format, 'board')
    assert.equal(parsed.data.boards.length, 5)
  })

  await check('20. 流程图：认 const CANVAS，计数泳道/节点/连线', () => {
    const parsed = parseCanvasHtml(flowHtml({ lanes: 3, nodes: 11, edges: 14 }))
    assert.equal(parsed.ok, true)
    assert.equal(parsed.format, 'flow')
    assert.equal(parsed.data.nodes.length, 11)

    const flowRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-flow-'))
    process.on('exit', () => rmSync(flowRoot, { recursive: true, force: true }))
    const dir = join(flowRoot, '.coderef', 'canvas')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'flow.html'), flowHtml({ lanes: 3, nodes: 11, edges: 14 }))
    const entry = listCanvases({ projectRoot: flowRoot }).files[0]
    assert.equal(entry.parseOk, true)
    assert.equal(entry.format, 'flow')
    assert.equal(entry.lanes, 3)
    assert.equal(entry.nodes, 11)
    assert.equal(entry.edges, 14)
    assert.equal(entry.title, 'CodeRef · 流程图')
    assert.equal('boards' in entry, false, '流程图不该编一个板数')
    assert.equal('mode' in entry, false, '流程图没有口径字段')
  })

  await check('21. 架构视图：认 window.__ARCH_DATA__，计数角色/模块/违规', () => {
    const parsed = parseCanvasHtml(archHtml({ roles: 4, modules: 20, violations: 3 }))
    assert.equal(parsed.ok, true)
    assert.equal(parsed.format, 'arch')

    const archRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-arch-'))
    process.on('exit', () => rmSync(archRoot, { recursive: true, force: true }))
    const dir = join(archRoot, '.coderef', 'canvas')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'arch.html'), archHtml({ roles: 4, modules: 20, violations: 3 }))
    const entry = listCanvases({ projectRoot: archRoot }).files[0]
    assert.equal(entry.format, 'arch')
    assert.equal(entry.roles, 4)
    assert.equal(entry.modules, 20)
    assert.equal(entry.violations, 3)
    assert.equal(entry.title, 'demo-project')
  })

  await check('22. JSON 用括号配对提取：值里出现 } 或 { 不会截断', () => {
    // 花括号放在字符串值里：切法若只找固定分隔符，就会在这里提前截断。
    const openBrace = String.fromCharCode(123)
    const closeBrace = String.fromCharCode(125)
    const title = `闭合 ${closeBrace} 与 ${openBrace} 花括号都算字符串`
    const data = {
      title, mode: 'declared', boards: [{ id: `b${closeBrace}` }], cards: [], arrows: [],
    }
    const html = '\n<script>\nconst DATA = ' + JSON.stringify(data) + ';\nconst boardById = new Map()\n</script>'
    const parsed = parseCanvasHtml(html)
    assert.equal(parsed.ok, true, parsed.reason)
    assert.equal(parsed.format, 'board')
    assert.equal(parsed.data.title, title)
  })

  await check('23. 反例：普通 HTML 不是画布（parseOk:false，也不编 0）', () => {
    const plain = '<!doctype html><html><body><h1>普通页面</h1></body></html>'
    const parsed = parseCanvasHtml(plain)
    assert.equal(parsed.ok, false)
    assert.match(parsed.reason, /没有嵌入数据/)

    const plainRoot = mkdtempSync(join(tmpdir(), 'coderef-canvas-plain-'))
    process.on('exit', () => rmSync(plainRoot, { recursive: true, force: true }))
    const dir = join(plainRoot, '.coderef', 'canvas')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'plain.html'), plain)
    const entry = listCanvases({ projectRoot: plainRoot }).files[0]
    assert.equal(entry.parseOk, false)
    assert.equal('format' in entry, false)
  })

  await check('24. 反例：流程图缺 nodes/edges、架构缺 modules_graph 都被判为读不出来', () => {
    const badFlow = `\nconst DATA = ${JSON.stringify({ canvas: { title: 'x' }, lanes: [] })};\nconst CANVAS = DATA.canvas || {};`
    const flow = parseCanvasHtml(badFlow)
    assert.equal(flow.ok, false)
    assert.match(flow.reason, /nodes\/edges/)

    const badArch = `window.__ARCH_DATA__ = ${JSON.stringify({ project: 'x', modules_graph: { roles: [] } })};`
    const arch = parseCanvasHtml(badArch)
    assert.equal(arch.ok, false)
    assert.match(arch.reason, /modules_graph.*modules|modules_graph.*violations|modules_graph\./)
  })

  await check('25. 反例：只有 DATA 但没有 boardById/CANVAS 的页面不被当成画布', () => {
    const parsed = parseCanvasHtml(`\nconst DATA = ${JSON.stringify({ boards: [], cards: [] })};\nconsole.log(DATA)`)
    assert.equal(parsed.ok, false)
    assert.match(parsed.reason, /boardById|CANVAS/)
  })
}

console.log(`\n${passed} checks passed`)

/** 直接调用 handler，收集状态码/头/JSON 正文。 */
async function callRoute(handler, method, url = CANVAS_ROUTE_PATH) {
  const headers = {}
  let status = 0
  let text = ''
  const res = {
    set statusCode(value) { status = value },
    get statusCode() { return status },
    setHeader(name, value) { headers[name.toLowerCase()] = value },
    end(body) { text = body ?? '' },
  }
  await handler({ method, url }, res)
  let body = null
  if (text.length > 0) {
    try {
      body = JSON.parse(text)
    } catch (error) {
      // 路由返回不可解析的正文是缺陷，必须让本文件红掉，不能当成"没有正文"。
      throw new Error(`路由正文不是 JSON：${String(error?.message ?? error)}`)
    }
  }
  return { status, headers, body }
}

/** SSE 的假响应：只记录写入的文本与头，不真的建连接。 */
function fakeStreamResponse() {
  const chunks = []
  const headers = {}
  let status = 0
  return {
    set statusCode(value) { status = value },
    get statusCode() { return status },
    headers,
    setHeader(name, value) { headers[name.toLowerCase()] = value },
    write(chunk) { chunks.push(String(chunk)); return true },
    end() {},
    on() {},
    text() { return chunks.join('') },
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 轮询等待条件成立；超时返回 false（调用方用断言给出实际内容）。 */
async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await delay(50)
  }
  return predicate()
}
