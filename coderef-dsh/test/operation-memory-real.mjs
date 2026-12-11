/**
 * coderef_operation_memory —— 真内核行为测试（阶段十五 S2）。
 *
 * 只新建本文件；字段名先从内核源码核实，再用真调用返回的字段断言。
 *
 * 源码核实（文件:行号）：
 *   mods/coderef-ai/core/handlers_engine.py:78-123
 *     _operation_memory 按 action 分派，并写入 tool / project_path
 *   mods/coderef-ai/core/dream_memory.py:263-324
 *     recover 成功返回 status/tool/source/project_path/last_sync/llm_available/
 *     env_tools[{name,path,location,note}]/resources/side_dirs/notes/decisions/
 *     conventions/pitfalls/pending_items/pending_counts/procedure_card/
 *     procedure_hint/hint
 *   mods/coderef-ai/core/dream_memory.py:266-271
 *     limit<1 → {status:'error', message:'limit 必须大于 0', tool:'recover'}
 *     （handler 在 :121 把 tool 覆盖为 coderef_operation_memory）
 *   mods/coderef-ai/core/mcp_server.py:594-598
 *     recover 属 MERGE_SYNC_ACTIONS，保持同步，不返回 task_id
 *   mods/coderef-ai/core/mcp_server.py:997-1005
 *     重工具首次调用注入 context.memory_digest{available,items[{kind,text}],...}
 *   mods/coderef-dsh/src/memory/digest.js:35-47
 *     生产渲染器 format() 把 context.memory_digest.items 渲染成人话
 *
 * 注意：插件侧没有 operation_memory 的生产声明
 * （src/tools/registry.js:74-125 的 KERNEL_TOOL_SPECS 未注册它）。
 * 因此本文件用 createKernelTool（src/tools/factory.js:78,163,191-229）就地声明
 * 一个 spec：assert/render 只使用上面核过的真字段，喂进去的是真内核返回，
 * 不是 canned object；生产消费者 createMemoryDigest 也一并用真内核验证。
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
import { createMemoryDigest } from '../src/memory/digest.js'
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

/** 就地声明：字段全部来自上面核过的内核源码，assert/render 都是真函数。 */
function operationMemorySpec({ backend, projectRoot, args, seen }) {
  return {
    name: 'coderef_operation_memory',
    description: '一次调用恢复操作记忆（环境事实 + 梦笔记）',
    parameters: { type: 'object', properties: {}, additionalProperties: true },
    kernelTool: 'coderef_operation_memory',
    timeoutMs: 60_000,
    ctx: { backend, projectRoot },
    buildArgs: () => args,
    assert: result => {
      seen.push(result)   // 留下真内核返回，供测试断言真字段
      if (result === null || typeof result !== 'object') {
        return { ok: false, reason: 'operation_memory 返回不是结构化对象' }
      }
      if (result.status !== 'ok') {
        return { ok: false, reason: String(result.message ?? '内核报告 operation_memory 失败') }
      }
      if (!Array.isArray(result.env_tools)) {
        return { ok: false, reason: 'recover 未返回 env_tools，不可当作「没有环境事实」' }
      }
      if (result.resources === null || typeof result.resources !== 'object') {
        return { ok: false, reason: 'recover 未返回 resources 统计' }
      }
      if (result.tool !== 'coderef_operation_memory') {
        return { ok: false, reason: '返回体 tool 字段与调用工具不一致' }
      }
      return { ok: true, summary: `恢复 ${result.env_tools.length} 项环境事实` }
    },
    render: result => [{
      type: 'text',
      text: [
        `[操作记忆] 环境事实（${result.env_tools.length} 项，确定性扫描）`,
        ...result.env_tools.map(t => `- ${t.name}：${t.path}`),
        `提示：${result.hint ?? ''}`,
      ].join('\n'),
    }],
  }
}

const backend = createBackend({
  command: python,
  args: ['-m', 'core.mcp_server'],
  cwd: home,
  env: { CODEREF_TOOL_PROFILE: 'lite', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  timeoutMs: 60_000,
})

async function main() {
  console.log('\n# coderef_operation_memory 真内核测试')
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

  const root = mkdtempSync(join(tmpdir(), 'coderef-operation-memory-real-'))

  // 1. 生产消费者 createMemoryDigest：走真内核 recover，渲染成人话
  //    必须是本进程首个带路径的重工具调用，才会拿到 context.memory_digest。
  const digestText = await createMemoryDigest({ backend, projectRoot: () => root, ttlMs: 0 })()
  await check('生产 createMemoryDigest 用真内核 recover 渲染出人话环境事实', () => {
    assert.equal(typeof digestText, 'string')
    assert.ok(digestText.length > 0, '真内核应给出环境事实，不能静默为空')
    assert.match(digestText, /^\[记忆\] 环境事实（确定性扫描，非模型推断）/)
    const lines = digestText.split('\n').filter(l => l.startsWith('- '))
    assert.ok(lines.length > 0, '至少一条可引用的环境事实')
    assert.ok(lines.every(l => l.length > 4))
  })

  // 2. 就地声明的 assert + render：喂真内核返回，断言真字段并渲染成人话
  const seen = []
  const spec = operationMemorySpec({
    backend,
    projectRoot: () => root,
    args: { action: 'recover', project_path: root, limit: 8 },
    seen,
  })
  const outcome = await createKernelTool(spec).call({})
  await check('真内核 recover 返回 env_tools/resources/tool，声明渲染成人话', () => {
    assert.equal(outcome.isError, false)
    assert.match(outcome.summary, /恢复 \d+ 项环境事实/)

    const raw = seen[0]
    assert.equal(raw.status, 'ok')
    assert.equal(raw.source, 'dream')
    assert.equal(raw.tool, 'coderef_operation_memory')
    assert.equal(raw.project_path, root)
    assert.equal(typeof raw.last_sync, 'string')
    assert.ok(Array.isArray(raw.env_tools))
    assert.ok(raw.env_tools.length > 0)
    assert.equal(typeof raw.env_tools[0].name, 'string')
    assert.equal(typeof raw.env_tools[0].path, 'string')
    assert.equal(raw.resources.env_tool, raw.env_tools.length)
    assert.ok(Array.isArray(raw.notes))
    assert.ok(Array.isArray(raw.decisions))
    assert.ok(Array.isArray(raw.pending_items))
    assert.equal(typeof raw.pending_counts.decision, 'number')

    const blocks = outcome.content
    assert.equal(blocks[0].type, 'text')
    const text = blocks.map(b => b.text).join('\n')
    assert.match(text, /^\[操作记忆\] 环境事实/)
    assert.ok(text.includes(raw.env_tools[0].name))
    assert.ok(text.includes(raw.env_tools[0].path))
    assert.equal(text.startsWith('{'), false)
  })

  // 3. 真内核失败路径：limit=0 → assert 拒绝，不渲染正面结论
  const badSeen = []
  const badSpec = operationMemorySpec({
    backend,
    projectRoot: () => root,
    args: { action: 'recover', project_path: root, limit: 0 },
    seen: badSeen,
  })
  const badOutcome = await createKernelTool(badSpec).call({})
  await check('真内核 limit=0 报错时不输出"环境事实"正面结论', () => {
    assert.equal(badOutcome.isError, true)
    const bad = badSeen[0]
    assert.equal(bad.status, 'error')
    assert.equal(bad.tool, 'coderef_operation_memory')
    assert.equal(bad.message, 'limit 必须大于 0')
    const text = badOutcome.content.map(b => b.text).join('\n')
    assert.match(text, /未通过内容断言/)
    assert.match(text, /limit 必须大于 0/)
    assert.doesNotMatch(text, /\[操作记忆\] 环境事实/)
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
