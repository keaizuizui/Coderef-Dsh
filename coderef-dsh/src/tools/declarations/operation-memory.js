/**
 * coderef_operation_memory: recover the environment facts the kernel already
 * knows without asking a model to guess where git/python/node live.
 *
 * This is the production declaration that was missing in stage 15 S2: S2 had
 * to declare a spec inline inside the test because registry.js carried no
 * entry. The declaration below is the single home for the four steps —
 * buildArgs / kernel call / assert / render — for this tool.
 *
 * F4 回植（6.7.7）：只开放内核 10 个 action 里的只读子集 —
 *   recover（默认）/ query / find / status / export
 * 不开放 sync（宿主后台做）与 setup_*（会写用户的 AGENTS.md 等规则文件，
 * 属人对项目的决定，不交给模型）。
 *
 * Real kernel field sources (verified against the checkout, not guessed):
 *   core/handlers_engine.py:78-123
 *     _operation_memory dispatches `action`, then overwrites `tool` with
 *     'coderef_operation_memory' (:121) and adds `project_path` (:122).
 *   core/dream_memory.py:146-195  query -> {status, source:'dream', query_type,
 *     keyword, total, results[{..., category, source}]}
 *   core/dream_memory.py:197-220  find -> {status, name, total, results[...]}
 *     （name 为空 -> {status:'error', message:'name 不能为空'}）
 *   core/dream_memory.py:222-261  status -> {status:'ok', resource_counts,
 *     covered_categories, knowledge_counts{decision,convention,pitfall},
 *     pending_human, dream_notes{total,active,by_status}, index_missing,
 *     index_path, brain_page, last_sync}；未建立时 {status:'error', message}
 *   core/dream_memory.py:326-375  export_markdown -> {status:'ok', output_path,
 *     chars, notes} / {status:'error', message:'导出失败: …'}
 *   core/dream_memory.py:263-324
 *     recover() success -> {status:'ok', tool:'recover', source:'dream',
 *       project_path, last_sync, llm_available, env_tools[{name,path,location,note}],
 *       resources{dependency,model,api,tool,env_tool,doc,report,...}, side_dirs,
 *       notes[], decisions[], conventions[], pitfalls[], pending_items[],
 *       pending_counts{decision,convention,pitfall}, procedure_card,
 *       procedure_hint, hint}
 *     recover() failure -> {status:'error', message:'limit 必须大于 0',
 *       tool:'recover'} (:266-271); the handler overwrites `tool`.
 *   core/dream_memory.py:20-21,107-108
 *     RESOURCE_TYPES keys of `resources`; `_resource_counts` returns counts.
 *   core/tools_manifest.py coderef_operation_memory.inputSchema
 *     action enum / query_type enum / keyword / name / limit / output_path。
 *   src/memory/digest.js:35-47
 *     the production consumer renders items into '[记忆] 环境事实' prose and
 *     returns '' when there are zero items — so a zero-data answer must not
 *     be rendered as a positive "environment facts" conclusion here either.
 */

/** 只读子集：模型可选的 action（默认 recover）。 */
export const OPERATION_MEMORY_ACTIONS = Object.freeze([
  'recover', 'query', 'find', 'status', 'export',
])

/** 与内核 core/dream_memory.query 的 query_type 口径一致（tools_manifest）。 */
export const OPERATION_MEMORY_QUERY_TYPES = Object.freeze([
  'all', 'resource', 'tool', 'doc', 'decision', 'convention', 'pitfall',
])

const NAME = 'coderef_operation_memory'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Render a recovered memory section. Kernel returns arrays of { summary, id }
 * (dream_memory.py:283-285); skip malformed entries and cap what reaches model
 * context. Empty sections produce no line.
 */
function renderMemorySection(label, items) {
  if (!Array.isArray(items)) return []
  const lines = items.slice(0, 8)
    .map(item => typeof item?.summary === 'string' ? item.summary.trim() : '')
    .filter(line => line.length > 0)
  return lines.length === 0 ? [] : [`- ${label}（${lines.length} 项）：`, ...lines.map(line => `  - ${line}`)]
}

/**
 * 从内核返回体反推 action：`assert` / `render` 在工厂里只拿到 result，拿不到
 * 调用参数，所以按各 action 的真实返回形状判定（见文件头字段来源）。
 * @param {any} result
 * @returns {string}
 */
export function operationMemoryActionOf(result) {
  if (!isObject(result)) return ''
  if (typeof result.query_type === 'string' && Array.isArray(result.results)) return 'query'
  if (typeof result.name === 'string' && Array.isArray(result.results)) return 'find'
  if (typeof result.output_path === 'string' && result.output_path.length > 0
      && result.chars !== undefined && !Array.isArray(result.results)) return 'export'
  if (isObject(result.resource_counts) || isObject(result.knowledge_counts)
      || isObject(result.dream_notes)) return 'status'
  if (Array.isArray(result.env_tools)) return 'recover'
  return ''
}

/**
 * 参数映射 + 非法值闸门。只透传当前 action 需要的字段（内核 schema 允许的
 * 只读子集），project_path 永远取运行时根，绝不来自模型。
 *
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string), root?: () => string }} [ctx]
 */
export function buildOperationMemoryArgs(args, ctx) {
  const rootFn = typeof ctx?.root === 'function'
    ? ctx.root
    : (typeof ctx?.projectRoot === 'function' ? ctx.projectRoot : () => ctx?.projectRoot)
  const action = args?.action === undefined || args?.action === null ? 'recover' : args.action
  if (typeof action !== 'string' || !OPERATION_MEMORY_ACTIONS.includes(action)) {
    throw new TypeError(
      `${NAME}: action 必须是 ${OPERATION_MEMORY_ACTIONS.join(' / ')} 之一（只读子集；`
      + `不开放 sync / setup_*），收到 ${JSON.stringify(args?.action)}`,
    )
  }
  const mapped = { action, project_path: rootFn() }

  if (args?.limit !== undefined && args?.limit !== null) {
    if (typeof args.limit !== 'number' || !Number.isFinite(args.limit)) {
      throw new TypeError(`${NAME}: limit 必须是大于 0 的整数`)
    }
    mapped.limit = args.limit
  } else if (action === 'recover') {
    // 旧行为保持不变：recover 缺省 limit=8（内核 limit<1 的校验依旧可达）。
    mapped.limit = 8
  }

  if (action === 'query') {
    if (args?.query_type !== undefined && args?.query_type !== null) {
      if (typeof args.query_type !== 'string' || !OPERATION_MEMORY_QUERY_TYPES.includes(args.query_type)) {
        throw new TypeError(
          `${NAME}: query_type 必须是 ${OPERATION_MEMORY_QUERY_TYPES.join(' / ')} 之一，`
          + `收到 ${JSON.stringify(args.query_type)}`,
        )
      }
      mapped.query_type = args.query_type
    }
    if (args?.keyword !== undefined && args?.keyword !== null) {
      if (typeof args.keyword !== 'string') {
        throw new TypeError(`${NAME}: keyword 必须是字符串`)
      }
      if (args.keyword.trim().length > 0) mapped.keyword = args.keyword
    }
  }

  if (action === 'find') {
    const name = typeof args?.name === 'string' ? args.name.trim() : ''
    if (name.length === 0) {
      throw new TypeError(`${NAME}: action=find 需要非空 name（资源名或路径片段，如 test / .env / model）`)
    }
    mapped.name = name
  }

  if (action === 'export' && args?.output_path !== undefined && args?.output_path !== null) {
    if (typeof args.output_path !== 'string') {
      throw new TypeError(`${NAME}: output_path 必须是字符串`)
    }
    if (args.output_path.trim().length > 0) mapped.output_path = args.output_path
  }

  return mapped
}

/**
 * 内容断言：每个只读 action 的「真跑过」判据；
 * 错误/未建立一律判否并带内核原文原因（不把失败渲染成「没有记忆」）。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertOperationMemory(result) {
  if (!isObject(result)) {
    return { ok: false, reason: 'operation_memory 返回不是结构化对象' }
  }
  if (result.status !== 'ok') {
    return { ok: false, reason: String(result.message ?? '内核报告 operation_memory 失败') }
  }
  const action = operationMemoryActionOf(result)

  if (action === 'recover') {
    if (!Array.isArray(result.env_tools)) {
      return { ok: false, reason: 'recover 未返回 env_tools，不可当作「没有环境事实」' }
    }
    if (result.env_tools.length === 0) {
      return { ok: false, reason: 'recover 返回 0 项环境事实，不可当作「环境事实」正面结论' }
    }
    if (result.resources === null || typeof result.resources !== 'object') {
      return { ok: false, reason: 'recover 未返回 resources 统计' }
    }
    if (result.tool !== NAME) {
      return { ok: false, reason: '返回体 tool 字段与调用工具不一致' }
    }
    return { ok: true, summary: `恢复 ${result.env_tools.length} 项环境事实` }
  }

  if (result.tool !== NAME) {
    return { ok: false, reason: '返回体 tool 字段与调用工具不一致' }
  }

  if (action === 'query' || action === 'find') {
    if (!Array.isArray(result.results)) {
      return { ok: false, reason: `${action} 未返回 results 数组，不可当作「没有命中」` }
    }
    if (typeof result.total !== 'number' || !Number.isFinite(result.total)) {
      return { ok: false, reason: `${action} 未返回 total，无法核对命中条数` }
    }
    return {
      ok: true,
      summary: action === 'query'
        ? `操作记忆检索命中 ${result.total} 条`
        : `操作记忆定位「${text(result.name)}」命中 ${result.total} 项`,
    }
  }

  if (action === 'status') {
    if (!isObject(result.resource_counts)) {
      return { ok: false, reason: 'status 未返回 resource_counts，无法给出记忆健康状态' }
    }
    const total = Object.values(result.resource_counts)
      .reduce((sum, value) => sum + (Number.isFinite(Number(value)) ? Number(value) : 0), 0)
    return { ok: true, summary: `操作记忆健康状态已返回（环境资源 ${total} 项）` }
  }

  if (action === 'export') {
    if (!text(result.output_path)) {
      return { ok: false, reason: 'export 未返回 output_path，无法确认导出落盘位置' }
    }
    if (!Number.isFinite(Number(result.chars))) {
      return { ok: false, reason: 'export 未返回 chars，无法核对导出内容' }
    }
    return {
      ok: true,
      summary: `操作记忆已导出 Markdown：${result.output_path}（${result.chars} 字符）`,
    }
  }

  return {
    ok: false,
    reason: '返回体形状无法识别为 recover/query/find/status/export 任一动作',
  }
}

/** 列表项（query / find 共用）：只读核过的字段，不编造。 */
function renderItemLine(item) {
  if (!isObject(item)) return '- （无法识别的条目）'
  const category = text(item.category) || text(item.kind) || text(item.status)
  const label = text(item.name) || text(item.id) || '(未命名)'
  const detail = text(item.summary) || text(item.path)
  const status = text(item.status) && text(item.status) !== category ? `（${text(item.status)}）` : ''
  const head = `- ${category.length > 0 ? `[${category}] ` : ''}${label}${status}`
  return detail.length > 0 ? `${head}：${detail}` : head
}

/**
 * 渲染：每个 action 一种可读输出，只用内核真实字段。
 * 非对象/未知形状保持旧降级文案，不让单独调用 render 时抛异常。
 *
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderOperationMemory(result) {
  if (!isObject(result)) {
    return [{ type: 'text', text: '这次没有可展示的操作记忆。' }]
  }
  if (result.status === 'error') {
    return [{
      type: 'text',
      text: `操作记忆未执行：${String(result.message ?? '内核报告失败')}。`,
    }]
  }
  const action = operationMemoryActionOf(result)

  if (action === 'recover') {
    const envTools = result.env_tools
    if (!Array.isArray(envTools)) {
      return [{ type: 'text', text: '这次没有可展示的操作记忆。' }]
    }
    return [{
      type: 'text',
      text: [
        `[操作记忆] 环境事实（${envTools.length} 项，确定性扫描）`,
        ...envTools.map(t => {
          const name = typeof t?.name === 'string' && t.name.length > 0 ? t.name : '工具'
          const path = typeof t?.path === 'string' && t.path.length > 0 ? t.path : '-'
          const location = typeof t?.location === 'string' && t.location.length > 0 ? `（${t.location}）` : ''
          const note = typeof t?.note === 'string' && t.note.length > 0 ? ` ${t.note}` : ''
          return `- ${name}：${path}${location}${note}`
        }),
        ...renderMemorySection('项目决策', result.decisions),
        ...renderMemorySection('约定', result.conventions),
        ...renderMemorySection('已知陷阱', result.pitfalls),
        ...renderMemorySection('笔记', result.notes),
        `提示：${typeof result.hint === 'string' ? result.hint : ''}`,
      ].join('\n'),
    }]
  }

  if (action === 'query' || action === 'find') {
    const results = Array.isArray(result.results) ? result.results : []
    const total = typeof result.total === 'number' ? result.total : results.length
    const lines = []
    if (action === 'query') {
      const type = text(result.query_type) || 'all'
      const keyword = text(result.keyword)
      lines.push(
        `[操作记忆] 检索（类型 ${type}${keyword.length > 0 ? `，关键词「${keyword}」` : ''}）：`
        + `命中 ${total} 条${total > results.length ? `（仅显示前 ${results.length} 条）` : ''}`,
      )
    } else {
      lines.push(
        `[操作记忆] 定位「${text(result.name) || '?'}」：命中 ${total} 项`
        + `${total > results.length ? `（仅显示前 ${results.length} 项）` : ''}`,
      )
    }
    if (results.length === 0) {
      lines.push('没有命中。0 命中只代表当前索引与检索条件下没有匹配，不等于项目里没有这类记忆。')
    } else {
      for (const item of results.slice(0, 15)) lines.push(renderItemLine(item))
      if (results.length > 15) lines.push(`…另有 ${results.length - 15} 项未列出`)
    }
    lines.push('提示：梦笔记是假设，引用前先核验 evidence；资源位置以索引记录的 path 为准。')
    return [{ type: 'text', text: lines.join('\n') }]
  }

  if (action === 'status') {
    const lines = ['[操作记忆] 记忆健康状态：']
    if (result.index_missing === true) {
      lines.push('- 环境索引尚未建立（index_missing=true）；先让宿主/内核 sync 建立索引，当前计数不代表项目全貌。')
    }
    if (text(result.last_sync)) lines.push(`- 环境索引最近同步：${text(result.last_sync)}`)
    if (isObject(result.resource_counts)) {
      const parts = Object.entries(result.resource_counts)
        .filter(([, value]) => Number(value) > 0)
        .map(([key, value]) => `${key}=${value}`)
      lines.push(`- 环境资源：${parts.length > 0 ? parts.join('、') : '0 项'}`)
    }
    if (Array.isArray(result.covered_categories)) {
      lines.push(`- 已覆盖类别：${result.covered_categories.length > 0 ? result.covered_categories.join('、') : '无'}`)
    }
    if (isObject(result.knowledge_counts)) {
      const knowledge = result.knowledge_counts
      lines.push(
        `- 知识条目：decision=${knowledge.decision ?? 0}、convention=${knowledge.convention ?? 0}、`
        + `pitfall=${knowledge.pitfall ?? 0}`,
      )
    }
    if (Number.isFinite(Number(result.pending_human))) {
      lines.push(`- 待人工确认：${result.pending_human} 项`)
    }
    if (isObject(result.dream_notes)) {
      const notes = result.dream_notes
      const byStatus = isObject(notes.by_status) ? notes.by_status : {}
      lines.push(
        `- 梦笔记：共 ${notes.total ?? '?'} 条，活跃 ${notes.active ?? '?'} 条`
        + `（verified=${byStatus.verified ?? 0} / hypothesis=${byStatus.hypothesis ?? 0} / rejected=${byStatus.rejected ?? 0}）`,
      )
    }
    if (text(result.index_path)) lines.push(`- 索引：${text(result.index_path)}`)
    if (text(result.brain_page)) lines.push(`- 梦主页：${text(result.brain_page)}`)
    return [{ type: 'text', text: lines.join('\n') }]
  }

  if (action === 'export') {
    const notes = Number.isFinite(Number(result.notes)) ? `，含笔记 ${result.notes} 条` : ''
    return [{
      type: 'text',
      text: [
        `[操作记忆] 已导出 Markdown：${result.output_path}（${result.chars} 字符${notes}）`,
        '导出内容来自环境索引与梦笔记（假设，引用前先核验 evidence），可供不支持 MCP 的界面或人直接阅读。',
      ].join('\n'),
    }]
  }

  return [{ type: 'text', text: '这次没有可展示的操作记忆。' }]
}

export function operationMemoryToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  const root = typeof projectRoot === 'function' ? projectRoot : () => projectRoot
  return {
    name: NAME,
    description: [
      '操作记忆：环境事实（git/python/node/模型等确定性扫描结果）与梦笔记（决策/约定/坑）。',
      'action=recover（默认）：一次调用恢复关键记忆——上下文丢失/压缩后先调它，不要凭印象列举或满 PATH 找。',
      'action=query：按类别检索（decision/convention/pitfall/resource/tool/doc/all）+ keyword 模糊匹配；',
      'action=find：按 name 定位资源（如 test / .env / model）；',
      'action=status：记忆健康状态 + 待人工确认项（只读）；',
      'action=export：导出 Markdown 知识库（默认 .coderef/dream/MEMORY.md，只写导出文件）。',
      '只开放上述只读子集（默认 recover）；sync 由宿主后台执行，setup_* 写项目规则文件不交给模型。',
      '工具位置以返回的 env_tools / path 为准。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...OPERATION_MEMORY_ACTIONS],
          description: '只读动作：recover（默认）/ query / find / status / export。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          default: 8,
          description: '返回条数上限（recover 默认 8 / query 默认 10 / find 默认 5），必须大于 0',
        },
        query_type: {
          type: 'string',
          enum: [...OPERATION_MEMORY_QUERY_TYPES],
          description: 'action=query 时的检索类别（默认 all）。',
        },
        keyword: {
          type: 'string',
          description: 'action=query 时的模糊匹配关键词（匹配 name/summary/path/text/source）。',
        },
        name: {
          type: 'string',
          description: 'action=find 必填：资源名或路径片段（如 test、.env、model）。',
        },
        output_path: {
          type: 'string',
          description: 'action=export 的导出文件路径（省略则用 .coderef/dream/MEMORY.md）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: NAME,
    timeoutMs,
    // scan-list used to destructure `backend` and never hand it to
    // createKernelTool, so every real call died with 「内核不可用」. Wire the
    // real backend and the project-root provider into the spec explicitly.
    ctx: { backend, projectRoot: root },
    // Gate 1: model arguments -> kernel arguments（project_path 永远取运行时根）。
    buildArgs: args => buildOperationMemoryArgs(args, { root }),
    // Gate 3: content assertion per action.
    assert: assertOperationMemory,
    // Gate 4: render for the model, using only verified kernel fields.
    render: renderOperationMemory,
  }
}
