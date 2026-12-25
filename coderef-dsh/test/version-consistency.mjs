/**
 * 版本一致性（迁移自 5.X S18「版本一致性门」）。
 *
 * 6.X 有两套独立版本号：插件自己的 `0.1.0` 与内嵌内核的 `5.21.x`。它们分别落在
 * `package.json`、`src/backend/client.js` 的 CLIENT_INFO、`coderef-ai/core/version.py`
 * 和 `README.md` 的叙述里——四处只要有一处手改，模型/用户读到的就是假的运行环境。
 * 本驱动器把「一个事实只有一个家」变成可执行判据：
 *
 *   V1 CLIENT_INFO 的 name/version 与 package.json 完全一致
 *   V2 src/ 下除 CLIENT_INFO 那一行外不再出现第二个版本号字面量
 *   V3 内核版本单点：version.py 有 `__version__`，`__init__.py` / `pyproject.toml` 不写死
 *   V4 README 声明的内核版本 == 内核实际版本
 *   V5 握手结果必须被核对：initialize 应答里的 serverInfo/protocolVersion 要被人读
 *   V6 协议修订口径：CLIENT_PROTOCOL 声称是「内核应答的修订」，必须与内核源码一致
 *
 * 全部静态，不启动内核；`node test/version-consistency.mjs` 秒级完成。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/**
 * 真源在 `测试环境/6x-test/`，`sync-6x.mjs` 落地到 `mods/coderef-dsh/test/`；
 * 插件目录靠探测取，不靠固定层数，两种位置都能直接跑。
 * @returns {string}
 */
function findPkg(start) {
  for (let dir = start, i = 0; i < 6; i += 1, dir = dirname(dir)) {
    if (existsSync(join(dir, 'src', 'backend', 'client.js'))) return dir
    const nested = join(dir, 'mods', 'coderef-dsh')
    if (existsSync(join(nested, 'src', 'backend', 'client.js'))) return nested
  }
  throw new Error(`找不到 coderef-dsh 插件目录（从 ${start} 向上找 6 层）`)
}
const PKG = findPkg(HERE)
/** 内核取本空间自己的 `mods/coderef-ai`，绝不把别的空间的绝对路径写成缺省值。 */
const KERNEL_HOME = process.env.CODEREF_HOME ?? resolve(PKG, '..', 'coderef-ai')

let passed = 0
let skipped = 0
const failures = []
/** 用例返回 SKIP 表示「参照物不在这个空间」，不计通过数，避免把没跑算成跑过。 */
const SKIP = Symbol('skip')
/** @param {string} label @param {() => any} fn */
function check(label, fn) {
  let result
  try {
    result = fn()
  } catch (error) {
    failures.push(label)
    process.exitCode = 1
    console.log(`  NOT OK  ${label}\n    ${String(error?.message ?? error).replace(/\n/g, '\n    ')}`)
    return
  }
  if (result === SKIP) {
    skipped += 1
    console.log(`  --  SKIP ${label}`)
    return
  }
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 递归列出 src 下的 .js，用于「同一事实写了几处」扫描。 */
function jsFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    if (statSync(abs).isDirectory()) out.push(...jsFiles(abs))
    else if (name.endsWith('.js')) out.push(abs)
  }
  return out
}

/**
 * 剥掉 // 与块注释（字符串内原样保留）：V5 只认代码里真的读了握手应答，
 * 注释里写一遍 serverInfo 不算——那是文档，不是行为。
 */
function stripComments(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const two = text.slice(i, i + 2)
    if (two === '//' || two === '/*') {
      const end = text.indexOf(two === '/*' ? '*/' : '\n', i + 2)
      const stop = end === -1 ? text.length : two === '/*' ? end + 2 : end
      out += text.slice(i, stop).replace(/[^\n]/g, ' ')
      i = stop
    } else if (text[i] === '"' || text[i] === "'" || text[i] === '`') {
      const quote = text[i]
      let j = i + 1
      while (j < text.length) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === quote) { j += 1; break }
        j += 1
      }
      out += text.slice(i, j)
      i = j
    } else {
      out += text[i]
      i += 1
    }
  }
  return out
}

const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'))
const clientText = readFileSync(join(PKG, 'src/backend/client.js'), 'utf8')
const readmeText = readFileSync(join(PKG, 'README.md'), 'utf8')
const versionPy = join(KERNEL_HOME, 'core', 'version.py')
const kernelHere = existsSync(versionPy)

console.log(`# 版本一致性（插件 ${pkg.name} ${pkg.version}，内核源 ${kernelHere ? KERNEL_HOME : '缺失'}）\n`)

console.log('\n# V1 对端身份与包元数据一致')
const clientInfo = /const CLIENT_INFO = \{([^}]*)\}/.exec(clientText)?.[1] ?? ''
const infoName = /name:\s*'([^']+)'/.exec(clientInfo)?.[1]
const infoVersion = /version:\s*'([^']+)'/.exec(clientInfo)?.[1]
check('CLIENT_INFO 存在且两字段都取得到', () => {
  assert.ok(infoName, 'client.js 里找不到 CLIENT_INFO.name')
  assert.ok(infoVersion, 'client.js 里找不到 CLIENT_INFO.version')
})
check('CLIENT_INFO.name == package.json.name', () => assert.equal(infoName, pkg.name,
  `握手自报 ${infoName}，包名 ${pkg.name}：对端看到的是另一个名字`))
check('CLIENT_INFO.version == package.json.version', () => assert.equal(infoVersion, pkg.version,
  `握手自报 ${infoVersion}，包版本 ${pkg.version}：版本号有两处家，改一处就漂移`))

// 仓库根 package.json（市场扫描读的元数据）也带 version：它同样是一处「家」。
// 不在标准布局（coderef-dsh 被拷到 mods/ 之类）里时根目录没有 package.json，按 SKIP 处理。
const rootPkgPath = resolve(PKG, '..', 'package.json')
const rootPkg = existsSync(rootPkgPath) ? JSON.parse(readFileSync(rootPkgPath, 'utf8')) : null
check('根 package.json 的 version == 插件包 version', () => {
  if (rootPkg === null) return SKIP
  assert.equal(rootPkg.version, pkg.version,
    `根 package.json 写 ${rootPkg.version}，插件包写 ${pkg.version}：版本号又多了一处家`)
})

console.log('\n# V2 插件侧不再出现第二个版本字面量')
{
  const dup = []
  for (const abs of jsFiles(join(PKG, 'src'))) {
    const text = readFileSync(abs, 'utf8')
    text.split('\n').forEach((line, index) => {
      if (/const CLIENT_INFO =/.test(line)) return
      // 边界外的点分三段才算版本：`127.0.0.1` 这类回环地址、四段数字都不算。
      const hit = /(?<![\d.])\d{1,3}\.\d{1,3}\.\d{1,3}(?![\d.])/.exec(line)
      if (hit === null) return
      // 只认「像版本号又出现在代码语句里」的字面量，注释与日期常量另算。
      if (/^\s*(\*|\/\/)/.test(line)) return
      dup.push(`${abs.slice(PKG.length + 1)}:${index + 1} ${hit[0]}`)
    })
  }
  check('src 内版本字面量只有一处（应改成从包元数据取）', () => assert.deepEqual(dup, [],
    `多处的版本号必然漂移：${dup.join(' / ')}`))
}

console.log('\n# V3 内核版本单点')
check('内核 version.py 有 __version__', () => {
  if (!kernelHere) return SKIP
  assert.match(readFileSync(versionPy, 'utf8'), /^__version__\s*=\s*["'](\d+\.\d+\.\d+)["']/m)
})
const kernelVersion = kernelHere
  ? (/^__version__\s*=\s*["'](\d+\.\d+\.\d+)["']/m.exec(readFileSync(versionPy, 'utf8'))?.[1] ?? '')
  : ''
check('内核 __init__.py 从 version.py 取，不写死', () => {
  const abs = join(KERNEL_HOME, '__init__.py')
  if (!existsSync(abs)) return SKIP
  const text = readFileSync(abs, 'utf8')
  assert.doesNotMatch(text, /__version__\s*=\s*["']\d+\.\d+\.\d+["']/, '根 __init__.py 自己写了一份版本号')
  assert.match(text, /from core\.version import __version__/, '根 __init__.py 未从唯一真源导入')
})
check('内核 pyproject 用 dynamic version，不写死', () => {
  const abs = join(KERNEL_HOME, 'pyproject.toml')
  if (!existsSync(abs)) return SKIP
  const text = readFileSync(abs, 'utf8')
  assert.doesNotMatch(text, /^\s*version\s*=\s*["']\d+\.\d+\.\d+["']/m, 'pyproject 里写死了版本，与真源无关')
  assert.match(text, /dynamic\s*=\s*\[[^\]]*"version"/, 'pyproject 未声明 version 为 dynamic')
})

console.log('\n# V4 文档声明 == 内核实际')
{
  const claims = [...readmeText.matchAll(/CodeRef\s+(\d+\.\d+\.\d+)|内核按\s+(\d+\.\d+\.\d+)/g)]
    .map(m => m[1] ?? m[2])
  check('README 声明了内核版本', () => {
    if (!kernelHere) return SKIP
    return assert.ok(claims.length > 0, 'README 没写内核版本，读者无从知道接到的是哪一版')
  })
  check('README 声明的内核版本都等于内核实际版本', () => {
    if (!kernelHere) return SKIP
    return assert.deepEqual(
      claims.filter(claim => claim !== kernelVersion),
      [],
      `README 说内核是 ${claims.join(' / ')}，内核 version.py 是 ${kernelVersion}：文档口径已过期`,
    )
  })
}

console.log('\n# V5 握手结果被核对')
{
  const codeText = stripComments(clientText)
  const readsInfo = /serverInfo/.test(codeText) || /\.protocolVersion\b/.test(codeText.replace(/protocolVersion:\s*CLIENT_PROTOCOL/, ''))
  check('client 读取并核对 initialize 应答（serverInfo / protocolVersion）', () => assert.ok(
    readsInfo,
    'client.js 只发 protocolVersion，从不读应答：接错内核（不同版本甚至不同服务）时无人知道，降级报告也说不出对端身份',
  ))
}

console.log('\n# V6 协议修订口径')
{
  const clientProtocol = /const CLIENT_PROTOCOL = '([^']+)'/.exec(clientText)?.[1] ?? ''
  const serverFile = join(KERNEL_HOME, 'core', 'mcp_server.py')
  const serverProtocol = existsSync(serverFile)
    ? (/protocolVersion"?\s*[:=]\s*"([^"]+)"/.exec(readFileSync(serverFile, 'utf8'))?.[1] ?? '')
    : ''
  console.log(`  客户端请求 ${clientProtocol || '?'}，内核源码应答 ${serverProtocol || '?'}`)
  check('内核确实应答客户端所请求的修订', () => {
    if (!existsSync(serverFile)) return SKIP
    assert.ok(serverProtocol.length > 0, `读不到内核应答的 protocolVersion（${serverFile}）`)
    assert.equal(serverProtocol, clientProtocol,
      `client.js 的注释称 CLIENT_PROTOCOL 是「内核应答的协议修订」，实际内核固定应答 ${serverProtocol}：注释与事实矛盾，且没有协商记录`)
  })
}

console.log(`\n合计：通过 ${passed} 项，失败 ${failures.length} 项，跳过 ${skipped} 项`)
if (failures.length > 0) process.exitCode = 1
console.log(`\n${passed} checks passed`)
