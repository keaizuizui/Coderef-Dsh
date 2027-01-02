/**
 * coderef_memory: the model's read-only entry to the project memory layer.
 *
 * 5.X merged sync/query/status/quality into one `coderef_memory` tool. 6.X kept
 * only the background sync (`src/graph/keeper.js`) and the every-turn `[记忆]`
 * digest (`src/memory/digest.js`), so the model could see environment facts but
 * could not ask the memory layer anything — neither a semantic search nor a
 * quality check.
 *
 * This declaration restores exactly the read actions the review asked for:
 *   - `query`: semantic retrieval (falls back to keyword search when Ollama is
 *     absent) plus the structural query family the graph supports.
 *   - `quality`: the memory quality check (reference integrity, semantic
 *     coverage, bias), forced to read-only — `auto_fix` is never forwarded, so a
 *     model cannot silently rewrite memory as a side effect of a "check".
 *   - `status` (R11): cognition coverage / module confidence / blind spots
 *     (core/memory_layer.py:852 `status()`). It also renders a cognitive-map
 *     HTML into the kernel's report dir and returns its path; that whole HTML is
 *     deliberately NOT forwarded to the model (only the path + the structured
 *     coverage/blindspots are), so the context does not get a full page dump.
 *
 * `sync` stays out: it is the resident layer's job, not a decision the model
 * should make mid-turn. The existing `[记忆]` digest injection is untouched.
 */

/** Read actions exposed to the model (status = R11 回植：认知覆盖度 + 盲区地图). */
export const MEMORY_ACTIONS = Object.freeze(['query', 'quality', 'status'])

/** Query types the kernel's memory layer dispatches (core/memory_layer.py:720-745). */
export const MEMORY_QUERY_TYPES = Object.freeze([
  'semantic',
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

/** Cost ceiling: one answer should not dump the whole memory store. */
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 50

/**
 * 每种结构查询真正需要的入参（内核 core/memory_layer.py:776-836）。
 *
 * 内核把缺省参数当空字符串查，返回 0 条——模型会读成「记忆里没有」。
 * 所以在映射阶段就拒绝，而不是把空查询的 0 结果渲染成结论。
 */
const REQUIRED_BY_QUERY_TYPE = Object.freeze({
  semantic: ['keyword'],
  search: ['keyword'],
  entity: ['name'],
  callers: ['func_name'],
  callees: ['func_name'],
  impact: ['file_path'],
  relations: ['node_id'],
  file_entities: ['file_path'],
  call_graph: ['func_name'],
})

/**
 * 内核 stats 返回体直接展开 `kg.get_stats()`，没有 results/total
 * （core/memory_layer.py:792-794）。只能按形状识别。
 *
 * @param {any} result
 * @returns {boolean}
 */
export function isMemoryStatsAnswer(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return false
  return typeof result.node_count === 'number' && typeof result.edge_count === 'number'
}

/**
 * 内核 `action=status` 的返回体（core/memory_layer.py:852-901）：
 * `{status:'ok', project_path, coverage:number(0-100), confidence_map:{模块:'high'|'medium'|'low'},
 *   blindspots:[{category,category_label,item,detail,file_path,risk_level,user_should_know}],
 *   dashboard_path, html}`。按形状识别，不依赖 action 回显（内核不回显 action）。
 * @param {any} result
 * @returns {boolean}
 */
export function isMemoryStatusAnswer(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return false
  if (result.status !== 'ok') return false
  if (typeof result.coverage !== 'number' || !Number.isFinite(result.coverage)) return false
  if (!Array.isArray(result.blindspots)) return false
  return result.confidence_map === undefined || (typeof result.confidence_map === 'object' && result.confidence_map !== null && !Array.isArray(result.confidence_map))
}

/**
 * @param {object} options
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any> }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function memoryToolSpec({ backend, projectRoot, timeoutMs = 120_000 }) {
  const root = typeof projectRoot === 'function' ? projectRoot : () => projectRoot
  return {
    name: 'coderef_memory',
    description: [
      '只读查询项目记忆层：action=query 做语义检索（关键词/自然语言，Ollama 缺失时自动降级关键词匹配）',
      '或结构查询（stats/entity/callers/callees/impact/relations/file_entities/search/call_graph）；',
      'action=quality 做记忆质量体检（引用完整性/语义覆盖/偏差），只报告不自动修复；',
      'action=status 看认知覆盖度（已索引/已语义化的代码比例）、各模块置信度与认知盲区地图（只读报告，不修改记忆）。',
      '想确认「AI 到底记住了什么、记得准不准、哪里还没看见」时用它；环境事实的每轮摘要仍会自动注入，不必重复查询。',
      '记忆库/图谱不存在时会明确报错，请先跑 coderef_audit / coderef_scan，不要读成「没有记忆」。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...MEMORY_ACTIONS],
          description: 'query=检索记忆；quality=记忆质量体检（只读）；status=认知覆盖度/置信度/盲区地图（只读报告）。默认 query。',
        },
        query_type: {
          type: 'string',
          enum: [...MEMORY_QUERY_TYPES],
          description: 'action=query 时的检索类型，默认 semantic。',
        },
        keyword: { type: 'string', description: '语义检索关键词或全文搜索关键词（semantic/search 用）。' },
        name: { type: 'string', description: '实体名称（query_type=entity 用）。' },
        func_name: { type: 'string', description: '函数名（query_type=callers/callees/call_graph 用）。' },
        file_path: { type: 'string', description: '相对项目根的文件路径（query_type=impact/file_entities 用）。' },
        node_id: { type: 'string', description: '节点 ID（query_type=relations 用）。' },
        limit: { type: 'integer', minimum: 1, description: `返回条数上限，默认 ${DEFAULT_LIMIT}，最多 ${MAX_LIMIT}。` },
      },
      required: ['action'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_memory',
    timeoutMs,
    ctx: { backend, projectRoot: root },
    buildArgs: (args, ctx) => {
      const action = typeof args?.action === 'string' ? args.action : ''
      if (!MEMORY_ACTIONS.includes(action)) {
        throw new Error(`coderef_memory: action 必须是 ${MEMORY_ACTIONS.join('/')} 之一`)
      }
      if (action === 'quality') {
        // 只读体检：auto_fix 一律不转发，模型不能借"检查"顺手改记忆。
        // background:false 必须显式给：内核默认把重型工具后台化，否则拿到的是 task_id。
        return { project_path: ctx.projectRoot, action: 'quality', auto_fix: false, background: false }
      }
      if (action === 'status') {
        // 只读报告：内核会重扫项目算覆盖度，并生成认知地图 HTML 到报告目录；
        // 不传任何改写参数，background:false 强制同步拿终态。
        return { project_path: ctx.projectRoot, action: 'status', background: false }
      }

      const queryType = typeof args?.query_type === 'string' ? args.query_type : 'semantic'
      if (!MEMORY_QUERY_TYPES.includes(queryType)) {
        throw new Error(`coderef_memory: query_type 必须是 ${MEMORY_QUERY_TYPES.join('/')} 之一`)
      }
      const missing = (REQUIRED_BY_QUERY_TYPE[queryType] ?? []).filter(key => {
        const value = key === 'node_id' && queryType === 'relations' ? args?.node_id : args?.[key]
        return typeof value !== 'string' || value.trim().length === 0
      })
      if (missing.length > 0) {
        throw new Error(
          `coderef_memory: query_type=${queryType} 缺少必填参数 ${missing.join('/')}；`
          + '空值查询会被内核当成 0 条命中，不能当作「记忆里没有」的结论',
        )
      }
      const mapped = { project_path: ctx.projectRoot, action: 'query', query_type: queryType, background: false }
      for (const key of ['keyword', 'name', 'func_name', 'file_path']) {
        const value = args?.[key]
        if (typeof value === 'string' && value.length > 0) mapped[key] = value
      }
      // 内核的 relations 查询以 keyword 复用为 node_id（core/memory_layer.py:790）。
      if (queryType === 'relations' && typeof args?.node_id === 'string' && args.node_id.length > 0) {
        mapped.keyword = args.node_id
      }
      const limit = Number(args?.limit)
      mapped.limit = Number.isFinite(limit) && limit > 0
        ? Math.min(MAX_LIMIT, Math.trunc(limit))
        : DEFAULT_LIMIT
      return mapped
    },
    assert: assertMemoryResult,
    render: result => [{ type: 'text', text: shapeMemoryResult(result) }],
  }
}

/**
 * @param {any} result kernel answer
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertMemoryResult(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '记忆查询返回的不是结构化对象' }
  }
  if (typeof result.error === 'string' && result.error.length > 0) {
    return { ok: false, reason: `记忆查询失败：${result.error}` }
  }
  if (result.status === 'error') {
    return { ok: false, reason: `记忆查询失败：${String(result.message ?? '内核报告错误')}` }
  }

  if (isMemoryStatsAnswer(result)) {
    return { ok: true, summary: `记忆图谱 ${result.node_count} 节点 / ${result.edge_count} 边` }
  }

  if (isMemoryStatusAnswer(result)) {
    if (typeof result.coverage !== 'number' || !Number.isFinite(result.coverage)) {
      return { ok: false, reason: '记忆状态报告缺少 coverage 覆盖度数值' }
    }
    if (!Array.isArray(result.blindspots)) {
      return { ok: false, reason: '记忆状态报告缺少 blindspots 盲区数组' }
    }
    return {
      ok: true,
      summary: `记忆认知覆盖度 ${result.coverage}%，认知盲区 ${result.blindspots.length} 条`,
    }
  }

  if (result.action === 'quality' || (Array.isArray(result.findings) && result.coverage !== undefined)) {
    if (!Array.isArray(result.findings)) {
      return { ok: false, reason: '记忆质量体检缺少 findings 数组' }
    }
    if (result.coverage === null || typeof result.coverage !== 'object') {
      return { ok: false, reason: '记忆质量体检缺少 coverage 覆盖率块' }
    }
    if (typeof result.summary !== 'string') {
      return { ok: false, reason: '记忆质量体检缺少 summary，无法说明结论' }
    }
    return { ok: true, summary: `记忆体检 ${result.findings.length} 条发现` }
  }

  if (!Array.isArray(result.results)) {
    return { ok: false, reason: '记忆检索返回缺少 results 数组，结果不可识别' }
  }
  if (typeof result.total !== 'number') {
    return { ok: false, reason: '记忆检索返回缺少 total' }
  }
  return { ok: true, summary: `${result.query_type ?? 'memory'} 命中 ${result.results.length} 条` }
}

/**
 * @param {any} result kernel answer
 * @returns {string}
 */
export function shapeMemoryResult(result) {
  if (result === null || typeof result !== 'object') return '记忆查询未返回结果。'
  if (typeof result.error === 'string' && result.error.length > 0) {
    return `记忆查询失败：${result.error}`
  }
  if (result.status === 'error') {
    return `记忆查询失败：${String(result.message ?? '内核报告错误')}`
  }

  if (isMemoryStatsAnswer(result)) {
    // stats 是结构计数，没有 results/total；不能按检索结果渲染成 0 条。
    const lines = [`记忆图谱：${result.node_count} 节点 / ${result.edge_count} 边。`]
    const nodeTypes = formatCounts(result.node_types)
    if (nodeTypes.length > 0) lines.push(`节点类型：${nodeTypes}。`)
    const edgeTypes = formatCounts(result.edge_types)
    if (edgeTypes.length > 0) lines.push(`关系类型：${edgeTypes}。`)
    if (typeof result.built_at === 'string' && result.built_at.length > 0) {
      lines.push(`图谱构建于 ${result.built_at}，代码改动后需重新同步再查询。`)
    }
    return lines.join('\n')
  }

  if (isMemoryStatusAnswer(result)) {
    const confidence = result.confidence_map && typeof result.confidence_map === 'object'
      ? result.confidence_map : {}
    const levels = { high: 0, medium: 0, low: 0, other: 0 }
    for (const value of Object.values(confidence)) {
      if (value === 'high' || value === 'medium' || value === 'low') levels[value] += 1
      else levels.other += 1
    }
    const blindspots = result.blindspots
    const lines = [
      `记忆认知状态：认知覆盖度 ${result.coverage}%（已索引/已语义化的代码比例）。`,
      `模块置信度：高 ${levels.high} / 中 ${levels.medium} / 低 ${levels.low}${levels.other > 0 ? ` / 其他 ${levels.other}` : ''}（共 ${Object.keys(confidence).length} 个模块）。`,
      `认知盲区：${blindspots.length} 条。`,
    ]
    const shown = blindspots.slice(0, 12)
    for (const spot of shown) {
      if (spot === null || typeof spot !== 'object') continue
      const label = String(spot.category_label ?? spot.category ?? '盲区')
      const item = String(spot.item ?? spot.file_path ?? '').trim()
      const detail = String(spot.detail ?? '').trim()
      const risk = String(spot.risk_level ?? '').trim()
      lines.push(`- [${label}${risk ? `/${risk}` : ''}] ${item || '（未指明）'}${detail ? `：${detail}` : ''}`)
    }
    if (blindspots.length > shown.length) lines.push(`…另有 ${blindspots.length - shown.length} 条盲区未展开`)
    if (typeof result.dashboard_path === 'string' && result.dashboard_path.length > 0) {
      lines.push(`认知地图 HTML 已由内核生成：${result.dashboard_path}（整页 HTML 未放进上下文，可用浏览器打开）`)
    }
    lines.push('这是认知状态的只读报告：覆盖度低/有盲区只说明记忆尚未覆盖，不等于代码里没有问题；本工具不改写记忆。')
    return lines.join('\n')
  }

  if (result.action === 'quality' || Array.isArray(result.findings)) {
    const findings = Array.isArray(result.findings) ? result.findings : []
    const coverage = result.coverage && typeof result.coverage === 'object' ? result.coverage : {}
    const lines = [
      `记忆质量体检：${findings.length} 条发现。`,
      `语义覆盖：${coverage.covered ?? '?'} / ${coverage.total ?? coverage.total_files ?? '?'}（${formatRatio(coverage.ratio)}）。`,
      String(result.summary ?? ''),
    ].filter(line => line.length > 0)
    for (const finding of findings.slice(0, 12)) {
      const title = String(finding?.title ?? finding?.kind ?? '发现')
      const detail = String(finding?.detail ?? finding?.message ?? '')
      lines.push(`- ${title}${detail.length > 0 ? `：${detail}` : ''}`)
    }
    if (findings.length > 12) lines.push(`…另有 ${findings.length - 12} 条未展开`)
    lines.push('本工具只报告，不自动修复；需要补全请由人确认后处理。')
    return lines.join('\n')
  }

  const results = Array.isArray(result.results) ? result.results : []
  const lines = [`记忆检索 ${result.query_type ?? ''}：${result.total ?? results.length} 条。`]
  if (result.degraded === true) lines.push('（语义检索已降级为关键词匹配：本机没有可用的向量模型。）')
  for (const item of results) lines.push(renderMemoryItem(item))
  // relations / call_graph 的边由内核 KGEdge.to_dict 给出 source/target；
  // 旧渲染只读 results，整段边被静默丢弃，关系查询看起来「有关系却没有边」。
  if (Array.isArray(result.edges) && result.edges.length > 0) {
    lines.push(`关系边 ${result.edges.length} 条：`)
    for (const edge of result.edges.slice(0, 40)) lines.push(renderEdge(edge))
    if (result.edges.length > 40) lines.push(`…另有 ${result.edges.length - 40} 条边未展开`)
  }
  if (results.length === 0) {
    lines.push('没有命中。记忆库为空、或关键词与已记忆内容不一致；不要据此断定项目里没有相关代码。')
  }
  return lines.join('\n')
}

/**
 * @param {any} edge
 * @returns {string}
 */
function renderEdge(edge) {
  if (edge === null || typeof edge !== 'object') return '- （无法识别的关系）'
  const from = edge.source ?? edge.from ?? '?'
  const to = edge.target ?? edge.to ?? '?'
  return `  · ${String(from)} → ${String(to)}（${String(edge.type ?? '?')}）`
}

/**
 * @param {any} item
 * @returns {string}
 */
function renderMemoryItem(item) {
  if (item === null || typeof item !== 'object') return '- （无法识别的记忆条目）'
  const name = String(item.name ?? item.file_path ?? '记忆条目')
  const file = typeof item.file_path === 'string' && item.file_path.length > 0 ? item.file_path : ''
  const line = Number(item.start_line) > 0 ? `:${item.start_line}` : ''
  const score = typeof item.score === 'number' ? `（相关度 ${item.score}）` : ''
  const type = typeof item.type === 'string' && item.type.length > 0 ? `[${item.type}] ` : ''
  const code = typeof item.code === 'string' && item.code.length > 0
    ? `\n    ${item.code.split('\n').slice(0, 3).join('\n    ')}`
    : ''
  return `- ${type}${name}${file.length > 0 && name !== file ? ` — ${file}${line}` : line}${score}${code}`
}

/**
 * Coverage ratio is a 0–1 fraction in the kernel; show it as a percentage.
 * @param {any} ratio
 * @returns {string}
 */
function formatRatio(ratio) {
  const value = Number(ratio)
  if (!Number.isFinite(value)) return '不可算'
  return `${Math.round(value * 100)}%`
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
