/**
 * 阶段十三 M5：`coderef_gov_schedule` 的人配置闸声明测试。
 *
 * 重点不是「工具能调通」，而是两件事：
 *   1. 非人会话连内核都到不了——调度写进 crontab 后会在无人值守下反复
 *      开周期、写治理库，所以闸必须落在 buildArgs；
 *   2. 内核的「已生成片段」不能被渲染成「定时已经排好」——CodeRef 不内置
 *      后台驻留，ran_builtin_timer 必须为 false，running 不是结论。
 *
 * 零新依赖：node: 内置模块 + 假 backend，返回体抄自 core/gov_schedule.py。
 */
import assert from 'node:assert/strict'

import { createKernelTool } from '../src/tools/factory.js'
import {
  assertGovSchedule,
  buildScheduleArgs,
  createGovScheduleToolDefinition,
  govScheduleToolSpec,
  resolveCallerRole,
  resolveScheduleCallerRole,
  shapeSchedule,
} from '../src/tools/declarations/gov-schedule.js'

let passed = 0
const check = async (label, fn) => { await fn(); passed += 1; console.log(`  ok  ${label}`) }

/** session → 角色，只从配置映射来；工具参数与 agent 自述都不参与。 */
const ROLES = { 'human-1': 'human', 'ai-1': 'main_ai', 'auditor-1': 'auditor' }
const HUMAN_EXEC = { agent: { session: { id: 'human-1' } } }
const AI_EXEC = { agent: { session: { id: 'ai-1' } } }

/** core/gov_schedule.py::render 的真实成功返回体（字段抄自源码）。 */
const SCHEDULE_OK = {
  ok: true,
  tool: 'coderef_gov_schedule',
  project_path: '/project',
  cron_expression: '0 6 * * 1',
  cycle_counts: { total: 3, open: 1 },
  overdue_cycles: [{
    id: 'cyc_1',
    name: '体检 C1',
    end_date: '2026-01-01',
    hint: '已过截止日仍未收尾，建议复检并 coderef_gov_close',
  }],
  ran_builtin_timer: false,
  runnable_script: '/project/.coderef/run_cycle.py',
  script_written: true,
  run_command: "python '/project/.coderef/run_cycle.py' --project /project --name \"体检\"",
  check_command: "python '/project/.coderef/run_cycle.py' --project /project --check",
  cron_block: '# CodeRef 5.2 定期体检调度片段\n0 6 * * 1  python run_cycle.py --project /project',
  ci_note: '建议在 cron/CI 外层触发，CodeRef 本身不做后台定时。',
  last_closed_cycle: null,
}

function tool(answer, options = {}) {
  const calls = []
  const backend = {
    available: true,
    async call(name, args, opts) {
      calls.push({ name, args, opts })
      if (options.throws) throw options.throws
      return typeof answer === 'function' ? answer(name, args) : answer
    },
  }
  const built = createKernelTool(govScheduleToolSpec({
    backend, projectRoot: '/project', roles: ROLES, ...options.spec,
  }))
  return { ...built, calls }
}

console.log('\n# 声明：name / kernelTool / 人配置描述')
const spec = govScheduleToolSpec({ roles: ROLES })
const definition = createGovScheduleToolDefinition({ roles: ROLES })

await check('name 与 kernelTool 都是 coderef_gov_schedule', () => {
  assert.equal(spec.name, 'coderef_gov_schedule')
  assert.equal(spec.kernelTool, 'coderef_gov_schedule')
  assert.equal(definition.name, 'coderef_gov_schedule')
})
await check('description 明写「人配置调度，AI 不得自行创建/修改调度」', () => {
  assert.match(spec.description, /人配置调度，AI 不得自行创建\/修改调度/)
  assert.match(definition.description, /人配置调度，AI 不得自行创建\/修改调度/)
  assert.match(spec.description, /只有配置映射为 human 的人会话/)
})
await check('参数 schema 没有 role 字段，模型塞不进角色自述', () => {
  assert.deepEqual(Object.keys(spec.parameters.properties), ['cron_expr', 'command', 'output_dir'])
  assert.equal(JSON.stringify(spec.parameters).includes('"role"'), false)
})

console.log('\n# 人配置闸：角色只来自配置映射')
await check('resolveCallerRole 只认配置映射，未映射/非法值返回 null', () => {
  assert.equal(resolveCallerRole(HUMAN_EXEC, { roles: ROLES }), 'human')
  assert.equal(resolveCallerRole(AI_EXEC, { roles: ROLES }), 'main_ai')
  assert.equal(resolveCallerRole({ agent: { session: { id: 'nobody' } } }, { roles: ROLES }), null)
  assert.equal(resolveCallerRole(undefined, { roles: ROLES }), null)
  assert.equal(resolveCallerRole(HUMAN_EXEC), null, '没有配置映射时 fail closed')
  assert.equal(resolveCallerRole(HUMAN_EXEC, { roles: { 'human-1': 42 } }), null)
})
await check('buildArgs：非人会话被拒（main_ai / auditor / 未映射 / 无配置）', () => {
  for (const role of ['main_ai', 'auditor', undefined, null]) {
    assert.throws(
      () => buildScheduleArgs({ cron_expr: '0 6 * * 1' }, { callerRole: role, projectRoot: '/project' }),
      /人配置调度，AI 不得自行创建\/修改调度/,
    )
  }
})
await check('buildArgs：人会话才映射内核参数，且不透传 role 自述', () => {
  const mapped = buildScheduleArgs(
    { cron_expr: '0 9 * * 1', command: 'coderef_arch_gap', output_dir: '/tmp/out', role: 'human' },
    { callerRole: 'human', projectRoot: () => '/project' },
  )
  assert.deepEqual(mapped, {
    project_path: '/project',
    cron_expr: '0 9 * * 1',
    command: 'coderef_arch_gap',
    output_dir: '/tmp/out',
  })
  assert.equal('role' in mapped, false)
})
await check('buildArgs：自定义 roleResolver 也必须解析出 human', () => {
  const resolver = exec => (exec?.agent?.session?.id === 'trusted' ? 'human' : 'main_ai')
  const built = tool(SCHEDULE_OK, { spec: { roleResolver: resolver } })
  assert.throws(
    () => buildScheduleArgs({}, { callerRole: resolver(AI_EXEC), projectRoot: '/project' }),
    /只有配置映射为 human 的人会话/,
  )
  assert.equal(typeof built.call, 'function')
})

console.log('\n# 工厂路径：非人会话连内核都调不到')
await check('AI 会话调用 → isError，内核调用次数为 0', async () => {
  const { call, calls } = tool(SCHEDULE_OK)
  const outcome = await call({ cron_expr: '0 6 * * 1' }, AI_EXEC)
  assert.equal(outcome.isError, true)
  assert.match(outcome.content[0].text, /人配置调度，AI 不得自行创建\/修改调度/)
  assert.match(outcome.content[0].text, /只有配置映射为 human 的人会话/)
  assert.equal(calls.length, 0, '非人会话不得触发内核写出 run_cycle.py')
})
await check('审计者会话同样被拒', async () => {
  const { call, calls } = tool(SCHEDULE_OK)
  const outcome = await call({}, { agent: { session: { id: 'auditor-1' } } })
  assert.equal(outcome.isError, true)
  assert.equal(calls.length, 0)
})
await check('工具参数里塞 role:"human" 也盖不过配置映射', async () => {
  const { call, calls } = tool(SCHEDULE_OK)
  const outcome = await call({ role: 'human', cron_expr: '*/5 * * * *' }, AI_EXEC)
  assert.equal(outcome.isError, true)
  assert.equal(calls.length, 0)
})
await check('未映射会话 fail closed，不靠 exec.agent.role 自述放行', async () => {
  const { call, calls } = tool(SCHEDULE_OK)
  const exec = { agent: { session: { id: 'unknown' }, role: 'human' } }
  const outcome = await call({}, exec)
  assert.equal(outcome.isError, true)
  assert.equal(calls.length, 0)
})
await check('宿主认证的 human 身份可用于 schedule，模型参数不能覆盖', async () => {
  const { call, calls } = tool(SCHEDULE_OK, {
    spec: { getHumanIdentity: exec => exec?.host?.auth?.actor },
  })
  const outcome = await call({ actor: 'MODEL-FORGED', confirmedBy: 'MODEL-FORGED' }, {
    ...AI_EXEC,
    host: { auth: { actor: 'human-1' } },
  })
  assert.equal(outcome.isError, false, outcome.content?.[0]?.text)
  assert.equal(calls.length, 1)
})
await check('短期 stage 派生角色不进入 schedule 专用解析', () => {
  const effective = { [AI_EXEC.agent.session.id]: 'human' }
  assert.equal(resolveCallerRole(AI_EXEC, { roles: effective }), 'human')
  assert.equal(resolveScheduleCallerRole(AI_EXEC, {
    roles: ROLES,
    getHumanIdentity: () => undefined,
  }), 'main_ai')
})
await check('人会话调用 → 通过，内核收到映射后的参数', async () => {
  const { call, calls } = tool(SCHEDULE_OK)
  const outcome = await call({ cron_expr: '0 6 * * 1', command: 'coderef_scan' }, HUMAN_EXEC)
  assert.equal(outcome.isError, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'coderef_gov_schedule')
  assert.deepEqual(calls[0].args, {
    project_path: '/project',
    cron_expr: '0 6 * * 1',
    command: 'coderef_scan',
  })
  assert.match(outcome.summary, /逾期未收尾 1 期/)
})

console.log('\n# 内容断言：running 不是结论，也不许谎称内置定时')
await check('assert 接受真实成功返回体', () => {
  const verdict = assertGovSchedule(SCHEDULE_OK)
  assert.equal(verdict.ok, true, verdict.reason)
})
await check('assert 拒绝 running 当结论', () => {
  const verdict = assertGovSchedule({ status: 'running', task_id: 't-1' })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /running 只是中间状态，不是调度已配置的结论/)
})
await check('工厂路径下 running 也到不了模型', async () => {
  const { call } = tool({ status: 'running', task_id: 't-1' })
  const outcome = await call({}, HUMAN_EXEC)
  assert.equal(outcome.isError, true)
  assert.match(outcome.content[0].text, /running 只是中间状态，不是调度已配置的结论/)
})
await check('ran_builtin_timer=true 被拒（不许说 CodeRef 自己会定时）', () => {
  const verdict = assertGovSchedule({ ...SCHEDULE_OK, ran_builtin_timer: true })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /不内置后台定时/)
})
await check('缺 cron_block / cycle_counts / runnable_script 都判为未通过', () => {
  for (const key of ['cron_block', 'cycle_counts', 'runnable_script']) {
    const broken = { ...SCHEDULE_OK }
    delete broken[key]
    assert.equal(assertGovSchedule(broken).ok, false, key)
  }
})
await check('脚本写出失败时断言拒绝，渲染明确提示勿安装', async () => {
  const failedScript = { ...SCHEDULE_OK, script_written: false, runnable_script: '' }
  assert.equal(assertGovSchedule(failedScript).ok, false)
  const text = shapeSchedule(failedScript)
  assert.match(text, /写出失败/)
})
await check('内核明确报错时是诚实的失败，不是「已排好定时」', async () => {
  const { call } = tool({ status: 'error', error: '项目路径不可写' })
  const outcome = await call({}, HUMAN_EXEC)
  assert.equal(outcome.isError, true)
  assert.match(outcome.content[0].text, /内核返回错误：项目路径不可写/)
  assert.match(outcome.content[0].text, /内核返回原文：.*项目路径不可写/)
  assert.doesNotMatch(outcome.content[0].text, /已排好定时/)
})

console.log('\n# 渲染：人话 + 尚未生效')
await check('渲染点明人配置闸与「尚未安装到 cron/CI」', () => {
  const text = shapeSchedule(SCHEDULE_OK)
  assert.match(text, /人配置调度，AI 不得自行创建\/修改调度/)
  assert.match(text, /尚未安装到 cron\/CI，不会自动生效/)
  assert.match(text, /cron 表达式：0 6 \* \* 1/)
  assert.match(text, /体检 C1/)
})
await check('渲染不把片段说成已经生效', () => {
  const text = shapeSchedule(SCHEDULE_OK)
  assert.doesNotMatch(text, /定时已经排好/)
  assert.doesNotMatch(text, /已启动后台定时/)
})
await check('直接调用 render 时 running 也带人配置标注', () => {
  const text = shapeSchedule({ status: 'running', task_id: 't-1' })
  assert.match(text, /人配置调度，AI 不得自行创建\/修改调度/)
  assert.match(text, /running 只是中间状态/)
})

console.log(`\n${passed} checks passed\n`)
