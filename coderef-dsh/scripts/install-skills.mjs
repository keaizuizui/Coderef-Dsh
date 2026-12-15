#!/usr/bin/env node
/**
 * 安装 / 更新 / 体检 CodeRef 技能包（`skills/`）。
 *
 * 为什么需要一个安装器而不是「拷过去就行」：
 *   - dsh 只扫它自己的根（project `<projectRoot>/.dsh/skills` rank 100、
 *     user `<dshHome>/skills` rank 400），拷错地方等于没装；
 *   - 拷过去之后要能回答「这是旧版还是我改过」——两者处理方式完全不同：
 *     旧版可以直接覆盖，改过的覆盖就是删用户的东西；
 *   - 同一份输入必须产出同样的字节，所以清单里只有版本号与 sha256，没有时间戳。
 *
 * 六个状态与退出码（与 `src/skill/package.js` 的判定一一对应）：
 *   clean 0 / missing 2 / outdated 3 / drift 4 / unmanaged 5 / extra 5
 *   参数或环境说不清 → 64（**不猜路径**：user 档必须显式 --dest）
 *
 * 用法：
 *   node scripts/install-skills.mjs                      # 装/更新到当前项目的 .dsh/skills
 *   node scripts/install-skills.mjs --check              # 只体检，零写入（CI 用）
 *   node scripts/install-skills.mjs --update             # 只覆盖未改动文件，本地改动跳过
 *   node scripts/install-skills.mjs --force              # 覆盖本地改动，先备份为 *.bak.<sha8>
 *   node scripts/install-skills.mjs --target user --dest <dshHome>/skills
 *   node scripts/install-skills.mjs --write-manifest     # 改了 SKILL.md 后重算清单哈希
 *
 * 幂等：装完再跑一次是 clean；`--check` 在任何状态下都不写一个字。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import {
  LOCK_NAME,
  MANIFEST_NAME,
  SKILL_PACKAGE_DIR,
  SkillUsageError,
  formatInspection,
  inspectInstall,
  listSkillFiles,
  readLock,
  readManifest,
  resolveSkillRoot,
  sha256File,
  targetPath,
  validateManifest,
} from '../src/skill/package.js'

const USAGE = `用法：node scripts/install-skills.mjs [选项]

  --check                 只体检，零写入（退出码即状态）
  --update                只覆盖「未改动」的文件；本地改动跳过并报告
  --force                 覆盖本地改动，覆盖前备份为 <文件>.bak.<sha8>
  --target <project|user> 装到项目根（默认）还是用户根
  --dest <dir>            显式指定目标根（user 档必填）
  --project <dir>         项目目录（默认 cwd；向上找最近的 .git）
  --write-manifest        重算 skills/manifest.json 里的 sha256（改完 SKILL.md 后跑）
  -h, --help              显示本帮助

退出码：0 clean / 2 missing / 3 outdated / 4 drift / 5 unmanaged|extra / 64 参数错误`

/**
 * @param {string[]} argv
 * @returns {{ check: boolean, update: boolean, force: boolean, target: string, dest?: string, project?: string, writeManifest: boolean, help: boolean }}
 */
function parseArgs(argv) {
  const out = { check: false, update: false, force: false, target: 'project', writeManifest: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : undefined
    const name = value === undefined ? arg : arg.slice(0, arg.indexOf('='))
    const take = () => {
      if (value !== undefined) return value
      const next = argv[i + 1]
      if (typeof next !== 'string' || next.startsWith('--')) throw new SkillUsageError(`${name} 需要一个值`)
      i += 1
      return next
    }
    if (name === '--check') out.check = true
    else if (name === '--update') out.update = true
    else if (name === '--force') out.force = true
    else if (name === '--write-manifest') out.writeManifest = true
    else if (name === '-h' || name === '--help') out.help = true
    else if (name === '--target') out.target = take()
    else if (name === '--dest') out.dest = take()
    else if (name === '--project') out.project = take()
    else throw new SkillUsageError(`未知参数：${name}`)
  }
  return out
}

/**
 * 重算并写回清单。只写 `skillVersion` + 每文件 sha256，没有任何时间字段。
 *
 * @param {string} packageDir
 * @returns {string} 新清单的 skillVersion
 */
function writeManifest(packageDir) {
  let skillVersion = ''
  try {
    skillVersion = readManifest(packageDir).skillVersion
  } catch {
    skillVersion = ''
  }
  if (skillVersion.length === 0) {
    try {
      skillVersion = String(JSON.parse(readFileSync(join(packageDir, '..', 'package.json'), 'utf8')).version ?? '')
    } catch {
      skillVersion = '0.0.0'
    }
  }
  const files = {}
  for (const rel of listSkillFiles(packageDir, 'coderef')) {
    files[rel] = sha256File(join(packageDir, ...rel.split('/')))
  }
  const manifest = validateManifest({ skillVersion, name: 'coderef', files })
  writeFileSync(join(packageDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest.skillVersion
}

/**
 * 备份一份即将被覆盖的文件。用内容哈希做后缀（不用时间戳）：
 * 同样的内容只会留下同一个备份，重复 --force 不会堆出一串文件。
 *
 * @param {string} file
 * @returns {string} 备份路径，'' 表示源文件不存在
 */
function backupFile(file) {
  const hash = sha256File(file)
  if (hash.length === 0) return ''
  const target = `${file}.bak.${hash.slice(0, 8)}`
  if (!existsSync(target)) writeFileSync(target, readFileSync(file))
  return target
}

/**
 * 安装/更新。返回最后一次判定的状态，供退出码使用。
 *
 * @param {object} options
 * @param {string} options.packageDir
 * @param {string} options.root
 * @param {boolean} options.force
 * @param {(line: string) => void} options.log
 * @returns {{ state: string, exitCode: number }}
 */
function install({ packageDir, root, force, log }) {
  const manifest = readManifest(packageDir)
  const lock = readLock(root)
  const before = inspectInstall({ packageDir, root })
  const written = []
  const skipped = []
  const removed = []
  const backups = []

  const writeOne = rel => {
    const from = join(packageDir, ...rel.split('/'))
    const to = targetPath(root, rel)
    mkdirSync(resolve(to, '..'), { recursive: true })
    // 内容一模一样就不碰文件：少一次写，也少一次 mtime 抖动。
    if (existsSync(to) && sha256File(to) === sha256File(from)) return
    writeFileSync(to, readFileSync(from))
    written.push(rel)
  }

  for (const rel of [...before.missing, ...before.outdated]) writeOne(rel)

  for (const rel of before.drift) {
    if (!force) {
      skipped.push(rel)
      continue
    }
    const backup = backupFile(targetPath(root, rel))
    if (backup.length > 0) backups.push(backup)
    writeOne(rel)
  }

  for (const rel of before.extra) {
    const file = targetPath(root, rel)
    if (existsSync(file)) {
      rmSync(file)
      removed.push(rel)
    }
  }

  // 账本只记「这一版我们装下去的东西」。关键点：被跳过的 drift 不能把它的
  // 当前内容写进账本——那会让下一次判定误以为「这是我们装的、人没改过」，
  // 于是下一次 --update 就敢直接覆盖用户的改动。跳过的文件保留旧账（仍是
  // drift），没账的保持无账（仍是 drift）。
  const writtenSet = new Set(written)
  const files = {}
  for (const rel of Object.keys(manifest.files).sort()) {
    const actual = sha256File(targetPath(root, rel))
    if (actual.length === 0) continue
    if (writtenSet.has(rel) || actual === manifest.files[rel]) {
      files[rel] = actual
    } else if (lock !== null && typeof lock.files[rel] === 'string') {
      files[rel] = lock.files[rel]
    }
  }
  const lockText = `${JSON.stringify({ skillVersion: manifest.skillVersion, files }, null, 2)}\n`
  const lockPath = join(root, LOCK_NAME)
  let oldLock = ''
  try {
    oldLock = readFileSync(lockPath, 'utf8')
  } catch {
    oldLock = ''
  }
  if (oldLock !== lockText) {
    mkdirSync(root, { recursive: true })
    writeFileSync(lockPath, lockText)
  }

  if (written.length > 0) log(`  写入 ${written.length} 个文件：${written.join('、')}`)
  if (removed.length > 0) log(`  清理 ${removed.length} 个旧文件：${removed.join('、')}`)
  if (backups.length > 0) log(`  已备份 ${backups.length} 个被覆盖的本地改动：${backups.join('、')}`)
  if (skipped.length > 0) {
    log(`  跳过 ${skipped.length} 个本地改动（不覆盖）：${skipped.join('、')}`)
    log('  确认这些改动可以丢弃后，再用 --force 覆盖（会先备份）。')
  }

  const after = inspectInstall({ packageDir, root })
  return { state: after.state, exitCode: after.exitCode }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  if (options.check && (options.update || options.force)) {
    throw new SkillUsageError('--check 不能与 --update / --force 同时用（前者零写入，后者要写）')
  }
  if (options.writeManifest) {
    const version = writeManifest(SKILL_PACKAGE_DIR)
    console.log(`技能清单已重算：${join(SKILL_PACKAGE_DIR, MANIFEST_NAME)}（skillVersion ${version}）`)
    return 0
  }

  const { root, target, note } = resolveSkillRoot({
    target: options.target,
    dest: options.dest,
    project: options.project,
  })
  console.log(`目标根：${root}\n  ${target} 档，${note}`)

  const before = inspectInstall({ packageDir: SKILL_PACKAGE_DIR, root })
  console.log(formatInspection(before))
  if (options.check) return before.exitCode

  const after = install({ packageDir: SKILL_PACKAGE_DIR, root, force: options.force, log: line => console.log(line) })
  if (after.state !== before.state) {
    console.log(formatInspection(inspectInstall({ packageDir: SKILL_PACKAGE_DIR, root })))
  }
  return after.exitCode
}

try {
  process.exitCode = main()
} catch (error) {
  if (error instanceof SkillUsageError) {
    console.error(`[技能] ${error.message}`)
    console.error(`\n${USAGE}`)
    process.exitCode = 64
  } else {
    console.error(`[技能] 安装失败：${String(error?.message ?? error)}`)
    process.exitCode = 64
  }
}
