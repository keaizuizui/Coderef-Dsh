/**
 * 架构画布/诊断的终态与错误透出。
 *
 * 自审里 arch_canvas 4 次都拿 running、arch_audit 只说“内核未说明原因”。
 * 这里锁住：buildArgs 同步 + 绝对路径；running 要带 task_id 和可行动提示；
 * 内核真实 error 必须原样透出。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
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
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
