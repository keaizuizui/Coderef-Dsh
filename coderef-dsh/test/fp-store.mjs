/**
 * fp-store 单测：指纹、匹配、过期、读取失败、提议箱。
 *
 * 这里钉住的是「宁可不抑制」与「读不出来必须报错」两条纪律：
 *   - 指纹失配 / 算不出来 → 不命中（不能让改动后的源码继续被旧指纹吞掉）；
 *   - 文件坏了 / 版本不认识 / 条目缺字段 → 抛错（不能静默当空表）；
 *   - 过期 → 只标注、不过滤；
 *   - 提议无过滤效力，转正回执只追加。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  FP_STORE_VERSION,
  FpStoreError,
  activeEntries,
  createFpMatcher,
  defaultExpiresAt,
  entryState,
  expiredEntries,
  filteredRatio,
  fingerprintForFinding,
  fingerprintOf,
  fpForFinding,
  fpLockPath,
  isReasonSubstantial,
  loadFpStore,
  locateSnippet,
  matchFp,
  normalizeSnippet,
  relPathOfFinding,
  ruleIdOfFinding,
  summarizeEntries,
  withFpLock,
  writeFpStore,
} from '../src/report/fp-store.js'
import { appendFpProposal, appendPromotion, readFpProposals } from '../src/report/fp-proposal.js'

let passed = 0
/** @param {string} label @param {() => void} fn */
function check(label, fn) {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 造临时项目，写入指定文件。 */
function project(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fp-store-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  return dir
}

const ISO_FUTURE = '2099-01-01T00:00:00.000Z'
const ISO_PAST = '2000-01-01T00:00:00.000Z'

/** @param {Partial<Record<string, any>>} overrides */
function entry(overrides = {}) {
  return {
    id: 'fp-1',
    kind: 'rule',
    rule_id: 'RULE-1',
    fingerprint: '',
    file: '',
    line_hint: 0,
    snippet: '',
    reason: '这是一条测试用的误报登记，理由足够长',
    source: 'human',
    evidence: '',
    created_by: 'test',
    created_at: '2026-12-17T00:00:00.000Z',
    expires_at: ISO_FUTURE,
    status: 'active',
    ...overrides,
  }
}

console.log('\n# 规范化与指纹')

check('normalizeSnippet 去注释、压缩空白、去首尾空白', () => {
  assert.equal(normalizeSnippet('  exec(a,   b)  // 注释\n'), 'exec(a, b)')
  assert.equal(normalizeSnippet('/* 块注释 */ const x = 1'), 'const x = 1')
  assert.equal(normalizeSnippet('# python 注释\nvalue = 1'), 'value = 1')
})

check('normalizeSnippet 截断到 200 字符', () => {
  assert.equal(normalizeSnippet('a'.repeat(500)).length, 200)
})

check('指纹是 16 位十六进制且可复现', () => {
  const input = { ruleId: 'RULE-1', relPath: 'src/a.js', snippet: 'exec(a, b)' }
  const first = fingerprintOf(input)
  assert.match(first, /^[0-9a-f]{16}$/)
  assert.equal(fingerprintOf(input), first)
})

check('规则/路径/片段任一变化，指纹就变', () => {
  const base = { ruleId: 'RULE-1', relPath: 'src/a.js', snippet: 'exec(a, b)' }
  const values = new Set([
    fingerprintOf(base),
    fingerprintOf({ ...base, ruleId: 'RULE-2' }),
    fingerprintOf({ ...base, relPath: 'src/b.js' }),
    fingerprintOf({ ...base, snippet: 'exec(a, c)' }),
  ])
  assert.equal(values.size, 4)
})

check('注释与空白变化不影响指纹', () => {
  const a = fingerprintOf({ ruleId: 'R', relPath: 'a.js', snippet: 'exec(a,   b) // x' })
  const b = fingerprintOf({ ruleId: 'R', relPath: 'a.js', snippet: ' exec(a, b) ' })
  assert.equal(a, b)
})

check('line_hint 附近多命中时，locateSnippet 取最近的一处', () => {
  const text = ['target()', 'other()', 'target()', 'target()'].join('\n')
  assert.equal(locateSnippet(text, 'target()', 3).line, 3)
  assert.equal(locateSnippet(text, 'target()', 4).line, 4)
  assert.equal(locateSnippet(text, 'missing()', 1), null)
})

console.log('\n# 读取与校验')

check('文件不存在 = 还没登记（空表），不是错误', () => {
  const dir = project()
  const store = loadFpStore({ root: dir })
  assert.equal(store.exists, false)
  assert.deepEqual(store.entries, [])
  assert.equal(store.version, FP_STORE_VERSION)
})

check('JSON 损坏必须抛错（不能静默当空表）', () => {
  const dir = project({ '.coderef/dsh/false-positives.json': '{ broken' })
  assert.throws(() => loadFpStore({ root: dir }), /误报登记文件损坏/)
})

check('版本不认识必须抛错', () => {
  const dir = project({
    '.coderef/dsh/false-positives.json': JSON.stringify({ version: 99, entries: [] }),
  })
  assert.throws(() => loadFpStore({ root: dir }), /版本不认识/)
})

check('条目缺 expires_at / reason / fingerprint 结构错误必须抛错', () => {
  const cases = [
    entry({ expires_at: '' }),
    entry({ reason: '' }),
    entry({ kind: 'occurrence', fingerprint: 'zz' }),
    entry({ kind: 'rule', rule_id: '' }),
  ]
  for (const bad of cases) {
    const dir = project({
      '.coderef/dsh/false-positives.json': JSON.stringify({ version: 1, entries: [bad] }),
    })
    assert.throws(() => loadFpStore({ root: dir }), /误报登记结构不对/)
  }
})

check('重复 id 必须抛错', () => {
  const dir = project({
    '.coderef/dsh/false-positives.json': JSON.stringify({
      version: 1, entries: [entry({ id: 'same' }), entry({ id: 'same' })],
    }),
  })
  assert.throws(() => loadFpStore({ root: dir }), /重复 id/)
})

check('写入后可读回，且原子写入不留下半截', () => {
  const dir = project()
  writeFpStore({ root: dir, entries: [entry()] })
  const store = loadFpStore({ root: dir })
  assert.equal(store.entries.length, 1)
  assert.equal(store.entries[0].id, 'fp-1')
})

check('写临时文件用唯一名字（不再是固定 .tmp），成功后目录里不留临时文件', () => {
  const dir = project()
  const storePath = join(dir, '.coderef', 'dsh', 'false-positives.json')
  const written = []
  const spy = {
    mkdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync: (path, data, encoding) => {
      written.push(path)
      return writeFileSync(path, data, encoding)
    },
  }
  writeFpStore({ root: dir, fs: spy, entries: [entry()] })
  assert.equal(written.length, 1)
  assert.notEqual(written[0], `${storePath}.tmp`, '临时文件名不能是固定的 .tmp')
  assert.match(written[0], /false-positives\.json\.\d+\.\d+\.[0-9a-f]+\.tmp$/)
  assert.deepEqual(readdirSync(join(dir, '.coderef', 'dsh')), ['false-positives.json'])
  assert.equal(loadFpStore({ root: dir }).entries.length, 1)
})

check('写后回读发现落盘内容与本次写入不一致 → 抛 FpStoreError（不静默当成功）', () => {
  const dir = project()
  let reads = 0
  const tamper = {
    mkdirSync,
    renameSync,
    unlinkSync,
    writeFileSync,
    readFileSync: () => {
      reads += 1
      if (reads === 1) {
        const error = new Error('ENOENT: no such file')
        error.code = 'ENOENT'
        throw error
      }
      // 回读时返回一份空表：模拟并发写者覆盖掉了本次结果。
      return JSON.stringify({ version: 1, entries: [] })
    },
  }
  assert.throws(() => writeFpStore({ root: dir, fs: tamper, entries: [entry()] }), /回读不一致/)
})

check('rename 失败时清理本次唯一临时文件并抛 FpStoreError', () => {
  const dir = project()
  const failing = {
    mkdirSync,
    readFileSync,
    unlinkSync,
    writeFileSync,
    renameSync: () => { throw new Error('EACCES: rename denied') },
  }
  assert.throws(() => writeFpStore({ root: dir, fs: failing, entries: [entry()] }), /误报登记写入失败/)
  assert.deepEqual(readdirSync(join(dir, '.coderef', 'dsh')), [])
})

console.log('\n# 匹配语义')

check('rule 条目：只要规则相同就命中（不看文件）', () => {
  const e = entry({ kind: 'rule' })
  assert.equal(matchFp(e, { rule: 'RULE-1', file: 'any.js', line: 9 }), true)
  assert.equal(matchFp(e, { rule: 'RULE-2', file: 'any.js', line: 9 }), false)
})

check('file 条目：文件要相同，带 rule_id 时再按规则收窄', () => {
  const onlyFile = entry({ kind: 'file', file: 'src/a.js', rule_id: '' })
  assert.equal(matchFp(onlyFile, { rule: 'ANY-1', file: 'src/a.js', line: 1 }), true)
  assert.equal(matchFp(onlyFile, { rule: 'ANY-1', file: 'src/b.js', line: 1 }), false)
  // 同为相对路径时不能被「后缀相同」误判成同一文件
  assert.equal(matchFp(onlyFile, { rule: 'ANY-1', file: 'lib/src/a.js', line: 1 }), false)
  const narrowed = entry({ kind: 'file', file: 'src/a.js', rule_id: 'RULE-1' })
  assert.equal(matchFp(narrowed, { rule: 'RULE-1', file: 'src/a.js' }), true)
  assert.equal(matchFp(narrowed, { rule: 'RULE-2', file: 'src/a.js' }), false)
})

check('occurrence 条目：指纹一致才命中；源码改动后失配就放行', () => {
  const dir = project({
    'src/a.js': "execFileSync('rm', ['-rf', path])\n",
    'src/b.js': 'execSync(`rm -rf ${path}`)\n',
  })
  const fingerprint = fingerprintForFinding({ rule: 'RULE-1', file: 'src/a.js', line: 1 }, { root: dir })
  assert.match(fingerprint, /^[0-9a-f]{16}$/)
  const e = entry({ kind: 'occurrence', fingerprint, file: 'src/a.js', line_hint: 1 })
  assert.equal(matchFp(e, { rule: 'RULE-1', file: 'src/a.js', line: 1 }, { root: dir }), true)
  // 同一规则、不同文件/不同片段：指纹不同 → 不抑制
  assert.equal(matchFp(e, { rule: 'RULE-1', file: 'src/b.js', line: 1 }, { root: dir }), false)
})

check('文件读不到时指纹算不出来 → 不命中（宁可不抑制）', () => {
  const dir = project()
  const e = entry({ kind: 'occurrence', fingerprint: '0123456789abcdef', file: 'missing.js' })
  assert.equal(matchFp(e, { rule: 'RULE-1', file: 'missing.js', line: 1 }, { root: dir }), false)
})

check('disabled 条目永不命中；expired 条目不算生效但可被识别', () => {
  const disabled = entry({ status: 'disabled' })
  const expired = entry({ status: 'active', expires_at: ISO_PAST })
  const finding = { rule: 'RULE-1', file: 'a.js', line: 1 }
  assert.equal(matchFp(disabled, finding), false)
  assert.equal(matchFp(expired, finding), true) // 匹配仍成立，状态由调用方区分
  assert.equal(entryState(expired), 'expired')
  assert.equal(activeEntries([expired]).length, 0)
  assert.equal(expiredEntries([expired]).length, 1)
})

check('createFpMatcher：active 过滤、过期单列、读失败抛错', () => {
  const dir = project({
    '.coderef/dsh/false-positives.json': JSON.stringify({
      version: 1,
      entries: [entry({ id: 'live' }), entry({ id: 'old', expires_at: ISO_PAST })],
    }),
  })
  const matcher = createFpMatcher({ root: dir })
  assert.equal(matcher.active.length, 1)
  assert.equal(matcher.expired.length, 1)
  assert.equal(matcher.match({ rule: 'RULE-1' })?.id, 'live')
  assert.equal(matcher.expiredMatch({ rule: 'RULE-1' })?.id, 'old')
})

check('fpForFinding 只返回生效条目', () => {
  const dir = project()
  const live = entry({ id: 'live' })
  const old = entry({ id: 'old', expires_at: ISO_PAST })
  assert.equal(fpForFinding({ rule: 'RULE-1' }, [old, live], { root: dir })?.id, 'live')
  assert.equal(fpForFinding({ rule: 'NOPE' }, [old, live], { root: dir }), null)
})

console.log('\n# 统计与预算')

check('summarizeEntries 按状态/粒度计数', () => {
  const summary = summarizeEntries([
    entry({ id: 'a' }),
    entry({ id: 'b', status: 'disabled' }),
    entry({ id: 'c', expires_at: ISO_PAST }),
    entry({ id: 'd', kind: 'file', file: 'x.js' }),
  ])
  assert.deepEqual(summary.byState, { active: 2, expired: 1, disabled: 1 })
  assert.deepEqual(summary.byKind, { occurrence: 0, rule: 3, file: 1 })
})

check('filteredRatio：有 findings 才算，分子分母自洽', () => {
  const dir = project()
  const entries = [entry({ id: 'r1' })]
  const findings = [
    { rule: 'RULE-1' },
    { rule: 'RULE-2' },
    { rule: 'RULE-1' },
    { rule: 'RULE-3' },
  ]
  const ratio = filteredRatio(findings, entries, { root: dir })
  assert.equal(ratio.total, 4)
  assert.equal(ratio.matched, 2)
  assert.equal(ratio.ratio, 0.5)
  assert.equal(filteredRatio([], entries, { root: dir }), null)
})

check('reason 门槛：11 字不行，12 字可以', () => {
  assert.equal(isReasonSubstantial('一二三四五六七八九十一'), false)
  assert.equal(isReasonSubstantial('一二三四五六七八九十一二'), true)
})

check('defaultExpiresAt 默认 +180 天', () => {
  const now = Date.parse('2026-12-17T00:00:00.000Z')
  const expires = Date.parse(defaultExpiresAt(now))
  assert.equal(expires, now + 180 * 24 * 60 * 60 * 1000)
})

console.log('\n# 路径与规则 ID')

check('相对路径归一（反斜杠、./）', () => {
  assert.equal(relPathOfFinding({ file: './src\\a.js' }, '/proj'), 'src/a.js')
  assert.equal(relPathOfFinding({ file: '/proj/src/a.js' }, '/proj'), 'src/a.js')
})

check('规则 ID：显式字段优先，其次标题方括号', () => {
  assert.equal(ruleIdOfFinding({ rule: 'RULE-1' }), 'RULE-1')
  assert.equal(ruleIdOfFinding({ title: '[RULE-2] 标题' }), 'RULE-2')
  assert.equal(ruleIdOfFinding({ id: 'uuid-1234' }), '')
})

console.log('\n# 提议箱（无过滤效力）')

check('提议缺 evidence / confidence 越界直接拒绝', () => {
  const dir = project()
  assert.equal(appendFpProposal({ root: dir, proposal: { rule_id: 'RULE-1', reason: 'x', confidence: 0.5 } }).ok, false)
  assert.equal(appendFpProposal({
    root: dir,
    proposal: { rule_id: 'RULE-1', reason: 'x', evidence: 'y', confidence: 2 },
  }).ok, false)
})

check('合法提议追加成功，且在待转正列表里', () => {
  const dir = project()
  const result = appendFpProposal({
    root: dir,
    proposal: {
      rule_id: 'RULE-1',
      reason: '这处判据在本项目不成立（疑似误报）',
      evidence: 'src/a.js:3 参数数组调用',
      confidence: 0.7,
      proposed_by: 'agent',
    },
  })
  assert.equal(result.ok, true)
  const box = readFpProposals({ root: dir })
  assert.equal(box.ok, true)
  assert.equal(box.pending.length, 1)
  assert.equal(box.pending[0].id, result.id)
})

check('转正回执让提议离开待办，且只追加不删记录', () => {
  const dir = project()
  const created = appendFpProposal({
    root: dir,
    proposal: {
      rule_id: 'RULE-1',
      reason: '这处判据在本项目不成立（疑似误报）',
      evidence: 'src/a.js:3',
      confidence: 0.6,
    },
  })
  assert.equal(appendPromotion({ root: dir, proposalId: created.id, entryId: 'fp-9', by: 'tester' }).ok, true)
  const box = readFpProposals({ root: dir })
  assert.equal(box.proposals.length, 1)
  assert.equal(box.promotions.length, 1)
  assert.equal(box.pending.length, 0)
  const lines = readFileSync(join(dir, '.coderef', 'dsh', 'fp-proposals.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
})

console.log('\n# 跨进程文件锁（withFpLock）')

check('withFpLock：拿到锁执行 fn、返回结果、结束后锁文件被删除', () => {
  const dir = project()
  const lockPath = fpLockPath(dir)
  assert.equal(lockPath.endsWith('false-positives.json.lock'), true)
  const value = withFpLock(dir, () => {
    assert.equal(existsSync(lockPath), true, 'fn 执行期间锁文件必须在')
    return 'done'
  })
  assert.equal(value, 'done')
  assert.equal(existsSync(lockPath), false, '释放后不得留下锁文件')
})

check('withFpLock 同进程可重入（嵌套不会把自己锁死）', () => {
  const dir = project()
  const value = withFpLock(dir, () => withFpLock(dir, () => 'inner'))
  assert.equal(value, 'inner')
  assert.equal(existsSync(fpLockPath(dir)), false)
})

check('锁被其他持有者占用：到时抛 FpStoreError（明确「被占用」），且不破坏已有 store', () => {
  const dir = project()
  writeFpStore({ root: dir, entries: [entry({ id: 'fp-keep' })] })
  const before = readFileSync(join(dir, '.coderef', 'dsh', 'false-positives.json'), 'utf8')
  const lockPath = fpLockPath(dir)
  mkdirSync(join(dir, '.coderef', 'dsh'), { recursive: true })
  // 以当前进程 pid 持锁（pid 活着，不会按 ESRCH 当陈旧锁清理）。
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')
  let error
  try {
    withFpLock(dir, () => 'should-not-run', { timeoutMs: 120, retryMs: 10 })
  } catch (caught) {
    if (!(caught instanceof FpStoreError)) throw caught
    error = caught
  }
  assert.ok(error instanceof FpStoreError, `应抛 FpStoreError，实际 ${String(error)}`)
  assert.match(error.message, /被占用/)
  assert.match(error.message, /等待 120ms/)
  const after = readFileSync(join(dir, '.coderef', 'dsh', 'false-positives.json'), 'utf8')
  assert.equal(after, before, '拿不到锁不得改动 store')
  unlinkSync(lockPath)
  assert.equal(withFpLock(dir, () => 'freed'), 'freed')
  assert.equal(existsSync(lockPath), false)
})

check('fn 抛错也会释放锁（关 fd + 删锁），下一次仍可正常加锁', () => {
  const dir = project()
  assert.throws(() => withFpLock(dir, () => { throw new Error('boom in lock') }), /boom in lock/)
  assert.equal(existsSync(fpLockPath(dir)), false, 'fn 抛错后不得遗留锁文件')
  assert.equal(withFpLock(dir, () => 'again'), 'again')
  assert.equal(existsSync(fpLockPath(dir)), false)
})

check('陈旧锁（mtime 超过 staleMs）可被清理后重试一次', () => {
  const dir = project()
  const lockPath = fpLockPath(dir)
  mkdirSync(join(dir, '.coderef', 'dsh'), { recursive: true })
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: '2000-01-01T00:00:00.000Z' }), 'utf8')
  const old = new Date(Date.now() - 60_000)
  utimesSync(lockPath, old, old)
  const value = withFpLock(dir, () => 'recovered', { staleMs: 1000, timeoutMs: 200, retryMs: 10 })
  assert.equal(value, 'recovered')
  assert.equal(existsSync(lockPath), false)
})

check('陈旧锁（锁里 pid 已不存在 → ESRCH）可被清理', () => {
  const dir = project()
  const lockPath = fpLockPath(dir)
  mkdirSync(join(dir, '.coderef', 'dsh'), { recursive: true })
  writeFileSync(lockPath, JSON.stringify({ pid: 999999, at: new Date().toISOString() }), 'utf8')
  const value = withFpLock(dir, () => 'recovered-by-pid', { staleMs: 60_000, timeoutMs: 200, retryMs: 10 })
  assert.equal(value, 'recovered-by-pid')
  assert.equal(existsSync(lockPath), false)
})

check('锁文件存在但内容不可解析/刚创建：不凭内容误判陈旧，超时报占用', () => {
  const dir = project()
  const lockPath = fpLockPath(dir)
  mkdirSync(join(dir, '.coderef', 'dsh'), { recursive: true })
  writeFileSync(lockPath, '', 'utf8')
  assert.throws(
    () => withFpLock(dir, () => 'nope', { timeoutMs: 80, retryMs: 10, staleMs: 60_000 }),
    error => error instanceof FpStoreError && /被占用/.test(error.message),
  )
  unlinkSync(lockPath)
})

console.log(`\n${passed} checks passed`)
