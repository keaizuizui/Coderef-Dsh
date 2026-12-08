/**
 * 后台任务的「停」与「看」：`coderef_task_cancel` / `coderef_task_status`。
 *
 * 为什么需要它（盘点第 8 号缺口）：
 * 5.x 就有 `coderef_task_cancel`，内核里实现完整（core/mcp_server.py 的 `_task_cancel`），
 * 但 6.x 插件的工具表里**一条声明都没有**——模型根本看不到这个工具。
 * 结果：后台任务一旦跑起来，用户只能干等或重启宿主。
 * 「查得到、停不了」比「查不到」更难受，因为它明确告诉你有事在跑，却不给你停的把手。
 *
 * 两个工具必须成对出现，理由很实际：
 *   cancel 是**协作式**取消——它只在任务的下一个阶段汇报点生效，不是立刻杀线程。
 *   所以取消之后必须能查最终状态，否则用户不知道到底停了没有。
 *   只给 cancel 不给 status，等于给了一个「按了不知道有没有用」的按钮。
 *
 * 四处刻意的诚实（都是踩过的坑）：
 *   1. 「已请求取消」不等于「已停止」。内核原文就是这么说的，这里不改口。
 *   2. 任务已经结束也照样回答，并给出它**真实终态**（完成/出错/已取消），
 *      不因为「没什么可取消」就报错——用户看到报错只会以为命令下错了。
 *   3. 任务不存在就直说，不假装成功。
 *   4. 内核有时回 JSON 字符串而不是对象，两种都认。
 */

/** 内核认的终态词。 */
const TERMINAL = new Set(['completed', 'cancelled', 'error', 'failed'])

/** 内核有时回字符串，统一成对象；解析不了返回 null。 */
function asObject(raw) {
  if (raw !== null && typeof raw === 'object') return raw
  try {
    const value = JSON.parse(String(raw))
    return value !== null && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

/**
 * @param {object} options
 * @param {{ call: Function }} options.backend
 * @param {() => string} options.projectRoot
 * @returns {any} 工厂规格
 */
export function taskCancelToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  return {
    name: 'coderef_task_cancel',
    kernelTool: 'coderef_task_cancel',
    description: [
      '停掉一个还在跑的后台任务（比如大项目的审计、建图）。',
      '长任务卡住时用它，不用重启宿主。',
      '注意：这是「请求取消」，任务会在下一个阶段汇报点自己收尾，不是立刻断掉；',
      '所以停完之后用 coderef_task_status 查一下最终状态。',
      '任务已经结束也会如实给出它的结果（完成/出错/已取消），不算出错。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: '要停的任务 id（启动任务时返回的，或 coderef_task_status 里看到的）。',
        },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    ctx: { backend, projectRoot },
    timeoutMs,
    buildArgs: (args, ctx) => {
      const taskId = typeof args?.task_id === 'string' ? args.task_id.trim() : ''
      if (taskId.length === 0) {
        throw new Error('缺少 task_id：不知道要停哪一个')
      }
      return { project_path: ctx.projectRoot, task_id: taskId }
    },
    assert: result => {
      const value = asObject(result)
      if (value === null) {
        return { ok: false, reason: '内核没有给出可读的回答，无法确认任务停没停。' }
      }
      if (typeof value.error === 'string' && value.error.length > 0) {
        return { ok: false, reason: `内核没有找到这个任务：${value.error}` }
      }
      const status = String(value.status ?? '').trim()
      if (status.length === 0) {
        return { ok: false, reason: '内核回答里没有状态，无法确认这次取消有没有生效。' }
      }
      // 「已请求取消」与「已经结束」是两种结果，摘要说清是哪种
      const settled = status !== 'cancelled' || /无需取消|已结束/.test(String(value.message ?? ''))
      return {
        ok: true,
        summary: settled ? `${status}（任务已结束）` : `${status}（已请求取消，等它自己收尾）`,
      }
    },
    render: result => {
      const value = asObject(result) ?? {}
      const status = String(value.status ?? '').trim()
      const message = String(value.message ?? '').trim()
      const settled = status !== 'cancelled' || /无需取消|已结束/.test(message)
      const head = settled
        ? `这个任务已经结束了（${status}），不用再停。`
        : `已请求停止（${status}）。它会在下一个阶段自己收尾，稍后用 coderef_task_status 确认一下。`
      return [{ type: 'text', text: message.length > 0 ? `${head}\n${message}` : head }]
    },
  }
}

/**
 * @param {object} options
 * @param {{ call: Function }} options.backend
 * @param {() => string} options.projectRoot
 * @returns {any} 工厂规格
 */
export function taskStatusToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  return {
    name: 'coderef_task_status',
    kernelTool: 'coderef_task_status',
    description: [
      '查一个后台任务现在到哪了（或它最后的结果）。',
      '取消之后也用它确认到底停没停——取消只是「请求」，不是立刻生效。',
      '不给 task_id 时列出现在还在跑的任务。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        task_id: {
          type: 'string',
          description: '要查的任务 id；留空则列出还在跑的任务。',
        },
      },
      required: [],
      additionalProperties: false,
    },
    ctx: { backend, projectRoot },
    timeoutMs,
    buildArgs: (args, ctx) => {
      const taskId = typeof args?.task_id === 'string' ? args.task_id.trim() : ''
      // 内核的 status 支持不传 id（列全部），所以这里不强制
      return taskId.length > 0
        ? { project_path: ctx.projectRoot, task_id: taskId }
        : { project_path: ctx.projectRoot }
    },
    assert: result => {
      const value = asObject(result)
      if (value === null) {
        return { ok: false, reason: '内核没有给出可读的回答，无法确认任务状态。' }
      }
      if (typeof value.error === 'string' && value.error.length > 0) {
        return { ok: false, reason: `内核没有找到这个任务：${value.error}` }
      }
      // 不传 id 时内核回的是一个列表，那种回答也算有效
      if (Array.isArray(value.tasks) || Array.isArray(value.running)) {
        return { ok: true, summary: '已列出在跑的任务' }
      }
      const status = String(value.status ?? '').trim()
      if (status.length === 0) {
        return { ok: false, reason: '内核回答里没有状态，无法确认任务跑到哪了。' }
      }
      return { ok: true, summary: status }
    },
    render: result => {
      const value = asObject(result) ?? {}
      const list = Array.isArray(value.tasks) ? value.tasks : Array.isArray(value.running) ? value.running : null
      if (list !== null) {
        if (list.length === 0) return [{ type: 'text', text: '现在没有在跑的后台任务。' }]
        const rows = list.slice(0, 10).map(item => {
          const id = String(item?.task_id ?? item?.id ?? '?')
          const st = String(item?.status ?? '?')
          return `  ${id} · ${st}`
        })
        return [{ type: 'text', text: [`有 ${list.length} 个任务：`, ...rows].join('\n') }]
      }
      return [{ type: 'text', text: describeStatus(value) }]
    },
  }
}

/** 把内核的状态回答翻成一句人话。 */
function describeStatus(parsed) {
  const status = String(parsed?.status ?? '').trim()
  const message = String(parsed?.message ?? '').trim()
  const progress = parsed?.progress
  const label = {
    running: '还在跑',
    completed: '跑完了',
    cancelled: '已取消',
    error: '出错了',
    failed: '出错了',
  }[status] ?? (status.length > 0 ? `状态是「${status}」` : '状态未知')

  const bits = [label]
  if (typeof progress === 'string' && progress.trim().length > 0) bits.push(progress.trim())
  if (TERMINAL.has(status) && typeof parsed?.result === 'string' && parsed.result.length > 0) {
    bits.push(parsed.result.slice(0, 200))
  }
  if (message.length > 0) bits.push(message)
  return bits.join('，')
}
