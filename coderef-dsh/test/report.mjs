/**
 * `coderef_report` 声明测试：只证明三件事——
 *   1. 参数与 manifest 对齐、坏路径在 buildArgs 就被拦住；
 *   2. 正常回答渲染成人话（路径 + 文件清单 + 降级标记），内核 envelope 不进上下文；
 *   3. 零产物 / running 不会被当成"报告已完成"，零数据写"不可评"。
 *
 * 零新依赖：node 内置 + 假 backend。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createKernelTool } from '../src/tools/factory.js'
import {
  assertReport,
  createReportToolDefinition,
  reportToolSpec,
  shapeReport,
} from '../src/tools/declarations/report.js'

const root = mkdtempSync(join(tmpdir(), 'coderef-report-test-'))
const badPath = join(root, 'never-existed')
let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

function fakeBackend(answer) {
  const calls = []
  return {
    calls,
    available: true,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
}

function build(answer) {
  const backend = fakeBackend(answer)
  return { backend, tool: createKernelTool(reportToolSpec({ backend, projectRoot: root })) }
}

const INDEX = join(root, '.coderef', 'report', 'html', 'index.html')
const REPORT_OK = {
  ok: true,
  index: INDEX,
  files: [
    join(root, '.coderef', 'scorecard.json'),
    INDEX,
    join(root, '.coderef', 'report', 'html', 'audit.html'),
  ],
  auto_evals: [
    { scene: 'product', status: 'OK', error: '' },
    { scene: 'ux', status: 'STATIC_ONLY', error: '' },
  ],
  envelope: { internal: 'SHOULD_NOT_LEAK_INTO_CONTEXT', claims: [{ huge: 'x'.repeat(50) }] },
}

try {
  console.log('\n# schema：人向产物，参数对齐 manifest')
  await check('name/kernelTool 均为 coderef_report，description 第一句写"什么时候该调"', () => {
    const spec = reportToolSpec({ backend: fakeBackend({}), projectRoot: root })
    assert.equal(spec.name, 'coderef_report')
    assert.equal(spec.kernelTool, 'coderef_report')
    assert.match(spec.description, /给我一份人能读的报告，不要 JSON/)
    const definition = createReportToolDefinition({ backend: fakeBackend({}), projectRoot: root })
    assert.equal(definition.name, 'coderef_report')
    assert.match(definition.description, /给我一份人能读的报告，不要 JSON/)
  })
  await check('parameters 覆盖 manifest 的 output_dir/open_server/host/port，且不暴露 background', () => {
    const spec = reportToolSpec({ backend: fakeBackend({}), projectRoot: root })
    assert.deepEqual(Object.keys(spec.parameters.properties), [
      'path', 'output_dir', 'open_server', 'host', 'port',
    ])
    assert.equal('background' in spec.parameters.properties, false)
    assert.equal(spec.parameters.additionalProperties, false)
  })

  console.log('\n# buildArgs：映射 + 同步 + 坏路径闸')
  await check('参数映射正确且强制 background:false', () => {
    const spec = reportToolSpec({ backend: fakeBackend({}), projectRoot: root })
    const mapped = spec.buildArgs({
      path: root, output_dir: '/tmp/out', open_server: true, host: '127.0.0.1', port: 0,
    }, { projectRoot: root })
    assert.deepEqual(mapped, {
      project_path: root,
      background: false,
      output_dir: '/tmp/out',
      open_server: true,
      host: '127.0.0.1',
      port: 0,
    })
  })
  await check('相对路径 "." 按项目根解析，不丢给内核拒绝', () => {
    const spec = reportToolSpec({ backend: fakeBackend({}), projectRoot: root })
    assert.equal(spec.buildArgs({ path: '.' }, { projectRoot: root }).project_path, root)
  })
  await check('不存在的 project_path 在 buildArgs 就拒绝，内核一次都不调用', async () => {
    const spec = reportToolSpec({ backend: fakeBackend({}), projectRoot: root })
    assert.throws(() => spec.buildArgs({ path: badPath }, { projectRoot: root }), /不存在|物化/)

    const backend = fakeBackend(REPORT_OK)
    const built = createKernelTool(reportToolSpec({ backend, projectRoot: root }))
    const outcome = await built.call({ path: badPath })
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /路径|不存在/)
    assert.equal(backend.calls.length, 0)
  })

  console.log('\n# 正常渲染：人话 + 路径，envelope 不进上下文')
  {
    const { backend, tool } = build(REPORT_OK)
    const outcome = await tool.call({})
    const text = outcome.content[0].text
    await check('正常报告通过断言并渲染成入口路径 + 文件清单 + 降级标记', () => {
      assert.equal(outcome.isError, false)
      assert.match(outcome.summary, /报告已生成/)
      assert.match(text, /项目评估台已生成/)
      assert.match(text, /index\.html/)
      assert.match(text, /生成文件 3 个/)
      assert.match(text, /STATIC_ONLY/)
      assert.equal(backend.calls[0].args.background, false)
    })
    await check('内核 envelope / 原始 JSON 不进上下文，且不给"良好/满分"结论', () => {
      assert.doesNotMatch(text, /SHOULD_NOT_LEAK_INTO_CONTEXT/)
      assert.doesNotMatch(text, /"envelope"/)
      assert.doesNotMatch(text, /"auto_evals"/)
      assert.doesNotMatch(text, /良好|满分|100 分/)
    })
    await check('definition.execute 也返回同一份人话报告', async () => {
      const definition = createReportToolDefinition({ backend: fakeBackend(REPORT_OK), projectRoot: root })
      const value = await definition.execute({})
      assert.match(value.report, /项目评估台已生成/)
      assert.match(value.report, /index\.html/)
    })
    await check('人话报告存在时追加用户入口路径，五 Tab 页不再被当成唯一入口', () => {
      const plainDir = join(root, '.coderef', 'report', 'plain')
      mkdirSync(plainDir, { recursive: true })
      writeFileSync(join(plainDir, 'index.html'), '<html>人话报告</html>')
      const text = shapeReport(REPORT_OK, { projectRoot: root })
      assert.match(text, /人话报告（用户入口）：/)
      assert.match(text, /技术深挖页/)
      assert.doesNotMatch(text, /唯一用户入口/)
      rmSync(plainDir, { recursive: true, force: true })
    })
    await check('人话报告没生成时如实说"尚未生成"，不猜路径也不判失败', () => {
      const text = shapeReport(REPORT_OK, { projectRoot: root })
      assert.match(text, /人话报告尚未生成/)
      assert.match(text, /技术深挖页/)
      assert.equal(assertReport(REPORT_OK).ok, true)
    })
    await check('明确指出评估台加权分与 interpret 风险读数不是同一指标', () => {
      const text = shapeReport(REPORT_OK, { projectRoot: root })
      assert.match(text, /维度加权分/)
      assert.match(text, /风险读数/)
      assert.match(text, /同名不同义/)
    })
    await check('不知道项目根（直接调用 shapeReport）时不追加人话报告段', () => {
      assert.doesNotMatch(shapeReport(REPORT_OK), /人话报告/)
    })
  }

  console.log('\n# 同一请求统一目标：技术报告 / 人话报告 / 误报登记用同一生效根')
  await check('父工作区 A 下探子项目 B：内核 project_path、人话报告与误报登记都指向 B', async () => {
    const childB = join(root, 'proj-b')
    mkdirSync(join(childB, '.coderef', 'report', 'plain'), { recursive: true })
    mkdirSync(join(childB, '.coderef', 'dsh'), { recursive: true })
    const plainB = join(childB, '.coderef', 'report', 'plain', 'index.html')
    writeFileSync(plainB, '<html>B 的人话报告</html>')
    writeFileSync(join(childB, '.coderef', 'dsh', 'false-positives.json'), JSON.stringify({
      version: 1,
      entries: [{
        id: 'b-fp-1', kind: 'rule', rule_id: 'RULE-B-1', reason: '子项目 B 的误报登记理由足够长',
        status: 'active', expires_at: '2099-01-01T00:00:00.000Z',
      }],
    }), 'utf8')
    const indexB = join(childB, '.coderef', 'report', 'html', 'index.html')
    const calls = []
    const backend = {
      available: true,
      async call(name, args) {
        calls.push({ name, args })
        return { ok: true, index: indexB, files: [indexB], auto_evals: [] }
      },
    }
    const tool = createKernelTool(reportToolSpec({ backend, projectRoot: root, reportRoot: () => childB }))
    const outcome = await tool.call({})
    assert.equal(outcome.isError, false, outcome.error?.message ?? '')
    const text = outcome.content[0].text
    assert.equal(calls.length, 1)
    assert.equal(calls[0].args.project_path, childB, '内核 project_path 必须走生效根 B，不能是父根 A')
    assert.ok(text.includes(indexB))
    assert.ok(text.includes(`人话报告（用户入口）：${plainB}`), `应读到 B 的人话报告：${text}`)
    assert.doesNotMatch(text, /人话报告尚未生成/)
    assert.ok(text.includes('误报登记：生效 1 条 / 过期 0 条'), `误报登记应读 B 的：${text}`)
  })

  await check('显式 path 覆盖：内核 project_path 与读的人话报告/误报登记用同一个显式目标', async () => {
    const override = join(root, 'explicit-target')
    mkdirSync(join(override, '.coderef', 'report', 'plain'), { recursive: true })
    const plain = join(override, '.coderef', 'report', 'plain', 'index.html')
    writeFileSync(plain, '<html>显式目标的人话报告</html>')
    const calls = []
    const backend = {
      available: true,
      async call(name, args) {
        calls.push({ name, args })
        const index = join(args.project_path, '.coderef', 'report', 'html', 'index.html')
        return { ok: true, index, files: [index], auto_evals: [] }
      },
    }
    const tool = createKernelTool(reportToolSpec({ backend, projectRoot: root, reportRoot: () => join(root, 'proj-b') }))
    const outcome = await tool.call({ path: override })
    assert.equal(outcome.isError, false, outcome.error?.message ?? '')
    assert.equal(calls[0].args.project_path, override, '显式 path 优先于生效根')
    assert.ok(outcome.content[0].text.includes(`人话报告（用户入口）：${plain}`), outcome.content[0].text)
  })

  console.log('\n# 零数据 / running / spill：不许假绿')
  await check('零产物断言为 ok:false，reason 写明"不可评"', () => {
    const zero = { ok: true, index: '', files: [] }
    const verdict = assertReport(zero)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /不可评/)
    assert.match(shapeReport(zero), /不可评/)
    assert.doesNotMatch(shapeReport(zero), /良好|满分/)
  })
  await check('错误信封：按 K5 判 isError=true，不伪装成成功报告', async () => {
    const { tool } = build({ ok: false, error: '渲染失败：磁盘不可写' })
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /内核返回错误：渲染失败：磁盘不可写/)
    assert.match(outcome.content[0].text, /渲染失败/)
    assert.doesNotMatch(outcome.content[0].text, /良好|满分/)
  })
  await check('running/task_id 被拒绝，不当报告', async () => {
    const running = { status: 'running', task_id: 't-1' }
    assert.equal(assertReport(running).ok, false)
    const { tool } = build(running)
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /运行中不是报告/)
  })
  await check('spill 载荷走同一套白名单：内部字段不进上下文，且不让模型读完整文件', async () => {
    // 合成输入（非内核返回）：伪造 spill 信封 + 落盘载荷，故意带内部字段。
    const spillFile = join(root, 'spill_ab12.json')
    const payload = {
      ok: true,
      index: INDEX,
      files: [INDEX],
      envelope: { internal: 'SPILL_INTERNAL_SHOULD_NOT_LEAK' },
      auto_eval_errors: [{ scene: 'product', error: 'RAW_LLM_ERROR_BODY' }],
    }
    writeFileSync(spillFile, JSON.stringify(payload), 'utf8')
    const { tool } = build({ note: 'spilled', file_path: spillFile, chars: 12345 })
    const outcome = await tool.call({})
    const text = outcome.content[0].text
    assert.equal(outcome.isError, false)
    assert.match(text, /项目评估台已生成/)
    assert.match(text, /index\.html/)
    assert.doesNotMatch(text, /SPILL_INTERNAL_SHOULD_NOT_LEAK/)
    assert.doesNotMatch(text, /RAW_LLM_ERROR_BODY/)
    assert.doesNotMatch(text, /envelope|auto_eval_errors/)
    assert.doesNotMatch(text, /请用 read 工具读取|不要凭记忆复述/)
  })
  await check('spill 载荷读不回来时 fail closed，不凭一个路径说报告已生成', async () => {
    const { tool } = build({ file_path: join(root, 'never-existed-spill.json'), chars: 12345 })
    const outcome = await tool.call({})
    assert.equal(outcome.isError, true)
    assert.match(outcome.content[0].text, /读不回|不可评/)
    assert.doesNotMatch(outcome.content[0].text, /请用 read 工具读取/)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} checks passed`)
