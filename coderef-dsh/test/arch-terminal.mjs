/**
 * 架构画布/诊断的终态与错误透出。
 *
 * 自审里 arch_canvas 4 次都拿 running、arch_audit 只说“内核未说明原因”。
 * 这里锁住：buildArgs 同步 + 绝对路径；running 要带 task_id 和可行动提示；
 * 内核真实 error 必须原样透出。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createKernelTool } from '../src/tools/factory.js'
import { archCanvasToolSpec } from '../src/tools/declarations/arch-canvas.js'
import { archAuditToolSpec } from '../src/tools/declarations/arch-audit.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

const root = mkdtempSync(join(tmpdir(), 'coderef-arch-terminal-'))
const canvasDir = join(root, '.coderef', 'canvas')
const calls = []
const backend = (answer) => ({
  call: async (name, args) => { calls.push({ name, args }); return answer },
})

try {
  console.log('\n# arch canvas')
  {
    const answer = {
      status: 'completed',
      result_path: join(canvasDir, 'arch_canvas.html'),
      message: '架构视图已生成',
      nodes: 3,
      edges: 2,
    }
    const spec = archCanvasToolSpec({ backend: backend(answer), projectRoot: root })
    const tool = createKernelTool(spec).definition
    await check('相对路径按项目根解析，并强制同步（background:false）', async () => {
      const value = await tool.execute({ path: '.', view: 'overview' }, {})
      assert.equal(calls[0].args.project_path, root)
      assert.equal(calls[0].args.background, false)
      assert.match(value.report, /arch_canvas\.html/)
      assert.equal(value.report.includes('HTML 正文'), true)
    })
  }
  {
    const answer = { status: 'running', task_id: 'abc123' }
    const spec = archCanvasToolSpec({ backend: backend(answer), projectRoot: root })
    const tool = createKernelTool(spec).definition
    await check('running 时给出 task_id 和“不要重复调用”的出路', async () => {
      await assert.rejects(
        () => tool.execute({}, {}),
        /status=running，task_id=abc123.*不要重复调用.*coderef_task_status/s,
      )
    })
  }

  console.log('\n# arch audit')
  {
    const spec = archAuditToolSpec({ backend: backend({ ok: true }), projectRoot: root })
    await check('相对路径按项目根解析，并强制同步（background:false）', async () => {
      const mapped = spec.buildArgs({ path: '.' }, { projectRoot: root })
      assert.equal(mapped.project_path, root)
      assert.equal(mapped.background, false)
    })
  }
  {
    const answer = { status: 'running', task_id: 'def456' }
    const spec = archAuditToolSpec({ backend: backend(answer), projectRoot: root })
    const tool = createKernelTool(spec).definition
    await check('running 时透出 status/task_id，不再说“内核未说明原因”', async () => {
      await assert.rejects(
        () => tool.execute({}, {}),
        /status=running，task_id=def456.*coderef_task_status/s,
      )
    })
  }
  {
    const answer = { ok: false, status: 'error', error: '图谱数据库损坏：kg.db is malformed' }
    const spec = archAuditToolSpec({ backend: backend(answer), projectRoot: root })
    const tool = createKernelTool(spec).definition
    await check('内核真实 error 原样透出，可行动', async () => {
      await assert.rejects(
        () => tool.execute({}, {}),
        /图谱数据库损坏：kg\.db is malformed/,
      )
    })
  }
  {
    // 真机复现：14KB 的诊断结果被协议层 spill 成 {note,file_path,chars}，
    // 信封里没有 ok/summary，不读回来就只能报“内核没有给出原因”。
    const spillPath = join(root, 'arch_audit_spill.json')
    writeFileSync(spillPath, JSON.stringify({
      project_path: root,
      tool: 'coderef_arch_audit',
      ok: true,
      summary: { health: 0.0, health_label: '堪忧', cycles: 1, god_modules: 0, layer_violations: 0, large_modules: 0 },
      graph_stats: { has_kg: true, nodes: 10, calls_edges: 7, modules_in_call_graph: 4, modules_total: 4 },
      cycles: [['a', 'b']],
      god_modules: [],
      layer_violations: [],
      large_modules: [],
    }), 'utf8')
    const envelope = { note: '结果较大，已落盘（避免 MCP 转义膨胀）。请用 Read 读取文件内容。', file_path: spillPath, chars: 14087 }
    const spec = archAuditToolSpec({ backend: backend(envelope), projectRoot: root })
    const tool = createKernelTool(spec).definition
    await check('spill 信封解包后照常给结论，不再说“无法说明未执行原因”', async () => {
      const value = await tool.execute({}, {})
      assert.match(value.report, /架构健康度 0 \/ 10（堪忧）/)
      assert.match(value.report, /依据：7 条调用边/)
      assert.doesNotMatch(value.report, /无法说明未执行原因/)
    })
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
