/**
 * coderef_query: the model's read-only entry to the knowledge graph.
 *
 * 5.X exposed this as an MCP tool so the model could ask "who calls this" or
 * "what breaks if I touch that file" instead of grepping and reading files.
 * 6.X dropped it from the tool face (the resident layer only used it to count
 * nodes), which left the model with no graph entry at all — while the graph
 * itself kept being refreshed by `src/graph/keeper.js`.
 *
 * This declaration restores the model-facing entry and nothing else. It does
 * not build, refresh or repair the graph: every query is a read against the
 * SQLite graph the kernel already owns. All nine query types 5.X supported are
 * forwarded, because they are all reads and the kernel validates the types.
 *
 * The graph may legitimately answer "no such graph yet" — that is an honest
 * failure, so the assertion refuses it rather than rendering "0 results" as if
 * the project had no callers.
 */
import { withKernelNotices } from '../kernel-notices.js'

/** Query types the kernel's `kg_query` dispatches (core/pr_kg.py:64-74). */
export const QUERY_TYPES = Object.freeze([
  'stats',
  'entity',
  'callers',
  'callees',
  'impact',
  'relations',
  'file_entities',
  'search',
  'call_graph',
])

/** Types whose answer carries both nodes and edges. */
const GRAPH_TYPES = new Set(['relations', 'call_graph'])

/**
 * 每种查询真正需要的入参（内核 core/pr_kg.py:22-61）。
 *
 * 内核把缺省参数当空字符串查，返回 0 命中——模型会读成「项目里没有调用者」。
 * 所以在映射阶段就拒绝，而不是把空查询的 0 结果渲染成结论。
 */
const REQUIRED_BY_TYPE = Object.freeze({
  entity: ['name'],
  callers: ['func_name'],
  callees: ['func_name'],
  impact: ['file_path'],
  relations: ['node_id'],
  file_entities: ['file_path'],
  search: ['keyword'],
  call_graph: ['func_name'],
})

/**
 * 内核 `kg_query` 的返回体不回显 `query_type`（core/pr_kg.py:85-112：handler
 * 结果与图谱元信息直接合并）。因此 stats 只能按字段形状识别，不能看
 * `result.query_type`——那会让每个 stats 调用都掉进 nodes 分支判否。
 *
 * @param {any} result
 * @returns {boolean}
 */
export function isStatsAnswer(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return false
  return typeof result.node_count === 'number' && typeof result.edge_count === 'number'
}

/**
 * The declaration, in the shape the registry collects.
 *
 * @param {object} options
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any> }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function queryToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  const root = typeof projectRoot === 'function' ? projectRoot : () => projectRoot
  return {
    name: 'coderef_query',
    description: [
      '只读查询项目知识图谱：谁调用了某个函数（callers）、这个函数调用了谁（callees）、',
      '改某个文件会影响哪些模块（impact）、按名称/关键词找实体（entity/search）、',
      '看文件里的定义（file_entities）、展开调用链（call_graph）、查节点关系（relations）、图谱规模（stats）。',
      '需要「先看清结构再改代码」时用它替代盲目的 grep 与整文件阅读。',
      '图谱不存在时会明确报错，请先跑 coderef_audit / coderef_scan 建立图谱，不要把它读成「没有调用者」。',
      '本工具只读，不建立也不刷新图谱。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        query_type: {
          type: 'string',
          enum: [...QUERY_TYPES],
          description: '查询类型：stats/entity/callers/callees/impact/relations/file_entities/search/call_graph。',
        },
        name: { type: 'string', description: '实体名称（query_type=entity 时必填）。' },
        func_name: { type: 'string', description: '函数名（query_type=callers/callees/call_graph 时必填）。' },
        file_path: { type: 'string', description: '相对项目根的文件路径（query_type=impact/file_entities 时必填）。' },
        node_id: { type: 'string', description: '节点 ID（query_type=relations 时必填）。' },
        keyword: { type: 'string', description: '搜索关键词（query_type=search 时必填）。' },
        depth: { type: 'integer', minimum: 1, description: '调用链深度（query_type=call_graph，默认 2）。' },
        type: { type: 'string', description: '实体类型过滤（query_type=entity 可选，如 function/class/module）。' },
        limit: { type: 'integer', minimum: 1, description: '返回数量上限（query_type=search，默认 30）。' },
      },
      required: ['query_type'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_query',
    timeoutMs,
    ctx: { backend, projectRoot: root },
    buildArgs: (args, ctx) => {
      const queryType = typeof args?.query_type === 'string' ? args.query_type : ''
      if (!QUERY_TYPES.includes(queryType)) {
        throw new Error(`coderef_query: query_type 必须是 ${QUERY_TYPES.join('/')} 之一`)
      }
      const missing = (REQUIRED_BY_TYPE[queryType] ?? []).filter(key => {
        const value = args?.[key]
        return typeof value !== 'string' || value.trim().length === 0
      })
      if (missing.length > 0) {
        throw new Error(
          `coderef_query: query_type=${queryType} 缺少必填参数 ${missing.join('/')}；`
          + '空值查询会被内核当成 0 命中，不能当作「项目里没有」的结论',
        )
      }
      const mapped = { project_path: ctx.projectRoot, query_type: queryType }
      for (const key of ['name', 'func_name', 'file_path', 'node_id', 'keyword', 'type']) {
        const value = args?.[key]
        if (typeof value === 'string' && value.length > 0) mapped[key] = value
      }
      for (const key of ['depth', 'limit']) {
        const value = Number(args?.[key])
        if (Number.isFinite(value) && value > 0) mapped[key] = Math.trunc(value)
      }
      return mapped
    },
    assert: assertQueryResult,
    render: result => [{
      type: 'text',
      // 闸门 warn 与新鲜度硬戳按需追加在尾部（无这些字段时逐字不变）。
      text: withKernelNotices(shapeQueryResult(result), result),
    }],
  }
}

/**
 * Refuse anything that is not a real graph answer.
 *
 * An `error` envelope is the kernel saying "there is no graph to query"; that
 * must not reach the model as "0 results", which would read as "no callers".
 *
 * @param {any} result kernel answer
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertQueryResult(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '图谱查询返回的不是结构化对象' }
  }
  if (typeof result.error === 'string' && result.error.length > 0) {
    return { ok: false, reason: `图谱查询失败：${result.error}` }
  }
  if (result.status === 'error') {
    return { ok: false, reason: `图谱查询失败：${String(result.message ?? '内核报告错误')}` }
  }

  if (isStatsAnswer(result)) {
    return { ok: true, summary: `图谱 ${result.node_count} 节点 / ${result.edge_count} 边` }
  }

  if (!Array.isArray(result.nodes)) {
    return { ok: false, reason: '查询返回缺少 nodes 数组，结果不可识别' }
  }
  if (typeof result.total !== 'number') {
    return { ok: false, reason: '查询返回缺少 total，无法判断是否真有结果' }
  }
  // 内核不回显 query_type；只有它主动给了图类型时才据此要求 edges。
  const declaredType = typeof result.query_type === 'string' ? result.query_type : ''
  if (GRAPH_TYPES.has(declaredType) && !Array.isArray(result.edges)) {
    return { ok: false, reason: `${declaredType} 返回缺少 edges 数组，关系图不完整` }
  }
  return { ok: true, summary: `${declaredType || '图谱查询'} 命中 ${result.nodes.length} 个节点` }
}

/**
 * Render a graph answer as prose the model can read without parsing JSON.
 *
 * @param {any} result kernel answer
 * @returns {string}
 */
export function shapeQueryResult(result) {
  if (result === null || typeof result !== 'object') return '图谱查询未返回结果。'
  if (typeof result.error === 'string' && result.error.length > 0) {
    return `图谱查询失败：${result.error}`
  }
  if (result.status === 'error') {
    return `图谱查询失败：${String(result.message ?? '内核报告错误')}`
  }

  if (isStatsAnswer(result)) {
    const lines = [`知识图谱：${result.node_count} 节点 / ${result.edge_count} 边。`]
    const nodeTypes = formatCounts(pickCounts(result, 'node_types', 'type_counts'))
    if (nodeTypes.length > 0) lines.push(`节点类型：${nodeTypes}。`)
    const edgeTypes = formatCounts(pickCounts(result, 'edge_types', 'edge_type_counts'))
    if (edgeTypes.length > 0) lines.push(`关系类型：${edgeTypes}。`)
    appendFreshness(lines, result)
    return lines.join('\n')
  }

  const nodes = Array.isArray(result.nodes) ? result.nodes : []
  const declaredType = typeof result.query_type === 'string' ? result.query_type : ''
  const header = `图谱查询${declaredType.length > 0 ? ` ${declaredType}` : ''}：${result.total ?? nodes.length} 个结果。`
  const lines = [header]
  for (const node of nodes) lines.push(renderNode(node))
  // 边是否存在由返回体决定，不看 query_type：内核不回显 query_type，
  // 旧写法 `GRAPH_TYPES.has(result.query_type)` 会把真边整段静默丢掉。
  if (Array.isArray(result.edges)) {
    for (const edge of result.edges.slice(0, 40)) lines.push(renderEdge(edge))
    if (result.edges.length > 40) lines.push(`…另有 ${result.edges.length - 40} 条边未展开`)
  }
  if (nodes.length === 0) {
    lines.push('没有命中。图谱只收录有解析依据的边；关键链路请再用 coderef_flow_verify 核验。')
  }
  appendFreshness(lines, result)
  return lines.join('\n')
}

/**
 * @param {any} node
 * @returns {string}
 */
function renderNode(node) {
  if (node === null || typeof node !== 'object') return '- （无法识别的节点）'
  const name = typeof node.name === 'string' && node.name.length > 0 ? node.name : '(未命名)'
  const type = typeof node.type === 'string' && node.type.length > 0 ? node.type : 'unknown'
  const file = typeof node.file_path === 'string' && node.file_path.length > 0 ? node.file_path : ''
  const line = Number(node.start_line) > 0 ? `:${node.start_line}` : ''
  return `- [${type}] ${name}${file.length > 0 ? ` — ${file}${line}` : ''}`
}

/**
 * @param {any} edge
 * @returns {string}
 */
function renderEdge(edge) {
  if (edge === null || typeof edge !== 'object') return '- （无法识别的关系）'
  // 内核 KGEdge.to_dict 用 source/target（core/code_knowledge_graph.py:217-219）；
  // 旧写法只读 from/to，真边会渲染成「? → ?」，看起来像没有关系。
  const from = edge.source ?? edge.from ?? '?'
  const to = edge.target ?? edge.to ?? '?'
  return `  · ${String(from)} → ${String(to)}（${String(edge.type ?? '?')}）`
}

/**
 * 节点/关系类型计数的两种键名：内核 stats 用 node_types/edge_types。
 * @param {any} result
 * @param {string} primary
 * @param {string} legacy
 * @returns {any}
 */
function pickCounts(result, primary, legacy) {
  return result[primary] ?? result[legacy] ?? null
}

/**
 * @param {any} counts
 * @returns {string}
 */
function formatCounts(counts) {
  if (counts === null || typeof counts !== 'object') return ''
  return Object.entries(counts)
    .map(([key, value]) => `${key}=${value}`)
    .join('、')
}

/**
 * The kernel stamps when the graph was built; a stale graph is a fact the model
 * needs, otherwise it will treat yesterday's structure as current.
 *
 * @param {string[]} lines
 * @param {any} result
 */
function appendFreshness(lines, result) {
  if (typeof result.kg_note === 'string' && result.kg_note.length > 0) {
    lines.push(`说明：${result.kg_note}`)
  } else if (typeof result.kg_built_at === 'string' && result.kg_built_at.length > 0) {
    lines.push(`图谱构建于 ${result.kg_built_at}，代码改动后需重新建图再查询。`)
  }
}
