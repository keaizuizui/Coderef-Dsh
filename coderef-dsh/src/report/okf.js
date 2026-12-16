/**
 * OKF（Open Knowledge Format）导出：**出口格式，不是内部主存储**。
 *
 * 判断依据（调研 ⑧）：OKF 的边是「无类型 markdown 链接」，表达不了 CodeRef 需要的
 * 符号级关系与行号；而它擅长的是「任何 agent 都能读、git 能 diff、十年后还能打开」。
 * 所以这里只做一件事：把内部已经确定的事实**导出成一份快照**，内部真源不动。
 *
 * 采用的四条规范（v0.3）：
 *   1. **路径即 ID**：concept id = 相对路径去掉 `.md`，不引入自增 ID；
 *   2. **三族元数据**：溯源 `sources[]`、信任 `generated{by,at}` / `verified[]`、
 *      生命周期 `status` / `stale_after` / `superseded_by`；
 *   3. **记录信号而非打分**：写 `last_modified` / `usage_count`，不写 `credibility: 0.87`
 *      （打分不可移植且会过期）；
 *   4. **宽松消费**：未知 type、坏链、缺 index 都不让整体不可用；质量靠 `lintBundle`
 *      单独报，不阻断导出。
 *
 * 私有字段一律走 `x-coderef-*` 命名空间，不污染标准字段。
 *
 * 只用 `node:` 内置。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize } from 'node:path'

/** 允许导出的概念类型（与内部对象一一对应）。 */
export const OKF_TYPES = Object.freeze(['Module', 'Rule', 'Finding', 'Architecture', 'Report', 'Intent'])

/** 生命周期三态（OKF 标准字段，与梦的五态不同层，不混用）。 */
export const OKF_STATUS = Object.freeze(['draft', 'stable', 'deprecated'])

/** 保留文件名：任何层级都不得当概念用。 */
export const RESERVED_FILES = Object.freeze(['index.md', 'log.md'])

/**
 * 概念 id 合法性：包内相对路径、不越界、不以保留名开头。
 * @param {string} id
 * @returns {{ ok: boolean, reason?: string }}
 */
export function validateConceptId(id) {
  if (typeof id !== 'string' || id.trim().length === 0) return { ok: false, reason: 'id 必须是非空字符串' }
  if (id.includes('\\') || isAbsolute(id) || id.split('/').includes('..')) {
    return { ok: false, reason: `id 必须是包内相对路径且不得越界：${id}` }
  }
  if (RESERVED_FILES.includes(`${id}.md`)) return { ok: false, reason: `${id} 是保留文件名` }
  if (!/^[\w./-]+$/u.test(id)) return { ok: false, reason: `id 含不允许的字符：${id}` }
  return { ok: true }
}

/**
 * YAML 标量：能裸写就裸写，含特殊字符就双引号转义。
 * @param {unknown} value
 * @returns {string}
 */
function yamlScalar(value) {
  const text = String(value ?? '')
  if (/^[\w./-]+$/u.test(text) && !/^(true|false|null|yes|no|\d+)$/iu.test(text)) return text
  // ISO 时间裸写：OKF 的 generated.at / stale_after 读起来更像时间，而不是字符串。
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/u.test(text)) return text
  return JSON.stringify(text)
}

/**
 * 一条概念 → markdown 文件内容。
 *
 * @param {{
 *   id: string, type: string, title: string, body?: string,
 *   status?: string, sources?: Array<{ resource: string, title?: string, last_modified?: string }>,
 *   staleAfter?: string, supersededBy?: string, verified?: Array<{ by: string, at: string }>,
 *   tags?: string[], links?: Array<{ to: string, label?: string }>, extra?: Record<string, unknown>,
 * }} concept
 * @param {{ generatedBy: string, at: string }} meta
 * @returns {string}
 */
export function renderConcept(concept, meta) {
  const status = OKF_STATUS.includes(concept.status) ? concept.status : 'draft'
  const frontmatter = ['---', `type: ${yamlScalar(concept.type)}`, `title: ${yamlScalar(concept.title)}`, `status: ${status}`]
  frontmatter.push('generated:', `  by: ${yamlScalar(meta.generatedBy)}`, `  at: ${yamlScalar(meta.at)}`)

  const sources = Array.isArray(concept.sources) ? concept.sources : []
  if (sources.length > 0) {
    frontmatter.push('sources:')
    for (const source of sources) {
      frontmatter.push(`  - resource: ${yamlScalar(source.resource)}`)
      if (typeof source.title === 'string' && source.title.length > 0) frontmatter.push(`    title: ${yamlScalar(source.title)}`)
      if (typeof source.last_modified === 'string' && source.last_modified.length > 0) {
        frontmatter.push(`    last_modified: ${yamlScalar(source.last_modified)}`)
      }
    }
  }

  const verified = Array.isArray(concept.verified) ? concept.verified : []
  if (verified.length > 0) {
    frontmatter.push('verified:')
    for (const entry of verified) {
      frontmatter.push(`  - by: ${yamlScalar(entry.by)}`, `    at: ${yamlScalar(entry.at)}`)
    }
  }

  if (typeof concept.staleAfter === 'string' && concept.staleAfter.length > 0) {
    frontmatter.push(`stale_after: ${yamlScalar(concept.staleAfter)}`)
  }
  if (typeof concept.supersededBy === 'string' && concept.supersededBy.length > 0) {
    frontmatter.push(`superseded_by: ${yamlScalar(concept.supersededBy)}`)
  }
  if (Array.isArray(concept.tags) && concept.tags.length > 0) {
    frontmatter.push(`tags: [${concept.tags.map(yamlScalar).join(', ')}]`)
  }
  // 私有字段走 x- 命名空间：未知键必须保留，推荐 x-<producer>。
  for (const [key, value] of Object.entries(concept.extra ?? {})) {
    if (!key.startsWith('x-coderef-')) continue
    frontmatter.push(`${key}: ${yamlScalar(value)}`)
  }
  frontmatter.push('---')

  const lines = [frontmatter.join('\n'), '']
  if (typeof concept.body === 'string' && concept.body.trim().length > 0) lines.push(concept.body.trim(), '')
  const links = Array.isArray(concept.links) ? concept.links : []
  if (links.length > 0) {
    lines.push('## 关联', '')
    for (const link of links) {
      const label = typeof link.label === 'string' && link.label.length > 0 ? link.label : link.to
      lines.push(`- [${label}](./${link.to}.md)`)
    }
    lines.push('')
  }
  return `${lines.join('\n').replace(/\n{3,}$/u, '\n')}`.replace(/\s+$/u, '') + '\n'
}

/**
 * 构建整个 bundle（纯函数，不碰磁盘）。
 *
 * @param {{
 *   concepts: Array<any>,
 *   generatedBy?: string,
 *   at?: string,
 *   bundle?: { title?: string, description?: string },
 *   log?: Array<{ at: string, note: string }>,
 * }} input
 * @returns {{ ok: boolean, files: Array<{ path: string, content: string }>, rejected: Array<{ id: string, reason: string }> }}
 */
export function buildOkfBundle({ concepts, generatedBy = 'coderef-dsh', at = '1970-01-01T00:00:00.000Z', bundle = {}, log = [] } = {}) {
  /** @type {Array<{ id: string, reason: string }>} */
  const rejected = []
  /** @type {Array<{ path: string, content: string }>} */
  const files = []
  const seen = new Set()
  const metas = { generatedBy, at }

  for (const concept of Array.isArray(concepts) ? concepts : []) {
    const checked = validateConceptId(concept?.id)
    if (!checked.ok) {
      rejected.push({ id: String(concept?.id ?? ''), reason: checked.reason ?? 'id 不合法' })
      continue
    }
    if (seen.has(concept.id)) {
      rejected.push({ id: concept.id, reason: '概念 id 重复' })
      continue
    }
    // `type` 是 OKF 的唯一硬要求：没有 type 的文件不算概念（消费者跳过）。
    if (typeof concept.type !== 'string' || concept.type.length === 0) {
      rejected.push({ id: concept.id, reason: '缺 type（OKF 要求 type 非空）' })
      continue
    }
    seen.add(concept.id)
    files.push({ path: `${concept.id}.md`, content: renderConcept(concept, metas) })
  }

  // index.md：目录清单 + bundle 元数据（当前态）；log.md：追加式变更史。
  const index = [
    '---',
    'type: Bundle',
    `title: ${yamlScalar(bundle.title ?? 'CodeRef 知识快照')}`,
    `generated:`,
    `  by: ${yamlScalar(generatedBy)}`,
    `  at: ${yamlScalar(at)}`,
    '---',
    '',
    bundle.description ?? '由 CodeRef 导出的只读知识快照；内部真源在 SQLite 与内核，不在此目录。',
    '',
    '## 概念',
    '',
    ...[...seen].sort().map(id => `- [${id}](./${id}.md)`),
    '',
  ].join('\n')
  files.unshift({ path: 'index.md', content: index })

  const logLines = ['---', 'type: Log', 'title: 变更史', `generated:`, `  by: ${yamlScalar(generatedBy)}`, `  at: ${yamlScalar(at)}`, '---', '']
  const entries = (Array.isArray(log) ? log : []).slice().sort((a, b) => String(b.at).localeCompare(String(a.at)))
  if (entries.length === 0) logLines.push('（尚无导出记录）')
  for (const entry of entries) logLines.push(`- ${entry.at}：${entry.note}`)
  logLines.push('')
  files.push({ path: 'log.md', content: logLines.join('\n') })

  return { ok: rejected.length === 0, files, rejected }
}

/**
 * 宽松校验：坏链、缺 type、重复 id、孤立概念都只报告，不让 bundle 不可用。
 *
 * @param {Array<{ path: string, content: string }>} files
 * @returns {{ ok: boolean, concepts: number, brokenLinks: string[], missingType: string[], orphans: string[], duplicates: string[] }}
 */
export function lintBundle(files) {
  const list = Array.isArray(files) ? files : []
  const conceptPaths = new Set(
    list.filter(file => file.path.endsWith('.md') && !RESERVED_FILES.includes(file.path)).map(file => file.path),
  )
  const brokenLinks = []
  const missingType = []
  const linked = new Set()
  const ids = new Map()

  for (const file of list) {
    if (!file.path.endsWith('.md')) continue
    const typeMatch = /^---\n([\s\S]*?)\n---/u.exec(file.content)
    const hasType = typeMatch !== null && /^type:\s*\S+/mu.test(typeMatch[1])
    if (!hasType && !RESERVED_FILES.includes(file.path)) missingType.push(file.path)
    if (!RESERVED_FILES.includes(file.path)) {
      const id = file.path.replace(/\.md$/u, '')
      ids.set(id, (ids.get(id) ?? 0) + 1)
    }
    for (const match of file.content.matchAll(/\]\(\.\/([^)#]+?)\.md(?:#[^)]*)?\)/gu)) {
      const target = `${match[1]}.md`
      linked.add(target)
      if (!conceptPaths.has(target)) brokenLinks.push(`${file.path} → ${target}`)
    }
  }

  const duplicates = [...ids.entries()].filter(([, count]) => count > 1).map(([id]) => id)
  const orphans = [...conceptPaths].filter(path => !linked.has(path) && path !== 'index.md')

  return {
    ok: brokenLinks.length === 0 && missingType.length === 0 && duplicates.length === 0,
    concepts: conceptPaths.size,
    brokenLinks,
    missingType,
    orphans,
    duplicates,
  }
}

/**
 * 写 bundle（只写导出目录，不写内部存储）。
 *
 * @param {{ files: Array<{ path: string, content: string }>, outDir: string }} input
 * @returns {{ ok: boolean, written: number, outDir: string, reason?: string }}
 */
export function writeOkfBundle({ files, outDir } = {}) {
  if (typeof outDir !== 'string' || outDir.length === 0) return { ok: false, written: 0, outDir: '', reason: '缺少导出目录' }
  const base = normalize(outDir)
  let written = 0
  try {
    for (const file of Array.isArray(files) ? files : []) {
      const target = join(base, ...String(file.path).split('/'))
      const dir = dirname(target)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      writeFileSync(target, file.content, 'utf8')
      written += 1
    }
  } catch (error) {
    return { ok: false, written, outDir: base, reason: `导出写入失败：${String(error?.message ?? error)}` }
  }
  return { ok: true, written, outDir: base }
}
