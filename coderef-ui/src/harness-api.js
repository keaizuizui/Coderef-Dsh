// React hooks 经本文件收敛：业务源码不出现 'react' 字面量。
import { createElement, useEffect, useRef, useState } from 'react'

// 宿主注入的 createElement 原样再导出：卡片层的元素形状必须与宿主的 React 同版本。
// （React 19 只认 react.transitional.element，手搓 18 形状会被当普通对象渲染而报 #525。）
export { createElement }

/**
 * harness-api 的运行时镜像 —— 与 harness-api.ts 同步。
 *
 * dsh 的 client loader 把插件入口打包成单文件 client.js；本插件未走打包流程，
 * 浏览器侧只加载 .js，无法解析 .ts 扩展名与未打包的相对 import。故把
 * harness-api.ts 的运行时导出以纯 JS 复刻于此，供 client/index.js 直接 import。
 *
 * 同步纪律：改动本文件时必须逐项核对 harness-api.ts 的运行时导出
 * （SLOT / slots / REMOTE_FACE / PATCH_ROW_ID），保持两边语义一致。
 * 本文件不含任何上游包名；上游类型仍只在 harness-api.ts 中以 import type 收敛。
 */

/**
 * Client Context 的 JSDoc 类型别名（类型-only，运行时不存在该导出；
 * 与 harness-api.ts 的 PlugContext 语义对齐）。
 * @typedef {{
 *   effect: (fn: () => void, key: string) => void,
 *   slots: {
 *     inject: (name: string, factory: () => unknown) => unknown,
 *     register: (registration: object, component: unknown) => unknown
 *   }
 * }} PlugContext
 */

/** 业务代码使用的 slot 名常量（唯一真源）；与 harness-api.ts 同步。 */
export const SLOT = {
  TOOL_CALL_TOOLVIEW: 'tool.call.toolview',
  CONVERSATION_CHAT_NODE: 'conversation.chat.node',
}

/**
 * 对 ctx.slots 的薄封装（与 harness-api.ts 同步）：
 * inject/register 只在本地出现，业务侧拿到的是无上游字样的函数。
 */
export const slots = {
  /** 在指定 slot 下延迟注册一个条目（ctx.slots.inject + ctx.slots.register）。 */
  inject(ctx, name, factory, effectKey) {
    ctx.effect(() => ctx.slots.inject(name, factory), effectKey)
  },
  /** 直接注册一个条目；返回上游 register 的结果，交由 inject 工厂返回。 */
  register(ctx, registration, component) {
    return ctx.slots.register(registration, component)
  },
}

/** 四个预留的 Remote 面名字（M0 仅预留，运行时不消费）；与 harness-api.ts 同步。 */
export const REMOTE_FACE = {
  HOST: '$host',
  ON: '$on',
  STREAM: '$stream',
  MOUNT: '$mount',
}

/** cordis.patch.yml 中本 bundle 的行 id（业务代码/工具脚本共用）；与 harness-api.ts 同步。 */
export const PATCH_ROW_ID = '@local/dsh-coderef-ui'

// ── ⑥ 侧栏面（M1：常驻侧边助理）；与 harness-api.ts 同步 ─────────────────────
// 证据：packages/client/ui-sidebar-terminal/src/client/index.ts:24,72-75,93-102

/** 侧栏 slot 名与 tab kind（唯一真源）。 */
export const SIDEBAR = {
  TAB_KIND: 'coderef-assistant',
  GUIDE_SLOT: 'sidebar.right.tab.guide.entry',
  PANE_SLOT: 'sidebar.right.pane.tab',
  TITLE_SLOT: 'sidebar.right.pane.tab.title',
}

/** 侧栏薄封装：业务代码只调用这三个函数，不出现上游字样。 */
export const sidebar = {
  registerType(ctx, spec) {
    return ctx.sidebarRightTabs.register(spec)
  },
  injectSlot(ctx, name, factory, effectKey) {
    ctx.effect(() => ctx.slots.inject(name, factory), effectKey)
  },
  registerSlot(ctx, registration, component) {
    return ctx.slots.register(registration, component)
  },
}

// ── ⑦ 会话面（M2：侧栏能往会话发话）；与 harness-api.ts 同步 ─────────────────
// 证据：session.d.ts:81,93 —— beginSubmission 拿 requestId，prompt 发文本。
// Client 不能直接调 Host 工具，这是让"模型去调工具"的唯一合法路径。

/**
 * 往会话发一条纯文本消息；模型会自己决定调哪个工具。
 * @param {any} session ISession（ctx.sessions.binding(sessionId).session）
 * @param {string} text 消息正文
 * @param {'queue'|'steer'} [mode]
 * @returns {Promise<{ok:true}|{ok:false,error:string}>}
 */
export async function sendPrompt(session, text, mode = 'queue') {
  if (typeof session?.beginSubmission !== 'function' || typeof session?.prompt !== 'function') {
    return { ok: false, error: '这个会话还不支持发消息' }
  }
  let handle
  try {
    handle = session.beginSubmission({ mode, text, attachments: [] })
    await session.prompt([{ type: 'text', text }], mode, undefined, handle.requestId)
    return { ok: true }
  } catch (error) {
    try { handle?.abandon() } catch { /* 放弃 echo 失败不影响上报 */ }
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/** 侧栏组件用的本地状态 hook（经本文件二次导出）。 */
export { useEffect, useRef, useState }
