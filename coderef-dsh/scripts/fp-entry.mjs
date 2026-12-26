#!/usr/bin/env node
/**
 * 误报登记（只由人跑）。
 *
 *   node scripts/fp-entry.mjs add --rule AGENT-SEC-36 --file src/run.js --line 12 \
 *     --reason "这里用参数数组调用，外部输入拼不进 shell" --source human
 *   node scripts/fp-entry.mjs add --rule IRON-SEC-01 --kind rule --confirm-broad \
 *     --reason "turnKey 是会话标识，不是密钥" --source human
 *   node scripts/fp-entry.mjs disable fp-20261217-ab12cd34 --reason "判据已修，不再适用"
 *   node scripts/fp-entry.mjs list
 *   node scripts/fp-entry.mjs verify
 *   node scripts/fp-entry.mjs promote fpp-20261217120000-abcdef
 *
 * 为什么是脚本而不是工具：误报是**人的判定**。模型只能往 `fp-proposals.jsonl`
 * 里提议（无过滤效力），转正必须人跑这里的 `promote`。把写入口做成工具，
 * 等于让 AI 自己改标尺——「它就能自己给自己开路」。
 *
 * 纪律（与 `scripts/rule-verdict.mjs` 同一套）：
 *   - 人跑；append-only（只新增，不删旧条目；停用是改状态不是删除）；
 *   - 坏参数一律非零退出，不猜、不兜默认值；
 *   - `reason` 必填且 ≥12 字；`source` 三选一；`expires_at` 默认 +180 天、不得为空；
 *   - 活跃条目 >200 或过滤占比 >30% 时拒绝新增；
 *   - `kind=rule/file` 必须显式 `--confirm-broad`，并在输出里写明「该条影响整个规则/文件」。
 *
 * 退出码：0 成功 / 1 verify 发现问题 / 64 参数或环境不对 / 65 目标条目不存在。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'

import {
  FP_KINDS,
  FP_SOURCES,
  activeEntries,
  defaultExpiresAt,
  disabledRevivedBy,
  entryState,
  filteredRatio,
  fingerprintOf,
  isReasonSubstantial,
  loadFpStore,
  locateSnippet,
  normalizeSnippet,
  summarizeEntries,
  writeFpStore,
} from '../src/report/fp-store.js'
import { appendPromotion, readFpProposals } from '../src/report/fp-proposal.js'

const USAGE = `用法：
  node scripts/fp-entry.mjs add --rule <ID> [--file <相对路径>] [--line <n>|--snippet "…"]
      --reason "为什么是误报（≥12 字）" [--source ${FP_SOURCES.join('|')}]
      [--kind ${FP_KINDS.join('|')}] [--confirm-broad] [--evidence "…"]
      [--expires YYYY-MM-DD] [--root <项目根>] [--by <署名>]
  node scripts/fp-entry.mjs disable <条目id> --reason "为什么停用（≥12 字）" [--root <项目根>] [--by <署名>]
  node scripts/fp-entry.mjs list [--json] [--root <项目根>]
  node scripts/fp-entry.mjs verify [--root <项目根>]
  node scripts/fp-entry.mjs promote <提议id> [--file <相对路径>] [--line <n>]
      [--reason "覆盖提议里的理由（≥12 字）"] [--expires YYYY-MM-DD] [--root <项目根>] [--by <署名>]`

/** 活跃条目上限：超过就不是「登记误报」，是「让工具闭嘴」。 */
const MAX_ACTIVE = 200
/** 过滤占比预算：首轮按 30% 拒绝新增（回归门另按维度 ≤35% 只告警）。 */
const MAX_FILTER_RATIO = 0.3

/** @param {string} message @param {number} [code] */
function fail(message, code = 64) {
  console.error(`coderef-dsh 误报登记：${message}`)
  console.error(USAGE)
  process.exit(code)
}

const argv = process.argv.slice(2)
const command = argv[0]
if (!['add', 'disable', 'list', 'verify', 'promote'].includes(command)) {
  fail(`未知命令 ${JSON.stringify(command ?? '')}`)
}

/** @param {string} name @param {string} fallback */
function flag(name, fallback = '') {
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = argv[index + 1]
  if (typeof value !== 'string' || value.startsWith('--')) fail(`--${name} 缺少取值`)
  return value
}

const hasFlag = name => argv.includes(`--${name}`)

const root = resolve(flag('root', process.cwd()))
if (!existsSync(root)) fail(`项目根不存在：${root}`)

const by = flag('by', (() => {
  try {
    return userInfo().username
  } catch {
    return 'human'
  }
})())

/** @param {number} [now] */
function nowIso(now = Date.now()) {
  return new Date(now).toISOString()
}

/** @param {string} raw @returns {number} 毫秒；不合法直接退出 */
function parseExpires(raw) {
  const text = String(raw ?? '').trim()
  if (text.length === 0) return Date.parse(defaultExpiresAt())
  // 只给日期时按当天 23:59:59 到期，避免「写今天=立刻过期」的意外。
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text)
  const ms = Date.parse(dateOnly ? `${text}T23:59:59` : text)
  if (!Number.isFinite(ms)) fail(`--expires 不是可解析时间：${JSON.stringify(text)}`)
  if (ms <= Date.now()) fail(`--expires 必须晚于现在（收到 ${text}）`)
  return ms
}

/** 生成不重复的条目 id。 */
function newId(entries) {
  const taken = new Set(entries.map(entry => String(entry?.id ?? '')))
  for (let i = 0; i < 20; i += 1) {
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const suffix = Math.random().toString(16).slice(2, 10).padEnd(8, '0')
    const id = `fp-${stamp}-${suffix}`
    if (!taken.has(id)) return id
  }
  return fail('生成条目 id 失败（连续撞号），请重试')
}

/** 读最近一份审计明细（用于过滤占比）；没有就返回 null。 */
function latestFindings() {
  const dir = join(root, '.coderef')
  let names
  try {
    names = readdirSync(dir).filter(name => /^audit_findings_.*\.json$/.test(name))
  } catch {
    return null
  }
  const files = names
    .map(name => join(dir, name))
    .map(path => ({ path, mtime: statSync(path).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  if (files.length === 0) return null
  try {
    const parsed = JSON.parse(readFileSync(files[0].path, 'utf8'))
    return Array.isArray(parsed?.findings) ? parsed.findings : null
  } catch {
    return null
  }
}

/**
 * 新增前的预算闸门。没有审计明细时占比无法计算，明说跳过，不拿 0 冒充。
 * @param {any[]} entries 现有条目
 * @param {any} candidate 拟新增条目
 */
function budgetGuard(entries, candidate) {
  const nextActive = activeEntries([...entries, candidate]).length
  if (nextActive > MAX_ACTIVE) {
    return { ok: false, reason: `活跃条目将达 ${nextActive} 条，超过上限 ${MAX_ACTIVE}：先复核并停用一批旧条目` }
  }
  const findings = latestFindings()
  if (findings === null) {
    return { ok: true, note: '没有可读的 .coderef/audit_findings_*.json，过滤占比无法计算（本次跳过该闸门）' }
  }
  const ratio = filteredRatio(findings, [...entries, candidate], { root })
  if (ratio !== null && ratio.ratio > MAX_FILTER_RATIO) {
    return {
      ok: false,
      reason: `过滤占比 ${Math.round(ratio.ratio * 100)}%（${ratio.matched}/${ratio.total}）超过 ${MAX_FILTER_RATIO * 100}%：`
        + '再加就要把真问题一起吞掉了，先复核已有登记',
    }
  }
  return {
    ok: true,
    note: ratio === null ? '审计明细为空，过滤占比未计算' : `过滤占比 ${Math.round(ratio.ratio * 100)}%（${ratio.matched}/${ratio.total}）`,
  }
}

/** 构造条目（add / promote 共用）。 */
function buildEntry({ kind, ruleId, file, lineHint, fingerprint, snippet, reason, source, evidence, expiresMs }) {
  return {
    id: '',
    kind,
    rule_id: ruleId,
    fingerprint: fingerprint ?? '',
    file: file ?? '',
    line_hint: Number.isFinite(lineHint) ? lineHint : 0,
    snippet: snippet ?? '',
    reason,
    source,
    evidence: evidence ?? '',
    created_by: by,
    created_at: nowIso(),
    expires_at: nowIso(expiresMs),
    status: 'active',
  }
}

/** 追加一条并写盘；预算不过就退出。 */
function commit(entries, entry, extraNote) {
  // 不许默默复活被停用的条目：同一处靶子上有一条人停用过的记录，就拒绝新增，
  // 让人显式处理（复核为什么停用不再成立，或换新的判据）。
  const revived = disabledRevivedBy(entries, entry)
  if (revived !== null) {
    fail(
      `拒绝新增：这处靶子上有一条已停用的条目 ${revived.id}`
      + `（停用于 ${String(revived.disabled_at ?? '未知时间')}，原因：${String(revived.disabled_reason ?? '未写')}）。`
      + '一点新登记就会把那个停用决定无声推翻——先复核那条为什么被停用，'
      + '确认判据已变后再加一条带有新理由的记录，或改用别的规则。',
    )
  }
  const guard = budgetGuard(entries, entry)
  if (!guard.ok) fail(`拒绝新增：${guard.reason}`)
  entry.id = entry.id.length > 0 ? entry.id : newId(entries)
  writeFpStore({ root, entries: [...entries, entry] })
  console.log(`已登记：${entry.id}（${entry.kind}${entry.rule_id ? `｜${entry.rule_id}` : ''}）`)
  if (guard.note) console.log(`预算：${guard.note}`)
  if (extraNote) console.log(extraNote)
  console.log('查看：node scripts/fp-entry.mjs list　　校验：node scripts/fp-entry.mjs verify')
  return entry
}

function commandAdd() {
  const ruleId = flag('rule').toUpperCase()
  if (!/^[A-Z][A-Z0-9-]{2,48}$/.test(ruleId)) fail(`--rule 不合法：${JSON.stringify(flag('rule'))}`)
  const reason = flag('reason').trim()
  if (!isReasonSubstantial(reason)) fail('--reason 必填且至少 12 个字（写清为什么这处判据不成立）')
  const source = flag('source', 'human')
  if (!FP_SOURCES.includes(source)) fail(`--source 只能是 ${FP_SOURCES.join(' / ')}，收到 ${JSON.stringify(source)}`)
  const kind = flag('kind', 'occurrence')
  if (!FP_KINDS.includes(kind)) fail(`--kind 只能是 ${FP_KINDS.join(' / ')}，收到 ${JSON.stringify(kind)}`)
  const evidence = flag('evidence')
  const expiresMs = parseExpires(flag('expires'))
  const confirmBroad = hasFlag('confirm-broad')
  if ((kind === 'rule' || kind === 'file') && !confirmBroad) {
    fail(`kind=${kind} 是宽口径登记，会压掉整个${kind === 'rule' ? '规则' : '文件'}；确认影响范围后加 --confirm-broad`)
  }

  const rel = flag('file').replace(/\\/g, '/').replace(/^\.\//, '')
  const lineHint = Number(flag('line', '0'))
  let fingerprint = ''
  let snippet = ''

  if (kind === 'occurrence') {
    if (!rel) fail('occurrence 条目需要 --file（先按文件定位，再在文件里搜片段）')
    const abs = join(root, rel)
    if (!existsSync(abs)) fail(`--file 不存在：${rel}`)
    const content = readFileSync(abs, 'utf8')
    let raw = flag('snippet')
    if (!raw) {
      if (!Number.isFinite(lineHint) || lineHint <= 0) fail('occurrence 条目需要 --snippet 或 --line')
      raw = content.split('\n')[Math.trunc(lineHint) - 1] ?? ''
    }
    snippet = normalizeSnippet(raw)
    if (snippet.length === 0) fail('定位到的片段为空（只有注释/空白），无法生成指纹')
    const located = locateSnippet(content, snippet, lineHint)
    if (located === null) fail(`片段在 ${rel} 里找不到，指纹无法定位；宁可不登记，也不要登记一个永远命不中的条目`)
    fingerprint = fingerprintOf({ ruleId, relPath: rel, snippet })
    const entry = buildEntry({
      kind, ruleId, file: rel, lineHint: located.line, fingerprint, snippet,
      reason, source, evidence, expiresMs,
    })
    console.log(`指纹：${fingerprint}（文件 ${rel}:${located.line}）`)
    return commit(storeEntries(), entry)
  }

  if (kind === 'file' && !rel) fail('kind=file 需要 --file')
  const entry = buildEntry({
    kind, ruleId, file: rel, lineHint: Number.isFinite(lineHint) ? Math.trunc(lineHint) : 0,
    fingerprint: '', snippet: '', reason, source, evidence, expiresMs,
  })
  return commit(
    storeEntries(),
    entry,
    kind === 'rule'
      ? `注意：该条影响整个规则 ${ruleId}（所有文件里的该规则命中都不再过滤）`
      : `注意：该条影响整个文件 ${rel}${ruleId ? ` 上的规则 ${ruleId}` : '（所有规则）'}`,
  )
}

function storeEntries() {
  try {
    return loadFpStore({ root }).entries
  } catch (error) {
    fail(String(error?.message ?? error))
    return []
  }
}

function commandDisable() {
  const id = argv[1]
  if (typeof id !== 'string' || id.length === 0) fail('缺少要停用的条目 id')
  const reason = flag('reason').trim()
  if (!isReasonSubstantial(reason)) fail('--reason 必填且至少 12 个字（停用也要写清为什么）')
  const entries = storeEntries()
  const index = entries.findIndex(entry => entry?.id === id)
  if (index < 0) fail(`找不到条目 ${id}`, 65)
  const next = entries.slice()
  next[index] = {
    ...entries[index],
    status: 'disabled',
    disabled_at: nowIso(),
    disabled_by: by,
    disabled_reason: reason,
  }
  writeFpStore({ root, entries: next })
  console.log(`已停用：${id}（by ${by}）`)
  console.log('停用不删除记录：审计里仍能看到这条判据曾经被放过，之后不再生效。')
}

function commandList() {
  let store
  try {
    store = loadFpStore({ root })
  } catch (error) {
    fail(String(error?.message ?? error))
  }
  if (hasFlag('json')) {
    console.log(JSON.stringify(store, null, 2))
    return
  }
  if (!store.exists) {
    console.log('还没有 false-positives.json：一条都没登记过（不是「没有误报」）。')
    return
  }
  const summary = summarizeEntries(store.entries)
  console.log(`误报登记：共 ${summary.total} 条（生效 ${summary.byState.active} / 过期 ${summary.byState.expired} / 停用 ${summary.byState.disabled}）`)
  console.log(`位置 ${summary.byKind.occurrence} / 规则 ${summary.byKind.rule} / 文件 ${summary.byKind.file}　文件：${store.path}`)
  for (const entry of store.entries) {
    const state = entryState(entry)
    const scope = entry.kind === 'occurrence'
      ? `${entry.file}:${entry.line_hint}`
      : entry.kind === 'rule' ? `整条规则 ${entry.rule_id}` : `整个文件 ${entry.file}`
    console.log(`- ${entry.id}｜${state}｜${entry.rule_id || '—'}｜${scope}｜到期 ${entry.expires_at}｜${entry.reason}`)
  }
  const expired = summary.byState.expired
  if (expired > 0) console.log(`\n${expired} 条已过期，等你复核（过期条目只标注、不过滤）。`)
}

function commandVerify() {
  const problems = []
  const warnings = []
  let store
  try {
    store = loadFpStore({ root })
  } catch (error) {
    console.error(`coderef-dsh 误报登记：${String(error?.message ?? error)}`)
    process.exit(1)
  }
  if (!store.exists) {
    console.log('误报登记：文件还不存在（0 条）。这不是错误，但也不代表「没有误报」。')
  }
  const summary = summarizeEntries(store.entries)
  if (summary.byState.active > MAX_ACTIVE) {
    problems.push(`生效条目 ${summary.byState.active} 条，超过上限 ${MAX_ACTIVE}`)
  }
  const findings = latestFindings()
  const ratio = findings === null ? null : filteredRatio(findings, store.entries, { root })
  if (ratio !== null && ratio.ratio > MAX_FILTER_RATIO) {
    problems.push(`过滤占比 ${Math.round(ratio.ratio * 100)}%（${ratio.matched}/${ratio.total}）超过 ${MAX_FILTER_RATIO * 100}%`)
  }
  for (const entry of store.entries) {
    if (entryState(entry) !== 'active') continue
    if (!isReasonSubstantial(entry.reason)) problems.push(`${entry.id}：reason 不足 12 字`)
    if (!FP_SOURCES.includes(entry.source)) problems.push(`${entry.id}：source=${JSON.stringify(entry.source)} 不在枚举内`)
    if (entry.kind === 'rule') warnings.push(`${entry.id}：影响整个规则 ${entry.rule_id}`)
    if (entry.kind === 'file') warnings.push(`${entry.id}：影响整个文件 ${entry.file}`)
  }
  console.log(`误报登记：共 ${summary.total} 条（生效 ${summary.byState.active} / 过期 ${summary.byState.expired} / 停用 ${summary.byState.disabled}）`)
  console.log(ratio === null
    ? '过滤占比：不可算（没有可读的审计明细）'
    : `过滤占比：${Math.round(ratio.ratio * 100)}%（${ratio.matched}/${ratio.total}）`)
  for (const warning of warnings) console.log(`  注意：${warning}`)
  if (problems.length > 0) {
    for (const problem of problems) console.error(`  问题：${problem}`)
    process.exit(1)
  }
  console.log('校验通过。')
}

function commandPromote() {
  const proposalId = argv[1]
  if (typeof proposalId !== 'string' || proposalId.length === 0) fail('缺少要转正的提议 id')
  const box = readFpProposals({ root })
  if (!box.ok) fail(box.error ?? '提议箱读取失败')
  const proposal = box.proposals.find(record => record?.id === proposalId)
  if (proposal === undefined) fail(`找不到提议 ${proposalId}`, 65)
  if (!box.pending.some(record => record?.id === proposalId)) fail(`提议 ${proposalId} 已经转正过（同一提议只能转正一次）`)

  const reason = (flag('reason') || String(proposal.reason ?? '')).trim()
  if (!isReasonSubstantial(reason)) {
    fail('提议里的 reason 不足 12 字：转正时用 --reason 补全（人必须写清为什么）')
  }
  const ruleId = String(proposal.rule_id ?? '').toUpperCase()
  if (!/^[A-Z][A-Z0-9-]{2,48}$/.test(ruleId)) fail(`提议的 rule_id 不合法：${JSON.stringify(proposal.rule_id)}`)
  const fingerprint = String(proposal.fingerprint ?? '').toLowerCase()
  const kind = /^[0-9a-f]{16}$/.test(fingerprint) ? 'occurrence' : 'rule'
  if (kind === 'rule' && !hasFlag('confirm-broad')) {
    fail('该提议没有指纹，转正后会压掉整个规则；确认后加 --confirm-broad')
  }
  const expiresMs = parseExpires(flag('expires'))
  const entries = storeEntries()
  const entry = buildEntry({
    kind,
    ruleId,
    file: flag('file').replace(/\\/g, '/').replace(/^\.\//, ''),
    lineHint: Number(flag('line', String(proposal.line_hint ?? 0))),
    fingerprint: kind === 'occurrence' ? fingerprint : '',
    snippet: '',
    reason,
    source: 'agent-proposal',
    evidence: String(proposal.evidence ?? ''),
    expiresMs,
  })
  const written = commit(
    entries,
    entry,
    kind === 'rule' ? `注意：该条影响整个规则 ${ruleId}` : undefined,
  )
  const stamp = appendPromotion({ root, proposalId, entryId: written.id, by })
  if (!stamp.ok) fail(stamp.reason ?? '转正回执写入失败')
  console.log(`提议 ${proposalId} 已转正为 ${written.id}（source=agent-proposal）。`)
}

if (command === 'add') commandAdd()
else if (command === 'disable') commandDisable()
else if (command === 'list') commandList()
else if (command === 'verify') commandVerify()
else commandPromote()
