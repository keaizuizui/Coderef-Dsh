/**
 * 阶段十五 PATH 批：dsh-guard.jsonl 的 path 字段。
 *
 * 三条真断言，全部触发真实 guard 调用并读回落盘记录：
 *  1. 写源码被拒 → 记录带 path 指向被拒文件
 *  2. shell 写入 → path 为空，且 Proxy/异常不打断 fail-open
 *  3. 旧记录（无 path）仍可读，且不被解读成「没有文件被拒」
 *
 * 只记录 guard 判定时已知的文件路径，不发明 trace_id / artifact_id / gap_ref，
 * 也不把「加了 path」说成端到端可追溯。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.js'
import { createDenialLog } from '../src/observation/denial-log.js'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
/** @type {string[]} */
const tempDirs = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'coderef-guard-path-'))
  tempDirs.push(dir)
  return dir
}

/** @returns {any} */
const fakeContext = () => {
  const guards = []
  return {
    tools: { guard: fn => { guards.push(fn) }, register: () => {} },
    on: () => {},
    effect: () => {},
    logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    guards,
  }
}

/** @returns {Promise<{ root: string, ctx: any, guardLog: string }>} */
const boot = async () => {
  const root = tempDir()
  const ctx = fakeContext()
  await apply(ctx, {
    projectRoot: root,
    intentDir: join(repoRoot, 'intent'), // L0-0001 forbids **/*mcp_server*
    kernel: false,
    dream: false,
    auditTool: false,
    metricsTool: false,
    metricsSnapshotTool: false,
  })
  return { root, ctx, guardLog: join(root, '.coderef', 'audit_log', 'dsh-guard.jsonl') }
}

/** @param {string} file @returns {Array<Record<string, any>>} */
const records = file => readFileSync(file, 'utf8')
  .split('\n')
  .filter(line => line.trim().length > 0)
  .map(line => JSON.parse(line))

let passed = 0
const check = (label, fn) => { fn(); passed += 1; console.log(`  ok  ${label}`) }

console.log('\n# 1. 写源码被拒 → 记录带 path 指向被拒文件')
{
  const { root, ctx, guardLog } = await boot()
  const intentGuard = ctx.guards[1] // 注册顺序：0 intent-asset / 1 intent / 2 import / 3 change / 4 shell
  const target = join(root, 'src', 'mcp_server.js')
  check('write 被拒 → path 指向被写的源码文件', () => {
    const reason = intentGuard({
      name: 'write',
      arguments: { file_path: target, content: 'export const x = 1\n' },
      agent: { session: { id: 's-path-write' } },
    })
    assert.equal(typeof reason, 'string', '写 mcp_server.js 应被意图守卫拒绝')
    const entry = records(guardLog).at(-1)
    assert.equal(entry.kind, 'guard_denial')
    assert.equal(entry.rule_id, 'L0-0001')
    assert.equal(entry.path, target, 'path 必须指向真正被拒的文件')
  })
  check('apply_patch 被拒 → path 取自 args.input 里的文件', () => {
    const rel = 'src/mcp_server_patch.js'
    const reason = intentGuard({
      name: 'apply_patch',
      arguments: { input: `*** Begin Patch\n*** Add File: ${rel}\n+export const y = 2\n*** End Patch` },
      agent: { session: { id: 's-path-patch' } },
    })
    assert.equal(typeof reason, 'string', 'patch 新增禁用路径应被拒')
    const entry = records(guardLog).at(-1)
    assert.equal(entry.kind, 'guard_denial')
    assert.equal(entry.path, rel)
  })
}

console.log('\n# 2. shell 写入 → path 为空，Proxy 不打断 fail-open')
{
  const { ctx, guardLog } = await boot()
  const intentAssetGuard = ctx.guards[0]
  const shellGuard = ctx.guards[4]
  check('shell 写入被拒 → path 为空串（命令无静态路径）', () => {
    const reason = shellGuard({
      name: 'bash',
      arguments: { command: 'echo pwned > src/mcp_server.js' },
      agent: { session: { id: 's-shell-deny' } },
    })
    assert.equal(typeof reason, 'string', 'shell 写入命中禁用片段应被拒')
    const entry = records(guardLog).at(-1)
    assert.equal(entry.kind, 'guard_denial')
    assert.equal(entry.tool, 'bash')
    assert.equal(entry.path, '', 'shell 命令没有静态路径 → path 为空串')
  })
  check('Proxy 参数使 guard 抛错 → 仍 fail-open，path 提取被 try/catch 吞掉', () => {
    const proxyArgs = () => new Proxy({}, { get() { throw new Error('proxy exploded') } })
    const throwing = () => ({
      arguments: proxyArgs(),
      agent: { session: { id: 's-shell-proxy' } },
    })
    // shell guard：判定读 command 触发 Proxy 异常 → fail-open
    assert.equal(shellGuard({ ...throwing(), name: 'bash' }), undefined, 'shell guard 异常仍放行')
    let entry = records(guardLog).at(-1)
    assert.equal(entry.kind, 'guard_error')
    assert.equal(entry.path, '', 'touchedPaths 不解析 shell 路径')
    // intent-asset guard：写工具的 path 提取本身触碰 Proxy → 必须被 try/catch 吞掉
    assert.equal(intentAssetGuard({ ...throwing(), name: 'write' }), undefined, '写 guard 异常仍放行')
    entry = records(guardLog).at(-1)
    assert.equal(entry.kind, 'guard_error')
    assert.equal(entry.tool, 'write')
    assert.equal(entry.path, '', 'path 提取异常不得打断 fail-open')
    assert.match(entry.reason, /proxy exploded/)
  })
}

console.log('\n# 3. 旧记录无 path 仍可读，且不被解读成「没有文件被拒」')
{
  const dir = tempDir()
  const log = createDenialLog({ dir })
  const legacy = {
    ts: new Date().toISOString(),
    session: 's-legacy',
    turn: 1,
    rule_id: 'CHANGE-01',
    tool: 'write',
    kind: 'guard_denial',
    intent_id: '',
    reason: '旧版本落盘的一条拒绝',
  }
  writeFileSync(join(dir, 'dsh-guard.jsonl'), `${JSON.stringify(legacy)}\n`)
  check('旧 8 字段记录可读，read() 不补默认 path', () => {
    const entries = log.read()
    assert.equal(entries.length, 1)
    assert.equal(entries[0].kind, 'guard_denial')
    assert.ok(entries[0].reason.length > 0, '旧记录确实是一条拒绝')
    assert.equal('path' in entries[0], false, '旧记录不含 path 字段')
    assert.equal(entries[0].path, undefined, 'read() 不给旧记录补 path')
  })
  check('消费者：无 path = 未知，不是「没有文件被拒」', () => {
    const readPath = entry => (typeof entry.path === 'string' ? entry.path : null)
    // null 表示「未知」；空串才表示「命令本来就没有静态路径」。旧记录只能读出未知。
    assert.equal(readPath(log.read()[0]), null, '旧记录不能被读成空串「没有文件被拒」')
    assert.notEqual(readPath(log.read()[0]), '', '缺 path 不等于空 path')
  })
  check('低层直连 record() 不带 path 时也不回填', () => {
    log.record('guard_denial', { session: 's-direct', reason: 'direct' })
    assert.equal('path' in log.read().at(-1), false)
  })
}

for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
console.log(`\nguard-log-path: ${passed} checks passed\n`)
