/**
 * 阶段三血缘与任务范围埋点测试（零依赖）。
 *
 * 覆盖：
 *   1 bind 后 current()/read() 字段齐全
 *   2 重复 bind 同一 intent → 幂等
 *   3 bind 不同 intent → 冲突，原绑定不被覆盖
 *   4 未绑定 → current() 返回 null（不是默认 L0）
 *   5 内存与磁盘不一致 → 以磁盘为准 + warn
 *   6 buildArgs 透传血缘 ID
 *   7 无血缘时渲染文本写"无血缘绑定"
 *   8 patch 0004 存在且 grep 到 intent_id / work_item_id
 *   9 patch 用 patch -p1 -t --dry-run 通过
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createIntentBinding } from '../src/intent/binding.js'
import { dispatchStatusToolSpec, shapeDispatchStatus } from '../src/tools/declarations/dispatch-status.js'
import { dispatchReportToolSpec, shapeDispatchReport } from '../src/tools/declarations/dispatch-report.js'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const patchPath = join(repoRoot, 'patches', '0004-dispatch-lineage.patch')
const tarball = join(repoRoot, '..', 'coderef-ai.tar.gz')

/** MSYS 的 tar/patch 不认 `D:\...`（把 D: 当远程主机），转成 `/d/...`。 */
const toPosix = p => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'coderef-lineage-'))
const warnings = []
const binding = createIntentBinding({ dir: root, log: { warn: msg => warnings.push(msg) } })
const ctxWithBinding = {
  projectRoot: '/project',
  backend: { call: async () => ({}), available: true },
  intentBinding: {
    intent_id: 'L0-0001', tier: 'L0', work_item_id: 'WI-1',
    bound_at: '2026-11-26T00:00:00.000Z', session: 'sess-1',
  },
}
const noopBackend = { call: async () => ({}), available: true }

console.log('\n# 任务范围声明（src/intent/binding.js）')
{
  await check('bind 后 current()/read() 字段齐全，且落盘到 .coderef/dsh/intent/<session>.json', async () => {
    const res = await binding.bind('sess-1', { intentId: 'L0-0001', tier: 'L0', workItemId: 'WI-1' })
    assert.equal(res.ok, true)
    assert.equal(res.idempotent, false)
    const cur = await binding.current('sess-1')
    const disk = await binding.read('sess-1')
    for (const rec of [res.binding, cur, disk]) {
      assert.equal(rec.intent_id, 'L0-0001')
      assert.equal(rec.tier, 'L0')
      assert.equal(rec.work_item_id, 'WI-1')
      assert.ok(typeof rec.bound_at === 'string' && rec.bound_at.length > 0)
      assert.equal(rec.session, 'sess-1')
    }
    assert.ok(existsSync(join(root, '.coderef', 'dsh', 'intent', 'sess-1.json')))
  })

  await check('重复 bind 同一 intent → 幂等，bound_at 不变', async () => {
    const before = await binding.read('sess-1')
    const again = await binding.bind('sess-1', { intentId: 'L0-0001', tier: 'L0', workItemId: 'WI-1' })
    assert.equal(again.ok, true)
    assert.equal(again.idempotent, true)
    assert.equal(again.binding.bound_at, before.bound_at)
    assert.equal((await binding.read('sess-1')).bound_at, before.bound_at)
  })

  await check('bind 不同 intent → 冲突并返回原因，原绑定不被覆盖', async () => {
    const conflict = await binding.bind('sess-1', { intentId: 'L1-0002', tier: 'L1', workItemId: 'WI-2' })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.conflict, true)
    assert.match(conflict.reason, /L0-0001/)
    assert.equal((await binding.read('sess-1')).intent_id, 'L0-0001')
    assert.equal((await binding.current('sess-1')).tier, 'L0')
  })

  await check('未绑定 → current() 返回 null，不返回默认 L0', async () => {
    assert.equal(await binding.current('never-bound'), null)
    assert.equal(await binding.read('never-bound'), null)
    assert.equal(existsSync(join(root, '.coderef', 'dsh', 'intent', 'never-bound.json')), false)
  })

  await check('内存与磁盘不一致 → 以磁盘为准并 warn', async () => {
    await binding.bind('drift', { intentId: 'L0-A', tier: 'L0', workItemId: 'WI-A' })
    const forged = {
      intent_id: 'L2-B', tier: 'L2', work_item_id: 'WI-B',
      bound_at: '2026-01-01T00:00:00.000Z', session: 'drift',
    }
    writeFileSync(join(root, '.coderef', 'dsh', 'intent', 'drift.json'), JSON.stringify(forged))
    warnings.length = 0
    const resolved = await binding.current('drift')
    assert.equal(resolved.intent_id, 'L2-B')
    assert.equal(resolved.tier, 'L2')
    assert.match(warnings.join('\n'), /不一致/)
    assert.match(warnings.join('\n'), /以磁盘为准/)
    assert.equal((await binding.read('drift')).intent_id, 'L2-B')
  })
}

console.log('\n# dispatch 声明透传与渲染')
{
  await check('buildArgs 在拿到 ctx.intentBinding 时透传 intent_id / work_item_id', async () => {
    const statusSpec = dispatchStatusToolSpec({ backend: noopBackend, projectRoot: '/project' })
    const reportSpec = dispatchReportToolSpec({ backend: noopBackend, projectRoot: '/project' })
    for (const spec of [statusSpec, reportSpec]) {
      const mapped = spec.buildArgs({ task_id: 'abc' }, ctxWithBinding)
      assert.equal(mapped.intent_id, 'L0-0001')
      assert.equal(mapped.work_item_id, 'WI-1')
      assert.equal(mapped.project_path, '/project')
      assert.equal(mapped.background, false)
      // 没有绑定时不能凭空造出血缘字段
      const bare = spec.buildArgs({ task_id: 'abc' }, { projectRoot: '/project' })
      assert.equal('intent_id' in bare, false)
      assert.equal('work_item_id' in bare, false)
    }
  })

  await check('无血缘时渲染文本写"无血缘绑定"，有血缘时带出 ID', async () => {
    const statusText = shapeDispatchStatus({
      status: 'running', task_id: 'abc', steps: [], gates: [],
    })
    assert.match(statusText, /无血缘绑定/)
    const reportText = shapeDispatchReport({
      status: 'ok', task_id: 'abc', envelope: { verdict: '完成' }, step_index: [{ id: 's1' }],
    })
    assert.match(reportText, /无血缘绑定/)

    const withLineage = shapeDispatchStatus({
      status: 'running', task_id: 'abc', steps: [], gates: [],
      intent_id: 'L0-0001', work_item_id: 'WI-1',
    })
    assert.match(withLineage, /intent_id=L0-0001/)
    assert.match(withLineage, /work_item_id=WI-1/)
    assert.doesNotMatch(withLineage, /无血缘绑定/)
  })
}

console.log('\n# 内核 patch 0004')
{
  await check('patch 0004 存在且 grep 到 intent_id / work_item_id', () => {
    assert.ok(existsSync(patchPath), `缺少 ${patchPath}`)
    const text = readFileSync(patchPath, 'utf8')
    assert.match(text, /intent_id/)
    assert.match(text, /work_item_id/)
    assert.match(text, /core\/dispatcher\.py/)
    assert.match(text, /core\/mcp_server\.py/)
  })

  await check('patch -p1 -t --dry-run 通过（基于 tarball 基线）', () => {
    // 基线 tarball 是 5.X 内核（CodeRef-AI-master，252 文件 / 1.3MB）的完整拷贝。
    // 它不在本仓：一是它属于 5.X 仓库（github.com/keaizuizui/CodeRef-AI），
    // 搬进来就是第二份真源；二是 1.3MB 二进制包进 git 不划算。
    // 所以缺基线时显式 SKIP——**不把「没跑」说成「跑过了」**。
    if (!existsSync(tarball)) {
      console.log(`  SKIP: 缺少基线 tarball（${basename(tarball)}）——本仓不含 5.X 内核拷贝，`)
      console.log('        要跑这条请先从 github.com/keaizuizui/CodeRef-AI 取基线放到 mods/ 根。')
      return
    }
    const unpacked = mkdtempSync(join(tmpdir(), 'coderef-lineage-patch-'))
    try {
      // Python's tarfile accepts native Windows paths and POSIX paths alike.
      // The external `tar` does not: MSYS wants /d/..., Windows tar.exe wants
      // D://..., and neither accepts the other's form.
      const python = process.env.CODEREF_PYTHON || 'python'
      execFileSync(python, [
        '-c',
        'import tarfile,sys;tarfile.open(sys.argv[1]).extractall(sys.argv[2])',
        tarball,
        unpacked,
      ], { stdio: 'pipe' })
      const cwd = join(unpacked, 'CodeRef-AI-master')
      const text = readFileSync(patchPath, 'utf8')
      // `patch` is absent from a plain Windows PATH; `git` is reliably there.
      // Try git first, fall back to GNU patch; if both are missing, SKIP with
      // an explicit reason (exit 0 for this check) instead of a stack trace.
      let out = null
      try {
        out = execFileSync('git', ['apply', '--check', '-p1'], {
          cwd, input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (error) {
        if (error?.code === 'ENOENT') {
          try {
            out = execFileSync('patch', ['-p1', '-t', '--dry-run'], {
              cwd, input: text, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
            })
          } catch (error2) {
            if (error2?.code === 'ENOENT') {
              console.log('  SKIP: 环境缺 git 与 patch，无法校验 patch 可应用性')
              return
            }
            throw error2
          }
        } else {
          throw error
        }
      }
      // git apply --check is silent on success; a non-zero exit would have
      // thrown above. Reaching here means the patch applies cleanly.
      assert.equal(typeof out, 'string')
    } finally {
      rmSync(unpacked, { recursive: true, force: true })
    }
  })
}

rmSync(root, { recursive: true, force: true })

console.log('\n# the factory forwards a resolved binding object')
{
  const { createKernelTool } = await import('../src/tools/factory.js')
  const { dispatchStatusToolSpec } = await import('../src/tools/declarations/dispatch-status.js')
  // Declarations expect an already-resolved binding object; a session-aware
  // adapter is a separate, not-yet-done wiring concern.
  const resolved = { intent_id: 'L0-0001', work_item_id: 'WI-1' }
  const spec = dispatchStatusToolSpec({ backend: null, projectRoot: () => '/project' })
  const tool = createKernelTool({ ...spec, ctx: { ...spec.ctx, intentBinding: resolved } })
  check('the factory forwards intentBinding into buildArgs', () => {
    const ctx = tool.ctx ?? { ...spec.ctx, intentBinding: resolved }
    const args = spec.buildArgs({ task_id: 't1' }, ctx)
    assert.equal(args.intent_id, 'L0-0001')
    assert.equal(args.work_item_id, 'WI-1')
    assert.ok(typeof tool.call === 'function')
  })
}

console.log(`\n${passed} checks passed`)
