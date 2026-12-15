/**
 * coderef_dream: the model's read-only entry to the dream pipeline.
 *
 * 6.X made the dream resident: the kernel decides when to dream, the runner in
 * `src/resident/dream.js` triggers it, and the plugin only reads the rendered
 * DREAM.md. That is the right split — but it also removed the two read-only
 * outputs the review asked for:
 *   - P2 草稿链: dream jobs (review_draft / refactor_draft / asset_candidate /
 *     noise_proposal) write `.coderef/dream/drafts/` and MUST be confirmed by a
 *     human before anything is applied. Without a model entry the drafts were
 *     invisible, so nobody could ask "what is waiting for my confirmation?".
 *   - P3 评估回放: `eval_replay` writes `.coderef/dream/evals/`; without a model
 *     entry the evaluation results could not be read back at all.
 *
 * Only reads are exposed here: `status` / `read` / `drafts` / `evals`. `run` is
 * deliberately absent (it spends an LLM call and is the resident layer's call),
 * and `seed` stays absent too (the plugin's dream protocol seeds automatically).
 * Drafts are rendered with their confirmation requirement intact; this tool can
 * never apply one.
 */

/** Read-only actions exposed to the model. */
export const DREAM_ACTIONS = Object.freeze(['status', 'read', 'drafts', 'evals'])

/** Draft jobs the kernel writes under `.coderef/dream/drafts/`. */
export const DRAFT_JOBS = Object.freeze([
  'review_draft',
  'refactor_draft',
  'asset_candidate',
  'noise_proposal',
])

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 50

/**
 * @param {object} options
 * @param {{ call: (name: string, args?: any, options?: any) => Promise<any> }} options.backend
 * @param {() => string} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function dreamToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  const root = typeof projectRoot === 'function' ? projectRoot : () => projectRoot
  return {
    name: 'coderef_dream',
    description: [
      '只读查看「梦」的产出：action=status 看最近补梦时间/笔记与草稿数量/是否该补梦；',
      'action=read 读梦笔记（默认只返回已验证 verified，可用 include_hypothesis 展开假设）；',
      'action=drafts 读 P2 草稿摘要或按 draft_id 读全文；action=evals 读 P3 评估回放摘要或按 eval_id 读全文。',
      '草稿与评估都是「建议/回放」，不是审计结论：草稿应用前必须由人确认，本工具不会应用任何草稿。',
      '补梦（run）由常驻层按时机触发，模型不能自己叫醒自己。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...DREAM_ACTIONS],
          description: 'status=状态；read=读笔记；drafts=读草稿；evals=读评估回放。默认 status。',
        },
        job: {
          type: 'string',
          description: 'action=read 按梦 job 过滤；action=drafts 按草稿 job 过滤（review_draft/refactor_draft/asset_candidate/noise_proposal）。',
        },
        kind: { type: 'string', description: 'action=read 按笔记类别过滤（如 pitfall/association）。' },
        keyword: { type: 'string', description: 'action=read 的关键词过滤（匹配正文与 evidence）。' },
        include_hypothesis: {
          type: 'boolean',
          description: 'action=read 时是否包含未被证据确认的假设（默认 false，只读 verified）。',
        },
        draft_id: { type: 'string', description: 'action=drafts 时读指定草稿全文。' },
        eval_id: { type: 'string', description: 'action=evals 时读指定评估全文。' },
        limit: { type: 'integer', minimum: 1, description: `返回条数上限，默认 ${DEFAULT_LIMIT}，最多 ${MAX_LIMIT}。` },
      },
      required: ['action'],
      additionalProperties: false,
    },
    kernelTool: 'coderef_dream',
    timeoutMs,
    ctx: { backend, projectRoot: root },
    buildArgs: (args, ctx) => {
      const action = typeof args?.action === 'string' ? args.action : ''
      if (!DREAM_ACTIONS.includes(action)) {
        throw new Error(`coderef_dream: action 必须是 ${DREAM_ACTIONS.join('/')} 之一（只读入口不含 run/seed）`)
      }
      const mapped = { project_path: ctx.projectRoot, action }
      for (const key of ['job', 'kind', 'keyword', 'draft_id', 'eval_id']) {
        const value = args?.[key]
        if (typeof value === 'string' && value.length > 0) mapped[key] = value
      }
      if (typeof args?.include_hypothesis === 'boolean') mapped.include_hypothesis = args.include_hypothesis
      const limit = Number(args?.limit)
      if (Number.isFinite(limit) && limit > 0) mapped.limit = Math.min(MAX_LIMIT, Math.trunc(limit))
      return mapped
    },
    assert: assertDreamResult,
    render: result => [{ type: 'text', text: shapeDreamResult(result) }],
  }
}

/**
 * @param {any} result kernel answer
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertDreamResult(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '梦的返回不是结构化对象' }
  }
  if (typeof result.error === 'string' && result.error.length > 0) {
    return { ok: false, reason: `梦的读取失败：${result.error}` }
  }
  if (result.status !== 'ok') {
    return { ok: false, reason: `梦的读取未成功：status=${String(result.status ?? '空')}${result.error ? `，${result.error}` : ''}` }
  }

  if (result.action === 'status') {
    if (result.notes === null || typeof result.notes !== 'object') {
      return { ok: false, reason: '梦状态缺少 notes 计数，无法说明有没有笔记' }
    }
    return { ok: true, summary: '梦状态已读取' }
  }

  if (result.action === 'read') {
    if (!Array.isArray(result.notes)) {
      return { ok: false, reason: '梦笔记读取缺少 notes 数组' }
    }
    return { ok: true, summary: `读到 ${result.notes.length} 条梦笔记` }
  }

  if (result.action === 'drafts') {
    if (!Array.isArray(result.drafts)) {
      return { ok: false, reason: '草稿读取缺少 drafts 数组' }
    }
    return { ok: true, summary: `读到 ${result.drafts.length} 份草稿` }
  }

  if (result.action === 'evals') {
    if (!Array.isArray(result.evals)) {
      return { ok: false, reason: '评估读取缺少 evals 数组' }
    }
    return { ok: true, summary: `读到 ${result.evals.length} 份评估` }
  }

  return { ok: false, reason: `未知的梦读取动作：${String(result.action ?? '空')}` }
}

/**
 * @param {any} result kernel answer
 * @returns {string}
 */
export function shapeDreamResult(result) {
  if (result === null || typeof result !== 'object') return '梦的读取未返回结果。'
  if (typeof result.error === 'string' && result.error.length > 0) {
    return `梦的读取失败：${result.error}`
  }
  if (result.status === 'error') {
    return `梦的读取失败：${String(result.error ?? result.message ?? '内核报告错误')}`
  }

  if (result.action === 'status') {
    const notes = result.notes && typeof result.notes === 'object' ? result.notes : {}
    const byStatus = notes.by_status && typeof notes.by_status === 'object' ? notes.by_status : {}
    const drafts = result.drafts && typeof result.drafts === 'object' ? result.drafts : {}
    const evals = result.evals && typeof result.evals === 'object' ? result.evals : {}
    const llm = result.llm && typeof result.llm === 'object' ? result.llm : {}
    const lines = [
      `梦状态：${result.due === true ? '到了该补梦的时机' : '暂不需要补梦'}。`,
      `笔记：${notes.total ?? 0} 条（已验证 ${byStatus.verified ?? 0} / 假设 ${byStatus.hypothesis ?? 0}）。`,
      `草稿：${drafts.total ?? 0} 份；评估回放：${evals.total ?? 0} 份。`,
      `上次补梦：${String(result.last_dream_at ?? '') || '还没有记录'}${result.last_status ? `（${result.last_status}）` : ''}。`,
      `主 LLM：${llm.available === true ? '可用' : '不可用（补梦会 SKIP，不会编造）'}。`,
    ]
    if (result.last_error) lines.push(`上次错误：${result.last_error}`)
    return lines.join('\n')
  }

  if (result.action === 'read') {
    const notes = Array.isArray(result.notes) ? result.notes : []
    const lines = [`梦笔记：${notes.length} 条。`]
    for (const note of notes) {
      const status = String(note?.status ?? 'unknown')
      const text = String(note?.text ?? '').trim()
      if (text.length === 0) continue
      lines.push(`- [${status}] ${text}`)
      const evidence = Array.isArray(note?.evidence) ? note.evidence.slice(0, 3) : []
      if (evidence.length > 0) lines.push(`    证据：${evidence.join('；')}`)
    }
    if (notes.length === 0) lines.push('还没有笔记；梦是假设的积累，不是每次都会产出。')
    return lines.join('\n')
  }

  if (result.action === 'drafts') {
    const drafts = Array.isArray(result.drafts) ? result.drafts : []
    const lines = [`梦草稿：${drafts.length} 份（P2 草稿链，应用前必须由人确认）。`]
    for (const draft of drafts) {
      const id = String(draft?.draft_id ?? '')
      const job = String(draft?.job ?? '')
      const generated = String(draft?.generated_at ?? '')
      const items = Number(draft?.items ?? 0)
      const requires = draft?.requires_confirmation === true
      lines.push(`- ${id}${job ? `（${job}）` : ''}：${items} 条建议${generated ? `，生成于 ${generated}` : ''}${requires ? '，待人工确认' : ''}`)
      if (Array.isArray(draft?.next_tools) && draft.next_tools.length > 0) {
        lines.push(`    下一步工具：${draft.next_tools.join('、')}`)
      }
    }
    if (drafts.length === 0) lines.push('还没有草稿；草稿只在草稿类 dream job 跑过之后出现。')
    lines.push(String(result.guardrail ?? '草稿是建议不是结论；应用前必须用户确认。'))
    return lines.join('\n')
  }

  if (result.action === 'evals') {
    const evals = Array.isArray(result.evals) ? result.evals : []
    const lines = [`梦评估回放：${evals.length} 份（P3 评估链）。`]
    for (const item of evals) {
      const id = String(item?.eval_id ?? '')
      const generated = String(item?.generated_at ?? '')
      const metrics = item?.metrics && typeof item.metrics === 'object'
        ? Object.entries(item.metrics).map(([key, value]) => `${key}=${value}`).join('、')
        : ''
      lines.push(`- ${id}${generated ? `（${generated}）` : ''}${metrics ? `：${metrics}` : ''}`)
      if (typeof item?.summary === 'string' && item.summary.length > 0) lines.push(`    ${item.summary}`)
    }
    if (evals.length === 0) lines.push('还没有评估；评估回放需要先跑过 eval_replay 维护任务。')
    lines.push(String(result.guardrail ?? '评估指标来自落盘记录，不补推断；LLM 摘要是软判断。'))
    return lines.join('\n')
  }

  return '梦的读取返回体不可识别。'
}
