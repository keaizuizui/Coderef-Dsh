/**
 * coderef_scan_list —— 真内核行为测试（阶段十五 S2）。
 *
 * 只新建本文件；字段名先从内核源码核实，再用真调用返回的字段断言。
 *
 * 源码核实（文件:行号）：
 *   mods/coderef-ai/core/handlers_misc.py:196-203
 *     _scan_list() 返回 {status:'completed', tool:'coderef_scan_list',
 *     dimensions: Pipe.list_single_tools()}
 *   mods/coderef-ai/core/pipeline_runner.py:828-830  → tool_registry.list_single_tools
 *   mods/coderef-ai/core/tool_registry.py:16-29,38-41
 *     SINGLE_TOOLS 的 11 个短名；list_single_tools() 产出 [{name,label}, ...]
 *   mods/coderef-ai/core/mcp_server.py:1028-1031
 *     scan_list 给了 project_path 就必须有效；相对路径由
 *   mods/coderef-ai/core/handlers_arch.py:731-749 的 _validate_project_path 拒绝
 *   mods/coderef-dsh/src/tools/declarations/scan-list.js:16-32
 *     生产声明 scanListToolSpec：assert(33-45) + render(46-49)
 *   mods/coderef-dsh/src/tools/factory.js:78,163,191-229 声明调用链
 *
 * 本轮实测发现（不在本任务修改范围，记录备查）：scanListToolSpec 接收了
 * backend 却没有写进 spec（scan-list.js:16-32 无 ctx/backend），因此
 * createKernelTool(spec).call() 实测返回「内核不可用（没有可用的 backend）」。
 * 本文件按要求只新建测试，不改实现；故直接把真内核返回喂给生产声明的
 * assert/render 验证其行为，失败路径用生产 assert + 真内核拒绝共同验证。
 *
 * 环境不满足时输出明确 SKIP + 原因并 exit 0，绝不报 PASS。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { scanListToolSpec, SCAN_DIMENSIONS } from '../src/tools/declarations/scan-list.js'
import { kernelPythonHint, resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const resolvedPython = resolveKernelPython({ repoRoot })
const python = resolvedPython.python
const home = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')

function skip(reason) {
  console.log(`\nskipped: ${reason}`)
  console.log('（未执行测试，未报 PASS）')
  process.exit(0)
}

if (!python) {
  skip(`${kernelPythonHint(resolvedPython)}`)
}
if (!existsSync(join(home, 'core', 'mcp_server.py'))) {
  skip(`未找到内核 checkout ${home}；可设置 CODEREF_HOME 指定（kernel not installed）`)
}

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const backend = createBackend({
  command: python,
  args: ['-m', 'core.mcp_server'],
  cwd: home,
  env: { CODEREF_TOOL_PROFILE: 'lite', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  timeoutMs: 60_000,
})

async function main() {
  console.log('\n# coderef_scan_list 真内核测试')
  const started = await backend.start()
  if (!started) {
    const reason = backend.error || '未知原因'
    backend.close()
    skip(`真内核启动失败：${reason}（不是 PASS）`)
  }

  const version = await backend.call('coderef_version', {})
  assert.equal(version.status, 'completed')
  // 只验格式，不绑死大版本：5.x→6.x 升版时这条断言不该变红。
  // 真正要确认的是「内核真的启动了」——那由上一行的 status 和日志保证。
  assert.match(version.version, /^\d+\.\d+\.\d+/)
  console.log(`[REAL KERNEL] STARTED available=${backend.available} version=${version.version} python=${python}`)
  console.log(`[REAL KERNEL] HOME=${home}`)

  const root = mkdtempSync(join(tmpdir(), 'coderef-scan-list-real-'))
  const spec = scanListToolSpec({ backend, projectRoot: () => root, timeoutMs: 60_000 })

  // 1. 真内核返回 → 生产声明 assert + render 渲染成人话
  const raw = await backend.call('coderef_scan_list', { project_path: root }, { timeoutMs: 60_000 })
  await check('真内核 scan_list 返回 dimensions[{name,label}]，声明渲染成人话', () => {
    assert.equal(raw.status, 'completed')
    assert.equal(raw.tool, 'coderef_scan_list')
    assert.ok(Array.isArray(raw.dimensions))
    assert.equal(raw.dimensions.length, SCAN_DIMENSIONS.length)
    for (const item of raw.dimensions) {
      assert.equal(typeof item.name, 'string')
      assert.equal(typeof item.label, 'string')
      assert.ok(item.name.length > 0)
      assert.ok(item.label.length > 0)
    }
    assert.deepEqual(raw.dimensions.map(d => d.name), [...SCAN_DIMENSIONS])

    const verdict = spec.assert(raw)
    assert.deepEqual(verdict, { ok: true, summary: `列出 ${SCAN_DIMENSIONS.length} 个审计维度` })

    const blocks = spec.render(raw)
    assert.ok(Array.isArray(blocks))
    assert.equal(blocks[0].type, 'text')
    const text = blocks.map(b => b.text).join('\n')
    assert.match(text, /可用审计维度（\d+ 个）/)
    assert.equal(text.startsWith('['), false)   // 不是裸 JSON 数组
    for (const name of SCAN_DIMENSIONS) {
      assert.ok(text.includes(name), `渲染结果缺少维度 ${name}`)
    }
  })

  // 2. 真内核失败路径：相对路径被 mcp_server.py:1028-1031 / handlers_arch.py:731-749 拒绝
  let kernelRejection = ''
  try {
    await backend.call('coderef_scan_list', { project_path: '.' }, { timeoutMs: 30_000 })
  } catch (error) {
    kernelRejection = String(error?.message ?? error)
    console.log('SKIP：相对路径被内核拒绝是预期异常，错误文本已记入 kernelRejection 并由下方断言判红（非吞异常）')
  }
  await check('真内核拒绝相对路径；生产 assert 对错误返回不给正面结论', () => {
    assert.match(kernelRejection, /绝对路径/)
    // 合成错误输入（仅验证生产 assert 的降级分支，绝不冒充内核返回）
    const verdict = spec.assert({ status: 'error', tool: 'coderef_scan_list', error: kernelRejection })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /绝对路径/)
  })

  // 3. 空 dimensions（合成边界输入，绝不冒充内核返回）→ assert 拒绝
  await check('空维度清单被 assert 拒绝（合成边界输入，非内核返回）', () => {
    const verdict = spec.assert({ status: 'completed', tool: 'coderef_scan_list', dimensions: [] })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /未返回任何维度/)
    assert.match(verdict.reason, /不可当作「没有可审计维度」/)
  })

  console.log(`\nPASS: ${passed} checks passed (real kernel ${version.version})`)
}

try {
  await main()
} catch (error) {
  console.error(`\nFAIL: ${String(error?.stack ?? error)}`)
  process.exitCode = 1
} finally {
  backend.close()
}
