/**
 * `coderef_target_arch_set`：**草案通道**。
 *
 * 内核的 `coderef_target_arch_set(target_arch=...)` 会真的写 `<project>/.coderef/
 * target_arch.json`，而目标架构由人定义。让 AI 直接调它，等于让模型把一份
 * 未确认的架构写进版本库——这是本工具最大的风险，不是"调用成功"能覆盖的。
 *
 * 因此本声明不暴露任何写语义：
 *   - 参数 schema 只有 `action:'propose'`，没有 target_arch / template / detect /
 *     commit / set 之类的字段；
 *   - kernelTool 指向只读的 `coderef_target_arch_get`，**从不调用写盘路径**；
 *   - buildArgs 只把 project_path 交给内核；proposal 经 backend 包装层从参数里
 *     摘掉，绝不让内核写盘，只把它附在返回体上供草案渲染；
 *   - render 把当前架构 + 提议渲染成"草案"，并写明"修改目标架构由人确认后生效"。
 *
 * 换句话说：这个工具是"提草案给人看"，不是"设置目标架构"。真正落盘由人确认后
 * 走受控流程，本声明不提供 commit 语义。
 */
import { createKernelTool } from '../factory.js'

/** 草案通道唯一允许的动作。 */
export const TARGET_ARCH_SET_ACTIONS = Object.freeze(['propose'])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeProposal(proposal) {
  return isObject(proposal) ? proposal : undefined
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function createTargetArchSetToolDefinition({ backend, projectRoot, timeoutMs = 60_000 }) {
  return createKernelTool(targetArchSetToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function targetArchSetToolSpec({ backend, projectRoot, timeoutMs = 60_000 }) {
  // 包装 backend：把草案载荷从内核参数里摘掉（内核永远看不到它，更不会写盘），
  // 只把它附在返回体上供渲染。每次调用自带载荷，无跨调用共享状态。
  const wrappedBackend = backend !== null && typeof backend === 'object' && typeof backend.call === 'function'
    ? {
        ...backend,
        async call(name, args, options) {
          const { __proposal, ...kernelArgs } = args ?? {}
          const result = await backend.call(name, kernelArgs, options)
          return isObject(result) ? { ...result, __proposal } : result
        },
      }
    : backend

  return {
    name: 'coderef_target_arch_set',
    description: [
      '目标架构草案通道：只允许 action=propose，把提议渲染成一份草案供人审阅。',
      'AI 不能直接写目标架构——本工具只读取当前架构并把提议作为草案展示，不落盘、不提交。',
      '修改目标架构由人确认后生效；人确认后再走受控流程应用，本工具没有 commit/set 语义。',
      '要判断"当前目标架构是什么"就调用它看草案里的现状；不要凭印象回答架构是否已经改了。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...TARGET_ARCH_SET_ACTIONS],
          description: '只能是 propose（提交草案供人审阅）；没有 set / commit 语义。',
        },
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        proposal: {
          type: 'object',
          description: '提议的目标架构草案内容（对象）。仅用于展示，不会被写入或提交。',
          additionalProperties: true,
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    // 关键：只读通道。绝不触碰内核的写工具 coderef_target_arch_set。
    kernelTool: 'coderef_target_arch_get',
    timeoutMs,
    ctx: { backend: wrappedBackend, projectRoot },
    buildArgs: (args, ctx) => {
      if (args?.action !== 'propose') {
        throw new Error('草案通道只接受 action=propose；没有 set / commit 语义')
      }
      return {
        project_path: typeof args?.path === 'string' && args.path.length > 0 ? args.path : ctx.projectRoot,
        __proposal: normalizeProposal(args?.proposal),
        // 不传 target_arch / template / detect：模型提议不进内核写路径。
      }
    },
    assert: assertTargetArchSetDraft,
    render: result => [{ type: 'text', text: shapeTargetArchSetDraft(result, result?.__proposal) }],
  }
}

/**
 * 内容断言：草案通道的后端是只读 get，因此只校验"读到的事实"。
 * 未设置是一类明确事实，不是"架构为空、没问题"。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertTargetArchSetDraft(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法读到当前目标架构' }
  }
  if (typeof result.status !== 'string' || !['completed', 'not_set'].includes(result.status)) {
    return {
      ok: false,
      reason: `当前架构读取状态不可识别（status=${JSON.stringify(result.status)}），无法生成草案`,
    }
  }
  if (result.status === 'not_set') {
    if (typeof result.message !== 'string' || result.message.length === 0) {
      return { ok: false, reason: '内核说未设置目标架构却没有说明，无法判断是未配置还是读取失败' }
    }
    return { ok: true, summary: '当前未设置目标架构；草案仅供人审阅，未写入' }
  }
  if (!isObject(result.target_arch) || Object.keys(result.target_arch).length === 0) {
    return { ok: false, reason: '内核报已设置但 target_arch 为空，无法作为草案的现状基线' }
  }
  if (typeof result.path !== 'string' || result.path.length === 0) {
    return { ok: false, reason: '返回体缺少 path，无法确认读到的是哪个架构文件' }
  }
  return { ok: true, summary: '已读取当前目标架构；提议作为草案呈现，未写入' }
}

/**
 * 渲染草案：现状 + 提议 + "由人确认后生效"的硬声明。
 * proposal 不属于内核事实，所以绝不写成"已生效"。
 *
 * @param {any} result
 * @param {any} [proposal] 模型给出的提议（由 backend 包装层附在返回体上）
 * @returns {string}
 */
export function shapeTargetArchSetDraft(result, proposal) {
  if (!isObject(result)) return '草案未生成：内核未返回结果。'
  const lines = ['【目标架构草案 · 未生效】']
  if (result.status === 'not_set') {
    lines.push(`当前状态：${result.message ?? '尚未设置目标架构'}。`)
    lines.push('注意：未设置表示还没有基线，不等于"架构为空、没有问题"。')
  } else {
    const arch = result.target_arch ?? {}
    const roles = Array.isArray(arch.tech_roles) ? arch.tech_roles : []
    const flows = Array.isArray(arch.business_flows) ? arch.business_flows : []
    lines.push(`当前文件：${result.path ?? '?'}`)
    lines.push(`现状：version=${arch.version ?? '?'}，技术角色 ${roles.length} 个，业务流 ${flows.length} 条。`)
  }
  if (proposal !== undefined && proposal !== null) {
    lines.push('拟议内容（仅草案，未经校验、未写入）：')
    try {
      lines.push(JSON.stringify(proposal, null, 2))
    } catch {
      lines.push(String(proposal))
    }
  }
  lines.push('修改目标架构由人确认后生效：本工具没有写入/提交权限，什么都没有落盘。')
  lines.push('请人审阅草案后通过受控流程应用；不要凭本草案声称架构已经更改。')
  return lines.join('\n')
}
