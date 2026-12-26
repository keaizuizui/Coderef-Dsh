/**
 * 适用范围匹配（吸收 ClearAI `scope.js::compareScope` 的四态思路）。
 *
 * 问题：一条结论/登记（误报豁免、审计结论、治理项）往往只在某个范围内成立
 * ——某个目录、某组文件模式、某个版本。没有「适用边界」的结论被拿去判新范围，
 * 要么漏（旧范围成立被当新范围也成立），要么误杀（旧范围的豁免把新范围的真
 * 发现吞掉）。这里把「适用边界」写成 scope 对象，用五态匹配决定它管不管当前对象：
 *
 *   applies       命中适用范围内 → 这条登记适用于当前对象
 *   out_of_scope  有适用范围，但当前对象不在其中 → 不适用（不能拿它去判/去过滤）
 *   out_of_range  当前对象在适用范围之外（另一个项目/模块/版本）→ 不适用
 *   undeclared    对象自己声明了它所属的范围，与登记范围不同 → 不适用
 *   unscoped      登记没写适用范围（旧条目）→ 是「没约定」不是「适用」
 *
 * 纪律：
 * - 匹配是确定性纯函数：同样输入同样输出，不读时间、环境；
 * - 不知道 ≠ 适用：`unscoped` 与 `out_of_*` 都返回「不适用」而不是「默认放行」；
 * - 路径/模式对比统一转 POSIX 斜杠、大小写不敏感（Windows/Unix 一致），
 *   且按路径段边界匹配，避免 `src/foo` 误命中 `src/foobar`。
 */
import { posix } from 'node:path'

/** 匹配状态常量（顺序即语义强弱）。 */
export const SCOPE_STATES = Object.freeze([
  'applies',
  'out_of_scope',
  'out_of_range',
  'undeclared',
  'unscoped',
])

const asText = value => (typeof value === 'string' ? value.trim() : '')

/** 把路径/模式统一成 POSIX 相对形（去掉前导 `./` 与 `/`，合并重复斜杠）。 */
export function normalizePatternPath(value) {
  const raw = asText(value).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  if (raw.length === 0) return ''
  // 规范化 `.` 段但不解析 `..`（模式里的 `..` 不做目录穿越解析，按字面看）。
  return posix.normalize(raw).replace(/^\.\//, '').replace(/\/$/, '')
}

/** 路径段边界匹配：pattern 命中 target（含目录前缀），`*` 只配一段内。 */
export function pathMatches(target, pattern) {
  const t = normalizePatternPath(target).toLowerCase()
  const p = normalizePatternPath(pattern).toLowerCase()
  if (t.length === 0 || p.length === 0) return false
  if (t === p) return true
  if (p.endsWith('/')) return t.startsWith(p)
  // 支持 `src/**`、`src/*` 这种通配（简化为前缀 + 单段 *）。
  if (p.endsWith('/**')) {
    const head = p.slice(0, -3)
    return t === head || t.startsWith(head + '/')
  }
  if (p.endsWith('/*')) {
    const head = p.slice(0, -2)
    return t.startsWith(head + '/') && !t.slice(head.length + 1).includes('/')
  }
  // 目录边界：`src/foo` 命中 `src/foo/x.js`；不命中 `src/foobar`。
  return t.startsWith(p + '/')
}

/**
 * 判断一条「适用范围 scope」是否适用于某个「对象 target」。
 *
 * 支持两种形状的 scope（宽松且有据）：
 *   1. 字符串：`applyTo` 等价写法，单个模式；
 *   2. 对象：
 *      - `paths: string[]`   适用路径/目录模式（任一命中即 applies）
 *      - `targets: string[]` 精确对象名/模块名（任一相等即 applies）
 *      - `modules: string[]` 模块名（同 targets）
 *      - `versions: string[]` 版本（必须与 target.version 精确相等）
 *      - `project: string`   项目根/名字（必须与 target.project 相等）
 *   未写任何约束键 → 视为「没声明范围」（unscoped）。
 *
 * @param {any} scope 登记上的适用范围
 * @param {{ path?: string, module?: string, version?: string, project?: string }} target 当前对象
 * @returns {{ state: string, matchedBy: string, reason: string }}
 */
export function compareScope(scope, target = {}) {
  const t = target !== null && typeof target === 'object' ? target : {}
  const targetPath = typeof t.path === 'string' ? normalizePatternPath(t.path) : ''
  const targetModule = asText(t.module) || asText(t.target) || asText(t.name)
  const targetVersion = asText(t.version)
  const targetProject = asText(t.project)

  const hasTargetSomething = targetPath.length > 0 || targetModule.length > 0 || targetVersion.length > 0 || targetProject.length > 0
  if (!hasTargetSomething) {
    return { state: 'out_of_range', matchedBy: '', reason: '被判断的对象没有任何位置/模块/版本信息，无法说它落在适用范围内' }
  }

  // 1) 空/缺省 scope → 没约定（不是「适用」）
  if (scope === undefined || scope === null) {
    return { state: 'unscoped', matchedBy: '', reason: '这条登记没有声明适用范围（旧条目）：不能假设它对新对象也成立' }
  }
  const isStr = typeof scope === 'string'
  const obj = isStr ? { paths: [scope] } : (typeof scope === 'object' && !Array.isArray(scope) ? scope : null)
  if (obj === null) {
    return { state: 'unscoped', matchedBy: '', reason: '适用范围格式不可识别（既不是字符串也不是对象）：按未约定处理' }
  }

  const paths = Array.isArray(obj.paths) ? obj.paths.filter(x => typeof x === 'string') : []
  const targets = Array.isArray(obj.targets) ? obj.targets.filter(x => typeof x === 'string') : []
  const modules = Array.isArray(obj.modules) ? obj.modules.filter(x => typeof x === 'string') : []
  const versions = Array.isArray(obj.versions) ? obj.versions.filter(x => typeof x === 'string') : []
  const project = asText(obj.project)

  const hasConstraint = paths.length > 0 || targets.length > 0 || modules.length > 0 || versions.length > 0 || project.length > 0
  if (!hasConstraint) {
    return { state: 'unscoped', matchedBy: '', reason: '适用范围对象里没有任何约束字段（paths/targets/modules/versions/project 全空）' }
  }

  // 2) project 约束：给了就必须对上（对不上 → out_of_range）
  if (project.length > 0) {
    if (targetProject.length === 0) {
      return { state: 'out_of_range', matchedBy: 'project', reason: `登记限定属于项目「${project}」，但当前对象没有项目信息，无法说它适用` }
    }
    if (targetProject !== project) {
      return { state: 'out_of_range', matchedBy: 'project', reason: `登记适用于项目「${project}」，当前对象属于「${targetProject}」` }
    }
  }

  // 3) 对象自己声明了所属范围（target.module/version 存在）却不在登记范围 → undeclared
  //    例：登记给模块 A，当前对象明确说自己属于模块 B。
  if (modules.length > 0 && targetModule.length > 0 && !modules.includes(targetModule)) {
    return { state: 'undeclared', matchedBy: 'module', reason: `登记适用于模块 [${modules.join(', ')}]，当前对象声明自己属于「${targetModule}」` }
  }
  if (versions.length > 0 && targetVersion.length > 0 && !versions.includes(targetVersion)) {
    return { state: 'undeclared', matchedBy: 'version', reason: `登记适用于版本 [${versions.join(', ')}]，当前对象版本是「${targetVersion}」` }
  }
  // 对象声明了 module/version，但有对应约束的登记集合为空 → 也不适用
  if (modules.length > 0 && targetModule.length === 0 && paths.length === 0 && targets.length === 0 && versions.length === 0 && project.length === 0) {
    return { state: 'out_of_scope', matchedBy: '', reason: '登记只按模块限定，当前对象没有模块信息，无法判定它适用' }
  }

  // 4) paths / targets / modules 任一命中 → applies
  if (paths.length > 0 && targetPath.length > 0) {
    for (const p of paths) {
      if (pathMatches(targetPath, p)) {
        return { state: 'applies', matchedBy: `paths:${p}`, reason: `当前路径 ${targetPath} 落在适用模式「${p}」内` }
      }
    }
  }
  if (targets.length > 0 && targetModule.length > 0 && targets.includes(targetModule)) {
    return { state: 'applies', matchedBy: `targets:${targetModule}`, reason: `当前对象「${targetModule}」在适用清单内` }
  }
  if (modules.length > 0 && targetModule.length > 0 && modules.includes(targetModule)) {
    return { state: 'applies', matchedBy: `modules:${targetModule}`, reason: `当前模块「${targetModule}」在适用模块内` }
  }
  if (versions.length > 0 && targetVersion.length > 0 && versions.includes(targetVersion)) {
    return { state: 'applies', matchedBy: `versions:${targetVersion}`, reason: `当前版本「${targetVersion}」在适用版本内` }
  }
  if (project.length > 0 && targetProject === project && paths.length === 0 && targets.length === 0 && modules.length === 0 && versions.length === 0) {
    return { state: 'applies', matchedBy: 'project', reason: `当前对象属于登记限定的项目「${project}」` }
  }

  // 5) 有范围、但当前对象没落进去 → out_of_scope（有路径就说清哪个路径没中）
  const why = []
  if (paths.length > 0) why.push(`路径 ${targetPath || '（缺）'} 不在适用模式 [${paths.join(', ')}] 内`)
  if (targets.length > 0) why.push(`对象「${targetModule || '（缺）'}」不在适用清单 [${targets.join(', ')}] 内`)
  if (versions.length > 0) why.push(`版本「${targetVersion || '（缺）'}」不在适用版本 [${versions.join(', ')}] 内`)
  return { state: 'out_of_scope', matchedBy: '', reason: `登记声明了适用范围，但当前对象不在其中：${why.join('；') || '无具体匹配项'}` }
}

/** 只有 `applies` 才代表「这条登记适用于当前对象」。 */
export function scopeApplies(verdict) {
  return verdict?.state === 'applies'
}
