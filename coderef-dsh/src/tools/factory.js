/**
 * Kernel tool factory: one declaration per kernel tool, one file for all of them.
 *
 * The kernel exposes 59 tools whose answers do not agree on a shape: some answer
 * `{status:'ok',...}`, some `{ok:true,...}`, some a bare data object, some a
 * string. Hand-writing a file per tool would mean 59 copies of the same four
 * steps — map the arguments, call the kernel, check the answer, render it — and
 * 59 places to forget the third one.
 *
 * The third step is the one that matters. "The call did not throw" is not
 * evidence that the call produced anything: `coderef_arch_audit` answers
 * `health:10` ("优秀") on a graph with zero CALLS edges, `coderef_gov_issues`
 * answers "0 issues" for a project that never had a governance cycle, and six
 * tools accept a path that does not exist and *create* it. So every tool
 * declares what a meaningful answer looks like, and the factory refuses to hand
 * an answer to the model that has not passed that check. A missing assertion is
 * a failure too — never a silent pass.
 */

import { kernelErrorReason } from './registry.js'

/** Kernel-call timeout used when a declaration does not set one. */
const DEFAULT_TIMEOUT_MS = 120_000

/** Every structured failure starts with this, so one grep finds them all. */
const FAILURE_PREFIX = 'coderef 工具 '

/**
 * @typedef {object} KernelToolContext
 * @property {string | (() => string)} projectRoot absolute path of the project under analysis
 * @property {{ call: (name: string, args?: any, options?: any) => Promise<any> }} backend kernel bridge
 */

/**
 * @typedef {object} KernelToolVerdict
 * @property {boolean} ok whether the kernel answer may be shown to the model
 * @property {string} [reason] why it may not; shown to the model verbatim
 * @property {string} [summary] one-line digest of a trustworthy answer
 */

/**
 * @typedef {object} KernelToolSpec
 * @property {string} name model-visible tool name
 * @property {string} description what the tool is for, in the model's language
 * @property {Record<string, any>} parameters JSON Schema of the model's arguments
 * @property {string} [kernelTool] kernel-side tool name; defaults to `name`
 * @property {(args: any, ctx: KernelToolContext) => any} buildArgs model arguments -> kernel arguments
 * @property {(args: any, exec: any, ctx: KernelToolContext) => any} [resolveArgs] optional argument resolver,
 *   called on every call with the host `exec`. Defaults to resolving the session's
 *   intent binding before handing it to `buildArgs`. Never defaults to L0.
 * @property {(result: any) => KernelToolVerdict} assert content assertion; decides whether the answer is meaningful
 * @property {(args: any, exec: any, ctx: KernelToolContext) => Promise<{ result: any } | { error: string } | null | undefined> | { result: any } | { error: string } | null | undefined} [handle] optional local handler:
 *   called before the kernel path. Returning `null`/`undefined` means "not handled, fall through
 *   to the kernel as usual"; returning `{ result }` skips the kernel and hands `result` to the
 *   same `assert` / `render` steps; returning `{ error }` fails the call with that reason.
 *   Declarations that omit `handle` behave exactly as before (zero impact on other tools).
 * @property {(result: any, args?: any) => Array<{ type: string, text?: string }>} [render] kernel answer -> model content
 * @property {number} [timeoutMs] kernel-call timeout in milliseconds
 * @property {boolean} [requiresAnswer] the call needs an answer from the user
 * @property {KernelToolContext} [ctx] runtime context handed to `buildArgs`
 * @property {KernelToolContext['backend']} [backend] shorthand for `ctx.backend`
 * @property {KernelToolContext['projectRoot']} [projectRoot] shorthand for `ctx.projectRoot`
 */

/**
 * @typedef {object} KernelToolOutcome
 * @property {boolean} isError whether the call failed
 * @property {Array<{ type: string, text?: string }>} content model-facing content blocks
 * @property {{ message: string }} [error] failure reason, when `isError`
 * @property {string} [summary] digest reported by the assertion, on success
 */

/**
 * Build one model-facing tool out of a declaration.
 *
 * The returned `call` is the whole forwarder: it maps the arguments, calls the
 * kernel, applies the content assertion and renders the answer. It never
 * throws for a kernel-level problem — every failure comes back as a structured
 * error, because a thrown exception is indistinguishable from "the tool does
 * not exist" for the model.
 *
 * @param {KernelToolSpec} spec tool declaration
 * @returns {{ definition: any, call: (args?: any, ctx?: KernelToolContext) => Promise<KernelToolOutcome> }}
 */
export function createKernelTool(spec) {
  if (spec === null || typeof spec !== 'object') {
    throw new TypeError('createKernelTool 需要一个 spec 对象')
  }
  const name = typeof spec.name === 'string' && spec.name.length > 0 ? spec.name : null
  if (name === null) throw new TypeError('createKernelTool: spec.name 必须是非空字符串')
  if (typeof spec.description !== 'string' || spec.description.length === 0) {
    throw new TypeError(`createKernelTool(${name}): spec.description 必须是非空字符串`)
  }
  if (spec.parameters === null || typeof spec.parameters !== 'object') {
    throw new TypeError(`createKernelTool(${name}): spec.parameters 必须是 JSON Schema 对象`)
  }

  const kernelTool = typeof spec.kernelTool === 'string' && spec.kernelTool.length > 0 ? spec.kernelTool : name
  const timeoutMs = Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : DEFAULT_TIMEOUT_MS
  const buildArgs = typeof spec.buildArgs === 'function' ? spec.buildArgs : (args) => args
  const resolveArgs = typeof spec.resolveArgs === 'function' ? spec.resolveArgs : defaultResolveArgs
  const assertResult = typeof spec.assert === 'function' ? spec.assert : undefined
  const renderResult = typeof spec.render === 'function' ? spec.render : undefined
  const handleLocal = typeof spec.handle === 'function' ? spec.handle : undefined

  /**
   * Resolve the runtime context. The project root may be given as a provider
   * so that a caller can move the project between calls.
   * @param {KernelToolContext | undefined} raw
   * @returns {KernelToolContext}
   */
  function resolveContext(raw) {
    const source = raw ?? spec.ctx ?? {}
    const root = source.projectRoot ?? spec.projectRoot
    const projectRoot = typeof root === 'function' ? root() : root
    return {
      backend: source.backend ?? spec.backend,
      projectRoot: typeof projectRoot === 'string' ? projectRoot : '',
      // Optional: declarations that carry lineage only add the IDs when a
      // binding actually exists. Never synthesise one here.
      intentBinding: source.intentBinding ?? spec.intentBinding,
    }
  }

  /**
   * Default argument resolver. A declaration never learns about sessions: it
   * receives `ctx.intentBinding` as the resolved binding object it already
   * knows how to read. The binding *service* handed to the factory
   * (`{ current(session) }`) is resolved here, on every call, against the
   * host `exec` — the only moment a session id actually exists.
   *
   * Unbound sessions resolve to `null`, never to a default L0: a fabricated
   * task scope would poison the drift-rate denominator downstream.
   *
   * @param {any} args model arguments
   * @param {any} exec host execution context carrying `agent.session.id`
   * @param {KernelToolContext} ctx resolved runtime context
   * @returns {Promise<any>} mapped kernel arguments
   */
  async function defaultResolveArgs(args, exec, ctx) {
    const source = ctx?.intentBinding
    let binding = source ?? null
    if (source != null && typeof source.current === 'function') {
      const sessionId = exec?.agent?.session?.id
      const session = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'global'
      // `current()` reads disk, so this is async by nature. A throwing resolver
      // fails the whole call (caught by `call`) rather than inventing lineage.
      binding = await source.current(session)
      if (binding === undefined) binding = null
    }
    return buildArgs(args, { ...ctx, intentBinding: binding })
  }

  /**
   * Build the structured error every failure path returns.
   * @param {string} reason
   * @returns {KernelToolOutcome}
   */
  function failure(reason) {
    const text = `coderef 工具 ${name} 未通过内容断言：${reason}`
    return { isError: true, content: [{ type: 'text', text }], error: { message: text } }
  }

  /**
   * 本地处理器（spec.handle）明确拒绝时用：和内容断言失败一样是结构化错误，
   * 但措辞是「拒绝执行」而不是「未通过内容断言」（拒绝发生在动手之前）。
   * @param {string} reason
   * @returns {KernelToolOutcome}
   */
  function refused(reason) {
    const text = `coderef 工具 ${name} 拒绝执行：${reason}`
    return { isError: true, content: [{ type: 'text', text }], error: { message: text } }
  }

  /**
   * Run one call: map arguments, call the kernel, check the answer, render it.
   * @param {any} [args] model arguments
   * @param {any} [exec] host execution context carrying `agent.session.id`;
   *   handed to `resolveArgs` so a session-aware binding can be resolved now
   * @returns {Promise<KernelToolOutcome>}
   */
  async function call(args, exec) {
    const context = resolveContext()

    // 0. Optional local handler: actions that do not go through the kernel
    //    (e.g. a host-side registration that needs the user authorization and
    //    writes local state). `null`/`undefined` = not handled, fall through.
    //    A handled result still has to pass `assert` and goes through `render`.
    let localResult
    let localHandled = false
    if (handleLocal !== undefined) {
      let handled
      try {
        handled = await handleLocal(args ?? {}, exec, context)
      } catch (error) {
        return failure(`本地处理异常（${describeError(error)}）`)
      }
      if (handled !== undefined && handled !== null) {
        if (typeof handled !== 'object' || Array.isArray(handled)) {
          return failure('本地处理失败（handle 必须返回 null 或 { result } / { error }）')
        }
        if (typeof handled.error === 'string' && handled.error.length > 0) {
          return refused(handled.error)
        }
        if (!('result' in handled)) {
          return failure('本地处理失败（handle 必须返回 { result } 或 { error }）')
        }
        localResult = handled.result
        localHandled = true
      }
    }

    let result
    if (localHandled) {
      result = localResult
    } else {
      // 1. Model arguments -> kernel arguments. With a session-aware binding this
      //    is where lineage is resolved — at call time, not definition time.
      let mapped
      try {
        mapped = await resolveArgs(args ?? {}, exec, context)
      } catch (error) {
        return failure(`参数映射失败（${describeError(error)}）`)
      }
      if (mapped === null || typeof mapped !== 'object') {
        return failure('参数映射失败（buildArgs 必须返回对象）')
      }

      // 2. The kernel itself. A dead kernel is a fact the model must read, not a
      //    stack trace it has to guess at.
      const backend = context.backend
      if (backend === null || typeof backend !== 'object' || typeof backend.call !== 'function') {
        return failure('内核不可用（没有可用的 backend）')
      }
      try {
        result = await backend.call(kernelTool, mapped, { timeoutMs })
      } catch (error) {
        return failure(`内核调用失败（${describeError(error)}）`)
      }
    }

    // 3. 内容断言先跑：声明最懂自己的返回体。"知识图谱不存在，请先运行…"
    //    这类 `error` 字段是内核的**诚实说明**，不少声明会据此给出正确结论；
    //    在 assert 之前拦截会把它们误判成内核错误（K5 拍板：错误信封 ≠
    //    诚实失败）。所以前置闸要在 assert 判 ok:true 之后才生效——
    //    声明愿意放行时，若返回体是错误信封，才由统一闸兜底拦下。
    //    R-review-C1：这样所有声明共用同一兜底，漏判的也被覆盖，
    //    同时不误伤声明已经正确处理的诚实失败。

    // 4. The content assertion. Without it there is no way to tell a real
    //    answer from a silent empty one, so a missing assertion fails here.
    if (assertResult === undefined) {
      return failure('未声明内容断言（spec.assert 缺失）')
    }
    let verdict
    try {
      verdict = assertResult(result)
    } catch (error) {
      return failure(`内容断言执行异常（${describeError(error)}）`)
    }
    if (verdict === null || typeof verdict !== 'object') {
      return failure('内容断言未通过（assert 必须返回 { ok: boolean }）')
    }
    // Only an explicit `ok: true` passes. A verdict that omits the flag, or
    // spells it wrong, is a broken assertion — not permission to show the
    // answer.
    if (verdict.ok !== true) {
      const reason = typeof verdict.reason === 'string' && verdict.reason.length > 0
        ? verdict.reason
        : '内容断言未通过（assert 未返回 ok:true）'
      return failure(reason)
    }

    // 统一兜底闸（C1）：声明判 ok:true 愿意放行时，若返回体仍是错误信封，
    // 由这里拦下——覆盖漏判的声明，且不误伤声明已正确处理的诚实失败。
    const kernelError = kernelErrorReason(result)
    if (kernelError !== null) return failure(kernelError)

    // 5. Render for the model.
    let content
    try {
      content = renderResult === undefined ? defaultRender(result) : renderResult(result, args)
    } catch (error) {
      return failure(`渲染失败（${describeError(error)}）`)
    }
    if (!Array.isArray(content)) {
      return failure('渲染失败（render 必须返回内容块数组）')
    }
    return {
      isError: false,
      content,
      ...(typeof verdict.summary === 'string' ? { summary: verdict.summary } : {}),
    }
  }

  /**
   * The model-facing tool. Its canonical value is the rendered text: a kernel
   * answer is prose for the model, not a table it is meant to parse.
   *
   * `timeoutMs` is deliberately *not* declared here. The host reads that field
   * as a cooperative call budget and asserts the body forwards `exec.signal`;
   * this factory's body cannot (the kernel bridge takes no signal), so
   * declaring it would be a promise the tool cannot keep. The declaration's
   * `timeoutMs` bounds the kernel call instead.
   */
  const definition = {
    name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: {
        type: 'object',
        properties: { report: { type: 'string' } },
        required: ['report'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.report ?? '') }],
    },
    async execute(args, exec) {
      const outcome = await call(args, exec)
      // A failed assertion must not reach the model as a successful answer.
      if (outcome.isError) throw new Error(outcome.error.message)
      return { report: textOf(outcome.content) }
    },
    // The host renders a thrown failure as `Error: <message>`. This restores the
    // exact text the programmatic path returns, so a model reads one wording
    // whether the tool was called through the host or directly.
    finalizeContent(_exec, result) {
      if (!result?.isError) return undefined
      const message = result.error?.message
      if (typeof message !== 'string' || !message.startsWith(FAILURE_PREFIX)) return undefined
      return [{ type: 'text', text: message }]
    },
    requiresAnswer: spec.requiresAnswer === true,
  }

  return { definition, call }
}

/**
 * Build many tools at once. Two declarations with the same name would shadow
 * each other in the registry, so the collision is refused loudly.
 * @param {KernelToolSpec[]} specs tool declarations
 * @returns {any[]} model-facing tool definitions
 */
export function createKernelTools(specs) {
  if (!Array.isArray(specs)) throw new TypeError('createKernelTools 需要 spec 数组')
  const definitions = []
  const seen = new Set()
  for (const spec of specs) {
    const { definition } = createKernelTool(spec)
    if (seen.has(definition.name)) {
      throw new Error(`createKernelTools: 工具名重复：${definition.name}`)
    }
    seen.add(definition.name)
    definitions.push(definition)
  }
  return definitions
}

/**
 * The fallback renderer: serialize the answer. Tools that answer with prose
 * declare their own renderer; this one keeps an undeclared tool readable
 * instead of silent.
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
function defaultRender(result) {
  return [{ type: 'text', text: serialize(result) }]
}

/**
 * Serialize an arbitrary answer for display.
 * @param {any} value
 * @returns {string}
 */
function serialize(value) {
  if (typeof value === 'string') return value
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text
  } catch {
    return String(value)
  }
}

/**
 * Join rendered blocks into the single text the canonical value carries.
 * @param {Array<{ type: string, text?: string }>} content
 * @returns {string}
 */
function textOf(content) {
  return content
    .map(block => {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        return block.text
      }
      return serialize(block)
    })
    .join('\n')
}

/**
 * Read a human-readable reason out of a thrown value.
 * @param {any} error
 * @returns {string}
 */
function describeError(error) {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
  try {
    return String(error)
  } catch {
    return '未知错误'
  }
}
