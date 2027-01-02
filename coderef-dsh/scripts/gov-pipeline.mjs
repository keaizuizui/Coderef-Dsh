#!/usr/bin/env node
/**
 * 治理自动化流水线（GovPipeline）的人工入口——只由人跑。
 *
 * 为什么不进模型工具面：`coderef_gov_pipeline` 会批量把一批治理工作项推进
 * Confirmed/Fixing → 复验 → Verified。`auto_verified=true` 时「复验达标」直接
 * 流转 Verified，等于替人签了「这一项治理完成」——批量自动化超出模型可见工具
 * 的职责（见 `README.md` 的「不暴露」表与 `skills/coderef/references/governance.md`）。
 * 所以模型侧没有声明；这个脚本给人在终端里用它，且**默认 `auto_verified=false`**：
 * 只推进到 Fixing 并附复验结论，达不达标由人看过再流转 Verified。
 *
 *   node scripts/gov-pipeline.mjs --root <项目根> --issue-ids iss_a,iss_b \
 *     [--changed-files src/a.py,src/b.py] [--auto-verified false|true] [--json]
 *     [--kernel-dir <内核目录>] [--python <Python 解释器>]
 *
 * 执行方式：在 `<内核目录>` 下起 Python（与宿主同一套 `core.gov_pipeline.GovPipeline`），
 * 通过 stdin 传 JSON、stdout 收 JSON；日志走 stderr，不污染 `--json` 输出。
 * 调用的就是内核本体（`core/handlers_arch.py:_gov_pipeline` 同一入口）：
 *   - 工作项须为 Confirmed/Fixing（Detected 需先人工确认；其它状态会被内核拒绝）；
 *   - 复验需要知识图谱与目标架构；缺失时内核如实返回「未达标/复验失败」，不会编造；
 *   - 会写 `<项目根>/.coderef/governance.db`（内核的治理状态库，随项目入库）。
 *
 * 默认 `auto_verified=false`：不替人自动判 Verified（需要时显式 `--auto-verified true`）。
 *
 * 退出码：0 全部处理成功 / 1 有工作项失败或内核调用失败 / 64 参数或环境不对。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

const USAGE = `用法：
  node scripts/gov-pipeline.mjs --issue-ids <id1,id2> [--root <项目根>]
      [--changed-files <文件1,文件2>] [--auto-verified false|true] [--json]
      [--kernel-dir <内核目录>] [--python <Python 解释器>]

  --issue-ids       必填：要推进的治理工作项 id（逗号分隔；仅 Confirmed/Fixing 可进流水线）
  --changed-files   可选：本次已执行的改动文件（逗号分隔，增量复验；省略=全量复验）
  --auto-verified   可选：复验达标后是否自动流转 Verified，默认 false
                    （不替人自动判 Verified；true 需显式给出，会批量替人签「已完成」）
  --root            项目根（默认当前目录）
  --json            输出内核返回的 JSON（附加 auto_verified 实际取值）
  --kernel-dir      内核目录（默认按 CODEREF_HOME → vendor/coderef-ai → ../coderef-ai → ../../coderef-ai）
  --python          Python 解释器（默认 CODEREF_PYTHON，否则 PATH 上的 python）`

/** @param {string} message @param {number} [code] */
function fail(message, code = 64) {
  console.error(`coderef-dsh 治理流水线：${message}`)
  console.error(USAGE)
  process.exit(code)
}

/** @param {string} message @param {number} [code] */
function die(message, code = 1) {
  console.error(`coderef-dsh 治理流水线：${message}`)
  process.exit(code)
}

const BOOLEAN_FLAGS = new Set(['json', 'help'])
const VALUE_FLAGS = new Set(['root', 'issue-ids', 'changed-files', 'auto-verified', 'kernel-dir', 'python'])

/** @type {Record<string, string>} */
const flags = {}
/** @type {string[]} */
const positionals = []
{
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }
    const name = token.slice(2)
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = 'true'
      continue
    }
    if (!VALUE_FLAGS.has(name)) fail(`未知参数 ${token}`)
    const value = argv[i + 1]
    if (typeof value !== 'string' || value.startsWith('--')) fail(`${token} 缺少取值`)
    flags[name] = value
    i += 1
  }
}

const hasFlag = name => Object.prototype.hasOwnProperty.call(flags, name)
const flag = (name, fallback = '') => (hasFlag(name) ? flags[name] : fallback)

if (hasFlag('help')) {
  console.log(USAGE)
  process.exit(0)
}
if (positionals.length > 0) fail(`不接受位置参数（收到 ${JSON.stringify(positionals[0])}）；请用 --issue-ids`)

/** 逗号/中文逗号分隔列表 → 去空去重。 */
function parseList(raw, flagName) {
  const items = String(raw).split(/[,，]/).map(s => s.trim()).filter(s => s.length > 0)
  if (items.length === 0) fail(`${flagName} 不能是空列表`)
  return [...new Set(items)]
}

const root = resolve(flag('root', process.cwd()))
if (!existsSync(root)) fail(`项目根不存在：${root}`)
try {
  if (!statSync(root).isDirectory()) fail(`项目根不是目录：${root}`)
} catch {
  fail(`项目根不可访问：${root}`)
}

if (!hasFlag('issue-ids')) fail('必须给 --issue-ids <id1,id2>（流水线只处理指定的在途工作项，不猜、不批量扫全库）')
const issueIds = parseList(flag('issue-ids'), '--issue-ids')

let changedFiles = null
if (hasFlag('changed-files')) changedFiles = parseList(flag('changed-files'), '--changed-files')

let autoVerified = false
if (hasFlag('auto-verified')) {
  const raw = flag('auto-verified').trim().toLowerCase()
  if (raw !== 'true' && raw !== 'false') {
    fail(`--auto-verified 只能是 true 或 false，收到 ${JSON.stringify(flag('auto-verified'))}`)
  }
  autoVerified = raw === 'true'
}

/** 内核目录：显式参数 → CODEREF_HOME → 与 core-rules.mjs 同序的候选。 */
function resolveKernelDir(explicit) {
  const hasKernel = dir => existsSync(join(dir, 'core', 'gov_pipeline.py'))
    && existsSync(join(dir, 'core', 'governance_store.py'))
  if (explicit !== '') {
    const dir = resolve(explicit)
    if (!existsSync(dir)) fail(`--kernel-dir 不存在：${dir}`)
    if (!hasKernel(dir)) fail(`--kernel-dir 不是有效内核（缺 core/gov_pipeline.py 或 core/governance_store.py）：${dir}`)
    return dir
  }
  const envHome = String(process.env.CODEREF_HOME ?? '').trim()
  if (envHome.length > 0) {
    const dir = resolve(envHome)
    if (!hasKernel(dir)) fail(`CODEREF_HOME 指向的目录不是有效内核（缺 core/gov_pipeline.py）：${dir}`)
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

const kernelDir = resolveKernelDir(flag('kernel-dir'))

const envPython = String(process.env.CODEREF_PYTHON ?? '').trim()
const python = flag('python', envPython || 'python')
if ((python.includes('/') || python.includes('\\') || isAbsolute(python)) && !existsSync(python)) {
  fail(`Python 解释器不存在：${python}；请用 --python 或 CODEREF_PYTHON 指定`)
}

/**
 * 内核调用引导：项目路径与参数经 stdin 传入，stdout 只回一个 JSON 信封。
 * 内核本体（GovPipeline）抛错时也回结构化错误，由 Node 侧统一报退出码。
 */
const BOOTSTRAP = [
  'import json, sys, traceback',
  'def _main():',
  '    try:',
  '        payload = json.loads(sys.stdin.read() or "{}")',
  '    except Exception as e:',
  '        return {"ok": False, "error": "payload 不是合法 JSON: %s" % e}',
  '    try:',
  '        from core.gov_pipeline import GovPipeline',
  '        result = GovPipeline(payload["project_path"]).run(',
  '            issue_ids=payload.get("issue_ids") or [],',
  '            changed_files=payload.get("changed_files"),',
  '            auto_verified=bool(payload.get("auto_verified", False)),',
  '        )',
  '        return {"ok": True, "result": result}',
  '    except Exception as e:',
  '        return {"ok": False, "error": "%s: %s" % (type(e).__name__, e),',
  '                "traceback": traceback.format_exc()}',
  'sys.stdout.write(json.dumps(_main(), ensure_ascii=False))',
  'sys.stdout.flush()',
].join('\n')

const payload = {
  project_path: root,
  issue_ids: issueIds,
  changed_files: changedFiles,
  auto_verified: autoVerified,
}

const spawned = spawnSync(python, ['-c', BOOTSTRAP], {
  cwd: kernelDir,
  input: JSON.stringify(payload),
  encoding: 'utf8',
  env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  maxBuffer: 64 * 1024 * 1024,
})

if (spawned.error) {
  const code = spawned.error.code === 'ENOENT' ? 64 : 1
  fail(`启动 Python 失败（${python}）：${String(spawned.error.message ?? spawned.error)}；`
    + '请用 --python 或 CODEREF_PYTHON 指定可用解释器', code)
}
if (spawned.status !== 0) {
  const detail = String(spawned.stderr ?? '').trim()
  die(`内核调用失败（python 退出码 ${spawned.status ?? '?'}）：${detail.slice(-2000) || '（stderr 为空）'}`)
}

/** @type {{ok: boolean, result?: any, error?: string, traceback?: string}} */
let envelope
try {
  envelope = JSON.parse(String(spawned.stdout ?? '').trim() || '{}')
} catch (error) {
  die(`内核返回不是合法 JSON：${String(error?.message ?? error)}；stderr：${String(spawned.stderr ?? '').trim().slice(-1000)}`)
}
if (envelope.ok !== true || envelope.result === null || typeof envelope.result !== 'object') {
  if (envelope.traceback) console.error(String(envelope.traceback).trim())
  die(`内核执行 GovPipeline 失败：${envelope.error ?? '未说明原因'}`)
}

/** 内核结果 + CLI 实际采用的 auto_verified（默认 false 可在 JSON 里核对）。 */
const result = { ...envelope.result, auto_verified: autoVerified }
const results = Array.isArray(result.results) ? result.results : []
const failedItems = results.filter(item => item?.ok !== true)
const exitCode = result.ok === true && failedItems.length === 0 && Number(result.failed ?? 0) === 0 ? 0 : 1

if (hasFlag('json')) {
  console.log(JSON.stringify(result, null, 2))
  process.exit(exitCode)
}

console.log(`治理流水线：${root}`)
console.log(`auto_verified=${autoVerified ? 'true（达标自动流转 Verified——会替人签「已完成」）' : 'false（默认：达标也不自动流转 Verified，由人复核后再流转）'}`)
if (changedFiles !== null) console.log(`增量复验范围（changed_files）：${changedFiles.join('、')}`)
console.log(`共 ${result.total ?? results.length} 项：处理成功 ${result.processed ?? 0} · 已 Verified ${result.verified ?? 0} · 失败 ${result.failed ?? failedItems.length}`)
for (const item of results) {
  const id = item?.issue_id ?? '?'
  if (item?.ok !== true) {
    console.log(`- ${id} → 失败：${item?.message ?? '内核未说明原因'}`)
    continue
  }
  const where = [item.gap_type, item.module].filter(v => typeof v === 'string' && v.length > 0).join(' @ ')
  const status = item.status ?? '?'
  const mark = item.verified === true ? '已 Verified' : '未自动 Verified'
  const reason = item.verdict?.reason ? `；复验：${item.verdict.reason}` : ''
  console.log(`- ${id}${where ? ` [${where}]` : ''} → ${status}（${mark}）${reason}`)
}
if (failedItems.length > 0) {
  console.log('提示：失败项看上面的原因（不存在 / 状态不在 Confirmed·Fixing / 状态流转被拒等）；Detected 需先由人确认。')
}
process.exit(exitCode)
