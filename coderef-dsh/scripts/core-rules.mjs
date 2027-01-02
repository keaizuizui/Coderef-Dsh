#!/usr/bin/env node
/**
 * 核心模块判定规则（core_rules）的人工入口——只由人跑。
 *
 * 背景：`coderef_whitelist` 的 `core_rules_get/set/reset` 是有意不给模型用的
 * （「标尺不能由被评者改」，见 `src/tools/declarations/whitelist.js`），但 6.x 也
 * 没给人留入口——Wiki 漏了核心模块时只能去改内核的规则文件。本脚本补这个入口。
 *
 *   node scripts/core-rules.mjs show [--json]
 *   node scripts/core-rules.mjs set --core-name "业务工具" --core-name shared --min-files 8
 *   node scripts/core-rules.mjs set 业务工具 shared            # 位置参数追加到 core_names
 *   node scripts/core-rules.mjs set --entry-files main.py,cli.py --min-files 12
 *   node scripts/core-rules.mjs reset
 *
 * 每个命令都支持 `--root <项目根>`（默认 cwd）、`--kernel-dir <内核目录>`（默认按
 * 宿主同一套顺序解析：CODEREF_HOME → <plugin>/vendor/coderef-ai →
 * <plugin>/coderef-ai → <repo>/coderef-ai）；写命令支持 `--dry-run`。
 *
 * 写的是内核**实际读取**的存储（不是 .coderef/ 下的投影）：
 *   core/wiki_generator.py:4051 `_core_rules_path(project_path)`
 *     = <内核目录>/cache/pipeline/core_rules_<md5(project_key(project))[:12]>.json
 *   - project_key = normcase(abspath(expanduser(project_path)))（core/path_key.py）；
 *     Windows 上即「绝对路径 + 小写 + 反斜杠」；
 *   - 文件内容（core/wiki_constants.py 默认值 + wiki_generator._load_core_rules）：
 *     { "entry_files": ["main.py","app.py","server.py","run.py","__init__.py"],
 *       "core_names": [], "min_files": 10 }
 *     省略某字段 = 该项取默认值；本脚本总是写全三个字段（与内核 core_rules_set /
 *     core_rules_reset 的落盘形状一致，indent=1）。
 *
 * 说明：规则文件在内核目录的 cache/pipeline 下，按项目路径哈希分文件，**不跟随
 * 项目进版本库**（内核原本如此，非本脚本新造）。入口文件名按 basename 匹配
 * （wiki_generator.py:805 `os.path.basename(f) in entry_files`），core_names 是
 * 项目顶层目录名，min_files 是该目录下代码文件数阈值。
 *
 * 退出码：0 成功 / 1 规则文件损坏或读取失败 / 64 参数或环境不对。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 默认规则（与 core/wiki_constants.py DEFAULT_ENTRY_FILES / DEFAULT_MIN_FILES 同值）。 */
export const DEFAULT_CORE_RULES = Object.freeze({
  entry_files: Object.freeze(['main.py', 'app.py', 'server.py', 'run.py', '__init__.py']),
  core_names: Object.freeze([]),
  min_files: 10,
})

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

const USAGE = `用法：
  node scripts/core-rules.mjs show [--json] [--root <项目根>] [--kernel-dir <内核目录>]
  node scripts/core-rules.mjs set [<核心模块名>…] [--entry-file <入口文件名>]… [--core-name <模块名>]…
      [--min-files <n>] [--root <项目根>] [--kernel-dir <内核目录>] [--dry-run]
  node scripts/core-rules.mjs reset [--root <项目根>] [--kernel-dir <内核目录>] [--dry-run]`

/** @param {string} message @param {number} [code] */
function fail(message, code = 64) {
  console.error(`coderef-dsh 核心模块规则：${message}`)
  console.error(USAGE)
  process.exit(code)
}

/** @param {string} message @param {number} [code] */
function die(message, code = 1) {
  console.error(`coderef-dsh 核心模块规则：${message}`)
  process.exit(code)
}

/**
 * 与 core/path_key.py `project_key` 同口径：展开 ~ → 绝对路径 →（Windows）normcase。
 * @param {string} projectPath
 */
export function projectKey(projectPath) {
  let p = String(projectPath ?? '')
  if (p === '~') p = homedir()
  else if (p.startsWith('~/') || p.startsWith('~\\')) p = join(homedir(), p.slice(2))
  let abs = resolve(p)
  if (process.platform === 'win32') abs = abs.replace(/\//g, '\\').toLowerCase()
  return abs
}

/**
 * 内核读取的规则文件路径（core/wiki_generator.py:_core_rules_path 同口径）。
 * @param {string} kernelDir
 * @param {string} projectPath
 */
export function coreRulesPath(kernelDir, projectPath) {
  const ph = createHash('md5').update(projectKey(projectPath), 'utf8').digest('hex').slice(0, 12)
  return join(resolve(kernelDir), 'cache', 'pipeline', `core_rules_${ph}.json`)
}

/**
 * 解析内核目录：显式参数 → CODEREF_HOME → 与宿主 kernel-home.js 同序的三个候选。
 * 显式/CODEREF_HOME 必须指向含 core/mcp_server.py 的内核；候选逐个探测。
 * @param {string} explicit
 */
function resolveKernelDir(explicit) {
  const hasKernel = dir => existsSync(join(dir, 'core', 'mcp_server.py'))
  if (explicit !== '') {
    const dir = resolve(explicit)
    if (!existsSync(dir)) fail(`--kernel-dir 不存在：${dir}`)
    return dir
  }
  const envHome = String(process.env.CODEREF_HOME ?? '').trim()
  if (envHome.length > 0) {
    const dir = resolve(envHome)
    if (!hasKernel(dir)) fail(`CODEREF_HOME 指向的目录不是内核（缺 core/mcp_server.py）：${dir}`)
    return dir
  }
  const candidates = [
    join(SCRIPT_DIR, '..', 'vendor', 'coderef-ai'),
    join(SCRIPT_DIR, '..', 'coderef-ai'),
    join(SCRIPT_DIR, '..', '..', 'coderef-ai'),
  ].map(dir => resolve(dir))
  for (const dir of candidates) {
    if (hasKernel(dir)) return dir
  }
  fail(`找不到内核目录（已检查：${candidates.join('、')}）；请用 --kernel-dir 或 CODEREF_HOME 指定`)
  throw new Error('unreachable')
}

/**
 * 读规则文件。
 * @returns {{ path: string, exists: boolean, corrupt: boolean, error?: string, rules: { entry_files: string[], core_names: string[], min_files: number } }}
 */
export function readCoreRules(kernelDir, projectPath) {
  const path = coreRulesPath(kernelDir, projectPath)
  const rules = {
    entry_files: [...DEFAULT_CORE_RULES.entry_files],
    core_names: [...DEFAULT_CORE_RULES.core_names],
    min_files: DEFAULT_CORE_RULES.min_files,
  }
  if (!existsSync(path)) return { path, exists: false, corrupt: false, rules }
  let saved
  try {
    saved = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { path, exists: true, corrupt: true, error: `不是合法 JSON：${String(error?.message ?? error)}`, rules }
  }
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) {
    return { path, exists: true, corrupt: true, error: '顶层不是 JSON 对象', rules }
  }
  // 与 _load_core_rules 同口径：有该字段才覆盖默认值；字段类型不合法沿用默认。
  if (Array.isArray(saved.entry_files)) rules.entry_files = saved.entry_files.map(String)
  if (Array.isArray(saved.core_names)) rules.core_names = saved.core_names.map(String)
  if (Number.isInteger(saved.min_files)) rules.min_files = saved.min_files
  return { path, exists: true, corrupt: false, rules }
}

/** 原子写（tmp + rename），形状与 wiki_generator.save_core_rules 一致（indent=1）。 */
function writeCoreRules(path, rules) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  const text = JSON.stringify(rules, null, 1)
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 清理失败不掩盖原错误 */ }
    throw error
  }
}

function parseList(raw, flagName) {
  const items = String(raw).split(/[,，]/).map(s => s.trim()).filter(s => s.length > 0)
  if (items.length === 0) fail(`${flagName} 不能是空列表`)
  return items
}

function validateEntryFiles(list) {
  for (const name of list) {
    if (/[/\\]/.test(name)) fail(`入口文件名不能含路径分隔符：${JSON.stringify(name)}（内核按 basename 匹配）`)
  }
  return list
}

function validateCoreNames(list) {
  for (const name of list) {
    if (/[/\\]/.test(name)) fail(`核心模块名不能含路径分隔符：${JSON.stringify(name)}（内核按项目顶层目录名匹配）`)
  }
  return list
}

function dedupe(list) {
  return [...new Set(list)]
}

// ── CLI ──────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
const command = argv[0]
if (!['show', 'set', 'reset'].includes(command)) {
  fail(`未知命令 ${JSON.stringify(command ?? '')}（可用 show / set / reset）`)
}

const BOOLEAN_FLAGS = new Set(['json', 'dry-run'])
const MULTI_VALUE_FLAGS = new Set(['entry-file', 'entry-files', 'core-name', 'core-names'])
const SINGLE_VALUE_FLAGS = new Set(['root', 'kernel-dir', 'min-files'])

/** @type {Record<string, string>} */
const flags = {}
/** @type {Record<string, string[]>} */
const multi = {}
/** @type {string[]} */
const positionals = []
{
  const rest = argv.slice(1)
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }
    const name = token.slice(2)
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = 'true'
      continue
    }
    if (!MULTI_VALUE_FLAGS.has(name) && !SINGLE_VALUE_FLAGS.has(name)) fail(`未知参数 ${token}`)
    const value = rest[i + 1]
    if (typeof value !== 'string' || value.startsWith('--')) fail(`${token} 缺少取值`)
    i += 1
    if (MULTI_VALUE_FLAGS.has(name)) {
      const canonical = name.startsWith('entry') ? 'entry-files' : 'core-names'
      multi[canonical] = [...(multi[canonical] ?? []), ...parseList(value, token)]
    } else {
      flags[name] = value
    }
  }
}

const hasFlag = name => Object.prototype.hasOwnProperty.call(flags, name)
const flag = (name, fallback = '') => (hasFlag(name) ? flags[name] : fallback)

if (positionals.length > 0 && command !== 'set') {
  fail(`${command} 不接受位置参数（收到 ${JSON.stringify(positionals[0])}）`)
}
if (command === 'show' && ((multi['entry-files'] ?? multi['core-names'] ?? flags['min-files']) || hasFlag('dry-run'))) {
  fail('show 不接受 --entry-file / --core-name / --min-files / --dry-run')
}
if (command === 'reset' && ((multi['entry-files'] ?? multi['core-names'] ?? flags['min-files']))) {
  fail('reset 不接受 --entry-file / --core-name / --min-files（重置为默认规则，不改写单项）')
}
if (hasFlag('json') && command !== 'show') fail('--json 只用于 show')

const root = resolve(flag('root', process.cwd()))
if (!existsSync(root)) fail(`项目根不存在：${root}`)
const kernelDir = resolveKernelDir(flag('kernel-dir'))

const by = (() => {
  try {
    return userInfo().username
  } catch {
    return 'human'
  }
})()

function rulesEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function formatRules(rules) {
  return [
    `entry_files: ${JSON.stringify(rules.entry_files)}`,
    `core_names: ${JSON.stringify(rules.core_names)}`,
    `min_files: ${rules.min_files}`,
  ]
}

function commandShow() {
  const store = readCoreRules(kernelDir, root)
  if (store.corrupt) {
    die(`${store.path} 读取失败（${store.error}）；内核加载时会静默回退默认规则，请人工修复该文件`)
  }
  const custom = store.exists && !rulesEqual(store.rules, {
    entry_files: [...DEFAULT_CORE_RULES.entry_files],
    core_names: [...DEFAULT_CORE_RULES.core_names],
    min_files: DEFAULT_CORE_RULES.min_files,
  })
  if (hasFlag('json')) {
    console.log(JSON.stringify({
      project_root: root,
      kernel_dir: kernelDir,
      path: store.path,
      exists: store.exists,
      custom,
      rules: store.rules,
      defaults: {
        entry_files: [...DEFAULT_CORE_RULES.entry_files],
        core_names: [...DEFAULT_CORE_RULES.core_names],
        min_files: DEFAULT_CORE_RULES.min_files,
      },
    }, null, 2))
    return
  }
  console.log(`规则文件：${store.path}（${store.exists ? '已自定义' : '尚未写过，使用默认规则'}）`)
  console.log(`项目：${root}`)
  for (const line of formatRules(store.rules)) console.log(`  ${line}`)
  console.log('说明：entry_files 按文件名匹配入口；core_names 强制核心模块（顶层目录名）；min_files 为目录代码文件数阈值。')
}

function commandSet() {
  const store = readCoreRules(kernelDir, root)
  if (store.corrupt) die(`${store.path} 读取失败（${store.error}）；拒绝在此基础上改写，请先人工修复或先 reset`)
  const next = {
    entry_files: [...store.rules.entry_files],
    core_names: [...store.rules.core_names],
    min_files: store.rules.min_files,
  }

  if ((multi['entry-files'] ?? []).length > 0) {
    next.entry_files = validateEntryFiles(dedupe(multi['entry-files']))
  }
  if ((multi['core-names'] ?? []).length > 0) {
    next.core_names = validateCoreNames(dedupe(multi['core-names']))
  }
  if (positionals.length > 0) {
    const extra = validateCoreNames(positionals.map(s => s.trim()).filter(s => s.length > 0))
    if (extra.length === 0) fail('位置参数里有空的核心模块名')
    next.core_names = dedupe([...next.core_names, ...extra])
  }
  if (hasFlag('min-files')) {
    const raw = flag('min-files').trim()
    if (!/^\d+$/.test(raw)) fail(`--min-files 必须是正整数，收到 ${JSON.stringify(raw)}`)
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < 1) fail(`--min-files 必须 ≥ 1，收到 ${raw}`)
    next.min_files = value
  }

  if (rulesEqual(next, store.rules)) {
    fail('set 没有带来任何变化（请给位置参数/--entry-file/--core-name/--min-files 之一，且值需与当前不同）')
  }
  const dryRun = hasFlag('dry-run')
  if (!dryRun) {
    try {
      writeCoreRules(store.path, next)
    } catch (error) {
      die(`写入 ${store.path} 失败：${String(error?.message ?? error)}`)
    }
  }
  if (dryRun) console.log('【dry-run】不会落盘：')
  console.log(`${dryRun ? '将写入' : '已写入'}核心模块规则：${store.path}`)
  if (store.rules.entry_files.join('\u0000') !== next.entry_files.join('\u0000')) {
    console.log(`  entry_files: ${JSON.stringify(store.rules.entry_files)} → ${JSON.stringify(next.entry_files)}`)
  }
  if (store.rules.core_names.join('\u0000') !== next.core_names.join('\u0000')) {
    console.log(`  core_names: ${JSON.stringify(store.rules.core_names)} → ${JSON.stringify(next.core_names)}`)
  }
  if (store.rules.min_files !== next.min_files) {
    console.log(`  min_files: ${store.rules.min_files} → ${next.min_files}`)
  }
  console.log(`生效规则：${formatRules(next).join('；')}`)
  console.log(`（op=${by}；下次 Wiki/审计生成时内核读取该文件生效）`)
}

function commandReset() {
  const store = readCoreRules(kernelDir, root)
  const defaults = {
    entry_files: [...DEFAULT_CORE_RULES.entry_files],
    core_names: [...DEFAULT_CORE_RULES.core_names],
    min_files: DEFAULT_CORE_RULES.min_files,
  }
  const dryRun = hasFlag('dry-run')
  if (store.corrupt) {
    console.log(`注意：现有 ${store.path} 读取失败（${store.error}），reset 将用默认规则覆盖它。`)
  }
  if (!dryRun) {
    try {
      writeCoreRules(store.path, defaults)
    } catch (error) {
      die(`写入 ${store.path} 失败：${String(error?.message ?? error)}`)
    }
  }
  if (dryRun) console.log('【dry-run】不会落盘：')
  console.log(`${dryRun ? '将重置' : '已重置'}为核心模块默认规则：${store.path}`)
  console.log(`默认规则：${formatRules(defaults).join('；')}`)
  console.log(`（op=${by}）`)
}

if (command === 'show') commandShow()
else if (command === 'set') commandSet()
else commandReset()
