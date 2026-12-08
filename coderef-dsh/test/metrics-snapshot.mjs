/**
 * 阶段五批次 J 的快照测试：零新依赖，临时目录。
 *
 * 覆盖：写入与路径、零分母照抄 value:null+reason、trustworthy:false 保留、
 * 同日覆盖、latest 读取、diff 五类输出（含退化为不可算的显著标注）、
 * 写失败只 warn 不抛、真实 collector 端到端。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMetricsCollector } from '../src/metrics/collector.js'
import { computeApproximations, computeIndicators } from '../src/metrics/indicators.js'
import { diffIndicators, renderDiff } from '../src/metrics/diff.js'
import { createSnapshotToolDefinition, createSnapshotWriter, renderSnapshot } from '../src/metrics/snapshot.js'
import { apply } from '../src/index.js'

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
  const dir = mkdtempSync(join(tmpdir(), 'dsh-snapshot-'))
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

/** 简单造两份不同形状的指标清单，供 diff 测试用。 */
function metric(name, value, extra = {}) {
  return { name, value, numerator: 1, denominator: 2, window: '7d', source_fields: [], ...extra }
}

console.log('\n# 1-4. 写入：路径、字段、零分母、不可信项、同日覆盖')
{
  const dir = tempDir()
  const writer = createSnapshotWriter({ dir: join(dir, '.coderef', 'dsh', 'metrics'), log: console })
  const indicators = [
    metric('可算指标', 0.5, { trustworthy: true }),
    metric('零分母指标', null, { numerator: 0, denominator: 0, reason: '不可算：分母为 0', trustworthy: true }),
    metric('不可信指标', 1.5, { numerator: 3, denominator: 2, reason: '不可信：分子大于分母', trustworthy: false }),
  ]
  const at = new Date(2026, 10, 27, 10, 0, 0)
  const result = writer.write(indicators, { notes: ['端到端验证'], at })

  check('write 后文件存在、路径含日期', () => {
    assert.equal(result.ok, true)
    assert.ok(existsSync(result.path))
    assert.match(result.path, /\d{4}-\d{2}-\d{2}\.json$/)
  })
  check('快照字段齐全，零分母仍是 value:null + reason（不是 0）', () => {
    const onDisk = JSON.parse(readFileSync(result.path, 'utf8'))
    for (const key of ['written_at', 'indicators', 'sample_sizes', 'unbound_sessions', 'notes']) {
      assert.ok(key in onDisk, `缺少字段 ${key}`)
    }
    assert.equal(onDisk.indicators.length, 3)
    const zero = onDisk.indicators.find(item => item.name === '零分母指标')
    assert.equal(zero.value, null)
    assert.equal(zero.numerator, 0)
    assert.equal(zero.denominator, 0)
    assert.match(zero.reason, /不可算/)
    assert.notEqual(zero.value, 0)
  })
  check('trustworthy:false 的项原样保留（快照是证据）', () => {
    const onDisk = JSON.parse(readFileSync(result.path, 'utf8'))
    const distrust = onDisk.indicators.find(item => item.name === '不可信指标')
    assert.equal(distrust.trustworthy, false)
    assert.equal(distrust.value, 1.5)
    assert.match(distrust.reason, /不可信/)
    assert.deepEqual(onDisk.notes, ['端到端验证'])
  })
  check('同日二次 write 覆盖且 written_at 更新', () => {
    const later = new Date(2026, 10, 27, 12, 0, 0)
    const second = writer.write([metric('另一个指标', 0.25)], { at: later })
    assert.equal(second.ok, true)
    assert.equal(second.path, result.path, '同一天应覆盖同一文件')
    const onDisk = JSON.parse(readFileSync(second.path, 'utf8'))
    assert.equal(onDisk.written_at, later.toISOString())
    assert.equal(onDisk.indicators.length, 1)
    assert.deepEqual(writer.dates(), ['2026-11-27'])
  })
}

console.log('\n# 5. latest() 读到最新')
{
  const dir = tempDir()
  const writer = createSnapshotWriter({ dir })
  check('无快照时 latest() 为 null，不造空快照', () => {
    assert.equal(writer.latest(), null)
  })
  writer.write([metric('昨天', 0.1)], { at: new Date(2026, 10, 26, 9, 0, 0) })
  writer.write([metric('今天', 0.2)], { at: new Date(2026, 10, 27, 9, 0, 0) })
  check('latest() 返回日期最大的那份', () => {
    const latest = writer.latest()
    assert.equal(latest.indicators[0].name, '今天')
    assert.equal(latest.indicators[0].value, 0.2)
  })
}

console.log('\n# 6-8. diff 五类输出')
{
  const previous = {
    written_at: '2026-11-26T00:00:00.000Z',
    indicators: [
      metric('变好', 0.4),
      metric('变差', 0.8),
      metric('变为可算', null, { reason: '不可算：分母为 0' }),
      metric('退化为不可算', 0.6),
      metric('持续不可算', null, { reason: '不可算：无数据' }),
      metric('要消失', 0.3),
    ],
  }
  const current = [
    metric('变好', 0.5),
    metric('变差', 0.7),
    metric('变为可算', 0.25, { numerator: 1, denominator: 4 }),
    metric('退化为不可算', null, { reason: '不可算：窗口内没有已绑定任务范围的会话' }),
    metric('持续不可算', null, { reason: '不可算：无数据' }),
    metric('新出现', 0.1),
  ]
  const diff = diffIndicators(previous.indicators, current)
  check('null→数值 = became_computable，数值变化进 changed', () => {
    assert.deepEqual(diff.became_computable, [
      { name: '变为可算', from: null, to: 0.25, numerator: 1, denominator: 4 },
    ])
    assert.deepEqual(diff.changed, [
      { name: '变好', from: 0.4, to: 0.5 },
      { name: '变差', from: 0.8, to: 0.7 },
    ])
  })
  check('数值→null = became_uncomputable 且显著标注', () => {
    assert.equal(diff.became_uncomputable.length, 1)
    const item = diff.became_uncomputable[0]
    assert.equal(item.name, '退化为不可算')
    assert.equal(item.from, 0.6)
    assert.equal(item.to, null)
    assert.equal(item.significant, true)
    const text = renderDiff(diff, { previousDate: '2026-11-26' })
    assert.match(text, /⚠ 退化为不可算/)
    assert.ok(text.indexOf('⚠ 退化为不可算') < text.indexOf('数值变化'), '退化为不可算应置顶')
  })
  check('新增/消失指标名、持续不可算附 reason', () => {
    assert.deepEqual(diff.added, ['新出现'])
    assert.deepEqual(diff.removed, ['要消失'])
    assert.deepEqual(diff.still_uncomputable, [
      { name: '持续不可算', reason: '不可算：无数据' },
    ])
  })
}

console.log('\n# 9. 写失败不抛（只 warn）')
{
  const dir = tempDir()
  // 父路径是一个文件：mkdir 必然失败，且不依赖平台特定的错误码。
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, 'not a directory', 'utf8')
  const warnings = []
  const writer = createSnapshotWriter({ dir: join(blocker, 'metrics'), log: { warn: msg => warnings.push(msg) } })
  check('write 返回 ok:false + warn，不抛异常', () => {
    const result = writer.write([metric('无论如何', 0.5)])
    assert.equal(result.ok, false)
    assert.ok(result.error.length > 0)
    assert.ok(warnings.some(msg => msg.includes('写入失败')))
  })
}

console.log('\n# 10. 真实 collector 端到端（guard JSONL + binding + stage + audit）')
{
  const dir = tempDir()
  const session = 's1'
  writeJsonl(join(dir, '.coderef', 'audit_log', 'dsh-guard.jsonl'), [
    { ts: now(), session, kind: 'guard_denial', rule_id: 'L0-1', intent_id: 'I-1', tool: 'write' },
    { ts: now(), session: 's3', kind: 'guard_denial', rule_id: 'CHANGE-01', intent_id: '', tool: 'shell' },
  ])
  writeJson(join(dir, '.coderef', 'dsh', 'intent', `${session}.json`), {
    session, intent_id: 'I-1', tier: 'L0', work_item_id: 'w1', bound_at: now(),
  })
  writeJsonl(join(dir, '.coderef', 'dsh', 'stage', `${encodeURIComponent(session)}.jsonl`), [
    { ts: now(), session, stage: 'verify-advance', attempt: 1, state: 'confirmed', confirmed: true },
  ])
  writeJsonl(join(dir, '.coderef', 'audit_log', '20261127.jsonl'), [
    { ts: now(), session, tool: 'write', gate: { result: 'miss', hits: [] } },
    { ts: now(), session: 'dispatcher', tool: 'coderef_dispatch_metrics', dispatcher: { total: 4, by_status: { completed: 3, error: 1 } } },
  ])

  const collector = createMetricsCollector({ root: dir, gitRunner: () => 'a.js\nb.js\na.js\n' })
  const raw = collector.collectRaw()
  const indicators = [...computeIndicators(raw), ...computeApproximations(raw)]
  assert.equal(indicators.length, 8)

  const writer = createSnapshotWriter({ dir: join(dir, '.coderef', 'dsh', 'metrics'), log: console })
  const result = writer.write(indicators, { raw })
  assert.equal(result.ok, true)

  const onDisk = JSON.parse(readFileSync(result.path, 'utf8'))
  check('8 个指标全部落盘，含本名与近似口径', () => {
    const names = onDisk.indicators.map(item => item.name)
    for (const name of ['规范遵守率', '跑偏率', '返工率', '验一次通过率', 'kernel_gate_pass_rate', 'task_abnormal_terminal_rate', 'in_turn_rewrite_rate', 'task_completion_rate']) {
      assert.ok(names.includes(name), `${name} 缺失`)
    }
    assert.equal(onDisk.indicators.find(item => item.name === '返工率').value, 0.5)
    assert.equal(onDisk.indicators.find(item => item.name === '跑偏率').value, 1)
  })
  check('sample_sizes 记录各数据源行数，unbound_sessions 来自真实 guard 证据', () => {
    assert.equal(onDisk.sample_sizes.guard_events, 2)
    assert.equal(onDisk.sample_sizes.bindings, 1)
    assert.equal(onDisk.sample_sizes.audit_records, 2)
    assert.equal(onDisk.sample_sizes.git_files, 3)
    assert.equal(onDisk.sample_sizes.stage_events, 1)
    assert.equal(onDisk.sample_sizes.dispatcher_total, 4)
    assert.deepEqual(onDisk.unbound_sessions, ['s3'])
  })
  check('零分母的验一次通过率在本份里可算、回合内改写率仍不可算（照抄 null+reason）', () => {
    const inTurn = onDisk.indicators.find(item => item.name === 'in_turn_rewrite_rate')
    assert.equal(inTurn.value, null)
    assert.match(inTurn.reason, /不可算/)
    const firstPass = onDisk.indicators.find(item => item.name === '验一次通过率')
    assert.equal(firstPass.value, 1)
    assert.equal(firstPass.numerator, 1)
    assert.equal(firstPass.denominator, 1)
  })
  check('diffWith 对真实数据：与刚写的快照对比无变化，渲染文本不出现假健康', () => {
    const fresh = [...computeIndicators(raw), ...computeApproximations(raw)]
    const diff = writer.diffWith(onDisk, fresh)
    assert.deepEqual(diff.changed, [])
    assert.deepEqual(diff.became_uncomputable, [])
    assert.deepEqual(diff.became_computable, [])
    const text = renderDiff(diff)
    assert.match(text, /无变化/)
    assert.doesNotMatch(text, /健康|良好|达标/)
  })
  check('renderSnapshot 输出中文摘要且不把不可算渲染成 0%', () => {
    const text = renderSnapshot(onDisk)
    assert.match(text, /in_turn_rewrite_rate（近似口径）：不可算/)
    assert.match(text, /无绑定会话（不进跑偏率分母）：s3/)
  })
}

console.log('\n# 11. 工具接线与执行')
{
  const here = dirname(dirname(fileURLToPath(import.meta.url)))
  const definitions = []
  const ctx = {
    tools: { guard() {}, register(definition) { definitions.push(definition) } },
    on() {},
    effect() {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  await checkAsync('假 ctx 上默认注册，schema / 文案合规', async () => {
    await apply(ctx, { projectRoot: tempDir(), intentDir: join(here, 'intent'), kernel: false })
    const definition = definitions.find(item => item.name === 'coderef_metrics_snapshot')
    assert.ok(definition, '默认应注册 coderef_metrics_snapshot')
    assert.match(definition.description, /快照/)
    assert.deepEqual(Object.keys(definition.parameters.properties), ['action'])
    assert.deepEqual(definition.output.schema.required, ['report'])
  })
  await checkAsync('action=latest 在无快照时输出中文提示，不抛', async () => {
    const definition = createSnapshotToolDefinition({ root: tempDir() })
    const value = await definition.execute({ action: 'latest' })
    assert.match(value.report, /尚无快照/)
  })
  await checkAsync('action=diff 在无快照时输出对比文本，不抛', async () => {
    const definition = createSnapshotToolDefinition({ root: tempDir() })
    const value = await definition.execute({ action: 'diff' })
    assert.match(value.report, /对比/)
  })
  await checkAsync('action=write 写入后 latest 能读到，diff 无退化', async () => {
    const root = tempDir()
    writeJson(join(root, '.coderef', 'dsh', 'intent', 'sx.json'), {
      session: 'sx', intent_id: 'I-9', tier: 'L1', work_item_id: 'w9', bound_at: now(),
    })
    const definition = createSnapshotToolDefinition({ root })
    const written = await definition.execute({ action: 'write' })
    assert.match(written.report, /已写入快照/)
    const latest = await definition.execute({ action: 'latest' })
    assert.match(latest.report, /度量快照/)
    const diff = await definition.execute({ action: 'diff' })
    assert.match(diff.report, /无变化/)
    assert.doesNotMatch(diff.report, /健康|良好|达标/)
  })
}

for (const dir of tempDirs) {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
}

console.log(`\n${passed} checks passed\n`)
