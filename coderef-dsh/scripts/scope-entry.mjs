#!/usr/bin/env node
/**
 * 统一范围层（`.coderef/scope.json`）的人工入口——只由人跑。
 *
 * 为什么写入口只在人这边：`coderef_scope` 模型侧声明只留 `action=list`
 * （见 `src/tools/declarations/scope.js`）。范围决定审计能看到什么，让 AI 改
 * scope 等于让它自己划标准自己判分；所以「加/删规则」必须由人显式执行。
 * 5.X 的体验是「加一条规则立刻看到生效回执」，本脚本把这半截补齐：
 *
 *   node scripts/scope-entry.mjs add src/generated/** --kind exclude_glob \
 *     --reason "构建产物，不是手写代码"
 *   node scripts/scope-entry.mjs add lodash --kind ignore_lib --reason "第三方库"
 *   node scripts/scope-entry.mjs add src/legacy/** --kind include_override --reason "误伤找回"
 *   node scripts/scope-entry.mjs remove src/generated/** [--kind exclude_glob]
 *   node scripts/scope-entry.mjs list [--json]
 *   node scripts/scope-entry.mjs verify [--json] [--root <项目根>]
 *
 * 数据格式与内核 `core/scope.py` 完全同源（读写同一份文件、同一套字段）：
 *   <项目根>/.coderef/scope.json
 *   { "version": 1,
 *     "rules": [ { "kind": "exclude_glob|include_override|ignore_lib",
 *                  "pattern": "…", "reason": "…",
 *                  "added_by": "…", "added_at": "YYYY-MM-DDTHH:MM:SS" } ] }
 *   - pattern 归一：反斜杠 → `/`，去掉首尾 `/`（与 scope._clean_rules 一致）；
 *   - 同 kind+pattern 不重复写入（与 scope.add_rule 一致）；
 *   - remove 省略 `--kind` 时按 pattern 删除所有 kind 的匹配项（与 scope.remove_rule 一致）。
 *
 * `verify` 是**脚本内复算**（不调用内核 CodeAnalyzer，也就不需要 Python 内核在跑）：
 *   - 参与扫描的文件：按内核 CodeAnalyzer 同口径的代码扩展名（.py/.js/.ts/.jsx/.tsx/
 *     .java/.cpp/.c/.h/.hpp/.go/.rs/.rb/.php）+ 同口径忽略目录（.git/node_modules/
 *     __pycache__/venv/... 以及 .coderef 等产物目录）遍历项目根；
 *   - 排除判定逐条照抄 scope.py 的 `_matches` / `is_excluded`（include_override 优先找回）；
 *   - 输出：排除文件数、保留数、按工具口径（audit/graph/sca 同一 scope 入口）、
 *     可疑误伤（与保留文件同名的被排除项）、每条规则的命中文件数（0 命中醒目提示）；
 *   - 口径差异说明：内核 verify 还会叠加白名单目录等过滤，这里是纯 scope 口径的复算。
 *
 * 纪律（与 scripts/fp-entry.mjs 同一套）：
 *   - 人跑；坏参数一律非零退出，不猜、不兜默认值；
 *   - 写操作先读旧文件：旧 scope.json 存在但解析不了时拒绝覆盖（不吞掉人手写的内容）；
 *   - `--dry-run` 只打印将要发生的变化，不落盘。
 *
 * 退出码：0 成功 / 1 verify 发现问题或文件损坏 / 64 参数或环境不对 / 65 没有匹配的规则。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

/** 规则类型（与 core/scope.py KINDS 同序）。 */
export const SCOPE_KINDS = Object.freeze(['exclude_glob', 'include_override', 'ignore_lib'])

const SCOPE_VERSION = 1
const SCOPE_SEGMENTS = ['.coderef', 'scope.json']

/** 内核 CodeAnalyzer.EXTENSION_MAP 的扩展名集合（verify 复算用）。 */
const CODE_EXTENSIONS = new Set([
  '.py', '.js', '.ts', '.jsx', '.tsx', '.java', '.cpp', '.c', '.h', '.hpp',
  '.go', '.rs', '.rb', '.php',
])

/** 内核 CodeAnalyzer.IGNORE_DIRS 的静态子集（verify 复算用；不含运行时 env 覆盖）。 */
const IGNORED_DIRS = new Set([
  '__pycache__', '.git', 'node_modules', 'venv', 'env', '.venv', '.env',
  'site-packages', 'Lib', 'lib', 'egg-info', '.eggs',
  'third_party', 'third-party', 'vendor', 'bundle',
  '.coderef', '.gitnexus', 'coderef-report', 'coderef-wiki', '.ms-playwright',
])

const USAGE = `用法：
  node scripts/scope-entry.mjs add <pattern> --kind ${SCOPE_KINDS.join('|')}
      [--reason "为什么要排除/找回"] [--root <项目根>] [--by <署名>] [--dry-run]
  node scripts/scope-entry.mjs remove <pattern> [--kind <${SCOPE_KINDS.join('|')}>]
      [--root <项目根>] [--dry-run]
  node scripts/scope-entry.mjs list [--json] [--root <项目根>]
  node scripts/scope-entry.mjs verify [--json] [--root <项目根>]`

/** @param {string} message @param {number} [code] */
function fail(message, code = 64) {
  console.error(`coderef-dsh 范围层：${message}`)
  console.error(USAGE)
  process.exit(code)
}

/** @param {string} message @param {number} [code] */
function die(message, code = 1) {
  console.error(`coderef-dsh 范围层：${message}`)
  process.exit(code)
}

/** pattern 归一：与 scope.py `_clean_rules` / `add_rule` 同口径。 */
export function normalizePattern(raw) {
  return String(raw ?? '').replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, '')
}

/** 本地时间 ISO 秒（对齐 Python datetime.now().isoformat(timespec="seconds")）。 */
function localIsoSeconds(date = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
    + `T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

function scopeFilePath(root) {
  return join(resolve(root), ...SCOPE_SEGMENTS)
}

/**
 * 读 scope.json。
 * - 不存在：`{ exists:false, version:1, rules:[] }`（等价于内核 load_scope 的空规则）；
 * - 存在但解析失败：`corrupt:true` + error，调用方决定拒绝写入还是告警（内核是当空规则，
 *   但脚本写盘若也当空规则就会把人的文件覆盖掉，所以写路径必须拒绝）。
 * @param {string} root
 */
export function readScope(root) {
  const path = scopeFilePath(root)
  if (!existsSync(path)) return { path, exists: false, corrupt: false, version: SCOPE_VERSION, rules: [] }
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    return { path, exists: true, corrupt: true, error: String(error?.message ?? error), version: SCOPE_VERSION, rules: [] }
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch (error) {
    return { path, exists: true, corrupt: true, error: `不是合法 JSON：${String(error?.message ?? error)}`, version: SCOPE_VERSION, rules: [] }
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { path, exists: true, corrupt: true, error: '顶层不是 JSON 对象', version: SCOPE_VERSION, rules: [] }
  }
  const rules = Array.isArray(data.rules) ? cleanRules(data.rules) : []
  return { path, exists: true, corrupt: false, version: data.version ?? SCOPE_VERSION, rules }
}

/** 与 scope._clean_rules 同口径：只保留 kind 合法、pattern 非空的 dict；其它字段原样保留。 */
function cleanRules(rules) {
  const out = []
  for (const r of rules) {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) continue
    const kind = String(r.kind ?? '').trim()
    const pattern = normalizePattern(r.pattern)
    if (!SCOPE_KINDS.includes(kind) || pattern.length === 0) continue
    out.push({ ...r, kind, pattern })
  }
  return out
}

/** 原子写 scope.json（tmp + rename，与 scope.save_scope 同形状：indent=2、UTF-8、不转义中文）。 */
function writeScope(root, rules) {
  const path = scopeFilePath(root)
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  const text = JSON.stringify({ version: SCOPE_VERSION, rules }, null, 2)
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 清理失败不掩盖原错误 */ }
    throw error
  }
  return path
}

// ── 匹配：照抄 core/scope.py `_matches` / `is_excluded` ──────────────────────

/** Python fnmatch 的 translate：`*` 跨分隔符，`?` 单字符，`[seq]` 字符集。 */
function fnmatchRegex(pattern) {
  let out = ''
  let i = 0
  const n = pattern.length
  while (i < n) {
    const c = pattern[i]
    i += 1
    if (c === '*') {
      out += '.*'
    } else if (c === '?') {
      out += '.'
    } else if (c === '[') {
      let j = i
      if (j < n && pattern[j] === '!') j += 1
      if (j < n && pattern[j] === ']') j += 1
      while (j < n && pattern[j] !== ']') j += 1
      if (j >= n) {
        out += '\\['
      } else {
        let stuff = pattern.slice(i, j).replace(/\\/g, '\\\\')
        i = j + 1
        if (stuff.startsWith('!')) stuff = `^${stuff.slice(1)}`
        else if (stuff.startsWith('^') || stuff.startsWith('[')) stuff = `\\${stuff}`
        out += `[${stuff}]`
      }
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^(?:${out})$`, 's')
}

function fnmatch(name, pattern) {
  // Python fnmatch.fnmatch 在 Windows 上对两边 normcase（转小写 + 反斜杠归一）。
  const subject = process.platform === 'win32' ? name.toLowerCase() : name
  const pat = process.platform === 'win32' ? pattern.toLowerCase() : pattern
  return fnmatchRegex(pat).test(subject)
}

/**
 * 路径模式匹配（与 scope._matches 同口径）：
 * 支持 glob、目录前缀、裸目录名任意层级；`dir/**` 同时覆盖 `dir` 目录自身。
 * @param {string} rel 相对项目根的路径（`/` 分隔）
 * @param {string} pattern 归一后的模式
 */
export function scopePatternMatches(rel, pattern) {
  if (!pattern) return false
  if (fnmatch(rel, pattern)) return true
  if (fnmatch(rel.split('/').pop() ?? rel, pattern)) return true
  const p = pattern.replace(/^\/+|\/+$/g, '')
  if (!p.includes('/')) return rel.split('/').includes(p)
  if (rel === p || rel.startsWith(`${p}/`)) return true
  if (p.endsWith('/**')) {
    const base = p.slice(0, -3).replace(/\/+$/, '')
    if (base) {
      if (rel === base || rel.startsWith(`${base}/`)) return true
      if (/[*?[]/.test(base)) {
        const parts = rel.split('/')
        for (let i = parts.length; i > 0; i -= 1) {
          if (fnmatch(parts.slice(0, i).join('/'), base)) return true
        }
      }
    }
  }
  return false
}

/**
 * 是否被 scope 排除（include_override 优先找回）——与 scope.is_excluded 同口径。
 * @param {string} rel
 * @param {Array<{kind: string, pattern: string}>} rules
 */
export function isScopeExcluded(rel, rules) {
  if (!rel) return false
  for (const r of rules) {
    if (r?.kind === 'include_override' && scopePatternMatches(rel, r.pattern)) return false
  }
  for (const r of rules) {
    if ((r?.kind === 'exclude_glob' || r?.kind === 'ignore_lib')
      && scopePatternMatches(rel, r.pattern)) return true
  }
  return false
}

// ── verify：脚本内复算（不调用内核） ─────────────────────────────────────────

/**
 * 遍历项目代码文件（按内核 CodeAnalyzer 的扩展名与忽略目录口径）。
 * @param {string} root
 * @returns {string[]} 绝对路径列表
 */
function collectCodeFiles(root) {
  const out = []
  const walk = dir => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        walk(full)
        continue
      }
      if (entry.isFile() && CODE_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf('.')).toLowerCase())) {
        out.push(full)
      }
    }
  }
  walk(resolve(root))
  return out
}

/**
 * 生效验证回执（复算）。
 * @param {string} root
 * @param {Array<{kind: string, pattern: string}>} rules
 */
export function computeVerify(root, rules) {
  const files = collectCodeFiles(root)
  const kept = []
  const excluded = []
  for (const file of files) {
    const rel = relative(resolve(root), file).split(sep).join('/')
    if (isScopeExcluded(rel, rules)) excluded.push(rel)
    else kept.push(rel)
  }
  const keptNames = new Set(kept.map(rel => basename(rel)))
  const suspicious = excluded.filter(rel => keptNames.has(basename(rel)))
  const ruleHits = rules.map(rule => {
    if (rule.kind === 'include_override') {
      const matched = files.filter(file => {
        const rel = relative(resolve(root), file).split(sep).join('/')
        return scopePatternMatches(rel, rule.pattern)
      }).length
      return { kind: rule.kind, pattern: rule.pattern, matched }
    }
    // exclude/ignore 的命中数按「考虑 include_override 找回后的净排除」统计：
    // 一条规则单独命中但被 include_override 找回的文件不算它生效。
    let matched = 0
    for (const file of files) {
      const rel = relative(resolve(root), file).split(sep).join('/')
      if (!scopePatternMatches(rel, rule.pattern)) continue
      const rescued = rules.some(r => r.kind === 'include_override' && scopePatternMatches(rel, r.pattern))
      if (!rescued && isScopeExcluded(rel, rules)) matched += 1
    }
    return { kind: rule.kind, pattern: rule.pattern, matched }
  })
  return {
    scope_path: scopeFilePath(root),
    total_files: files.length,
    excluded_files: excluded.length,
    kept_files: kept.length,
    by_tool: {
      audit: excluded.length,
      graph: excluded.length,
      sca: excluded.length,
    },
    suspicious: suspicious.slice(0, 20),
    suspicious_count: suspicious.length,
    sample_excluded: excluded.slice(0, 20),
    rule_hits: ruleHits,
    unmatched_rules: ruleHits.filter(hit => hit.matched === 0).map(({ kind, pattern }) => ({ kind, pattern })),
    note: '脚本内复算（不调用内核 CodeAnalyzer）：按内核同口径扩展名与忽略目录遍历，'
      + '排除判定与 scope.py 同口径；by_tool 为同一 scope 作用于各扫描型工具的共用口径；'
      + 'suspicious 为与保留文件同名的被排除项，请确认是否误伤；scope 不作用于 change_guard。',
  }
}

function countsOf(rules) {
  return Object.fromEntries(SCOPE_KINDS.map(kind => [kind, rules.filter(r => r.kind === kind).length]))
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
const command = argv[0]
if (!['add', 'remove', 'list', 'verify'].includes(command)) {
  fail(`未知命令 ${JSON.stringify(command ?? '')}（可用 add / remove / list / verify）`)
}

const BOOLEAN_FLAGS = new Set(['dry-run', 'json'])
const VALUE_FLAGS = new Set(['kind', 'reason', 'root', 'by'])

/** @type {Record<string, string>} */
const flags = {}
/** @type {string[]} */
const positionals = []
{
  const rest = argv.slice(1)
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (token.startsWith('--')) {
      const name = token.slice(2)
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = 'true'
        continue
      }
      if (!VALUE_FLAGS.has(name)) fail(`未知参数 ${token}`)
      const value = rest[i + 1]
      if (typeof value !== 'string' || value.startsWith('--')) fail(`${token} 缺少取值`)
      flags[name] = value
      i += 1
      continue
    }
    positionals.push(token)
  }
}

const hasFlag = name => Object.prototype.hasOwnProperty.call(flags, name)
const flag = (name, fallback = '') => (hasFlag(name) ? flags[name] : fallback)

if (hasFlag('json') && (command === 'add' || command === 'remove')) {
  fail('--json 只用于 list / verify')
}

const root = resolve(flag('root', process.cwd()))
if (!existsSync(root)) fail(`项目根不存在：${root}`)
try {
  if (!statSync(root).isDirectory()) fail(`项目根不是目录：${root}`)
} catch {
  fail(`项目根不可访问：${root}`)
}

const by = flag('by', (() => {
  try {
    return userInfo().username
  } catch {
    return 'human'
  }
})())

function commandAdd() {
  if (positionals.length === 0) fail('add 缺少 <pattern>')
  if (positionals.length > 1) fail(`add 只收一个 <pattern>（收到 ${positionals.length} 个）；批量请逐条执行`)
  const pattern = normalizePattern(positionals[0])
  if (pattern.length === 0) fail(`<pattern> 归一后为空：${JSON.stringify(positionals[0])}`)
  if (pattern === '**' || pattern === '*') {
    fail(`拒绝写入通配全部文件的规则 ${JSON.stringify(pattern)}：那会让审计看不到任何代码（确需全排除请手改 scope.json）`)
  }
  if (!hasFlag('kind')) fail(`add 必须显式给 --kind（${SCOPE_KINDS.join(' / ')}）`)
  const kind = flag('kind')
  if (!SCOPE_KINDS.includes(kind)) fail(`--kind 只能是 ${SCOPE_KINDS.join(' / ')}，收到 ${JSON.stringify(kind)}`)
  const reason = flag('reason').trim()
  const dryRun = hasFlag('dry-run')

  const store = readScope(root)
  if (store.corrupt) {
    die(`现有 ${store.path} 读取失败（${store.error}）；拒绝覆盖，请先人工修复该文件`)
  }
  const duplicate = store.rules.find(r => r.kind === kind && r.pattern === pattern)
  if (duplicate !== undefined) {
    console.log(`规则已存在，不重复写入：${kind} ${pattern}（${store.path}）`)
    console.log('查看：node scripts/scope-entry.mjs list　　验证：node scripts/scope-entry.mjs verify')
    return
  }
  const rule = {
    kind,
    pattern,
    reason,
    added_by: by,
    added_at: localIsoSeconds(),
  }
  const next = [...store.rules, rule]
  if (!dryRun) {
    try {
      writeScope(root, next)
    } catch (error) {
      die(`写入 ${store.path} 失败：${String(error?.message ?? error)}`)
    }
  }
  if (dryRun) console.log('【dry-run】不会落盘：')
  console.log(`${dryRun ? '将新增' : '已新增'}规则：${kind} ${pattern}${reason ? `（${reason}）` : ''}`)
  if (reason.length === 0) console.log('提示：没有写 --reason（规则里 reason 为空）；建议补上原因以便团队追溯。')
  // 生效回执：add 后立刻看实际排除了多少（杜绝「以为忽略了其实没生效」）。
  const receipt = computeVerify(root, next)
  const counts = countsOf(next)
  console.log(`规则总数 ${next.length}（exclude_glob ${counts.exclude_glob} / ignore_lib ${counts.ignore_lib} / include_override ${counts.include_override}）`)
  console.log(`生效回执${dryRun ? '（预估）' : ''}：代码文件 ${receipt.total_files} 个，排除 ${receipt.excluded_files} 个，保留 ${receipt.kept_files} 个`)
  const hit = receipt.rule_hits[receipt.rule_hits.length - 1]
  if (kind !== 'include_override' && hit && hit.matched === 0) {
    console.log(`注意：这条规则没有排除任何文件（pattern 可能写错，或命中的都被 include_override 找回）`)
  }
  if (receipt.suspicious_count > 0) {
    console.log(`可疑误伤（与保留文件同名 ${receipt.suspicious_count} 个）：${receipt.suspicious.join('、')}`)
  }
  console.log(`范围规则文件：${store.path}`)
  console.log('查看：node scripts/scope-entry.mjs list　　验证：node scripts/scope-entry.mjs verify')
}

function commandRemove() {
  if (positionals.length === 0) fail('remove 缺少 <pattern>')
  if (positionals.length > 1) fail(`remove 只收一个 <pattern>（收到 ${positionals.length} 个）`)
  const pattern = normalizePattern(positionals[0])
  if (pattern.length === 0) fail(`<pattern> 归一后为空：${JSON.stringify(positionals[0])}`)
  const kind = flag('kind')
  if (kind !== '' && !SCOPE_KINDS.includes(kind)) {
    fail(`--kind 只能是 ${SCOPE_KINDS.join(' / ')}，收到 ${JSON.stringify(kind)}`)
  }
  const dryRun = hasFlag('dry-run')

  const store = readScope(root)
  if (!store.exists) die(`还没有 ${store.path}：没有可删除的规则`, 65)
  if (store.corrupt) {
    die(`现有 ${store.path} 读取失败（${store.error}）；拒绝改写，请先人工修复该文件`)
  }
  const kept = store.rules.filter(r => !((kind === '' || r.kind === kind) && r.pattern === pattern))
  const removed = store.rules.length - kept.length
  if (removed === 0) {
    const scopeLabel = kind === '' ? '任意 kind' : `kind=${kind}`
    die(`没有匹配的规则：pattern=${JSON.stringify(pattern)}（${scopeLabel}）`, 65)
  }
  if (!dryRun) {
    try {
      writeScope(root, kept)
    } catch (error) {
      die(`写入 ${store.path} 失败：${String(error?.message ?? error)}`)
    }
  }
  if (dryRun) console.log('【dry-run】不会落盘：')
  console.log(`${dryRun ? '将删除' : '已删除'} ${removed} 条规则（pattern=${pattern}${kind === '' ? '' : `，kind=${kind}`}），剩余 ${kept.length} 条。`)
  const receipt = computeVerify(root, kept)
  console.log(`当前生效：代码文件 ${receipt.total_files} 个，排除 ${receipt.excluded_files} 个，保留 ${receipt.kept_files} 个。`)
  console.log(`范围规则文件：${store.path}`)
}

function commandList() {
  const store = readScope(root)
  if (store.corrupt) {
    console.error(`coderef-dsh 范围层：${store.path} 读取失败（${store.error}）`)
    process.exit(1)
  }
  const counts = countsOf(store.rules)
  if (hasFlag('json')) {
    console.log(JSON.stringify({
      scope_path: store.path,
      version: store.version,
      rules: store.rules,
      counts,
      note: 'exclude_glob/ignore_lib 只作用于扫描与检索；change_guard 不受 scope 影响',
    }, null, 2))
    return
  }
  if (!store.exists || store.rules.length === 0) {
    console.log(`范围规则：还没有配置任何规则（${store.path}）。扫描与检索覆盖全项目——这不是「范围已收紧」。`)
    return
  }
  console.log(`范围规则文件：${store.path}（version ${store.version}）`)
  console.log(`共 ${store.rules.length} 条：exclude_glob ${counts.exclude_glob}，ignore_lib ${counts.ignore_lib}，include_override ${counts.include_override}。`)
  for (const rule of store.rules) {
    const reason = typeof rule.reason === 'string' && rule.reason.length > 0 ? `（${rule.reason}）` : ''
    const meta = [rule.added_by, rule.added_at].filter(v => typeof v === 'string' && v.length > 0).join(' @ ')
    console.log(`- ${rule.kind} ${rule.pattern}${reason}${meta ? `　[${meta}]` : ''}`)
  }
  console.log('边界：scope 只作用于扫描与检索，不作用于 change_guard 的回归防护。')
}

function commandVerify() {
  const store = readScope(root)
  if (store.corrupt) {
    console.error(`coderef-dsh 范围层：${store.path} 读取失败（${store.error}）`)
    process.exit(1)
  }
  const receipt = computeVerify(root, store.rules)
  const problems = []
  for (const hit of receipt.rule_hits) {
    if (hit.kind === 'include_override' || hit.matched > 0) continue
    problems.push(`规则未命中任何文件：${hit.kind} ${hit.pattern}`)
  }
  if (receipt.total_files > 0 && receipt.excluded_files === receipt.total_files) {
    problems.push(`所有 ${receipt.total_files} 个代码文件都被排除了：审计将看不到任何代码，请核对规则`)
  }
  if (hasFlag('json')) {
    console.log(JSON.stringify({ ...receipt, problems }, null, 2))
    if (problems.length > 0) process.exit(1)
    return
  }
  console.log(`范围文件：${store.path}（${store.exists ? `${store.rules.length} 条规则` : '尚未创建'}）`)
  console.log(`生效回执（脚本内复算，不调用内核）：代码文件 ${receipt.total_files} 个，排除 ${receipt.excluded_files} 个，保留 ${receipt.kept_files} 个。`)
  console.log(`按工具口径（同一 scope 入口）：audit ${receipt.by_tool.audit} / graph ${receipt.by_tool.graph} / sca ${receipt.by_tool.sca}`)
  if (receipt.rule_hits.length > 0) {
    console.log('每条规则命中：')
    for (const hit of receipt.rule_hits) {
      console.log(`  - [${hit.kind}] ${hit.pattern} → ${hit.matched} 个文件`)
    }
  }
  if (receipt.suspicious_count > 0) {
    console.log(`可疑误伤（与保留文件同名 ${receipt.suspicious_count} 个）：`)
    for (const item of receipt.suspicious) console.log(`  - ${item}`)
  }
  if (receipt.sample_excluded.length > 0) {
    console.log('被排除样例：')
    for (const item of receipt.sample_excluded) console.log(`  - ${item}`)
  }
  console.log(`口径：${receipt.note}`)
  if (problems.length > 0) {
    for (const problem of problems) console.error(`  问题：${problem}`)
    process.exit(1)
  }
  console.log('校验通过。')
}

if (command === 'add') commandAdd()
else if (command === 'remove') commandRemove()
else if (command === 'list') commandList()
else commandVerify()
