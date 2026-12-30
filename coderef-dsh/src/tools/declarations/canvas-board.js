/**
 * 业务画布（`coderef_canvas_board`）—— 模型侧声明。
 *
 * 什么时候该调：用户要「画业务怎么跑」「谁把什么交给谁」「按角色并排看几块板」
 * 「沿一条路径走一遍看结论」时。它不是架构拓扑图：板 = 角色，卡 = 业务动作，
 * 箭头 = 交接（不是调用），判断/结论各自带证据与分级。
 *
 * 产物纪律（沿用 `arch-canvas.js`）：
 *   - HTML 落到 `<项目根>/.coderef/canvas/`，只把**路径 + 摘要 + 计数**交给模型；
 *   - `render` 逐字段白名单取值，绝不 `JSON.stringify` 整个返回体（HTML 会把上下文挤爆）。
 *
 * 四道闸：
 *   buildArgs（参数映射 + 输出路径落盘范围）→ 内核/本地装配 → assert（路径 + 结构 +
 *   无悬空箭头 + 返回体不含 HTML）→ render（路径 + 人话摘要）。
 *
 * 数据来源（真实、可复现）：
 *   L1 `.coderef/target_arch.json`（人写）→ L2 `.coderef/business_semantics.json` 或
 *   内核 `coderef_arch_canvas format=data` → L3 内核 `coderef_flow_verify`（给了入口才跑）。
 */
import { join, resolve } from 'node:path'

import { generateBoard } from '../../canvas/pipeline.js'
import { createKernelTool } from '../factory.js'
import { isCanvasPath, resolveCanvasOutput } from './arch-canvas.js'

const TOOL_NAME = 'coderef_canvas_board'
const DEFAULT_OUTPUT = 'boards.html'
const MODES = ['declared', 'heuristic']

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean } | null} options.backend 真内核桥
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createCanvasBoardToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(canvasBoardToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean } | null} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @param {Record<string, any>} [options.deps] 测试注入（exists/readFile/writeFile）
 * @returns {any} a factory spec
 */
export function canvasBoardToolSpec({ backend, projectRoot, timeoutMs = 300_000, deps = {} }) {
  const rootOf = () => (typeof projectRoot === 'function' ? projectRoot() : projectRoot)
  const canvasDirOf = root => resolve(root, '.coderef', 'canvas')

  // 本地实现：装配在本仓完成，但事实全部来自真内核（backend 是注入的那条桥）。
  const localBackend = {
    available: true,
    async call(name, args, options) {
      if (name !== TOOL_NAME) throw new Error(`${TOOL_NAME} 不转发 ${name} 到内核`)
      // 断言按 args.project_path 的落盘目录检查，所以装配也必须用同一个项目根。
      return generateBoard({
        projectRoot: args.project_path ?? rootOf(),
        backend,
        args: {
          entry: args.entry,
          steps: args.steps,
          depth: args.depth,
          flow_id: args.flow_id,
          title: args.title,
          output: args.output,
        },
        timeoutMs: options?.timeoutMs ?? timeoutMs,
        deps,
      })
    },
  }

  return {
    name: TOOL_NAME,
    description: [
      '画一张「业务画布」：把项目按角色并排放成几块板，板上是业务动作卡，板间箭头是「交接」而不是调用；',
      '还能沿一条真实路径走一遍（四态：确证/在链上/管线外/缺失），并展开「主干 ↓ + 旁支 ├── 条件? → 结论（分级）」的分支流。',
      '业务口径来自人写的 .coderef/target_arch.json；没有它时只会得到带「草稿 · 不可用」横幅的启发式诊断页（板来自 actor、卡是模块而不是业务动作），',
      '当业务动作候选为空且没有任何板间关系/回放时会直接拒绝生成并提示先定义业务架构——绝不把模块名清单当正常业务画布。',
      '数据全部来自真实内核（business_semantics / flow_verify），不调用模型、不编造条件与结论。',
      '另有「业务动作候选」：从知识图谱调用链（CALLS 边）聚合真实符号、文件行号与 docstring，独立成板并标「待确认」；',
      '候选不写入 target_arch，也不计入确证。',
      '产物是 .coderef/canvas/ 下的自包含 HTML；工具只回路径与计数，HTML 正文不返回。',
      '要走一遍路径就传 entry + steps（与 coderef_flow_verify 同口径）；不传则卡片一律标「未跑路径」。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: '要画的项目目录（相对项目根或绝对路径）。省略则用项目根。',
        },
        entry: {
          type: 'string',
          description: '回放入口符号（可选），建议 相对目录名.符号名，如 replicate_engine.ReplicateEngine.apply；不传则不跑路径。',
        },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: '期望步骤的符号关键词列表（按期望顺序），与 coderef_flow_verify 的 steps 同口径；不传则不跑路径。',
        },
        depth: {
          type: 'integer',
          description: '调用链搜索深度（可选），默认由内核决定。',
        },
        flow_id: {
          type: 'string',
          description: '要展开的业务流 id（可选）；缺省取 target_arch 里的第一条 business_flows。',
        },
        title: {
          type: 'string',
          description: '画布标题（可选）。',
        },
        output: {
          type: 'string',
          description: '产物文件名，只能是 .coderef/canvas/ 下的纯 .html 文件名（默认 boards.html）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: TOOL_NAME,
    timeoutMs,
    ctx: { backend: localBackend, projectRoot },
    buildArgs: (args, ctx) => {
      const root = typeof ctx.projectRoot === 'function' ? ctx.projectRoot() : ctx.projectRoot
      if (typeof root !== 'string' || root.length === 0) {
        throw new Error('项目根缺失，无法确定画布落盘目录')
      }
      const requested = typeof args?.path === 'string' && args.path.length > 0 ? args.path : root
      const projectPath = resolve(root, requested)
      // 输出路径在触达任何内核调用之前就拦下（越界写不可逆）。
      const output = typeof args?.output === 'string' && args.output.length > 0 ? args.output : DEFAULT_OUTPUT
      resolveCanvasOutput(projectPath, output)
      const steps = Array.isArray(args?.steps)
        ? args.steps.filter(item => typeof item === 'string' && item.trim().length > 0)
        : []
      if (steps.length > 0 && (typeof args?.entry !== 'string' || args.entry.trim().length === 0)) {
        throw new Error('传了 steps 就必须给 entry：否则回放不知道从哪条链开始，只能算「未跑路径」')
      }
      return {
        project_path: projectPath,
        output,
        ...(typeof args?.entry === 'string' && args.entry.trim().length > 0 ? { entry: args.entry.trim() } : {}),
        ...(steps.length > 0 ? { steps } : {}),
        ...(Number.isFinite(args?.depth) ? { depth: args.depth } : {}),
        ...(typeof args?.flow_id === 'string' && args.flow_id.trim().length > 0 ? { flow_id: args.flow_id.trim() } : {}),
        ...(typeof args?.title === 'string' && args.title.trim().length > 0 ? { title: args.title.trim() } : {}),
      }
    },
    assert: result => assertCanvasBoard(
      result,
      canvasDirOf(typeof result?.project_path === 'string' && result.project_path.length > 0
        ? result.project_path : rootOf()),
    ),
    render: renderCanvasBoard,
  }
}

/**
 * 内容断言：画布真的落盘了、结构自洽、返回体没夹带 HTML。
 * @param {any} result
 * @param {string} canvasDir
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertCanvasBoard(result, canvasDir) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false, reason: '内核返回的不是结构化对象，无法确认画布是否真的生成' }
  }
  if (result.status !== 'completed' || result.ok === false) {
    const message = typeof result.error === 'string' ? result.error
      : typeof result.message === 'string' ? result.message : '未知错误'
    return { ok: false, reason: `画布未生成：${message}` }
  }
  if (!MODES.includes(result.mode)) {
    return { ok: false, reason: `返回体 mode=${JSON.stringify(result.mode)} 不在 declared/heuristic 内，无法说明板的来源` }
  }
  // 启发式画布只能是「草稿 · 不可用」：不得伪装成正式业务画布。
  if (result.mode === 'heuristic' && (result.draft !== true || result.usable !== false)) {
    return {
      ok: false,
      reason: '启发式画布没有在返回体标注 draft=true / usable=false：不可用的启发式画布不得伪装成正式业务画布',
    }
  }
  const htmlPath = result.result_path
  if (typeof htmlPath !== 'string' || htmlPath.length === 0) {
    return { ok: false, reason: '返回体缺少 result_path，无法确认 HTML 已落盘' }
  }
  if (!isCanvasPath(htmlPath, canvasDir)) {
    return { ok: false, reason: `产物路径不在 .coderef/canvas/ 内，拒绝交给模型：${htmlPath}` }
  }
  if (!Number.isFinite(result.boards) || result.boards <= 0) {
    return { ok: false, reason: '画布没有任何画板：拒绝把空画布当产物' }
  }
  if (!Number.isFinite(result.cards) || result.cards <= 0) {
    return { ok: false, reason: '画布没有任何卡片：拒绝把空画布当产物' }
  }
  if (!Number.isFinite(result.arrows) || result.arrows < 0) {
    return { ok: false, reason: '返回体缺少板间箭头计数，无法判断是否画了悬空箭头' }
  }
  if (!Number.isFinite(result.conflicts) || result.conflicts < 0) {
    return { ok: false, reason: '返回体缺少冲突计数：冲突必须并列展示，不许静默丢' }
  }
  if (typeof result.fingerprint !== 'string' || result.fingerprint.length === 0) {
    return { ok: false, reason: '返回体缺少内容指纹，无法确认产物与数据一致' }
  }
  if (!Array.isArray(result.notes) || result.notes.length === 0) {
    return { ok: false, reason: '返回体缺少 notes：数据边界（未标注/未跑路径/启发式）必须写出来' }
  }
  if (result.replay === null || typeof result.replay !== 'object') {
    return { ok: false, reason: '返回体缺少 replay 段：不跑路径也要明说，不能留空' }
  }
  // 候选层：只允许「待确认」，且锚点必须 100% 有效；空结果必须带原因。
  if (result.candidates === null || typeof result.candidates !== 'object') {
    return { ok: false, reason: '返回体缺少 candidates 段：候选（或为空的原因）必须写出来' }
  }
  const candidateCount = result.candidates.count
  if (!Number.isFinite(candidateCount) || candidateCount < 0) {
    return { ok: false, reason: '返回体缺少候选计数，无法确认候选是否全部带锚点' }
  }
  if (result.candidates.anchored !== candidateCount) {
    return {
      ok: false,
      reason: `候选锚点有效率不是 100%：${String(result.candidates.anchored)}/${String(candidateCount)}；`
        + '候选必须带 文件#L行号',
    }
  }
  if (result.candidates.confirmed !== 0) {
    return { ok: false, reason: `有 ${String(result.candidates.confirmed)} 条候选被标成确证：候选只能是「待确认」` }
  }
  if (candidateCount === 0 && (typeof result.candidates.reason !== 'string' || result.candidates.reason.length === 0)) {
    return { ok: false, reason: '候选为空却没写原因：空结果必须说明是没图谱、没入口，还是被截断' }
  }
  for (const key of ['html', 'html_body', 'html_str', 'graph_html', 'page', 'body']) {
    if (key in result) {
      return { ok: false, reason: `返回体夹带了 HTML 正文（${key}），拒绝进入模型上下文` }
    }
  }
  const summary = typeof result.message === 'string' ? result.message : ''
  if (summary.length === 0) return { ok: false, reason: '返回体缺少 message 摘要，无法给出人话结论' }
  if (result.mode === 'heuristic' && !/草稿|不可用/.test(summary)) {
    return { ok: false, reason: '启发式画布的 message 摘要没有写明「草稿/不可用」：不得把启发式诊断页说成正式业务画布' }
  }
  return { ok: true, summary }
}

/**
 * 渲染：路径 + 人话摘要 + 计数 + 边界说明。绝不输出 HTML。
 * @param {any} result
 * @returns {Array<{ type: string, text: string }>}
 */
export function renderCanvasBoard(result) {
  if (result === null || typeof result !== 'object') {
    return [{ type: 'text', text: '画布未返回结果。' }]
  }
  const notes = Array.isArray(result.notes) ? result.notes : []
  const unchanged = result.written === false
  // 空串与缺字段同义：没有可打开的产物路径，正文就别指向一个画不出来的按钮。
  const resultPath = typeof result.result_path === 'string' ? result.result_path.trim() : ''
  const pathText = resultPath.length > 0 ? resultPath : '（内核未回产物路径）'
  const draft = result.draft === true || result.usable === false
  const lines = [
    unchanged
      ? (draft
          ? `【草稿 · 不可用】启发式诊断页内容未变化，本次未重写（沿用已有产物，不是正式业务画布）：${pathText}`
          : `业务画布内容未变化，本次未重写（沿用已有产物）：${pathText}`)
      : (draft
          ? `【草稿 · 不可用】启发式诊断页已生成（不是正式业务画布）：${pathText}`
          : `业务画布已生成：${pathText}`),
    // 卡片被宿主折叠时，侧栏「项目审计官 → 画布」仍是常驻入口；有路径才提卡片按钮。
    resultPath.length > 0
      ? '打开方式：点这张卡片的「打开画布」，或在右侧「项目审计官 → 画布」列表里点文件名打开；卡片被回合折叠时也从侧栏进。'
      : '打开方式：这次没拿到产物路径，卡片不画「打开画布」；右侧「项目审计官 → 画布」列表里可按文件名打开。',
    `业务口径：${result.mode === 'declared'
      ? '人写的 .coderef/target_arch.json（板 = 角色，卡 = 业务动作）'
      : '启发式（没有 target_arch：板来自 business_semantics 的 actor，不是业务方确认）'}`,
  ]
  if (draft) {
    lines.push('注意：这是草稿 / 不可用的启发式诊断页——板与卡只是模块归类，不是业务动作，不能当正式业务画布使用。要得到正式业务画布，请先写 .coderef/target_arch.json（可用 coderef_canvas_annotate 先提草案→人确认→apply，或手写）。')
  }
  if (typeof result.message === 'string' && result.message.length > 0) lines.push(result.message)
  lines.push(`板 ${result.boards ?? '?'} 块 · 卡 ${result.cards ?? '?'} 张 · 板间方向 ${result.arrows ?? '?'} 个 · 冲突 ${result.conflicts ?? '?'} 条`)
  if (result.candidates && typeof result.candidates === 'object') {
    const cand = result.candidates
    lines.push(cand.count > 0
      ? `业务动作候选：${cand.count} 条（来自调用链，全部「待确认」，锚点 ${cand.anchored}/${cand.count}；没有写入 target_arch）`
      : `业务动作候选：本次为空（${cand.reason || '知识图谱里没有可用的调用链候选'}）`)
  }
  if (typeof result.fingerprint === 'string') lines.push(`内容指纹：${result.fingerprint}`)
  if (typeof result.data_age === 'string' && result.data_age.length > 0) {
    lines.push(`语义数据时间：${result.data_age}`)
  }
  if (result.replay && result.replay.ran === true) {
    lines.push(`回放：${result.replay.steps} 步，${result.replay.resolved} 步在标注卡上有落点，${result.replay.open} 步未落点${result.replay.truncated ? '（已按 30 步上限截断）' : ''}`)
  } else {
    lines.push('回放：本次没跑路径（卡片一律标「未跑路径」，不是「正常」）')
  }
  if (notes.length > 0) {
    lines.push('数据边界：')
    for (const note of notes.slice(0, 8)) lines.push(`- ${note}`)
    if (notes.length > 8) lines.push(`- 还有 ${notes.length - 8} 条说明，见页面页脚`)
  }
  lines.push('HTML 正文未载入上下文；原件不会随本回复返回，请点卡片上的「打开画布」或在右侧「项目审计官 → 画布」打开。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 供测试与其它声明复用：画布目录。 */
export function canvasDirOf(projectRoot) {
  return join(resolve(projectRoot), '.coderef', 'canvas')
}
