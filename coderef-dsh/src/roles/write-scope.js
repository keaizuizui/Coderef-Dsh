/**
 * 角色写权 scope：默认只读，按 scope 逐项授予。
 *
 * F §5 ⑥ 的边界：角色能读不等于角色能写。未显式授予写权的角色，对源码、配置、
 * 意图、梦、治理状态等一切现状路径都没有写权；唯一例外是草案通道
 * `intent/.proposals/**`——它是"提修订"而不是"改现状"，对所有角色开放，
 * 包括没有映射角色的会话。
 *
 * 角色来源与 `src/index.js` 的 M1 保持一致：只认显式 `roles` 映射，
 * 绝不读工具参数 / agent 自述里的 role。映射未覆盖的会话就是 unmapped，
 * 不因为"没配置"而放开写权。
 *
 * 结构（默认 `EMPTY_SCOPE` 即全只读）：
 *   {
 *     "<role>": ["src/**", ".coderef/gov/work-items/**"],
 *     ...
 *   }
 * 模式是项目根相对 POSIX glob（`**` 跨目录，`*` 不跨目录），逐项匹配，
 * 没有"全开"开关；要放开一类路径就得把那一条模式写出来。
 */
import { resolve } from 'node:path'

import { shellCommand, touchedPaths } from '../guards/patch.js'
import { globToRegExp, relativeTo, toPosix } from '../intent/glob.js'

/** 没有任何写权时的 scope。冻结，避免被就地改成"全开"。 */
export const EMPTY_SCOPE = Object.freeze({})

/** 草案通道：对所有角色开放，不需要任何写权授予。 */
export const DRAFT_CHANNEL = 'intent/.proposals/**'

/** 会改写现状的 shell 动词（不含重定向符 `>`，那部分按引号内外单独判）。 */
const WRITE_VERB = new RegExp(
  String.raw`(^|[\s;&|(])(?:sed\s+-i\b|(?:tee|cp|mv|rm|del|erase|mkdir|touch|truncate|`
  + String.raw`Copy-Item|Move-Item|Remove-Item|Set-Content|Out-File|New-Item)\b)`,
  'i',
)

/** 嵌套 shell：`bash -c '...'` 之类会把引号里的内容再解释一遍（引号里的 `>` 因此不一定是文本）。 */
const NESTED_SHELL = new RegExp(
  String.raw`(^|[\s;&|(])(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd)(?:\s+--?[\w-]+)*\s+(?:-c|/c|-Command|-EncodedCommand)\b`,
  'i',
)

/**
 * 引号之外有没有重定向符 `>`。
 *
 * `awk '$3 > 1' file`、`grep "a > b" file` 里的 `>` 被引号包着，是文本不是重定向；
 * 旧写法按整串匹配 `>>?` 会把这两类只读命令当写动作拒掉。这里按引号状态扫描：
 * 单引号里不做转义（shell 规则），双引号里反斜杠转义下一个字符；引号外遇到 `>` 即重定向。
 * 引号里藏 `>` 的情况由 NESTED_SHELL 兜底（见 isMutationCommand）。
 *
 * @param {string} command
 * @returns {boolean}
 */
function hasUnquotedRedirect(command) {
  let quote = ''
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote === '') {
      if (ch === '\'' || ch === '"') { quote = ch; continue }
      if (ch === '>') return true
      continue
    }
    if (quote === '\'') {
      if (ch === '\'') quote = ''
      continue
    }
    // 双引号内：反斜杠转义下一个字符
    if (ch === '\\') { i += 1; continue }
    if (ch === '"') quote = ''
  }
  return false
}

/** 命令里有没有改写现状的语义（写动词，或引号外的重定向，或嵌套 shell 里的 `>`）。 */
function isMutationCommand(command) {
  if (WRITE_VERB.test(command)) return true
  if (hasUnquotedRedirect(command)) return true
  // 引号里的 `>` 本按文本忽略；但嵌套 shell 会把引号里的内容再解释一遍 → 仍算写。
  return NESTED_SHELL.test(command) && command.includes('>')
}

const fold = process.platform === 'win32' ? (/** @type {string} */ p) => p.toLowerCase() : (/** @type {string} */ p) => p

/**
 * 只认配置映射的角色。未映射 / 映射值非法 → undefined（调用方按只读拒绝）。
 * @param {any} exec
 * @param {any} roles
 * @returns {string | undefined}
 */
function mappedRole(exec, roles) {
  if (roles === null || typeof roles !== 'object' || Array.isArray(roles)) return undefined
  const sid = exec?.agent?.session?.id
  const key = typeof sid === 'string' && sid.length > 0 ? sid : 'global'
  if (!Object.prototype.hasOwnProperty.call(roles, key)) return undefined
  const role = roles[key]
  if (typeof role !== 'string' || role.trim().length === 0) return undefined
  return role.trim()
}

/**
 * 把一个写目标化成项目根相对的 POSIX 路径，并做大小写归一。
 * `..` 先按 resolve 折叠，越出项目根的路径不会被任何相对模式匹配到。
 * @param {string} target
 * @param {string} root
 * @returns {string}
 */
function relativePatternPath(target, root) {
  return fold(toPosix(relativeTo(resolve(root, target), root)))
}

/**
 * @param {string} pattern
 * @returns {RegExp}
 */
function compile(pattern) {
  return globToRegExp(fold(toPosix(String(pattern))))
}

/**
 * 建一道写权 guard。返回一个 `(exec) => string | undefined`：
 * 返回字符串表示拒绝（理由即字符串），返回 undefined 表示放行。
 * guard 自身判定异常时一律拒绝，不放行（fail-closed）。
 *
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.roles] session id → role 的显式映射（唯一角色来源）
 * @param {any} [options.scopes] role → 允许写的 glob 模式数组；默认 EMPTY_SCOPE
 * @param {any} [options.log]
 * @returns {(exec: any) => string | undefined}
 */
export function createWriteScopeGuard({ projectRoot, roles = null, scopes = EMPTY_SCOPE, log } = {}) {
  const rootOf = typeof projectRoot === 'function' ? projectRoot : () => String(projectRoot ?? process.cwd())
  const logger = log ?? console

  /** @type {Map<string, RegExp[]>} 角色 → 已编译的授予模式 */
  const compiled = new Map()
  if (scopes !== null && typeof scopes === 'object' && !Array.isArray(scopes)) {
    for (const [role, patterns] of Object.entries(scopes)) {
      if (!Array.isArray(patterns)) continue
      compiled.set(fold(String(role)), patterns.filter(p => typeof p === 'string' && p.length > 0).map(compile))
    }
  }
  const draft = compile(DRAFT_CHANNEL)

  return function writeScopeGuard(exec) {
    try {
      const root = String(rootOf())
      const role = mappedRole(exec, roles)
      const sid = typeof exec?.agent?.session?.id === 'string' ? exec.agent.session.id : 'global'
      const command = shellCommand(exec?.name, exec?.arguments)
      if (command !== undefined && isMutationCommand(command)) {
        return [
          `coderef-dsh 写权拒绝：shell 写入无法逐路径核对授予范围，按默认只读拒绝。`,
          `  会话：${sid}；角色：${role ?? 'unmapped'}`,
          `  命令：${command}`,
          '  出路：改用 write / edit 给出明确路径；草案可写 intent/.proposals/**。',
        ].join('\n')
      }

      const paths = touchedPaths(exec?.name, exec?.arguments)
      if (paths.length === 0) return undefined // 读操作不检查写权

      for (const candidate of paths) {
        const rel = relativePatternPath(candidate, root)
        if (draft.test(rel)) continue // 草案通道对所有角色开放
        const patterns = role === undefined ? [] : (compiled.get(fold(role)) ?? [])
        if (patterns.some(pattern => pattern.test(rel))) continue
        return [
          `coderef-dsh 写权拒绝：会话「${sid}」（角色 ${role ?? 'unmapped'}）未被授予写入 ${rel} 的权限。`,
          `  默认只读：只有显式映射到该角色、且命中 scope 中逐项列出的模式才放行。`,
          `  草案通道 ${DRAFT_CHANNEL} 不需要写权，可随时提修订。`,
        ].join('\n')
      }
      return undefined
    } catch (error) {
      logger.warn?.(`coderef-dsh 写权 guard 判定失败，按只读拒绝：${String(error?.message ?? error)}`)
      return [
        'coderef-dsh 写权拒绝：判定过程抛错，按默认只读拒绝（fail-closed）。',
        `  原因：${String(error?.message ?? error)}`,
      ].join('\n')
    }
  }
}
