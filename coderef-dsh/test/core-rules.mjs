/**
 * `scripts/core-rules.mjs`（R5：core_rules 的人侧入口）端到端测试。
 *
 * 钉住：
 *   - 存储路径与内核 `core/wiki_generator.py:_core_rules_path` 同口径：
 *     `<kernel>/cache/pipeline/core_rules_<md5(project_key(project))[:12]>.json`
 *     （project_key = Windows 下 abspath + 小写 + 反斜杠）；
 *   - 落盘形状与 `core_rules_set/reset` 一致：{entry_files, core_names, min_files}；
 *   - show 读默认 / 自定义；set 位置参数追加 core_names、--entry-file/--core-name 覆盖、
 *     --min-files 校验；reset 回默认；--dry-run 不落盘；
 *   - 坏参数 64；损坏规则文件 show/set 非零（1），reset 可用默认值覆盖；
 *   - 可选：若本机有可用 Python，与内核 `_core_rules_path` 对拍路径一致。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = resolve(HERE, '..')
const REPO = resolve(PLUGIN, '..')
const KERNEL_REAL = join(REPO, 'coderef-ai')
const SCRIPT = join(PLUGIN, 'scripts', 'core-rules.mjs')

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** @param {string[]} args */
function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const DEFAULTS = {
  entry_files: ['main.py', 'app.py', 'server.py', 'run.py', '__init__.py'],
  core_names: [],
  min_files: 10,
}

const root = mkdtempSync(join(tmpdir(), 'coderef-core-rules-proj-'))
const kernelDir = mkdtempSync(join(tmpdir(), 'coderef-core-rules-kernel-'))
process.on('exit', () => {
  rmSync(root, { recursive: true, force: true })
  rmSync(kernelDir, { recursive: true, force: true })
})

/** 独立复算路径（不 import 脚本，避免脚本顶层 CLI 被执行）。 */
function expectedPath(projectPath) {
  let key = resolve(projectPath)
  if (process.platform === 'win32') key = key.replace(/\//g, '\\').toLowerCase()
  const ph = createHash('md5').update(key, 'utf8').digest('hex').slice(0, 12)
  return join(resolve(kernelDir), 'cache', 'pipeline', `core_rules_${ph}.json`)
}
const ruleFile = expectedPath(root)

console.log('\n# core-rules：参数校验（坏参数 64，不落盘）')

check('未知命令 / 未知参数 / 坏 --min-files / 含路径分隔符的名字 → 64', () => {
  assert.equal(run([]).code, 64)
  assert.equal(run(['bogus']).code, 64)
  assert.equal(run(['show', '--nope', 'x', '--root', root, '--kernel-dir', kernelDir]).code, 64)
  assert.equal(run(['show', 'extra', '--root', root, '--kernel-dir', kernelDir]).code, 64)
  assert.equal(run(['set', '--min-files', 'abc', '--root', root, '--kernel-dir', kernelDir]).code, 64)
  assert.equal(run(['set', '--min-files', '0', '--root', root, '--kernel-dir', kernelDir]).code, 64)
  assert.equal(run(['set', '--min-files', '2.5', '--root', root, '--kernel-dir', kernelDir]).code, 64)
  const slashEntry = run(['set', '--entry-file', 'src/main.py', '--root', root, '--kernel-dir', kernelDir])
  assert.equal(slashEntry.code, 64)
  assert.match(slashEntry.stderr, /入口文件名不能含路径分隔符/)
  const slashCore = run(['set', 'a/b', '--root', root, '--kernel-dir', kernelDir])
  assert.equal(slashCore.code, 64)
  assert.match(slashCore.stderr, /核心模块名不能含路径分隔符/)
  // set 什么都没改（空 set / 与当前相同的值）→ 64
  assert.equal(run(['set', '--root', root, '--kernel-dir', kernelDir]).code, 64)
  assert.equal(run(['reset', '--json', '--root', root, '--kernel-dir', kernelDir]).code, 64)
  assert.equal(run(['reset', 'extra', '--root', root, '--kernel-dir', kernelDir]).code, 64)
  assert.equal(existsSync(ruleFile), false, '坏参数不该写规则文件')
})

console.log('\n# core-rules：show / set / reset')

check('show：文件不存在时读默认规则（--json 可机读，exists=false）', () => {
  const human = run(['show', '--root', root, '--kernel-dir', kernelDir])
  assert.equal(human.code, 0, human.stderr)
  assert.match(human.stdout, /尚未写过，使用默认规则/)
  assert.match(human.stdout, /entry_files: \["main\.py","app\.py","server\.py","run\.py","__init__\.py"\]/)
  assert.match(human.stdout, /min_files: 10/)
  const asJson = JSON.parse(run(['show', '--json', '--root', root, '--kernel-dir', kernelDir]).stdout)
  assert.equal(asJson.exists, false)
  assert.equal(asJson.custom, false)
  assert.deepEqual(asJson.rules, DEFAULTS)
  assert.equal(asJson.path, ruleFile)
  assert.equal(asJson.defaults.min_files, 10)
})

check('set 位置参数：追加 core_names + --min-files；规则写到内核 cache/pipeline 的哈希文件（形状同 save_core_rules）', () => {
  const res = run(['set', '业务工具', 'shared', '--min-files', '8', '--root', root, '--kernel-dir', kernelDir])
  assert.equal(res.code, 0, res.stderr)
  assert.match(res.stdout, /已写入核心模块规则/)
  assert.match(res.stdout, /core_names: \[\] → \["业务工具","shared"\]/)
  assert.match(res.stdout, /min_files: 10 → 8/)
  assert.equal(existsSync(ruleFile), true, `应写到 ${ruleFile}`)
  const text = readFileSync(ruleFile, 'utf8')
  assert.match(text, /\n "/, 'indent=1，与 wiki_generator.save_core_rules 一致')
  const data = JSON.parse(text)
  assert.deepEqual(data, { entry_files: DEFAULTS.entry_files, core_names: ['业务工具', 'shared'], min_files: 8 })
})

check('set --entry-file/--core-name 覆盖对应字段；位置参数再追加 core_names（去重）', () => {
  const res = run([
    'set', '--entry-file', 'main.py,cli.py', '--entry-file', 'boot.py',
    '--core-name', 'core', 'shared', '--root', root, '--kernel-dir', kernelDir,
  ])
  assert.equal(res.code, 0, res.stderr)
  const data = JSON.parse(readFileSync(ruleFile, 'utf8'))
  assert.deepEqual(data.entry_files, ['main.py', 'cli.py', 'boot.py'])
  assert.deepEqual(data.core_names, ['core', 'shared'])
  assert.equal(data.min_files, 8, '未指定的字段保持当前值')

  const append = run(['set', 'shared', 'billing', '--root', root, '--kernel-dir', kernelDir])
  assert.equal(append.code, 0, append.stderr)
  assert.deepEqual(JSON.parse(readFileSync(ruleFile, 'utf8')).core_names, ['core', 'shared', 'billing'])
})

check('show 读到自定义规则（--json custom=true）', () => {
  const asJson = JSON.parse(run(['show', '--json', '--root', root, '--kernel-dir', kernelDir]).stdout)
  assert.equal(asJson.exists, true)
  assert.equal(asJson.custom, true)
  assert.deepEqual(asJson.rules, {
    entry_files: ['main.py', 'cli.py', 'boot.py'],
    core_names: ['core', 'shared', 'billing'],
    min_files: 8,
  })
})

check('--dry-run：set / reset 只打印不落盘', () => {
  const before = readFileSync(ruleFile, 'utf8')
  const drySet = run(['set', '--min-files', '99', '--root', root, '--kernel-dir', kernelDir, '--dry-run'])
  assert.equal(drySet.code, 0, drySet.stderr)
  assert.match(drySet.stdout, /【dry-run】不会落盘/)
  assert.match(drySet.stdout, /min_files: 8 → 99/)
  assert.equal(readFileSync(ruleFile, 'utf8'), before)
  const dryReset = run(['reset', '--root', root, '--kernel-dir', kernelDir, '--dry-run'])
  assert.equal(dryReset.code, 0, dryReset.stderr)
  assert.match(dryReset.stdout, /【dry-run】/)
  assert.equal(readFileSync(ruleFile, 'utf8'), before)
})

check('reset：写回默认规则（entry_files/core_names/min_files）', () => {
  const res = run(['reset', '--root', root, '--kernel-dir', kernelDir])
  assert.equal(res.code, 0, res.stderr)
  assert.match(res.stdout, /已重置为核心模块默认规则/)
  assert.deepEqual(JSON.parse(readFileSync(ruleFile, 'utf8')), DEFAULTS)
  const asJson = JSON.parse(run(['show', '--json', '--root', root, '--kernel-dir', kernelDir]).stdout)
  assert.equal(asJson.custom, false)
})

console.log('\n# core-rules：损坏文件与内核路径对拍')

check('损坏的规则文件：show/set 非零退出（1）不覆盖；reset 用默认值覆盖并成功', () => {
  writeFileSync(ruleFile, '{ broken', 'utf8')
  const show = run(['show', '--root', root, '--kernel-dir', kernelDir])
  assert.equal(show.code, 1)
  assert.match(show.stderr, /读取失败/)
  const set = run(['set', 'abc', '--root', root, '--kernel-dir', kernelDir])
  assert.equal(set.code, 1)
  assert.match(set.stderr, /拒绝在此基础上改写/)
  assert.equal(readFileSync(ruleFile, 'utf8'), '{ broken', 'set 不得覆盖损坏文件')
  const reset = run(['reset', '--root', root, '--kernel-dir', kernelDir])
  assert.equal(reset.code, 0, reset.stderr)
  assert.match(reset.stdout, /将用默认规则覆盖它/)
  assert.deepEqual(JSON.parse(readFileSync(ruleFile, 'utf8')), DEFAULTS)
})

check('--kernel-dir 不存在 → 64（不静默写到别处）', () => {
  const missing = join(kernelDir, 'does-not-exist')
  const res = run(['show', '--root', root, '--kernel-dir', missing])
  assert.equal(res.code, 64)
  assert.match(res.stderr, /--kernel-dir 不存在/)
})

// 可选：与内核 Python 的 _core_rules_path 对拍（有 Python 才跑；没有则如实说明跳过）。
function findPython() {
  const candidates = [process.env.CODEREF_PYTHON, process.env.PYTHON, 'python', 'python3'].filter(Boolean)
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' })
    if (probe.status === 0 && String(probe.stdout).trim() === '3') return candidate
  }
  return null
}
const python = existsSync(join(KERNEL_REAL, 'core', 'wiki_generator.py')) ? findPython() : null
if (python === null) {
  console.log('  --  跳过内核路径对拍：本机没有可用 Python（不是失败，只是未执行）')
} else {
  check('内核 Python `_core_rules_path` 与本脚本路径同口径（真实内核目录 + Windows/Posix 两路径）', () => {
    const probePath = (() => {
      let key = resolve(root)
      if (process.platform === 'win32') key = key.replace(/\//g, '\\').toLowerCase()
      const ph = createHash('md5').update(key, 'utf8').digest('hex').slice(0, 12)
      return join(resolve(KERNEL_REAL), 'cache', 'pipeline', `core_rules_${ph}.json`)
    })()
    const code = `import json, sys\nsys.path.insert(0, r'${KERNEL_REAL}')\nfrom core.wiki_generator import _core_rules_path\nprint(json.dumps(_core_rules_path(r'${root}')))`
    const out = spawnSync(python, ['-c', code], { encoding: 'utf8', cwd: KERNEL_REAL })
    assert.equal(out.status, 0, `python 调用失败：${out.stderr}`)
    const pyPath = JSON.parse(out.stdout.trim())
    const showKernel = JSON.parse(run(['show', '--json', '--root', root, '--kernel-dir', KERNEL_REAL]).stdout)
    assert.equal(showKernel.path, pyPath, '脚本算出的规则文件路径必须与内核读取路径一致')
    const norm = p => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
    assert.equal(norm(showKernel.path), norm(probePath), '独立复算的 md5 路径与脚本一致')
  })
}

console.log(`\n${passed} passed\n`)
