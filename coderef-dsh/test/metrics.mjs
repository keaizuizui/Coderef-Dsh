/**
 * 阶段四批次 D 的度量测试：零新依赖，临时目录造真实 JSONL / JSON。
 *
 * 覆盖：四个本名指标的零分母、真实分子分母、binding 边界、attempt 判定、
 * 四个改名近似口径、两套自洽检查、不读内核预计算命中率、工具在真 Host 注册。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { apply } from '../src/index.js'
import { createMetricsCollector } from '../src/metrics/collector.js'
import {
  computeApproximations,
  computeIndicators,
  createMetricsToolDefinition,
  finalizeMetric,
  renderReport,
} from '../src/metrics/indicators.js'

let passed = 0
/** @param {string} label @param {() => any} fn */
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
/** @param {string} label @param {() => any} fn */
const checkAsync = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const tempDirs = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-metrics-'))
  tempDirs.push(dir)
  return dir
}
const now = () => new Date().toISOString()

/** @param {string} file @param {Array<Record<string, any>>} records */
function writeJsonl(file, records) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n', 'utf8')
}
/** @param {string} file @param {any} value */
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

/**
 * 把证据写成真实文件，再让采集器从文件读回——测试覆盖采集器而不只是纯函数。
 * @param {{ guard?: any[], stage?: any[], bindings?: any[], audit?: any[], git?: string[], dispatcher?: any }} input
 */
function fixture({ guard = [], stage = [], bindings = [], audit = [], git = [], dispatcher } = {}) {
  const dir = tempDir()
  writeJsonl(join(dir, '.coderef', 'audit_log', 'dsh-guard.jsonl'), guard.map(event => ({ ts: now(), ...event })))

  /** @type {Map<string, any[]>} */
  const bySession = new Map()
  for (const event of stage) {
    const session = String(event.session ?? 'global')
    const list = bySession.get(session) ?? []
    list.push({ ts: now(), ...event })
    bySession.set(session, list)
  }
  for (const [session, records] of bySession) {
    writeJsonl(join(dir, '.coderef', 'dsh', 'stage', `${encodeURIComponent(session)}.jsonl`), records)
  }
  for (const binding of bindings) {
    writeJson(join(dir, '.coderef', 'dsh', 'intent', `${String(binding.session)}.json`), binding)
  }

  const auditWithTs = audit.map(record => ({ ts: now(), ...record }))
  if (dispatcher !== undefined) {
    auditWithTs.push({ ts: now(), session: 'dispatcher', tool: 'coderef_dispatch_metrics', dispatcher })
  }
  writeJsonl(join(dir, '.coderef', 'audit_log', '20260101.jsonl'), auditWithTs)

  const collector = createMetricsCollector({
    root: dir,
    gitRunner: () => git.map(path => `${path}\n`).join(''),
  })
  return { dir, raw: collector.collectRaw() }
}

const byName = (list, name) => list.find(metric => metric.name === name)

console.log('\n# 1. 四个本名指标：零分母一律不可算')
{
  const { raw } = fixture()
  const metrics = computeIndicators(raw)
  check('无数据时四个指标 value=null 且 reason 含不可算', () => {
    assert.equal(metrics.length, 4)
    for (const metric of metrics) {
      assert.equal(metric.value, null, `${metric.name} 应为 null`)
      assert.equal(metric.denominator, 0)
      assert.match(metric.reason ?? '', /不可算/)
      assert.equal(metric.trustworthy, true)
      assert.ok(Array.isArray(metric.source_fields) && metric.source_fields.length > 0)
    }
  })
  check('渲染文本里不出现 0% 或健康结论', () => {
    const text = renderReport(raw, 'indicators')
    assert.match(text, /规范遵守率：不可算/)
    assert.doesNotMatch(text, /规范遵守率：0%/)
    assert.doesNotMatch(text, /健康|良好|达标/)
  })
}

console.log('\n# 2. 规范遵守率：3 governed + 1 deny')
{
  const session = 's1'
  const { raw } = fixture({
    bindings: [{ session, intent_id: 'I-1', tier: 'L0', work_item_id: 'w1', bound_at: now() }],
    audit: [1, 2, 3].map(n => ({ session, tool: 'write', gate: { result: 'miss', hits: [] } })),
    guard: [{ session, kind: 'guard_denial', rule_id: 'L0-1', intent_id: 'I-1', tool: 'write' }],
  })
  const metric = byName(computeIndicators(raw), '规范遵守率')
  check('分子 2 / 分母 3 = 2/3，受约束调用来自已绑定会话', () => {
    assert.equal(metric.numerator, 2)
    assert.equal(metric.denominator, 3)
    assert.ok(Math.abs(metric.value - 2 / 3) < 1e-9)
    assert.equal(metric.trustworthy, true)
    assert.ok(metric.source_fields.includes('intent.session'))
    assert.ok(metric.source_fields.includes('dsh-guard.kind'))
  })
}

console.log('\n# 3. 跑偏率：只算有 binding 的会话，无绑定单列')
{
  const { raw } = fixture({
    bindings: [
      { session: 's1', intent_id: 'I-1', tier: 'L0', work_item_id: 'w1', bound_at: now() },
      { session: 's2', intent_id: 'I-2', tier: 'L1', work_item_id: 'w2', bound_at: now() },
    ],
    guard: [
      { session: 's1', kind: 'guard_denial', rule_id: 'L0-1' },
      { session: 's1', kind: 'guard_denial', rule_id: 'L0-1' },
      { session: 's3', kind: 'guard_denial', rule_id: 'CHANGE-01' },
    ],
  })
  const metric = byName(computeIndicators(raw), '跑偏率')
  check('分母=2（有绑定会话），分子=1，value=0.5', () => {
    assert.equal(metric.denominator, 2)
    assert.equal(metric.numerator, 1)
    assert.equal(metric.value, 0.5)
  })
  check('unboundSessions 单列，不进分母', () => {
    assert.deepEqual(metric.unboundSessions, ['s3'])
  })
}

console.log('\n# 4. 返工率：git 历史近似口径')
{
  const { raw } = fixture({ git: ['a.js\n', 'b.js\n', 'a.js\n'] })
  const metric = byName(computeIndicators(raw), '返工率')
  check('同一路径多轮修改 1 / 被改文件 2 = 0.5', () => {
    assert.equal(metric.numerator, 1)
    assert.equal(metric.denominator, 2)
    assert.equal(metric.value, 0.5)
    assert.equal(metric.caveat, 'git 历史近似口径')
  })
}

console.log('\n# 5. 验一次通过率：attempt=1 才算，重试不算')
{
  const { raw } = fixture({
    stage: [
      { session: 's1', stage: 'verify-advance', attempt: 1, state: 'confirmed', confirmed: true },
      { session: 's2', stage: 'verify-advance', attempt: 2, state: 'confirmed', confirmed: true },
      { session: 's3', stage: 'verify-advance', attempt: 1, state: 'adjusted', confirmed: false },
      { session: 's3', stage: 'verify-advance', attempt: 2, state: 'confirmed', confirmed: true },
      { session: 's4', stage: 'map-pipeline', attempt: 1, state: 'skipped', confirmed: false },
    ],
  })
  const metric = byName(computeIndicators(raw), '验一次通过率')
  check('分子 1 / 分母 4：重试通过、调整后通过、跳过都不算分子', () => {
    assert.equal(metric.numerator, 1)
    assert.equal(metric.denominator, 4)
    assert.equal(metric.value, 0.25)
    assert.ok(metric.source_fields.includes('stage.attempt'))
  })
}

console.log('\n# 6. 四个近似口径：改名并标注 isApproximation')
{
  const { raw } = fixture({
    audit: [
      { session: 's1', tool: 'write', gate: { result: 'miss', hits: [] } },
      { session: 's1', tool: 'write', gate: { result: 'miss', hits: [] } },
      { session: 's2', tool: 'write', gate: { result: 'hit', hits: ['G-A'] } },
    ],
    dispatcher: { total: 4, by_status: { completed: 3, error: 1 } },
  })
  const metrics = computeApproximations(raw)
  check('四个近似口径都带 isApproximation:true 与 proxyFor', () => {
    assert.equal(metrics.length, 4)
    const names = metrics.map(metric => metric.name)
    for (const name of ['kernel_gate_pass_rate', 'task_abnormal_terminal_rate', 'in_turn_rewrite_rate', 'task_completion_rate']) {
      assert.ok(names.includes(name), `${name} 缺失`)
    }
    for (const metric of metrics) {
      assert.equal(metric.isApproximation, true)
      assert.ok(metric.proxyFor && metric.proxyFor.length > 0)
      assert.doesNotMatch(metric.name, /规范遵守率|跑偏率|返工率|验一次通过率/)
    }
  })
  check('内核闸门通过率从原始计数重算为 2/3', () => {
    const metric = byName(metrics, 'kernel_gate_pass_rate')
    assert.equal(metric.numerator, 2)
    assert.equal(metric.denominator, 3)
    assert.ok(Math.abs(metric.value - 2 / 3) < 1e-9)
    assert.equal(metric.proxyFor, '规范遵守率')
  })
  check('非正常终态率 1/4、完成率 3/4，都不是本名指标', () => {
    assert.equal(byName(metrics, 'task_abnormal_terminal_rate').value, 0.25)
    assert.equal(byName(metrics, 'task_completion_rate').value, 0.75)
  })
  check('回合内改写率无落盘数据 → 不可算', () => {
    const metric = byName(metrics, 'in_turn_rewrite_rate')
    assert.equal(metric.value, null)
    assert.match(metric.reason ?? '', /不可算/)
  })
}

console.log('\n# 7. 自洽检查')
check('分子大于分母 → trustworthy:false', () => {
  const result = finalizeMetric({
    name: '测试指标', value: 1.5, numerator: 3, denominator: 2, window: '7d', source_fields: [],
  })
  assert.equal(result.trustworthy, false)
  assert.equal(result.reason, '不可信：分子大于分母')
})
check('分子/分母与 value 偏差 > 0.01 → trustworthy:false', () => {
  const result = finalizeMetric({
    name: '测试指标', value: 0.1, numerator: 9, denominator: 10, window: '7d', source_fields: [],
  })
  assert.equal(result.trustworthy, false)
  assert.match(result.reason ?? '', /重算结果不一致/)
})
check('零分母却输出非 null → 直接抛错', () => {
  assert.throws(
    () => finalizeMetric({ name: '测试指标', value: 0, numerator: 0, denominator: 0, window: '7d', source_fields: [] }),
    /零分母却输出了非 null/,
  )
})

console.log('\n# 8. 不读内核预计算的闸门命中率字段')
check('两个新源码文件都没有该字段的读取', () => {
  const here = dirname(dirname(fileURLToPath(import.meta.url)))
  for (const file of ['src/metrics/collector.js', 'src/metrics/indicators.js']) {
    const source = readFileSync(join(here, file), 'utf8')
    assert.ok(!source.includes('.hit_rate'), `${file} 不应读取内核预计算命中率字段`)
  }
})

console.log('\n# 9. 工具接线')
{
  const here = dirname(dirname(fileURLToPath(import.meta.url)))
  // 缺省取本仓库根，不再写死开发空间绝对路径：副本里跑时必须指向副本自己，
  // 否则借的是开发空间的构建产物（D37 / X9）。
  const dshRoot = process.env.DSH_ROOT ?? resolve(here, '..', '..')
  const hostModules = join(dshRoot, 'packages', 'core', 'tools', 'node_modules', '@deepseek-ai')
  const hasHarness = existsSync(join(hostModules, 'cordis', 'lib', 'index.js'))
  // 0.3 的宿主把 `definitions()` 换成了 `getAll()`；两代都认，免得换版本就整段跳过。
  const toolNames = registry => (typeof registry.getAll === 'function' ? registry.getAll() : registry.definitions()).map(t => t.name)
  // D43：副本没有 cordis/lib，真 Host 那一段整段不跑。若只是静默跳过，
  // 台账会把本文件记成 PASS，看的人以为「真 Host 已被验证」——覆盖归零却不可见。
  // 这里显式报出缺口：本文件其余断言仍然有效，所以不整文件 SKIP，但必须说出来。
  if (!hasHarness) {
    console.log(`  !! 覆盖缺口：${dshRoot} 下无 cordis/lib，`
      + `真 Host 段整段未执行（本文件记 PASS 但真 Host 覆盖为 0，D43）`)
  }

  await checkAsync('假 ctx 上默认注册，且 schema / 文案合规', async () => {
    const definitions = []
    const ctx = {
      tools: { guard() {}, register(definition) { definitions.push(definition) } },
      on() {},
      effect() {},
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    }
    await apply(ctx, { projectRoot: tempDir(), intentDir: join(here, 'intent'), kernel: false })
    const definition = definitions.find(item => item.name === 'coderef_metrics_report')
    assert.ok(definition, '默认应注册 coderef_metrics_report')
    assert.match(definition.description, /不可算/)
    assert.deepEqual(Object.keys(definition.parameters.properties), ['action'])
    assert.deepEqual(definition.output.schema.required, ['report'])
  })

  if (hasHarness) {
    const url = path => pathToFileURL(join(hostModules, path)).href
    const { Context } = await import(url('cordis/lib/index.js'))
    const kit = await import(url('dsh-agent-loop-testkit/lib/index.js'))
    const app = new Context()
    await kit.mountAgentLoopTestDependencies(app)
    await kit.mountAgentLoopTestHarness(app)
    await apply(app, { projectRoot: here, intentDir: join(here, 'intent'), kernel: false })

    await checkAsync('真 Host 接受工具 schema 并可执行（action=indicators）', async () => {
      const names = toolNames(app.tools)
      assert.ok(names.includes('coderef_metrics_report'), `未注册：${names.join(',')}`)
      const output = await app.tools.execute({
        calls: [{ id: 'm1', name: 'coderef_metrics_report', arguments: { action: 'indicators' } }],
        signal: new AbortController().signal,
      })
      assert.equal(output.results.length, 1)
      const result = output.results[0].result
      assert.equal(result.isError, false)
      assert.match(JSON.stringify(result), /规范遵守率/)
    })
  } else {
    await checkAsync('真 Host 不可用：定义本身可直接 execute 且输出中文', async () => {
      const definition = createMetricsToolDefinition({ root: tempDir() })
      const value = await definition.execute({ action: 'indicators' })
      assert.match(value.report, /规范遵守率.*不可算/)
    })
  }
}

for (const dir of tempDirs) {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
}

console.log(`\n${passed} checks passed\n`)
