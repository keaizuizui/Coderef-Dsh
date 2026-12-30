/**
 * 多工作区根一致性回归（issue #23）。
 *
 * 场景：插件从配置根 A 启动（Host 的 process.cwd() 对应 A），宿主里先后打开
 * 工作区为 B、C 的会话。断言四态注入、报告页路径、梦/架构身份、画布工具落盘、
 * 画布列表与画布生成都跟着当前会话工作区走；切会话后同步切换；无会话时退回 A。
 *
 * 所有断言都走真实 `apply` 注册出来的监听器/工具/路由（宿主用最小 mock ctx），
 * 不以直接调用内部辅助函数代替。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CANVAS_ROUTE_PATH } from '../src/canvas/route.js'
import { apply } from '../src/index.js'
import { createArchCanvasToolDefinition } from '../src/tools/declarations/arch-canvas.js'
import { createFlowCanvasToolDefinition } from '../src/tools/declarations/flow-canvas.js'
import { createWorkspaceScope, sessionIdOf, workspaceKey } from '../src/workspace-root.js'
import { fixtureSemantics, fixtureTargetArch } from './helpers/canvas-fixture.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NO_KERNEL = join(ROOT, 'test-no-kernel')

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const base = mkdtempSync(join(tmpdir(), 'coderef-workspace-root-'))
const cleanup = []
process.on('exit', () => {
  for (const dispose of cleanup.reverse()) {
    try { dispose() } catch { /* 清理失败不掩盖断言 */ }
  }
  rmSync(base, { recursive: true, force: true })
})

const rootA = join(base, 'project-a')
const rootB = join(base, 'project-b')
const rootC = join(base, 'project-c')
for (const dir of [rootA, rootB, rootC]) mkdirSync(join(dir, '.coderef'), { recursive: true })

/** 写一份真实审计产物形状（四态人话报告读它）。 */
function writeAudit(root, totalFiles, highCount, ts) {
  const findings = []
  for (let i = 0; i < highCount; i += 1) findings.push({ severity: 'critical', tier: 'high', title: `h${i}` })
  findings.push({ severity: 'low', tier: 'low', title: 'l0' })
  writeFileSync(join(root, '.coderef', 'audit_findings_test.json'), JSON.stringify({
    version: 1,
    scan_ts: ts,
    kg_built_at: ts,
    total_files: totalFiles,
    total_lines: 100,
    scope_text: `分析 ${totalFiles} 个代码文件`,
    findings,
  }), 'utf8')
}

function writeReportPage(root) {
  const dir = join(root, '.coderef', 'report', 'plain')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>占位页</body></html>', 'utf8')
}

function writeDream(root, text) {
  mkdirSync(join(root, '.coderef', 'dream'), { recursive: true })
  writeFileSync(join(root, '.coderef', 'dream', 'DREAM.md'), `# 梦\n- [假设] ${text}\n`, 'utf8')
}

function writeIdentity(root, name) {
  mkdirSync(join(root, '.coderef', 'arch'), { recursive: true })
  writeFileSync(join(root, '.coderef', 'arch', 'identity.json'), JSON.stringify([
    { class_name: name, verdicts: ['活跃真身'], refs: [{ file: 'src/app.py', line: 1, sym: name }] },
  ]), 'utf8')
}

/** 给项目放入画布夹具（target_arch + business_semantics），让本地装配真落一张画布。 */
function writeCanvasFixture(root) {
  writeFileSync(join(root, '.coderef', 'target_arch.json'), `${JSON.stringify(fixtureTargetArch(), null, 2)}\n`, 'utf8')
  writeFileSync(join(root, '.coderef', 'business_semantics.json'), `${JSON.stringify(fixtureSemantics(), null, 2)}\n`, 'utf8')
}

const now = new Date(Date.now() - 3600_000)
const ts = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} `
  + `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`

// A 是宿主启动时的配置根（3 个文件），B/C 是两个不同会话工作区（12 / 7 个文件）。
writeAudit(rootA, 3, 1, ts)
writeAudit(rootB, 12, 2, ts)
writeAudit(rootC, 7, 1, ts)
for (const dir of [rootA, rootB, rootC]) {
  writeReportPage(dir)
  writeCanvasFixture(dir)
}
writeDream(rootA, 'A 的梦')
writeDream(rootB, 'B 的梦')
writeDream(rootC, 'C 的梦')
writeIdentity(rootA, 'AIdentity')
writeIdentity(rootB, 'BIdentity')
writeIdentity(rootC, 'CIdentity')
mkdirSync(join(rootB, '.coderef', 'canvas'), { recursive: true })
writeFileSync(join(rootB, '.coderef', 'canvas', 'listed-b.html'), '<!doctype html><html><body>B canvas</body></html>', 'utf8')
mkdirSync(join(rootA, '.coderef', 'canvas'), { recursive: true })
writeFileSync(join(rootA, '.coderef', 'canvas', 'listed-a.html'), '<!doctype html><html><body>A canvas</body></html>', 'utf8')

console.log('\n# 统一解析器与作用域（workspace-root.js）')

await check('sessionIdOf 只读宿主已知字段：字符串 / exec / pre-step payload / session 对象', () => {
  assert.equal(sessionIdOf('s-1'), 's-1')
  assert.equal(sessionIdOf({ agent: { session: { id: 's-exec' } } }), 's-exec')
  assert.equal(sessionIdOf({ session: { id: 's-session' } }), 's-session')
  assert.equal(sessionIdOf({ sessionId: 's-direct' }), 's-direct')
  assert.equal(sessionIdOf({ id: 's-obj', header: { cwd: rootB } }), 's-obj')
  assert.equal(sessionIdOf({}), '')
  assert.equal(sessionIdOf(null), '')
})

await check('resolve：会话 cwd 优先，缺会话/缺 cwd/不存在退回配置根并带原因', () => {
  const ctx = {
    sessions: {
      get(id) {
        if (id === 'b') return { header: { cwd: rootB } }
        if (id === 'no-cwd') return { header: {} }
        if (id === 'gone') return { header: { cwd: join(base, 'removed') } }
        return undefined
      },
    },
  }
  const scope = createWorkspaceScope({ ctx, projectRoot: rootA })
  const b = scope.resolve('b')
  assert.equal(b.source, 'session')
  assert.equal(b.root, rootB)
  assert.equal(scope.resolve({ agent: { session: { id: 'b' } } }).root, rootB)

  const none = scope.resolve('')
  assert.equal(none.source, 'config')
  assert.equal(none.root, rootA)
  assert.match(none.reason, /没有带会话 id/)

  const missing = scope.resolve('unknown')
  assert.equal(missing.source, 'config')
  assert.equal(missing.root, rootA)
  assert.match(missing.reason, /不在当前宿主/)

  assert.match(scope.resolve('no-cwd').reason, /没有记录工作目录/)
  assert.match(scope.resolve('gone').reason, /不存在/)
})

await check('run 作用域内 activeRoot 跟随会话；作用域外只有最近活跃会话，reset 后退回配置根', () => {
  const ctx = { sessions: { get: id => (id === 'b' ? { header: { cwd: rootB } } : undefined) } }
  const scope = createWorkspaceScope({ ctx, projectRoot: rootA })
  assert.equal(scope.activeRoot(), rootA, '无会话时退回配置根')
  const inside = scope.run({ agent: { session: { id: 'b' } } }, () => scope.activeRoot())
  assert.equal(inside, rootB)
  assert.equal(scope.current(), null, '作用域外 current 为空')
  assert.equal(scope.activeRoot(), rootB, '作用域外按最近活跃会话')
  const fallbackInside = scope.run('unknown', () => scope.activeRoot())
  assert.equal(fallbackInside, rootA, '解析不到时作用域内也退回配置根')
  scope.reset()
  assert.equal(scope.activeRoot(), rootA)
})

await check('回退配置根也更新最近活跃：A 会话之后 B 会话回退配置根，未 scope 的 activeRoot 是配置根而不是 A', () => {
  const ctx = { sessions: { get: id => (id === 'a' ? { header: { cwd: rootA } } : undefined) } }
  const scope = createWorkspaceScope({ ctx, projectRoot: rootC })
  scope.markActive('a')
  assert.equal(scope.activeRoot(), rootA, 'A 会话显式标记后跟 A')
  const inside = scope.run('session-gone', () => scope.current())
  assert.equal(inside.source, 'config')
  assert.equal(inside.root, rootC, 'B 会话解析不到 cwd → 回退配置根')
  const active = scope.active()
  assert.equal(active.source, 'config')
  assert.equal(active.root, rootC, '未 scope 的 activeRoot 必须是配置根，不能残留更早的会话 A')
  assert.equal(scope.activeRoot(), rootC)
  // 直接 markActive 一个解析不到 cwd 的会话：同样按本次结果覆盖旧会话根
  scope.markActive('a')
  assert.equal(scope.activeRoot(), rootA)
  scope.markActive('session-gone')
  assert.equal(scope.activeRoot(), rootC)
})

await check('workspaceKey：消掉 ./.. 与重复分隔符；Windows 下大小写不敏感，其它平台保持大小写敏感', () => {
  assert.equal(workspaceKey(''), '')
  assert.equal(workspaceKey(null), '')
  assert.equal(workspaceKey('  '), '')
  assert.equal(workspaceKey('/a/b/../c/./d'), workspaceKey('/a/c/d'), '同一路径的等价写法必须得到同一个键')
  if (process.platform === 'win32') {
    assert.equal(workspaceKey('C:\\Proj\\App'), workspaceKey('c:\\proj\\app'), 'Windows 大小写不敏感：同一工作区同一键')
    assert.equal(workspaceKey('C:/Proj/App/'), workspaceKey('c:\\proj\\app'), '斜杠方向/尾随分隔符不同也归一')
  } else {
    assert.notEqual(workspaceKey('/Proj/App'), workspaceKey('/proj/app'), '非 Windows 路径大小写敏感，不能误合并两个项目')
  }
})

console.log('\n# 真实 apply：Host 从 A 启动，会话 B / C 各自工作区')

/** 最小宿主 ctx（形状与 integration.mjs / host-activation.mjs 一致）。 */
function fakeHost() {
  const registered = []
  const guards = []
  const listeners = []
  const routes = []
  const disposers = []
  const ctx = {
    tools: { guard: fn => { guards.push(fn) }, register: def => { registered.push(def); return () => {} } },
    on: (event, handler) => { listeners.push({ event, handler }) },
    effect: fn => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    webServer: { register(route) { routes.push(route); return () => {} } },
    sessions: {
      get(id) {
        if (id === 'session-b') return { header: { cwd: rootB } }
        if (id === 'session-c') return { header: { cwd: rootC } }
        return undefined
      },
    },
    get: name => ctx[name],
  }
  cleanup.push(() => { for (const dispose of [...disposers].reverse()) dispose() })
  return { ctx, registered, guards, listeners, routes }
}

const host = fakeHost()
await apply(host.ctx, {
  projectRoot: rootA,
  intentDir: join(ROOT, 'intent'),
  kernelCwd: NO_KERNEL,
  graph: false,
  resident: false,
  governance: false,
  autoBaseline: false,
  memory: false,
})

const preStep = host.listeners.find(l => l.event === 'agent/pre-step').handler
const runTurn = async (sessionId, turn) => {
  const payload = {
    ...(sessionId ? { agent: { session: { id: sessionId } } } : {}),
    turn,
    step: 1,
    signal: { aborted: false },
  }
  const decision = await preStep(payload, async () => ({ kind: 'continue', messages: [] }))
  return (decision.messages ?? [])
    .map(message => (message.content ?? []).map(part => part.text ?? '').join(''))
    .join('\n')
}
const findTool = name => host.registered.find(tool => tool.name === name)

await check('会话 B 的四态注入 / 报告页 / 梦 / 架构身份都按 B 解析（不是启动根 A）', async () => {
  const text = await runTurn('session-b', 1)
  assert.match(text, /人话报告｜.*看了 12 个文件/, '四态报告态必须是 B 的 12 个文件')
  assert.doesNotMatch(text, /看了 3 个文件/, '不得混入 A 的 3 个文件')
  assert.match(text, /\[梦\][\s\S]*B 的梦/, '梦来自 B 工作区')
  assert.doesNotMatch(text, /A 的梦/)
  assert.match(text, /BIdentity/, '架构身份来自 B 工作区')
  assert.doesNotMatch(text, /AIdentity/)
  const reportPageB = join(rootB, '.coderef', 'report', 'plain', 'index.html')
  assert.ok(text.includes(`报告页：${reportPageB}`), `报告页路径应指向 B，实际注入：${text}`)
  assert.ok(!text.includes(join(rootA, '.coderef', 'report', 'plain', 'index.html')), '不得指向 A 的报告页')
})

await check('报告页生成器把 B 的报告写进 B/.coderef/report/plain（不是 A）', async () => {
  const pageB = join(rootB, '.coderef', 'report', 'plain', 'index.html')
  const deadline = Date.now() + 5000
  let content = ''
  while (Date.now() < deadline) {
    if (existsSync(pageB)) content = readFileSync(pageB, 'utf8')
    if (content.includes('coderef-plain-report')) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.match(content, /coderef-plain-report/, 'B 的报告页应被真实重写（带指纹标记）')
  assert.ok(content.includes(rootB), '报告页应记录 B 的项目路径')
})

await check('切到会话 C：四态、报告页、梦、架构身份同步切到 C，不再残留 B', async () => {
  const text = await runTurn('session-c', 2)
  assert.match(text, /人话报告｜.*看了 7 个文件/)
  assert.doesNotMatch(text, /看了 12 个文件/, '不得残留 B 的 12 个文件')
  assert.match(text, /\[梦\][\s\S]*C 的梦/)
  assert.doesNotMatch(text, /B 的梦/)
  assert.match(text, /CIdentity/)
  assert.ok(text.includes(`报告页：${join(rootC, '.coderef', 'report', 'plain', 'index.html')}`))
})

await check('无会话（宿主查不到该 session 的 cwd）→ 所有块退回配置根 A', async () => {
  const text = await runTurn('session-unknown', 3)
  assert.match(text, /人话报告｜.*看了 3 个文件/, '退回配置根 A 的 3 个文件')
  assert.doesNotMatch(text, /看了 12 个文件|看了 7 个文件/)
  assert.match(text, /\[梦\][\s\S]*A 的梦/)
  assert.match(text, /AIdentity/)
  assert.ok(text.includes(`报告页：${join(rootA, '.coderef', 'report', 'plain', 'index.html')}`))
})

await check('宿主画布工具 coderef_canvas_board：session B 写到 B，session C 写到 C，无会话退回 A', async () => {
  const tool = findTool('coderef_canvas_board')
  assert.ok(tool, 'coderef_canvas_board 必须已注册')
  const execB = { agent: { session: { id: 'session-b' } } }
  const outB = await tool.execute({}, execB)
  assert.match(outB.report, /业务画布已生成/)
  assert.equal(existsSync(join(rootB, '.coderef', 'canvas', 'boards.html')), true, '产物应落在 B 的 canvas 目录')
  assert.equal(existsSync(join(rootA, '.coderef', 'canvas', 'boards.html')), false, '不得落到启动根 A')

  const execC = { agent: { session: { id: 'session-c' } } }
  const outC = await tool.execute({}, execC)
  assert.match(outC.report, /业务画布已生成/)
  assert.equal(existsSync(join(rootC, '.coderef', 'canvas', 'boards.html')), true, '切到 C 后产物落在 C')

  // 无会话（exec 不带 agent.session）：退回配置根 A。
  const outNone = await tool.execute({}, {})
  assert.match(outNone.report, /业务画布已生成/)
  assert.equal(existsSync(join(rootA, '.coderef', 'canvas', 'boards.html')), true, '无会话时退回配置根 A')
})

await check('画布列表路由（同一解析器）：带 session 参数按会话根列，无 session 退回配置根', async () => {
  const route = host.routes.find(entry => entry.path === CANVAS_ROUTE_PATH)
  assert.ok(route, '画布列表路由必须已注册')
  const get = async url => {
    const headers = {}
    let status = 0
    let text = ''
    const res = {
      set statusCode(value) { status = value },
      get statusCode() { return status },
      setHeader(name, value) { headers[name.toLowerCase()] = value },
      end(body) { text = body ?? '' },
    }
    await route.handler({ method: 'GET', url }, res)
    return { status, body: JSON.parse(text) }
  }
  const fromB = await get(`${CANVAS_ROUTE_PATH}?session=session-b`)
  assert.equal(fromB.status, 200)
  assert.equal(fromB.body.source, 'session')
  assert.equal(fromB.body.dir, join(rootB, '.coderef', 'canvas'))
  const namesB = fromB.body.files.map(file => file.file)
  assert.ok(namesB.includes('listed-b.html'))
  assert.ok(namesB.includes('boards.html'), '画布工具刚生成的 boards.html 必须出现在 B 的列表里')

  const fromC = await get(`${CANVAS_ROUTE_PATH}?session=session-c`)
  assert.equal(fromC.body.source, 'session')
  assert.ok(fromC.body.files.map(file => file.file).includes('boards.html'), 'C 刚生成的画布可见')
  assert.equal(fromC.body.files.some(file => file.file === 'listed-b.html'), false, '不得混入 B 的画布')

  const fromConfig = await get(CANVAS_ROUTE_PATH)
  assert.equal(fromConfig.body.source, 'config')
  assert.equal(fromConfig.body.dir, join(rootA, '.coderef', 'canvas'))
  assert.ok(fromConfig.body.files.map(file => file.file).includes('listed-a.html'))
})

await check('flow / arch 画布声明的 output_dir：在会话作用域内取会话根，取不到退回配置根', async () => {
  const calls = []
  const fakeBackend = {
    available: true,
    async call(name, args) {
      calls.push({ name, args })
      return {
        status: 'completed',
        project_path: args.project_path,
        result_path: join(args.output_dir, `${name}.html`),
        message: '画布已生成',
      }
    },
  }
  const ctx = {
    sessions: { get: id => (id === 'session-b' ? { header: { cwd: rootB } } : id === 'session-c' ? { header: { cwd: rootC } } : undefined) },
  }
  // 与 index.js 的接线同构：projectRoot 取作用域内的活动根，execute 套作用域。
  const scope = createWorkspaceScope({ ctx, projectRoot: rootA })
  const scoped = definition => ({
    ...definition,
    execute: (args, exec) => scope.run(exec, () => definition.execute(args, exec)),
  })
  const arch = scoped(createArchCanvasToolDefinition({ backend: fakeBackend, projectRoot: () => scope.activeRoot() }))
  const flow = scoped(createFlowCanvasToolDefinition({ backend: fakeBackend, projectRoot: () => scope.activeRoot() }))

  for (const [name, tool] of [['arch', arch], ['flow', flow]]) {
    calls.length = 0
    await tool.execute({}, { agent: { session: { id: 'session-b' } } })
    assert.equal(calls[0].args.output_dir, join(rootB, '.coderef', 'canvas'), `${name}: B`)
    assert.equal(calls[0].args.project_path, rootB, `${name}: project_path 也是 B`)

    calls.length = 0
    await tool.execute({}, { agent: { session: { id: 'session-c' } } })
    assert.equal(calls[0].args.output_dir, join(rootC, '.coderef', 'canvas'), `${name}: C`)

    calls.length = 0
    await tool.execute({}, {})
    assert.equal(calls[0].args.output_dir, join(rootA, '.coderef', 'canvas'), `${name}: 无会话退回配置根`)
  }
})

console.log(`\n${passed} checks passed`)
