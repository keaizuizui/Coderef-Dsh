/**
 * 常驻层空值闸门 / 扫描巡检 / 记忆巡检测试。
 *
 * 零依赖、零内核：backend 是假的，所有结论都由假 backend 的形状决定。
 * 这里验证的是"没数据绝不包装成没问题"，以及限频、去重、有界轮询这些
 * 会在真实内核上烧时间的行为。
 */
import assert from 'node:assert/strict'

import { createEmptyGate } from '../src/resident/gates.js'
import { createScanProbe } from '../src/resident/scan-probe.js'
import { createResident } from '../src/resident/index.js'

let passed = 0
async function check(label, fn) {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const quiet = { debug() {}, info() {}, warn() {} }

/** 一条高危 + 两条中危，且 summary.findings 与数组一致。 */
const HIGH = {
  file: 'src/app.py', line: 12, rule: 'SHELL_TRUE', tier: 'high',
  title: '危险命令执行', suggestion: '避免 shell=True',
}
const MEDIUM = { file: 'src/app.py', line: 20, rule: 'EVAL', tier: 'medium', title: '动态执行' }
const LOW = { file: 'src/util.py', line: 7, rule: 'PRINT', tier: 'low', title: '调试输出' }

/**
 * @param {any[]} findings
 * @returns {any}
 */
function scanResult(findings = [HIGH, MEDIUM, LOW]) {
  return {
    status: 'completed',
    tool: 'coderef_scan',
    dimension: 'agent',
    findings,
    summary: { total_files: 12, findings: findings.length, total_lines: 240 },
    envelope: { usable_for_decisions: true },
  }
}

/** 只回答 coderef_scan 的假内核，记录每次调用。 */
function scanBackend(reply) {
  const calls = []
  return {
    calls,
    async call(name, args, opts) {
      calls.push({ name, args, opts })
      if (name === 'coderef_scan') {
        if (reply instanceof Error) throw reply
        return typeof reply === 'function' ? reply() : reply
      }
      return {}
    },
  }
}

/** 只回答记忆巡检的假内核。 */
function dreamBackend(reply) {
  const calls = []
  return {
    calls,
    available: true,
    error: '',
    start: async () => true,
    async call(name, args, opts) {
      calls.push({ name, args, opts })
      return typeof reply === 'function' ? reply(name, args) : reply
    },
  }
}

function memoryResident(backend, extra = {}) {
  return createResident({
    backend,
    projectRoot: () => '/p',
    log: quiet,
    minIntervalMs: 0,
    debounceMs: 0,
    memoryCheckIntervalMs: 0,
    memoryCheckDeadlineMs: 10_000,
    ...extra,
  })
}

console.log('\n# empty gate')

await check('health:10 + calls_edges:0 判不可评', () => {
  const gate = createEmptyGate()
  const verdict = gate.inspect({
    ok: true,
    graph_stats: { has_kg: true, nodes: 5, calls_edges: 0, modules_in_call_graph: 0, modules_total: 1 },
    summary: {
      health: 10, health_label: '优秀',
      cycles: 0, god_modules: 0, layer_violations: 0, large_modules: 0,
    },
  })
  assert.equal(verdict.usable, false)
  assert.match(verdict.degradedText, /不可评/)
})

await check('count:0 且无说明判不可用', () => {
  const verdict = createEmptyGate().inspect({ status: 'ok', count: 0 })
  assert.equal(verdict.usable, false)
  assert.equal(verdict.reason.length > 0, true)
})

await check('有调用边时放行', () => {
  const verdict = createEmptyGate().inspect({
    ok: true,
    graph_stats: { has_kg: true, nodes: 9, calls_edges: 42, modules_in_call_graph: 7 },
    summary: { health: 1, health_label: '堪忧' },
  })
  assert.equal(verdict.usable, true)
  assert.equal(verdict.degradedText, '')
})

console.log('\n# scan probe')

await check('限频窗口内第二次 refresh 不真调内核', async () => {
  const backend = scanBackend(scanResult())
  const probe = createScanProbe({ backend, projectRoot: '/p', log: quiet, options: { minIntervalMs: 60_000 } })
  await probe.refresh('first')
  await probe.refresh('second')
  assert.equal(backend.calls.filter(c => c.name === 'coderef_scan').length, 1)
  assert.equal(probe.status().polls, 1)
  probe.close()
})

await check('同一 file:line:rule 第二次不注入', async () => {
  const backend = scanBackend(scanResult())
  const probe = createScanProbe({ backend, projectRoot: '/p', log: quiet, options: { minIntervalMs: 0 } })
  await probe.refresh('first')
  const first = probe.summary()
  await probe.refresh('second')
  const second = probe.summary()
  assert.match(first, /危险命令执行/)
  assert.doesNotMatch(second, /危险命令执行/)
  assert.match(second, /这轮没有新冒出来的/)
  assert.equal(backend.calls.filter(c => c.name === 'coderef_scan').length, 2)
  probe.close()
})

await check('注入文本说清规模和后果，不再报「N 条/N 条」重复计数', async () => {
  const backend = scanBackend(scanResult())
  const probe = createScanProbe({ backend, projectRoot: '/p', log: quiet, options: { minIntervalMs: 0 } })
  await probe.refresh('first')
  // 改后：先说看了多少、再看几处要紧（可能被人钻空子），不出现「agent 维度」这种词
  assert.match(probe.summary(), /看了 12 个文件/)
  assert.match(probe.summary(), /可能被人钻空子/)
  assert.doesNotMatch(probe.summary(), /维度|高危 \d+ 条/)
  probe.close()
})

await check('失败不抛且 summary 为空串', async () => {
  const backend = scanBackend(new Error('kernel down'))
  const probe = createScanProbe({ backend, projectRoot: '/p', log: quiet, options: { minIntervalMs: 0 } })
  await assert.doesNotReject(() => probe.refresh('boom'))
  assert.equal(probe.summary(), '')
  assert.match(probe.status().lastError, /kernel down/)
  probe.close()
})

console.log('\n# deterministic memory check')

await check('后台化的记忆巡检轮询到终态才出结果', async () => {
  let polls = 0
  const backend = dreamBackend(name => {
    if (name === 'coderef_dream') return { status: 'running', task_id: 't-dream-1' }
    if (name === 'coderef_task_status') {
      polls += 1
      return polls < 2
        ? { status: 'running' }
        : {
          status: 'completed',
          content: JSON.stringify({
            status: 'completed', checked: 3, rejected: 0, downgraded: 0,
            self_proof: 0, unknown: 0, llm: { available: false },
          }),
        }
    }
    return {}
  })
  const resident = memoryResident(backend)
  resident.markDirty()
  await resident.checkMemory('test')
  assert.ok(polls >= 2, `expected at least two polls, got ${polls}`)
  assert.match(resident.summary(), /记忆复核：无失效/)
  resident.close()
})

await check('终态 running 不出结果', async () => {
  const backend = dreamBackend(name => {
    if (name === 'coderef_dream') return { status: 'running', task_id: 't-never' }
    if (name === 'coderef_task_status') return { status: 'running' }
    return {}
  })
  const resident = memoryResident(backend, { memoryCheckDeadlineMs: 40 })
  resident.markDirty()
  await resident.checkMemory('test')
  assert.doesNotMatch(resident.summary(), /记忆复核：|无失效/)
  assert.match(resident.status().checkError, /exceeded|未结束/)
  resident.close()
})

await check('checked 缺失或为 0 时不注入记忆无问题', async () => {
  for (const checked of [undefined, 0]) {
    const inner = { rejected: 0, downgraded: 0, self_proof: 0, unknown: 0 }
    if (checked !== undefined) inner.checked = checked
    const backend = dreamBackend(name => name === 'coderef_dream'
      ? { status: 'completed', content: JSON.stringify(inner) }
      : {})
    const resident = memoryResident(backend)
    resident.markDirty()
    await resident.checkMemory('test')
    assert.doesNotMatch(resident.summary(), /记忆无问题|无失效/)
    assert.equal(resident.status().lastCheck.degraded, true)
    resident.close()
  }
})

console.log('\n# change_guard 未执行不得冒充通过')

/** 只回答 change_guard 的假内核。 */
function guardBackend(reply) {
  return {
    available: true,
    error: '',
    start: async () => true,
    async call(name) {
      if (name === 'coderef_change_guard') return reply
      return {}
    },
  }
}

function guardResident(backend) {
  return createResident({
    backend,
    projectRoot: () => '/p',
    log: quiet,
    minIntervalMs: 0,
    debounceMs: 0,
    memoryCheck: false,
  })
}

/** 审计报告 §P0-01 记录的真实内核回包（逐字段照抄）。 */
const NO_BASELINE = {
  findings: [],
  summary: '退化检测未执行：未提供 diff，也未提供 baseline_dir，且无法从 git 历史自动提取基线改动。',
  degraded: false,
  source: 'no-baseline',
  git_ready: true,
  health_baseline: null,
  action: 'guard',
}

await check('真实 no-baseline 回包不注入「通过」', async () => {
  const resident = guardResident(guardBackend(NO_BASELINE))
  resident.markDirty()
  await resident.consolidate('probe')
  const line = resident.summary()
  assert.doesNotMatch(line, /通过/)
  assert.match(line, /深检未执行/)
  assert.match(line, /未提供 diff/)
  assert.equal(resident.status().last.executed, false, '未执行必须标记 executed=false')
  assert.equal(resident.status().last.degraded, true, '未执行必须标记 degraded=true')
  resident.close()
})

await check('缺 source 且 findings 为空时不判通过', async () => {
  const resident = guardResident(guardBackend({ findings: [], summary: '' }))
  resident.markDirty()
  await resident.consolidate('probe')
  assert.doesNotMatch(resident.summary(), /通过/)
  assert.match(resident.summary(), /深检未确认/)
  resident.close()
})

await check('status:ok / completed 不能替代 source 判通过', async () => {
  for (const status of ['ok', 'completed', 'success', 'done']) {
    const resident = guardResident(guardBackend({ status, findings: [], summary: '' }))
    resident.markDirty()
    await resident.consolidate('probe')
    assert.doesNotMatch(resident.summary(), /通过/, `status=${status} 不得判通过`)
    assert.match(resident.summary(), /深检未确认/, `status=${status}`)
    resident.close()
  }
})

await check('degraded=true 却无发现时不判通过', async () => {
  const resident = guardResident(guardBackend({ findings: [], degraded: true, source: 'diff' }))
  resident.markDirty()
  await resident.consolidate('probe')
  assert.doesNotMatch(resident.summary(), /通过/)
  assert.match(resident.summary(), /深检未确认/)
  resident.close()
})

await check('真正跑过的 diff 基线才判通过', async () => {
  const resident = guardResident(guardBackend({ findings: [], summary: '本次变更未检测到明显的代码退化。', source: 'diff' }))
  resident.markDirty()
  await resident.consolidate('probe')
  assert.match(resident.summary(), /深检通过/)
  assert.equal(resident.status().last.executed, true)
  assert.equal(resident.status().last.degraded, false)
  resident.close()
})

await check('findings 数组按长度计数，不产生 NaN', async () => {
  const resident = guardResident(guardBackend({
    findings: [{ tier: 'high' }, { tier: 'low' }],
    summary: '共 2 条',
    degraded: true,
    source: 'git-auto',
  }))
  resident.markDirty()
  await resident.consolidate('probe')
  assert.match(resident.summary(), /深检发现 2 条退化/)
  assert.doesNotMatch(resident.summary(), /NaN/)
  resident.close()
})

console.log(`\n${passed} checks passed\n`)
