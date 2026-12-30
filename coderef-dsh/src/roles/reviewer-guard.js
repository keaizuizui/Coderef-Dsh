/**
 * 评审角色工具面（reviewer-guard）：把「评审者只读、写只许自己的报告」
 * 做成一个可复用的隔离模板（思路借鉴 ClearAI 的 `tools.restrict` + 单调 guard，
 * 实现是本仓自己的角色守卫写法，不依赖宿主内部 API）。
 *
 * 为什么单独要一个角色：做裁决的人如果和做事的人拿到同一套写工具，它就能
 * 「边评边改」，评审结论不再是独立证据。把工具面收窄是让「做的人不判自己」
 * 落成机制的最后一环——评审角色只读 + 只写自己的评审报告目录，其余写操作
 * 一律被挡（不是提示词里劝它别改）。
 *
 * 两道保险（单调叠加，只收紧不放宽）：
 *   1. 声明式拒绝清单：`DENIED` 列出评审角色绝不可用的写/改动类工具，
 *      命中即拒（比黑名单更先示意「这件事不归评审做」）；
 *   2. 兜底 guard：不在 `READ_ALLOWED` 里的工具，先判它是否「写自己报告目录」
 *      ；写别的（源码/配置/意图/治理状态）一律拒，并说清资源类别；
 *      连工具名都不认识的（未知工具）也按「不许」处理（默认拒绝）。
 *
 * 设计纪律：
 * - 复用 `createRoleGuard` 的 fail-closed 语义（角色判定抛错 → 拒，不放行）；
 * - 角色值仍然是 `roles` 映射里的值（默认 `reviewer`），未映射到该角色的
 *   会话不被这道守卫命中（不会把日常调用拦死）；
 * - 只做「工具名层面」的收窄：具体路径判定复用 `touchedPaths` /
 *   `canonicalize` 的既有口径（写自己报告目录内的路径才放行）。
 */
import { createRoleGuard } from './index.js'
import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { shellCommand, touchedPaths } from '../guards/patch.js'

/** 评审角色的默认角色值（`roles` 映射里写这个值才会被本守卫命中）。 */
export const REVIEWER_ROLE = 'reviewer'

/**
 * 评审角色允许的只读工具（工具名精确匹配）。其余没列的工具都不给评审用。
 * 只列「纯读、不产生副作用」的那些；写/改类一概不在内。
 */
export const REVIEW_ALLOWED = Object.freeze([
  'coderef_scope',
  'coderef_whitelist',
  'coderef_report',
  'coderef_query',
  'coderef_verify_findings',
  'coderef_arch_audit',
  'coderef_arch_gap',
  'coderef_arch_verify',
  'coderef_scan',
  'coderef_scan_list',
  'coderef_flow_verify',
  'coderef_eval',
  'coderef_interpret',
])

/** 评审角色绝对不能用的写/改动类工具（先于兜底判定，给出「不归评审做」的理由）。 */
export const REVIEW_DENIED = Object.freeze([
  'coderef_execute',
  'coderef_change_guard',
  'coderef_gov_transition',
  'coderef_refactor_plan',
  'coderef_replicate_apply',
  'coderef_intent_bind',
  'coderef_target_arch_set',
  'coderef_gov_start',
  'coderef_gov_close',
])

/** 写类动词（shell 里真的会动文件的操作，按既有 MUTATION_VERB 口径）。 */
const MUTATION_VERB = new RegExp(
  String.raw`(^|[\s;&|(])(?:>>?|sed\s+-i\b|(?:tee|cp|mv|rm|del|erase|mkdir|touch|truncate|`
  + String.raw`Copy-Item|Move-Item|Remove-Item|Set-Content|Out-File|New-Item)\b)`,
  'i',
)

/**
 * 把路径按文件系统真实的解析方式规范化（逐段 realpath，`..` 在符号链接解析后应用）。
 * 与 auditor.js 同一口径：符号链接按其目标判，`..` 逃逸与链接绕过同样是拒绝。
 * @param {string} target
 * @param {string} root
 * @returns {string}
 */
function canonicalize(target, root) {
  const abs = isAbsolute(target) ? resolve(target) : resolve(root, target)
  const { root: head } = parse(abs)
  let cursor = head
  for (const segment of abs.slice(head.length).split(/[\\/]+/)) {
    if (segment.length === 0 || segment === '.') continue
    if (segment === '..') { cursor = dirname(cursor); continue }
    const next = join(cursor, segment)
    try {
      cursor = realpathSync(next)
    } catch (error) {
      const code = /** @type {any} */ (error)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return abs
      cursor = next
    }
  }
  return cursor
}

/** 大小写折叠只在大小写不敏感的文件系统上做（Windows）。 */
const fold = process.platform === 'win32'
  ? (/** @type {string} */ p) => p.toLowerCase()
  : (/** @type {string} */ p) => p

/**
 * @param {string} child canonical
 * @param {string} parent canonical
 * @returns {boolean}
 */
function isInside(child, parent) {
  const rel = relative(fold(parent), fold(child))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** 当前 exec 想写哪些路径（touchedPaths + shell 重定向/tee 目标）。 */
function writeTargets(exec) {
  const paths = touchedPaths(exec?.name, exec?.arguments)
  const command = shellCommand(exec?.name, exec?.arguments)
  if (command === undefined || !MUTATION_VERB.test(command)) {
    return { paths, unresolvedShell: false }
  }
  const found = []
  const redirect = /(?:^|\s)>>?\s*["']?([^\s"'>|;]+)["']?/g
  const tee = /\btee\s+(?:-a\s+)?["']?([^\s"'>|;]+)["']?/gi
  for (const pattern of [redirect, tee]) {
    let match
    while ((match = pattern.exec(command)) !== null) found.push(match[1])
  }
  return { paths: [...paths, ...found], unresolvedShell: found.length === 0 }
}

/**
 * 评审角色的工具面守卫。
 *
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot
 * @param {string} [options.reportDir] 评审者被允许写的位置（相对项目根，默认 `.coderef/review-reports`）
 * @param {string} [options.role] 命中角色值，默认 `reviewer`
 * @param {{ allowed?: string[], denied?: string[] }} [options.tools] 允许/拒绝清单的覆盖
 * @param {any} [options.log]
 * @returns {(exec: any) => string | undefined}
 */
export function createReviewerGuard({
  projectRoot,
  reportDir = '.coderef/review-reports',
  role = REVIEWER_ROLE,
  tools = {},
  log,
} = {}) {
  const rootOf = typeof projectRoot === 'function' ? projectRoot : () => String(projectRoot ?? process.cwd())
  const allowed = new Set(Array.isArray(tools.allowed) ? tools.allowed : REVIEW_ALLOWED)
  const denied = new Set(Array.isArray(tools.denied) ? tools.denied : REVIEW_DENIED)
  const reportName = String(reportDir)
  const logger = log ?? console

  return createRoleGuard({
    role,
    rule: 'REVIEWER-TOOL-SURFACE',
    log: logger,
    decide: exec => {
      const name = String(exec?.name ?? '')
      // 1) 明确不归评审做的写/改动类工具 → 直接拒（先说清类别，不让它以为是「没列入」）
      if (denied.has(name)) {
        return `工具「${name}」属于写/改动类，不归评审角色使用：评审只判、不改。`
      }
      // 1b) 工具名在只读清单里，但该次调用带写动作（如 coderef_whitelist action=add）
      //     → 评审角色仍须拒绝：评审只判、不改评估标尺。
      if (name === 'coderef_whitelist') {
        const action = String(exec?.arguments?.action ?? '').trim().toLowerCase()
        if (action === 'add') {
          return '评审角色只读：coderef_whitelist(action=add) 会登记误报、修改评估标尺，不归评审角色使用：评审只判、不改。'
        }
      }
      // 2) 允许的纯读工具 → 放行
      if (allowed.has(name)) return undefined

      // 3) 兜底：其余工具看它是否「只写评审自己的报告目录」；写别的一律拒。
      const root = rootOf()
      let reportReal
      try {
        reportReal = canonicalize(resolve(root, reportName), root)
      } catch {
        return `评审报告目录不可解析（${reportName}）：无法确认写操作落在评审者自己的目录内，按拒绝处理。`
      }
      const { paths, unresolvedShell } = writeTargets(exec)
      // 不允许任何未解析的 shell 写（shell 文本不透明，没法证明它只写了报告目录）。
      if (unresolvedShell) {
        return `shell 命令里有写操作但无法确定写到哪：评审者只能写自己的评审报告目录（${reportName}），无法证明的写一律拒。`
      }
      if (paths.length === 0) {
        // 既不是允许的读工具、也没有可判定的写目标：默认拒绝（未知工具不猜它安全）。
        return `工具「${name}」不在评审角色的只读清单里，也没有可判定的写目标：评审者只能用只读工具，或写自己的评审报告目录。`
      }
      for (const target of paths) {
        const real = canonicalize(target, root)
        if (!isInside(real, reportReal)) {
          const shown = real.startsWith(resolve(root)) ? real.slice(resolve(root).length).replace(/^[\\/]/, '') : target
          return `评审者写到了报告目录之外：${shown}（只允许写 ${reportName}/** 下的评审报告）。`
        }
      }
      return undefined
    },
  })
}
