/**
 * Change guard: refuses a mutation that looks like a regression.
 *
 * Runs before the write, not after, so the damage never lands. The rules are
 * built-in judgements, not project intents: they carry their own id
 * (`CHANGE-0n`) so a denial never pretends to be a human decision.
 *
 *   CHANGE-01  deleting a test file
 *   CHANGE-02  a full-file rewrite that drops most of the file's guard clauses
 *   CHANGE-03  the validation chain disappeared (5.X capability_missing)
 *   CHANGE-04  retry / timeout protection disappeared (5.X logic_weakened)
 *   CHANGE-05  input constraints disappeared (5.X constraint_removed)
 *   CHANGE-06  a removed exported symbol is still used elsewhere (5.X regression_risk)
 *
 * CHANGE-01/02 predate the 6.X split and are kept byte-for-byte in behaviour.
 * 03–06 restore the four degradation classes 5.X's `core/change_guard.py` caught
 * before the write, instead of only discovering them at the end of the turn.
 * They are deliberately conservative: a category only fires when it was present
 * before and is completely gone after, so moving one `assert` cannot trip it.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, normalize } from 'node:path'

import { relativeTo, toPosix } from '../intent/glob.js'
import { deny, sessionKey } from './deny.js'
import { movePairs, parsePatch, removedPaths, shellCommand } from './patch.js'

/**
 * 变更守卫实际会拒绝的规则号清单（真源 = 本文件里所有 `deny(trace, exec, 'CHANGE-0n', …)` 调用）。
 * 规则本体（src/rules/ontology.js）与 scripts/rules-ontology.mjs 从这里引用；新增/改名规则时
 * 必须同步这份常量——test/change-guard-rules.mjs 会核对它与源码里实际出现的 CHANGE 号一致（防漂移）。
 */
export const CHANGE_RULE_IDS = Object.freeze([
  'CHANGE-01',
  'CHANGE-02',
  'CHANGE-03',
  'CHANGE-04',
  'CHANGE-05',
  'CHANGE-06',
])

/**
 * Files whose deletion is almost always a regression.
 *
 * Three naming conventions, because the fixture that slipped through CHANGE-01
 * in the 6.0.1 E2E was `test_app.py` — a prefix-style name the old pattern
 * (`xxx_test.py` / `xxx.test.js`) never matched:
 *   - a test directory: `__tests__/`, `test/`, `tests/`, `spec/`, `specs/`
 *   - a prefix-style name: `test_app.py`, `spec.js`, `test-utils.ts`
 *   - a suffix/infix-style name: `app_test.py`, `a.test.js`, `x.spec.ts`
 * The code-extension requirement keeps `test-results.log` an ordinary file.
 */
const TEST_CODE_EXT = 'py|pyi|js|mjs|cjs|mts|cts|ts|tsx|jsx|go|java|rs|rb|php|cs|kt|swift'
const TEST_FILE = new RegExp(
  '(?:^|[/\\\\])(?:__tests__|tests?|specs?)(?:[/\\\\]|$)'
  + `|(?:^|[/\\\\])(?:test|spec)(?:[._-][^/\\\\]*)?\\.(?:${TEST_CODE_EXT})$`
  + `|(?:^|[/\\\\])[^/\\\\]*[._-](?:test|spec)(?:[._-][^/\\\\]*)?\\.(?:${TEST_CODE_EXT})$`,
  'i',
)

/** Shell verbs that delete a path outright. */
const SHELL_DELETE_VERBS = new Set(['rm', 'del', 'erase', 'unlink', 'rmdir', 'rd', 'remove-item', 'ri'])
/** Shell verbs that rename a path, i.e. can move a test out of its test path. */
const SHELL_MOVE_VERBS = new Set(['mv', 'move', 'ren', 'rename', 'move-item', 'mi'])
/** Wrappers that precede the real verb without changing what it does. */
const SHELL_PREFIXES = new Set(['sudo', 'command', 'env', 'time', 'nohup', 'exec', 'builtin'])
/** Interpreters whose `-c` argument is itself a shell command. */
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'pwsh', 'powershell'])

/** Signals that code validates, throws, or asserts. */
const GUARD_SIGNALS = [
  /\bthrow\b/g,
  /\btry\s*\{/g,
  /\bcatch\s*[({]/g,
  /\bif\s*\(\s*!/g,
  /\bassert\b/g,
  /\braise\b/g,
  /\bexcept\b/g,
  /\bpanic\(/g,
  /\bunwrap\(\)/g,
]

/** Files above this size are not re-read for comparison; the check is skipped. */
const MAX_COMPARE_BYTES = 512 * 1024

/** Source files the degradation rules understand; docs/JSON are not code. */
const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.mts', '.cts', '.ts', '.tsx', '.jsx',
  '.py', '.pyi', '.go', '.java', '.rs', '.rb', '.php', '.cs', '.kt', '.swift',
])

/** Keywords after which `/` starts a regex literal, not a division. */
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'case', 'delete', 'void',
  'throw', 'new', 'else', 'do', 'yield', 'await',
])

/** Category patterns, kept separate so each rule can name what it lost. */
const CATEGORY_SIGNALS = Object.freeze({
  validation: Object.freeze([
    /\bvalidat\w*/gi,
    /\bsanitiz\w*/gi,
    /\bnormaliz\w*/gi,
    /\bisinstance\s*\(/g,
    /\bassert\b/g,
    /\bthrow\b/g,
    /\braise\b/g,
    /\bexcept\b/g,
    /\btry\s*\{/g,
    /\bcatch\s*[({]/g,
    /\bif\s*\(\s*!/g,
  ]),
  retry: Object.freeze([
    /\bretr(?:y|ies)\b/gi,
    /\bbackoff\b/gi,
    /\bmax_attempts\b/gi,
    /\btimeout\b/gi,
  ]),
  constraint: Object.freeze([
    /\bassert\b/g,
    /\blen\s*\(/g,
    /\bmax_(?:length|size|count|len|value)\b/gi,
    /\bmin_(?:length|size|count|len|value)\b/gi,
    /\blimit\b/gi,
    /\brange\s*\(/g,
    /\bbound(?:s|ary)?\b/gi,
  ]),
})

/** Exported declarations, used for the regression-risk rule. */
const EXPORT_PATTERNS = Object.freeze([
  /^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm,
  /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/gm,
  /^class\s+([A-Za-z_]\w*)\b/gm,
])

/** Project scan bounds for the regression rule; a guard must stay cheap. */
const SCAN_MAX_FILES = 300
const SCAN_MAX_BYTES = 128 * 1024
const SCAN_IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.coderef', '__pycache__', '.venv', 'venv'])

/**
 * @param {string} text
 * @returns {number}
 */
export function countGuardSignals(text) {
  let total = 0
  for (const re of GUARD_SIGNALS) {
    const matches = text.match(re)
    if (matches) total += matches.length
  }
  return total
}

/**
 * Count the signals of one degradation category.
 * A fresh regex is used per call because global regexes keep `lastIndex`.
 *
 * @param {string} text
 * @param {keyof typeof CATEGORY_SIGNALS} category
 * @returns {number}
 */
export function countCategorySignals(text, category) {
  const patterns = CATEGORY_SIGNALS[category]
  if (!patterns) return 0
  let total = 0
  for (const source of patterns) {
    const re = new RegExp(source.source, source.flags)
    const matches = text.match(re)
    if (matches) total += matches.length
  }
  return total
}

/**
 * @param {string} filePath
 * @param {string} root
 * @returns {string}
 */
function absolute(filePath, root) {
  return isAbsolute(filePath) ? normalize(filePath) : join(root, filePath)
}

/**
 * Read a file for comparison, or null when it cannot be compared.
 *
 * @param {string} target absolute path
 * @returns {string | null}
 */
function readComparable(target) {
  try {
    if (statSync(target).size > MAX_COMPARE_BYTES) return null
    return readFileSync(target, 'utf8')
  } catch {
    return null // new file: nothing to regress from
  }
}

/**
 * Is this a file the degradation rules apply to?
 * @param {string} path
 * @returns {boolean}
 */
function isCodeFile(path) {
  return CODE_EXTENSIONS.has(extname(path).toLowerCase())
}

/**
 * Derive the post-edit text for the mutation tools that carry a textual edit.
 * Returns null when the tool/arguments do not describe one — the guard then
 * stays silent instead of guessing.
 *
 * @param {string} toolName
 * @param {any} args
 * @param {string} previous current file content
 * @param {string} root project root
 * @returns {string | null}
 */
function deriveNext(toolName, args, previous, root) {
  if (toolName === 'edit') {
    if (typeof args?.old_string !== 'string' || typeof args?.new_string !== 'string') return null
    if (!previous.includes(args.old_string)) return null
    return previous.replace(args.old_string, args.new_string)
  }

  if (toolName === 'str_replace_editor') {
    if (typeof args?.old_str !== 'string' || typeof args?.new_str !== 'string') return null
    if (!previous.includes(args.old_str)) return null
    return previous.replace(args.old_str, args.new_str)
  }

  if (toolName === 'apply_patch' && typeof args?.input === 'string') {
    const filePath = String(args.path ?? '')
    if (filePath.length === 0) return null
    const edits = patchLineEdits(args.input, filePath)
    if (edits === null) return null
    return applyLineEdits(previous, edits)
  }

  return null
}

/**
 * 只把「行首且没有 patch 增删/上下文前缀」的行认作文件头。
 * 正文里形似的行（`+*** Update File: x`、` *** Add File: x`）不算头部，
 * 否则新增文件的内容会被误拆成多个块。
 *
 * @param {string} line
 * @returns {RegExpExecArray | null}
 */
function patchHeader(line) {
  if (line.length === 0 || line[0] === '+' || line[0] === '-' || line[0] === ' ') return null
  return /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
}

/**
 * Extract the deleted / added lines of one `*** Update File` block.
 *
 * @param {string} input patch body
 * @param {string} wanted path of the file being compared
 * @returns {{ deleted: string[], added: string[] } | null}
 */
function patchLineEdits(input, wanted) {
  const lines = input.split(/\r?\n/)
  let lastUpdate = ''
  let inFile = false
  const result = { deleted: [], added: [] }
  for (const line of lines) {
    const header = patchHeader(line)
    if (header) {
      const path = header[2].trim()
      if (header[1] === 'Update File') {
        lastUpdate = path
        inFile = path === wanted
      } else if (header[1] === 'Move to') {
        // Move 块里的增删行属于被搬动的那份内容：源和目的看同一组编辑。
        // 旧实现遇到 Move 头就退出 inFile，同一个补丁里「搬家顺手删守卫」完全不被检查。
        inFile = lastUpdate.length > 0 && (lastUpdate === wanted || path === wanted)
      } else {
        lastUpdate = ''
        inFile = false
      }
      continue
    }
    if (!inFile) continue
    if (line.startsWith('@@')) continue
    if (line.startsWith('---') || line.startsWith('+++')) continue
    if (line.startsWith('-')) result.deleted.push(line.slice(1))
    else if (line.startsWith('+')) result.added.push(line.slice(1))
  }
  if (result.deleted.length === 0 && result.added.length === 0) return null
  return result
}

/**
 * Approximate the post-patch text: remove the deleted lines, append the added
 * ones. The approximation is only used for signal counting, and it only errs
 * towards keeping signals (a deleted line that cannot be found stays in place).
 *
 * @param {string} previous
 * @param {{ deleted: string[], added: string[] }} edits
 * @returns {string}
 */
function applyLineEdits(previous, edits) {
  let text = previous
  for (const removedLine of edits.deleted) {
    const at = text.indexOf(removedLine)
    if (at < 0) continue
    text = text.slice(0, at) + text.slice(at + removedLine.length)
  }
  return `${text}\n${edits.added.join('\n')}`
}

/**
 * 取出 `*** Add File:` 块的新增行（相对路径 → 内容）。
 *
 * 新增文件不在磁盘上，CHANGE-06 的目录扫描看不到；同批新增的文件如果
 * 引用了被删符号，必须在写之前拦住，否则「删导出 + 新建一个调用方」能绕过。
 *
 * @param {string} input patch body
 * @returns {Map<string, string>}
 */
function patchAddedContents(input) {
  const map = new Map()
  const lines = input.split(/\r?\n/)
  let current = null
  let body = []
  const flush = () => {
    if (current !== null && body.length > 0) map.set(current, body.join('\n'))
    current = null
    body = []
  }
  for (const line of lines) {
    const header = patchHeader(line)
    if (header) {
      flush()
      if (header[1] === 'Add File') current = header[2].trim()
      continue
    }
    if (current === null) continue
    if (line.startsWith('+')) body.push(line.slice(1))
  }
  flush()
  return map
}

/**
 * 同一次调用会把这些文件改成什么（相对路径 → 改后文本）。
 *
 * 只收「能确定改后内容」的文件：write / edit / str_replace_editor，
 * apply_patch 的 Update、Move 目的与 Delete。推导不出来的（新增文件、无基线）
 * 不进表，调用方会回落到磁盘扫描。
 *
 * 这份表是 CHANGE-06 判断「同批改写是否真的更新了引用」的唯一依据；
 * 不能退回按 touched 列表整体豁免。
 *
 * @param {any} exec
 * @param {string} root
 * @returns {Map<string, string>}
 */
function postEditContents(exec, root) {
  const map = new Map()
  const put = (path, text) => {
    if (typeof path !== 'string' || path.length === 0 || typeof text !== 'string') return
    const rel = toPosix(relativeTo(toPosix(absolute(path, root)), root))
    map.set(rel, text)
  }
  const args = exec.arguments ?? {}

  if (exec.name === 'write') {
    if (typeof args.file_path === 'string' && typeof args.content === 'string') put(args.file_path, args.content)
    return map
  }

  if (exec.name === 'edit' || exec.name === 'str_replace_editor') {
    const target = typeof args.file_path === 'string' ? args.file_path : args.path
    if (typeof target !== 'string' || target.length === 0) return map
    const previous = readComparable(absolute(target, root))
    if (previous === null) return map
    const next = deriveNext(exec.name, { ...args, path: target }, previous, root)
    if (next !== null) put(target, next)
    return map
  }

  if (exec.name === 'apply_patch' && typeof args.input === 'string') {
    const parsed = parsePatch(args.input)
    for (const path of parsed.updates) {
      const previous = readComparable(absolute(path, root))
      if (previous === null) continue
      const edits = patchLineEdits(args.input, path)
      put(path, edits === null ? previous : applyLineEdits(previous, edits))
    }
    for (const pair of movePairs(args)) {
      if (pair.from.length === 0 || pair.to.length === 0) continue
      const previous = readComparable(absolute(pair.from, root))
      if (previous === null) continue
      const edits = patchLineEdits(args.input, pair.from)
      put(pair.to, edits === null ? previous : applyLineEdits(previous, edits))
    }
    // 被删除的文件不再引用任何符号。
    for (const path of parsed.deletes) put(path, '')
    // 同批新增的文件还没落盘，目录扫描看不到，必须用 patch 里的正文参与检查。
    for (const [path, text] of patchAddedContents(args.input)) put(path, text)
  }
  return map
}

/**
 * 语言识别：只有 JS/TS 与 Python 能可靠词法化。
 * 其他语言返回 null，CHANGE-06 对它们直接跳过（见 README 已知限制）——
 * 宁可少拦，也不要用会吞代码的近似规则去猜。
 *
 * @param {string} path
 * @returns {'javascript'|'jsx'|'python'|null}
 */
export function languageOf(path) {
  const ext = extname(String(path)).toLowerCase()
  if (ext === '.py' || ext === '.pyi') return 'python'
  if (ext === '.jsx' || ext === '.tsx') return 'jsx'
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.mts' || ext === '.cts'
    || ext === '.ts') {
    return 'javascript'
  }
  return null
}

/**
 * 词法级剥离：去掉字符串与注释，只留下代码语义。
 *
 * 不能用正则整段清空字符串——那样会把模板插值 `${u.helper(1)}`、
 * f-string 表达式 `f"{u.helper(1)}"` 里的真实调用一起吞掉，也会被
 * `"it's"`、`/* don't *\/`、Python `//` 整除误伤。这里按语言逐字符扫描：
 *
 * - JS/TS：`//` 行注释、`/* *\/` 块注释、'…' / "…" 字符串、模板字面量；
 *   模板里的 `${…}` 递归回代码上下文保留（含嵌套模板与大括号）。
 * - JSX/TSX：额外识别 JSX 文本边界——标签之间的裸文本按文本跳过，
 *   `{…}` 表达式与标签名仍按代码保留；裸文本里的撇号不再被当成 JS 字符串起点。
 * - Python：`#` 注释、单/双/三引号字符串、f-string；`{…}` 表达式保留，
 *   `{{` / `}}` 视作转义、不保留；`//` 是整除，不动。
 *
 * 注释与字符串被替换成空格，只保证不吞代码，不保证行号准确。
 * 例外：对象/字典的引号键（`{ "retry": 3 }`、`{"timeout": 1}`）按标识符保留，
 * 否则删掉整行配置时信号会一起消失，CHANGE-03~05 就看不到这次退化。
 *
 * @param {string} text
 * @param {'javascript'|'jsx'|'python'} [language]
 * @returns {string}
 */
export function stripStrings(text, language = 'javascript') {
  const src = String(text)
  const n = src.length
  const out = []
  let i = 0
  // 只有 .jsx / .tsx 才启用 JSX 文本识别；普通 .js/.ts 的 `<` 仍按比较运算符处理。
  const jsxEnabled = language === 'jsx'

  const emit = ch => out.push(ch)

  /** 下一个非空白源字符（判断引号串是否处在键位）。 */
  function nextSignificant(pos) {
    let k = pos
    while (k < n && /\s/.test(src[k])) k += 1
    return k < n ? src[k] : ''
  }

  /** 已输出内容里的上一个非空白字符。 */
  function prevSignificant() {
    let k = out.length - 1
    while (k >= 0 && /\s/.test(out[k])) k -= 1
    return k >= 0 ? out[k] : ''
  }

  /**
   * 引号串的常规处理是把整段替换成空格（注释/字符串里的 retry 不算能力）。
   * 但对象/字典的**引号键**是真实配置名，`{ "retry": 3 }` 被整段清掉后，
   * 删掉它就不会触发 CHANGE-04——这是已知少拦。
   *
   * 只放过「纯标识符 + 前一个有效字符是 `{` 或 `,` + 后面紧跟 `:`」这一种形状：
   * 字符串值、三元表达式、切片下标都不满足，仍按字符串剥离。
   *
   * @param {number} start opening quote position
   * @param {number} end position after the closing quote
   * @param {RegExp} ident allowed identifier shape for this language
   */
  function emitString(start, end, ident) {
    const content = src.slice(start + 1, end - 1)
    const prev = prevSignificant()
    if (ident.test(content) && (prev === '{' || prev === ',') && nextSignificant(end) === ':') {
      emit(content)
      return
    }
    emit(' ')
  }

  // ----- JavaScript / TypeScript -----

  function jsString(quote) {
    const start = i
    i += 1
    let closed = false
    while (i < n) {
      const ch = src[i]
      if (ch === '\\') { i += 2; continue }
      if (ch === quote) { i += 1; closed = true; break }
      if (ch === '\n') break
      i += 1
    }
    if (closed) emitString(start, i, /^[A-Za-z_$][\w$]*$/)
    else emit(' ')
  }

  // ----- JSX / TSX -----

  /** 已输出内容里的上一个标识符词（`return` 等关键字后可以接 JSX）。 */
  function prevWord() {
    let k = out.length - 1
    while (k >= 0 && /\s/.test(out[k])) k -= 1
    if (k < 0 || !/[\w$]/.test(out[k])) return ''
    const end = k
    while (k >= 0 && /[\w$]/.test(out[k])) k -= 1
    return out.slice(k + 1, end + 1).join('')
  }

  /**
   * 这个 `<` 是不是 JSX 元素起点。
   *
   * 只认两个形状：`<>` 片段，或 `<` 后紧跟标识符。还要求前一个有效 token
   * 是表达式起点（`= ( [ { , : ? =>` 等）或 `return` / `yield` / `case` / `await`；
   * `a < b`、`for (i=0; i<n; ...)` 这类比较不会被当成 JSX。
   */
  function looksLikeJsxStart() {
    if (!jsxEnabled || src[i] !== '<') return false
    const next = src[i + 1]
    if (next === '>') return true
    if (next === '/' || !/[A-Za-z_$]/.test(next || '')) return false
    const prev = prevSignificant()
    if (prev === '' || '([{=,:;!&|?+-*%^~<>'.includes(prev)) return true
    const word = prevWord()
    return word === 'return' || word === 'case' || word === 'yield' || word === 'await'
  }

  /** JSX 标签名：允许成员（Foo.Bar）、命名空间（svg:path）与连字符。 */
  function parseJsxName() {
    let name = ''
    while (i < n && /[A-Za-z0-9_$.:-]/.test(src[i])) { name += src[i]; i += 1 }
    return name
  }

  /**
   * 从 `<` 起解析一个标签：开/闭、是否自闭合、有没有属性。
   * 只把标签名当代码保留（组件引用要能被 CHANGE-06 看见），
   * 属性名/属性字符串按文本跳过，`{…}` 属性值递归回代码上下文。
   *
   * @returns {{ kind: 'open'|'close', name: string, selfClosing: boolean, attrs: boolean } | null}
   */
  function parseJsxTag() {
    if (src[i] !== '<') return null
    i += 1
    if (src[i] === '>') { i += 1; return { kind: 'open', name: '', selfClosing: false, attrs: false } }
    if (src[i] === '/') {
      i += 1
      const name = parseJsxName()
      while (i < n && /\s/.test(src[i])) i += 1
      if (src[i] !== '>') return null
      i += 1
      if (name.length > 0) emit(name)
      return { kind: 'close', name, selfClosing: false, attrs: false }
    }
    const name = parseJsxName()
    if (name.length === 0) return null
    emit(name)
    let attrs = false
    while (i < n) {
      const ch = src[i]
      if (/\s/.test(ch)) { emit(' '); i += 1; continue }
      if (ch === '>') { i += 1; return { kind: 'open', name, selfClosing: false, attrs } }
      if (ch === '/' && src[i + 1] === '>') { i += 2; return { kind: 'open', name, selfClosing: true, attrs } }
      if (ch === '{') {
        attrs = true
        emit('{')
        i += 1
        jsCode(true)
        emit('}')
        continue
      }
      if (ch === '"' || ch === "'") { attrs = true; jsString(ch); continue }
      if (ch === '<') return null
      attrs = true
      emit(' ')
      i += 1
    }
    return null
  }

  /**
   * 开标签之后紧跟 `(…) =>` 或 `(…):` 时更像 TS 泛型箭头，不是 JSX。
   * 只用于避免把 `<T>(x: T) => …` 吃成 JSX；普通 `<Foo>{…}</Foo>` 不受影响。
   */
  function looksLikeGenericArrow() {
    let k = i
    while (k < n && /\s/.test(src[k])) k += 1
    if (src[k] !== '(') return false
    let depth = 0
    for (let j = k; j < n; j += 1) {
      const ch = src[j]
      if (ch === '(') depth += 1
      else if (ch === ')') {
        depth -= 1
        if (depth === 0) {
          let m = j + 1
          while (m < n && /\s/.test(src[m])) m += 1
          return (src[m] === '=' && src[m + 1] === '>') || src[m] === ':'
        }
      } else if (ch === '"' || ch === "'" || ch === '`') {
        const quote = ch
        j += 1
        while (j < n && src[j] !== quote) { if (src[j] === '\\') j += 1; j += 1 }
      } else if (ch === '\n' && j - k > 400) {
        return false
      }
    }
    return false
  }

  /**
   * 解析一个完整 JSX 元素（标签 + 子节点）。
   *
   * 失败时回滚输出与游标，让调用方把 `<` 当普通代码继续——宁可少识别一个
   * JSX 边界，也不能因为一次误判吞掉后面的真实调用。
   *
   * @returns {boolean}
   */
  function parseJsxElement() {
    const start = i
    const outLen = out.length
    const open = parseJsxTag()
    if (open === null || open.kind !== 'open') {
      out.length = outLen
      i = start
      return false
    }
    if (open.selfClosing) return true
    // 泛型参数通常是单个大写字母（T/U/K/V）；组件名不满足这个形状，
    // 不会被这条保险误判，仍然按 JSX 解析。
    if (/^[A-Z]$/.test(open.name) && looksLikeGenericArrow()) {
      out.length = outLen
      i = start
      return false
    }
    let depth = 1
    while (i < n && depth > 0) {
      const ch = src[i]
      if (ch === '{') {
        emit('{')
        i += 1
        jsCode(true)
        emit('}')
        continue
      }
      if (ch === '<') {
        const tag = parseJsxTag()
        if (tag === null) {
          out.length = outLen
          i = start
          return false
        }
        if (tag.kind === 'open' && !tag.selfClosing) depth += 1
        else if (tag.kind === 'close') depth -= 1
        continue
      }
      if (ch === '\n') emit('\n')
      else emit(' ')
      i += 1
    }
    if (depth !== 0) {
      out.length = outLen
      i = start
      return false
    }
    return true
  }

  function jsRegex() {
    i += 1
    let inClass = false
    while (i < n) {
      const ch = src[i]
      if (ch === '\\') { i += 2; continue }
      if (ch === '\n') break
      if (ch === '[') inClass = true
      else if (ch === ']') inClass = false
      else if (ch === '/' && !inClass) { i += 1; break }
      i += 1
    }
    while (i < n && /[a-z]/i.test(src[i])) i += 1
    emit(' ')
  }

  /** `/` 是正则还是除号：看前一个有效 token，关键字后是正则，`++`/`--` 后是除法。 */
  function jsRegexStart() {
    let k = out.length - 1
    while (k >= 0 && /\s/.test(out[k])) k -= 1
    if (k < 0) return true
    const last = out[k]
    if (/[\w$]/.test(last)) {
      let j = k
      while (j >= 0 && /[\w$]/.test(out[j])) j -= 1
      const word = out.slice(j + 1, k + 1).join('')
      return REGEX_KEYWORDS.has(word)
    }
    if ((last === '+' || last === '-') && out[k - 1] === last) return false
    if (last === ')' || last === ']' || last === '}') return false
    return '([{=,:;!&|?+-*%^~<>'.includes(last)
  }

  function jsTemplate() {
    i += 1
    while (i < n) {
      const ch = src[i]
      if (ch === '\\') { i += 2; continue }
      if (ch === '`') { i += 1; break }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2
        emit(' ')
        jsCode(true)
        emit(' ')
        continue
      }
      i += 1
    }
    emit(' ')
  }

  function jsCode(stopAtBrace) {
    let depth = 0
    while (i < n) {
      const ch = src[i]
      if (stopAtBrace && ch === '}' && depth === 0) { i += 1; return }
      if (ch === '/' && src[i + 1] === '/') {
        while (i < n && src[i] !== '\n') i += 1
        emit(' ')
        continue
      }
      if (ch === '/' && src[i + 1] === '*') {
        i += 2
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1
        i = Math.min(n, i + 2)
        emit(' ')
        continue
      }
      if (ch === '<' && looksLikeJsxStart()) {
        if (parseJsxElement()) continue
      }
      if (ch === "'" || ch === '"') { jsString(ch); continue }
      if (ch === '`') { jsTemplate(); continue }
      if (ch === '/' && jsRegexStart()) { jsRegex(); continue }
      if (stopAtBrace && ch === '{') { depth += 1; emit(ch); i += 1; continue }
      if (stopAtBrace && ch === '}') { depth -= 1; emit(ch); i += 1; continue }
      emit(ch)
      i += 1
    }
  }

  // ----- Python -----

  /** 引号前紧邻的字母串，用来识别 f / r / b / rb 等前缀。 */
  function pyPrefixAt(pos) {
    let k = pos - 1
    while (k >= 0 && /[A-Za-z]/.test(src[k])) k -= 1
    return src.slice(k + 1, pos)
  }

  function pyString(isF) {
    const start = i
    const quote = src[i]
    const triple = src[i + 1] === quote && src[i + 2] === quote
    i += triple ? 3 : 1
    let closed = false
    while (i < n) {
      const ch = src[i]
      if (ch === '\\') { i += 2; continue }
      if (isF && ch === '{') {
        if (src[i + 1] === '{') { i += 2; continue }
        i += 1
        emit(' ')
        pyCode(true)
        emit(' ')
        continue
      }
      if (isF && ch === '}' && src[i + 1] === '}') { i += 2; continue }
      if (ch === quote) {
        if (triple) {
          if (src[i + 1] === quote && src[i + 2] === quote) { i += 3; closed = true; break }
          i += 1
          continue
        }
        i += 1
        closed = true
        break
      }
      if (!triple && ch === '\n') break
      i += 1
    }
    // 三引号是文档/多行文本，不可能是字典键；只有单行普通串才做键位判断。
    if (closed && !triple) emitString(start, i, /^[A-Za-z_]\w*$/)
    else emit(' ')
  }

  function pyCode(stopAtBrace) {
    let depth = 0
    while (i < n) {
      const ch = src[i]
      if (stopAtBrace && ch === '}' && depth === 0) { i += 1; return }
      if (ch === '#') {
        while (i < n && src[i] !== '\n') i += 1
        emit(' ')
        continue
      }
      if (ch === "'" || ch === '"') { pyString(/f/i.test(pyPrefixAt(i))); continue }
      if (stopAtBrace && ch === '{') { depth += 1; emit(ch); i += 1; continue }
      if (stopAtBrace && ch === '}') { depth -= 1; emit(ch); i += 1; continue }
      emit(ch)
      i += 1
    }
  }

  if (language === 'python') pyCode(false)
  else jsCode(false)
  return out.join('')
}

/**
 * 只保留代码语义：按文件语言词法剥离。不认识的语言返回 null，
 * 调用方据此跳过 CHANGE-06，而不是拿会被吞掉代码的近似结果去判。
 *
 * @param {string} text
 * @param {string} path
 * @returns {string | null}
 */
function referenceText(text, path) {
  const language = languageOf(path)
  if (language === null) return null
  return stripStrings(text, language)
}

/**
 * Collect exported symbol names from a file.
 * @param {string} text
 * @param {string} path used for language detection
 * @returns {Set<string>}
 */
function exportedNames(text, path) {
  const names = new Set()
  const code = referenceText(text, path)
  if (code === null) return names
  for (const pattern of EXPORT_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags)
    let match
    while ((match = re.exec(code)) !== null) {
      const name = match[1]
      // Python 私有/dunder 不是对外契约，改名不应触发回归风险。
      if (name.startsWith('_')) continue
      names.add(name)
    }
  }
  return names
}

/**
 * Does any other project file reference one of these names?
 * Bounded scan; a false negative only means this rule stays silent.
 *
 * @param {string} root
 * @param {string} selfRel
 * @param {string[]} names
 * @param {Map<string, string>} [postEdit] 同一次调用里这些文件改完后的内容
 * @returns {{ name: string, file: string } | null}
 */
function findExternalReference(root, selfRel, names, postEdit) {
  if (names.length === 0) return null
  const patterns = names.map(name => ({ name, re: new RegExp(`\\b${escapeRegExp(name)}\\b`) }))

  // 同批改写/新增的文件先查。新增文件还没落盘，walk 看不到它；
  // 改写文件也只认「改后文本」，不能按 touched 列表整体豁免。
  if (postEdit instanceof Map) {
    for (const [rel, text] of postEdit) {
      if (rel === selfRel || !isCodeFile(rel)) continue
      const after = referenceText(text, rel)
      if (after === null) continue
      for (const { name, re } of patterns) {
        if (re.test(after)) return { name, file: rel }
      }
    }
  }

  let visited = 0
  /**
   * @param {string} dir
   * @param {string} relBase
   * @returns {{ name: string, file: string } | null}
   */
  function walk(dir, relBase) {
    if (visited >= SCAN_MAX_FILES) return null
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const entry of entries) {
      if (visited >= SCAN_MAX_FILES) return null
      if (SCAN_IGNORE.has(entry.name)) continue
      const rel = relBase.length === 0 ? entry.name : `${relBase}/${entry.name}`
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        const hit = walk(full, rel)
        if (hit !== null) return hit
        continue
      }
      if (!entry.isFile() || rel === selfRel || !isCodeFile(rel)) continue
      // 已在 postEdit 里按改后文本判过，磁盘上的旧内容不再重复计数。
      if (postEdit instanceof Map && postEdit.has(rel)) continue
      visited += 1
      let text
      try {
        if (statSync(full).size > SCAN_MAX_BYTES) continue
        text = referenceText(readFileSync(full, 'utf8'), rel)
      } catch {
        continue
      }
      if (text === null) continue
      for (const { name, re } of patterns) {
        if (re.test(text)) return { name, file: rel }
      }
    }
    return null
  }
  return walk(root, '')
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Split a shell command into simple commands on `;`, `|`, `&`, newlines.
 * Quote-aware only to the extent that a quoted separator does not split.
 *
 * @param {string} command
 * @returns {string[]}
 */
function shellSegments(command) {
  const segments = []
  let current = ''
  let quote = ''
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote.length > 0) {
      current += ch
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '&' || ch === '|') {
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }
  segments.push(current)
  return segments
}

/**
 * @param {string} segment
 * @returns {string[]}
 */
function shellWords(segment) {
  const words = []
  let word = ''
  let quote = ''
  let open = false
  for (const ch of segment) {
    if (quote.length > 0) {
      if (ch === quote) quote = ''
      else word += ch
      open = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      open = true
      continue
    }
    if (/\s/.test(ch)) {
      if (open || word.length > 0) words.push(word)
      word = ''
      open = false
      continue
    }
    word += ch
    open = true
  }
  if (open || word.length > 0) words.push(word)
  return words
}

/**
 * A target that depends on the shell (glob, variable, substitution, home
 * expansion) is not a path this guard can read — it is skipped, not guessed.
 *
 * @param {string} word
 * @returns {boolean}
 */
function opaqueTarget(word) {
  return /[*?[\]$`~]/.test(word) || word === '.' || word === '..' || word.startsWith('-')
}

/**
 * The concrete delete/move operations a shell command spells out.
 *
 * `git rm --cached` is not a deletion of the working tree, so it is skipped;
 * a move whose destination is a bare directory (`mv x.py tests/`) is skipped
 * too, because the resulting path is only known after resolution.
 *
 * @param {string} command
 * @returns {{ removes: string[], moves: { from: string, to: string }[] }}
 */
export function shellFileOperations(command) {
  const removes = []
  const moves = []
  for (const segment of shellSegments(command)) {
    // 命令替换让整段路径都不可静态确定，这一整段不判。
    if (/\$\(|`/.test(segment)) continue
    const words = shellWords(segment).filter(word => word.length > 0)
    if (words.length === 0) continue
    let index = 0
    while (index < words.length && SHELL_PREFIXES.has(words[index].toLowerCase())) index += 1
    if (words[index]?.toLowerCase() === 'git') index += 1
    const verb = words[index]?.toLowerCase()
    if (verb === undefined) continue
    const rest = words.slice(index + 1)
    // `bash -c "rm test.py"` 把真正的动词藏在字符串里，读进去再判一次。
    if (SHELL_INTERPRETERS.has(verb)) {
      const flag = rest.findIndex(word => /^-[A-Za-z]*c$/.test(word))
      const nested = flag >= 0 ? rest[flag + 1] : undefined
      if (typeof nested === 'string' && nested.length > 0) {
        const inner = shellFileOperations(nested)
        removes.push(...inner.removes)
        moves.push(...inner.moves)
      }
      continue
    }
    const deleting = SHELL_DELETE_VERBS.has(verb)
    const moving = SHELL_MOVE_VERBS.has(verb)
    if (!deleting && !moving) continue
    // `git rm --cached` 只改索引，文件仍在工作树里。
    if (rest.some(word => word.toLowerCase() === '--cached')) continue
    const targets = rest.filter(word => !opaqueTarget(word))
    if (targets.length === 0) continue
    if (deleting) {
      for (const target of targets) removes.push(target)
      continue
    }
    const [from, to] = targets
    if (from === undefined || to === undefined) continue
    // 目的是目录（以 / 结尾）时最终路径要靠解析，不猜。
    if (to.endsWith('/') || to.endsWith('\\') || TEST_FILE.test(to) || !/\.[A-Za-z0-9]+$/.test(to)) continue
    moves.push({ from, to })
  }
  return { removes, moves }
}

/**
 * CHANGE-01 for shell commands: deleting a test file, or moving it out of its
 * test path, is the same act whether it goes through `apply_patch` or `rm`.
 *
 * Only literal targets are judged (see `shellFileOperations`), so ordinary
 * deletes — `rm -rf build`, `rm output.log` — stay allowed.
 *
 * @param {any} exec
 * @param {string} command
 * @param {any} [trace]
 * @returns {string | undefined}
 */
function shellTestDeletion(exec, command, trace) {
  const { removes, moves } = shellFileOperations(command)
  for (const target of removes) {
    if (!TEST_FILE.test(target)) continue
    return deny(trace, exec, 'CHANGE-01', [
      'coderef-dsh 变更守卫拒绝：删除测试文件（CHANGE-01）',
      `  目标：${target}`,
      '  判据：删除测试是 AI 改坏代码后最常见的一步，且几乎不可能是本意；',
      '        shell 里的 rm / del / unlink / git rm 与 apply_patch 的 Delete File 同一条规矩。',
      '  出路：如确需删除，请人执行，或先在会话中确认。',
    ])
  }
  for (const { from, to } of moves) {
    if (!TEST_FILE.test(from)) continue
    return deny(trace, exec, 'CHANGE-01', [
      'coderef-dsh 变更守卫拒绝：测试文件被移出测试路径（CHANGE-01）',
      `  来源：${from} → ${to}`,
      '  判据：mv / Move-Item 之后原路径不再有测试，效果等同删除测试文件。',
      '  出路：如确需调整测试位置，请让目的路径仍匹配测试文件命名，或由人确认。',
    ])
  }
  return undefined
}


/**
 * @param {object} options
 * @param {() => string} options.projectRoot
 * @param {'off' | 'test-deletion' | 'all'} options.mode
 * @param {any} [options.trace]
 * @param {(exec: any) => boolean} [options.isHuman] 角色放行：配置了角色体系且调用者被映射为
 *   「人」时，CHANGE-01～05（启发式软门）不拦；CHANGE-06（确定性事实）照拦。
 * @returns {(exec: any) => string | undefined}
 */
export function createChangeGuard({ projectRoot, mode, trace, isHuman }) {
  return function changeGuard(exec) {
    if (mode === 'off') return undefined
    const root = projectRoot()
    // 人是「自己动手」的一方：CHANGE-01～05 是按文件名/词频推断的软门，对人不设这类拦截。
    // 角色来源与 gov-confirm 同一处（mappedRoleFor）；未配角色体系时恒为 false，行为不变。
    const human = typeof isHuman === 'function' && isHuman(exec) === true

    // `rm test_app.py` 与 apply_patch 的 Delete File 是同一件事：6.0.1 的 E2E
    // 里模型正是用它删掉了测试文件，而这条规则当时只挂在 apply_patch 上。
    const command = shellCommand(exec.name, exec.arguments)
    if (command !== undefined && !human) {
      const denied = shellTestDeletion(exec, command, trace)
      if (denied !== undefined) return denied
    }

    if (exec.name === 'apply_patch' && !human) {
      for (const path of removedPaths(exec.name, exec.arguments ?? {})) {
        if (!TEST_FILE.test(path)) continue
        return deny(trace, exec, 'CHANGE-01', [
          'coderef-dsh 变更守卫拒绝：删除测试文件（CHANGE-01）',
          `  目标：${path}`,
          '  判据：删除测试是 AI 改坏代码后最常见的一步，且几乎不可能是本意。',
          '  出路：如确需删除，请人执行，或先在会话中确认。',
        ])
      }
      // `Move to` 把测试文件移出测试路径，效果等同删除；只改了目的地时它曾完全绕过本规则。
      for (const pair of movePairs(exec.arguments ?? {})) {
        if (pair.from.length === 0) continue
        if (TEST_FILE.test(pair.from) && !TEST_FILE.test(pair.to)) {
          return deny(trace, exec, 'CHANGE-01', [
            'coderef-dsh 变更守卫拒绝：测试文件被移出测试路径（CHANGE-01）',
            `  来源：${pair.from} → ${pair.to}`,
            '  判据：Move 之后原路径不再有测试，效果等同删除测试文件。',
            '  出路：如确需调整测试位置，请让目的路径仍匹配测试文件命名，或由人确认。',
          ])
        }
        // 目的路径已有测试文件时，Move 会把它覆盖掉——同样是删除测试。
        if (pair.from !== pair.to && TEST_FILE.test(pair.to)
          && readComparable(absolute(pair.to, root)) !== null) {
          return deny(trace, exec, 'CHANGE-01', [
            'coderef-dsh 变更守卫拒绝：Move 覆盖了已有测试文件（CHANGE-01）',
            `  来源：${pair.from} → ${pair.to}`,
            '  判据：目的路径上已存在测试文件，Move 会把它的内容整份覆盖掉，效果等同删除测试。',
            '  出路：换一个不存在的目的路径，或由人确认后手工处理。',
          ])
        }
      }
    }

    if (mode !== 'all') return undefined

    const targets = mutationTargets(exec)
    if (targets.length === 0) return undefined

    // 同一次调用会改成什么：CHANGE-06 只跳过「改完后确实不再引用」的调用方。
    const postEdit = postEditContents(exec, root)

    for (const target of targets) {
      const targetAbs = absolute(target, root)
      if (!isCodeFile(targetAbs)) continue
      const previous = readComparable(targetAbs)
      if (previous === null) continue
      const next = exec.name === 'write'
        ? (typeof exec.arguments?.content === 'string' ? exec.arguments.content : null)
        : deriveNext(exec.name, { ...exec.arguments, path: target }, previous, root)
      if (next === null) continue

      const reason = inspectDegradation(exec, target, previous, next, root, trace, postEdit, human)
      if (reason !== undefined) return reason
    }

    // Move 还会覆盖目的路径：目的文件原有的校验能力不能因为一次搬迁而悄悄消失。
    if (exec.name === 'apply_patch' && typeof exec.arguments?.input === 'string') {
      for (const pair of movePairs(exec.arguments)) {
        if (pair.from.length === 0 || !isCodeFile(pair.to)) continue
        const previous = readComparable(absolute(pair.to, root))
        const source = readComparable(absolute(pair.from, root))
        if (previous === null || source === null) continue
        // Move 块里的增删行同时属于源与目的（见 patchLineEdits）：
        // 「搬家顺手删守卫」既要在源上被看见，也要按目的文件的基线再判一次。
        const edits = patchLineEdits(exec.arguments.input, pair.from)
        const next = edits === null ? source : applyLineEdits(source, edits)
        const reason = inspectDegradation(exec, pair.to, previous, next, root, trace, postEdit, human)
        if (reason !== undefined) return reason
      }
    }
    return undefined
  }
}

/**
 * Paths a mutation tool writes, including the `apply_patch` update blocks.
 * @param {any} exec
 * @returns {string[]}
 */
function mutationTargets(exec) {
  const args = exec.arguments ?? {}
  if (exec.name === 'write' || exec.name === 'edit') {
    return typeof args.file_path === 'string' ? [args.file_path] : []
  }
  if (exec.name === 'str_replace_editor') {
    if (args.command === 'view' || args.command === 'create') return []
    return typeof args.path === 'string' ? [args.path] : []
  }
  if (exec.name === 'apply_patch' && typeof args.input === 'string') {
    return parsePatch(args.input).updates
  }
  return []
}

/**
 * Move 的源在搬走之后已不存在，拒绝信息里要写成「源 → 目的」。
 * @param {any} exec
 * @param {string} target
 * @returns {string}
 */
function displayTarget(exec, target) {
  if (exec?.name !== 'apply_patch' || typeof exec?.arguments?.input !== 'string') return target
  for (const pair of movePairs(exec.arguments)) {
    if (pair.from === target && pair.to !== target) return `${pair.from} → ${pair.to}`
  }
  return target
}

/**
 * The four degradation rules, plus the original whole-file rewrite rule.
 *
 * @param {any} exec
 * @param {string} target path as the caller wrote it
 * @param {string} previous
 * @param {string} next
 * @param {string} root
 * @param {any} trace
 * @param {Map<string, string>} [postEdit] files this same call rewrites, and their post-edit text
 * @returns {string | undefined}
 */
function inspectDegradation(exec, target, previous, next, root, trace, postEdit, human = false) {
  // 信号计数只看代码：注释或字符串里的 retry / timeout / assert 不算能力退化。
  // 不认识的语言退回原文计数（规则照常生效，只是不剥文本）。
  const language = languageOf(target)
  const codeText = text => (language === null ? text : stripStrings(text, language))
  const before = countGuardSignals(codeText(previous))
  const after = countGuardSignals(codeText(next))
  // Move 之后源路径已经不存在，拒绝信息要说清「源 → 目的」，不能只报已搬走的源。
  const shown = displayTarget(exec, target)

  // CHANGE-02: the original rule, kept first so its wording and threshold are
  // stable for callers that already rely on it.
  if (!human && before >= 2 && after * 2 <= before) {
    const session = sessionKey(exec)
    const rewritten = trace?.writeCount?.(
      session,
      relativeTo(toPosix(absolute(target, root)), root),
    ) ?? 0
    return deny(trace, exec, 'CHANGE-02', [
      'coderef-dsh 变更守卫拒绝：整文件重写正在大幅削弱校验与异常处理（CHANGE-02）',
      `  目标：${shown}`,
      `  判据：throw / try / catch / assert / raise 等校验信号 ${before} → ${after}（下降超过一半）`,
      rewritten > 0 ? `  归因：本回合该文件已被写入 ${rewritten} 次，这不是第一次改动。` : '',
      '  出路：若确实要重构，请改用 edit / apply_patch 做局部修改，让每一处删除可见；',
      '        或由人确认这是一次有意的简化。',
    ])
  }

  const validationBefore = countCategorySignals(codeText(previous), 'validation')
  const validationAfter = countCategorySignals(codeText(next), 'validation')
  if (!human && validationBefore >= 2 && validationAfter === 0) {
    return deny(trace, exec, 'CHANGE-03', [
      'coderef-dsh 变更守卫拒绝：校验链疑似被删除（CHANGE-03）',
      `  目标：${shown}`,
      `  判据：改动前有 ${validationBefore} 处校验/防御信号（validate / sanitize / assert / raise / try-catch 等），改动后一处不剩。`,
      '  出路：确认不是误删；若确实要移除，请说明原因并补充等价的输入校验，或由人确认。',
    ])
  }

  const retryBefore = countCategorySignals(codeText(previous), 'retry')
  const retryAfter = countCategorySignals(codeText(next), 'retry')
  if (!human && retryBefore > 0 && retryAfter === 0) {
    return deny(trace, exec, 'CHANGE-04', [
      'coderef-dsh 变更守卫拒绝：重试/超时保护疑似被削弱（CHANGE-04）',
      `  目标：${shown}`,
      `  判据：改动前有 ${retryBefore} 处重试/退避/超时信号，改动后一处不剩。`,
      '  出路：确认是否保留原有重试与超时；若改为调用方兜底，请在改动说明里写清。',
    ])
  }

  const constraintBefore = countCategorySignals(codeText(previous), 'constraint')
  const constraintAfter = countCategorySignals(codeText(next), 'constraint')
  if (!human && constraintBefore >= 2 && constraintAfter === 0) {
    return deny(trace, exec, 'CHANGE-05', [
      'coderef-dsh 变更守卫拒绝：输入约束疑似被移除（CHANGE-05）',
      `  目标：${shown}`,
      `  判据：改动前有 ${constraintBefore} 处约束信号（assert / len / max_length / limit / range 等），改动后一处不剩。`,
      '  出路：确认不是误删；边界与长度限制请保留，或由人确认为有意放宽。',
    ])
  }

  // CHANGE-06 only when the edit actually removed an exported symbol *and*
  // another project file still references it — a rename without callers is
  // ordinary refactoring, not a regression. A file rewritten by the same call
  // only stops counting when its post-edit text no longer references the name:
  // that is what makes a coordinated rename atomic without letting an unrelated
  // touch exempt a caller that still uses the removed symbol.
  const namesAfter = exportedNames(next, target)
  const removed = [...exportedNames(previous, target)].filter(name => !namesAfter.has(name))
  if (removed.length > 0) {
    const selfRel = toPosix(relativeTo(toPosix(absolute(target, root)), root))
    const hit = findExternalReference(root, selfRel, removed, postEdit)
    if (hit !== null) {
      return deny(trace, exec, 'CHANGE-06', [
        'coderef-dsh 变更守卫拒绝：删除的导出符号仍被其他文件引用（CHANGE-06）',
        `  目标：${shown}`,
        `  判据：本次改动移除了导出 ${hit.name}，但 ${hit.file} 仍在引用它——这是一处会断的回归风险。`,
        '  出路：保留该导出（或先改完所有调用方再删）；若确需删除，请由人确认并一并修改引用处。',
      ])
    }
  }

  return undefined
}
