/**
 * coderef_task_list: 把任务队列按优先级渲染成人话给模型看。
 *
 * 这是一张只读的「看队列」工具：数据来源是注入的 taskQueue.list()，
 * 不是 Python 内核（内核没有 coderef_task_list 这个 handler）。它只回答
 * 「有哪些卡 / 哪张已领 / 谁领的」，不领取、不执行、不写任何文件。
 *
 * createKernelTool 的第 2 道闸固定是 backend.call()。为了走同一条
 * buildArgs → call → assert → render 的流水线，这里用一层本地适配把
 * taskQueue.list() 变成该工具名的一次「调用」返回；其他工具名原样
 * 透传给真 backend，绝不截胡。卡身份沿用 work_item_id，优先级沿用
 * tier，领取者沿用 task-queue.list() 的 claimedBy；不发明
 * task_card_id / queue_id / 卡内 status。
 */

/** 模型可见的工具名，也是本地适配识别的调用名。 */
export const TASK_LIST_TOOL = 'coderef_task_list'

/**
 * @param {{
 *   backend: any,
 *   projectRoot: string | (() => string),
 *   taskQueue: ReturnType<typeof import('../../skill/task-queue.js').createTaskQueue> | null,
 *   timeoutMs?: number,
 * }} ctx
 */
export function taskListToolSpec({ backend, projectRoot, taskQueue, timeoutMs = 60_000 }) {
  const root = typeof projectRoot === 'function' ? projectRoot : () => projectRoot

  /**
   * 本工具的数据源是队列，不是内核。queueBackend 只处理自己的工具名；
   * 真 backend 仍是 ctx 里的那一个，其他调用原样转发。
   */
  const queueBackend = {
    call: async (name, args, options) => {
      if (name !== TASK_LIST_TOOL) {
        if (backend === null || typeof backend?.call !== 'function') {
          return { tool: name, error: '内核不可用（没有可用的 backend）' }
        }
        return backend.call(name, args, options)
      }
      if (taskQueue === null || typeof taskQueue?.list !== 'function') {
        // 未启用不是错误：给模型一个明确的 enabled:false，而不是让它读成
        // “工具坏了”或“队列是空的”。本工具仍然可回答“为什么没有卡”。
        return {
          tool: name,
          project_path: root(),
          enabled: false,
          reason: 'coderef-dsh 任务队列未启用（taskQueue 未注入）',
          cards: [],
        }
      }
      // list() 已按 L0 → L1 → L2 排好序并附上 claimedBy；这里不重排、不改名。
      return { tool: name, project_path: root(), cards: taskQueue.list() }
    },
  }

  return {
    name: TASK_LIST_TOOL,
    description: [
      '列出当前可领取的任务卡：按优先级 L0 → L1 → L2 排列，并标明每张卡是否已被领取、领取者是谁。',
      '子 agent 想自己选活时调用它；看队列不等于已领取，要执行仍需先领取对应 work_item_id。',
      '这是只读查询，不领取、不执行、不改任何文件。',
      '未启用时返回 enabled:false 与原因，不当作错误；这不是“队列为空”。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    kernelTool: TASK_LIST_TOOL,
    timeoutMs,
    // scan-list 曾把 backend 解构出来却没交给 createKernelTool，真实调用全挂在
    // 「内核不可用」。这里显式把 backend（本地适配）、projectRoot、taskQueue
    // 都放进 ctx，四道闸都能拿到。
    ctx: { backend: queueBackend, projectRoot: root, taskQueue },
    // Gate 1：模型没有参数要映射；project_path 只来自运行时 root。
    // action 不在参数表里：真给了就必须是 'list'，其余一律报错，不静默当成 list
    // （静默降级会让调用方以为执行了自己的动作，实际只读了一遍队列）。
    buildArgs: args => {
      if (args?.action !== undefined && args.action !== 'list') {
        throw new Error(`coderef_task_list 只支持 action=list；收到 ${JSON.stringify(args.action)}。`)
      }
      return { project_path: root() }
    },
    // Gate 3：非结构化返回、数据源报错、缺 cards 或卡缺身份字段，一律不放行。
    // 空数组是合法的「队列当前为空」，不算错误。
    assert: result => {
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        return { ok: false, reason: 'task_list 返回不是结构化对象' }
      }
      if (typeof result.error === 'string' && result.error.length > 0) {
        return { ok: false, reason: result.error }
      }
      if (result.enabled === false) {
        return { ok: true, summary: '任务队列未启用（enabled:false）' }
      }
      if (result.tool !== TASK_LIST_TOOL) {
        return { ok: false, reason: '返回体 tool 字段与调用工具不一致' }
      }
      if (!Array.isArray(result.cards)) {
        return { ok: false, reason: 'task_list 未返回 cards 数组，不可当作「队列为空」' }
      }
      for (const card of result.cards) {
        if (card === null || typeof card !== 'object') {
          return { ok: false, reason: 'cards 中存在非对象条目' }
        }
        if (typeof card.work_item_id !== 'string' || card.work_item_id.length === 0) {
          return { ok: false, reason: 'cards 中存在缺少 work_item_id 的条目' }
        }
        if (typeof card.tier !== 'string' || card.tier.length === 0) {
          return { ok: false, reason: 'cards 中存在缺少 tier 的条目' }
        }
      }
      return { ok: true, summary: `列出 ${result.cards.length} 张任务卡（按优先级）` }
    },
    // Gate 4：只渲染白名单字段的人话，不倒大 JSON，不输出 status 之类新字段。
    render: result => {
      if (result?.enabled === false) {
        return [{
          type: 'text',
          text: [
            '[任务队列] 未启用：本次没有任务卡可看。',
            `原因：${typeof result.reason === 'string' && result.reason.length > 0 ? result.reason : 'taskQueue 未注入'}。`,
            '这是配置决定，不是错误；要使用任务队列，请在插件配置里启用 taskQueue。',
          ].join('\n'),
        }]
      }
      // render 是可被单独调用的：缺 cards 的输入不该让渲染层抛异常。
      const cards = result?.cards
      if (!Array.isArray(cards)) {
        return [{ type: 'text', text: '这次没有可展示的任务卡。' }]
      }
      const lines = [
        `[任务队列] 共 ${cards.length} 张任务卡（优先级 L0 → L1 → L2）`,
        ...cards.map((card, index) => {
          const owner = typeof card.claimedBy === 'string' ? card.claimedBy.trim() : ''
          const state = owner.length > 0
            ? `已领取（领取者：${owner}）`
            : '可领取（尚未领取）'
          return `${index + 1}. work_item_id=${card.work_item_id} | tier=${card.tier} | ${state}`
        }),
        '提示：查看队列不算领取；要执行请先领取对应 work_item_id。',
      ]
      return [{ type: 'text', text: lines.join('\n') }]
    },
  }
}
