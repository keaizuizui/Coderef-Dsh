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
import { readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

/** 入口名启发式：与 `core/arch_insight.py` 的 _ENTRY_HINTS 同口径。 */
export const ENTRY_HINTS = Object.freeze(['main', 'run', 'start', 'entry', 'cli', 'app', 'serve', 'launch'])

/**
 * 入口来源分类（按发现方式）。候选卡仍全部「待确认」，这里只用于分散入口，
 * 不改变“不是业务口径”的定位。
 */
export const ENTRY_SOURCES = Object.freeze(['name', 'route', 'command', 'decorator', 'export'])

/** 图谱 props 里的注册信号：搜索关键词 → 读取的 props 字段。 */
const SIGNAL_KEYWORDS = Object.freeze(['registrations', 'decorators', 'exported'])

/** 装饰器文本 → 注册类型（路由 / 命令 / 控制器）。 */
const ROUTE_DECORATOR = /(^|[.@])(route|router|get|post|put|patch|delete|head|options|all|use|websocket|api_route)(\b|[.(])/i
const COMMAND_DECORATOR = /(^|[.@])(command|group|action|cli)(\b|[.(])/i
const CONTROLLER_DECORATOR = /(^|[.@])(controller|resource|blueprint|injectable|component|middleware)(\b|[.(])/i

/** 最多展开几个入口（其余只计数）。 */
export const MAX_ENTRIES = 6
/** 同一模块最多先占几个入口；不够时第二轮再放宽，避免画布被一个脚本占满。 */
const MAX_ENTRIES_PER_MODULE = 2
/** 最多产出多少条候选。 */
export const MAX_CANDIDATES = 24
/** 单个入口最多贡献多少条候选；避免一个 main 把整张候选板占满。 */
export const MAX_CANDIDATES_PER_ENTRY = 6
/** 单次收集最多打几次内核（含 stats/search/relations）。 */
export const MAX_KERNEL_CALLS = 28
/** 调用链默认深度（入口算第 0 层）。 */
export const DEFAULT_DEPTH = 2
/** 每次 search 取多少条。 */
export const SEARCH_LIMIT = 20
/** 注册信号搜索取多少条（props 命中比名字命中更宽）。 */
export const SIGNAL_SEARCH_LIMIT = 1000

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0
const toCount = value => (Number.isFinite(Number(value)) ? Number(value) : 0)

/**
 * 内核把超大 JSON 结果落盘时只返回 { note, file_path, chars }。
 * 图谱查询（尤其 props 命中）可能超过 10KB 阈值；候选层直接读回同一台机器上的
 * 结果文件，避免把「结果太大」误当成「没有入口」。读不到就按原响应处理。
 * @param {any} result
 */
function hydrateResult(result) {
  if (!isObject(result) || Array.isArray(result.nodes)) return result
  const file = result.file_path
  if (!nonEmpty(file)) return result
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return isObject(parsed) ? parsed : result
  } catch {
    return result
  }
}

/** 只认函数/方法：模块/类没有"动作"语义，也没有函数行号锚点。 */
const ACTION_TYPES = new Set(['function', 'method'])

/** 测试/示例文件里的入口不是业务入口，先排除（并在 notes 里报数）。 */
const TEST_SEGMENTS = new Set([
  'test', 'tests', '__tests__', 'spec', 'specs', 'testing', 'fixtures',
  'example', 'examples', 'bench', 'benchmark', 'benchmarks',
])

/**
 * 路径是否像测试代码。
 * @param {string} file
 */
function isTestFile(file) {
  const norm = String(file).replaceAll('\\', '/')
  const base = norm.slice(norm.lastIndexOf('/') + 1).toLowerCase()
  if (/^(test_|_test\.|test\.|.*[._-]spec\.[a-z]+$|bench_|bench\.|.*[._-]bench\.[a-z]+$)/.test(base)) return true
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

/** 来源优先级：名字启发式最可信，其余注册信号依次排后。 */
const SOURCE_ORDER = Object.freeze({ name: 0, route: 1, command: 2, decorator: 3, export: 4 })

const asStringList = value => (
  Array.isArray(value)
    ? value.filter(item => nonEmpty(item)).map(item => String(item))
    : (nonEmpty(value) ? [String(value)] : [])
)

/**
 * 从图谱节点 props 判断入口来源；只读内核已写入的事实，不猜。
 * 优先级：路由注册 > 命令注册 > 控制器装饰器 > 导出 API。
 * @param {any} node
 * @returns {'route'|'command'|'decorator'|'export'|''}
 */
export function entrySourceOf(node) {
  const props = isObject(node?.props) ? node.props : {}
  const registrations = asStringList(props.registrations)
  if (registrations.some(item => /^route/i.test(item))) return 'route'
  if (registrations.some(item => /^command/i.test(item))) return 'command'
  const decorators = asStringList(props.decorators)
  if (decorators.some(text => ROUTE_DECORATOR.test(text))) return 'route'
  if (decorators.some(text => COMMAND_DECORATOR.test(text))) return 'command'
  if (decorators.some(text => CONTROLLER_DECORATOR.test(text))) return 'decorator'
  if (props.exported === true) return 'export'
  return ''
}

/**
 * 选入口：先保证同一模块不超过 MAX_ENTRIES_PER_MODULE 个，再按剩余名额放宽。
 * 第二轮只为“模块太少”时仍能填满，不改变入口本身的确定性顺序。
 * @param {Array<{ node: any }>} ordered
 * @param {number} max
 * @param {string} root
 */
function pickEntries(ordered, max, root) {
  const picked = new Set()
  const perModule = new Map()
  const out = []
  for (const hit of ordered) {
    if (out.length >= max) break
    const module = moduleOf(relFile(hit.node?.file_path, root))
    const used = perModule.get(module) ?? 0
    if (used >= MAX_ENTRIES_PER_MODULE) continue
    perModule.set(module, used + 1)
    out.push(hit)
    picked.add(hit)
  }
  if (out.length < max) {
    for (const hit of ordered) {
      if (out.length >= max) break
      if (picked.has(hit)) continue
      out.push(hit)
    }
  }
  return out
}


/**
 * 把一个图谱节点翻成候选；没有可点击锚点就返回 null（候选必须 100% 有锚点）。
 * @param {any} node
 * @param {{ root: string, entry: string, depth: number, order: number, source?: string }} meta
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
    entrySource: meta.source ?? 'name',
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

  // ── 2. 入口发现：名称启发式 + 注册信号，只在函数/方法里挑 ───────────────
  // 名称启发式（main/run/...）继续保留；另外从图谱 props 里读内核写入的
  // 路由注册、命令注册、装饰器注册、导出 API 标记，避免入口只集中在少数
  // 叫 main/run 的脚本上。
  const hits = new Map()
  let skippedTests = 0
  let searched = 0
  const considerHit = (node, rank, hint, source) => {
    const key = String(node.id)
    const previous = hits.get(key)
    if (previous === undefined || rank < previous.rank) {
      hits.set(key, { node, rank, hint, source })
    }
  }
  const acceptableNode = node => {
    if (!isObject(node) || !ACTION_TYPES.has(node.type)) return false
    if (!nonEmpty(node.file_path) || !(toCount(node.start_line) > 0)) return false
    // 只按「相对项目根」的路径判断测试目录：项目本身位于 tests/ 下时不能整份被过滤掉。
    if (isTestFile(relFile(node.file_path, root))) {
      skippedTests += 1
      return false
    }
    return true
  }

  for (const hint of ENTRY_HINTS) {
    if (budget.calls >= budget.limit) break
    let result
    try {
      result = hydrateResult(await call({ query_type: 'search', keyword: hint, limit: SEARCH_LIMIT }))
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
      if (!acceptableNode(node)) continue
      const rank = entryRank(node.name, hint)
      if (rank === null) continue
      considerHit(node, rank, hint, entrySourceOf(node) || 'name')
    }
  }

  // 注册信号：props 里带 registrations / decorators / exported 的节点。
  // 关键词只用来把候选捞出来，具体来源由 entrySourceOf 按 props 事实判定。
  for (const keyword of SIGNAL_KEYWORDS) {
    if (budget.calls >= budget.limit) break
    let result
    try {
      result = hydrateResult(await call({
        query_type: 'search', keyword, limit: SIGNAL_SEARCH_LIMIT,
      }))
    } catch (error) {
      notes.push(`注册信号搜索「${keyword}」失败：${String(error?.message ?? error)}`)
      continue
    }
    searched += 1
    if (!isObject(result) || result.error || result.status === 'error') continue
    for (const node of Array.isArray(result.nodes) ? result.nodes : []) {
      if (!acceptableNode(node)) continue
      const source = entrySourceOf(node)
      if (source.length === 0) continue
      considerHit(node, 10 + SOURCE_ORDER[source], keyword, source)
    }
  }

  const orderedHits = [...hits.values()]
    .sort((a, b) => (a.rank - b.rank) || compareKeys(stableNodeKey(a.node), stableNodeKey(b.node)))
  const selected = pickEntries(
    orderedHits,
    Math.max(1, Math.trunc(toCount(maxEntries) || MAX_ENTRIES)),
    root,
  )
  if (orderedHits.length > selected.length) {
    notes.push(`入口候选 ${orderedHits.length} 个，只展开前 ${selected.length} 个（其余不画，避免把整张图摊平）。`)
  }

  const entries = []
  if (selected.length === 0) {
    const reason = '图谱里没有找到入口（名称像 main/run/start，或带路由/命令/装饰器/导出标记）的函数或方法'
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
        entrySources: {},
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
  let cappedEntries = 0

  const addCandidate = (node, entry, level, order, source) => {
    const candidate = toCandidate(node, { root, entry, depth: level, order, source })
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
    const entrySource = hit.source ?? 'name'
    const entryCandidate = toCandidate(entryNode, {
      root, entry: String(entryNode.name ?? ''), depth: 0, order: 1, source: entrySource,
    })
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
      source: entrySource,
      chain: 1,
    }
    entries.push(entryInfo)

    if (maxDepth === 0 || candidates.length >= maxCandidates) continue
    let frontier = [{ id: String(entryNode.id), level: 0 }]
    let entryCapped = false
    while (frontier.length > 0 && budget.calls < budget.limit
      && candidates.length < maxCandidates
      && entryInfo.chain < MAX_CANDIDATES_PER_ENTRY) {
      const next = []
      for (const item of frontier) {
        if (item.level >= maxDepth) continue
        let rel
        try {
          rel = hydrateResult(await call({ query_type: 'relations', node_id: item.id }))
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
          const candidate = addCandidate(
            node, entryInfo.name, item.level + 1, candidates.length + 1, entrySource)
          if (candidate !== null) {
            entryInfo.chain += 1
            if (entryInfo.chain >= MAX_CANDIDATES_PER_ENTRY) {
              entryCapped = true
              break
            }
            next.push({ id: nodeId, level: item.level + 1 })
          }
        }
        if (truncated || entryCapped) break
      }
      if (truncated || entryCapped) break
      frontier = next
    }
    if (entryCapped) cappedEntries += 1
    if (budget.calls >= budget.limit) { truncated = true }
  }

  if (truncated) {
    notes.push(`候选已按上限截断（最多 ${maxCandidates} 条 / ${budget.limit} 次内核查询）：画出的都是真实符号，没画的不代表不存在。`)
  }
  if (cappedEntries > 0) {
    notes.push(`有 ${cappedEntries} 个入口的调用链超过 ${MAX_CANDIDATES_PER_ENTRY} 条，已按单入口上限截断，避免候选板被一个脚本占满。`)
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
  const countSources = list => list.reduce((acc, item) => {
    const key = String(item.entrySource ?? item.source ?? 'name')
    acc[key] = (acc[key] ?? 0) + 1
    return acc
  }, {})
  const entrySources = countSources(entries)
  const candidateSources = countSources(candidates)
  if (candidates.length > 0) {
    notes.push(`入口来源分布：${Object.entries(entrySources)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, count]) => `${key} ${count}`)
      .join(' / ')}；候选仍全部待确认，不写 target_arch。`)
  }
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
      entrySources,
      candidateSources,
    },
    notes,
  }
}
