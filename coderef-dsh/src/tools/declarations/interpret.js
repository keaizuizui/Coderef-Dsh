/**
 * `coderef_interpret`：人话解读平台（health / dashboard / wiki / prompt / assets）。
 *
 * 什么时候该调：用户说「给我一份人能读的报告，不要 JSON」「让不懂代码的人
 * 一屏看懂项目状态」「这个项目现在健康吗」时调这个，而不是把内核 JSON 抛给用户。
 *
 * 内核（`core/handlers_engine.py::_interpret` + `interpretation_platform.py`）实测：
 *   - health 已审计：{ok:true, action:'health', audit_ran:true, score, score_label,
 *     findings_count, tally:{high,medium,low}, top_risks, data_source, data_stale, summary, envelope}
 *   - health 未审计：{ok:true, action:'health', audit_ran:false, score:null,
 *     score_label:'未审计', data_source:'none', findings_count:0, summary, envelope}
 *   - dashboard：{ok:true, action:'dashboard', preferred_entry:<index.html>, deduplicated:true}
 *     或 {ok:true, action:'dashboard', report_file:<html>}；无审计时诚实 ok:false。
 *   - wiki 无 Key / dashboard 无审计：ok:false + error + summary（诚实阻断）。
 *   - prompt / assets：ok:true + summary + 结构化计数（可能带大 assets 列表）。
 *
 * 两份护栏：
 *   1. **坏路径**。patch 0005 之前，不存在的 project_path 会被闸门/记忆注入先
 *      写成目录，再返回 ok:true 的"未审计健康解读"——这是假 ok。这里在
 *      buildArgs 里用 statSync 前置校验路径，assert 再拒绝 ok:true 却没有任何
 *      可核验字段/产物的结果。绝不重新引入"坏路径也返回 ok:true"。
 *   2. **零数据不可评**。未审计（audit_ran:false / data_source:'none'）只渲染
 *      "不可评"与确定性背景，不给健康分、不写"良好"或满分；未审计却带 score
 *      的结果直接被 assert 拒绝。
 *
 * 该工具在 HEAVY_TOOLS 里：buildArgs 强制 background:false，assert 拒绝 running。
 */
import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import { createKernelTool } from '../factory.js'
import { withKernelNotices } from '../kernel-notices.js'
import { unwrapSpill } from './spill.js'

export const INTERPRET_ACTIONS = Object.freeze(['health', 'dashboard', 'wiki', 'prompt', 'assets', 'scorecard'])
const OUT_FORMATS = Object.freeze(['json', 'text', 'html'])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function looksRunning(result) {
  return result.status === 'running'
    || (typeof result.task_id === 'string' && result.task_id.length > 0
      && !['completed', 'ok', 'error'].includes(result.status))
}

/**
 * prompt 动作从 PromptGovernance 回来时 action='overview'、action_alias='prompt'，
 * 先归一到声明关心的动作名。
 */
function actionOf(result) {
  const action = typeof result?.action === 'string' ? result.action : ''
  if (action === 'overview' && result?.action_alias === 'prompt') return 'prompt'
  return action
}

/**
 * 解析并校验目标路径——坏路径绝不能交给内核物化成空项目。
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
    throw new Error('project_path 不能为空：没有目标项目就没有可解读的状态')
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
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a Cordis tool definition
 */
export function createInterpretToolDefinition({ backend, projectRoot, timeoutMs = 300_000 }) {
  return createKernelTool(interpretToolSpec({ backend, projectRoot, timeoutMs })).definition
}

/**
 * @param {object} options
 * @param {{ call: Function, available?: boolean }} options.backend
 * @param {string | (() => string)} options.projectRoot
 * @param {number} [options.timeoutMs]
 * @returns {any} a factory spec
 */
export function interpretToolSpec({ backend, projectRoot, timeoutMs = 300_000 }) {
  return {
    name: 'coderef_interpret',
    description: [
      '用户说「给我一份人能读的报告，不要 JSON」「让不懂代码的人一屏看懂项目状态」「这个项目现在健康吗」时调用本工具。',
      'action=health：审计发现驱动的风险读数（0=风险最高，100=未检出风险；只在确实审计过时给分，未审计诚实提示不给分）；',
      '它与评估台的加权健康记分卡不是同一指标：评估台按维度权重聚合、证据覆盖可能不足，不能互相替代。',
      'action=dashboard：已存在评估台时只回它的技术深挖页路径（五 Tab），不再产第二份仪表盘；',
      '用户入口不是那一页，而是人话报告 .coderef/report/plain/index.html（常驻层每轮维护）；',
      'action=wiki：生成人话 Wiki（依赖 LLM，无 Key 时诚实阻断）；',
      'action=prompt / assets：Prompt 治理总览 / 已固化创新资产的人话解读。',
      'action=scorecard：只重算并原子落盘 .coderef/scorecard.json（确定性聚合，不跑完整健康解读）；',
      '要的是「刷新记分卡」时用它，别传一个不认识的动作当 health。',
      '结论全部来自确定性原语，不靠模型编；无数据的维度写"不可评"，不写"良好"或满分。',
      '论断核验请改用 coderef_verify_findings，本工具不转发 verify。',
    ].join(''),
    // 与 coderef-ai/core/tools_manifest.py 的 coderef_interpret.inputSchema 对齐：
    // project_path（声明惯例用 path 映射）、action、out_format。
    // background 不暴露：内核默认 true 会回 task_id，这里强制同步拿终态。
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标项目目录（省略则用项目根）。' },
        action: {
          type: 'string',
          enum: [...INTERPRET_ACTIONS],
          description: 'health=健康总览（默认）；dashboard=评估台入口；wiki=人话 Wiki；prompt=Prompt 治理；assets=创新资产；scorecard=只重算记分卡。',
        },
        out_format: {
          type: 'string',
          enum: [...OUT_FORMATS],
          description: '输出格式（默认 json；本工具始终渲染成人话文本，格式只影响内核产物）。',
        },
      },
      additionalProperties: false,
    },
    kernelTool: 'coderef_interpret',
    timeoutMs,
    ctx: { backend, projectRoot },
    buildArgs: (args, ctx) => {
      // 未知 action 直接报错，不静默变成 health：模型传 scorecard/别名的动作时，
      // 以前会拿到一份「健康解读」，看起来成功、实际没做它要的事。
      const requested = args?.action
      if (requested !== undefined && !INTERPRET_ACTIONS.includes(requested)) {
        throw new Error(
          `未知 action ${JSON.stringify(requested)}：只支持 ${INTERPRET_ACTIONS.join(' / ')}；`
          + '要刷新记分卡请传 scorecard。',
        )
      }
      const mapped = {
        project_path: resolveProjectPath(args, ctx),
        // 坏路径闸：不存在的路径到这里就被拒绝，内核连调用机会都没有。
        action: requested ?? 'health',
        out_format: OUT_FORMATS.includes(args?.out_format) ? args.out_format : 'json',
        background: false,
      }
      return mapped
    },
    assert: assertInterpret,
    render: result => [{
      type: 'text',
      // 闸门 warn 与信封/新鲜度硬戳按需追加在尾部（无这些字段时逐字不变）。
      text: withKernelNotices(shapeInterpret(result), result),
    }],
  }
}

/**
 * 内容断言：只放行"真的有解读 / 真的诚实阻断"的回答。
 *
 * 拒绝的几种回答：
 *   - 非对象、running/task_id；
 *   - ok:true 却没有可识别 action，或 health 缺 audit_ran——这是 patch 0005
 *     之前坏路径假 ok 的形状；
 *   - ok:true 却既没有 summary、也没有任何产物路径和 audit_ran 字段——空壳 ok；
 *   - 未审计（audit_ran !== true）却给出有限 score——"未审计却满分"的假健康分；
 *   - 内核拒绝却不说原因。
 *
 * @param {any} result
 * @returns {{ ok: boolean, reason?: string, summary?: string }}
 */
export function assertInterpret(result) {
  if (!isObject(result)) {
    return { ok: false, reason: '内核返回的不是对象，无法判断人话解读是否产出' }
  }
  if (looksRunning(result)) {
    return { ok: false, reason: '内核返回 running/task_id，解读尚未产出；运行中不可当结论' }
  }
  // spill 信封只给路径；载荷读回来后，下面所有判定与正常路径完全一致。
  const payload = unwrapSpill(result)
  if (payload !== null) {
    result = payload
  } else if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return { ok: false, reason: '内核 spill 的解读载荷读不回，不能只凭一个路径说解读已落盘' }
  }

  const action = actionOf(result)
  const refusal = result.ok === false || result.status === 'error'
    ? (typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : (typeof result.summary === 'string' && result.summary.length > 0 ? result.summary : ''))
    : ''
  if (result.ok === false || result.status === 'error') {
    if (refusal.length === 0) return { ok: false, reason: '内核拒绝解读却没有说明原因' }
    return { ok: true, summary: `无法出解读：${refusal}` }
  }
  if (result.ok !== true) {
    return { ok: false, reason: '内核没有以 ok:true 回答这次解读请求' }
  }

  // 坏路径假 ok 的第二道闸：旧 bug 的返回体可能看起来像成功，但这里要求
  // 至少有一个可核验的动作、字段或产物路径。
  if (!INTERPRET_ACTIONS.includes(action)) {
    return { ok: false, reason: `ok:true 却给出无法识别的 action=${JSON.stringify(result.action)}，拒绝渲染` }
  }
  const hasSummary = typeof result.summary === 'string' && result.summary.trim().length > 0
  const hasArtifact = ['preferred_entry', 'report_file', 'output_dir'].some(
    key => typeof result[key] === 'string' && result[key].length > 0,
  )
  if (!hasSummary && !hasArtifact && typeof result.audit_ran !== 'boolean') {
    return {
      ok: false,
      reason: 'ok:true 却没有任何可核验的解读字段或产物（summary / audit_ran / 路径全缺），'
        + '这是坏路径假 ok 的形状，拒绝渲染',
    }
  }
  if (action === 'health') {
    if (typeof result.audit_ran !== 'boolean') {
      return { ok: false, reason: 'health 解读缺少 audit_ran，无法判断是否真的审计过，不可评' }
    }
    if (result.audit_ran !== true && Number.isFinite(result.score)) {
      return { ok: false, reason: '未审计却给出健康分，拒绝把不可评的结果渲染成"良好/满分"' }
    }
    if (result.audit_ran === true && !Number.isFinite(result.score)) {
      return { ok: false, reason: '声明已审计却没有可核对的健康分，拒绝渲染' }
    }
  }
  if (action === 'dashboard' && !hasArtifact) {
    return { ok: false, reason: 'dashboard 解读 ok:true 却没有 preferred_entry / report_file，没有可打开的产物' }
  }
  return {
    ok: true,
    summary: action === 'health'
      ? (result.audit_ran === true ? `风险解读已生成（${result.score}/100）` : '零数据降级：风险不可评')
      : `${action} 解读已生成`,
  }
}

/**
 * 把解读渲染成人话：结论 + 依据 + 降级标记。
 *
 * 逐字段挑选，绝不 `JSON.stringify` 整个返回体：`envelope`、`assets`、审计
 * findings 都可能很大，进上下文只会把人话结论挤掉。零数据一律写"不可评"，
 * 不写"良好"、不给满分。
 *
 * @param {any} result
 * @returns {string}
 */
export function shapeInterpret(result) {
  if (!isObject(result)) return '人话解读未返回结果。'

  if (looksRunning(result)) {
    return `解读仍在生成（task_id=${result.task_id ?? '?'}），现在还没有可读结论，不能当结论。`
  }

  // 与 assertInterpret 一样先解包，再只挑白名单字段；不让模型去读原始 spill 文件。
  const payload = unwrapSpill(result)
  if (payload !== null) {
    result = payload
  } else if (typeof result.file_path === 'string' && result.file_path.length > 0) {
    return [
      `内核 spill 的解读载荷读不回（${result.file_path}，${result.chars ?? '?'} 字符），本次不可评；`,
      '不要把原始 spill 文件当结论。',
    ].join('\n')
  }

  const action = actionOf(result)
  const refusal = result.ok === false || result.status === 'error'
    ? (typeof result.error === 'string' && result.error.length > 0
      ? result.error
      : (typeof result.summary === 'string' && result.summary.length > 0 ? result.summary : '内核未说明原因'))
    : ''
  if (result.ok === false || result.status === 'error') {
    return [
      `人话解读（${action || '未知动作'}）无法给出结论：${refusal}。`,
      '本次不可评——既没有证实也没有否定任何状态，不要据此得出正面健康结论。',
    ].join('\n')
  }

  const lines = []

  if (action === 'health') {
    if (result.audit_ran === true) {
      const score = Number.isFinite(result.score) ? result.score : '?'
      lines.push(`风险读数：${score}/100（${result.score_label ?? '未标注'}；0=风险最高，100=未检出风险）。`)
      const tally = isObject(result.tally)
        ? `高危 ${result.tally.high ?? 0} / 中危 ${result.tally.medium ?? 0} / 低危 ${result.tally.low ?? 0}`
        : '分级统计缺失'
      lines.push(`审计发现 ${result.findings_count ?? 0} 条：${tally}。`)
      if (Array.isArray(result.top_risks) && result.top_risks.length > 0) {
        lines.push(`高危清单：${result.top_risks.slice(0, 5).join('、')}。`)
      }
      lines.push(`数据来源：${result.data_source ?? '未标注'}；知识图谱${result.kg_stats ? '已构建' : '未构建'}。`)
      if (result.data_stale === true) lines.push('注意：审计数据已过期，建议重新审计后再据此判断。')
      lines.push('风险读数只反映已检出问题，不代表代码无错。')
      lines.push('它与 coderef_report 评估台的加权健康记分卡不是同一指标（后者按维度权重聚合，可能只覆盖部分维度）；汇报时请写清用的是哪一个。')
    } else {
      lines.push('风险读数：不可评（尚未运行 coderef_audit，没有审计数据）。')
      lines.push(
        `确定性背景：知识图谱${result.kg_stats ? '已构建' : '未构建'}；`
        + `Prompt 合规 ${result.prompt?.prompt_count ?? 0} 条。`,
      )
      lines.push('未审计 ≠ 无风险；本次不给健康分，也没有任何正面健康结论。')
    }
  } else if (action === 'dashboard') {
    if (typeof result.preferred_entry === 'string' && result.preferred_entry.length > 0) {
      lines.push(`项目评估台已存在（技术深挖页）：${result.preferred_entry}`)
      lines.push('用户入口是人话报告 .coderef/report/plain/index.html；不再单独产第二份仪表盘，避免同一指标出现两个版本。')
    } else if (typeof result.report_file === 'string' && result.report_file.length > 0) {
      lines.push(`健康仪表盘已生成：${result.report_file}`)
      if (result.data_source && result.data_source !== 'none') {
        lines.push(`数据来源：${result.data_source}；健康分 ${result.score ?? '?'}/100（${result.score_label ?? '未标注'}）。`)
      } else {
        lines.push('没有审计数据来源，本次健康分不可评。')
      }
    } else {
      lines.push('仪表盘不可评：没有评估台入口，也没有生成独立仪表盘。')
    }
  } else if (action === 'wiki') {
    if (typeof result.output_dir === 'string' && result.output_dir.length > 0) {
      lines.push(`Wiki 人话文档已生成到：${result.output_dir}`)
      lines.push(`覆盖 ${result.module_count ?? 0} 个模块 / ${result.total_files ?? 0} 个文件，共 ${Array.isArray(result.documents) ? result.documents.length : 0} 篇。`)
      if (Array.isArray(result.errors) && result.errors.length > 0) {
        lines.push(`有 ${result.errors.length} 项注意：${result.errors.slice(0, 5).join('；')}`)
      }
    } else {
      lines.push('Wiki 不可评：没有产出目录。')
    }
  } else if (action === 'prompt') {
    const count = Number.isFinite(result.asset_count) ? result.asset_count : 0
    const compliance = isObject(result.compliance) ? result.compliance : {}
    if (count === 0 && (compliance.prompt_count ?? 0) === 0) {
      lines.push('Prompt 治理不可评：没有 Prompt 资产，也没有合规审计记录（不等于没有风险）。')
    } else {
      lines.push(
        `Prompt 治理：${count} 个资产；合规审计 ${compliance.prompt_count ?? 0} 条，`
        + `注入 ${compliance.injection_count ?? 0} / 一致性 ${compliance.consistency_count ?? 0}，`
        + `跨模块关注 ${result.cross_module_count ?? 0} 处。`,
      )
    }
  } else if (action === 'assets') {
    const count = Number.isFinite(result.asset_count) ? result.asset_count : 0
    if (count === 0) {
      lines.push('创新资产不可评：暂无已固化资产（不等于项目没有创新设计）。')
    } else {
      lines.push(`已固化 ${count} 个创新资产：`)
      for (const asset of (Array.isArray(result.assets) ? result.assets : []).slice(0, 10)) {
        lines.push(`- ${asset?.canonical ?? '?'}（${asset?.category ?? '未分类'}）`)
      }
    }
  } else if (action === 'scorecard') {
    lines.push(typeof result.summary === 'string' && result.summary.length > 0
      ? result.summary : '记分卡已重算。')
    if (typeof result.path === 'string' && result.path.length > 0) {
      lines.push(`产物：${result.path}`)
    }
    if (Number.isFinite(Number(result.overall))) {
      lines.push(`总分：${result.overall}/100（记分卡口径，不是 health 的风险读数）。`)
    }
    if (Array.isArray(result.dimensions) && result.dimensions.length > 0) {
      const parts = result.dimensions
        .slice(0, 8)
        .map(item => `${item?.id ?? '?'}=${item?.status ?? '?'}${Number.isFinite(Number(item?.score)) ? `(${item.score})` : ''}`)
      lines.push(`分项：${parts.join(' · ')}`)
    }
  } else if (typeof result.summary === 'string') {
    lines.push(result.summary)
  }

  if (lines.length === 0) lines.push('本次解读不可评：内核没有给出可读结论。')
  lines.push('提示：本工具只回人话结论与产物路径，完整 JSON / HTML 请打开产物文件查看。')
  return lines.join('\n')
}
