/**
 * 「显式 false/0 被当缺省」观察扫描（6.7.4 / astra-playbook ② 的最可控试点）。
 *
 * 为什么只做成「离线观察脚本」而不是审计规则：
 *   1. 只覆盖最窄、误报最低的一类：`<计数/阈值类标识符> || <数字默认值>`（JS/TS）。
 *      `||` 会把显式 `0` 当缺省塌缩成默认值（`opts.limit || 100` 在 limit=0 时变 100）。
 *   2. **不碰 `??`**（它只对 null/undefined 生效，false/0 不塌缩——报它就是误报）。
 *   3. 字符串默认值、名字不像计数/阈值的、注释/字符串里的文本、`if (!x)` 等一律不报。
 *   4. **不进 findings、不进报告、不进指标**：没有探测到默认审计链路，只产出「观察候选」供人复核；
 *      观察足够多、人工确认精度够高之后，才谈要不要转成正式检测规则。
 *
 * 纪律：纯只读；跳过 node_modules/.git/dist/build 等目录与符号链接；单文件 >256KB 跳过；
 * 最多扫 300 个文件 / 200 条候选；输出里绝不称「问题 / 缺陷」。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

import { getRule } from '../rules/ontology.js'

// 本观察扫描在规则本体里的登记 id（6.7.5：观察态容器；status=observed 只出候选，不进 findings）。
export const FALSY_RULE_ID = 'FALSY-01'

/** 最多扫描多少个候选文件（防大仓库跑很久）。 */
export const FALSY_MAX_FILES = 300
/** 单文件超过这个大小不扫（跳过压缩产物/生成物）。 */
export const FALSY_MAX_BYTES = 256 * 1024
/** 最多收集多少条观察候选。 */
export const FALSY_MAX_HITS = 200

const SCAN_EXTS = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', 'vendor', '.next', '.nuxt', 'out', 'tmp'])

/**
 * 计数 / 阈值类标识符（末段名）：驼峰后缀（maxRetries / queryLimit / pageSize）或纯小写常用词。
 * 不含 `account` 这类含 count 子串的词（用驼峰后缀 + 整词匹配避免误伤）。
 */
const NUMERIC_NAME = /^(?:[a-z]+(?:Count|Limit|Offset|Page|Size|Min|Max|Index|Total|Timeout|Retries|Attempts|Port|Ttl|Seconds|Delay|Interval)|count|limit|offset|page|size|min|max|index|total|timeout|retries|attempts|port|ttl|seconds|delay|interval)$/

/** `<标识符> || <数字>` 的窄匹配（`||=`、`??` 都不匹配）。 */
const FALSY_OR_NUM = /(?:^|[^\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\|\|\s*(\d+(?:\.\d+)?)\b/g

/**
 * 把 JS/TS 一行里的字符串字面量与注释替换成空格（保持长度/列位置不变），
 * 避免把 `"a || 10"` 或 `// limit || 10` 当成代码。
 * 只做单行处理，够用即可（不追求完整词法）。
 * @param {string} line
 * @returns {string}
 */
export function maskJsLine(line) {
  let out = ''
  let quote = ''
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]
    const next = line[i + 1]
    if (quote.length > 0) {
      if (c === '\\') {
        out += '  '
        i += 1
        continue
      }
      if (c === quote) {
        out += c
        quote = ''
        continue
      }
      out += c === '\t' ? '\t' : ' '
      continue
    }
    if (c === '/' && next === '/') {
      // 行注释：剩余全抹掉
      out += ' '.repeat(line.length - i)
      break
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      out += c
      continue
    }
    out += c
  }
  return out
}

/**
 * 扫一行：返回该行命中的候选（可能是 0 或多个）。
 * @param {string} rawLine
 * @returns {{ name: string, defaultValue: string }[]}
 */
export function scanLine(rawLine) {
  if (typeof rawLine !== 'string' || rawLine.length === 0) return []
  const masked = maskJsLine(rawLine)
  const hits = []
  FALSY_OR_NUM.lastIndex = 0
  let m
  while ((m = FALSY_OR_NUM.exec(masked)) !== null) {
    const expr = m[1]
    const seg = expr.split('.').pop()
    if (!NUMERIC_NAME.test(seg)) continue
    hits.push({ name: expr, defaultValue: m[2] })
  }
  return hits
}

/** 遍历：只收普通文件（不跟符号链接）；跳过忽略目录；按路径排序保证确定性。 */
function collectFiles(root) {
  /** @type {string[]} */
  const files = []
  let skippedLarge = 0
  let truncatedFiles = false
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.') continue
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        stack.push(abs)
        continue
      }
      if (!entry.isFile()) continue
      if (!SCAN_EXTS.some(ext => entry.name.endsWith(ext))) continue
      let size = 0
      try {
        size = statSync(abs).size
      } catch {
        continue
      }
      if (size > FALSY_MAX_BYTES) {
        skippedLarge += 1
        continue
      }
      if (files.length >= FALSY_MAX_FILES) {
        truncatedFiles = true
        continue
      }
      files.push(abs)
    }
  }
  files.sort()
  return { files, skippedLarge, truncatedFiles }
}

/**
 * 扫一个项目，返回观察候选（不是 findings）。
 *
 * @param {string} projectRoot
 * @param {{ lookup?: (id: string) => any }|null} [options] 规则本体查询（默认 getRule；测试用于模拟未登记 / 非 observed）
 * @returns {{ ok: true, disabled: boolean, rule: { id: string, status: string, kind: string }|null, project: string, scannedFiles: number, skippedLarge: number, truncatedFiles: boolean, truncatedHits: boolean, candidates: { file: string, line: number, name: string, defaultValue: string, snippet: string }[] } | { ok: false, reason: string }}
 */
export function scanProject(projectRoot, options = {}) {
  const raw = typeof projectRoot === 'string' ? projectRoot.trim() : ''
  if (raw.length === 0) return { ok: false, reason: '缺少项目根' }
  const root = resolve(raw)
  let info
  try {
    info = statSync(root)
  } catch {
    return { ok: false, reason: `项目根不可访问：${root}` }
  }
  if (typeof info.isDirectory !== 'function' || info.isDirectory() !== true) {
    return { ok: false, reason: `项目根不是目录：${root}` }
  }
  // 规则本体（6.7.5）：FALSY-01 必须登记为 observation/observed 才扫描；未登记（null/undefined/非对象）、
  // kind 不是 observation、status 不是 observed（deprecated 或误写成 active）→ 停用不扫描。
  const lookup = typeof options?.lookup === 'function' ? options.lookup : getRule
  const rule = lookup(FALSY_RULE_ID)
  const isRuleObject = rule !== null && typeof rule === 'object'
  const ruleInfo = isRuleObject ? { id: rule.id, status: rule.status, kind: rule.kind } : null
  if (!isRuleObject || rule.kind !== 'observation' || rule.status !== 'observed') {
    return {
      ok: true,
      disabled: true,
      rule: ruleInfo,
      project: root,
      scannedFiles: 0,
      skippedLarge: 0,
      truncatedFiles: false,
      truncatedHits: false,
      candidates: [],
    }
  }
  const { files, skippedLarge, truncatedFiles } = collectFiles(root)
  const candidates = []
  let truncatedHits = false
  for (const abs of files) {
    let text = ''
    try {
      text = readFileSync(abs, 'utf8')
    } catch {
      continue
    }
    const rel = relative(root, abs).split(sep).join('/')
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const hits = scanLine(lines[i])
      for (const hit of hits) {
        if (candidates.length >= FALSY_MAX_HITS) {
          truncatedHits = true
          break
        }
        candidates.push({
          file: rel,
          line: i + 1,
          name: hit.name,
          defaultValue: hit.defaultValue,
          snippet: lines[i].trim().slice(0, 160),
        })
      }
      if (truncatedHits) break
    }
    if (truncatedHits) break
  }
  return {
    ok: true,
    disabled: false,
    rule: ruleInfo,
    project: root,
    scannedFiles: files.length,
    skippedLarge,
    truncatedFiles,
    truncatedHits,
    candidates,
  }
}
