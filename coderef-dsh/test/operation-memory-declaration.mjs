/**
 * coderef_operation_memory —— 生产声明测试（阶段十六 T2）。
 *
 * 与 S2 的 operation-memory-real.mjs 不同：本文件不就地声明 spec，而是从
 * registry.js 的 KERNEL_TOOL_SPECS 取出生产声明，经 createKernelTool 的
 * .call() 走「参数映射 → 真内核 → 内容断言 → 渲染」整条生产路径。
 *
 * 字段来源（文件:行号，先核再写，不用替身字段）：
 *   mods/coderef-ai/core/handlers_engine.py:78-123
 *     _operation_memory 按 action 分派；:121 把 tool 覆盖为
 *     'coderef_operation_memory'，:122 写入 project_path。
 *   mods/coderef-ai/core/dream_memory.py:263-324
 *     recover 成功 :302-324 → status/tool/source/project_path/last_sync/
 *       llm_available/env_tools[{name,path,location,note}]/resources/
 *       side_dirs/notes/decisions/conventions/pitfalls/pending_items/
 *       pending_counts/procedure_card/procedure_hint/hint。
 *     recover 失败 :266-271 → {status:'error', message:'limit 必须大于 0',
 *       tool:'recover'}；handler 在 :121 覆盖 tool。
 *   mods/coderef-ai/core/dream_memory.py:20-21,107-108
 *     RESOURCE_TYPES（含 env_tool）与 _resource_counts 的计数结构。
 *   mods/coderef-dsh/src/memory/digest.js:35-47
 *     生产消费者 format()：零 items 返回 ''，不给「环境事实」正面结论。
 *   mods/coderef-dsh/src/tools/declarations/operation-memory.js
 *     生产声明：ctx 传入 backend/projectRoot（scan-list 的坑）、
 *     assert 拒绝空 env_tools、render 只用核过的真字段。
 *   mods/coderef-dsh/src/tools/factory.js:78,163,191-229
 *     四道闸调用链。
 *
 * 环境不满足时输出明确 SKIP + 原因并 exit 0，绝不报 PASS。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createKernelTool } from '../src/tools/factory.js'
import { KERNEL_TOOL_SPECS } from '../src/tools/registry.js'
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
  console.log('\n# coderef_operation_memory 生产声明测试（阶段十六 T2）')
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

  const root = mkdtempSync(join(tmpdir(), 'coderef-operation-memory-declaration-'))

  // Recording backend：只转发给真内核，并按 :call 留下真返回供字段核对。
  // 它不是替身——所有数据都来自真内核，仅作观察。
  const seen = []
  const recordingBackend = {
    call: async (name, args, options) => {
      const result = await backend.call(name, args, options)
      if (name === 'coderef_operation_memory') seen.push({ args, result })
      return result
    },
  }

  // 从 registry 取生产声明——验证「注册了」是真的，而且只有一份。
  const specs = KERNEL_TOOL_SPECS.map(build => build({
    backend: recordingBackend, projectRoot: () => root, timeoutMs: 60_000,
  }))
  const matches = specs.filter(s => s.name === 'coderef_operation_memory')
  const spec = matches[0]

  await check('KERNEL_TOOL_SPECS 注册了唯一一份 coderef_operation_memory 生产声明', () => {
    assert.equal(matches.length, 1)
    assert.equal(spec.kernelTool, 'coderef_operation_memory')
    assert.ok(spec.ctx && typeof spec.ctx.backend?.call === 'function', 'spec.ctx 必须接住 backend（scan-list 的坑）')
    assert.equal(typeof spec.buildArgs, 'function')
    assert.equal(typeof spec.assert, 'function')
    assert.equal(typeof spec.render, 'function')
  })

  // 生产路径：createKernelTool(spec).call() —— 真内核 → assert → render。
  const { call } = createKernelTool(spec)
  const outcome = await call({ limit: 8 })

  await check('生产 .call() 真内核 recover 渲染成人话（字段取自真返回）', () => {
    assert.equal(outcome.isError, false)
    assert.match(outcome.summary, /恢复 \d+ 项环境事实/)
    assert.equal(seen.length, 1)

    const { args, result: raw } = seen[0]
    assert.equal(args.action, 'recover')
    assert.equal(args.limit, 8)
    assert.equal(args.project_path, root)

    // 真内核字段（dream_memory.py:302-324 / handlers_engine.py:121-122）
    assert.equal(raw.status, 'ok')
    assert.equal(raw.tool, 'coderef_operation_memory')
    assert.equal(raw.source, 'dream')
    assert.equal(raw.project_path, root)
    assert.equal(typeof raw.last_sync, 'string')
    assert.equal(typeof raw.llm_available, 'boolean')
    assert.ok(Array.isArray(raw.env_tools))
    assert.ok(raw.env_tools.length > 0)
    for (const t of raw.env_tools) {
      assert.equal(typeof t.name, 'string')
      assert.equal(typeof t.path, 'string')
      assert.equal(typeof t.location, 'string')
    }
    assert.ok(raw.resources && typeof raw.resources === 'object')
    assert.equal(typeof raw.resources.env_tool, 'number')
    assert.equal(typeof raw.pending_counts.decision, 'number')
    assert.equal(typeof raw.hint, 'string')
    assert.equal(typeof raw.procedure_hint, 'string')

    const blocks = outcome.content
    assert.ok(Array.isArray(blocks))
    assert.equal(blocks[0].type, 'text')
    const text = blocks.map(b => b.text).join('\n')
    assert.match(text, /^\[操作记忆\] 环境事实（\d+ 项，确定性扫描）/)
    assert.equal(text.startsWith('{'), false)
    assert.ok(text.includes(raw.env_tools[0].name))
    assert.ok(text.includes(raw.env_tools[0].path))
    assert.ok(text.includes('提示：'))
  })

  // CodeRabbit review: recover also returns project memory (notes/decisions/
  // conventions/pitfalls, dream_memory.py:312-315). The renderer must surface
  // them — otherwise the tool claims to restore memory but hides it from the model.
  await check('真内核空项目 recover → 四类记忆为空，渲染器不编造段落', () => {
    const raw = seen[0].result
    const text = outcome.content.map(b => b.text).join('\n')
    for (const field of ['decisions', 'conventions', 'pitfalls', 'notes']) {
      assert.ok(Array.isArray(raw[field]), `${field} 应是真内核返回的数组`)
      assert.equal(raw[field].length, 0, '临时空项目不应有记忆')
    }
    for (const label of ['项目决策', '约定', '已知陷阱', '笔记']) {
      assert.equal(text.includes(`- ${label}（`), false, `空记忆不应渲染 ${label} 段落`)
    }
  })

  // 非空记忆的渲染分支用合成边界输入验证（非内核返回——空项目无法稳定产生真实记忆）。
  // S2 教训：合成输入只测降级/渲染分支，不冒充"真内核能力已验证"。
  await check('非空记忆的渲染分支（合成边界输入，非内核返回）', () => {
    const spec = KERNEL_TOOL_SPECS.map(build => build({
      backend, projectRoot: () => root,
    })).find(s => s.name === 'coderef_operation_memory')
    const sample = {
      env_tools: [{ name: 'git', path: '/usr/bin/git', location: 'env', note: '' }],
      resources: { env_tool: 1 },
      hint: '提示',
      decisions: [{ summary: '采用五阶段机', id: 'd1' }],
      conventions: [{ summary: '注释与代码对齐', id: 'c1' }],
      pitfalls: [{ summary: '替身测试掩盖字段错配', id: 'p1' }],
      notes: [{ summary: '某次审计结论', id: 'n1' }],
    }
    const text = spec.render(sample).map(b => b.text).join('\n')
    for (const [label, summary] of [
      ['项目决策', '采用五阶段机'],
      ['约定', '注释与代码对齐'],
      ['已知陷阱', '替身测试掩盖字段错配'],
      ['笔记', '某次审计结论'],
    ]) {
      assert.ok(text.includes(`- ${label}（1 项）`), `${label} 段落未渲染`)
      assert.ok(text.includes(summary), `${label} 的 summary 未渲染`)
    }
  })

  // 失败降级：真内核 limit=0 报错 → 生产 assert 拒绝 → 不给正面结论。
  seen.length = 0
  const badOutcome = await call({ limit: 0 })
  await check('生产 .call() 真内核 limit=0 失败时不输出「环境事实」正面结论', () => {
    assert.equal(badOutcome.isError, true)
    assert.equal(seen.length, 1)
    const raw = seen[0].result
    assert.equal(raw.status, 'error')
    assert.equal(raw.tool, 'coderef_operation_memory')
    assert.equal(raw.message, 'limit 必须大于 0')
    const text = badOutcome.content.map(b => b.text).join('\n')
    assert.match(text, /未通过内容断言/)
    assert.match(text, /limit 必须大于 0/)
    assert.doesNotMatch(text, /\[操作记忆\] 环境事实/)
  })

  // 零数据降级：合成空 env_tools（明确标注非内核返回，只验 assert 的降级分支）。
  await check('零 env_tools 被生产 assert 拒绝（合成边界输入，非内核返回）', () => {
    const verdict = spec.assert({
      status: 'ok', tool: 'coderef_operation_memory', source: 'dream',
      env_tools: [], resources: { env_tool: 0 }, hint: '',
    })
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /0 项环境事实/)
    assert.match(verdict.reason, /不可当作「环境事实」正面结论/)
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
