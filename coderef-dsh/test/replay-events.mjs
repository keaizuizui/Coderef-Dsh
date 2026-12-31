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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { appendEvent, listEventFiles, readEventFile, readEventFiles } from '../src/replay/event-log.js'
import { replayEvents } from '../src/replay/replay.js'
import { createPreStepHandler } from '../src/context/index.js'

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

await check('超过 maxBytes 自动滚到 -2 文件，序号从 1 重新起；listEventFiles 递归排序', () => {
  const dir = makeTemp('coderef-events-roll-')
  const now = Date.UTC(2026, 11, 31, 10, 0, 0)
  const first = appendEvent({ dir, event: { kind: 'a', payload: { text: 'x'.repeat(40) } }, now, maxBytes: 120 })
  const second = appendEvent({ dir, event: { kind: 'b', payload: { text: 'y'.repeat(40) } }, now, maxBytes: 120 })
  assert.equal(first.seq, 1)
  assert.equal(second.seq, 1, '新文件序号从 1 起')
  assert.notEqual(second.file, first.file)
  assert.match(second.file, /events-20261231-2\.jsonl$/)
  const files = listEventFiles(dir)
  assert.equal(files.length, 2)
  const all = readEventFiles(files)
  assert.equal(all.events.length, 2)
  assert.equal(all.bad, 0)
  assert.equal(appendEvent({ dir, event: { kind: 'c' }, now, maxBytes: 120 }).file, second.file, '未满则继续写当前文件')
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
  // 不适用：缺消息（related 应为 null）；always/off 不判
  assert.equal(replayEvents([{ kind: 'inject_relevance', payload: { mode: 'auto', latest: '', related: null } }]).mismatched, 0)
  assert.equal(replayEvents([{ kind: 'inject_relevance', payload: { mode: 'always', latest: '随便', related: null } }]).mismatched, 0)
  assert.equal(replayEvents([{ kind: 'inject_relevance', payload: { mode: 'always', latest: '随便', related: true } }]).mismatched, 1, 'always 下 related 应为 null')
})

await check('不认识的 kind / 畸形事件 → skipped（不假装通过、不抛错）', () => {
  const r = replayEvents([{ kind: 'something_new', payload: {} }, null, 42, { payload: {} }, GATE_EVENT])
  assert.equal(r.checked, 1)
  assert.equal(r.skipped, 4)
  assert.equal(r.mismatched, 0)
  assert.deepEqual(replayEvents(undefined), { checked: 0, skipped: 0, mismatched: 0, diffs: [] })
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
  const replay = replayEvents(events)
  assert.equal(replay.mismatched, 0, JSON.stringify(replay.diffs))
  assert.equal(replay.checked, events.length)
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

  const dir = join(root, '.coderef', 'audit_log')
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
