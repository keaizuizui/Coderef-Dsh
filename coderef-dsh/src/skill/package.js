/**
 * 技能包的安装态：一份判定，三处共用。
 *
 * 为什么要有这个模块：`skills/` 是随插件发布的**文件包**，而 dsh 只认它自己
 * 扫描到的 `<root>/<name>/SKILL.md`。插件改了一版技能，磁盘上那份可能还是旧的，
 * 甚至被人改过——如果宿主侧不知道，模型就会拿着一份与当前工具面不符的说明书
 * 干活。所以要有「装没装、是不是旧的、是不是被人改过」的判定，并且这条判定
 * 必须在**安装器**与**pre-step 注入**之间共用一份实现，不能各写一套。
 *
 * 只用 `node:` 内置（L0-0005：`src/**` 不 import 宿主包，也不引第三方依赖）。
 *
 * 六个状态（与 `scripts/install-skills.mjs` 的退出码一一对应）：
 *   clean     0  清单里的文件全在、内容全对，且没有我们留下的旧文件
 *   missing   2  该有的文件不在（多半还没装）
 *   outdated  3  文件是我们装的、人没改过，但插件已经往前走了
 *   drift     4  文件内容既不是当前版本、也不是我们装下的那一版 → 本地改过
 *   unmanaged 5  `<root>/<name>/` 下有既不在清单、也不在安装记录里的文件
 *   extra     5  安装记录里有、当前清单已经没有的旧文件（升级残留）
 *
 * 为什么 outdated 与 drift 必须分开：前者可以安全覆盖，后者覆盖就等于删掉
 * 用户的手写内容。只靠「哈希不等」分不开这两种，所以安装时留一份记录
 * （`<root>/.coderef-skills.json`：装下时每个文件的哈希，禁止时间戳）。
 *
 * 「禁止时间戳」是硬要求：同一份输入必须产出同样的字节，否则每次安装都像
 * 改过（manifest 里出现 `generatedAt` 就等于给未来埋一个永远不干净的 diff）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 随包发布的技能目录（`coderef-dsh/skills`）。 */
export const SKILL_PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills')

/** 清单文件名（在技能包目录内）。 */
export const MANIFEST_NAME = 'manifest.json'

/** 安装记录文件名（在目标根内）。它不参与 dsh 的 skill 发现，只是我们自己的账本。 */
export const LOCK_NAME = '.coderef-skills.json'

/** 六态 → 退出码。64 留给「参数/环境说不清」，绝不猜路径。 */
export const EXIT_CODES = Object.freeze({
  clean: 0,
  missing: 2,
  outdated: 3,
  drift: 4,
  unmanaged: 5,
  extra: 5,
})

/** 参数/环境错误：调用方（安装器）据此以 64 退出。 */
export class SkillUsageError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message)
    this.name = 'SkillUsageError'
    this.exitCode = 64
  }
}

/** @param {string} path */
export function sha256File(path) {
  try {
    // 技能文件都是文本；按 LF 归一后哈希，Windows 检出（CRLF）与 Linux CI（LF）才一致。
    const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
    return createHash('sha256').update(text, 'utf8').digest('hex')
  } catch {
    return ''
  }
}

function isHex64(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

/**
 * 校验清单形状。形状坏了必须抛错：拿一份坏清单去比对，会把「读不到」
 * 判成「全是 drift」，然后引导用户 --force 覆盖掉自己的改动。
 *
 * @param {any} manifest
 * @returns {{ skillVersion: string, name: string, files: Record<string, string> }}
 */
export function validateManifest(manifest) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new SkillUsageError('manifest 必须是对象')
  }
  const skillVersion = manifest.skillVersion
  if (typeof skillVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(skillVersion)) {
    throw new SkillUsageError(`manifest.skillVersion 必须是 semver（当前 ${JSON.stringify(skillVersion)}）`)
  }
  const name = typeof manifest.name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.name)
    ? manifest.name
    : ''
  if (name.length === 0) {
    throw new SkillUsageError(`manifest.name 必须是 kebab-case（当前 ${JSON.stringify(manifest.name)}）`)
  }
  const files = manifest.files
  if (files === null || typeof files !== 'object' || Array.isArray(files)) {
    throw new SkillUsageError('manifest.files 必须是 {相对路径: sha256} 对象')
  }
  const entries = Object.entries(files)
  if (entries.length === 0) throw new SkillUsageError('manifest.files 不能为空')
  for (const [rel, hash] of entries) {
    if (typeof rel !== 'string' || rel.length === 0) throw new SkillUsageError('manifest.files 的键必须是非空相对路径')
    if (rel.includes('\\') || rel.startsWith('/') || rel.split('/').includes('..')) {
      throw new SkillUsageError(`manifest.files 的键必须是包内相对路径且不得越界：${rel}`)
    }
    if (!isHex64(hash)) throw new SkillUsageError(`manifest.files['${rel}'] 必须是 64 位小写 sha256`)
  }
  return { skillVersion, name, files: { ...files } }
}

/**
 * @param {string} [packageDir]
 * @returns {{ skillVersion: string, name: string, files: Record<string, string> }}
 */
export function readManifest(packageDir = SKILL_PACKAGE_DIR) {
  const file = join(packageDir, MANIFEST_NAME)
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    throw new SkillUsageError(`读不到技能清单：${file}`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new SkillUsageError(`技能清单不是合法 JSON（${file}）：${String(error?.message ?? error)}`)
  }
  return validateManifest(parsed)
}

/**
 * 读安装记录。没有/坏了都返回 null：坏账本只意味着「分不清 outdated 与
 * drift」，那就一律按 drift 处理（保守：不覆盖）。
 *
 * @param {string} root
 * @returns {{ skillVersion: string, files: Record<string, string> } | null}
 */
export function readLock(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, LOCK_NAME), 'utf8'))
    const files = parsed?.files
    if (files === null || typeof files !== 'object' || Array.isArray(files)) return null
    const clean = {}
    for (const [rel, hash] of Object.entries(files)) {
      if (typeof rel === 'string' && isHex64(hash)) clean[rel] = hash
    }
    return { skillVersion: String(parsed?.skillVersion ?? ''), files: clean }
  } catch {
    return null
  }
}

/** 安装器自己的备份文件名（`<文件>.bak.<sha8>`）：它属于我们，不算 unmanaged。 */
const BACKUP_RE = /\.bak\.[0-9a-f]{8}$/

/**
 * 列出 `<root>/<name>/` 下的所有文件（包内相对路径）。
 * 只扫我们自己的目录：目标根里可能还有用户别的 skill，那些不归我们管。
 *
 * @param {string} root
 * @param {string} name
 * @returns {string[]}
 */
export function listSkillFiles(root, name) {
  const base = join(root, name)
  const out = []
  const walk = (dir, prefix) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(dir, entry.name), rel)
      else out.push(rel)
    }
  }
  walk(base, name)
  return out.sort()
}

/**
 * 判定一次安装态。
 *
 * @param {object} options
 * @param {string} [options.packageDir] 技能包目录（默认随包目录）
 * @param {string} options.root 目标根（dsh 扫描的那个 skills 目录）
 * @returns {{
 *   ok: boolean, state: string, exitCode: number, skillVersion: string, name: string, root: string,
 *   clean: string[], missing: string[], outdated: string[], drift: string[],
 *   extra: string[], unmanaged: string[],
 * }}
 */
export function inspectInstall({ packageDir = SKILL_PACKAGE_DIR, root } = {}) {
  if (typeof root !== 'string' || root.length === 0) throw new SkillUsageError('缺少目标根：不知道该比对哪个目录')
  const manifest = readManifest(packageDir)
  const lock = readLock(root)
  const result = {
    ok: true,
    state: 'clean',
    exitCode: 0,
    skillVersion: manifest.skillVersion,
    name: manifest.name,
    root,
    clean: [],
    missing: [],
    outdated: [],
    drift: [],
    extra: [],
    unmanaged: [],
  }

  for (const [rel, expected] of Object.entries(manifest.files)) {
    const actual = sha256File(join(root, ...rel.split('/')))
    if (actual.length === 0) result.missing.push(rel)
    else if (actual === expected) result.clean.push(rel)
    else if (lock !== null && lock.files[rel] === actual) result.outdated.push(rel)
    else result.drift.push(rel)
  }

  // extra：我们装过、这一版不再发布的文件（只在文件还在时算）。
  if (lock !== null) {
    for (const rel of Object.keys(lock.files)) {
      if (rel in manifest.files) continue
      if (sha256File(join(root, ...rel.split('/'))).length > 0) result.extra.push(rel)
    }
  }

  // unmanaged：包目录里既不在清单、也不在安装记录中的文件。
  // 备份是我们自己的产物（--force 时留下），不能算「不认识的文件」——
  // 否则每次 --force 之后 --check 都会永久停在退出码 5。
  for (const rel of listSkillFiles(root, manifest.name)) {
    if (rel in manifest.files) continue
    if (lock !== null && rel in lock.files) continue
    if (BACKUP_RE.test(rel)) continue
    result.unmanaged.push(rel)
  }

  // 取最严重的那一态：drift 会被覆盖风险最高，其次 outdated（不更新就会说错），
  // 再是 missing（没装），最后才是与内容无关的多余文件。
  result.state = result.drift.length > 0 ? 'drift'
    : result.outdated.length > 0 ? 'outdated'
      : result.missing.length > 0 ? 'missing'
        : result.extra.length > 0 ? 'extra'
          : result.unmanaged.length > 0 ? 'unmanaged'
            : 'clean'
  result.exitCode = EXIT_CODES[result.state] ?? 5
  result.ok = result.state === 'clean'
  return result
}

/**
 * 把一次判定渲染成给人看的多行文本（安装器的输出）。
 *
 * @param {ReturnType<typeof inspectInstall>} inspection
 * @returns {string}
 */
export function formatInspection(inspection) {
  const lines = [
    `技能包 ${inspection.name} ${inspection.skillVersion} → ${inspection.root}`,
  ]
  const bucket = [
    ['clean', inspection.clean],
    ['missing', inspection.missing],
    ['outdated', inspection.outdated],
    ['drift', inspection.drift],
    ['extra', inspection.extra],
    ['unmanaged', inspection.unmanaged],
  ]
  for (const [label, files] of bucket) {
    if (files.length === 0) continue
    lines.push(`  ${label}（${files.length}）：${files.slice(0, 8).join('、')}${files.length > 8 ? '…' : ''}`)
  }
  lines.push(`结论：${inspection.state}（退出码 ${inspection.exitCode}）`)
  return lines.join('\n')
}

/**
 * pre-step 用的一行状态：只有「装了但不对」才说话。
 *
 * 三条口径：
 *   - missing 静默：还没装 skill 是常见起点，每轮提醒只会变成噪音；
 *   - outdated / drift 说清楚「哪一步不对、怎么修」，不新增工具；
 *   - 10 分钟节流：这条判断要读盘，没必要每轮都做；`--check` 仍可随时看真值。
 *
 * @param {object} options
 * @param {string} [options.packageDir]
 * @param {string | (() => string)} options.projectRoot
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs]
 * @returns {{ summary: () => string, refresh: (force?: boolean) => string }}
 */
export function createSkillStatus({ packageDir = SKILL_PACKAGE_DIR, projectRoot, now = () => Date.now(), ttlMs = 600_000, proposals, proposalKind = 'skill-update' } = {}) {
  const rootOf = typeof projectRoot === 'function' ? projectRoot : () => projectRoot
  let at = 0
  let judged = false
  let text = ''

  function compute() {
    const project = String(rootOf() ?? '')
    if (project.length === 0) return ''
    // 项目根下的 `.dsh/skills` 是 dsh 的第一优先级（rank 100）。
    const root = join(project, '.dsh', 'skills')
    let inspection
    try {
      inspection = inspectInstall({ packageDir, root })
    } catch {
      return ''
    }
    if (inspection.state === 'outdated') {
      return `[技能] 已装的 CodeRef skill 落后于插件（${inspection.outdated.length} 个文件）：`
        + '旧内容可能描述已经变了的工具面；要更新就运行 scripts/install-skills.mjs --update（只覆盖未改动文件）。'
    }
    if (inspection.state === 'drift') {
      return `[技能] CodeRef skill 有本地改动（${inspection.drift.length} 个文件）：`
        + '插件不再保证它与当前工具面一致；确认后可用 --force 覆盖（会先备份），或把改动提回仓库。'
    }
    return ''
  }

  const refresh = (force = false) => {
    const stamp = now()
    if (!force && judged && stamp - at < ttlMs) return text
    at = stamp
    judged = true
    text = compute()
    return text
  }

  // 不用 `this`：`const { summary } = createSkillStatus(...)` 这种解构很常见，
  // 一旦依赖 this，解构出来调用就会抛错。
  //
  // `proposals` 是可选的门（`skill/proposal-once.js`）：不传时行为与以前完全一致
  // （每次调用都返回判定结果）；传了之后同一会话同一状态只提议一次——
  // 「每轮都提醒一遍」正是把真正重要的注入挤出预算的原因。
  const summary = (session) => {
    const line = refresh(false)
    if (line.length === 0) return ''
    if (proposals === undefined || proposals === null) return line
    const key = String(session ?? 'global')
    // 用整行文本当状态签名：落后文件数变了、drift 与 outdated 互换了，都算新状态。
    if (!proposals.shouldOffer(key, proposalKind, line)) return ''
    proposals.markOffered(key, proposalKind, line)
    return line
  }

  return { refresh, summary }
}

/**
 * 解析目标根。**确认不了就报错，不猜默认路径**——dsh 0.3 文档给了
 * `<projectRoot>/.dsh/skills`（rank 100）与 `<dshHome>/skills`（rank 400），
 * 但 `dshHome` 的默认值文档没有给出，所以 user 档必须显式指定。
 *
 * @param {object} options
 * @param {'project' | 'user'} [options.target]
 * @param {string} [options.dest] 显式目标根（优先于其它推导）
 * @param {string} [options.project] 项目目录（默认 cwd）
 * @param {(dir: string) => boolean} [options.isGitRoot] 测试注入
 * @returns {{ root: string, target: string, note: string }}
 */
export function resolveSkillRoot({ target = 'project', dest, project, isGitRoot } = {}) {
  if (target !== 'project' && target !== 'user') {
    throw new SkillUsageError(`--target 只能是 project 或 user（当前 ${JSON.stringify(target)}）`)
  }
  if (typeof dest === 'string' && dest.length > 0) {
    return { root: resolve(dest), target, note: '显式 --dest' }
  }
  if (target === 'user') {
    throw new SkillUsageError(
      'user 档的根由 dsh 的 dshHome 决定，0.3 文档没有给出它的默认值；'
      + '请显式传 --dest <dshHome>/skills（本工具不猜默认路径）',
    )
  }
  const start = resolve(typeof project === 'string' && project.length > 0 ? project : process.cwd())
  const looksGit = typeof isGitRoot === 'function'
    ? isGitRoot
    : dir => existsSync(join(dir, '.git'))
  let dir = start
  for (let i = 0; i < 64; i += 1) {
    if (looksGit(dir)) return { root: join(dir, '.dsh', 'skills'), target, note: `项目根 ${dir}（含 .git）` }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  // 没有 .git 时 dsh 文档的行为是「用当前 cwd」，这里照做但说清楚。
  return { root: join(start, '.dsh', 'skills'), target, note: `没有 .git，按 cwd ${start}` }
}

/**
 * 相对路径转绝对路径，并保证不越出根目录。
 * @param {string} root
 * @param {string} rel
 * @returns {string}
 */
export function targetPath(root, rel) {
  const full = join(root, ...rel.split('/'))
  const back = relative(root, full)
  if (back.startsWith('..') || back.split(sep)[0] === '..') {
    throw new SkillUsageError(`清单路径越界：${rel}`)
  }
  return full
}

/**
 * 目标文件是否是一个「目录」而不是文件（清单写错时给出人话原因）。
 * @param {string} path
 * @returns {boolean}
 */
export function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
