/**
 * P0「业务语义来源」候选层（来源 D：调用链候选）。
 *
 * 背景：画布缺业务动作，是因为动作名只由人写的 `target_arch.business_flows` 产生；
 * L2 只做模块归类，L3 只在调用方给了入口时才跑。这一层不猜业务词，也不调模型，
 * 只把知识图谱里**已经存在**的符号、文件、行号、docstring 聚合成「业务动作候选」：
 *
 *   1. `coderef_query stats` —— 图谱不在就诚实返回空（不是"没有业务动作"的结论）；
 *   2. `coderef_query search` + 入口名启发式（main/run/start…）找入口符号；
 *   3. `coderef_query relations` 按**精确节点 id** 沿 CALLS 边做有界 BFS，
 *      得到入口下游的真实调用链（`node_id` 精确匹配，避开 `call_graph` 的裸名歧义）。
 *
 * 每条候选都带 anchor（`相对文件#L行号`）与 docstring 摘要；没有行号的节点
 * （模块/类）不进候选，只计数。返回值只含真实数据，失败不抛给调用方。
 *
 * 纪律：
 *   - 候选**不写** `target_arch`，不标 declared / 确证；
 *   - 同一份图谱两次遍历必须给出同一份候选（全部排序、无墙钟、无随机）；
 *   - 空结果必须带原因（`notes` / `reason`），不能画一张空图了事。
 */
import { isAbsolute, relative, resolve } from 'node:path'

/** 入口名启发式：与 `core/arch_insight.py` 的 _ENTRY_HINTS 同口径。 */
export const ENTRY_HINTS = Object.freeze(['main', 'run', 'start', 'entry', 'cli', 'app', 'serve', 'launch'])

/** 最多展开几个入口（其余只计数）。 */
export const MAX_ENTRIES = 4
/** 最多产出多少条候选。 */
export const MAX_CANDIDATES = 24
/** 单次收集最多打几次内核（含 stats/search/relations）。 */
export const MAX_KERNEL_CALLS = 16
/** 调用链默认深度（入口算第 0 层）。 */
export const DEFAULT_DEPTH = 2
/** 每次 search 取多少条。 */
export const SEARCH_LIMIT = 20

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0
const toCount = value => (Number.isFinite(Number(value)) ? Number(value) : 0)

/** 只认函数/方法：模块/类没有"动作"语义，也没有函数行号锚点。 */
const ACTION_TYPES = new Set(['function', 'method'])

/** 测试文件里的 `main` 不是业务入口，先排除（并在 notes 里报数）。 */
const TEST_SEGMENTS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'testing', 'fixtures'])

/**
 * 路径是否像测试代码。
 * @param {string} file
 */
function isTestFile(file) {
  const norm = String(file).replaceAll('\\', '/')
  const base = norm.slice(norm.lastIndexOf('/') + 1).toLowerCase()
  if (/^(test_|_test\.|test\.|.*[._-]spec\.[a-z]+$)/.test(base)) return true
  return norm.toLowerCase().split('/').some(segment => TEST_SEGMENTS.has(segment))
}

/**
 * 文件路径归一化：绝对路径落在项目根内时转相对路径；否则保留原样（仍是真实路径）。
 * @param {string} file
 * @param {string} root 已解析的项目根
 */
function relFile(file, root) {
  const norm = String(file ?? '').replaceAll('\\', '/')
  if (norm.length === 0) return ''
  if (!isAbsolute(norm)) return norm.replace(/^\.\//, '')
  const rel = relative(root, norm).replaceAll('\\', '/')
  return rel.length === 0 || rel.startsWith('../') || rel === '..' ? norm : rel
}

/** 相对文件 → 模块名（去扩展名，与 business_semantics 的 module 口径一致）。 */
function moduleOf(rel) {
  return String(rel).replace(/\.[^./]+$/, '')
}

/** docstring 摘要：压空白、截断；没有就空串（不编）。 */
function docExcerpt(doc, limit = 80) {
  const text = typeof doc === 'string' ? doc.replace(/\s+/g, ' ').trim() : ''
  if (text.length === 0) return ''
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/**
 * 入口名与提示词的匹配档位：精确 0 / 前缀 1 / 后缀 2；不像入口返回 null。
 * 用分隔符边界，避免 `domain` 命中 `main`、`runtime` 命中 `run`。
 * @param {string} name
 * @param {string} hint
 */
function entryRank(name, hint) {
  const symbol = String(name ?? '').split('.').pop().toLowerCase()
  if (symbol.length === 0) return null
  if (symbol === hint) return 0
  if (new RegExp(`^${hint}[._-]`).test(symbol)) return 1
  if (new RegExp(`[._-]${hint}$`).test(symbol)) return 2
  return null
}

/** 排序键：真实文件 + 行号 + 符号名 + id，保证同一图谱同一顺序。 */
function stableNodeKey(node) {
  return [
    relSortFile(node?.file_path),
    toCount(node?.start_line),
    String(node?.name ?? ''),
    String(node?.id ?? ''),
  ]
}

function relSortFile(file) {
  return String(file ?? '').replaceAll('\\', '/')
}

/** 两个排序键比较。 */
function compareKeys(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (typeof left === 'number' && typeof right === 'number') {
      if (left !== right) return left - right
    } else {
      const order = String(left).localeCompare(String(right))
      if (order !== 0) return order
    }
  }
  return 0
}

/**
 * 把一个图谱节点翻成候选；没有可点击锚点就返回 null（候选必须 100% 有锚点）。
 * @param {any} node
 * @param {{ root: string, entry: string, depth: number, order: number }} meta
 */
function toCandidate(node, meta) {
  if (!isObject(node) || !ACTION_TYPES.has(node.type)) return null
  const file = relFile(node.file_path, meta.root)
  const line = toCount(node.start_line)
  if (file.length === 0 || line <= 0) return null
  const module = moduleOf(file)
  return {
    id: `candidate:${String(node.id)}`,
    nodeId: String(node.id),
    symbol: String(node.name ?? ''),
    action: String(node.name ?? ''),
    module,
    anchor: `${file}#L${line}`,
    file,
    line,
    doc: docExcerpt(node?.props?.doc),
    entry: meta.entry,
    depth: meta.depth,
    order: meta.order,
  }
}

/**
 * 收集业务动作候选。
 *
 * @param {object} options
 * @param {string} options.projectRoot
 * @param {{ call: Function, available?: boolean } | null} options.backend 内核桥
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxEntries]
 * @param {number} [options.maxCandidates]
 * @param {number} [options.maxCalls]
 * @param {number} [options.depth]
 * @returns {Promise<{
 *   ok: boolean, reason?: string, source: 'kg-call-graph',
 *   entries: any[], candidates: any[], stats: any, notes: string[],
 * }>}
 */
export async function collectCandidates({
  projectRoot,
  backend,
  timeoutMs = 60_000,
  maxEntries = MAX_ENTRIES,
  maxCandidates = MAX_CANDIDATES,
  maxCalls = MAX_KERNEL_CALLS,
  depth = DEFAULT_DEPTH,
} = {}) {
  const root = typeof projectRoot === 'string' && projectRoot.length > 0 ? resolve(projectRoot) : ''
  const budget = { calls: 0, limit: Math.max(1, Math.trunc(toCount(maxCalls) || MAX_KERNEL_CALLS)) }
  const notes = []
  const empty = (reason, extra = {}) => ({
    ok: false,
    reason,
    source: 'kg-call-graph',
    entries: [],
    candidates: [],
    stats: { graph: null, searched: 0, entryHits: 0, entries: 0, candidates: 0, anchored: 0, skipped: 0, skippedTests: 0, calls: budget.calls },
    notes,
    ...extra,
  })

  if (root.length === 0) return empty('项目根缺失：没有知识图谱可查，业务动作候选为空')
  if (backend === null || backend === undefined || typeof backend.call !== 'function' || backend.available === false) {
    return empty('内核不可用：查不了知识图谱，业务动作候选为空（不是「没有业务动作」的结论）')
  }

  const call = async (args) => {
    if (budget.calls >= budget.limit) return { error: '本次候选收集达到内核调用上限，后续查询已跳过' }
    budget.calls += 1
    return backend.call('coderef_query', { project_path: root, ...args }, { timeoutMs })
  }

  // ── 1. 图谱是否存在：不存在就诚实返回空 ────────────────────────────────
  let stats
  try {
    stats = await call({ query_type: 'stats' })
  } catch (error) {
    return empty(`知识图谱查询失败：${String(error?.message ?? error)}`)
  }
  if (!isObject(stats) || stats.error || stats.status === 'error') {
    const reason = String(stats?.error ?? stats?.message ?? '内核没有返回图谱统计')
    return empty(`知识图谱不可用：${reason}`)
  }
  if (!(toCount(stats.node_count) > 0)) {
    return empty('知识图谱是空的（0 个节点）：没有符号可当业务动作候选')
  }
  const graph = {
    nodes: toCount(stats.node_count),
    edges: toCount(stats.edge_count),
    calls: toCount(stats.calls ?? stats.edge_types?.CALLS),
  }

  // ── 2. 入口发现：名称启发式，只在函数/方法里挑 ─────────────────────────
  const hits = new Map()
  let skippedTests = 0
  let searched = 0
  for (const hint of ENTRY_HINTS) {
    if (budget.calls >= budget.limit) break
    let result
    try {
      result = await call({ query_type: 'search', keyword: hint, limit: SEARCH_LIMIT })
    } catch (error) {
      notes.push(`入口搜索「${hint}」失败：${String(error?.message ?? error)}`)
      continue
    }
    searched += 1
    if (!isObject(result) || result.error || result.status === 'error') {
      notes.push(`入口搜索「${hint}」没有可用结果：${String(result?.error ?? result?.message ?? '未知原因')}`)
      continue
    }
    for (const node of Array.isArray(result.nodes) ? result.nodes : []) {
      if (!isObject(node) || !ACTION_TYPES.has(node.type)) continue
      if (!nonEmpty(node.file_path) || !(toCount(node.start_line) > 0)) continue
      // 只按「相对项目根」的路径判断测试目录：项目本身位于 tests/ 下时不能整份被过滤掉。
      if (isTestFile(relFile(node.file_path, root))) {
        skippedTests += 1
        continue
      }
      const rank = entryRank(node.name, hint)
      if (rank === null) continue
      const key = String(node.id)
      const previous = hits.get(key)
      if (previous === undefined || rank < previous.rank) {
        hits.set(key, { node, rank, hint })
      }
    }
  }

  const orderedHits = [...hits.values()]
    .sort((a, b) => (a.rank - b.rank) || compareKeys(stableNodeKey(a.node), stableNodeKey(b.node)))
  const selected = orderedHits.slice(0, Math.max(1, Math.trunc(toCount(maxEntries) || MAX_ENTRIES)))
  if (orderedHits.length > selected.length) {
    notes.push(`入口候选 ${orderedHits.length} 个，只展开前 ${selected.length} 个（其余不画，避免把整张图摊平）。`)
  }

  const entries = []
  if (selected.length === 0) {
    const reason = '图谱里没有找到名称像入口（main/run/start/entry/cli/app/serve/launch）的函数或方法'
    notes.push(`${reason}：业务动作候选为空；这只说明没找到入口，不等于项目没有业务动作。`)
    return {
      ok: true,
      reason,
      source: 'kg-call-graph',
      entries,
      candidates: [],
      stats: {
        graph, searched, entryHits: 0, entries: 0, candidates: 0, anchored: 0,
        skipped: 0, skippedTests, calls: budget.calls,
      },
      notes,
    }
  }

  // ── 3. 沿 CALLS 边有界 BFS：一次 relations 拿一层邻接，精确节点 id ─────
  const maxDepth = Math.max(0, Math.trunc(toCount(depth) || DEFAULT_DEPTH))
  const candidates = []
  const seen = new Set()
  let skipped = 0
  let truncated = false

  const addCandidate = (node, entry, level, order) => {
    const candidate = toCandidate(node, { root, entry, depth: level, order })
    if (candidate === null) {
      skipped += 1
      return null
    }
    candidates.push(candidate)
    seen.add(String(node.id))
    return candidate
  }

  for (const hit of selected) {
    const entryNode = hit.node
    const entryCandidate = toCandidate(entryNode, { root, entry: String(entryNode.name ?? ''), depth: 0, order: 1 })
    if (entryCandidate === null) {
      skipped += 1
      continue
    }
    if (!seen.has(entryCandidate.nodeId)) {
      candidates.push(entryCandidate)
      seen.add(entryCandidate.nodeId)
    }
    const entryInfo = {
      id: String(entryNode.id),
      name: String(entryNode.name ?? ''),
      module: entryCandidate.module,
      anchor: entryCandidate.anchor,
      doc: entryCandidate.doc,
      chain: 1,
    }
    entries.push(entryInfo)

    if (maxDepth === 0 || candidates.length >= maxCandidates) continue
    let frontier = [{ id: String(entryNode.id), level: 0 }]
    while (frontier.length > 0 && budget.calls < budget.limit && candidates.length < maxCandidates) {
      const next = []
      for (const item of frontier) {
        if (item.level >= maxDepth) continue
        let rel
        try {
          rel = await call({ query_type: 'relations', node_id: item.id })
        } catch (error) {
          notes.push(`调用链展开失败（${item.id}）：${String(error?.message ?? error)}`)
          continue
        }
        if (!isObject(rel) || rel.error || rel.status === 'error') continue
        const nodesById = new Map()
        for (const node of Array.isArray(rel.nodes) ? rel.nodes : []) {
          if (isObject(node) && nonEmpty(node.id)) nodesById.set(String(node.id), node)
        }
        const callees = []
        for (const edge of Array.isArray(rel.edges) ? rel.edges : []) {
          if (!isObject(edge) || edge.type !== 'CALLS') continue
          if (String(edge.source) !== item.id) continue
          const targetId = String(edge.target ?? '')
          if (targetId.length === 0 || targetId === item.id) continue
          const node = nodesById.get(targetId)
          if (!isObject(node)) continue
          callees.push(node)
        }
        callees.sort((a, b) => compareKeys(stableNodeKey(a), stableNodeKey(b)))
        for (const node of callees) {
          const nodeId = String(node.id)
          if (seen.has(nodeId)) continue
          if (candidates.length >= maxCandidates) { truncated = true; break }
          const candidate = addCandidate(node, entryInfo.name, item.level + 1, candidates.length + 1)
          if (candidate !== null) {
            entryInfo.chain += 1
            next.push({ id: nodeId, level: item.level + 1 })
          }
        }
        if (truncated) break
      }
      if (truncated) break
      frontier = next
    }
    if (budget.calls >= budget.limit) { truncated = true }
  }

  if (truncated) {
    notes.push(`候选已按上限截断（最多 ${maxCandidates} 条 / ${budget.limit} 次内核查询）：画出的都是真实符号，没画的不代表不存在。`)
  }
  if (skipped > 0) {
    notes.push(`有 ${skipped} 个下游节点没有文件行号（模块/类等），不能当动作候选，已跳过并计数。`)
  }
  if (skippedTests > 0) {
    notes.push(`入口搜索跳过了 ${skippedTests} 个测试文件符号（测试里的 main/run 不是业务入口）。`)
  }
  if (candidates.length === 0) {
    notes.push('入口存在，但下游没有带文件行号的函数/方法：业务动作候选为空（不编造动作名）。')
  }
  if (candidates.length > 0) {
    notes.push(`业务动作候选来自知识图谱 CALLS 边（${entries.length} 个入口，深度 ≤ ${maxDepth}）：`
      + '全部是代码符号，不是业务方确认的动作名，也没有写入 target_arch。')
  }

  const anchored = candidates.filter(candidate => nonEmpty(candidate.anchor) && candidate.line > 0).length
  return {
    ok: true,
    ...(candidates.length === 0 ? { reason: '入口存在，但下游没有带文件行号的函数/方法（不编造动作名）' } : {}),
    source: 'kg-call-graph',
    entries,
    candidates,
    stats: {
      graph,
      searched,
      entryHits: orderedHits.length,
      entries: entries.length,
      candidates: candidates.length,
      anchored,
      skipped,
      skippedTests,
      calls: budget.calls,
      depth: maxDepth,
      truncated,
    },
    notes,
  }
}
