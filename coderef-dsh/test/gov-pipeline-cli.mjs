/**
 * `scripts/gov-pipeline.mjs`（R7：`coderef_gov_pipeline` 的人侧 CLI，不进模型工具面）
 * 端到端测试。
 *
 * 钉住：
 *   - 参数校验：缺 --issue-ids / 非法 --auto-verified / 未知参数 / 位置参数 / 坏 root /
 *     坏 --kernel-dir / 不存在的 --python → 64，且坏参数不落盘（不创建 .coderef）；
 *   - `--help` → 0 且文案说明默认 auto_verified=false；
 *   - 真内核（本机有可用 Python + 内核时；缺则如实 skipped，不算 PASS）：
 *     调的就是 `core.gov_pipeline.GovPipeline`——
 *     - 默认 auto_verified=false：Confirmed 项被推进到 Fixing，但不会自动 Verified；
 *       JSON 输出带 `auto_verified:false`；human 输出给出状态、复验原因与提示；
 *     - `--auto-verified true` 在 JSON 里如实回显 `auto_verified:true`；
 *     - `--changed-files` 可传入（增量复验路径不崩）；
 *     - 不存在的工作项 → 退出 1、结果里 ok:false 且写明「工作项不存在」；
 *     - `<root>/.coderef/governance.db` 是内核治理库（随项目落盘）。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveKernelPython } from './helpers/kernel-python.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = resolve(HERE, '..')
const REPO = resolve(PLUGIN, '..')
const SCRIPT = join(PLUGIN, 'scripts', 'gov-pipeline.mjs')
const KERNEL_DIR = join(REPO, 'coderef-ai')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}
const checkAsync = async (label, fn) => {
  await fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** @param {string[]} args */
function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const root = mkdtempSync(join(tmpdir(), 'coderef-gov-pipeline-'))
const emptyKernelDir = mkdtempSync(join(tmpdir(), 'coderef-gov-pipeline-empty-kernel-'))
process.on('exit', () => {
  rmSync(root, { recursive: true, force: true })
  rmSync(emptyKernelDir, { recursive: true, force: true })
})

console.log('\n# gov-pipeline：参数与环境校验（坏参数 64，不落盘）')

check('--help 退出 0，文案写明默认 auto_verified=false 与不替人自动判 Verified', () => {
  const res = run(['--help'])
  assert.equal(res.code, 0)
  assert.match(res.stdout, /--issue-ids/)
  assert.match(res.stdout, /--auto-verified/)
  assert.match(res.stdout, /默认 false/)
  assert.match(res.stdout, /不替人自动判 Verified/)
})

check('未知参数 / 位置参数 / 缺 --issue-ids / 空列表 / 非法 --auto-verified → 64', () => {
  assert.equal(run([]).code, 64)
  assert.equal(run(['--root', root]).code, 64, '缺 --issue-ids')
  assert.equal(run(['--root', root, '--issue-ids']).code, 64, '--issue-ids 缺取值')
  assert.equal(run(['--root', root, '--issue-ids', ' , ']).code, 64, '空列表')
  assert.equal(run(['--root', root, '--issue-ids', 'iss_a', '--nope', 'x']).code, 64)
  assert.equal(run(['--root', root, '--issue-ids', 'iss_a', 'extra']).code, 64)
  const badBool = run(['--root', root, '--issue-ids', 'iss_a', '--auto-verified', 'maybe'])
  assert.equal(badBool.code, 64)
  assert.match(badBool.stderr, /--auto-verified 只能是 true 或 false/)
  const badList = run(['--root', root, '--issue-ids', 'iss_a', '--changed-files', ' , '])
  assert.equal(badList.code, 64)
})

check('坏 root / 坏 --kernel-dir / 不存在的 --python → 64，且不创建 .coderef', () => {
  assert.equal(run(['--root', join(root, 'missing-dir'), '--issue-ids', 'iss_a']).code, 64)
  assert.equal(run(['--root', root, '--issue-ids', 'iss_a', '--kernel-dir', join(root, 'no-kernel')]).code, 64)
  const badKernel = run(['--root', root, '--issue-ids', 'iss_a', '--kernel-dir', emptyKernelDir])
  assert.equal(badKernel.code, 64)
  assert.match(badKernel.stderr, /core\/gov_pipeline\.py/)
  const badPy = run([
    '--root', root, '--issue-ids', 'iss_a',
    '--kernel-dir', KERNEL_DIR, '--python', join(root, 'no-such-python.exe'),
  ])
  if (existsSync(join(KERNEL_DIR, 'core', 'gov_pipeline.py'))) {
    assert.equal(badPy.code, 64)
    assert.match(badPy.stderr, /Python 解释器不存在/)
  }
  assert.equal(existsSync(join(root, '.coderef')), false, '坏参数不该在项目里创建 .coderef')
})

// ── 找可用 Python（有 loguru 才能 import 治理库）与内核 ─────────────────────
function findWorkingPython() {
  const candidates = []
  const add = p => {
    if (typeof p === 'string' && p.length > 0 && !candidates.includes(p)) candidates.push(p)
  }
  if (process.env.CODEREF_PYTHON) add(process.env.CODEREF_PYTHON)
  add(resolveKernelPython({ repoRoot: REPO }).python)
  const pathValue = process.env.PATH ?? process.env.Path ?? ''
  const names = process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python']
  for (const dir of String(pathValue).split(delimiter)) {
    if (!dir) continue
    for (const name of names) add(join(dir, name))
  }
  for (const python of candidates) {
    if (!existsSync(python)) continue
    const probe = spawnSync(python, ['-c', 'import loguru'], { encoding: 'utf8' })
    if (probe.status === 0) return python
  }
  return null
}

const hasKernel = existsSync(join(KERNEL_DIR, 'core', 'gov_pipeline.py'))
const python = process.platform === 'win32' || process.platform === 'linux' ? findWorkingPython() : null

if (!hasKernel || python === null) {
  console.log(`\n  --  skipped: 真内核集成（kernel=${hasKernel ? 'ok' : '缺 core/gov_pipeline.py'}；`
    + `python=${python ?? '未找到可 import loguru 的解释器（可设 CODEREF_PYTHON）'}）`)
  console.log(`\n${passed} checks passed`)
  process.exit(0)
}

/** 用内核 GovernanceStore 建一个 Confirmed 工作项，返回它的 id。 */
function createConfirmedIssue(projectRoot) {
  const code = [
    'import sys, json',
    'from core.governance_store import GovernanceStore',
    's = GovernanceStore(sys.argv[1])',
    'iid, action = s.upsert_issue({"type": "cycle", "modules": ["a", "b"], "severity": "high", "module": "a"})',
    'ok, msg = s.transition(iid, "Confirmed", actor="human", detail="test setup")',
    's.close()',
    'print(json.dumps({"id": iid, "action": action, "ok": ok, "msg": msg}))',
  ].join('\n')
  const res = spawnSync(python, ['-c', code, projectRoot], {
    cwd: KERNEL_DIR,
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(res.status, 0, `建工作项失败：${res.stderr}`)
  const parsed = JSON.parse(res.stdout.trim())
  assert.equal(parsed.action, 'created')
  assert.equal(parsed.ok, true)
  return parsed.id
}

/** 直接读治理库核对工作项状态（不经 CLI）。 */
function issueStatus(projectRoot, issueId) {
  const code = [
    'import sys, json',
    'from core.governance_store import GovernanceStore',
    's = GovernanceStore(sys.argv[1])',
    'iss = s.get_issue(sys.argv[2])',
    's.close()',
    'print(json.dumps({"status": iss["status"] if iss else None}))',
  ].join('\n')
  const res = spawnSync(python, ['-c', code, projectRoot, issueId], {
    cwd: KERNEL_DIR,
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(res.status, 0, `读工作项失败：${res.stderr}`)
  return JSON.parse(res.stdout.trim()).status
}

const baseArgs = ['--root', root, '--kernel-dir', KERNEL_DIR, '--python', python]

console.log('\n# gov-pipeline：真内核 GovPipeline（人侧 CLI）')

let issueId = ''
check('准备：内核 GovernanceStore 建一条 Confirmed 工作项（Detected→Confirmed 由人确认）', () => {
  issueId = createConfirmedIssue(root)
  assert.match(issueId, /^iss_[0-9a-f]+$/)
  assert.equal(issueStatus(root, issueId), 'Confirmed')
})

check('默认（不传 --auto-verified）human 输出：推进到 Fixing、不自动 Verified、给出复验原因', () => {
  const res = run([...baseArgs, '--issue-ids', issueId])
  assert.equal(res.code, 0, res.stderr)
  assert.match(res.stdout, /auto_verified=false（默认：达标也不自动流转 Verified，由人复核后再流转）/)
  assert.ok(res.stdout.includes(issueId))
  assert.match(res.stdout, /→ Fixing（未自动 Verified）/)
  assert.match(res.stdout, /复验：知识图谱不存在/)
  assert.equal(existsSync(join(root, '.coderef', 'governance.db')), true, '治理库落在 <root>/.coderef/governance.db')
  assert.equal(issueStatus(root, issueId), 'Fixing', '默认不替人自动判 Verified')
})

await checkAsync('--json 输出可解析：auto_verified=false 如实回显，结果字段对齐内核', async () => {
  const res = run([...baseArgs, '--issue-ids', issueId, '--json'])
  assert.equal(res.code, 0, res.stderr)
  const parsed = JSON.parse(res.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.tool, 'coderef_gov_pipeline')
  assert.equal(parsed.auto_verified, false)
  assert.equal(parsed.total, 1)
  assert.equal(parsed.processed, 1)
  assert.equal(parsed.verified, 0)
  assert.equal(parsed.results[0].ok, true)
  assert.equal(parsed.results[0].issue_id, issueId)
  assert.equal(parsed.results[0].status, 'Fixing')
  assert.equal(parsed.results[0].verified, false)
  assert.match(parsed.results[0].verdict.reason, /知识图谱不存在/)
})

await checkAsync('--auto-verified true 如实回显；无图谱时仍未达标，不编造 Verified', async () => {
  const res = run([...baseArgs, '--issue-ids', issueId, '--auto-verified', 'true', '--json'])
  assert.equal(res.code, 0, res.stderr)
  const parsed = JSON.parse(res.stdout)
  assert.equal(parsed.auto_verified, true)
  assert.equal(parsed.verified, 0)
  assert.equal(parsed.results[0].status, 'Fixing')
  assert.equal(issueStatus(root, issueId), 'Fixing')
})

await checkAsync('--changed-files 逗号列表可传入（增量复验路径不崩）', async () => {
  const res = run([...baseArgs, '--issue-ids', issueId, '--changed-files', 'src/a.py,src/b.py', '--json'])
  assert.equal(res.code, 0, res.stderr)
  const parsed = JSON.parse(res.stdout)
  assert.equal(parsed.results.length, 1)
  assert.equal(parsed.results[0].issue_id, issueId)
})

await checkAsync('不存在的工作项：退出 1，human/json 都如实报「工作项不存在」', async () => {
  const missing = 'iss_doesnotexist'
  const human = run([...baseArgs, '--issue-ids', missing])
  assert.equal(human.code, 1)
  assert.match(human.stdout, new RegExp(`- ${missing} → 失败：工作项不存在`))
  assert.match(human.stdout, /共 1 项：.*失败 1/)
  const asJson = run([...baseArgs, '--issue-ids', `${issueId},${missing}`, '--json'])
  assert.equal(asJson.code, 1, '有失败项 → 非零退出')
  const parsed = JSON.parse(asJson.stdout)
  assert.equal(parsed.total, 2)
  assert.equal(parsed.processed, 1)
  assert.equal(parsed.failed, 1)
  const failed = parsed.results.find(item => item.issue_id === missing)
  assert.equal(failed.ok, false)
  assert.match(failed.message, /工作项不存在/)
})

check('只读核对：临时项目 .coderef 下没有多出别的杂项（治理库是唯一落盘产物）', () => {
  const entries = readdirSync(join(root, '.coderef')).sort()
  assert.deepEqual(entries, ['governance.db'])
  mkdirSync(join(root, '.coderef'), { recursive: true })
})

console.log(`\n${passed} checks passed`)
