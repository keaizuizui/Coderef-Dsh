/**
 * 「屎山治理」常驻探针单测：全部注入假 backend，不碰真内核。
 *
 * 重点不是「能读到 count」，而是「能说清为什么没有」：
 * 治理从未启动过、跑过但没发现、有 N 条待确认，是三种不同的事实，
 * 不许混成一句「不适用」。超时按上次结论降级，畸形返回不抛。
 */
import assert from 'node:assert/strict'

import { createGovernanceProbe } from '../src/resident/governance.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log('  ok  ' + label)
}

/**
 * 假 backend：按顺序回放 responses，收尾后重复最后一项。
 * @param {any[]} responses
 */
function scripted(responses) {
  const calls = []
  let i = 0
  return {
    calls,
    async call(name, args, options) {
      calls.push({ name, args, options })
      const step = responses[Math.min(i, responses.length - 1)]
      i += 1
      if (step instanceof Error) throw step
      return typeof step === 'function' ? step(name, args, options) : step
    },
  }
}

const COUNTS = { Detected: 0, Confirmed: 0, Fixing: 0, Verified: 0, Archived: 0, Rejected: 0 }

/** 内核全零答案：治理库从未有过工作项。 */
const NEVER_STARTED = { ok: true, view: 'open', count: 0, status_counts: { ...COUNTS }, issues: [] }

/** 跑过、库里有一堆历史，但当前视图没有待确认项。 */
const RAN_NOTHING_OPEN = {
  ok: true,
  view: 'open',
  count: 0,
  status_counts: { ...COUNTS, Verified: 9, Archived: 3 },
  issues: [],
}

/** 有 3 条在途，其中 1 条已确认。 */
const PENDING = {
  ok: true,
  view: 'open',
  count: 3,
  status_counts: { ...COUNTS, Detected: 2, Confirmed: 1 },
  issues: [
    { id: 'G-1', severity: 'high', title: '订单服务有 4 处重复错误处理', status: 'Detected' },
    { id: 'G-2', severity: 'medium', title: '配置读取散落在三个入口', status: 'Detected' },
    { id: 'G-3', severity: 'low', title: '日志格式不统一', status: 'Confirmed' },
  ],
}

function probe(answer, options = {}) {
  const backend = scripted(Array.isArray(answer) ? answer : [answer])
  const p = createGovernanceProbe({
    backend,
    projectRoot: () => '/project',
    log: { warn() {}, debug() {} },
    ...options,
  })
  return { probe: p, backend }
}

console.log('\n# 三种真实状态必须分开')

await check('从未查过：说清「还没查过」并给出下一步，不是「不适用」', async () => {
  const { probe: p } = probe(NEVER_STARTED)
  const line = await p.refresh('test', { force: true })
  const s = p.status()
  assert.equal(s.kind, 'not_started')
  assert.match(line, /还没查过代码里的老问题/)
  assert.match(line, /要我先扫一批吗/)
  assert.equal(s.nextStep, '要我先扫一批吗？')
  assert.doesNotMatch(line, /不适用/)
  assert.doesNotMatch(line, /无问题/)
})

await check('跑过但 0 条：说「查过了、没有要你拿主意的」，且带历史规模', async () => {
  const { probe: p } = probe(RAN_NOTHING_OPEN)
  const line = await p.refresh('test', { force: true })
  const s = p.status()
  assert.equal(s.kind, 'clear')
  assert.equal(s.status, 'ok')
  assert.equal(s.open, 0)
  assert.equal(s.total, 12)
  assert.match(line, /老问题查过了/)
  assert.match(line, /没有需要你拿主意的/)
  assert.match(line, /累计查过 12 项/)
  assert.doesNotMatch(line, /还没查过/)
})

await check('有 N 条：说「3 件事等你拿主意」并点名前几条', async () => {
  const { probe: p } = probe(PENDING)
  const line = await p.refresh('test', { force: true })
  const s = p.status()
  assert.equal(s.kind, 'pending')
  assert.equal(s.status, 'attention')
  assert.equal(s.open, 3)
  assert.equal(s.confirmed, 1)
  assert.match(line, /3 件事等你拿主意/)
  assert.match(line, /你还没回复/)
  assert.match(line, /订单服务有 4 处重复错误处理/)
})

await check('三种状态的 summary 互不相同，不能混为一谈', async () => {
  const a = probe(NEVER_STARTED)
  const b = probe(RAN_NOTHING_OPEN)
  const c = probe(PENDING)
  const lines = [
    await a.probe.refresh('test', { force: true }),
    await b.probe.refresh('test', { force: true }),
    await c.probe.refresh('test', { force: true }),
  ]
  assert.equal(new Set(lines).size, 3)
  assert.equal(new Set([a.probe.status().kind, b.probe.status().kind, c.probe.status().kind]).size, 3)
})

console.log('\n# 畸形与失败：只降级，不抛')

await check('结果不是对象 / 缺字段：不抛，标 failed 并如实说读不到', async () => {
  const cases = [null, {}, { ok: true }, { ok: true, issues: 'nope' }, { ok: true, issues: [], count: 0 }, {
    ok: true, issues: [], count: 0, status_counts: {},
  }]
  for (const answer of cases) {
    const { probe: p } = probe(answer)
    const line = await p.refresh('test', { force: true })
    assert.equal(typeof line, 'string')
    assert.equal(p.status().kind, 'failed')
    assert.match(line, /这个状态暂时读不到/)
    assert.doesNotMatch(line, /治理跑过了/)
    assert.doesNotMatch(line, /还没查过/)
  }
})

await check('backend 抛错：不抛给调用方，reason 保留原因', async () => {
  const { probe: p } = probe(new Error('kernel down'))
  const line = await p.refresh('test', { force: true })
  assert.match(line, /这个状态暂时读不到/)
  assert.match(p.status().reason, /kernel down/)
  assert.equal(p.status().stale, false)
})

await check('超时：保留上次结论并标 stale，不把它伪装成最新', async () => {
  const { probe: p } = probe([PENDING, new Error('read timeout')])
  const first = await p.refresh('test', { force: true })
  const second = await p.refresh('test', { force: true })
  assert.equal(second, first)
  assert.equal(p.status().stale, true)
  assert.match(second, /3 件事等你拿主意/)
  assert.match(p.status().lastError, /read timeout/)
})

await check('内核不可用（backend 为空）：不抛，给出诚实的失败态', async () => {
  const p = createGovernanceProbe({ backend: null, projectRoot: () => '/project' })
  const line = await p.refresh('test', { force: true })
  assert.equal(p.status().kind, 'failed')
  assert.match(line, /读不到/)
  assert.doesNotMatch(line, /治理跑过了/)
})

console.log('\n# 协议层 spill 信封')
{
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const spill = (payload) => {
    const dir = mkdtempSync(join(tmpdir(), 'coderef-gov-probe-spill-'))
    const file = join(dir, 'result.json')
    writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
    return { note: '结果较大，已落盘（避免 MCP 转义膨胀）。请用 Read 读取文件内容。', file_path: file, chars: 12560 }
  }

  await check('可读信封：解包后按真实状态判定，不报「内核没有 ok:true」', async () => {
    const { probe: p } = probe(spill(PENDING))
    const line = await p.refresh('test', { force: true })
    assert.equal(p.status().kind, 'pending')
    assert.equal(p.status().open, 3)
    assert.match(line, /3 件事等你拿主意/)
  })

  await check('可读信封：签字条目来自载荷（信封里没有 issues）', async () => {
    const { probe: p } = probe(spill(PENDING))
    await p.refresh('test', { force: true })
    assert.deepEqual(p.status().signable.map(item => item.id), ['G-1', 'G-2'])
  })

  await check('信封读不回：failed 且理由里写明路径，不说「内核没有 ok:true」', async () => {
    const { probe: p } = probe({ note: '结果较大', file_path: '/nonexistent/probe/result_missing.json', chars: 8000 })
    const line = await p.refresh('test', { force: true })
    const s = p.status()
    assert.equal(s.kind, 'failed')
    assert.match(s.reason, /result_missing\.json/)
    assert.match(s.reason, /读不回/)
    assert.doesNotMatch(s.reason, /内核没有以 ok:true 回答/)
    assert.match(line, /result_missing\.json/)
    assert.doesNotMatch(line, /治理跑过了|还没查过/)
  })

  await check('载荷是 error：原因取内核原文，不吞成「返回值不是对象」', async () => {
    const { probe: p } = probe(spill({ ok: false, error: '治理库被另一个进程锁住' }))
    await p.refresh('test', { force: true })
    assert.equal(p.status().kind, 'failed')
    assert.match(p.status().reason, /治理库被另一个进程锁住/)
  })

  await check('内联答案带 file_path 时不当信封（不误读别的文件）', async () => {
    const { probe: p } = probe({ ...PENDING, file_path: '/project/report.html' })
    await p.refresh('test', { force: true })
    assert.equal(p.status().kind, 'pending')
  })
}

console.log('\n# 不阻塞：读的等待有上限')

await check('治理查询的超时默认 4s，且真的传给内核', async () => {
  const { probe: p, backend } = probe(PENDING)
  await p.refresh('test', { force: true })
  assert.equal(backend.calls.length, 1)
  assert.equal(backend.calls[0].name, 'coderef_gov_issues')
  assert.equal(backend.calls[0].args.view, 'open')
  assert.ok(backend.calls[0].options.timeoutMs <= 5_000)
})

await check('限频：窗口内第二次 refresh 不重复读内核；force 才重新读', async () => {
  const { probe: p, backend } = probe(PENDING)
  await p.refresh('turn-1')
  await p.refresh('turn-2')
  assert.equal(backend.calls.length, 1)
  await p.refresh('manual', { force: true })
  assert.equal(backend.calls.length, 2)
})

console.log('\n# 返回值形状')

await check('status 暴露接线所需字段，summary 是人话且不带工具名', async () => {
  const { probe: p } = probe(PENDING)
  await p.refresh('test', { force: true })
  const s = p.status()
  for (const key of ['kind', 'status', 'summary', 'detail', 'line', 'open', 'confirmed', 'total', 'counts', 'nextStep', 'reason', 'stale']) {
    assert.ok(key in s, `缺少字段 ${key}`)
  }
  assert.match(s.summary, /3 件事等你拿主意/)
  assert.match(s.detail, /已确认 1/)
  assert.doesNotMatch(s.line, /coderef_gov_issues|status_counts|issues/)
  assert.doesNotMatch(s.summary, /coderef_gov_issues|status_counts/)
})

await check('counts 是副本：外部改动不会污染探针内部状态', async () => {
  const { probe: p } = probe(PENDING)
  await p.refresh('test', { force: true })
  const counts = p.status().counts
  counts.Detected = 999
  assert.equal(p.status().counts.Detected, 2)
})

console.log(`\n  ${passed} checks passed`)
