/**
 * 事件溯源 + 回放（6.6.41）：
 *
 * 钉住：
 *   - event-log：只追加 JSONL（events-YYYYMMDD.jsonl），seq 文件内递增；坏行读取时跳过计数；
 *     单文件超过 maxBytes 自动滚到 -2 文件（seq 重新从 1 起）；listEventFiles 按日期/序号排序；
 *   - replay：evidence_gate 重算 state/line 一致 → 0 漂移；被改过 → 报 diff（字段/记录值/重放值）；
 *     inject_relevance 只在 auto + 有用户消息时重算；其它 kind / 畸形事件计 skipped；
 *   - pre-step 接线：onEvent 收到 inject_relevance 与 evidence_gate 事件，回放零漂移；
 *     回调抛错不影响本轮注入；
 *   - CLI `scripts/replay-events.mjs`：无日志退出 2；有日志 --json 退出 0；被篡改的事件退出 1 并列出 diff。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { appendEvent, listEventFiles, readEventFile, readEventFiles } from '../src/replay/event-log.js'
import { replayEvents } from '../src/replay/replay.js'
import { createPreStepHandler } from '../src/context/index.js'
import { createMetricsCollector } from '../src/metrics/collector.js'

let passed = 0
const check = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, 'scripts', 'replay-events.mjs')
const tempDirs = []
const makeTemp = prefix => { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
process.on('exit', () => { for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }) } catch { /* 已删 */ } } })

console.log('\n# 1. 只追加事件日志（event-log）')

await check('appendEvent：写入 events-YYYYMMDD.jsonl，seq 从 1 递增、保留 ts/kind/payload', () => {
  const dir = makeTemp('coderef-events-')
  const now = Date.UTC(2026, 11, 31, 10, 0, 0)
  const a = appendEvent({ dir, event: { kind: 'evidence_gate', session: 's1', payload: { state: 'none' } }, now })
  const b = appendEvent({ dir, event: { kind: 'inject_relevance', session: 's1', payload: { mode: 'auto' } }, now })
  assert.equal(a.seq, 1)
  assert.equal(b.seq, 2)
  assert.equal(a.kind, 'evidence_gate')
  assert.ok(Number.isFinite(a.ts))
  const files = listEventFiles(dir)
  assert.equal(files.length, 1)
  assert.match(files[0], /events-20261231\.jsonl$/)
  const { events, bad } = readEventFile(files[0])
  assert.equal(bad, 0)
  assert.equal(events.length, 2)
  assert.equal(events[1].kind, 'inject_relevance')
  assert.equal(events[1].payload.mode, 'auto')
})

await check('坏行/空行读取时跳过并计数，不因一行坏拖垮全部；缺 kind 拒绝写入', () => {
  const dir = makeTemp('coderef-events-bad-')
  const now = Date.UTC(2026, 11, 31, 10, 0, 0)
  const first = appendEvent({ dir, event: { kind: 'k', payload: {} }, now })
  writeFileSync(first.file, `${readFileSync(first.file, 'utf8')}not-json\n{"noKind":1}\n\n{"seq":9,"ts":1,"kind":"ok"}\n`, 'utf8')
  const { events, bad } = readEventFile(first.file)
  assert.equal(bad, 2, '坏 JSON + 缺 kind 各算一条坏行')
  assert.equal(events.length, 2)
  assert.equal(events[1].kind, 'ok')
  assert.throws(() => appendEvent({ dir, event: { payload: {} }, now }), /kind/)
  assert.throws(() => appendEvent({ dir: '', event: { kind: 'k' } }), /目录/)
})

await check('滚动：写到数值最大序号文件；放不下才新开 -2（seq 从 1 起）；落盘 seq 与返回一致', () => {
  const dir = makeTemp('coderef-events-roll-')
  const now = Date.UTC(2026, 11, 31, 10, 0, 0)
  // 每条约 102 字节；maxBytes=210：主文件放得下 a#1 + b#2，放不下 c → -2 从 c#1 起，d 继续 -2#2。
  const a = appendEvent({ dir, event: { kind: 'a', payload: { text: 'x'.repeat(40) } }, now, maxBytes: 210 })
  const b = appendEvent({ dir, event: { kind: 'b', payload: { text: 'x'.repeat(40) } }, now, maxBytes: 210 })
  const c = appendEvent({ dir, event: { kind: 'c', payload: { text: 'x'.repeat(40) } }, now, maxBytes: 210 })
  const d = appendEvent({ dir, event: { kind: 'd' }, now, maxBytes: 210 })
  assert.deepEqual([a.seq, b.seq, c.seq, d.seq], [1, 2, 1, 2])
  assert.equal(a.file, b.file)
  assert.match(a.file, /events-20261231\.jsonl$/)
  assert.match(c.file, /events-20261231-2\.jsonl$/)
  assert.equal(c.file, d.file)
  const files = listEventFiles(dir)
  assert.deepEqual(files.map(f => f.split(/[\\/]/).pop()), ['events-20261231.jsonl', 'events-20261231-2.jsonl'])
  const base = readEventFile(files[0])
  assert.deepEqual(base.events.map(e => `${e.kind}#${e.seq}`), ['a#1', 'b#2'])
  const rolled = readEventFile(files[1])
  assert.deepEqual(rolled.events.map(e => `${e.kind}#${e.seq}`), ['c#1', 'd#2'], '新文件 seq 从 1 起且与返回值一致')
  assert.equal(rolled.bad, 0)
  assert.equal(rolled.events[0].seq, c.seq, '落盘 seq 必须等于返回的 seq')
  assert.equal(readEventFiles(files).events.length, 4)
})

await check('单条事件大于 16KB 尾部窗口：冷启动仍能从整文件找回 seq，不把序号重置为 1', () => {
  const dir = makeTemp('coderef-events-bigrec-')
  const now = Date.UTC(2026, 11, 31, 10, 0, 0)
  // 直接写一条超大事件（>16KB）模拟「文件里只有一条大记录，尾部 16KB 看不到完整 JSON」。
  const big = { seq: 1, ts: now, kind: 'big', payload: { text: 'x'.repeat(20 * 1024) } }
  const file = join(dir, 'events-20261231.jsonl')
  writeFileSync(file, `${JSON.stringify(big)}\n`, 'utf8')
  // 新 dir 不在 append 缓存里 → 冷启动走 lastSeqOf（尾部 16KB 找不到完整行 → 回退整文件读）。
  const next = appendEvent({ dir, event: { kind: 'after-big' }, now })
  assert.equal(next.seq, 2, '不能因为尾部窗口截断就把 seq 重置为 1')
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(e => e.seq), [1, 2])
})

await check('listEventFiles：按（日期，数值序号）排序（-10 在 -2 后、滚动文件在主文件后）；event 不能覆盖 seq/ts', () => {
  const dir = makeTemp('coderef-events-sort-')
  for (const n of ['events-20261231.jsonl', 'events-20261231-2.jsonl', 'events-20261231-10.jsonl', 'events-20261230.jsonl']) {
    writeFileSync(join(dir, n), '', 'utf8')
  }
  assert.deepEqual(listEventFiles(dir).map(f => f.split(/[\\/]/).pop()), [
    'events-20261230.jsonl',
    'events-20261231.jsonl',
    'events-20261231-2.jsonl',
    'events-20261231-10.jsonl',
  ])
  const d2 = makeTemp('coderef-events-order-')
  const now = Date.UTC(2026, 11, 31, 10, 0, 0)
  const r = appendEvent({ dir: d2, event: { kind: 'x', seq: 99, ts: 1 }, now })
  assert.equal(r.seq, 1, 'event 自带的 seq 不能覆盖补齐值')
  assert.equal(r.ts, now, 'event 自带的 ts 不能覆盖补齐值')
})

console.log('\n# 2. 判定回放（replay）')

const GATE_EVENT = {
  kind: 'evidence_gate',
  payload: {
    snapshot: { auditRan: true, stale: true, findings: 2, located: 2 },
    state: 'insufficient',
    line: '[证据不足] 最近一次审计已过期（数据不是现状） → 下一步：`coderef_audit`',
  },
}
const REL_EVENT = { kind: 'inject_relevance', payload: { mode: 'auto', latest: '帮我看看项目审计', related: true } }

await check('evidence_gate：重放与记录一致 → checked=1、0 漂移', () => {
  const r = replayEvents([GATE_EVENT])
  assert.equal(r.checked, 1)
  assert.equal(r.mismatched, 0)
  assert.deepEqual(r.diffs, [])
})

await check('evidence_gate：记录被改过（state/line 与重算不符）→ 报 diff，指明字段与记录值/重放值', () => {
  const tampered = { ...GATE_EVENT, payload: { ...GATE_EVENT.payload, state: 'sufficient' } }
  const r = replayEvents([tampered])
  assert.equal(r.checked, 1)
  assert.equal(r.mismatched, 1)
  assert.deepEqual(r.diffs[0], { index: 0, kind: 'evidence_gate', field: 'state', expected: 'sufficient', actual: 'insufficient' })
  const lineTamper = { ...GATE_EVENT, payload: { ...GATE_EVENT.payload, line: '随便写的行' } }
  const r2 = replayEvents([lineTamper])
  assert.equal(r2.mismatched, 1)
  assert.equal(r2.diffs[0].field, 'line')
})

await check('inject_relevance：auto + 有消息时重算 related；无关/相关都对得上才不报；篡改会被抓', () => {
  assert.equal(replayEvents([REL_EVENT]).mismatched, 0)
  const unrelated = { kind: 'inject_relevance', payload: { mode: 'auto', latest: '今天天气不错', related: false } }
  assert.equal(replayEvents([unrelated]).mismatched, 0)
  const tampered = { ...REL_EVENT, payload: { ...REL_EVENT.payload, related: false } }
  const r = replayEvents([tampered])
  assert.equal(r.mismatched, 1)
  assert.equal(r.diffs[0].field, 'related')
  // 旧格式带 latest（含空串）：仍要重放，不当成 skipped（6.7.3）
  const emptyLegacy = replayEvents([{ kind: 'inject_relevance', payload: { mode: 'auto', latest: '', related: null } }])
  assert.equal(emptyLegacy.checked, 1, '空 latest 的旧事件应计 checked')
  assert.equal(emptyLegacy.skipped, 0)
  assert.equal(emptyLegacy.mismatched, 0)
  const alwaysLegacy = replayEvents([{ kind: 'inject_relevance', payload: { mode: 'always', latest: '随便', related: null } }])
  assert.equal(alwaysLegacy.checked, 1)
  assert.equal(alwaysLegacy.mismatched, 0)
  assert.equal(replayEvents([{ kind: 'inject_relevance', payload: { mode: 'always', latest: '随便', related: true } }]).mismatched, 1, 'always 下 related 应为 null')
  assert.equal(replayEvents([{ kind: 'inject_relevance', payload: { mode: 'auto', latest: '', related: true } }]).mismatched, 1, '空 latest 时 related 应为 null')
})

await check('不认识的 kind / 畸形事件 → skipped（不假装通过、不抛错）', () => {
  const r = replayEvents([{ kind: 'something_new', payload: {} }, null, 42, { payload: {} }, GATE_EVENT])
  assert.equal(r.checked, 1)
  assert.equal(r.skipped, 4)
  assert.equal(r.mismatched, 0)
  assert.deepEqual(replayEvents(undefined), { checked: 0, skipped: 0, mismatched: 0, diffs: [] })
})

await check('畸形「已识别」事件（缺 payload / 非法 mode / 缺快照）→ skipped，不计 checked', () => {
  const r = replayEvents([
    { kind: 'inject_relevance' },
    { kind: 'inject_relevance', payload: { mode: 'weird', related: true } },
    { kind: 'inject_relevance', payload: { mode: 'auto', related: true } },
    { kind: 'evidence_gate' },
    { kind: 'evidence_gate', payload: { snapshot: { auditRan: false } } },
  ])
  assert.equal(r.checked, 0)
  assert.equal(r.skipped, 5)
  assert.equal(r.mismatched, 0)
})

await check('隐私格式（无原文，latestChars+sha1）：结构自洽通过；矛盾报 diff；不假装重算分类器', () => {
  const ok = { kind: 'inject_relevance', payload: { mode: 'auto', latestChars: 8, latestSha1: 'a'.repeat(40), related: true } }
  const rOk = replayEvents([ok])
  assert.equal(rOk.checked, 1)
  assert.equal(rOk.mismatched, 0)
  const noSha = { kind: 'inject_relevance', payload: { mode: 'auto', latestChars: 8, latestSha1: '', related: true } }
  const rSha = replayEvents([noSha])
  assert.equal(rSha.mismatched, 1)
  assert.equal(rSha.diffs[0].field, 'latestSha1')
  const alwaysTrue = { kind: 'inject_relevance', payload: { mode: 'always', latestChars: 8, latestSha1: 'a'.repeat(40), related: true } }
  const rMode = replayEvents([alwaysTrue])
  assert.equal(rMode.mismatched, 1)
  assert.equal(rMode.diffs[0].field, 'related')
  assert.equal(rMode.diffs[0].expected, null)
  assert.equal(replayEvents([{ kind: 'inject_relevance', payload: { mode: 'auto', latestChars: 0, latestSha1: '', related: null } }]).mismatched, 0)
  assert.equal(replayEvents([{ kind: 'inject_relevance', payload: { mode: 'auto', latestChars: 0, latestSha1: '', related: true } }]).mismatched, 1)
})

console.log('\n# 3. pre-step 接线（onEvent）与 CLI')

await check('pre-step 的 onEvent 收到 inject_relevance + evidence_gate 事件；回放零漂移', async () => {
  const events = []
  const EMPTY_SET = { dir: 'intent', missing: true, records: [], active: [], byId: new Map(), proposals: 0 }
  const handler = createPreStepHandler({
    intentSet: () => EMPTY_SET,
    maxBytes: 8000,
    oncePerTurn: false,
    injectMode: 'auto',
    readEvidenceGate: async () => ({ auditRan: true, stale: false, findings: 1, located: 1 }),
    onEvent: event => events.push(event),
  })
  const payload = {
    agent: { session: { id: 'replay-s' } }, turn: 1, step: 1, signal: { aborted: false },
    messages: [{ role: 'user', source: { kind: 'user' }, content: '帮我看看这个项目的审计结果' }],
  }
  const res = await handler(payload, async () => ({ kind: 'continue', messages: [] }))
  const kinds = events.map(e => e.kind)
  assert.ok(kinds.includes('inject_relevance'))
  assert.ok(kinds.includes('evidence_gate'))
  assert.ok(res.messages?.[0]?.content?.[0]?.text.length > 0)
  // 6.7.1 隐私：事件里不落用户消息原文，只留长度 + sha1 + 判定
  const rel = events.find(e => e.kind === 'inject_relevance')
  assert.equal(Object.prototype.hasOwnProperty.call(rel.payload, 'latest'), false, '默认不落用户消息原文')
  assert.equal(rel.payload.latestChars > 0, true)
  assert.match(rel.payload.latestSha1, /^[0-9a-f]{40}$/)
  assert.equal(JSON.stringify(events).includes('审计结果'), false, '事件 JSON 里不得出现消息原文')
  const replay = replayEvents(events)
  assert.equal(replay.mismatched, 0, JSON.stringify(replay.diffs))
  assert.equal(replay.checked, events.length)
})

await check('同一回合多次 pre-step 只发一条 inject_relevance；换了消息/回合才再发', async () => {
  const events = []
  const EMPTY_SET = { dir: 'intent', missing: true, records: [], active: [], byId: new Map(), proposals: 0 }
  const handler = createPreStepHandler({
    intentSet: () => EMPTY_SET,
    maxBytes: 8000,
    oncePerTurn: false,
    injectMode: 'auto',
    onEvent: event => events.push(event),
  })
  const mk = (turn, content) => ({
    agent: { session: { id: 'replay-dedupe' } }, turn, step: 1, signal: { aborted: false },
    messages: [{ role: 'user', source: { kind: 'user' }, content }],
  })
  const next = async () => ({ kind: 'continue', messages: [] })
  await handler(mk(1, '帮我看看这个项目的审计结果'), next)
  await handler(mk(1, '帮我看看这个项目的审计结果'), next)
  await handler(mk(1, '帮我看看这个项目的审计结果'), next)
  assert.equal(events.filter(e => e.kind === 'inject_relevance').length, 1, '同 turn 同消息只记一条')
  await handler(mk(2, '今天天气不错，随便聊聊'), next)
  await handler(mk(2, '今天天气不错，随便聊聊'), next)
  assert.equal(events.filter(e => e.kind === 'inject_relevance').length, 2, '换回合才再记一次（related=false）')
  assert.equal(events.filter(e => e.kind === 'inject_relevance')[1].payload.related, false)
})

await check('事件日志不污染 metrics：auditRecords 只认 YYYYMMDD.jsonl（旧目录里塞 events-*.jsonl 也不收）', () => {
  const root = makeTemp('coderef-events-metrics-')
  const auditDir = join(root, '.coderef', 'audit_log')
  mkdirSync(auditDir, { recursive: true })
  writeFileSync(join(auditDir, '20261231.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), session: 's1', kind: 'audit' })}\n`, 'utf8')
  // 真实接线：事件写在新目录 .coderef/dsh/events/
  appendEvent({ dir: join(root, '.coderef', 'dsh', 'events'), event: GATE_EVENT, now: Date.now() })
  appendEvent({
    dir: join(root, '.coderef', 'dsh', 'events'),
    event: { kind: 'inject_relevance', payload: { mode: 'auto', latestChars: 2, latestSha1: 'a'.repeat(40), related: true } },
    now: Date.now(),
  })
  // 旧布局（audit_log/events-*.jsonl）也不该被当内核审计记录
  writeFileSync(join(auditDir, 'events-20261231.jsonl'), `${JSON.stringify({ ts: 1, session: 's1', kind: 'inject_relevance' })}\n`, 'utf8')
  const collector = createMetricsCollector({ root, days: 7 })
  const records = collector.auditRecords()
  assert.equal(records.length, 1, 'auditRecords 只收 8 位日期命名的内核审计文件')
  assert.equal(records[0].kind, 'audit')
})

await check('onEvent 回调抛错不影响本轮注入（吞掉）', async () => {
  const EMPTY_SET = { dir: 'intent', missing: true, records: [], active: [], byId: new Map(), proposals: 0 }
  const handler = createPreStepHandler({
    intentSet: () => EMPTY_SET,
    maxBytes: 8000,
    oncePerTurn: false,
    injectMode: 'always',
    readEvidenceGate: async () => ({ auditRan: false }),
    onEvent: () => { throw new Error('disk full') },
  })
  const res = await handler(
    { agent: { session: { id: 'replay-throw' } }, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ kind: 'continue', messages: [] }),
  )
  assert.match(res.messages[0].content[0].text, /\[证据不足\]/)
})

await check('CLI：无日志退出 2；有日志 --json 退出 0（checked>0）；篡改后退出 1 并报 diff', () => {
  const root = makeTemp('coderef-replay-cli-')
  const none = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
  assert.equal(none.status, 2)
  assert.match(none.stderr, /replay-events:/)

  const dir = join(root, '.coderef', 'dsh', 'events')
  appendEvent({ dir, event: GATE_EVENT, now: Date.UTC(2026, 11, 31, 10, 0, 0) })
  appendEvent({ dir, event: REL_EVENT, now: Date.UTC(2026, 11, 31, 10, 0, 0) })
  const ok = spawnSync(process.execPath, [SCRIPT, root, '--json'], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  const parsed = JSON.parse(ok.stdout)
  assert.equal(parsed.events, 2)
  assert.equal(parsed.checked, 2)
  assert.equal(parsed.mismatched, 0)

  // 篡改一条事件里的 state，模拟「代码行为变了」
  const file = listEventFiles(dir)[0]
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  const ev = JSON.parse(lines[0])
  ev.payload.state = 'sufficient'
  lines[0] = JSON.stringify(ev)
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  const bad = spawnSync(process.execPath, [SCRIPT, root, '--json'], { encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.equal(JSON.parse(bad.stdout).mismatched, 1)
})

console.log(`\n${passed} checks passed`)
