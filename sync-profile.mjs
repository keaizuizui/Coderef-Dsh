#!/usr/bin/env node
/**
 * 把 mods/ 下的插件同步到 dsh profile 的 node_modules 副本。
 *
 * 为什么必须有这个脚本：dsh 的 `file:` 安装是**复制不是链接**。
 * 改了 mods/coderef-dsh/src 之后，`~/.dsh/profiles/<p>/node_modules/coderef-dsh`
 * 仍是安装那一刻的快照——不重新 install 也不手动复制，运行的服务永远读旧代码。
 * 这个坑已经踩过两次（第二次连续两天的改动一次都没生效）。
 *
 * 用法：
 *   node mods/sync-profile.mjs            # 同步全部 profile
 *   node mods/sync-profile.mjs --check    # 只检查差异，不写
 *   node mods/sync-profile.mjs --build    # 先构建 coderef-ui 再同步
 *
 * 纪律：
 *  - 只复制白名单目录/文件，不整目录覆盖（避免把 node_modules 带进去）。
 *  - 逐文件比较内容，只写有差异的，输出「改了几个文件」而不是「同步完成」。
 *  - 副本不存在就跳过（那个 profile 没装这个插件），不当错误。
 *  - coderef-ui 的 lib/ 是构建产物：源码比产物新时明确警告，不假装同步成功。
 */
import { existsSync, readdirSync, readFileSync, statSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const MODS = dirname(fileURLToPath(import.meta.url))
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const PROFILES = join(DSH_HOME, 'profiles')

/** 要同步的插件：源目录 → 副本在 profile node_modules 下的相对路径 + 白名单。 */
const PLUGINS = [
  {
    name: 'coderef-dsh',
    source: join(MODS, 'coderef-dsh'),
    target: 'coderef-dsh',
    include: ['src', 'intent', 'package.json', 'README.md'],
  },
  {
    name: 'coderef-ui',
    source: join(MODS, 'coderef-ui'),
    target: '@local/dsh-coderef-ui',
    include: ['src', 'lib', 'locale', 'package.json', 'cordis.patch.yml'],
    /** 构建产物：源码比产物新时必须重新 bundle，否则同步的是旧产物。 */
    buildCheck: { sourceDir: 'src', builtFile: 'lib/client.js' },
  },
]

const args = new Set(process.argv.slice(2))
const CHECK_ONLY = args.has('--check')
const WANT_BUILD = args.has('--build')

/** 递归列出某白名单条目下的所有文件（相对 source 根）。 */
function listFiles(sourceRoot, entry) {
  const absolute = join(sourceRoot, entry)
  if (!existsSync(absolute)) return []
  const stat = statSync(absolute)
  if (stat.isFile()) return [entry]
  const out = []
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git') continue
      const p = join(dir, name)
      const s = statSync(p)
      if (s.isDirectory()) walk(p)
      else out.push(relative(sourceRoot, p).split('\\').join('/'))
    }
  }
  walk(absolute)
  return out
}

/** 两个文件内容是否一致；任一侧不存在视为不一致。 */
function sameFile(a, b) {
  if (!existsSync(a) || !existsSync(b)) return false
  try {
    const sa = statSync(a)
    const sb = statSync(b)
    if (sa.size !== sb.size) return false
    return readFileSync(a).equals(readFileSync(b))
  } catch {
    return false
  }
}

/**
 * 构建产物新鲜度：源码目录里最新的 mtime 是否晚于产物文件的 mtime。
 * @returns {{stale: boolean, newestSource: string, builtAt: string}}
 */
function buildFreshness(sourceRoot, check) {
  const dir = join(sourceRoot, check.sourceDir)
  const built = join(sourceRoot, check.builtFile)
  if (!existsSync(dir) || !existsSync(built)) {
    return { stale: false, newestSource: '', builtAt: '' }
  }
  let newest = 0
  let newestName = ''
  const walk = d => {
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      const s = statSync(p)
      if (s.isDirectory()) walk(p)
      else if (s.mtimeMs > newest) { newest = s.mtimeMs; newestName = relative(sourceRoot, p) }
    }
  }
  walk(dir)
  const builtAt = statSync(built).mtimeMs
  return {
    stale: newest > builtAt,
    newestSource: newestName.split('\\').join('/'),
    builtAt: new Date(builtAt).toISOString().slice(0, 16),
  }
}

/** 各 profile 下这个插件的副本目录。 */
function profileTargets(target) {
  if (!existsSync(PROFILES)) return []
  const out = []
  for (const profile of readdirSync(PROFILES)) {
    const dir = join(PROFILES, profile, 'node_modules', target)
    if (existsSync(dir)) out.push({ profile, dir })
  }
  return out
}

let totalWritten = 0
let totalSkipped = 0
const notes = []

for (const plugin of PLUGINS) {
  if (!existsSync(plugin.source)) {
    notes.push(`${plugin.name}: 源目录不存在，跳过`)
    continue
  }

  // 构建新鲜度先检查：产物旧了，同步等于把旧产物推过去。
  if (plugin.buildCheck) {
    const fresh = buildFreshness(plugin.source, plugin.buildCheck)
    if (fresh.stale) {
      const hint = `⚠ ${plugin.name}: 源码比构建产物新（最新改动 ${fresh.newestSource}，产物停在 ${fresh.builtAt}）`
      notes.push(hint)
      if (WANT_BUILD && !CHECK_ONLY) {
        notes.push(`   → --build 需要手动跑：cd mods/${plugin.name} && ../../node_modules/.bin/tsdown --config-loader native`)
      }
    }
  }

  const targets = profileTargets(plugin.target)
  if (targets.length === 0) {
    notes.push(`${plugin.name}: 没有 profile 安装它，跳过`)
    continue
  }

  for (const { profile, dir } of targets) {
    const files = plugin.include.flatMap(entry => listFiles(plugin.source, entry))
    let written = 0
    const changed = []
    for (const rel of files) {
      const from = join(plugin.source, rel)
      const to = join(dir, rel)
      if (sameFile(from, to)) { totalSkipped += 1; continue }
      changed.push(rel)
      if (!CHECK_ONLY) {
        mkdirSync(dirname(to), { recursive: true })
        copyFileSync(from, to)
      }
      written += 1
    }
    totalWritten += written
    if (CHECK_ONLY) {
      notes.push(`${plugin.name}@${profile}: ${written === 0 ? '已是最新' : `${written} 个文件有差异`}${written > 0 ? `（${changed.slice(0, 3).join(', ')}${changed.length > 3 ? '…' : ''}）` : ''}`)
    } else {
      console.log(`${plugin.name}@${profile}: 写入 ${written} 个文件${written > 0 ? `（${changed.slice(0, 3).join(', ')}${changed.length > 3 ? '…' : ''}）` : '（已是最新）'}`)
    }
  }
}

for (const note of notes) console.log(note)

if (CHECK_ONLY) {
  console.log(`\n[检查模式] 差异 ${totalWritten} 个文件，未写入。`)
} else {
  console.log(`\n同步完成：写入 ${totalWritten} 个文件，跳过 ${totalSkipped} 个未变化文件。`)
  console.log('改了 coderef-dsh / coderef-ui 之后必须重启 dsh 进程才会生效。')
}
