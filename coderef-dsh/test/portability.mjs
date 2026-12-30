/**
 * 可移植性自检（CI）：扫描 test/*.mjs 中的硬编码路径字面量。
 *
 * 判定规则：
 *   - 注释里的路径不算（例如解释 MSYS/WSL 路径差异的注释）。
 *   - `process.env.X ?? 'D:/...'` 这类环境默认值允许：WSL 下由环境变量覆盖。
 *   - 其余路径必须在下方 ALLOWED 中登记并写明理由（已标注）。
 *   - 硬编码路径直接传给 spawn/exec/createBackend(command:) 一律判失败。
 *
 * 新增路径字面量时：优先改成环境变量默认值；确属纯断言数据/归一化测试的，
 * 在本文件 ALLOWED 里加一条带理由的记录，不要改测试断言语义。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * 环境默认值白名单：D14/K4 修完后，两个 env 的缺省值都已改成仓库相对，
 * 用例里不再有绝对路径字面量。这里保持空表——若将来有人再写死绝对路径，
 * 不要往这里加条目，应直接把缺省值改成 `resolve(<repoRoot>, ...)`。
 */
const ENV_DEFAULTS = {}

/** 已标注的非环境默认值路径：字面量 → 理由。 */
const ALLOWED = {
  'declarations-gov.mjs': {
    'D:/kernel/cache/mcp_out/result_1b63.json': '假后端返回的落盘路径，纯断言数据，不访问文件系统',
  },
  'health.mjs': {
    'D:/fixture': 'createCapabilityProbe 的假 projectRoot，不访问文件系统',
  },
  'graph-keeper.mjs': {
    'Z:/definitely/not/a/real/dir/xyz': '故意构造的非法路径，用于验证错误分支',
  },
  'smoke.mjs': {
    'D:\\repo\\a\\b.js': 'toPosix() 归一化用例的输入，不是真实路径',
    'D:/repo/a/b.js': 'toPosix() 归一化用例的期望值',
    'D:/repo/src/a.js': 'relativeTo() 归一化用例的输入',
    'D:/repo': 'relativeTo() 归一化用例的基准目录',
  },
  'state-detail.mjs': {
    'D:/x/index.html': '四态明细投影用例的假报告页路径，纯断言数据，不访问文件系统',
  },
  'workspace-root.mjs': {
    'C:\\Proj\\App': 'workspaceKey 大小写归一用例的假路径，纯断言数据，不访问文件系统',
    'c:\\proj\\app': 'workspaceKey 大小写归一用例的假路径，纯断言数据，不访问文件系统',
    'C:/Proj/App/': 'workspaceKey 斜杠/尾随分隔符归一用例的假路径，纯断言数据，不访问文件系统',
  },
}
for (const map of Object.values(ALLOWED)) Object.assign(map, ENV_DEFAULTS)

/** 把注释替换为空格，保留字符串与换行，避免把注释里的路径算进来。 */
function codeLines(src) {
  const out = []
  let state = 'code' // code | sq | dq | tpl | line | block
  let line = ''
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i]
    const n = src[i + 1]
    if (state === 'code') {
      if (c === '/' && n === '/') {
        line += '  '
        i += 1
        state = 'line'
      } else if (c === '/' && n === '*') {
        line += '  '
        i += 1
        state = 'block'
      } else if (c === "'" || c === '"' || c === '`') {
        line += c
        state = c === "'" ? 'sq' : c === '"' ? 'dq' : 'tpl'
      } else {
        line += c
        if (c === '\n') {
          out.push(line)
          line = ''
        }
      }
    } else if (state === 'line') {
      if (c === '\n') {
        line += '\n'
        out.push(line)
        line = ''
        state = 'code'
      } else {
        line += ' '
      }
    } else if (state === 'block') {
      if (c === '*' && n === '/') {
        line += '  '
        i += 1
        state = 'code'
      } else {
        line += c === '\n' ? '\n' : ' '
        if (c === '\n') {
          out.push(line)
          line = ''
        }
      }
    } else {
      line += c
      if (c === '\\' && n !== undefined) {
        line += n
        i += 1
      } else {
        const quote = state === 'sq' ? "'" : state === 'dq' ? '"' : '`'
        if (c === quote) state = 'code'
        if (c === '\n') {
          out.push(line)
          line = ''
        }
      }
    }
  }
  out.push(line)
  return out
}

const STRING_RE = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g
const HARDCODED_PATH = /^\/(?:d|c)\/|^[A-Za-z]:[\\/]/i
const ENV_DEFAULT_PREFIX = /process\.env\.\w+\s*(?:\?\?|\|\|)\s*$/
const EXTERNAL_COMMAND = /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\s*\(|\bcommand\s*:\s*$/

const unescape = text => text.replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c))

const files = readdirSync(TEST_DIR)
  .filter(name => name.endsWith('.mjs') && name !== 'portability.mjs' && name !== 'run-all.mjs')
  .sort()

const stats = { files: 0, literals: 0, envDefaults: 0, annotated: 0, unannotated: 0, external: 0 }
const failures = []
const annotated = []

for (const file of files) {
  stats.files += 1
  const lines = codeLines(readFileSync(join(TEST_DIR, file), 'utf8'))
  lines.forEach((line, index) => {
    STRING_RE.lastIndex = 0
    let match
    while ((match = STRING_RE.exec(line)) !== null) {
      const literal = unescape(match[2])
      if (!HARDCODED_PATH.test(literal)) continue
      stats.literals += 1
      const at = `${file}:${index + 1}`
      const prefix = line.slice(0, match.index)
      const isEnvDefault = ENV_DEFAULT_PREFIX.test(prefix)
      const isExternal = EXTERNAL_COMMAND.test(line)
      if (isExternal) {
        stats.external += 1
        failures.push(`${at}  硬编码路径直接传给外部命令: ${literal}`)
      } else if (isEnvDefault) {
        stats.envDefaults += 1
      } else if (Object.hasOwn(ALLOWED[file] ?? {}, literal)) {
        stats.annotated += 1
        annotated.push(`${at}  ${literal}  — ${ALLOWED[file][literal]}`)
      } else {
        stats.unannotated += 1
        failures.push(`${at}  未标注硬编码路径: ${literal}`)
      }
    }
  })
}

console.log('# 可移植性自检')
console.log(`扫描 ${stats.files} 个测试文件，路径字面量 ${stats.literals} 处：`)
console.log(`  环境默认值（可覆盖）      ${stats.envDefaults}`)
console.log(`  已标注（纯断言/归一化）   ${stats.annotated}`)
console.log(`  未标注硬编码              ${stats.unannotated}`)
console.log(`  硬编码传给外部命令        ${stats.external}`)
if (annotated.length > 0) {
  console.log('\n已标注清单：')
  for (const row of annotated) console.log(`  ${row}`)
}
if (failures.length > 0) {
  console.error('\n失败：')
  for (const row of failures) console.error(`  ${row}`)
  process.exit(1)
}
console.log('\nPASS: 未发现未标注硬编码路径，也未发现硬编码路径传给外部命令。')
console.log(`\n${stats.files} checks passed`)
