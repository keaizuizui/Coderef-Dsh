/**
 * 创新传播四态回归：数据源必须是内核 inn 检测器（coderef_scan tool="inn"），
 * 不是审计 findings 的 suggestion 统计。
 *
 * 覆盖：
 *   - mock 真实 inn 返回 3 个缺口：四态/明细能看到具体缺口、数量、at、scope；
 *   - 0 缺口：显示 0 处正常，不再出现「19 处小毛病」之类的建议统计；
 *   - 未运行/失败/畸形返回：明确未运行/无法判断，不假装健康；
 *   - 与审计 findings 数量完全解耦（19 条 findings + inn=0 不得出现 19 处小毛病）；
 *   - 限频与后台 task_id 轮询：不每次前端请求都重扫。
 */
import assert from 'node:assert/strict'

import {
  classifyInnScan,
  createInnovationProbe,
  mineInnovation,
  unavailableInnovationStatus,
} from '../src/report/innovation-digest.js'
import { buildStateDetail } from '../src/context/state-detail.js'
import { renderFourStates } from '../src/context/four-states.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 与内核 core/pr_stages.py:_inn + handlers_misc._scan_tool 产出同形的 finding。 */
const gap = (target, pattern) => ({
  id: `inn-${target}`,
  tool: 'inn',
  category: 'propagation_gap',
  severity: 'medium',
  tier: 'medium',
  kind: 'advice',
  file: `src/${target}.py`,
  line: 0,
  title: `${target} 缺少 ${pattern} 模式`,
  detail: `模块 ${target} 缺少「${pattern}」。建议参考 core 模块的实现方式。`,
  suggestion: `模块 ${target} 缺少「${pattern}」。建议参考 core 模块的实现方式。`,
  xval_by: [],
  count: 1,
  locations: [],
})

/** 与内核 core/handlers_misc.py:_scan_tool 产出同形的返回体（含驱动量）。 */
const innResult = (findings, { files = 17, lines = 11301, modules = 12, clusters = 2 } = {}) => {
  const weighted = findings.reduce((sum, f) => sum + (Number(f?.count) > 0 ? Math.trunc(Number(f.count)) : 1), 0)
  return {
    status: 'completed',
    tool: 'coderef_scan',
    dimension: 'inn',
    project_path: '/proj',
    findings,
    summary: {
      total_files: files,
      total_lines: lines,
      findings: findings.length,
      findings_weighted: weighted,
      analyzed_modules: modules,
      clusters,
      high: 0,
      medium: findings.length,
      low: 0,
      elapsed: 0.2,
    },
    errors: [],
  }
}

/**
 * 真实聚合形状（内核 `_burst_merge`：30 条同 tool+category+severity 合并成 1 条）。
 * 与 scratch-inn/inn-scan-coderef-ai.json 实测返回体同形：
 *   findings.length=1，count=30，findings_weighted=30，标题被改写为「同类 30 条（代表：…）」。
 */
const aggregatedInnResult = ({ modules = 239, clusters = 1, files = 250, lines = 114349 } = {}) => ({
  status: 'completed',
  tool: 'coderef_scan',
  dimension: 'inn',
  project_path: '/proj',
  findings: [{
    id: 'inn-0',
    category: 'propagation_gap',
    severity: 'medium',
    tier: 'medium',
    kind: 'advice',
    file: '/proj/config/settings.py',
    line: 0,
    title: '同类 30 条（代表：settings 缺少 输入校验链（validate → sanitize → normaliz…、arch_framework 缺少 输入校验链（validate → sanitize → no… 等，共 30 个不同实体）',
    detail: '模块 settings 缺少「输入校验链（validate → sanitize → normalize）」。\n模块对输入数据做了「校验 → 清洗 → 标准化」的多步处理链。（此项为爆发式重复，共 30 次，涉及 30 个文件、30 个不同实体，组内最高严重度: medium。位置仅保留代表项 /proj/config/settings.py:0，其余 29 处未逐条列出，以 count 与原始扫描定位）',
    suggestion: '模块 settings 缺少「输入校验链（validate → sanitize → normalize）」。建议参考 business_semantics 的实现方式。',
    xval_by: [],
    count: 30,
    locations: ['/proj/config/settings.py:0'],
  }],
  summary: {
    total_files: files,
    total_lines: lines,
    findings: 1,
    findings_weighted: 30,
    analyzed_modules: modules,
    clusters,
    high: 0,
    medium: 1,
    low: 0,
    elapsed: 12.1,
  },
  errors: [],
})

function fakeBackend(answer) {
  const calls = []
  return {
    calls,
    async call(name, args, options) {
      calls.push({ name, args, options })
      return typeof answer === 'function' ? answer(name, args, calls.length) : answer
    },
  }
}

const lastFourLine = state => renderFourStates({ innovation: state }).split('\n')[3]

console.log('\n# 3 个真实缺口：四态与明细都能看到')

await check('探针调用 coderef_scan(tool=inn)、四态为注意并带真实缺口数', async () => {
  const findings = [
    gap('generate', '输入校验链（validate → sanitize → normalize）'),
    gap('fetch', '重试/回退逻辑'),
    gap('routing', 'LLM 调用能力'),
  ]
  const backend = fakeBackend(innResult(findings))
  const probe = createInnovationProbe({ backend, projectRoot: () => '/proj' })

  // 还没跑过：未运行/无法判断
  const before = probe.status()
  assert.equal(before.status, 'unknown')
  assert.equal(before.kind, 'idle')
  assert.equal(before.gaps, null)
  assert.deepEqual(before.items, [])
  assert.match(before.summary, /未运行/)
  assert.match(before.summary, /无法判断/)

  await probe.refresh('test')

  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].name, 'coderef_scan')
  assert.equal(backend.calls[0].args.project_path, '/proj')
  assert.equal(backend.calls[0].args.tool, 'inn')
  // 常驻探针不阻塞内核：后台执行，返回体是直接结果时也能正常判读
  assert.equal(backend.calls[0].args.background, true)

  const state = probe.status()
  assert.equal(state.kind, 'attention')
  assert.equal(state.status, 'attention')
  assert.equal(state.gaps, 3)
  assert.ok(state.at > 0)
  assert.equal(state.lastRunAt, state.at)
  assert.equal(state.stale, false)
  assert.match(state.summary, /发现 3 处传播缺口/)
  assert.match(state.summary, /generate 缺少 输入校验链/)
  assert.match(state.scope, /扫描 17 文件 \/ 11301 行 · 传播缺口 3 处/)
  assert.equal(state.items.length, 3)
  assert.deepEqual(state.items[0], {
    name: 'generate 缺少 输入校验链（validate → sanitize → normalize） 模式',
    module: 'generate',
    pattern: '输入校验链（validate → sanitize → normalize）',
  })
  assert.equal(state.items[1].module, 'fetch')
  assert.equal(state.items[2].module, 'routing')
  // 明细只带模块名，不带完整路径
  assert.doesNotMatch(JSON.stringify(state.items), /src\/|\.py/)

  const line = lastFourLine(state)
  assert.match(line, /^创新传播｜注意：发现 3 处传播缺口/)
  assert.ok(line.includes('generate'))
})

await check('stateDetail.innovation 含 at / scope / 缺口数 / 具体缺口明细 / 可下钻工具', async () => {
  const findings = [gap('generate', '输入校验链'), gap('fetch', '重试/回退逻辑'), gap('routing', 'LLM 调用能力')]
  const backend = fakeBackend(innResult(findings))
  const probe = createInnovationProbe({ backend, projectRoot: '/proj' })
  await probe.refresh('test')
  const detail = JSON.parse(buildStateDetail({ innovation: probe.status() }))
  assert.ok(detail.innovation)
  assert.match(detail.innovation.at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.match(detail.innovation.scope, /扫描 17 文件 \/ 11301 行 · 传播缺口 3 处/)
  assert.equal(detail.innovation.gaps, 3)
  assert.equal(detail.innovation.items.length, 3)
  assert.equal(detail.innovation.items[0].module, 'generate')
  assert.match(detail.innovation.items[0].name, /缺少 输入校验链/)
  assert.equal(detail.innovation.items[1].module, 'fetch')
  assert.equal(detail.innovation.items[2].module, 'routing')
  // 数据源是内核 inn 检测器（coderef_scan tool="inn"），下钻工具名必须与真实入口一致。
  assert.equal(detail.innovation.tool, 'coderef_scan')
})

console.log('\n# 0 缺口：正常 0 处，不得出现建议统计')

await check('inn 扫完 0 条发现 → 正常/0 处，不说小毛病、不给 items', async () => {
  const backend = fakeBackend(innResult([], { files: 17, lines: 11301 }))
  const probe = createInnovationProbe({ backend, projectRoot: '/proj' })
  await probe.refresh('test')
  const state = probe.status()
  assert.equal(state.kind, 'ok')
  assert.equal(state.status, 'ok')
  assert.equal(state.gaps, 0)
  assert.deepEqual(state.items, [])
  assert.match(state.summary, /扫描了 17 个文件，没发现传播缺口（0 处）/)
  assert.doesNotMatch(state.summary, /小毛病|整体挺整齐|建议|19/)
  assert.match(state.scope, /传播缺口 0 处/)

  const line = lastFourLine(state)
  assert.match(line, /^创新传播｜正常：扫描了 17 个文件，没发现传播缺口（0 处）/)
  assert.doesNotMatch(line, /小毛病|整体挺整齐|19/)

  const detail = JSON.parse(buildStateDetail({ innovation: state }))
  assert.equal(detail.innovation.gaps, 0)
  assert.equal('items' in detail.innovation, false)
  assert.match(detail.innovation.scope, /传播缺口 0 处/)
})

await check('与审计 findings 解耦：19 条带建议的 findings + inn=0 不得出现「19 处小毛病」', async () => {
  // 旧实现（mineInnovation）确实会从建议条数编出「19 处小毛病」——保留它只为证明四态不再走它。
  const findings19 = Array.from({ length: 19 }, (_, i) => ({
    suggestion: `把模块 ${String.fromCharCode(65 + i)} 改成统一写法`,
    category: 'quality',
    severity: 'low',
  }))
  const legacy = mineInnovation(findings19)
  assert.match(legacy.summary, /19 处小毛病/)

  const report = {
    available: true,
    totalFiles: 17,
    scanTs: '2026-12-30 10:00:00',
    high: 0,
    medium: 0,
    low: 0,
    tally: { total: 19, ignore: 19, attention: 0 },
    top: findings19.slice(0, 3).map(item => ({ title: item.suggestion, severity: 'low' })),
  }
  const probe = createInnovationProbe({ backend: fakeBackend(innResult([])), projectRoot: '/proj' })
  await probe.refresh('test')
  const state = probe.status()
  const detail = JSON.parse(buildStateDetail({ report, innovation: state }))
  // 确定性断言（不拿时间戳分钟数赌 /19/）：缺口数、条目、scope 都不掺 findings 的建议统计。
  assert.equal(detail.innovation.gaps, 0)
  assert.equal('items' in detail.innovation, false)
  assert.doesNotMatch(detail.innovation.scope, /19|小毛病|整体挺整齐|统一写法/)
  assert.doesNotMatch(JSON.stringify(detail.innovation.items ?? []), /小毛病|整体挺整齐|统一写法/)
  assert.doesNotMatch(state.summary, /19|小毛病|整体挺整齐|统一写法/)

  const lines = renderFourStates({
    audit: { status: 'attention', summary: '看了 17 个文件，19 个地方能改进' },
    innovation: state,
  }).split('\n')
  assert.match(lines[3], /^创新传播｜正常：/)
  assert.doesNotMatch(lines[3], /19|小毛病|整体挺整齐/)
})

console.log('\n# 未运行 / 失败 / 畸形返回：如实说无法判断')

await check('未运行：四态/明细都写未运行 + 无法判断，不给数字和 items', () => {
  const idle = unavailableInnovationStatus()
  assert.equal(idle.status, 'unknown')
  assert.equal(idle.kind, 'idle')
  assert.equal(idle.gaps, null)
  assert.match(idle.summary, /未运行/)
  assert.match(idle.summary, /无法判断/)
  assert.match(lastFourLine(idle), /^创新传播｜无法判断：未运行/)

  const detail = JSON.parse(buildStateDetail({ innovation: idle }))
  assert.match(detail.innovation.scope, /未运行/)
  assert.match(detail.innovation.scope, /无法判断/)
  assert.equal('items' in detail.innovation, false)
  assert.equal('gaps' in detail.innovation, false)
  assert.equal('at' in detail.innovation, false)

  const noKernel = unavailableInnovationStatus('内核不可用')
  assert.equal(noKernel.summary, '未运行：内核不可用')
  assert.equal(noKernel.status, 'unknown')
})

await check('调用超时/抛错：降级为无法判断并带原因，不保留旧数字冒充新结论', async () => {
  let mode = 'ok'
  const backend = {
    calls: 0,
    async call() {
      this.calls += 1
      if (mode === 'ok') return innResult([gap('alpha', '输入校验链')], { files: 3, lines: 30 })
      throw new Error('kernel request timed out after 300000ms: tools/call')
    },
  }
  const probe = createInnovationProbe({ backend, projectRoot: '/proj', intervalMs: 0 })
  await probe.refresh('test')
  assert.equal(probe.status().status, 'attention')

  mode = 'boom'
  await probe.refresh('test')
  const state = probe.status()
  assert.equal(state.kind, 'failed')
  assert.equal(state.status, 'unknown')
  assert.equal(state.gaps, null)
  assert.deepEqual(state.items, [])
  assert.equal(state.at, 0)
  assert.match(state.summary, /无法判断/)
  assert.match(state.summary, /timed out/)
  assert.match(state.scope, /未运行\/无法判断/)
  assert.match(lastFourLine(state), /^创新传播｜无法判断：/)

  const detail = JSON.parse(buildStateDetail({ innovation: state }))
  assert.match(detail.innovation.scope, /无法判断/)
  assert.equal('items' in detail.innovation, false)
  assert.equal('gaps' in detail.innovation, false)
  assert.equal('at' in detail.innovation, false)
})

await check('畸形/不完整返回一律按失败处理，不读成「0 缺口」', () => {
  const cases = [
    ['缺少 findings 数组', { status: 'completed', dimension: 'inn', summary: { total_files: 17, total_lines: 10, findings: 0 }, errors: [] }],
    ['扫描 0 个文件', innResult([], { files: 0, lines: 0 })],
    ['summary.findings 与实际对不上', { ...innResult([]), summary: { total_files: 17, total_lines: 10, findings: 3 } }],
    ['errors 非空', { ...innResult([]), errors: ['inn: detector crashed'] }],
    ['维度不是 inn', { ...innResult([]), dimension: 'gov' }],
    ['内核错误体', { status: 'error', error: '内核未就绪' }],
    ['非对象', 'oops'],
    ['空对象', {}],
  ]
  for (const [label, bad] of cases) {
    const verdict = classifyInnScan(bad, { at: 123 })
    assert.equal(verdict.kind, 'failed', label)
    assert.equal(verdict.status, 'unknown', label)
    assert.equal(verdict.gaps, null, label)
    assert.equal(verdict.at, 0, label)
    assert.deepEqual(verdict.items, [], label)
    assert.match(verdict.summary, /无法判断/, label)
  }
})

console.log('\n# 刷新与性能')

await check('限频：窗口内 refresh 复用上次结果，不重复调内核；force 才重扫', async () => {
  const backend = fakeBackend(innResult([]))
  const probe = createInnovationProbe({ backend, projectRoot: '/proj', intervalMs: 600_000 })
  await probe.refresh('test')
  assert.equal(backend.calls.length, 1)
  await probe.refresh('pre-step')
  await probe.refresh('pre-step')
  assert.equal(backend.calls.length, 1, '限频窗口内不应再次扫描')
  assert.equal(probe.status().gaps, 0, '仍应返回上次真实结论')
  await probe.refresh('manual', { force: true })
  assert.equal(backend.calls.length, 2)
  assert.equal(probe.info().polls, 2)
})

await check('内核把扫描转后台：轮询 task_status 并解开 content，不把 running 当结论', async () => {
  const result = innResult([gap('beta', '重试/回退逻辑')], { files: 2, lines: 20 })
  const calls = []
  const backend = {
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'coderef_scan') return { status: 'running', task_id: 't-9', message: '已启动' }
      if (name === 'coderef_task_status') {
        // 第一次还在跑，第二次完成并带 content（内核真实形状）
        if (calls.filter(c => c.name === 'coderef_task_status').length < 2) {
          return { status: 'running', task_id: 't-9' }
        }
        return { status: 'completed', task_id: 't-9', content: JSON.stringify(result) }
      }
      throw new Error(`unexpected ${name}`)
    },
  }
  const probe = createInnovationProbe({ backend, projectRoot: '/proj', taskPollMs: 1, taskDeadlineMs: 2_000 })
  await probe.refresh('test')
  const state = probe.status()
  assert.equal(state.kind, 'attention')
  assert.equal(state.gaps, 1)
  assert.equal(state.items[0].module, 'beta')
  assert.equal(calls.filter(c => c.name === 'coderef_task_status').length, 2)
})

await check('后台任务失败/取消：降级为失败，不冒充 0 缺口', async () => {
  const backend = {
    async call(name) {
      if (name === 'coderef_scan') return { status: 'running', task_id: 't-bad' }
      return { status: 'error', task_id: 't-bad', error: '进程异常退出' }
    },
  }
  const probe = createInnovationProbe({ backend, projectRoot: '/proj', taskPollMs: 1, taskDeadlineMs: 2_000 })
  await probe.refresh('test')
  const state = probe.status()
  assert.equal(state.kind, 'failed')
  assert.equal(state.status, 'unknown')
  assert.equal(state.gaps, null)
  assert.match(state.summary, /无法判断/)
  assert.match(state.summary, /进程异常退出|后台扫描失败/)
})

await check('classifyInnScan 直接判读：at 透传、0 缺口是 ok', () => {
  const at = Date.UTC(2026, 11, 30, 2, 0)
  const ok = classifyInnScan(innResult([], { files: 4, lines: 40 }), { at })
  assert.equal(ok.kind, 'ok')
  assert.equal(ok.at, at)
  assert.equal(ok.gaps, 0)
  assert.equal(ok.totalFiles, 4)
  assert.equal(ok.totalLines, 40)
  assert.match(ok.scope, /扫描 4 文件 \/ 40 行 · 传播缺口 0 处/)
})

await check('结论与限频绑定 projectRoot：getter 从 A 切到 B 后不返回 A 的结论，换根重新解析', async () => {
  let current = '/proj-a'
  const calls = []
  const backend = {
    async call(name, args) {
      calls.push({ name, args })
      return args.project_path === '/proj-b'
        ? innResult([gap('beta', '重试/回退逻辑')], { files: 5, lines: 50 })
        : innResult([gap('alpha', '输入校验链')], { files: 3, lines: 30 })
    },
  }
  const probe = createInnovationProbe({ backend, projectRoot: () => current, intervalMs: 600_000 })
  await probe.refresh('test')
  assert.equal(calls.length, 1)
  assert.equal(probe.status().items[0].module, 'alpha')

  // 切到 B（还在 A 的节流窗口内）：绝不能把 A 的结论当 B 的返回
  current = '/proj-b'
  const switched = probe.status()
  assert.equal(switched.kind, 'idle', 'B 还没扫过：要如实说未运行，不能复用 A 的结论')
  assert.equal(switched.status, 'unknown')
  assert.equal(switched.gaps, null)
  assert.doesNotMatch(switched.summary, /alpha/)
  assert.equal(switched.stale, false)

  await probe.refresh('pre-step')
  assert.equal(calls.length, 2, '换根后必须重新解析，不受 A 的限频窗口阻挡')
  assert.equal(calls[1].args.project_path, '/proj-b')
  assert.equal(probe.status().kind, 'attention')
  assert.equal(probe.status().items[0].module, 'beta')

  // 回到 A：A 自己的旧结论仍在 A 的键下；A 的限频窗口仍有效，不重复扫
  current = '/proj-a'
  const back = probe.status()
  assert.equal(back.items[0].module, 'alpha', '回到 A 只看到 A 自己的结论')
  await probe.refresh('pre-step')
  assert.equal(calls.length, 2, '回到 A 时仍在 A 的限频窗口内，不重复扫')
})

await check('stale 按最近一次真实结论的时间与 intervalMs 计算，不再恒为 false', async () => {
  const backend = fakeBackend(innResult([], { files: 2, lines: 20 }))
  const probe = createInnovationProbe({ backend, projectRoot: '/proj', intervalMs: 15 })
  await probe.refresh('test')
  assert.equal(probe.status().stale, false, '刚扫完不算过期')
  await new Promise(resolve => setTimeout(resolve, 40))
  const before = probe.status()
  assert.equal(before.kind, 'ok', '过期只标注，不改结论')
  assert.equal(before.stale, true, '超过限频窗口后应标 stale=true')
  // 未运行状态永远不算过期
  assert.equal(unavailableInnovationStatus().stale, false)
})

await check('后台任务返回形状兼容：result / content 对象 / 嵌套 JSON 字符串都能解包出 findings', async () => {
  const result = innResult([gap('gamma', 'LLM 调用能力')], { files: 2, lines: 20 })
  const shapes = [
    ['content 是 JSON 字符串（内核真实形状）', { status: 'completed', task_id: 't-shape', content: JSON.stringify(result) }],
    ['content 已是对象', { status: 'completed', task_id: 't-shape', content: result }],
    ['result 是 JSON 字符串', { status: 'completed', task_id: 't-shape', result: JSON.stringify(result) }],
    ['result 已是对象', { status: 'completed', task_id: 't-shape', result }],
    ['信封里再包一层 JSON 字符串', { status: 'completed', task_id: 't-shape', content: JSON.stringify(JSON.stringify(result)) }],
  ]
  for (const [label, taskStatus] of shapes) {
    const calls = []
    const backend = {
      async call(name, args) {
        calls.push({ name, args })
        if (name === 'coderef_scan') return { status: 'running', task_id: 't-shape' }
        return taskStatus
      },
    }
    const probe = createInnovationProbe({ backend, projectRoot: '/proj', taskPollMs: 1, taskDeadlineMs: 2_000 })
    await probe.refresh('test')
    const state = probe.status()
    assert.equal(state.kind, 'attention', label)
    assert.equal(state.gaps, 1, label)
    assert.equal(state.items[0].module, 'gamma', label)
  }
  // 真正没有载荷的 completed 信封仍按失败处理，不冒充 0 缺口
  const bare = createInnovationProbe({
    backend: {
      async call(name) {
        return name === 'coderef_scan' ? { status: 'running', task_id: 't-bare' } : { status: 'completed', task_id: 't-bare' }
      },
    },
    projectRoot: '/proj',
    taskPollMs: 1,
    taskDeadlineMs: 2_000,
  })
  await bare.refresh('test')
  assert.equal(bare.status().kind, 'failed')
  assert.equal(bare.status().gaps, null)
})

await check('跨工作区并发闸门：同一时刻只跑一个 inn 扫描，后来的跳过不排队，结束后下一轮可再扫', async () => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  const calls = []
  const backend = {
    async call(name, args) {
      calls.push({ name, args })
      if (args.project_path === '/proj-a') await hold
      return innResult([gap(args.project_path === '/proj-a' ? 'alpha' : 'beta', '输入校验链')], { files: 2, lines: 20 })
    },
  }
  const probeA = createInnovationProbe({ backend, projectRoot: '/proj-a' })
  const probeB = createInnovationProbe({ backend, projectRoot: '/proj-b' })
  const pendingA = probeA.refresh('pre-step')
  try {
    while (calls.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
    const summaryB = await probeB.refresh('pre-step')
    assert.equal(calls.length, 1, 'A 在扫时 B 不得并发再起一个 inn 扫描')
    assert.match(summaryB, /未运行/, 'B 本轮直接跳过，沿用自身状态（未运行）')
    assert.equal(probeB.status().pending, false, '被跳过不算 pending')
    assert.equal(probeB.info().polls, 0, '跳过不占 B 的限频窗口，也不计一次扫描')
  } finally {
    release()
  }
  await pendingA
  assert.equal(probeA.status().kind, 'attention')
  await probeB.refresh('pre-step')
  assert.equal(calls.length, 2, 'A 结束后 B 可正常开扫')
  assert.equal(probeB.status().items[0].module, 'beta')
})

console.log('\n# 聚合口径（_burst_merge 后）与驱动量闸门')

await check('聚合后返回体：1 条 finding count=30 → 缺口数=30（不是 1），不误拆模块/模式', () => {
  const raw = aggregatedInnResult()
  assert.equal(raw.findings.length, 1)
  assert.equal(raw.summary.findings_weighted, 30)
  const state = classifyInnScan(raw, { at: 123 })
  assert.equal(state.kind, 'attention')
  assert.equal(state.status, 'attention')
  assert.equal(state.gaps, 30, '缺口数必须按加权口径取 30，不能拿 findings.length=1')
  assert.match(state.summary, /^发现 30 处传播缺口/)
  assert.doesNotMatch(state.summary, /发现 1 处/)
  assert.match(state.scope, /传播缺口 30 处/)
  assert.equal(state.items.length, 1)
  assert.equal(state.items[0].module, 'settings')
  assert.equal(state.items[0].pattern, '输入校验链（validate → sanitize → normalize）')
  assert.equal(state.items[0].count, 30)
  assert.match(state.items[0].name, /^settings 缺少 输入校验链/)
  assert.match(state.items[0].name, /同类 30 条/)
  // 聚合标题不能再被整条切开：module 不能是「同类 30 条（代表：settings」
  assert.doesNotMatch(JSON.stringify(state.items), /同类 30 条（代表：settings/)
  assert.doesNotMatch(state.items[0].pattern, /arch_framework|等，共/)

  const detail = JSON.parse(buildStateDetail({ innovation: state }))
  assert.equal(detail.innovation.gaps, 30)
  assert.equal(detail.innovation.items[0].module, 'settings')
  assert.match(detail.innovation.scope, /传播缺口 30 处/)
  assert.match(lastFourLine(state), /^创新传播｜注意：发现 30 处传播缺口/)
})

await check('聚合后返回体缺 detail 时：从「代表：」取第一个代表项，不把整条标题当模块名', () => {
  const raw = aggregatedInnResult()
  delete raw.findings[0].detail
  const state = classifyInnScan(raw, { at: 123 })
  assert.equal(state.gaps, 30)
  assert.equal(state.items[0].module, 'settings')
  assert.match(state.items[0].pattern, /^输入校验链（validate → sanitize → normaliz/)
  assert.doesNotMatch(state.items[0].pattern, /arch_framework|等，共/)
})

await check('老返回体没有 count 字段但 findings_weighted 已加权：缺口数仍取 findings_weighted', () => {
  const raw = aggregatedInnResult()
  delete raw.findings[0].count
  const state = classifyInnScan(raw, { at: 123 })
  assert.equal(state.gaps, 30)
  assert.equal(state.items[0].count, 30, 'count 可从聚合标题里的 N 回填')
})

await check('聚合只发生一次时（findings_weighted 缺失）按逐条 count 求和，不退回 findings.length', () => {
  const raw = aggregatedInnResult()
  delete raw.summary.findings_weighted
  const state = classifyInnScan(raw, { at: 123 })
  assert.equal(state.gaps, 30)
})

await check('驱动量为 0：仓库根假零必须判「未评估/无法判断」，不能说「没发现传播缺口（0 处）」', () => {
  const root = innResult([], { files: 474, lines: 174790, modules: 0, clusters: 0 })
  const state = classifyInnScan(root, { at: 123 })
  assert.equal(state.kind, 'failed')
  assert.equal(state.status, 'unknown')
  assert.equal(state.gaps, null)
  assert.match(state.summary, /无法判断/)
  assert.match(state.summary, /未评估/)
  assert.doesNotMatch(state.summary, /没发现传播缺口/)
  assert.equal(lastFourLine(state).startsWith('创新传播｜无法判断：'), true)
})

await check('驱动量不足：只分析到 1 个模块 / 0 个有效聚类都判未评估，不判 0 处', () => {
  for (const [label, opts] of [
    ['只分析 1 个模块', { modules: 1, clusters: 0 }],
    ['有模块但 0 个有效聚类', { modules: 9, clusters: 0 }],
  ]) {
    const state = classifyInnScan(innResult([], opts), { at: 123 })
    assert.equal(state.kind, 'failed', label)
    assert.equal(state.status, 'unknown', label)
    assert.equal(state.gaps, null, label)
    assert.match(state.summary, /未评估/, label)
    assert.doesNotMatch(state.summary, /没发现传播缺口/, label)
  }
})

await check('返回体缺少驱动量（老内核/畸形）：default-deny 判无法判断，不冒充正常', () => {
  const raw = innResult([])
  delete raw.summary.analyzed_modules
  delete raw.summary.clusters
  const state = classifyInnScan(raw, { at: 123 })
  assert.equal(state.kind, 'failed')
  assert.equal(state.status, 'unknown')
  assert.equal(state.gaps, null)
  assert.match(state.summary, /驱动量/)
})

console.log(`\n  ${passed} checks passed`)
