/**
 * 安装器（`scripts/install-skills.mjs`）的六态与退出码。
 *
 * 这份用例只做一件重要的事：**把「会不会覆盖用户的改动」变成可执行的断言**。
 * 覆盖策略错一次就是删别人的东西，而这种错误在装的时候完全看不出来——它要等到
 * 下一次 --update 才发作。
 *
 * 覆盖到的口径：
 *   - 六态与退出码：clean 0 / missing 2 / outdated 3 / drift 4 / unmanaged|extra 5 / 用法 64；
 *   - `--check` 零写入（前后 mtime 与目录内容都不许变）；
 *   - `--update` 只覆盖未改动文件，drift 跳过；
 *   - `--force` 先备份（文件名带内容哈希，不带时间戳）；
 *   - 幂等：装两次结果一样，且第二次不重写文件。
 *
 * 全部在临时目录里跑，不碰仓库里的 skills/。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { LOCK_NAME, SKILL_PACKAGE_DIR, sha256File } from '../src/skill/package.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = resolve(HERE, '..', 'scripts', 'install-skills.mjs')
const SKILL_REL = 'coderef/SKILL.md'

const root = mkdtempSync(join(tmpdir(), 'coderef-install-skills-'))
const project = join(root, 'proj')
mkdirSync(join(project, '.git'), { recursive: true })

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/**
 * 跑一次安装器。
 * @param {string[]} args
 * @returns {{ code: number, out: string }}
 */
function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: project,
    encoding: 'utf8',
    env: process.env,
  })
  return { code: result.status ?? -1, out: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

const skillsRoot = join(project, '.dsh', 'skills')
const installed = join(skillsRoot, ...SKILL_REL.split('/'))
const lockPath = join(skillsRoot, LOCK_NAME)
const pkgText = readFileSync(join(SKILL_PACKAGE_DIR, ...SKILL_REL.split('/')), 'utf8')

/** 记录目录里所有文件的 mtime + 内容哈希，用来证明「零写入」。 */
function snapshot() {
  const out = {}
  const walk = dir => {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name)
      if (statSync(abs).isDirectory()) walk(abs)
      else out[abs] = `${statSync(abs).mtimeMs}:${sha256File(abs)}`
    }
  }
  walk(skillsRoot)
  return out
}

/** 把安装记录里的某个文件哈希改成一个具体内容（模拟「上一版装下的东西」）。 */
function setLockHash(rel, content) {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  lock.files[rel] = createHash('sha256').update(content).digest('hex')
  writeFileSync(lockPath, JSON.stringify(lock, null, 2))
}

console.log('\n# 六态与退出码')

check('空目录 --check → missing（退出 2），且一个目录都不建', () => {
  const { code, out } = run(['--check'])
  assert.equal(code, 2, out)
  assert.match(out, /missing/)
  assert.equal(existsSync(join(project, '.dsh')), false, '--check 不许创建目录')
})

check('首次安装 → clean（退出 0），SKILL.md 与安装记录都到位', () => {
  const { code, out } = run([])
  assert.equal(code, 0, out)
  assert.equal(readFileSync(installed, 'utf8'), pkgText)
  assert.ok(existsSync(lockPath), '没有安装记录就分不清 outdated 与 drift')
  const manifest = JSON.parse(readFileSync(join(SKILL_PACKAGE_DIR, 'manifest.json'), 'utf8'))
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).skillVersion, manifest.skillVersion)
})

check('再装一次幂等：clean，且文件没被重写（mtime 不变）', () => {
  const before = snapshot()
  const { code, out } = run([])
  assert.equal(code, 0, out)
  assert.deepEqual(snapshot(), before, '内容相同就不该重写文件')
})

check('--check 零写入：任何状态下目录内容与 mtime 都不变', () => {
  const before = snapshot()
  const { code } = run(['--check'])
  assert.equal(code, 0)
  assert.deepEqual(snapshot(), before)
})

check('本地改动 → drift（退出 4），--update 不覆盖', () => {
  const local = `${pkgText}\n<!-- 用户自己的备注 -->\n`
  writeFileSync(installed, local)
  assert.equal(run(['--check']).code, 4)
  const { code, out } = run(['--update'])
  assert.equal(code, 4, 'drift 没解决，最终状态仍是 drift')
  assert.match(out, /跳过/)
  assert.equal(readFileSync(installed, 'utf8'), local, '没有 --force 就不许动用户的改动')
})

check('--force 覆盖前先备份，文件名带内容哈希而不是时间戳', () => {
  const local = readFileSync(installed, 'utf8')
  const { code, out } = run(['--force'])
  assert.equal(code, 0, out)
  assert.equal(readFileSync(installed, 'utf8'), pkgText, '--force 之后应回到包内版本')
  const dir = dirname(installed)
  const backups = readdirSync(dir).filter(name => name.includes('.bak.'))
  assert.equal(backups.length, 1, `应只留一个备份，实际 ${backups.join('、')}`)
  assert.match(backups[0], /\.bak\.[0-9a-f]{8}$/, '备份后缀应为内容哈希前 8 位（不是时间戳）')
  assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), local, '备份必须是覆盖前的内容')
})

check('升级后文件未改动 → outdated（退出 3），--update 覆盖后回到 clean', () => {
  const old = 'old skill body from a previous release\n'
  writeFileSync(installed, old)
  setLockHash(SKILL_REL, old)
  const { code, out } = run(['--check'])
  assert.equal(code, 3, `旧版应判 outdated 而不是 drift：${out}`)
  assert.match(out, /outdated/)
  assert.equal(run(['--update']).code, 0)
  assert.equal(readFileSync(installed, 'utf8'), pkgText)
})

check('安装记录里有、清单里没有的旧文件 → extra（退出 5），--update 清掉', () => {
  const staleRel = 'coderef/OLD.md'
  const staleAbs = join(skillsRoot, ...staleRel.split('/'))
  writeFileSync(staleAbs, 'stale\n')
  setLockHash(staleRel, 'stale\n')
  const { code, out } = run(['--check'])
  assert.equal(code, 5, out)
  assert.match(out, /extra/)
  assert.equal(run(['--update']).code, 0)
  assert.equal(existsSync(staleAbs), false, 'extra 是升级残留，应清掉')
})

check('包目录里来历不明的文件 → unmanaged（退出 5），--update 不碰它', () => {
  const mine = join(skillsRoot, 'coderef', 'MINE.md')
  writeFileSync(mine, '我自己的东西\n')
  const { code, out } = run(['--check'])
  assert.equal(code, 5, out)
  assert.match(out, /unmanaged/)
  run(['--update'])
  assert.equal(existsSync(mine), true, 'unmanaged 不是我们的，任何模式都不许删')
  rmSync(mine)
  assert.equal(run(['--check']).code, 0)
})

console.log('\n# 目标根与参数')

check('user 档不给 --dest → 64，并说明「不猜默认路径」', () => {
  const { code, out } = run(['--target', 'user', '--check'])
  assert.equal(code, 64)
  assert.match(out, /dshHome/)
  assert.match(out, /不猜默认路径/)
})

check('--target user --dest 显式指定 → 装到指定目录（退出 0）', () => {
  const dest = join(root, 'user-skills')
  const { code, out } = run(['--target', 'user', '--dest', dest])
  assert.equal(code, 0, out)
  assert.equal(existsSync(join(dest, ...SKILL_REL.split('/'))), true)
})

check('--check 与 --update 同用 → 64（一个零写入，一个要写）', () => {
  const { code, out } = run(['--check', '--update'])
  assert.equal(code, 64)
  assert.match(out, /不能与/)
})

check('未知参数 → 64，并打印用法', () => {
  const { code, out } = run(['--nope'])
  assert.equal(code, 64)
  assert.match(out, /用法/)
})

check('--help 退出 0 且不碰磁盘', () => {
  const before = snapshot()
  const { code, out } = run(['--help'])
  assert.equal(code, 0)
  assert.match(out, /--check/)
  assert.deepEqual(snapshot(), before)
})

check('从子目录运行也能找到项目根（按 .git 向上找，不按 cwd）', () => {
  const nested = join(project, 'src', 'deep')
  mkdirSync(nested, { recursive: true })
  const result = spawnSync(process.execPath, [SCRIPT, '--check'], { cwd: nested, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout)
  assert.match(result.stdout, new RegExp(join(project, '.dsh', 'skills').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

check('别人的 skill 不算 unmanaged（目标根是共用的，不是我们独占的）', () => {
  const other = join(skillsRoot, 'someone-else', 'SKILL.md')
  mkdirSync(dirname(other), { recursive: true })
  writeFileSync(other, '---\nname: someone-else\n---\n')
  assert.equal(run(['--check']).code, 0, '同名根下别人的 skill 不归我们管')
  rmSync(join(skillsRoot, 'someone-else'), { recursive: true, force: true })
})

check('安装记录与磁盘一致、且不含时间字段', () => {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  assert.equal(lock.files[SKILL_REL], sha256File(installed))
  assert.deepEqual(Object.keys(lock).sort(), ['files', 'skillVersion'], '账本只记版本与哈希')
})

check('--write-manifest 幂等：重算两次字节完全相同，且没有时间戳', () => {
  const manifestPath = join(SKILL_PACKAGE_DIR, 'manifest.json')
  const before = readFileSync(manifestPath, 'utf8')
  const first = spawnSync(process.execPath, [SCRIPT, '--write-manifest'], { cwd: project, encoding: 'utf8' })
  assert.equal(first.status, 0, first.stderr)
  const once = readFileSync(manifestPath, 'utf8')
  spawnSync(process.execPath, [SCRIPT, '--write-manifest'], { cwd: project, encoding: 'utf8' })
  const twice = readFileSync(manifestPath, 'utf8')
  assert.equal(once, twice, '同一份输入必须产出同样的字节')
  assert.doesNotMatch(twice, /"(generatedAt|timestamp|ts|date)"/i)
  writeFileSync(manifestPath, before)
})

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} checks passed`)
