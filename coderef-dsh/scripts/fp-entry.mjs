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
 * 为什么默认由人跑脚本：误报是**人的判定**，宽口径（整条规则 / 整个文件）、
 * 停用与提议转正都必须人显式执行。AI 侧有一条**受控**通道：用户在本会话最近消息里明确
 * 授权（user_authorization）后，模型可调用宿主工具 `coderef_whitelist(action=add)`
 * 登记具体位置（occurrence）误报；它写的是同一份 fp-store，审计字段
 * （source=agent-authorized、authorization_note、session_id 等）随条目落盘。
 * 两边的校验/指纹/预算/防复活口径共用 `src/report/fp-register.js`，不各写一套。
 * 没有用户授权的模型推断只能往 `fp-proposals.jsonl` 里提议（无过滤效力），
 * 转正必须人跑这里的 `promote`。
 *
 * 纪律（与 `scripts/rule-verdict.mjs` 同一套）：
 *   - 人跑；append-only（只新增，不删旧条目；停用是改状态不是删除）；
 *   - 坏参数一律非零退出，不猜、不兜默认值；
 *   - `reason` 必填且 ≥12 字；`source` 见 FP_SOURCES；`expires_at` 默认 +180 天、不得为空；
 *   - 活跃条目 >200 或过滤占比 >30% 时拒绝新增；
 *   - `kind=rule/file` 必须显式 `--confirm-broad`，并在输出里写明「该条影响整个规则/文件」。
 *
 * 退出码：0 成功 / 1 verify 发现问题 / 64 参数或环境不对 / 65 目标条目不存在。
 */
import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { resolve } from 'node:path'

import {
  FP_KINDS,
  FP_SOURCES,
  defaultExpiresAt,
  entryState,
  filteredRatio,
  isReasonSubstantial,
  loadFpStore,
  summarizeEntries,
  withFpLock,
  writeFpStore,
} from '../src/report/fp-store.js'
import {
  FP_MAX_ACTIVE,
  FP_MAX_FILTER_RATIO,
  commitFpEntry,
  latestAuditFindings,
  registerFpEntry,
  resolveOccurrenceTarget,
} from '../src/report/fp-register.js'
import { appendPromotion, readFpProposals } from '../src/report/fp-proposal.js'

/**
 * CLI `--source` 可选的来源：`agent-authorized` 只能由受控工具通道
 * `coderef_whitelist(action=add)` 写入（条目必须带 operator/authorization_note/
 * created_by=agent 等审计字段），人工脚本不允许伪造该来源。
 */
const CLI_SOURCES = Object.freeze(['human', 'agent-proposal', 'migration'])

const USAGE = `用法：
  node scripts/fp-entry.mjs add --rule <ID> [--file <相对路径>] [--line <n>|--snippet "…"]
      --reason "为什么是误报（≥12 字）" [--source ${CLI_SOURCES.join('|')}]
      [--kind ${FP_KINDS.join('|')}] [--confirm-broad] [--evidence "…"]
      [--expires YYYY-MM-DD] [--root <项目根>] [--by <署名>]
  node scripts/fp-entry.mjs disable <条目id> --reason "为什么停用（≥12 字）" [--root <项目根>] [--by <署名>]
  node scripts/fp-entry.mjs list [--json] [--root <项目根>]
  node scripts/fp-entry.mjs verify [--root <项目根>]
  node scripts/fp-entry.mjs promote <提议id> [--file <相对路径>] [--line <n>]
      [--reason "覆盖提议里的理由（≥12 字）"] [--expires YYYY-MM-DD] [--root <项目根>] [--by <署名>]`

/** 活跃条目上限（与宿主受控通道共用 fp-register 的常量）。 */
const MAX_ACTIVE = FP_MAX_ACTIVE
/** 过滤占比预算：首轮按 30% 拒绝新增（回归门另按维度 ≤35% 只告警）。 */
const MAX_FILTER_RATIO = FP_MAX_FILTER_RATIO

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

/**
 * 在误报登记的跨进程文件锁内执行读-改-写；拿不到锁用 fail(...) 非零退出（不吞）。
 * 与 fp-register 的 commitFpEntry 共用同一把锁，同进程嵌套可重入。
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
function withLock(fn) {
  try {
    return withFpLock(root, fn)
  } catch (error) {
    fail(`误报登记文件被占用或加锁失败：${String(error?.message ?? error)}`)
    throw error
  }
}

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

/** 构造条目的审计字段（promote 用；add 走 fp-register 的 registerFpEntry）。 */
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

function commandAdd() {
  const ruleId = flag('rule').toUpperCase()
  if (!/^[A-Z][A-Z0-9-]{2,48}$/.test(ruleId)) fail(`--rule 不合法：${JSON.stringify(flag('rule'))}`)
  const reason = flag('reason').trim()
  if (!isReasonSubstantial(reason)) fail('--reason 必填且至少 12 个字（写清为什么这处判据不成立）')
  const source = flag('source', 'human')
  if (source === 'agent-authorized') {
    fail('--source 不能是 agent-authorized：该来源只由宿主工具 coderef_whitelist(action=add) 在用户授权后写入'
      + '（需带审计字段），人工脚本只能写 ' + CLI_SOURCES.join(' / '))
  }
  if (!CLI_SOURCES.includes(source)) {
    fail(`--source 只能是 ${CLI_SOURCES.join(' / ')}，收到 ${JSON.stringify(source)}`)
  }
  const kind = flag('kind', 'occurrence')
  if (!FP_KINDS.includes(kind)) fail(`--kind 只能是 ${FP_KINDS.join(' / ')}，收到 ${JSON.stringify(kind)}`)
  const evidence = flag('evidence')
  const expiresMs = parseExpires(flag('expires'))
  const confirmBroad = hasFlag('confirm-broad')
  if ((kind === 'rule' || kind === 'file') && !confirmBroad) {
    fail(`kind=${kind} 是宽口径登记，会压掉整个${kind === 'rule' ? '规则' : '文件'}；确认影响范围后加 --confirm-broad`)
  }

  const rel = flag('file').replace(/\\/g, '/').replace(/^\.\//, '')
  const lineRaw = flag('line')
  let lineHint = 0
  if (lineRaw !== '') {
    lineHint = Number(lineRaw)
    if (!Number.isInteger(lineHint) || lineHint < 0) {
      fail(`--line 必须是非负整数（第几行），收到 ${JSON.stringify(lineRaw)}`)
    }
  }
  let snippet = ''

  if (kind === 'occurrence') {
    if (!rel) fail('occurrence 条目需要 --file（先按文件定位，再在文件里搜片段）')
    // 与工具通道共用 fp-register 的同一套定位校验（相对路径 / 不越界 /
    // realpath 真实路径仍在根内 / 必须是普通文件 / 可读 / 片段能定位），
    // 不在 CLI 里维护第二套；任何失败走 fail(...) 非零退出而不是栈崩。
    const target = resolveOccurrenceTarget({
      root,
      ruleId,
      file: rel,
      line: lineRaw === '' ? undefined : lineHint,
      snippet: flag('snippet'),
    })
    if (!target.ok) fail(`定位失败：${target.reason}`)
    snippet = target.snippet
  }

  if (kind === 'file' && !rel) fail('kind=file 需要 --file')
  // 跨进程锁包住登记提交：commitFpEntry 会在同一把锁内重新读最新表再追加，
  // 与并发运行的另一个 fp-entry add / 宿主工具登记互不覆盖。
  const registered = withLock(() => registerFpEntry({
    root,
    ruleId,
    kind,
    file: rel,
    line: kind === 'occurrence' ? lineHint : (Number.isFinite(lineHint) ? Math.trunc(lineHint) : 0),
    snippet,
    reason,
    source,
    evidence,
    expiresAtMs: expiresMs,
    confirmBroad: true,
    createdBy: by,
  }))
  if (!registered.ok) fail(`拒绝新增：${registered.reason}`)
  const written = registered.entry
  if (kind === 'occurrence') console.log(`指纹：${written.fingerprint}（文件 ${written.file}:${written.line_hint}）`)
  console.log(`已登记：${written.id}（${written.kind}${written.rule_id ? `｜${written.rule_id}` : ''}）`)
  if (registered.note) console.log(`预算：${registered.note}`)
  if (kind === 'rule') {
    console.log(`注意：该条影响整个规则 ${ruleId}（所有文件里的该规则命中都不再过滤）`)
  } else if (kind === 'file') {
    console.log(`注意：该条影响整个文件 ${rel}${ruleId ? ` 上的规则 ${ruleId}` : '（所有规则）'}`)
  }
  console.log('查看：node scripts/fp-entry.mjs list　　校验：node scripts/fp-entry.mjs verify')
  return written
}

function commandDisable() {
  const id = argv[1]
  if (typeof id !== 'string' || id.length === 0) fail('缺少要停用的条目 id')
  const reason = flag('reason').trim()
  if (!isReasonSubstantial(reason)) fail('--reason 必填且至少 12 个字（停用也要写清为什么）')
  // 读-改-写整体在跨进程锁内完成：锁内重新 load，避免覆盖并发新增的条目。
  const result = withLock(() => {
    let entries
    try {
      entries = loadFpStore({ root }).entries
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
    const index = entries.findIndex(entry => entry?.id === id)
    if (index < 0) return { ok: false, missing: true }
    const next = entries.slice()
    next[index] = {
      ...entries[index],
      status: 'disabled',
      disabled_at: nowIso(),
      disabled_by: by,
      disabled_reason: reason,
    }
    try {
      writeFpStore({ root, entries: next })
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
    return { ok: true }
  })
  if (!result.ok) {
    if (result.missing) fail(`找不到条目 ${id}`, 65)
    fail(result.error)
  }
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
  const findings = latestAuditFindings(root)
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
  // 读-改-写 + 转正回执整体在跨进程锁内完成；commitFpEntry 可重入复用同一把锁。
  const result = withLock(() => {
    // 不许默默复活被停用的条目：commitFpEntry 在锁内重新 load 最新表后做防复活/预算。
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
    const committed = commitFpEntry({ root, candidate: entry, now: Date.now() })
    if (!committed.ok) return { ok: false, error: `拒绝新增：${committed.reason}` }
    const stamp = appendPromotion({ root, proposalId, entryId: committed.entry.id, by })
    if (!stamp.ok) return { ok: false, error: stamp.reason ?? '转正回执写入失败' }
    return { ok: true, written: committed.entry, note: committed.note }
  })
  if (!result.ok) fail(result.error)
  const written = result.written
  console.log(`已登记：${written.id}（${written.kind}${written.rule_id ? `｜${written.rule_id}` : ''}）`)
  if (result.note) console.log(`预算：${result.note}`)
  if (kind === 'rule') console.log(`注意：该条影响整个规则 ${ruleId}（所有文件里的该规则命中都不再过滤）`)
  console.log('查看：node scripts/fp-entry.mjs list　　校验：node scripts/fp-entry.mjs verify')
  console.log(`提议 ${proposalId} 已转正为 ${written.id}（source=agent-proposal）。`)
}

if (command === 'add') commandAdd()
else if (command === 'disable') commandDisable()
else if (command === 'list') commandList()
else if (command === 'verify') commandVerify()
else commandPromote()
