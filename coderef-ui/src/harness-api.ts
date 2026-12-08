// React hooks 经本文件收敛：业务源码不出现 'react' 字面量。
import { useState } from 'react'

/**
 * harness-api —— coderef-ui 中唯一允许 import 上游内部包的文件。
 *
 * 纪律（特别设定文档.md:315-319 / L2 收敛版 §2）：
 *   - 本文件之外（src/index.js、src/client/index.js 等业务代码）不得出现
 *     任何上游包名字面量；一切上游类型/常量必须先在此收敛再二次导出。
 *   - 升级 dsh 时只修本文件，业务代码零改动。
 *
 * 本波（M0 骨架）收敛范围：① slot 注册面 + ② Remote 面（预留）+ ④ 侧栏类型面（预留）。
 * ③ sessionQuery / ⑤ bundle 组合面的运行时部分本波不涉及；⑤ 的 patch id 常量
 * 集中在此是为了避免字符串散落。
 */

// ── ① slot 注册面 ────────────────────────────────────────────────────────────
// 证据：packages/client/ui-tool/src/client/apply.ts:2,4-8,37-45
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots'

/** 业务代码使用的 Client Context 别名——不暴露上游类型名。 */
export type PlugContext = ClientContext

/** slot 名常量（唯一真源）；业务代码只引用本常量，不写裸字符串。 */
export const SLOT = {
  /** 对话消息树：toolview 注册点（slot-catalog.ts:5971）。 */
  TOOL_CALL_TOOLVIEW: 'tool.call.toolview',
  /** 消息树宿主节点（apply.ts:37-45）。 */
  CONVERSATION_CHAT_NODE: 'conversation.chat.node',
} as const

export type SlotName = (typeof SLOT)[keyof typeof SLOT]

/** toolview 注册参数的最小形状；避免业务代码依赖上游类型名。 */
export interface ToolViewRegistration {
  name: typeof SLOT.TOOL_CALL_TOOLVIEW
  key: string
  locale?: string
  inject?: unknown
}

/**
 * 对 ctx.slots 的薄封装：inject/register 只在本地出现，业务侧拿到的是
 * 无上游字样的函数。effect key 由调用方给出，保证注册可清理。
 */
export const slots = {
  /** 在指定 slot 下延迟注册一个条目（ctx.slots.inject + ctx.slots.register）。 */
  inject(ctx: PlugContext, name: SlotName, factory: () => unknown, effectKey: string): void {
    ctx.effect(() => ctx.slots.inject(name, factory), effectKey)
  },
  /** 直接注册一个条目；返回上游 register 的结果，交由 inject 工厂返回。 */
  register(ctx: PlugContext, registration: ToolViewRegistration, component: unknown): unknown {
    return (ctx.slots.register as (params: ToolViewRegistration, view: unknown) => unknown)(registration, component)
  },
}

// ── ② Remote 面（M0 仅预留，运行时不消费）────────────────────────────────────
// 证据：apply.ts:3,5,31-34；packages/api/remotes/src/client/index.ts:201-213
import type { RemoteHostFacts } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'

export type { RemoteHostFacts }

/** 四个预留的 Remote 面名字；M2 接窄桥时才在本文件补运行时实现。 */
export const REMOTE_FACE = {
  HOST: '$host',
  ON: '$on',
  STREAM: '$stream',
  MOUNT: '$mount',
} as const

// ── ④ 侧栏类型面（M0 仅预留，M1 才使用）──────────────────────────────────────
// 证据：ui-sidebar-terminal/src/client/index.ts:5,7-12；src/client/face.ts:20-25
import type { SidebarRightTabParamsMap, TabId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'

export type TabParamsMap = SidebarRightTabParamsMap
export type { TabId }

// ── ⑤ 中随业务散落的字符串常量（唯一真源）───────────────────────────────────
/** cordis.patch.yml 中本 bundle 的行 id，业务代码/工具脚本共用。 */
export const PATCH_ROW_ID = '@local/dsh-coderef-ui'

// ── ⑥ 侧栏面（M1：常驻侧边助理）──────────────────────────────────────────────
// 证据：packages/client/ui-sidebar-terminal/src/client/index.ts:24,72-75,93-102
// 信号：sidebarRightTabs.register / sidebarRight.registerCloseHandler / 三处 slot。
// 全部是 pre-stable，收敛在本文件；业务代码只引用 SIDEBAR 常量与 sidebar 封装。

/** 侧栏 slot 名与 tab kind（唯一真源）。 */
export const SIDEBAR = {
  /** tab 类型 id；注册后右侧栏可打开这个标签页。 */
  TAB_KIND: 'coderef-assistant',
  /** 开始页入口。 */
  GUIDE_SLOT: 'sidebar.right.tab.guide.entry',
  /** 标签页正文。 */
  PANE_SLOT: 'sidebar.right.pane.tab',
  /** 标签页标题。 */
  TITLE_SLOT: 'sidebar.right.pane.tab.title',
} as const

export type SidebarSlotName = (typeof SIDEBAR)[keyof typeof SIDEBAR]

/**
 * 侧栏的薄封装。业务侧拿到的是无上游字样的函数：
 * 注册 tab 类型、往侧栏 slot 注册组件、清理。
 */
export const sidebar = {
  /** 注册一个右侧栏 tab 类型（sidebarRightTabs.register）。 */
  registerType(ctx: PlugContext, spec: unknown): unknown {
    return (ctx as unknown as { sidebarRightTabs: { register(s: unknown): unknown } })
      .sidebarRightTabs.register(spec)
  },

  /** 在侧栏 slot 下延迟注册一个条目；effect key 由调用方给出。 */
  injectSlot(ctx: PlugContext, name: SidebarSlotName, factory: () => unknown, effectKey: string): void {
    ctx.effect(() => ctx.slots.inject(name, factory), effectKey)
  },

  /** 直接注册一个侧栏条目，交由 inject 工厂返回。 */
  registerSlot(ctx: PlugContext, registration: unknown, component: unknown): unknown {
    return (ctx.slots.register as (params: unknown, view: unknown) => unknown)(registration, component)
  },
}

// ── ⑦ 会话面（M2：侧栏能往会话发话）──────────────────────────────────────────
// 证据：packages/api/session-controller/lib/types/client/contract/session.d.ts:81,93
//   beginSubmission(input) -> { requestId, abandon() }
//   prompt(content: PromptContentPart[], mode, signal?, requestId?)
// 这是 Client 让"模型去调工具"的唯一合法路径——Client 不能直接调 Host 工具。

/** 会话消息的最小形状（只取本插件要用的两个方法）。 */
export interface SessionPromptFace {
  beginSubmission(input: { mode: 'queue' | 'steer'; text: string; attachments: readonly unknown[] }): {
    requestId: unknown
    abandon(): void
  }
  prompt(
    content: readonly { type: 'text'; text: string }[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    requestId?: unknown,
  ): Promise<unknown>
}

export type SendPromptResult = { ok: true } | { ok: false; error: string }

/** 往会话发一条纯文本消息；模型会自己决定调哪个工具。 */
export async function sendPrompt(session: SessionPromptFace, text: string, mode: 'queue' | 'steer' = 'queue'): Promise<SendPromptResult> {
  if (typeof session?.beginSubmission !== 'function' || typeof session?.prompt !== 'function') {
    return { ok: false, error: '这个会话还不支持发消息' }
  }
  let handle: { requestId: unknown; abandon(): void } | undefined
  try {
    handle = session.beginSubmission({ mode, text, attachments: [] })
    await session.prompt([{ type: 'text', text }], mode, undefined, handle.requestId)
    return { ok: true }
  } catch (error) {
    try { handle?.abandon() } catch { /* 放弃 echo 失败不影响上报 */ }
    return { ok: false, error: String((error as { message?: string })?.message ?? error) }
  }
}

/** 侧栏组件用的本地状态 hook（经本文件二次导出）。 */
export { useState }
