/**
 * coderef_operation_memory: recover the environment facts the kernel already
 * knows without asking a model to guess where git/python/node live.
 *
 * This is the production declaration that was missing in stage 15 S2: S2 had
 * to declare a spec inline inside the test because registry.js carried no
 * entry. The declaration below is the single home for the four steps —
 * buildArgs / kernel call / assert / render — for this tool.
 *
 * Real kernel field sources (verified against the checkout, not guessed):
 *   core/handlers_engine.py:78-123
 *     _operation_memory dispatches `action`, then overwrites `tool` with
 *     'coderef_operation_memory' (:121) and adds `project_path` (:122).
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
 *   src/memory/digest.js:35-47
 *     the production consumer renders items into '[记忆] 环境事实' prose and
 *     returns '' when there are zero items — so a zero-data answer must not
 *     be rendered as a positive "environment facts" conclusion here either.
 */

/** @param {{backend: any, projectRoot: string | (() => string), timeoutMs?: number}} ctx */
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

export function operationMemoryToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  const root = typeof projectRoot === 'function' ? projectRoot : () => projectRoot
  return {
    name: 'coderef_operation_memory',
    description: [
      '一次调用恢复操作记忆：环境事实（git/python/node/模型等确定性扫描结果）与梦笔记。',
      '需要知道「工具实际在哪里」「项目已确认的决策与坑」时调用它，不要凭印象列举或满 PATH 找。',
      '默认动作 recover 是只读的；工具位置以返回的 env_tools 为准。',
    ].join(''),
    // This declaration is the recover path — the one the digest consumer uses
    // and the one S2 verified. Other kernel actions stay reachable through the
    // bridge; they are not silently claimed here because their answer shapes
    // differ and this assert only knows recover's shape.
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          default: 8,
          description: '恢复的笔记条数上限，必须大于 0',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_operation_memory',
    timeoutMs,
    // scan-list used to destructure `backend` and never hand it to
    // createKernelTool, so every real call died with 「内核不可用」. Wire the
    // real backend and the project-root provider into the spec explicitly.
    ctx: { backend, projectRoot: root },
    // Gate 1: model arguments -> kernel arguments. project_path always comes
    // from the runtime root, never from the model. `limit` is passed through
    // (default 8) so the kernel's own `limit < 1` validation (:266) stays
    // reachable instead of being silently sanitised here.
    buildArgs: args => ({
      action: 'recover',
      limit: args?.limit === undefined ? 8 : args.limit,
      project_path: root(),
    }),
    // Gate 3: the content assertion. Only a real recover answer with non-empty
    // env_tools may be shown; zero data is not a positive environment fact.
    assert: result => {
      if (result === null || typeof result !== 'object') {
        return { ok: false, reason: 'operation_memory 返回不是结构化对象' }
      }
      if (result.status !== 'ok') {
        return { ok: false, reason: String(result.message ?? '内核报告 operation_memory 失败') }
      }
      if (!Array.isArray(result.env_tools)) {
        return { ok: false, reason: 'recover 未返回 env_tools，不可当作「没有环境事实」' }
      }
      if (result.env_tools.length === 0) {
        return { ok: false, reason: 'recover 返回 0 项环境事实，不可当作「环境事实」正面结论' }
      }
      if (result.resources === null || typeof result.resources !== 'object') {
        return { ok: false, reason: 'recover 未返回 resources 统计' }
      }
      if (result.tool !== 'coderef_operation_memory') {
        return { ok: false, reason: '返回体 tool 字段与调用工具不一致' }
      }
      return { ok: true, summary: `恢复 ${result.env_tools.length} 项环境事实` }
    },
    // Gate 4: render for the model, using only verified kernel fields.
    render: result => {
      // render 是可被单独调用的：缺 env_tools 的输入不该让渲染层抛异常。
      const envTools = result?.env_tools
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
    },
  }
}
