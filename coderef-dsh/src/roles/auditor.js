/**
 * Auditor role guard: read everything, write only its own report directory.
 *
 * F §1 concludes the auditor is read-only; the closing addendum to F refines
 * "read-only" to mean "no write to the *system*": it may still deliver an
 * audit report. The two rules here encode exactly that boundary —
 *
 *   - the only write口 is `<projectRoot>/<reportDir>/**`;
 *   - `intent/.proposals/**` stays open to every role (it is the draft channel,
 *     not a write to an intent asset);
 *   - everything else is refused, with the resource class named in the reason;
 *   - an auditor never approves a stage — approval belongs to the human alone.
 *
 * Paths are canonicalised segment by segment with realpath before comparison.
 * That makes `..` escape and symlink-to-source bypasses the same denial: a
 * symlink is judged by its target, not by where it happens to be placed.
 */
import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

import { shellCommand, touchedPaths } from '../guards/patch.js'
import { createRoleGuard } from './index.js'

/** Verbs that can create, overwrite, move or delete a path in a shell command. */
const MUTATION_VERB = new RegExp(
  String.raw`(^|[\s;&|(])(?:>>?|sed\s+-i\b|(?:tee|cp|mv|rm|del|erase|mkdir|touch|truncate|`
  + String.raw`Copy-Item|Move-Item|Remove-Item|Set-Content|Out-File|New-Item)\b)`,
  'i',
)

/**
 * Resolve a path the way the filesystem will: realpath each existing segment,
 * apply `..` after a symlink has been resolved, and continue lexically through
 * segments that do not exist yet (a report file is typically new).
 *
 * @param {string} target possibly relative path
 * @param {string} root project root
 * @returns {string} absolute, canonical path
 */
function canonicalize(target, root) {
  const abs = isAbsolute(target) ? resolve(target) : resolve(root, target)
  const { root: head } = parse(abs)
  let cursor = head
  const segments = abs.slice(head.length).split(/[\\/]+/).filter(part => part.length > 0)
  for (const segment of segments) {
    if (segment === '.') continue
    if (segment === '..') {
      cursor = dirname(cursor)
      continue
    }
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

/** Case-fold only where the filesystem is case-insensitive. */
const fold = process.platform === 'win32' ? (/** @type {string} */ p) => p.toLowerCase() : (/** @type {string} */ p) => p

/**
 * @param {string} child canonical path
 * @param {string} parent canonical directory
 * @returns {boolean} true when child is inside parent (parent itself counts)
 */
function isInside(child, parent) {
  const rel = relative(fold(parent), fold(child))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/**
 * @param {any} exec
 * @returns {{ paths: string[], unresolvedShell: boolean }}
 */
function writeTargets(exec) {
  const paths = touchedPaths(exec?.name, exec?.arguments)
  const command = shellCommand(exec?.name, exec?.arguments)
  if (command === undefined || !MUTATION_VERB.test(command)) {
    return { paths, unresolvedShell: false }
  }
  // Shell text is opaque; extract only explicit redirection targets. A mutation
  // verb with no extractable target stays unresolved and is refused below.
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
 * @param {any} exec
 * @returns {boolean}
 */
function isApproval(exec) {
  const name = String(exec?.name ?? '')
  const action = String(exec?.arguments?.action ?? exec?.arguments?.op ?? '')
  return /\b(?:confirm|approve|批准|认可)\b/i.test(name)
    || /\b(?:advance|confirm|approve|批准|认可|升格)\b/i.test(action)
}

/**
 * Name the resource the auditor tried to write, so the refusal teaches rather
 * than just saying "forbidden".
 *
 * @param {string} rel project-relative canonical path
 * @returns {string}
 */
function classify(rel) {
  const p = rel.split(sep).join('/')
  if (/^src(\/|$)/i.test(p) || /\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|cpp|c|rb|php)$/i.test(p)) return '源码'
  if (/^intent(\/|$)/i.test(p)) return '意图'
  if (/\bdreams?\b|\bDREAM\.md$|(?:^|\/)notes\.json$/i.test(p)) return '梦'
  if (/(?:^|\/)assets?(\/|$)|asset[-_ ]?library/i.test(p)) return '资产库'
  if (/\.coderef\/(?:gov|work[-_]?items?)/i.test(p) || /\bgov[-_]?(?:transition|issues|work|report)/i.test(p)) return '治理工作项状态'
  if (/(?:^|\/)(?:scope|whitelist|target_arch)(?:\.[^/]*)?$/i.test(p) || /\.coderef\/(?:scope|whitelist|target_arch)/i.test(p)) return '配置'
  return '受保护资源'
}

/**
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot
 * @param {string} [options.reportDir] report directory, relative to project root
 * @param {any} [options.log]
 * @returns {(exec: any) => string | undefined} a fail-closed role guard
 */
export function createAuditorGuard({ projectRoot, reportDir = '.coderef/audit-reports', log } = {}) {
  const rootOf = typeof projectRoot === 'function' ? projectRoot : () => String(projectRoot ?? process.cwd())
  const reportName = String(reportDir)
  const logger = log ?? console
  const root = rootOf()
  const reportReal = canonicalize(resolve(root, reportName), root)
  const proposalReal = canonicalize(resolve(root, 'intent/.proposals'), root)

  const decide = exec => {
    if (isApproval(exec)) {
      return [
        '审计者不可批准：角色「auditor」没有阶段推进的批准权。',
        '  依据：批准权唯一属于人（F §0 / §2 A6）。审计者产出证据，不决定状态。',
        '  说明：读取 stateOf / 审阅确认记录仍然允许；只有 advance / confirm / approve 被拒绝。',
      ].join('\n')
    }

    const { paths, unresolvedShell } = writeTargets(exec)
    if (unresolvedShell) {
      return [
        '审计者只读拒绝：shell 命令含写入动作，但无法静态确定写入目标，按 fail-closed 拒绝。',
        `  命令：${shellCommand(exec?.name, exec?.arguments)}`,
        '  出路：改用 write / edit 工具给出明确路径，且路径须位于审计报告目录内。',
      ].join('\n')
    }
    if (paths.length === 0) return undefined // reads of source, graph, ledger and dream stay open

    for (const candidate of paths) {
      const real = canonicalize(candidate, root)
      if (isInside(real, reportReal) || isInside(real, proposalReal)) continue
      const rel = relative(root, real).split(sep).join('/')
      return [
        `审计者只读拒绝：角色「auditor」不可写 ${classify(rel)}。`,
        `  目标（realpath 规范化后）：${rel}`,
        `  可写范围仅 ${reportName}/** 与 intent/.proposals/**（草案通道对所有角色开放）。`,
        '  说明：路径已逐段 realpath，.. 与符号链接按目标路径判定；报告目录不是写入绕过通道。',
      ].join('\n')
    }
    return undefined
  }

  // No `guarded()` here: a throwing decide must deny, not allow with a warning.
  return createRoleGuard({ role: 'auditor', rule: 'AUDITOR-READONLY', decide, log: logger })
}
