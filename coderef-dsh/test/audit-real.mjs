/**
 * coderef_audit —— 真内核行为测试（阶段十五 S2）。
 *
 * 本文件只测试，不改任何实现。所有字段名先从内核源码核实，再用真调用返回的
 * 字段断言；没有替身对象、没有假 backend、没有先猜字段再验证。
 *
 * 源码核实（文件:行号）：
 *   mods/coderef-ai/core/mcp_server.py:1049-1092
 *     coderef_audit 成功返回：status / tool / project_path / report /
 *     report_path / dashboard_path / strategy / evidence / summary / errors /
 *     envelope；其中 summary={total_files,total_lines,findings,high,medium,low,elapsed}
 *   mods/coderef-ai/core/mcp_server.py:1051-1055
 *     非法 strategy 返回结构化错误：status / tool / error / field / allowed
 *   mods/coderef-dsh/src/tools/audit.js:37-65   auditToolSpec（assert+render 入口）
 *   mods/coderef-dsh/src/tools/audit.js:79-95   assertAuditResult 只认
 *     report / file_path / 明确的 error；静默空壳必须被拒
 *   mods/coderef-dsh/src/tools/audit.js:103-122 shape() 渲染成人话
 *   mods/coderef-dsh/src/tools/factory.js:78,163,191-229 声明调用链
 *
 * 环境不满足时输出顶格 skipped: + 原因并以非零退出，绝不报 PASS。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createBackend } from '../src/backend/client.js'
import { createKernelTool } from '../src/tools/factory.js'
import { auditToolSpec, assertAuditResult } from '../src/tools/audit.js'
import { kernelPythonHint, resolveKernelPython } from './helpers/kernel-python.mjs'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

const resolvedPython = resolveKernelPython({ repoRoot })
const python = resolvedPython.python
const home = process.env.CODEREF_HOME ?? join(repoRoot, 'mods', 'coderef-ai')

function skip(reason) {
  console.log(`\nskipped: ${reason}`)
  console.log('（未执行测试，未报 PASS；降级计入非零退出）')
  process.exit(1)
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
  console.log('\n# coderef_audit 真内核测试')
  const started = await backend.start()
  if (!started) {
    const reason = backend.error || '未知原因'
    backend.close()
    skip(`真内核启动失败：${reason}（不是 PASS）`)
  }

  // 真内核已启动的明确证据：握手成功 + 真版本探针，二者都断言后才继续。
  const version = await backend.call('coderef_version', {})
  assert.equal(version.status, 'completed')
  // 只验格式，不绑死大版本：5.x→6.x 升版时这条断言不该变红。
  // 真正要确认的是「内核真的启动了」——那由上一行的 status 和日志保证。
  assert.match(version.version, /^\d+\.\d+\.\d+/)
  console.log(`[REAL KERNEL] STARTED available=${backend.available} version=${version.version} python=${python}`)
  console.log(`[REAL KERNEL] HOME=${home}`)

  const root = mkdtempSync(join(tmpdir(), 'coderef-audit-real-'))
  writeFileSync(join(root, 'app.js'), [
    'export function run(x) {',
    '  if (!x) throw new Error("missing")',
    '  return x',
    '}',
    '// TODO: replace this',
  ].join('\n'), 'utf8')

  // 生产声明：真 assert + 真 render，不是替身。
  const spec = auditToolSpec({ backend, projectRoot: () => root, timeoutMs: 240_000 })

  // 1. 真内核成功返回 → 生产声明 assert + render 渲染成人话
  const raw = await backend.call('coderef_audit', { project_path: root, background: false }, { timeoutMs: 240_000 })
  await check('真内核 audit 返回 report/summary/evidence/envelope，声明渲染成人话', () => {
    // 断言只使用上面核过的、真返回里实际存在的字段。
    assert.equal(typeof raw, 'object')
    assert.equal(raw.status, 'completed')
    assert.equal(raw.tool, 'coderef_audit')
    assert.equal(typeof raw.report, 'string')
    assert.ok(raw.report.length > 20, '真报告不应为空')
    assert.equal(typeof raw.summary, 'object')
    assert.equal(typeof raw.summary.findings, 'number')
    assert.equal(typeof raw.summary.total_files, 'number')
    assert.equal(typeof raw.evidence, 'object')
    assert.equal(typeof raw.envelope, 'object')
    assert.ok(Array.isArray(raw.errors))

    const verdict = spec.assert(raw)
    assert.equal(verdict.ok, true)
    assert.match(verdict.summary, /审计完成，已返回报告/)

    const blocks = spec.render(raw)
    assert.ok(Array.isArray(blocks))
    assert.equal(blocks[0].type, 'text')
    const text = blocks.map(b => b.text).join('\n')
    // 默认是聚合摘要：计数 + 路径 + 分页方法，不把 970K 报告正文整段塞进上下文。
    assert.match(text, new RegExp(`共 ${raw.summary.findings} 条发现`))
    // 首行必须带「可行动 / 已知误报」拆分；两个数都是真数，不是占位符。
    assert.match(text, new RegExp(
      `共 ${raw.summary.findings} 条发现（可行动 \\d+ \\+ 已知误报 \\d+）。`))
    assert.match(text, /按严重级别/)
    assert.match(text, /报告：/)
    assert.match(text, /明细：/)
    assert.match(text, /detail/)
    assert.ok(text.length > 20)
    assert.equal(text.startsWith('{'), false)
    assert.notEqual(text, raw.report, '默认不返回报告正文')
  })

  // 1b. 明细分页：用同一份审计产物，按页读，不再让模型自己解析 970K JSON。
  await check('detail=findings 按页读明细，且不重扫（strategy=no_change）', () => {
    const ctx = { backend, projectRoot: root }
    assert.equal(spec.buildArgs({ detail: 'findings' }, ctx).strategy, 'no_change')
    assert.equal(spec.buildArgs({ detail: 'findings' }, ctx).background, false)
    const text = spec.render(raw, { detail: 'findings', page_size: 5 }).map(b => b.text).join('\n')
    assert.match(text, /\[审计明细\]/)
    assert.match(text, /第 1\/\d+ 页/)
    assert.doesNotMatch(text, /审计报告/, '明细分页不夹带整份报告')
  })

  // 1c. 真内核 blocked：项目已安装记忆契约但本会话未 recover（G-E）。
  // 这是 issue C2 的原始触发条件：内核没有产出报告，插件必须原样说出原因，
  // 不能渲染成「结果较大已落盘」。
  const gateRoot = mkdtempSync(join(tmpdir(), 'coderef-audit-gate-'))
  writeFileSync(join(gateRoot, 'app.js'), 'export function run(x) { return x }\n', 'utf8')
  writeFileSync(join(gateRoot, 'AGENTS.md'), [
    '<!-- CODEREF-MEMORY-RULE:START version=1 -->',
    '## CodeRef 记忆契约（测试夹具）',
    '<!-- CODEREF-MEMORY-RULE:END -->',
  ].join('\n'), 'utf8')
  const gateBackend = createBackend({
    command: python,
    args: ['-m', 'core.mcp_server'],
    cwd: home,
    env: { CODEREF_TOOL_PROFILE: 'lite', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    timeoutMs: 60_000,
  })
  let blocked
  try {
    if (!await gateBackend.start()) throw new Error(gateBackend.error || 'blocked-path kernel did not start')
    blocked = await gateBackend.call(
      'coderef_audit', { project_path: gateRoot, background: false }, { timeoutMs: 60_000 })
  } finally {
    gateBackend.close()
  }

  await check('真内核 blocked（G-E）被识别，原因与 consumer 动作原样透传', () => {
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.tool, 'coderef_audit')
    assert.equal(blocked.gate, 'G-E')
    assert.ok(Array.isArray(blocked.envelope.blocked_by), 'blocked_by 必须是数组')
    const human = blocked.envelope.blocked_by[0].human
    assert.match(human, /coderef_operation_memory\(action=recover\)/)

    const verdict = spec.assert(blocked)
    assert.equal(verdict.ok, false)          // 内核拒绝执行 ≠ 审计完成
    assert.match(verdict.reason, /status=blocked/)
    assert.match(verdict.reason, /G-E/)
    assert.ok(verdict.reason.includes(human), 'reason 保留内核 blocked_by[].human')
    assert.match(verdict.reason, /先执行 coderef_operation_memory\(action=recover\)/)
    assert.doesNotMatch(verdict.reason, /既无 report 也无 file_path/)
  })

  await check('真内核 blocked 渲染成「本次无报告，不可评」，不报成结果较大', () => {
    const text = spec.render(blocked).map(b => b.text).join('\n')
    assert.match(text, /本次无报告，不可评/)
    assert.match(text, /未执行/)
    assert.ok(text.includes(blocked.envelope.blocked_by[0].human), '渲染保留内核原因')
    assert.doesNotMatch(text, /结果较大/)
    assert.doesNotMatch(text, /请用 read/)
    assert.doesNotMatch(text, /已落盘/)
  })

  await check('反例：真内核成功审计不被误判成 blocked', () => {
    const verdict = spec.assert(raw)
    assert.equal(verdict.ok, true)
    assert.doesNotMatch(spec.render(raw).map(b => b.text).join('\n'), /status=blocked|本次无报告/)
  })

  // 2. 真内核失败返回（非法 strategy，mcp_server.py:1051-1055）→ 如实降级，不输出报告.
  // Use a FRESH kernel process: reusing the one that just ran a full audit
  // intermittently blocks >60s on the next tools/call (same-process kernel
  // state), while a new process answers in ~2ms. Keep the error path isolated.
  const badBackend = createBackend({
    command: python,
    args: ['-m', 'core.mcp_server'],
    cwd: home,
    env: { CODEREF_TOOL_PROFILE: 'lite', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    timeoutMs: 60_000,
  })
  let bad
  try {
    if (!await badBackend.start()) throw new Error(badBackend.error || 'failure-path kernel did not start')
    bad = await badBackend.call('coderef_audit', { project_path: root, strategy: 'BOGUS' }, { timeoutMs: 60_000 })
  } finally {
    badBackend.close()
  }
  await check('真内核明确报错时不渲染正面结论，只说审计失败', () => {
    assert.equal(bad.status, 'error')
    assert.equal(bad.tool, 'coderef_audit')
    assert.equal(bad.field, 'strategy')
    assert.equal(typeof bad.error, 'string')
    assert.ok(Array.isArray(bad.allowed))

    const verdict = spec.assert(bad)
    assert.equal(verdict.ok, false)         // 内核明确失败 ≠ 工具成功
    assert.match(verdict.reason, /内核返回错误：/)
    assert.ok(verdict.reason.includes(bad.error), 'reason 保留内核原文')
    const text = spec.render(bad).map(b => b.text).join('\n')
    assert.match(text, /审计失败/)
    assert.ok(text.includes(bad.error))
    assert.doesNotMatch(text, /审计报告/)
  })

  // 3. 静默空壳（合成的边界输入，绝不冒充内核返回）→ assert 拒绝，不产出正面结论
  await check('静默空壳被 assert 拒绝（合成边界输入，非内核返回）', () => {
    const silentEmpty = { status: 'completed', tool: 'coderef_audit' }
    const verdict = assertAuditResult(silentEmpty)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /既无 report 也无 file_path/)
    // assert 不通过时工厂直接返回失败，不会进入 render（factory.js:208-213）。
    // 这里只验证断言本身；真内核的失败降级已在第 2 条用真实返回覆盖。
    const { call } = createKernelTool(spec)
    assert.equal(typeof call, 'function')
  })

  // 4. strategy 透传：默认 auto（有基线即增量），显式值原样传到内核
  await check('buildArgs 默认 strategy=auto，显式值原样透传', () => {
    const ctx = { backend, projectRoot: root }
    assert.equal(spec.buildArgs({}, ctx).strategy, 'auto')
    assert.equal(spec.buildArgs({ strategy: 'no_change' }, ctx).strategy, 'no_change')
    assert.equal(spec.buildArgs({ strategy: 'full' }, ctx).strategy, 'full')
    // 空串/非字符串不算显式指定，退回 auto（不让调用方把取舍交给 undefined）
    assert.equal(spec.buildArgs({ strategy: '' }, ctx).strategy, 'auto')
    assert.equal(spec.buildArgs({ strategy: 123 }, ctx).strategy, 'auto')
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
