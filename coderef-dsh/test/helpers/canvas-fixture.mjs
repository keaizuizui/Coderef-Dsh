/**
 * 画布用例的公共夹具：临时项目 + 真实形状的 semantics / flow_verify 返回体。
 *
 * 这里**不造假数据**：夹具里的模块名、文件行号、四态都是"内核会给出的那种形状"，
 * 用来验证装配与渲染逻辑；真实内核链路由 `canvas-board.mjs` 的可选真内核段与
 * GUI 实测覆盖。假 backend 只替代"内核不在场时的返回"，不替代判定口径。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const roots = []
let hooked = false

function remember(root) {
  roots.push(root)
  if (!hooked) {
    hooked = true
    process.on('exit', () => {
      for (const dir of roots) {
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 2 }) } catch { /* 退出清理尽力而为 */ }
      }
    })
  }
  return root
}

/** 内核 business_semantics 的最小真实形状（节点/边/角色/阶段/未归类）。 */
export function fixtureSemantics() {
  return {
    version: '6.0.1',
    project: 'fixture',
    stages: [
      { id: 'validate', name: '准入校验' },
      { id: 'execute', name: '执行' },
      { id: 'deliver', name: '交付' },
    ],
    actors: [
      { id: 'memory', name: '记忆' },
      { id: 'judge', name: '判定' },
      { id: 'deliver', name: '交付' },
      { id: 'unlabeled', name: '未归类' },
    ],
    nodes: [
      { module: 'core/code_knowledge_graph', title: 'code knowledge graph', actor: 'memory', stage: 'validate', anchor: 'code_knowledge_graph.py#L1', value_node: false },
      { module: 'core/graph_closure', title: 'graph closure', actor: 'memory', stage: 'validate', anchor: 'graph_closure.py#L1', value_node: false },
      { module: 'core/flow_verify', title: 'flow verify', actor: 'judge', stage: 'execute', anchor: 'flow_verify.py#L312', value_node: true },
      { module: 'core/arch_audit', title: 'arch audit', actor: 'judge', stage: 'execute', anchor: 'arch_audit.py#L1', value_node: false },
      { module: 'core/report_console', title: 'report console', actor: 'deliver', stage: 'deliver', anchor: 'report_console.py#L1', value_node: false },
      { module: 'core/canvas_engine', title: 'canvas engine', actor: 'deliver', stage: 'deliver', anchor: 'canvas_engine.py#L1', value_node: false },
      { module: 'core/orphan_a', title: 'orphan a', actor: 'unlabeled', stage: 'unlabeled', anchor: 'orphan_a.py#L1', value_node: false },
      { module: 'core/orphan_b', title: 'orphan b', actor: 'unlabeled', stage: 'unlabeled', anchor: '', value_node: false },
    ],
    edges: [
      { from: 'core/code_knowledge_graph', to: 'core/flow_verify', handoff: true, cross_actor: true, cross_stage: true },
      { from: 'core/graph_closure', to: 'core/flow_verify', handoff: false, cross_actor: true, cross_stage: true },
      { from: 'core/flow_verify', to: 'core/report_console', handoff: true, cross_actor: true, cross_stage: true },
      { from: 'core/arch_audit', to: 'core/canvas_engine', handoff: false, cross_actor: true, cross_stage: true },
      { from: 'core/flow_verify', to: 'core/arch_audit', handoff: false, cross_actor: false, cross_stage: false },
    ],
    summary: { modules: 8, actor_labeled: 6, unlabeled_actor: 2, handoffs: 2, value_nodes: 1, has_kg: true },
    unknowns: ['actor/stage 由路径与调用边启发式推断，不是业务方确认的口径'],
  }
}

/** 人写的目标架构（含分支与交接语义；不是从代码推的）。 */
export function fixtureTargetArch() {
  return {
    version: '1',
    project: 'fixture',
    tech_roles: [
      { id: 'memory', name: '记住这个项目', target_modules: ['core/code_knowledge_graph', 'core/graph_closure'], role_keywords: ['图谱', '闭包'] },
      { id: 'judge', name: '判定这个项目', target_modules: ['core/flow_verify', 'core/arch_audit'], role_keywords: ['流程', '架构'] },
      { id: 'deliver', name: '讲给人听', target_modules: ['core/report_console', 'core/canvas_engine'], role_keywords: ['报告', '画布'] },
    ],
    business_flows: [
      {
        id: 'judge-flow',
        name: '判定一个项目',
        steps: [
          { id: 's1', name: '建调用图谱', tech_roles: ['memory'], sub_module_refs: [{ module: 'core/code_knowledge_graph' }] },
          { id: 's2', name: '验流程在不在链上', tech_roles: ['judge'], sub_module_refs: [{ module: 'core/flow_verify' }] },
          { id: 's3', name: '把判定讲成人话', tech_roles: ['deliver'], sub_module_refs: [{ module: 'core/report_console' }] },
        ],
        branches: [],
      },
    ],
    constraints: [{ from: 'memory', to: 'judge', rule: 'no_dependency' }],
    handoffs: [
      { from: 'memory', to: 'judge', label: '交证据' },
      { from: 'judge', to: 'deliver', label: '交结论' },
      { from: 'deliver', to: 'judge', label: '请拍板' },
    ],
    savedBy: 'human',
  }
}

/** 每个角色只保留一条主干步骤时用：给 s2 加一个条件分支。 */
export function withBranch(arch) {
  const flow = arch.business_flows[0]
  flow.steps[1].branches = [{ to: 's3', type: 'if', condition: '顺序推不出来' }]
  return arch
}

/** 内核 flow_verify 的真实形状（四态 + 入口 + 图谱规模）。 */
export function fixtureFlowVerify() {
  return {
    ok: true,
    order_confirmed: false,
    entry: {
      spec: 'flow_verify.FlowVerifier.verify',
      found: true,
      id: 'method:core/flow_verify:FlowVerifier.verify',
      node: 'FlowVerifier.verify (flow_verify.py:312)',
    },
    graph_stats: { has_kg: true, nodes: 128, calls_edges: 260, edges: 400 },
    steps: [
      {
        keyword: 'analyze_project',
        status: 'ordered',
        reason: '该符号在入口调用链上，且能从已确证的上一步调用关系推出',
        node: 'analyze_project (code_analyzer.py:88)',
        evidence: 'method:core/code_knowledge_graph:analyze_project',
      },
      {
        keyword: 'verify_flow',
        status: 'in_pipeline',
        reason: '在入口调用链上，但顺序推不出',
        node: 'verify_flow (flow_verify.py:667)',
        evidence: 'method:core/flow_verify:verify_flow',
      },
      {
        keyword: 'render_console',
        status: 'outside',
        reason: '管线外或动态调用',
        node: 'render_console (report_console.py:12)',
        evidence: 'module:core/report_console',
        candidates: ['render_console (report_console.py:12)'],
      },
    ],
    param_contract_in_entry: [],
  }
}

/**
 * 建一个临时项目：可选写入 declared 目标架构 / 语义文件。
 * @param {{declared?: boolean, semantics?: boolean, branch?: boolean}} [options]
 */
export function makeFixtureProject(options = {}) {
  const { declared = true, semantics = true, branch = false } = options
  const root = remember(mkdtempSync(join(tmpdir(), 'coderef-canvas-')))
  const coderefDir = join(root, '.coderef')
  mkdirSync(coderefDir, { recursive: true })
  if (declared) {
    const arch = branch ? withBranch(fixtureTargetArch()) : fixtureTargetArch()
    writeFileSync(join(coderefDir, 'target_arch.json'), `${JSON.stringify(arch, null, 2)}\n`, 'utf8')
  }
  if (semantics) {
    writeFileSync(join(coderefDir, 'business_semantics.json'), `${JSON.stringify(fixtureSemantics(), null, 2)}\n`, 'utf8')
  }
  return root
}

/**
 * 内核图谱查询的最小真实形状（stats / search / relations）。
 *
 * 节点 id 与内核一致（`func:<模块>:<符号>`），每条函数节点都带 file_path 与
 * start_line、props.doc —— 候选层要的正是这些真实字段，不是编出来的动作名。
 */
export function fixtureGraphNodes() {
  return [
    { id: 'mod:app/main', type: 'module', name: 'main', file_path: '/tmp/fixture/app/main.py', start_line: 0, props: { language: 'python' } },
    { id: 'func:app/main:main', type: 'function', name: 'main', file_path: '/tmp/fixture/app/main.py', start_line: 3, props: { doc: 'Start the demo pipeline.' } },
    { id: 'func:app/main:run_job', type: 'function', name: 'run_job', file_path: '/tmp/fixture/app/main.py', start_line: 15, props: { doc: 'Execute one job end to end.' } },
    { id: 'func:app/main:compute_result', type: 'function', name: 'compute_result', file_path: '/tmp/fixture/app/main.py', start_line: 22, props: { doc: 'Compute the summary value.' } },
    { id: 'func:app/main:publish_result', type: 'function', name: 'publish_result', file_path: '/tmp/fixture/app/main.py', start_line: 27, props: { doc: 'Write the result to stdout.' } },
    { id: 'func:core/util:helper', type: 'function', name: 'helper', file_path: '/tmp/fixture/core/util.py', start_line: 3, props: { doc: 'Normalize a value.' } },
  ]
}

export function fixtureGraphEdges() {
  return [
    { source: 'mod:app/main', target: 'func:app/main:main', type: 'CONTAINS' },
    { source: 'mod:app/main', target: 'func:app/main:run_job', type: 'CONTAINS' },
    { source: 'mod:app/main', target: 'func:app/main:compute_result', type: 'CONTAINS' },
    { source: 'mod:app/main', target: 'func:app/main:publish_result', type: 'CONTAINS' },
    { source: 'mod:core/util', target: 'func:core/util:helper', type: 'CONTAINS' },
    { source: 'func:app/main:main', target: 'func:app/main:run_job', type: 'CALLS' },
    { source: 'func:app/main:run_job', target: 'func:app/main:compute_result', type: 'CALLS' },
    { source: 'func:app/main:run_job', target: 'func:app/main:publish_result', type: 'CALLS' },
  ]
}

/**
 * 假的知识图谱查询：与内核 `coderef_query` 的三种 query_type 同形状。
 * @param {{nodes?: any[], edges?: any[]}} [options]
 */
export function makeFakeGraphQuery(options = {}) {
  const nodes = options.nodes ?? fixtureGraphNodes()
  const edges = options.edges ?? fixtureGraphEdges()
  const byId = new Map(nodes.map(node => [node.id, node]))
  return args => {
    const type = args?.query_type
    if (type === 'stats') {
      return {
        node_count: nodes.length,
        edge_count: edges.length,
        calls: edges.filter(edge => edge.type === 'CALLS').length,
        node_types: {},
        edge_types: {},
      }
    }
    if (type === 'search') {
      const keyword = String(args?.keyword ?? '').toLowerCase()
      const limit = Number(args?.limit ?? 30)
      return {
        nodes: nodes.filter(node => {
          const doc = String(node?.props?.doc ?? '').toLowerCase()
          const props = JSON.stringify(node?.props ?? {}).toLowerCase()
          return node.name.toLowerCase().includes(keyword) || doc.includes(keyword) || props.includes(keyword)
        }).slice(0, limit),
        total: nodes.length,
      }
    }
    if (type === 'relations') {
      const id = String(args?.node_id ?? '')
      const related = edges.filter(edge => edge.source === id || edge.target === id)
      const ids = new Set([id])
      for (const edge of related) { ids.add(edge.source); ids.add(edge.target) }
      return {
        nodes: [...ids].map(nodeId => byId.get(nodeId)).filter(Boolean),
        edges: related,
        total: related.length,
      }
    }
    return { error: `假图谱不支持 query_type=${String(type)}` }
  }
}

/**
 * 假内核桥：只回答画布需要的工具，名字与返回体形状都按真实内核来。
 * @param {{semantics?: any, flowVerify?: any, calls?: Array<any>, query?: Function}} [options]
 */
export function makeFakeBackend(options = {}) {
  const calls = options.calls ?? []
  return {
    available: true,
    calls,
    async call(name, args) {
      calls.push({ name, args })
      if (name === 'coderef_arch_canvas') {
        return {
          status: 'completed',
          tool: 'coderef_arch_canvas',
          format: 'data',
          project_path: args.project_path,
          tree: { entries: [] },
          semantics: options.semantics ?? fixtureSemantics(),
        }
      }
      if (name === 'coderef_flow_verify') return options.flowVerify ?? fixtureFlowVerify()
      if (name === 'coderef_query') {
        if (typeof options.query === 'function') return options.query(args)
        throw new Error(`假内核没有这个工具：${name}`)
      }
      throw new Error(`假内核没有这个工具：${name}`)
    },
  }
}
