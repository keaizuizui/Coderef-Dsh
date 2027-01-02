/**
 * 画布标注写回（`coderef_canvas_annotate`）—— **宿主侧**工具，不进内核表。
 *
 * R8 的三个动作：
 *   propose：从最近一次画布产物（`.coderef/canvas/boards.json`）提一份草案，
 *            只提 `tech_roles`（板 + 目标模块），业务流留空；
 *   ask    ：把草案交给**确认门**问一次人（交付物 + 三选一），把人的答复记成
 *            一条绑定草案指纹的 stage；这是确认 id 的唯一来源；
 *   apply  ：把**人确认过**的草案写进 `.coderef/target_arch.json`。
 *
 * 第四个动作（R6 回植）：
 *   template：按目标架构模板（`hexagonal` 六边形单体 / `modular_monolith` 模块化单体 /
 *            `detect` 自动识别）结合项目顶层目录生成**初稿草案**，同样只落
 *            `.coderef/canvas/.proposals/`（savedBy:'ai'、status:'proposal'），
 *            绝不直接写 `.coderef/target_arch.json`；照旧要人走 ask → apply。
 *            算法与内核 `core/arch_templates.py` 同口径（目录关键词匹配 + 模块级
 *            路径展开 + 主干业务流骨架），纯静态确定性，不调用 LLM。
 *
 * 三条刻意的边界：
 *   1. 草案永远落在 `.coderef/canvas/.proposals/`，且 `savedBy:'ai'`；
 *   2. apply **只收 `confirmation_id`**：确认人（answeredBy）与「已批准」都从确认门
 *      记录读，不从模型参数读。以前三个字段全由调用方给，
 *      `answeredBy === confirmedBy && approved === true` 于是能被同一次调用自满足，
 *      等于 AI 自签 `savedBy:'human'`；现在 confirmation_id 还是绑定了草案内容
 *      指纹的 stage（`canvas-annotate:<指纹>`），旧草案的确认不能替新草案开门；
 *   3. 只写 `tech_roles` / `business_flows`，其它顶层键原样保留；合并结果必须过
 *      target_arch_schema 同名字段校验，不合法就不落盘。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

import { applyProposal, buildProposal, confirmationStageFor, loadProposal, writeProposal } from '../../canvas/annotate.js'
import { validateTargetArch } from '../../canvas/target-arch.js'
import { sessionKey } from '../../guards/deny.js'
import { withReportOutput, toReport } from './host-tool-output.js'

const BOARD_JSON_SEGMENTS = ['.coderef', 'canvas', 'boards.json']

// ── 目标架构模板（R6）：与内核 core/arch_templates.py 同口径的纯静态初稿生成 ──────
//
// 为什么不直接调内核 `coderef_target_arch_set(template=…)`：那个 handler 校验完就
// 落盘 `.coderef/target_arch.json`，而本工具的边界是「AI 只产草案进 .proposals/，
// 人确认后 apply 才写」。所以模板初稿在这里按内核同口径生成，产物仍是 savedBy=ai
// 的草案，走同一条 ask → apply 人闸。

/** 模板合法 id（与 core/arch_templates.py TEMPLATES 同名）。 */
export const TARGET_ARCH_TEMPLATES = Object.freeze(['hexagonal', 'modular_monolith'])

/** 「template」参数额外接受 detect（自动识别）。 */
export const TEMPLATE_ARG_VALUES = Object.freeze([...TARGET_ARCH_TEMPLATES, 'detect'])

const TEMPLATE_NAMES = Object.freeze({ hexagonal: '六边形单体', modular_monolith: '模块化单体' })

/** 顶层通用/非业务目录（arch_templates._COMMON_DIRS 原样）。 */
const COMMON_DIRS = new Set([
  'tests', 'test', 'docs', 'doc', 'config', 'conf', 'data', 'output', 'out',
  'scripts', 'script', 'archive', 'backup', '_备份', 'uploads', 'templates',
  'static', 'media', 'assets', 'venv', 'vendor', 'node_modules', 'public',
  'volumes', '__pycache__',
  'third_party', 'migrations', 'wiki', 'knowledge', 'logs', 'cache', 'tmp',
  'temp', 'reports', 'dist', 'build', 'knowledge_base', '知识库', 'projects',
  'checkpoints', '.checkpoints',
  'coderef-report', 'report', 'result', 'results', 'artifacts', 'generated',
  '产出', '报告', '制品',
])

const HEX_DIRS = new Set(['domain', 'application', 'adapters', 'infrastructure', 'ports', 'use_cases', 'usecases'])
const BACKEND_DEPS = ['fastapi', 'flask', 'django', 'spring', 'nestjs', 'express', 'gin', 'echo', 'tornado', 'aiohttp', 'quart']
const MODULAR_SHARED_DIRS = new Set(['shared', 'common', 'core', '配置中心', 'shared_lib'])
const WORKSPACE_CONTAINERS = new Set(['packages', 'apps', 'libs', 'modules', 'services', 'workspaces'])
const DEFAULT_ROLE_KEYWORDS = ['核心职责']

/** 角色骨架（arch_templates.TEMPLATES[*].role_skeleton 原样）。 */
const ROLE_SKELETONS = Object.freeze({
  hexagonal: [
    {
      id: 'api_entry',
      name: '接口入口',
      kw: ['controller', 'route', 'api', 'web', 'handler', 'interface'],
      role_keywords: ['controller', 'handler', 'endpoint', 'view', 'route', '接口', '路由', 'api', 'http'],
    },
    {
      id: 'use_case',
      name: '应用用例',
      kw: ['use_case', 'usecase', 'service', 'application'],
      role_keywords: ['service', 'usecase', 'interactor', '用例', '应用服务', '业务编排'],
    },
    {
      id: 'domain_core',
      name: '领域核心',
      kw: ['domain', 'model', 'entity', 'core'],
      role_keywords: ['domain', 'model', 'entity', 'event', 'value_object', '领域', '领域服务', '实体'],
    },
    {
      id: 'outbound_adapter',
      name: '出站适配',
      kw: ['repository', 'repo', 'adapter', 'infrastructure', 'db', 'storage', 'persistence'],
      role_keywords: ['repository', 'repo', 'adapter', 'persistence', 'storage', 'infra', '基础设施', '仓储', '持久化', '数据访问', '外部服务客户端', '适配器'],
    },
  ],
  modular_monolith: [
    {
      id: 'entry_point',
      name: '入口层',
      kw: ['web', 'gui', 'main', 'app', 'entry'],
      role_keywords: ['入口', '服务入口', '接口层', '启动器', '命令行', 'launcher', 'cli', 'server'],
    },
    { id: 'business_modules', name: '业务模块', all_biz_dirs: true, kw: [], role_keywords: [] },
    {
      id: 'shared_base',
      name: '共享底座',
      kw: ['shared', 'common', 'core', 'base', 'config', '配置'],
      role_keywords: ['基础设施', '配置', '公共组件', '工具', 'utils', 'helper', 'common', 'shared', 'base', 'core', 'config', '缓存', '日志', '异常', 'middleware'],
    },
  ],
})

/** 主干业务流骨架（arch_templates._build_flows 原样）。 */
const FLOW_SKELETONS = Object.freeze({
  hexagonal: { ids: ['api_entry', 'use_case', 'domain_core', 'outbound_adapter'], title: '主业务流程' },
  modular_monolith: { ids: ['entry_point', 'business_modules', 'shared_base'], title: '跨模块主干' },
})

/** 顶层非隐藏目录（arch_templates._top_dirs，按名排序）。 */
function templateTopDirs(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== '__pycache__')
      .map(entry => entry.name)
      .sort()
  } catch {
    return []
  }
}

const isTemplateCommonDir = name => COMMON_DIRS.has(name.toLowerCase())

/** 依赖清单里命中的后端框架关键词（arch_templates._deps_hint）。 */
function templateDepsHint(root) {
  const hits = []
  let blob = ''
  for (const file of ['requirements.txt', 'pyproject.toml', 'package.json', 'go.mod']) {
    const full = join(root, file)
    if (!existsSync(full)) continue
    try {
      blob += `\n${readFileSync(full, 'utf8').slice(0, 20000)}`
    } catch {
      // 读不了就跳过这份清单，不把它当成"没有依赖"
    }
  }
  const lower = blob.toLowerCase()
  for (const dep of BACKEND_DEPS) {
    if (new RegExp(`\\b${dep}\\b`).test(lower)) hits.push(dep)
  }
  return hits
}

/**
 * 自动识别项目形态：返回 'hexagonal' | 'modular_monolith' | null
 * （与 arch_templates.detect_template 同一评分规则）。
 * @param {string} root
 */
export function detectTemplate(root) {
  const dirs = templateTopDirs(root)
  const lower = new Set(dirs.map(d => d.toLowerCase()))
  const deps = templateDepsHint(root)
  const hexHits = [...lower].filter(d => HEX_DIRS.has(d)).length
  let hexScore = 0
  if (hexHits >= 2) hexScore = 2.0
  else if (hexHits === 1) hexScore = 0.8
  if (deps.length > 0) hexScore += 0.5
  const sharedHits = [...lower].filter(d => MODULAR_SHARED_DIRS.has(d)).length
  const bizCount = dirs.filter(d => !isTemplateCommonDir(d)).length
  let modScore = 0
  if (sharedHits > 0 && bizCount >= 3) modScore = 2.0
  else if (bizCount >= 5 && sharedHits === 0) modScore = 1.0
  if (hexScore >= modScore && hexScore >= 0.8) return 'hexagonal'
  if (modScore >= 0.8) return 'modular_monolith'
  return null
}

const isWorkspacePackage = (root, rel) => {
  const parts = rel.split('/')
  const parent = parts.length >= 2 ? parts[parts.length - 2] : ''
  if (!WORKSPACE_CONTAINERS.has(parent.toLowerCase())) return false
  const full = join(root, rel)
  return existsSync(join(full, 'package.json')) || existsSync(join(full, 'pyproject.toml'))
}

/** 把顶层目录展开为模块级相对路径 spec（arch_templates._expand_module_specs 同口径）。 */
function expandModuleSpecs(root, topDir, maxDepth = 5) {
  const specs = [topDir]
  const topPath = join(root, topDir)
  let topStat
  try {
    topStat = statSync(topPath)
  } catch {
    return specs
  }
  if (!topStat.isDirectory()) return specs
  const walk = (rel, depth) => {
    let entries
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true }).map(e => e.name).sort()
    } catch {
      return
    }
    for (const name of entries) {
      if (name.startsWith('.') || name === '__pycache__') continue
      const relChild = `${rel}/${name}`
      const full = join(root, relChild)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (name === 'test' || name === 'tests') continue
        if (isTemplateCommonDir(name) && !isWorkspacePackage(root, relChild)) continue
        const parentBase = rel.split('/').pop().toLowerCase()
        if (parentBase === 'libs' && existsSync(join(full, 'package.json'))) continue
        specs.push(relChild)
        if (depth < maxDepth) walk(relChild, depth + 1)
      } else if (name.endsWith('.py') && !['__init__.py', '__main__.py', 'conftest.py', 'setup.py'].includes(name)) {
        specs.push(relChild.slice(0, -3))
      }
    }
  }
  walk(topDir, 0)
  return specs
}

/**
 * 按模板生成 target_arch 初稿（arch_templates.build_target_arch 同口径）。
 * @param {string} root
 * @param {'hexagonal'|'modular_monolith'} templateId
 */
export function buildTemplateArch(root, templateId) {
  const skeleton = ROLE_SKELETONS[templateId]
  if (skeleton === undefined) throw new Error(`未知模板：${templateId}`)
  const dirs = templateTopDirs(root)
  const allDirs = dirs
  const bizDirs = dirs.filter(d => !isTemplateCommonDir(d))
  const used = new Set()
  const roles = []
  for (const role of skeleton) {
    let matched = []
    if (role.all_biz_dirs === true) {
      const excluded = new Set(templateId === 'modular_monolith' ? [...MODULAR_SHARED_DIRS] : [])
      matched = bizDirs.filter(d => !excluded.has(d.toLowerCase()) && !used.has(d))
    } else {
      for (const dir of allDirs) {
        if (used.has(dir)) continue
        const lower = dir.toLowerCase()
        if (role.kw.some(k => lower.includes(k))) matched.push(dir)
      }
    }
    for (const dir of matched) used.add(dir)
    const targetModules = []
    for (const dir of matched) targetModules.push(...expandModuleSpecs(root, dir))
    roles.push({
      id: role.id,
      name: role.name,
      target_modules: targetModules,
      role_keywords: role.role_keywords.length > 0 ? [...role.role_keywords] : [...DEFAULT_ROLE_KEYWORDS],
    })
  }
  const flowSkeleton = FLOW_SKELETONS[templateId]
  const byId = new Map(roles.map(role => [role.id, role]))
  const steps = []
  for (const rid of flowSkeleton.ids) {
    const role = byId.get(rid)
    if (role === undefined) continue
    steps.push({ id: rid, name: role.name, tech_roles: [rid] })
  }
  const flows = steps.length > 0 ? [{ id: 'main_flow', name: flowSkeleton.title, steps }] : []
  return {
    version: '5.0',
    project: basename(root) || root,
    tech_roles: roles,
    business_flows: flows,
    constraints: [],
  }
}

/** 前台等人答复的上限，与确认门默认值一致：超时算未确认，不算通过。 */
const ASK_TIMEOUT_MS = 120_000

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

/**
 * @param {object} options
 * @param {string | (() => string)} options.projectRoot
 * @param {any} [options.confirmation] 确认门（`skill/confirmation.js`）；缺失时 apply 一律拒绝
 * @returns {any} 工具定义
 */
export function createCanvasAnnotateTool({ projectRoot, confirmation = null }) {
  const rootOf = () => {
    const root = typeof projectRoot === 'function' ? projectRoot() : projectRoot
    return typeof root === 'string' ? root : ''
  }

  const definition = {
    name: 'coderef_canvas_annotate',
    description: [
      '把「未标注」推进成「标注」：先 propose 出草案（只提角色与目标模块，业务流留空），',
      '再用 ask 把草案交给确认门问人，人确认后拿同一个 stage 做 apply 写进 .coderef/target_arch.json。',
      '首次定标没有基础架构时，用 action=template（template=hexagonal / modular_monolith / detect）按项目顶层目录生成目标架构初稿草案——同样只进 .proposals/，不直接写 target_arch.json。',
      '草案落在 .coderef/canvas/.proposals/，AI 不得自确认：apply 只收 confirmation_id，',
      '确认人（answeredBy）与批准状态都从确认门记录读，模型填的 confirmed_by / approved 一概不采信。',
      'confirmation_id 是绑定了草案内容指纹的 stage（canvas-annotate:<指纹>）：草案一变，旧确认自动失效。',
      '只写 tech_roles / business_flows；业务动作名、判断条件、结论仍要人来写，工具不代笔。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['propose', 'template', 'apply', 'ask'],
          description: 'propose=从画布出草案（不改 target_arch）；template=按目标架构模板（hexagonal/modular_monolith/detect）产初稿草案（不改 target_arch）；ask=把草案交给确认门问人（确认 id 的唯一来源）；apply=把已确认的草案写回。',
        },
        template: {
          type: 'string',
          enum: [...TEMPLATE_ARG_VALUES],
          description: '仅 action=template 用：hexagonal=六边形单体模板；modular_monolith=模块化单体模板；detect=按顶层目录与依赖自动识别模板。产物只是草案，人确认后 apply 才生效。',
        },
        path: {
          type: 'string',
          description: '项目目录（省略则用项目根）。',
        },
        proposal_path: {
          type: 'string',
          description: 'apply 时要写回的草案文件路径（propose / template 会返回；必须落在 .coderef/canvas/.proposals/ 内）。',
        },
        confirmation_id: {
          type: 'string',
          description: 'apply 时的确认门 stage（由 propose / template 给出：canvas-annotate:<草案指纹>）。确认人与批准状态从这条记录读，不能由模型代填；旧草案的 stage 不能用于新草案。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    /**
     * @param {{ action?: string, template?: string, path?: string, proposal_path?: string, confirmation_id?: string }} args
     * @param {any} [exec] 宿主执行上下文；会话只从这里取
     * @returns {Promise<any>}
     */
    async execute(args = {}, exec = undefined) {
      const action = String(args.action ?? '')
      const root = nonEmpty(args.path) ? resolve(rootOf() || '.', args.path) : rootOf()
      if (!nonEmpty(root)) return toReport({ ok: false, reason: '项目根缺失：不知道该读/写哪个项目的目标架构' })

      if (action === 'template') {
        const requested = nonEmpty(args.template) ? String(args.template).trim().toLowerCase() : ''
        if (!TEMPLATE_ARG_VALUES.includes(requested)) {
          return toReport({
            ok: false,
            reason: `template 必须是 ${TEMPLATE_ARG_VALUES.join(' / ')} 之一（收到 ${JSON.stringify(args.template ?? '')}）。`,
          })
        }
        const detected = requested === 'detect'
        const resolvedTemplate = detected ? detectTemplate(root) : requested
        if (resolvedTemplate === null) {
          return toReport({
            ok: false,
            reason: [
              'detect 未能识别项目类型：顶层目录既没有足够的六边形特征目录（domain/application/adapters/infrastructure/ports/use_cases，≥2 个，或有 1 个且依赖清单含后端框架），',
              '也没有「共享底座目录(shared/common/core/配置中心/shared_lib) + ≥3 个业务目录」或 ≥5 个业务目录。',
              '出路：先确认项目目录布局，或显式指定 template=hexagonal / template=modular_monolith。',
            ].join(''),
          })
        }
        let arch
        try {
          arch = buildTemplateArch(root, resolvedTemplate)
        } catch (error) {
          return toReport({ ok: false, reason: `按模板生成初稿失败：${String(error?.message ?? error)}` })
        }
        // applyProposal 逐条要求角色带非空 target_modules；模板里匹配不到目录的角色
        // 写了也过不了 apply，且会让 draft 看起来比实际覆盖多——在这里挑出去并如实说明。
        const emptyRoles = arch.tech_roles.filter(role => role.target_modules.length === 0).map(role => role.id)
        const keptIds = new Set(arch.tech_roles.filter(role => role.target_modules.length > 0).map(role => role.id))
        const roles = arch.tech_roles.filter(role => keptIds.has(role.id))
        const flows = arch.business_flows
          .map(flow => ({ ...flow, steps: flow.steps.filter(step => keptIds.has(step.id)) }))
          .filter(flow => flow.steps.length > 0)
        if (roles.length === 0) {
          return toReport({
            ok: false,
            reason: `模板 ${resolvedTemplate}（${TEMPLATE_NAMES[resolvedTemplate]}）在项目顶层目录里没有匹配到任何模块（顶层目录：${templateTopDirs(root).join('、') || '无'}）。提不出有效初稿；请先确认目录布局，或改用其他模板 / 手写 target_arch。`,
          })
        }
        const moduleCount = roles.reduce((n, role) => n + role.target_modules.length, 0)
        const proposal = {
          version: arch.version,
          savedBy: 'ai',
          status: 'proposal',
          project: arch.project,
          template: resolvedTemplate,
          basis: {
            mode: 'template',
            template: resolvedTemplate,
            requested,
            detected,
            roles_total: arch.tech_roles.length,
            roles_dropped: emptyRoles,
            modules: moduleCount,
          },
          tech_roles: roles,
          business_flows: flows,
          constraints: [],
          note: '模板初稿：按项目顶层目录与模板角色关键词生成（与内核 arch_templates 同口径）；仅供参考，须人确认后 apply 才写入 .coderef/target_arch.json。',
        }
        const verdict = validateTargetArch(proposal)
        if (!verdict.ok) {
          return toReport({ ok: false, reason: `模板初稿未通过 target_arch 校验，拒绝落草案：\n- ${verdict.errors.join('\n- ')}` })
        }
        const written = writeProposal({ projectRoot: root, proposal })
        if (!written.ok) return toReport({ ok: false, reason: written.reason })
        const stage = confirmationStageFor(proposal)
        return toReport({
          ok: true,
          proposal_path: written.path,
          template: resolvedTemplate,
          summary: [
            `模板初稿已生成（savedBy=ai，未生效）：${written.path}`,
            `模板：${resolvedTemplate}（${TEMPLATE_NAMES[resolvedTemplate]}）${detected ? '——由 detect 自动识别' : '——人工指定'}`,
            `角色 ${roles.length} 个 · 目标模块 ${moduleCount} 个 · 业务流骨架 ${flows.length} 条`,
            ...(emptyRoles.length > 0
              ? [`未匹配到目录的角色已剔除（不给空 target_modules 凑数）：${emptyRoles.join('、')}`]
              : []),
            '只产草案进 .coderef/canvas/.proposals/；.coderef/target_arch.json 未被写入或修改。',
            `确认 stage：${stage}`,
            `下一步：把「${written.path}」给人在草案上补业务动作名/判断条件，然后用 action=ask（proposal_path=这份草案）过一次确认门；`,
            `拿到确认后，用 action=apply + confirmation_id=${stage} 写回。`,
            `这个 stage 绑定了草案指纹 ${written.fingerprint}：草案内容一变，旧确认自动失效。`,
          ].join('\n'),
        })
      }

      if (action === 'propose') {
        const boardPath = join(root, ...BOARD_JSON_SEGMENTS)
        if (!existsSync(boardPath)) {
          return toReport({
            ok: false,
            reason: `还没有画布产物（${boardPath} 不存在）：先调 coderef_canvas_board 画一次，再根据它提草案`,
          })
        }
        let model
        try {
          model = JSON.parse(readFileSync(boardPath, 'utf8'))
        } catch (error) {
          return toReport({ ok: false, reason: `画布数据读不了：${String(error?.message ?? error)}` })
        }
        const proposal = buildProposal({ model, projectRoot: root })
        if (proposal.tech_roles.length === 0) {
          return toReport({ ok: false, reason: '画布里没有任何带模块的板：提不出角色草案（先补 target_modules 或先画一次带模块的画布）' })
        }
        const written = writeProposal({ projectRoot: root, proposal })
        if (!written.ok) return toReport({ ok: false, reason: written.reason })
        const stage = confirmationStageFor(proposal)
        return toReport({
          ok: true,
          summary: [
            `草案已生成（savedBy=ai，未生效）：${written.path}`,
            `角色 ${proposal.tech_roles.length} 个 · 覆盖模块 ${proposal.tech_roles.reduce((n, role) => n + role.target_modules.length, 0)} 个`,
            `没有标注的模块 ${proposal.basis.unannotated ?? 0} 个，仍在「未标注」板里计数。`,
            '业务流（business_flows）留空：业务动作名、判断条件、结论需要人写，工具不代笔。',
            `确认 stage：${stage}`,
            `下一步：把「${written.path}」给人看，确认后用 action=ask（proposal_path=这份草案）过一次确认门；`,
            `拿到确认后，用 action=apply + confirmation_id=${stage} 写回。`,
            `这个 stage 绑定了草案指纹 ${written.fingerprint}：草案内容一变，旧确认自动失效。`,
          ].join('\n'),
        })
      }

      if (action === 'ask') {
        if (confirmation === null || typeof confirmation?.request !== 'function') {
          return toReport({
            ok: false,
            reason: '确认门没有接上（缺 request）：本进程无法向人提问，也就拿不到可追溯的确认。',
          })
        }
        if (!nonEmpty(args.proposal_path)) {
          return toReport({ ok: false, reason: '缺少 proposal_path：ask 要问的是某一具体草案，不能用目录或空值代替。' })
        }
        const loaded = loadProposal({ projectRoot: root, proposalPath: args.proposal_path })
        if (!loaded.ok) return toReport({ ok: false, reason: loaded.reason })

        // 人可能直接改了原草案文件：文件名里的指纹只代表**生成那一刻**的内容。
        // 按当前内容再落一份规范命名的副本，让确认的路径与指纹一致；原文件不动。
        const canonical = writeProposal({ projectRoot: root, proposal: loaded.draft })
        const deliverable = canonical.ok ? canonical.path : resolve(args.proposal_path)
        const session = sessionKey(exec)
        let record
        try {
          record = await confirmation.request({
            sessionId: session,
            stage: loaded.stage,
            title: '画布标注写回',
            summary: `草案 ${loaded.fingerprint}：角色 ${loaded.draft.tech_roles.length} 个，业务流 ${loaded.draft.business_flows.length} 条；apply 后写回 .coderef/target_arch.json。`,
            deliverablePaths: [deliverable],
            // 传当前执行体里的 agent：askTimed 只接受本会话的活实例。
            ...(exec?.agent !== undefined ? { agent: exec.agent } : {}),
            timeoutMs: ASK_TIMEOUT_MS,
          })
        } catch (error) {
          return toReport({
            ok: false,
            reason: `确认门提问失败：${String(error?.message ?? error)}。没有人的答复，不能继续 apply。`,
          })
        }
        if (record?.confirmed === true && nonEmpty(record.answeredBy)) {
          return toReport({
            ok: true,
            summary: [
              '确认门已记录人的确认（来源：userQuestions.askTimed）。',
              `confirmation_id：${loaded.stage}`,
              `确认人：${record.answeredBy}`,
              `草案：${deliverable}`,
              ...(deliverable !== resolve(args.proposal_path)
                ? [`（原文件 ${resolve(args.proposal_path)} 的内容已变；按当前指纹另存了上面这份副本，原文件未改）`]
                : []),
              `下一步：action=apply，proposal_path 与 confirmation_id 都传上面这两个值。`,
            ].join('\n'),
          })
        }
        const reason = nonEmpty(record?.reason) ? record.reason : '确认门没有给出可用的确认记录'
        return toReport({
          ok: false,
          reason: [
            `确认门未确认（state=${String(record?.state ?? 'unknown')}）：${reason}`,
            '  依据：跳过、超时、无从提问都不等于确认；没有 confirmed + answeredBy 就不能 apply。',
            '  出路：先把草案给人看，等人在对话里答复「确认继续」后重跑 action=ask。',
          ].join('\n'),
        })
      }

      if (action === 'apply') {
        // 只收 confirmation_id。confirmed_by / confirmation_approved 曾经也是参数，
        // 于是调用方可以同时自填「确认人」和「已批准」，让 applyProposal 的一致性
        // 检查变成自证——这里把两个凭据都改由确认门记录提供。
        const confirmationId = nonEmpty(args.confirmation_id) ? args.confirmation_id.trim() : ''
        if (confirmationId.length === 0) {
          return toReport({
            ok: false,
            reason: [
              '缺少 confirmation_id：写回必须指向一条真实发生过的确认门记录。',
              '  apply 只收 confirmation_id（propose 给出的 canvas-annotate:<草案指纹>）；',
              '  确认人（answeredBy）与「已批准」都从这条记录读，模型自填 confirmed_by / confirmation_approved 不算数。',
              '  出路：先让人对这份草案答复一次确认门，再把那条记录的 stage 传进来。',
            ].join('\n'),
          })
        }
        if (confirmation === null || typeof confirmation?.requireConfirmed !== 'function') {
          return toReport({
            ok: false,
            reason: '确认门没有接上：本进程无法验证人工确认，拒绝把草案写成 savedBy=human。',
          })
        }

        // 确认 stage 必须绑在这份草案的内容指纹上。只按常量 stage 记账时，
        // 旧草案的确认会替新草案开门；这里先读出草案算 stage，再要求传入的
        // confirmation_id 与它一字不差。
        const loaded = loadProposal({
          projectRoot: root,
          proposalPath: nonEmpty(args.proposal_path) ? args.proposal_path : undefined,
        })
        if (!loaded.ok) return toReport({ ok: false, reason: loaded.reason })
        const expectedStage = loaded.stage
        if (confirmationId !== expectedStage) {
          return toReport({
            ok: false,
            reason: [
              `confirmation_id「${confirmationId}」与这份草案的确认 stage「${expectedStage}」不一致。`,
              '  依据：stage 绑定了草案内容指纹；草案一变，旧确认不能用于新草案。',
              `  出路：重新请人对「${args.proposal_path}」这份草案过门，并用 propose 给出的 stage。`,
            ].join('\n'),
          })
        }

        // requireConfirmed 返回拒绝理由或 undefined；它只认「已确认」，
        // 跳过/调整/超时/从未问过都不算。
        const refusal = confirmation.requireConfirmed(exec, expectedStage)
        if (typeof refusal === 'string' && refusal.length > 0) {
          return toReport({ ok: false, reason: refusal })
        }

        // 人侧来源只从确认门取，且必须落在本次调用所属会话上。
        const sources = typeof confirmation.answeredBySources === 'function'
          ? confirmation.answeredBySources(sessionKey(exec))
          : []
        const humans = Array.isArray(sources) ? sources.filter(item => nonEmpty(item)).map(item => item.trim()) : []
        if (humans.length === 0) {
          return toReport({
            ok: false,
            reason: [
              `确认门记录「${confirmationId}」没有可追溯的人侧来源（answeredBy）。`,
              '  依据：写回会落下 savedBy=human；没有人的来源，这个 human 就是编的。',
              '  出路：让确认门通过 ctx.userQuestions.askTimed 记录一次人的答复后再写回。',
            ].join('\n'),
          })
        }
        if (humans.length > 1) {
          return toReport({
            ok: false,
            reason: `本会话有 ${humans.length} 个不同的人侧来源（${humans.join('、')}）：无法确定这次写回由谁确认，拒绝代签。`,
          })
        }

        const result = applyProposal({
          projectRoot: root,
          proposal: loaded.draft,
          confirmedBy: humans[0],
          // approved 是「确认门记录已确认」的结论，不是模型给的布尔值。
          confirmation: { id: confirmationId, stage: expectedStage, answeredBy: humans[0], approved: true },
        })
        if (!result.ok) return toReport({ ok: false, reason: result.reason })
        return toReport({
          ok: true,
          summary: [
            `目标架构已写回：${result.path}`,
            `tech_roles ${result.roles} 个 · business_flows ${result.flows} 条 · savedBy=human`,
            `确认人：${result.confirmedBy}（确认门记录 ${result.confirmationId}）`,
            '下次画布会读这份文件，板与业务动作名以它为准。',
          ].join('\n'),
        })
      }

      return toReport({ ok: false, reason: 'action 必须是 propose / template / ask / apply' })
    },
  }
  return withReportOutput(definition)
}
