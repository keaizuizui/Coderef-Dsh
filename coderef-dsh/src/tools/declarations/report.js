/**
 * `coderef_report`：项目评估台 / 人能读的 HTML 报告（人向产物）。
 *
 * 什么时候该调：用户说「给我一份人能读的报告，不要 JSON」「生成项目评估台 /
 * HTML 报告 / 给人看的健康记分卡」时调这个，而不是把内核 JSON 倒给用户。
 *
 * 内核（`core/handlers_misc.py::_report`）的真实回答是一个 JSON 对象：
 *   {ok, index:'<.../index.html>', files:[<路径>], auto_evals:[{scene,status,error}],
 *    serve?, scorecard_error?, auto_eval_errors?, envelope:{cold_start:boolean,...}}
 * envelope.cold_start=true 表示本次是首次生成（回退全量审计，含 LLM 调用），
 * 慢是预期；=false 表示命中既有产物，走快速重渲染。
 * 大结果会被协议层 spill 成 `{note, file_path, chars}`（`core/mcp_server.py::_ok`）。
 *
 * 这一份声明的职责：**路径归路径，结论归结论，envelope 与 HTML 一个字都不进上下文。**
 * 工具只回两种页面路径、文件清单与自动评估的降级标记；健康分由人自己打开
 * 页面看，本文件绝不替页面给出「良好 / 满分」这类结论。零产物（没有 index、
 * 没有 files）不可评，running/task_id 不是报告。
 *
 * 两种页面，两种读者（原来写成「index.html 是唯一用户入口」，把技术深挖页
 * 当成了入口）：
 *   - 五 Tab 页（`<...>/html/index.html`）：概览 / 架构 / 产品 / UX / 技术，
 *     **技术深挖页**，给想看证据的人；
 *   - 人话报告（`.coderef/report/plain/index.html`，常驻层每轮维护）：
 *     **用户入口**，给不懂代码的人。
 * 人话报告可能还没生成（首轮之前），所以追加它必须容错：stat 失败就当没有，
 * 如实说「尚未生成」，绝不因为缺一份页面就把整份报告判成失败。
 *
 * 该工具在 HEAVY_TOOLS 里：buildArgs 强制 background:false，assert 拒绝 running。
 */
import { statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

import { createKernelTool } from '../factory.js'
import { createFpMatcher } from '../../report/fp-store.js'
import { withKernelNotices } from '../kernel-notices.js'
import { unwrapSpill } from './spill.js'

/** 人话报告（用户入口）相对项目根的位置；与 `src/report/plain-page.js` 的契约一致。 */
const PLAIN_REPORT_REL = join('.coderef', 'report', 'plain', 'index.html')

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 找到人话报告页的绝对路径；没有就返回空串。
 *
 * 这里只做一件事：容错地看一眼文件在不在。首轮之前它本来就不存在，
 * 磁盘满/权限问题也不该让报告渲染失败——所以任何异常都降级为「没有」。
 *
 * @param {string} projectRoot
 * @returns {string}
 */
function plainReportPath(projectRoot) {
  const root = typeof projectRoot === 'string' ? projectRoot : ''
  if (root.length === 0) return ''
  const file = join(root, PLAIN_REPORT_REL)
  try {
    const stat = statSync(file)
    return stat.isFile() && stat.size > 0 ? file : ''
  } catch {
    return ''
  }
}

function looksRunning(result) {
  return result.status === 'running'
    || (typeof result.task_id === 'string' && result.task_id.length > 0
      && !['completed', 'ok', 'error'].includes(result.status))
}

/**
 * 解析并校验目标路径。坏路径一旦被内核当成空项目，就会写出 .coderef/ 与
 * cache/kg/，随后"目录存在"反而被当成合法项目——所以在这里先拦住。
 *
 * @param {any} args
 * @param {any} ctx
 * @returns {string}
 */
function resolveProjectPath(args, ctx) {
  const root = typeof ctx?.projectRoot === 'function' ? ctx.projectRoot() : ctx?.projectRoot
  const raw = typeof args?.path === 'string' && args.path.length > 0 ? args.path : root
  // 模型常写 "." / "src"：内核只收绝对路径，这里按项目根解析，别把它拒掉。
  const target = typeof raw === 'string' && raw.length > 0 && root && !isAbsolute(raw)
    ? resolve(root, raw) : raw
  if (typeof target !== 'string' || target.length === 0) {
    throw new Error('project_path 不能为空：没有目标项目就没有可生成的报告')
  }
  let stat
  try {
    stat = statSync(target)
  } catch {
    throw new Error(`project_path 不存在或无法访问（${target}）；内核会把坏路径物化成空项目，先拦住`)
  }
  if (!stat.isDirectory()) throw new Error(`project_path 不是目录（${target}）`)
  return target
}

/**
 * 人话报告读取入口的「生效根」：与常驻报告生成同一口径。
 *
 * 父工作区 A 自己没有审计产物时，常驻层会把报告写到自动下探到的子项目 B；
 * 这里若仍用会话根 A 去 stat `.coderef/report/plain/index.html`，就会出现
 * 「报告明明生成了，coderef_report 却说尚未生成」（issue #24 残留）。
 *
 * 优先用调用方给的 `reportRoot`（index.js 按工作区探针的 activeRoot() 解析，
 * 无会话/探针不可用时由调用方退回会话根）；没有再退回 `projectRoot` 本身。
 * 两者都取不到就返回空串——不猜路径。
 *
 * @param {{ projectRoot?: string | (() => string), reportRoot?: () => string }} [options]
 * @returns {string}
 */
export function resolvePlainReportRoot({ projectRoot, reportRoot } = {}) {
  if (typeof reportRoot === 'function') {
    try {
      const effective = reportRoot()
      if (typeof effective === 'string' && effective.length > 0) return effective
    } catch { /* 生效根解析失败：退回会话根，容错不抛 */ }
  }
  try {
    const value = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {() => string} [options.reportRoot] 人话报告生效根解析器（父工作区下探子项目时返回子项目根）
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createReportToolDefinition({ backend, projectRoot, reportRoot, timeoutMs = 300_000 }) {
  return createKernelTool(reportToolSpec({ backend, projectRoot, reportRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {() => string} [options.reportRoot] 人话报告生效根解析器（与常驻报告生成同一口径）
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function reportToolSpec({ backend, projectRoot, reportRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_report',
    description: [
      '用户说「给我一份人能读的报告，不要 JSON」「生成项目评估台 / HTML 报告 / 给人看的健康记分卡」时调用本工具。',
      '把审计、知识图谱、记分卡聚合成自包含 HTML 五 Tab 页：概览 / 架构 / 产品 / UX / 技术。',
      '五 Tab 页是技术深挖页，不是唯一入口；用户入口是人话报告（.coderef/report/plain/index.html，常驻层每轮维护）。',
      '证据不足的维度标 unknown（不可评），不给 0 分。',
      '工具只回两条页面路径与文件清单，并把整份 HTML 留在磁盘上——不把页面正文或 envelope 塞进上下文。',
      '健康分请在页面里看；本工具不替页面下「良好 / 满分」的结论。',
      '口径：评估台的「健康记分卡」是按维度权重聚合的加权分（证据覆盖可能不足），',
      '与 coderef_interpret(action=health) 的 0-100 风险读数不是同一指标，不要混用。',
    ].join(''),
    // 与 coderef-ai/core/tools_manifest.py 的 coderef_report.inputSchema 对齐：
    // project_path（这里用声明惯例的 path 映射）、output_dir、open_server、host、port。
    // background 不暴露：内核默认 true 会回 task_id，这里强制同步拿终态。
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        output_dir: { type: 'string', description: '报告输出目录（默认 <项目根>/.coderef/report/html/，按项目隔离）。' },
        open_server: { type: 'boolean', description: '生成后启动仅回环的本地评估台服务（默认 false）。' },
        host: { type: 'string', description: '服务绑定地址（仅回环 127.0.0.1 / ::1 / localhost，默认 127.0.0.1）。' },
        port: { type: 'integer', description: '服务端口（0=自动分配）。' },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_report',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      // 同一请求只认一个目标：生效根（reportRoot，父工作区下探到子项目 B 时就是 B）
      // 优先，退回 projectRoot；显式 path 覆盖（相对路径也按生效根解析）。
      // 内核生成的技术报告与下方 render 读的人话报告 / 误报登记因此永远指向同一个项目。
      const effective = resolvePlainReportRoot({ projectRoot: ctx?.projectRoot ?? projectRoot, reportRoot })
      const mapped = {
        project_path: resolveProjectPath(args, { projectRoot: effective }),
        background: false,
      }
      if (typeof args?.output_dir === 'string' && args.output_dir.length > 0) {
        mapped.output_dir = args.output_dir
      }
      if (typeof args?.open_server === 'boolean') mapped.open_server = args.open_server
      if (typeof args?.host === 'string' && args.host.length > 0) mapped.host = args.host
      if (Number.isInteger(args?.port)) mapped.port = args.port
      return mapped
    },
    assert: assertReport,
    // 人话报告在生效根下，只有这里知道根在哪：先按 reportRoot 取生效根
    // （父工作区下探到子项目 B 时就是 B，与常驻报告写入位置一致），
    // 再交给 shapeReport 做「有就追加、没有就说没有」的容错。
    // 显式 path 覆盖时与 buildArgs 同一目标（相对路径按生效根解析），不再读别的项目。
    render: (result, args) => [{
      type: 'text',
      // 页面正文仍不进上下文；只在尾部按需附内核闸门 warn 与信封/新鲜度硬戳
      // （无这些字段时逐字不变）。
      text: withKernelNotices(
        shapeReport(result, {
          projectRoot: reportTargetRoot(args, { projectRoot, reportRoot }),
        }),
        result,
      ),
    }],
  }
}

/**
 * 本请求的生效项目根：显式 `path` 覆盖 > reportRoot 生效根 > projectRoot。
 * 与 buildArgs 的 `project_path` 同一口径；只做路径拼接，不校验存在性（render 不抛）。
 *
 * @param {any} args
 * @param {{ projectRoot?: string | (() => string), reportRoot?: () => string }} options
 * @returns {string}
 */
function reportTargetRoot(args, { projectRoot, reportRoot }) {
  const base = resolvePlainReportRoot({ projectRoot, reportRoot })
  const raw = typeof args?.path === 'string' && args.path.trim().length > 0 ? args.path.trim() : ''
  if (raw.length === 0) return base
  if (isAbsolute(raw)) return raw
  return base.length > 0 ? resolve(base, raw) : raw
}

/**
 * 内容断言：这份报告必须真的产出了文件。
 *
 * 两种通过方式：
 *   1. `ok:true` 且 `index` 是 index.html 路径——评估台已生成；
 *   2. 内核诚实拒绝（`ok:false` / status=error）且说明了原因——不是假成功，
 *      渲染成"不可评"交给模型。
 *
 * 内核 spill 的 `{note, file_path, chars}` 只是信封：载荷读回来后走同一套判定；
 * 读不回来即 fail closed，不能只凭一个路径说报告已生成。
 *
 * 拒绝：非对象、running/task_id、ok:true 却没有 index 也没有 files（零产物），
 * 以及缺少 index.html 入口的产物——那种结果渲染出来会像"报告已完成"，其实无页可看。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertReport(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法确认报告是否真的生成' }
  }
  // spill 信封换成载荷后，下面所有判定与正常路径完全一致。
  const payload = unwrapSpill(result)
  if (payload !== null) result = payload
  if (looksRunning(result)) {
    return { ok: false, reason: '内核返回 running/task_id，报告尚未生成；运行中不是报告' }
  }
  if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return { ok: false, reason: '内核 spill 了报告，但载荷读不回来，不能只凭一个路径说报告已生成' }
  }
  const refusal = result.ok === false || result.status === 'error'
    ? (typeof result.error === 'string' && result.error.length > 0 ? result.error : '')
    : ''
  if (result.ok === false || result.status === 'error') {
    if (refusal.length === 0) return { ok: false, reason: '内核拒绝生成报告却没有说明原因' }
    return { ok: true, summary: `报告未生成：${refusal}` }
  }
  if (result.ok !== true) {
    return { ok: false, reason: '内核没有以 ok:true 回答这次报告请求，无法确认报告已生成' }
  }
  const index = typeof result.index === 'string' ? result.index : ''
  const files = Array.isArray(result.files) ? result.files : []
  if (index.length === 0 && files.length === 0) {
    return { ok: false, reason: 'ok:true 但既没有 index.html 也没有文件清单：零产物，本次报告不可评' }
  }
  if (index.length === 0) {
    return { ok: false, reason: '报告产物缺少 index.html 入口，无法给出项目评估台，本次报告不可评' }
  }
  return { ok: true, summary: `报告已生成：${index}（${files.length} 个文件）` }
}

/**
 * 把报告渲染成"路径 + 降级标记"。
 *
 * 逐字段挑选，绝不 `JSON.stringify` 整个返回体：`envelope` 是新鲜度/血缘的大对象，
 * `files` 可能很长，`auto_evals` 里可能带 LLM 错误正文——它们进上下文都会挤掉
 * 真正要看的入口路径。健康分由人打开页面看，这里不给任何分数结论。
 *
 * 两种页面各说一句：技术深挖页（五 Tab）来自内核返回的 `index`，人话报告
 * （用户入口）由常驻层写在项目生效根下（父工作区下探时是子项目根），
 * 只有知道根（由 `resolvePlainReportRoot` 解析）时才去 stat 它。
 *
 * @param {any} result
 * @param {{ projectRoot?: string }} [options] 生效的项目根；省略时只报内核给的技术深挖页
 * @returns {string}
 */
export function shapeReport(result, options = {}) {
  if (!isObject(result)) return '项目报告未返回结果。'

  // 与 assertReport 一样先解包，再只挑白名单字段；不让模型去读原始 spill 文件。
  const payload = unwrapSpill(result)
  if (payload !== null) result = payload

  if (looksRunning(result)) {
    return `报告仍在生成（task_id=${result.task_id ?? '?'}），现在还没有可读内容，不能当结论。`
  }

  if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return '内核 spill 的报告载荷读不回来，本次不可评；不要把原始 spill 文件当结论。'
  }

  const refusal = result.ok === false || result.status === 'error'
    ? (typeof result.error === 'string' && result.error.length > 0 ? result.error : '内核未说明原因')
    : ''
  if (result.ok === false || result.status === 'error') {
    return [
      `报告未生成：${refusal}。`,
      '没有产物可供阅读，本次报告不可评（不能据此认为项目无风险）。',
    ].join('\n')
  }

  const lines = []
  const index = typeof result.index === 'string' ? result.index : ''
  if (index.length > 0) {
    lines.push(`项目评估台已生成（技术深挖页）：${index}`)
    lines.push('请用浏览器打开该文件，在概览 Tab 看健康记分卡，在其余 Tab 看架构 / 产品 / UX / 技术。')
  } else {
    lines.push('本次报告不可评：内核没有给出 index.html 入口，没有可打开的技术深挖页。')
  }

  // 用户入口是人话报告，不是上面那五个 Tab。它由常驻层维护，首轮之前可能
  // 还不存在——所以这里只如实说「有没有」，缺了也不改变本工具的结论。
  // 不知道项目根（直接调用 shapeReport）时跳过这一段，绝不猜路径。
  const plain = plainReportPath(options?.projectRoot)
  if (typeof options?.projectRoot === 'string' && options.projectRoot.length > 0) {
    lines.push(plain.length > 0
      ? `人话报告（用户入口）：${plain}`
      : '人话报告尚未生成（常驻层会在下一轮备好）；五 Tab 页是技术深挖页，不是唯一入口。')
    // 误报口径：报告页与侧栏共用一个登记表。这里只报规模与过期数，
    // 不下「已降噪」的结论——具体哪些条目被标注，页面与审计明细里写到。
    try {
      const matcher = createFpMatcher({ root: options.projectRoot })
      const expired = matcher.expired.length
      lines.push(`误报登记：生效 ${matcher.active.length} 条 / 过期 ${expired} 条`
        + (expired > 0 ? '（过期条目只标注、不过滤，等你复核）' : ''))
    } catch (error) {
      lines.push(`误报登记读不回来（${String(error?.message ?? error)}）：报告页未应用误报过滤，已登记条目暂时不可见。`)
    }
  }

  const files = Array.isArray(result.files) ? result.files : []
  if (files.length > 0) {
    const named = files.slice(0, 10).map(f => (typeof f === 'string' ? f : String(f?.path ?? f)))
    lines.push(`生成文件 ${files.length} 个：${named.join('、')}${files.length > 10 ? `…另有 ${files.length - 10} 个` : ''}`)
  }

  const auto = Array.isArray(result.auto_evals) ? result.auto_evals : []
  if (auto.length > 0) {
    lines.push(
      `自动评估：${auto.map(e => `${e?.scene ?? '?'}=${e?.status ?? '?'}`).join('；')}`
      + '（SKIP / STATIC_ONLY / ERROR 是降级或失败，不等于评估通过）',
    )
  }
  if (typeof result.scorecard_error === 'string' && result.scorecard_error.length > 0) {
    lines.push(`记分卡快照计算失败：${result.scorecard_error}（相关维度不可评）`)
  }
  // D22：首次生成会跑全量审计（含 LLM），耗时远高于缓存命中；让调用方看见这是预期冷启动。
  if (isObject(result.envelope) && result.envelope.cold_start === true) {
    lines.push('本次为首次生成（冷启动），需跑一次全量审计与自动评估，耗时较长属预期；再次调用即可命中缓存。')
  }
  if (isObject(result.serve)) {
    if (result.serve.ok === false) {
      lines.push(`本地评估台服务未启动：${result.serve.error ?? '未知原因'}`)
    } else {
      lines.push(`本地评估台服务已启动：${result.serve.url ?? result.serve.endpoint ?? '见页面提示'}`)
    }
  }

  lines.push('提示：健康分与各维度结论请以页面为准；证据不足的维度标 unknown（不可评），本工具不代替页面给分。')
  lines.push('口径：页面里的健康记分卡是维度加权分（证据覆盖可能低于 100%）；'
    + 'coderef_interpret 的 0-100 是审计发现驱动的风险读数。两者同名不同义，不要混用。')
  return lines.join('\n')
}
