/**
 * 测试套件质量自审（迁移自 5.X S24 / `test_suite_selfaudit.py`）。
 *
 * 审计对象是 **本目录下的用例文件自身**，不是 coderef 内核，也不是 dsh 宿主。
 * 判据全为结构级静态扫描：零外部依赖、确定性、不真跑用例。
 * 5.X 版用 Python `ast` 解析 unittest；6.X 的 `test/*.mjs` 是 `check(label, fn)`
 * 骨架（74/75 文件），所以这里按骨架做括号配对扫描，不引第三方 parser。
 *
 *   node test/suite-selfaudit.mjs
 *   SELF_AUDIT_DIR=D:/x/test node test/suite-selfaudit.mjs   # 审计别的用例目录
 *
 * 判据编号（红项一律指到 文件:行）：
 *   A1 有断言的文件必须能通过带 label 的用例注册点定位每条断言（裸 `passed += 1` 也算定位不到）
 *   A2 每个用例文件打印可被 run-all 统计的通过数
 *   A3 无空用例体（回调体去空白后为空即摆设）
 *   A4 同文件内用例 label 不重复
 *   A5 打印 SKIP 必须带原因
 *   A6 禁止硬编码真实盘路径（只能走环境变量，缺则 SKIP）
 *   A7 每条用例体内有断言动作（assert / throw / 显式断言助手）
 *   A8 失败必须能改变退出码（打印原因的「缺权限/缺平台」属声明式 SKIP，不算吞异常）
 *   A9 缺省值不得写死绝对路径（副本里会连到另一空间的代码/解释器，版本一致性失效）
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 真源在 `测试环境/6x-test/`，`sync-6x.mjs` 落地到 `mods/coderef-dsh/test/`。
 * 自审的对象是**用例目录**（有 `run-all.mjs` 的那个），所以从真源跑时也要指到落地点，
 * 否则就只审了 3 个门自己。`SELF_AUDIT_DIR` 显式覆盖优先。
 * @returns {string}
 */
function findTestDir(start) {
  for (let dir = start, i = 0; i < 6; i += 1, dir = dirname(dir)) {
    if (existsSync(join(dir, 'run-all.mjs'))) return dir
    const nested = join(dir, 'mods', 'coderef-dsh', 'test')
    if (existsSync(join(nested, 'run-all.mjs'))) return nested
  }
  throw new Error(`找不到用例目录（从 ${start} 向上找 6 层，判据是有 run-all.mjs）`)
}
const TEST_DIR = process.env.SELF_AUDIT_DIR
  ? resolve(process.env.SELF_AUDIT_DIR)
  : findTestDir(dirname(fileURLToPath(import.meta.url)))
const SELF = 'suite-selfaudit.mjs'
/** 驱动器不是用例文件 */
const DRIVERS = new Set(['run-all.mjs', 'run-suite.mjs'])
/** 用例注册骨架：本仓约定的 check / checkAsync，以及 node:test 风格 */
const HARNESS = /(?:^|[^.\w$])(check|checkAsync|test|it)\(\s*(["'`])([\s\S]*?)\2\s*,\s*/g
/** 本仓与副本根允许出现在用例里（同步器、副本预检要拼路径） */
const ALLOWED_ROOTS = [/^D:\/CodeRef-Dsh(-test)?(\/|$)/i, /^D:\\CodeRef-Dsh(-test)?(\\|$)/i]

/**
 * 把注释替换成等长空白，字符串、模板字面量与正则字面量原样保留，字符偏移不变。
 * 注释里的 `//`、`'` 与字符串里的 `//` 必须区分，否则后续扫描整段错位；
 * 正则字面量里的引号（如 `/["']/`）同样不能当字符串起点，靠前一个非空白字符判定。
 */
function maskComments(text) {
  let out = ''
  let i = 0
  const n = text.length
  const prevSignificant = () => {
    let k = out.length - 1
    while (k >= 0 && /\s/.test(out[k])) k -= 1
    return k < 0 ? '' : out[k]
  }
  while (i < n) {
    const two = text.slice(i, i + 2)
    if (two === '//' || two === '/*') {
      const block = two === '/*'
      const end = block ? text.indexOf('*/', i + 2) : text.indexOf('\n', i)
      const stop = end === -1 ? n : block ? end + 2 : end
      out += text.slice(i, stop).replace(/[^\n]/g, ' ')
      i = stop
      continue
    }
    const quote = text[i]
    if (quote === '"' || quote === "'" || quote === '`') {
      let j = i + 1
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === quote) { j += 1; break }
        j += 1
      }
      out += text.slice(i, j)
      i = j
      continue
    }
    if (quote === '/' && /[({[,=:!&|?;+\-*%<>]/.test(prevSignificant() || '(')) {
      let j = i + 1
      let inClass = false
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === '[') inClass = true
        else if (text[j] === ']') inClass = false
        else if (text[j] === '/' && !inClass) { j += 1; break }
        else if (text[j] === '\n') break
        j += 1
      }
      out += text.slice(i, j)
      i = j
      continue
    }
    out += text[i]
    i += 1
  }
  return out
}

const lineOf = (code, idx) => code.slice(0, idx).split('\n').length

/** 从 openIdx（指向 `{`）起做花括号配对，返回体内文本；配不上返回 null。 */
function braceBody(code, openIdx) {
  if (code[openIdx] !== '{') return null
  let depth = 0
  for (let i = openIdx; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1
    else if (code[i] === '}') {
      depth -= 1
      if (depth === 0) return code.slice(openIdx + 1, i)
    }
  }
  return null
}

/** 圆括号配对：从 openIdx（指向 `(`）起找到配对 `)` 的下标。 */
function matchParen(code, openIdx) {
  let depth = 0
  for (let i = openIdx; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1
    else if (code[i] === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * 收集一个文件里的用例注册点。
 * 回调形态有三种：块体箭头、单表达式箭头、本文件内的助手函数引用。
 */
function collectCases(code) {
  const cases = []
  for (const m of code.matchAll(HARNESS)) {
    const after = m.index + m[0].length
    let body = null
    let viaHelper = false
    const fnExpr = /^(async\s+)?function\s*\w*\s*\(/.exec(code.slice(after))
    const arrow = /^(async\s*)?\(\s*[^)]*\)\s*=>/.exec(code.slice(after))
    const ident = /^(async\s*)?([A-Za-z_$][\w$]*)\s*[,)]/.exec(code.slice(after))
    const callStart = m.index + m[0].indexOf('(')
    const callEnd = matchParen(code, callStart)
    const tail = callEnd === -1 ? after + 400 : callEnd
    if (arrow) {
      const bodyStart = after + arrow[0].length
      const isBlock = /^\s*\{/.test(code.slice(bodyStart, bodyStart + 40))
      body = isBlock
        ? braceBody(code, code.indexOf('{', bodyStart))
        : code.slice(bodyStart, tail)
    } else if (fnExpr) {
      body = braceBody(code, code.indexOf('{', after + fnExpr[0].length))
    } else if (ident) {
      viaHelper = true
    }
    cases.push({
      label: m[3].replace(/\s+/g, ' ').trim(),
      line: lineOf(code, m.index),
      body,
      viaHelper,
    })
  }
  return cases
}

const files = readdirSync(TEST_DIR)
  .filter(name => name.endsWith('.mjs') && name !== SELF && !DRIVERS.has(name))
  .sort()

// 目录指错（或只剩驱动器）时 problems 必为空，9 条规则会全部「空过」——
// 那不是 0 违规，而是根本没审。必须在出规则结论前判红退出。
if (files.length === 0) {
  console.error(`  NOT OK  用例目录为空：${TEST_DIR}（过滤掉本文件与驱动器后没有用例文件，9 条规则全空过不算绿）`)
  process.exit(1)
}

/**
 * 本文件的断言助手名：定义体内出现 assert/throw 即算「会断言」。
 * 用例体调用这些助手时视为已断言，否则 `assertXxx()` 包装会被误判成摆设。
 */
function assertionHelpers(code) {
  const names = new Set()
  const counts = body => body !== null && /\bassert\b|\bassert\.|\bthrow\b/.test(body)
  for (const m of code.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g)) {
    const start = m.index + m[0].length
    const brace = code.indexOf('{', start)
    const body = code[start] === '{' ? braceBody(code, start)
      : brace !== -1 && brace < start + 40 ? braceBody(code, brace) : code.slice(start, start + 400)
    if (counts(body)) names.add(m[1])
  }
  for (const m of code.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (counts(braceBody(code, code.indexOf('{', m.index)))) names.add(m[1])
  }
  return names
}

/**
 * 已记账：只有真正把失败往上传的语句才算。
 * R3：旧式 `push\(|=\s|return` 过宽——`log.push(e)`、`reported = true`、
 * 裸 `return` 都只是记账动作，既不 rethrow 也不改退出码，等于没报。
 * 现在只认：throw / process.exitCode = 非0 / process.exit(非0) / 失败计数器自增。
 */
const ACCOUNTED = /\bthrow\b|process\.exitCode\s*=\s*[1-9]\d*|process\.exit\(\s*[1-9]\d*|\b(?:failed|failures|problems)\s*\+=\s*1/
/** 声明式跳过：缺权限/缺平台时打印原因，是合法 SKIP，不算吞异常。 */
const DECLARED_SKIP = /跳过|SKIP|skipped/i

/** 吞掉失败的 catch：体内既不 rethrow、也不改退出码、也不记账。 */
function swallowingCatches(code) {
  const hits = []
  for (const m of code.matchAll(/\bcatch\b\s*(?:\([^)]*\)\s*)?\{/g)) {
    const body = braceBody(code, m.index + m[0].lastIndexOf('{'))
    if (body === null || body.trim() === '') continue
    if (ACCOUNTED.test(body) || DECLARED_SKIP.test(body)) continue
    hits.push(lineOf(code, m.index))
  }
  return hits
}

/**
 * 用例骨架（`check` / `checkAsync`）定义体的字符区间：里面的 `passed += 1` 是计数骨架自身，
 * 不是「绕过 label 的记账」。单行写法与多行写法都要覆盖。
 * @returns {Array<[number, number]>} [起, 止) 区间
 */
function harnessRanges(code) {
  const ranges = []
  for (const m of code.matchAll(/\b(?:const|let)\s+(?:check|checkAsync)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{/g)) {
    const open = m.index + m[0].lastIndexOf('{')
    const body = braceBody(code, open)
    if (body !== null) ranges.push([open, open + body.length + 2])
  }
  for (const m of code.matchAll(/\bfunction\s+(?:check|checkAsync)\s*\(/g)) {
    const open = code.indexOf('{', m.index)
    const body = open === -1 ? null : braceBody(code, open)
    if (body !== null) ranges.push([open, open + body.length + 2])
  }
  return ranges
}

const problems = []
const add = (rule, file, line, detail) => problems.push({ rule, file, line, detail })
const parsed = files.map(name => {
  const raw = readFileSync(join(TEST_DIR, name), 'utf8')
  const code = maskComments(raw)
  return { name, raw, code, cases: collectCases(code), helpers: assertionHelpers(code), ranges: harnessRanges(code) }
})

let caseTotal = 0
for (const { name, raw, code, cases, helpers, ranges } of parsed) {
  const rel = name
  caseTotal += cases.length
  const hasAssert = /\bassert[.\s(]|\bthrow\b/.test(code)

  if (cases.length === 0 && hasAssert) {
    add('A1', rel, 1, '文件有断言却没有任何带 label 的用例注册点，失败无法逐条定位')
  }
  // 裸自增：通过数里混进无法按名字定位的项（`docs-claims.mjs` 打印 21 项，可定位注册点只有 1 个）。
  for (const m of code.matchAll(/\bpassed\s*\+=\s*1/g)) {
    if (ranges.some(([from, to]) => m.index >= from && m.index < to)) continue
    add('A1', rel, lineOf(code, m.index), '通过数里有不带 label 的裸 `passed += 1`，红项无法定位到用例名')
  }
  // 默认值写成仓库绝对路径：副本里会连到开发空间的代码/解释器，S0 版本一致性失效。
  for (const m of code.matchAll(/\?\?\s*(["'])([A-Za-z]:[\\/][^"']+)\1/g)) {
    add('A9', rel, lineOf(code, m.index), `缺省值写死绝对路径「${m[2]}」，应默认取仓库相对位置；副本里这会跑到另一空间的代码`)
  }
  if (!/(\d|\$\{[^}]+\})\s*(checks passed|项通过|passed)/.test(raw)) {
    add('A2', rel, 1, '未打印 "N checks passed / N 项通过 / N passed"，run-all 的通过数会记成 -')
  }
  // 段落边界：`console.log('# n …')` 之类的分段头。跨段重名是「同一判据打不同工具」，
  // 只有同段内重名才是复制粘贴漏改。
  const headers = raw.split('\n')
    .map((line, idx) => (/console\.(log|error)\([^)]*#/.test(line) ? idx + 1 : 0))
    .filter(Boolean)
  const sectionOf = line => headers.filter(h => h <= line).pop() ?? 0
  const seen = new Map()
  for (const c of cases) {
    c.section = sectionOf(c.line)
    if (c.body !== null && c.body.trim() === '') {
      add('A3', rel, c.line, `用例「${c.label}」回调体为空，照样计入通过数`)
    }
    const viaHelperCall = [...helpers].some(h => new RegExp(`\\b${h.replace(/\$/g, '\\$')}\\s*\\(`).test(c.body ?? ''))
    if (c.body !== null && c.body.trim() !== ''
      && !/\bassert\b|\bassert\.|\bthrow\b/.test(c.body) && !c.viaHelper && !viaHelperCall) {
      add('A7', rel, c.line, `用例「${c.label}」体内无 assert/throw；若本意是「不该抛错」，写成 assert.doesNotThrow 才算断言`)
    }
    const key = `${c.section}|${c.label}`
    if (seen.has(key)) add('A4', rel, c.line, `同段内用例名「${c.label}」与第 ${seen.get(key)} 行重复`)
    else seen.set(key, c.line)
  }
  raw.split('\n').forEach((line, idx) => {
    if (!/SKIP/.test(line) || !/console\.(log|error)/.test(line)) return
    const lit = /(["'`])([\s\S]*?)\1/.exec(line)
    const text = (lit?.[2] ?? '').replace(/\$\{[^}]*\}/g, 'V')
    if (!/[：:]\s*\S|SKIP\s+\S/.test(text)) {
      add('A5', rel, idx + 1, '打印 SKIP 未带原因（要说明缺什么前提）')
    }
  })
  for (const h of code.matchAll(/[A-Za-z]:[\\/]{1,2}[^\s"'`)、，]+/g)) {
    const candidate = h[0].replace(/\\/g, '/').replace(/[.,;)]+$/, '')
    if (ALLOWED_ROOTS.some(re => re.test(candidate))) continue
    // 只有盘上真实存在的路径才构成不可移植依赖；伪造靶路径（Z:/definitely/not/…）是合法夹具
    if (!existsSync(candidate)) continue
    add('A6', rel, lineOf(code, h.index), `用例直接依赖盘上真实路径「${candidate}」，应走环境变量并在缺失时判 SKIP`)
  }
  for (const line of swallowingCatches(code)) {
    add('A8', rel, line, 'catch 吞掉异常且不改退出码，红项会以 PASS 上报 run-all')
  }
}

function describe(rule) {
  const hits = problems.filter(p => p.rule === rule)
  if (hits.length === 0) return ''
  const lines = hits.slice(0, 20).map(h => `      ${h.file}:${h.line} — ${h.detail}`)
  if (hits.length > 20) lines.push(`      …另 ${hits.length - 20} 项`)
  return `\n${lines.join('\n')}`
}

const RULES = [
  ['A1', '每条断言都能按 label 定位（含裸 passed 自增）'],
  ['A2', '每个文件打印可被 run-all 统计的通过数'],
  ['A3', '无空用例体'],
  ['A4', '同文件内用例名唯一'],
  ['A5', 'SKIP 一律带原因'],
  ['A6', '无硬编码真实盘路径'],
  ['A7', '每条用例都有断言动作'],
  ['A8', '失败都能改变退出码或显式声明 SKIP'],
  ['A9', '缺省值不写死绝对路径'],
]

console.log(`# 套件自审（对象 ${TEST_DIR}${process.env.SELF_AUDIT_DIR ? ' [SELF_AUDIT_DIR]' : ''}）\n`)
console.log(`  文件 ${files.length} 个（驱动器除外），用例注册点 ${caseTotal} 条\n`)

let passed = 0
let failed = 0
for (const [rule, label] of RULES) {
  const hits = problems.filter(p => p.rule === rule)
  if (hits.length === 0) {
    passed += 1
    console.log(`  ok  ${rule} ${label}`)
  } else {
    failed += 1
    console.log(`  NOT OK  ${rule} ${label} — ${hits.length} 项${describe(rule)}`)
  }
}

console.log(`\n违规合计 ${problems.length} 项，对象 ${files.length} 个用例文件 / ${caseTotal} 条用例注册点`)
if (failed > 0) process.exitCode = 1
console.log(`\n${passed} checks passed`)
