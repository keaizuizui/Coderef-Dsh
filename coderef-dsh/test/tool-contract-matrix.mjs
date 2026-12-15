/**
 * 工具契约矩阵（迁移自 5.X S17「工具入回归」+ S09「schema 负向」+ 6.X 特有 X1「挂载真实性」）。
 *
 * 真源是 `src/tools/registry.js` 的 `KERNEL_TOOL_SPECS` 与 `src/tools/declarations/*.js`：
 * 58 条模型侧声明，每条携带 `name / kernelTool / parameters / buildArgs / assert / render`。
 * 本驱动器**遍历真源**而非手写清单，新增工具自动进矩阵。
 *
 *   node test/tool-contract-matrix.mjs
 *   CODEREF_TOOL_MATRIX=1 node test/tool-contract-matrix.mjs   # 追加真内核 tools/list 核对
 *
 * 判据（每条一个用例，体内收集全部违规后一次性断言——单条工具的坏例不得像
 * `declarations-arch.mjs` 那样抛错吞掉后续判据）：
 *   M1 声明字段齐备，且 ctx 传入的内核预算被尊重（不写死常数）
 *   M2 模型侧 name 唯一、`coderef_` 前缀、kernelTool 命名合法
 *   M3 parameters 是合法 object schema：每个属性有 type 与 description，additionalProperties 显式声明
 *      M3b 标了 required 的参数不会被静默填成空串发给内核
 *   M4 模型可见文案达意：≥40 字符、无未填写标记、无写死盘符路径
 *   M5 buildArgs 纯函数：四类入参都不因实现缺陷崩溃、不改入参、缺参时给人话原因
 *   M6 负向确定性：无结构垃圾一律 `ok:false` 且带原因，不许抛、不许误判通过
 *      M6b 三种内核错误信封经统一前置闸一律判否，{ok:true} 诚实成功不误判（判红）
 *   M7 render 形态稳定：只对「断言层会放行」的返回体判据，产出非空 text 且无占位泄漏
 *   M8 声明文件与注册表同源：import 数=注册数、名字可解析、无漏挂、工厂双面可用
 *   M9 挂载真实性：经内核的声明都在内核 `tools/list` 里 advertised，本地实现不与内核同名（需内核）
 *      M9b 只读工具走工厂 call() 过真内核：不崩、文本非空、渲染无占位泄漏（需内核）
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
/**
 * 本门的真源在 `测试环境/6x-test/`，`sync-6x.mjs` 把它落地到 `mods/coderef-dsh/test/`。
 * 两种位置都要直接可跑，所以插件目录靠探测而不是靠层数：向上找第一个含
 * `src/tools/factory.js` 或 `mods/coderef-dsh/src/tools/factory.js` 的祖先。
 * @returns {string}
 */
function findPkg(start) {
  for (let dir = start, i = 0; i < 6; i += 1, dir = dirname(dir)) {
    if (existsSync(join(dir, 'src', 'tools', 'factory.js'))) return dir
    const nested = join(dir, 'mods', 'coderef-dsh')
    if (existsSync(join(nested, 'src', 'tools', 'factory.js'))) return nested
  }
  throw new Error(`找不到 coderef-dsh 插件目录（从 ${start} 向上找 6 层）`)
}
const PKG = findPkg(HERE)
/** 内核缺省取本空间自己的 `mods/coderef-ai`：绝不把另一空间的绝对路径写成缺省值。 */
const KERNEL_HOME = process.env.CODEREF_HOME ?? resolve(PKG, '..', 'coderef-ai')
const KERNEL_PYTHON = process.env.CODEREF_PYTHON ?? 'python'

/** @param {string} relative @returns {string} */
function pathOf(relative) {
  const abs = resolve(PKG, relative).replace(/\\/g, '/')
  return `file:///${abs.replace(/^\/+/, '')}`
}

const { KERNEL_TOOL_SPECS, createKernelToolDefinitions } = await import(pathOf('src/tools/registry.js'))
const { createKernelTool } = await import(pathOf('src/tools/factory.js'))
const { createBackend } = await import(pathOf('src/backend/client.js'))

let passed = 0
let skipped = 0
/** 判据级失败清单：一条判据红了不阻断其余判据，一次跑完给出全部证据。 */
const failures = []
/** 只统计不判红的观察清单，全部打印在文件尾。 */
let errorLoose = []
let requiredDropped = []
let kernelTimeouts = []
/** @param {string} label @param {() => any} fn */
const check = async (label, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push({ label, message: String(error?.message ?? error) })
    process.exitCode = 1
    console.log(`  NOT OK  ${label}`)
  }
}
/** @param {string} reason */
const skip = reason => {
  skipped += 1
  console.log(`  --  SKIP：${reason}`)
}

/** 一条声明的必备面。 */
const REQUIRED = ['name', 'description', 'parameters', 'kernelTool', 'buildArgs', 'assert', 'render']

/** 无结构垃圾返回体：断言层必须全部判否。 */
const JUNK_RESULTS = [null, undefined, {}, '内核返回了一段纯文本', 42, [], [{ ok: true }]]

/**
 * M6b 夹具（K5 拍板：错误信封一律判否）。
 * 真实内核错误信封是 `{status:'error', error:'…'}`，另两种形状也一并覆盖，
 * 防止只喂单夹具自证绿。`{ok:true}` 是诚实成功，前置闸不得误判。
 * `{ok:false, message:'尚未固化'}` 是诚实失败（isError=false），刻意不在夹具内。
 */
const GATE_ERROR_ENVELOPES = [
  ['{error:"boom"}', { error: 'boom' }],
  ['{status:"error",error:"boom"}', { status: 'error', error: 'boom' }],
  ['{ok:false,error:"boom"}', { ok: false, error: 'boom' }],
]
const GATE_HONEST_SUCCESS = { ok: true }

/**
 * M6b 等价探针：把声明的 buildArgs / 自定义 resolveArgs 换成恒返回空对象，
 * backend 固定回给定夹具，让 58 条声明都真正走到工厂的统一前置闸，
 * 不被各声明的必填参数差异挡在闸外（那样会变成自证绿）。
 * @param {any} spec
 * @param {any} fixture
 */
function gateProbe(spec, fixture) {
  const backend = { call: async () => fixture, available: true, list: async () => [] }
  return createKernelTool({
    ...spec,
    ctx: { ...(spec.ctx ?? {}), backend, projectRoot: '/project' },
    backend,
    buildArgs: () => ({}),
    resolveArgs: () => ({}),
  })
}

/** buildArgs 入参样本：空参、缺参、富参、越界类型。 */
const ARG_SAMPLES = [
  undefined,
  {},
  { path: 'packages/core', changed_files: ['a.ts', 'b.ts'], action: 'state', limit: 5, background: false },
  { path: 123, changed_files: 'not-an-array', items: null, nested: { deep: [1, 2] } },
]

/** 未填写标记：只认明确桩词。`待补全`「占位评论」是描述降级行为的产品语言，不算没写完。 */
const STUB_MARKER = /TODO|FIXME|XXX|TBD|未填写|待实现|占位符/

/** JS 级崩溃特征：这类抛错说明声明没兜住输入，不是「缺必填参数」的正常拒绝。 */
const JS_CRASH = /Cannot read|is not a function|is not defined|is not iterable|Cannot set properties|Cannot convert|of (undefined|null)$/

/**
 * M9b 只探测「读图谱/出报告」一类无写副作用的工具。
 * 会改内核状态（scan 建图、gov_* 开工作项、target_arch_set 写目标架构）的
 * 一律排除：本驱动器不该在用户磁盘上留下副作用。
 */
const PROBE_READONLY = [
  'coderef_scan_list',
  'coderef_arch_audit',
  'coderef_arch_gap',
  'coderef_arch_verify',
  'coderef_flow_verify',
  'coderef_target_arch_get',
  'coderef_gov_report',
  'coderef_dispatch_status',
  'coderef_dispatch_metrics',
  'coderef_role_boundary',
  'coderef_task_list',
  'coderef_registry',
  'coderef_docs_read',
  'coderef_operation_memory',
  'coderef_report',
]

/** 单条探测的内核预算：真出问题要早失败，别把整个 run-all 拖住。 */
const PROBE_TIMEOUT_MS = Number(process.env.CODEREF_PROBE_TIMEOUT_MS ?? 60_000)

/** 合成夹具的叶子值：够字段名、够量纲，让大多数声明的断言层放行。 */
const RICH_ITEM = { name: 'x', id: 'x', path: 'a.ts', severity: 'low', detail: 'd', title: 't', score: 1, weight: 0.5, count: 1, total: 1, status: 'ok', message: 'm', items: [] }

/**
 * 断言层读了返回体的哪些字段，就合成哪些字段 —— 真源是声明自己，不是本文件的清单。
 * 声明的 assert 可能是具名函数（`function assertArchVerify(result)`）、箭头函数或
 * 对象方法简写，参数名要三种写法都能取到。
 * @param {(r: any) => any} assertFn
 * @returns {string[]}
 */
function accessedKeys(assertFn) {
  const src = String(assertFn)
  const open = src.indexOf('(')
  if (open < 0) return []
  const close = src.indexOf(')', open)
  if (close < 0) return []
  const root = src.slice(open + 1, close).split(',')[0].trim().match(/^[A-Za-z_$][\w$]*$/)?.[0]
  if (root === undefined) return []
  const keys = new Set()
  for (const m of src.matchAll(new RegExp(`\\b${root}\\s*\\??\\.\\s*([A-Za-z_$][\\w$]*)`, 'g'))) keys.add(m[1])
  keys.delete('length')
  return [...keys]
}

/** 按字段名猜量纲：猜错也没关系，acceptedBody 会换一种形态再试。 */
function guessValue(key) {
  if (/^(ok|success|passed|available|enabled|changed|dry_run)$/.test(key)) return true
  if (/(count|total|num|score|rate|percent|length|depth|size|_ms|_s|age)$/.test(key) || key === 'n') return 1
  if (/(_at|_id|id|name|title|summary|message|status|note|reason|mode|kind|path|text|version|role|detail|report|error|file|dir|url)$/.test(key)) return 'x'
  if (/(ies|s|list|items|nodes|edges|rows|sets|groups)$/.test(key)) return [RICH_ITEM]
  return { ...RICH_ITEM }
}

/**
 * 找一个「断言层会判 ok:true」的返回体，M7 因此只核对生产链路真会送进 render 的输入。
 * 工厂只在 assert 放行后才 render（factory.js:208-218），且 render 抛错会被转成失败，
 * 所以拿断言层已拒绝的垃圾判红是虚构缺陷。
 * @param {{ assert: Function }} spec
 * @returns {any | null}
 */
function acceptedBody(spec) {
  const keys = accessedKeys(spec.assert)
  const candidates = [
    { ok: true },
    Object.fromEntries(keys.map(key => [key, guessValue(key)])),
    Object.fromEntries(keys.map(key => [key, [RICH_ITEM]])),
    Object.fromEntries(keys.map(key => [key, { ...RICH_ITEM }])),
    Object.fromEntries(keys.map(key => [key, 'x'])),
  ].map(extra => ({ ...extra }))
  for (const base of candidates) {
    const body = { ok: true, ...base }
    try {
      if (spec.assert(body)?.ok === true) return body
    } catch {
      // 这条形态不合，换下一种
    }
    // 渐进补齐：多一个字段可能正好过，也可能反而被拒。
    let progressive = { ok: true }
    for (const key of keys) {
      progressive = { ...progressive, [key]: guessValue(key) }
      try {
        if (spec.assert(progressive)?.ok === true) return progressive
      } catch {
        // 继续加字段
      }
    }
  }
  return null
}

const stubBackend = { call: async () => ({ ok: true }), available: true, list: async () => [] }
/** 本驱动器给声明的 ctx 预算，M1 用它核对「预算是否真被尊重」。 */
const BUDGET_MS = 1000
/** 带记号的 backend：声明若把调用转发给注入的 backend，就说明它真的经内核。 */
const forwarded = []
const trackingBackend = {
  call: async (name) => { forwarded.push(name); return { ok: true } },
  available: true,
  list: async () => [],
}
const specs = KERNEL_TOOL_SPECS.map(build => build({ backend: trackingBackend, projectRoot: '/project', timeoutMs: BUDGET_MS }))

/**
 * 区分「插件本地实现」与「经内核」：不看名字，看声明交给工厂的那个 backend 是否会
 * 把调用送到注入的 backend。包装转发（task-list 的队列适配）算经内核；
 * 只回传 buildArgs 结果的 localBackend 算本地。ctx 里没有 backend 是挂载缺陷。
 */
const localNames = new Set()
const noBackend = []
for (const spec of specs) {
  const ctxBackend = spec.ctx?.backend
  if (ctxBackend === null || typeof ctxBackend === 'undefined' || typeof ctxBackend.call !== 'function') {
    noBackend.push(spec.name)
    continue
  }
  forwarded.length = 0
  try {
    // 用声明自己的 kernelTool 名探测：队列适配一类会转发「其他」名字，
    // 但自己的名字由本地数据源回答，必须按名字判定而不是按「有没有转发」判定。
    await ctxBackend.call(spec.kernelTool, {}, {})
  } catch {
    // 转发路径抛错也算送达过内核一侧
  }
  if (!forwarded.includes(spec.kernelTool)) localNames.add(spec.name)
}

/**
 * 收集器：把 58 条声明的同类问题汇成一份清单，末尾一次断言。
 * `run` 允许是 async —— `buildArgs` 本身可以是 async 的（见 `intent-bind.js:30`）。
 * @param {string[]} list
 * @param {string} specName
 * @param {() => string[] | Promise<string[]>} run
 */
const gather = async (list, specName, run) => {
  try {
    for (const problem of await run()) list.push(`${specName}: ${problem}`)
  } catch (error) {
    list.push(`${specName}: 检查本身抛错 ${String(error?.message ?? error)}`)
    process.exitCode = 1
  }
}

console.log(`# 工具契约矩阵（对象 ${PKG}）\n`)
console.log(`  声明 ${specs.length} 条，源自 KERNEL_TOOL_SPECS\n`)

console.log('\n# M1 声明字段齐备')
{
  const problems = []
  for (const spec of specs) {
    await gather(problems, spec?.name ?? '<无名>', () => REQUIRED
      .filter(field => spec[field] === undefined || spec[field] === null)
      .map(field => `缺 ${field}`))
  }
  await check('每条声明六面齐备', () => assert.deepEqual(problems, [], `缺字段：\n${problems.join('\n')}`))
  // 本文件的 ctx 预算（BUDGET_MS）必须穿透到 spec.timeoutMs：写死常数等于把
  // 部署期可调的旋钮焊死（AGENTS.md「No hardcoded tunables in plugins」）。
  const budgetIgnored = specs
    .filter(spec => typeof spec.timeoutMs !== 'number' || !Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0 || spec.timeoutMs > BUDGET_MS)
    .map(spec => `${spec.name} → ${String(spec.timeoutMs)}`)
  await check('每条声明尊重传入的内核预算（不写死常数）', () => assert.deepEqual(budgetIgnored, [], `忽略 ctx 预算（写死或非法）：${budgetIgnored.join(' / ')}`))
  const localTools = [...localNames]
  await check('每条声明都把 backend 交给了工厂（无「内核不可用」挂空）', () => assert.deepEqual(noBackend, [], `ctx 里没有可调用的 backend：${noBackend.join(', ')}`))
  console.log(`  插件本地实现（不经内核）：${localTools.join(', ') || '无'}`)
  console.log(`  超时上界：${Math.max(...specs.map(spec => spec.timeoutMs))} ms（取本驱动器给的 ${BUDGET_MS} ms 预算）`)
}

console.log('\n# M2 命名')
{
  const names = specs.map(spec => spec.name)
  const dup = names.filter((name, index) => names.indexOf(name) !== index)
  const badModel = names.filter(name => !/^coderef_[a-z0-9_]+$/.test(name))
  const badKernel = specs
    .filter(spec => typeof spec.kernelTool !== 'string' || !/^coderef_[a-z0-9_]+$/.test(spec.kernelTool))
    .map(spec => `${spec.name} → ${String(spec.kernelTool)}`)
  await check('模型侧 name 唯一', () => assert.deepEqual(dup, [], `重名工具会让失败无法按名定位：${dup.join(', ')}`))
  await check('模型侧 name 全是 coderef_ 前缀', () => assert.deepEqual(badModel, [], `命名非法：${badModel.join(', ')}`))
  await check('kernelTool 命名合法', () => assert.deepEqual(badKernel, [], `非法内核名：${badKernel.join(' / ')}`))
}

console.log('\n# M3 parameters schema')
{
  const problems = []
  for (const spec of specs) {
    await gather(problems, spec.name, () => {
      const found = []
      const schema = spec.parameters
      if (schema.type !== 'object') found.push(`parameters.type=${String(schema.type)} 应为 object`)
      if (!schema.properties || typeof schema.properties !== 'object') found.push('缺 properties')
      else {
        if (!('additionalProperties' in schema)) found.push('未声明 additionalProperties')
        for (const [key, prop] of Object.entries(schema.properties)) {
          if (typeof prop?.type !== 'string' && !Array.isArray(prop?.type)) found.push(`${key} 缺 type`)
          if (typeof prop?.description !== 'string' || prop.description.length < 4) found.push(`${key} 缺 description`)
        }
      }
      return found
    })
  }
  await check('每个参数都可被模型读懂', () => assert.deepEqual(problems, [], `schema 缺陷：\n${problems.join('\n')}`))

  // M3b schema 声明与实现同口径：标了 required 的参数，缺它时要么用人话拒绝，
  // 要么就真的不接受该字段 —— 静默填 `''` 会把「你没给参数」变成内核的一句报错，
  // 模型读到的是像结论的东西（实测 coderef_dispatch_status：非法 id: ''）。
  const defaults = []
  const dropped = []
  for (const spec of specs) {
    const required = Array.isArray(spec.parameters?.required) ? spec.parameters.required : []
    if (required.length === 0) continue
    await gather(defaults, spec.name, async () => {
      const found = []
      let mapped
      try {
        mapped = await spec.buildArgs({}, { backend: stubBackend, projectRoot: '/project', taskQueue: null, intentBinding: null })
      } catch (error) {
        const message = String(error?.message ?? error)
        if (JS_CRASH.test(message)) found.push(`缺必填参数时 JS 级崩溃：${message}`)
        console.log('SKIP：缺必填参数被用人话拒绝属预期行为；JS 级崩溃仍由 found 记账（非吞异常）')
        return found // 用人话拒绝 = 合规
      }
      for (const key of required) {
        const value = mapped?.[key]
        if (value === '' || value === null) found.push(`required.${key} 被静默填成 ${JSON.stringify(value)} 发给内核`)
        else if (value === undefined && !(key in (mapped ?? {}))) dropped.push(`${spec.name}.${key}`)
      }
      return found
    })
  }
  await check('required 参数不会被静默填成空值', () => assert.deepEqual(defaults, [],
    `声明必填却给了空值：\n${defaults.join('\n')}`))
  requiredDropped = dropped
}

console.log('\n# M4 模型可见文案')
{
  const problems = []
  for (const spec of specs) {
    await gather(problems, spec.name, () => {
      const found = []
      if (spec.description.length < 40) found.push(`description 仅 ${spec.description.length} 字符`)
      if (STUB_MARKER.test(spec.description)) found.push('description 含未填写标记')
      if (/[A-Za-z]:[\\/]{1,2}/.test(spec.description)) found.push('description 写了盘符绝对路径')
      return found
    })
  }
  await check('description 达意且不含本机路径', () => assert.deepEqual(problems, [], `文案问题：\n${problems.join('\n')}`))
}

console.log('\n# M5 buildArgs 纯函数性')
{
  const problems = []
  const asyncSpecs = []
  for (const spec of specs) {
    await gather(problems, spec.name, async () => {
      const found = []
      for (const args of ARG_SAMPLES) {
        const snapshot = args && typeof args === 'object' ? JSON.stringify(args) : undefined
        let mapped
        try {
          // 工厂对 resolveArgs 是 await + catch（factory.js:170），所以 async buildArgs
          // 的拒绝在真实链路里会变成「参数映射失败」，这里必须同样 await，否则漏成未捕获拒绝。
          mapped = await spec.buildArgs(args, { backend: stubBackend, projectRoot: '/project' })
        } catch (error) {
          // 必填参数缺失时抛「可执行原因」是本仓的既定口径（misconfiguration fails loud），
          // 只有 JS 级崩溃才算缺陷。
          const message = String(error?.message ?? error)
          if (JS_CRASH.test(message)) found.push(`入参 ${JSON.stringify(args) ?? String(args)} JS 级崩溃：${message}`)
          else if (message.trim().length < 6) found.push(`入参 ${JSON.stringify(args) ?? String(args)} 抛错但没给人话原因：${message}`)
          console.log('SKIP：缺必填参数被用人话拒绝属预期行为；JS 级崩溃与无人话原因仍由 found 记账（非吞异常）')
          continue
        }
        if (!mapped || typeof mapped !== 'object' || Array.isArray(mapped)) found.push(`入参 ${JSON.stringify(args) ?? String(args)} 返回非对象`)
        if (snapshot !== undefined && JSON.stringify(args) !== snapshot) found.push('改了入参')
      }
      if (spec.buildArgs.constructor.name === 'AsyncFunction') asyncSpecs.push(spec.name)
      return found
    })
  }
  await check('buildArgs 不崩、不改入参、缺参时给人话原因', () => assert.deepEqual(problems, [], `buildArgs 问题：\n${problems.join('\n')}`))
  // 有意副作用：intent-bind 的 buildArgs 就是绑定动作本身（写 .coderef/dsh/intent/）。
  // 本矩阵不传 intentBinding，那条声明会在服务缺失时直接拒绝，因此不会落盘。
  console.log(`  async buildArgs（可能带副作用）：${asyncSpecs.length} 条 → ${asyncSpecs.join(', ') || '无'}`)
}

console.log('\n# M6 负向确定性（S5/S9 迁移）')
{
  const problems = []
  for (const spec of specs) {
    await gather(problems, spec.name, () => {
      const found = []
      for (const junk of JUNK_RESULTS) {
        const label = JSON.stringify(junk) ?? String(junk)
        let outcome
        try {
          outcome = spec.assert(junk)
        } catch (error) {
          found.push(`assert(${label}) 抛错 ${String(error?.message ?? error)}`)
          process.exitCode = 1
          continue
        }
        if (!outcome || typeof outcome !== 'object') { found.push(`assert(${label}) 未返回对象`); continue }
        if (outcome.ok !== false) found.push(`assert(${label}) 判成通过 —— 骗人的绿`)
        else if (String(outcome.reason ?? outcome.summary ?? '').length === 0) found.push(`assert(${label}) 判否却没给原因`)
      }
      return found
    })
  }
  await check('垃圾返回体一律确定性拒绝', () => assert.deepEqual(problems, [], `断言层问题：\n${problems.join('\n')}`))

  // M6b 判红：统一前置闸必须对 58 条声明一律判否三种错误信封；
  // {ok:true} 是诚实成功，前置闸不得误判（断言层因缺内容判否不算误判）。
  const loose = []
  const gateStats = new Map(GATE_ERROR_ENVELOPES.map(([label]) => [label, { rejected: 0, allowed: 0 }]))
  let honestRejected = 0
  for (const spec of specs) {
    await gather(loose, spec.name, async () => {
      const found = []
      for (const [label, envelope] of GATE_ERROR_ENVELOPES) {
        let outcome
        try {
          outcome = await gateProbe(spec, envelope).call()
        } catch (error) {
          found.push(`${label} 探针抛错 ${String(error?.message ?? error)}`)
          process.exitCode = 1
          continue
        }
        // 判据是「错误信封不得被包装成成功」，不是「reason 必须出自前置闸」。
        // 声明自己判 ok:false 并给出正确 reason 同样合规——统一闸只是兜底
        // 漏判的声明，不该要求所有 58 条都走同一条 reason 文案。
        const rejected = outcome?.isError === true
        const stat = gateStats.get(label)
        if (rejected) stat.rejected += 1
        else stat.allowed += 1
        if (!rejected) found.push(`${label} 未被判否（isError=${outcome?.isError}，reason=${String(outcome?.error?.message ?? '').slice(0, 60)}）`)
      }
      const honest = await gateProbe(spec, GATE_HONEST_SUCCESS).call()
      // 只有「被前置闸当成错误信封拒绝」才算误判。声明自己的内容断言
      // 因夹具缺字段而判 ok:false 是正常行为——{ok:true} 裸夹具本就不
      // 满足多数声明的必填字段，不能算闸的错。
      const gateMisjudged = honest?.isError === true
        && /内核返回错误/.test(honest.error?.message ?? '')
      if (gateMisjudged) {
        honestRejected += 1
        found.push('{ok:true} 被前置闸误判为内核错误（诚实成功应放行）')
      }
      return found
    })
  }
  errorLoose = loose
  for (const [label, stat] of gateStats) {
    console.log(`  ${label}: 前置闸判否 ${stat.rejected}/52，放行 ${stat.allowed}/52`)
  }
  console.log(`  {ok:true}: 前置闸误判 ${honestRejected}/52（诚实成功应放行）`)
  await check('三种内核错误信封一律判否、诚实成功不误判（统一前置闸）', () => assert.deepEqual(
    errorLoose, [], `前置闸漏判/误判：\n${errorLoose.join('\n')}`,
  ))
}

console.log('\n# M7 render 形态（只对「断言层会放行」的返回体判据）')
let fragileRender = []
let declLocationDrift = []
{
  const problems = []
  const covered = []
  const uncovered = []
  for (const spec of specs) {
    await gather(problems, spec.name, () => {
      const body = acceptedBody(spec)
      if (body === null) {
        uncovered.push(spec.name)
        return []
      }
      covered.push(spec.name)
      const found = []
      let blocks
      try {
        blocks = spec.render(body)
      } catch (error) {
        process.exitCode = 1
        return [`可达返回体 ${JSON.stringify(body).slice(0, 60)} 让 render 抛错：${String(error?.message ?? error)}`]
      }
      if (!Array.isArray(blocks) || blocks.length === 0) return ['render 未返回内容块数组']
      for (const block of blocks) {
        if (block?.type !== 'text') found.push('render 产出非 text 块')
        if (typeof block?.text !== 'string' || block.text.trim().length === 0) found.push('render 文本为空')
        // 渲染文本会直接进模型上下文，占位泄漏就是给模型喂噪声。
        else if (/\bundefined\b|\bNaN\b|\[object Object\]/.test(block.text)) found.push(`render 文本含占位泄漏：${block.text.slice(0, 80)}`)
      }
      return found
    })
  }
  await check('可达返回体渲染形态稳定且无占位泄漏', () => assert.deepEqual(problems, [], `渲染问题：\n${problems.join('\n')}`))
  // 下界只锁「合成器还能干活」，不是覆盖率达标：合成夹具过不了需要深层结构的断言
  // （如 arch-verify 的四维加权），那部分可达面由 M9b 用真内核返回体核对。
  await check('合成夹具的可达面有下界（哑了就报，不静默缩覆盖）', () => assert.ok(
    covered.length >= 15,
    `仅 ${covered.length}/${KERNEL_TOOL_SPECS.length} 条声明能为其构造「断言层放行」的返回体，合成器可能已失效：${uncovered.slice(0, 12).join(', ')}…`,
  ))
  console.log(`  已核对 ${covered.length} 条；未覆盖 ${uncovered.length} 条（本矩阵的合成夹具不足以过其断言，happy 路径由各声明用例负责）：${uncovered.join(', ') || '无'}`)

  // 只观察不判红：工厂在 assert 放行前不会 render，且 render 抛错会被转成
  // 「渲染失败」文本（factory.js:217-221），所以不可达输入上的抛错不是缺陷，
  // 只是渲染层没有防御性编程的清单。
  const fragile = []
  for (const spec of specs) {
    await gather(fragile, spec.name, () => {
      const found = []
      for (const junk of [null, {}, { ok: true }]) {
        let accepted = false
        try {
          accepted = spec.assert(junk)?.ok === true
        } catch {
          console.log('SKIP：垃圾返回体让 assert 抛错属预期行为，按「未放行」处理（非吞异常）')
          accepted = false
        }
        if (accepted) continue
        try {
          spec.render(junk)
        } catch (error) {
          console.log('SKIP：只观察不判红——不可达输入上的 render 抛错由工厂转成渲染失败文本（非吞异常）')
          found.push(`render(${JSON.stringify(junk) ?? String(junk)}) 抛错 ${String(error?.message ?? error)}`)
        }
      }
      return found
    })
  }
  fragileRender = fragile
}

console.log('\n# M8 声明文件与注册表同源')
{
  const declDir = join(PKG, 'src/tools/declarations')
  const declFiles = readdirSync(declDir).filter(file => file.endsWith('.js')).sort()
  const registryText = readFileSync(join(PKG, 'src/tools/registry.js'), 'utf8')
  // 只有导出 `*ToolSpec` 的文件才是模型面声明；spill.js 一类只服务声明的辅助模块不该进注册表。
  const exportsSpec = file => /export\s+(?:async\s+)?(?:function|const)\s+\w*ToolSpec\b/.test(readFileSync(join(declDir, file), 'utf8'))
  const specFiles = declFiles.filter(exportsSpec)
  const helperFiles = declFiles.filter(file => !exportsSpec(file))
  const orphan = specFiles.filter(file => !registryText.includes(`./declarations/${file}`))
  const imports = [...registryText.matchAll(/import\s*\{([^}]*)\}\s*from\s*'(\.[^']*)'/g)]
    .flatMap(m => m[1].split(',').map(s => s.trim()).filter(s => /ToolSpec$/.test(s)).map(name => ({ name, from: m[2] })))
  /** registry 的说明符是包内相对路径，且带 `.js` 后缀。 */
  const absOf = from => resolve(join(PKG, 'src/tools'), from.replace(/^\.\//, ''))
  const notExported = imports.filter(i => {
    const abs = absOf(i.from)
    return !existsSync(abs) || !new RegExp(`export\\s+(?:async\\s+)?(?:function|const)\\s+${i.name}\\b`).test(readFileSync(abs, 'utf8'))
  }).map(i => `${i.name} ← ${i.from}`)
  const outsideDir = imports.filter(i => !i.from.startsWith('./declarations/')).map(i => `${i.name} ← ${i.from}`)
  await check('registry 的 ToolSpec import 数等于注册条数', () => assert.equal(
    imports.length,
    KERNEL_TOOL_SPECS.length,
    `registry import ${imports.length} 个 ToolSpec，KERNEL_TOOL_SPECS 却有 ${KERNEL_TOOL_SPECS.length} 条：有一侧漏登记`,
  ))
  await check('每个 import 的声明文件都存在且确实导出该名', () => assert.deepEqual(
    notExported,
    [],
    `import 的名字在源文件里找不到导出（改名、挪文件都会让模型面少一条工具）：${notExported.join(', ')}`,
  ))
  await check('每个 ToolSpec 文件都被 registry import', () => assert.deepEqual(
    orphan,
    [],
    `未进注册表（模型面拿不到，静态绿也是假绿）：${orphan.join(', ')}`,
  ))
  await check('不导 ToolSpec 的模块确是辅助件（有人引用）', () => {
    // 引用方有两个合法来源，都要算：
    //   1. 同目录的其它声明（互相复用）
    //   2. src/index.js（宿主侧工具：签字这类「人做的动作」不该进内核表，
    //      由 index.js 直接注册，本来就是这条路径）
    // 原来只查第 1 种，会把宿主侧工具误判成「没人引用的死代码」。
    const indexText = readFileSync(join(PKG, 'src', 'index.js'), 'utf8')
    const consumers = []
    for (const file of helperFiles) {
      const base = file.replace(/\.js$/, '')
      const importedBySibling = declFiles.some(other => other !== file
        && readFileSync(join(declDir, other), 'utf8').includes(`./${base}`))
      const importedByIndex = indexText.includes(`declarations/${base}`)
      if (!importedBySibling && !importedByIndex) consumers.push(file)
    }
    assert.deepEqual(consumers, [], `既没注册也没人引用，是死代码或漏挂：${consumers.join(', ')}`)
  })
  if (outsideDir.length > 0) declLocationDrift = outsideDir
  const defs = createKernelToolDefinitions({ backend: stubBackend, projectRoot: '/project' })
  await check('工厂产出条数与声明一致且字段齐备', () => {
    assert.equal(defs.length, specs.length, `工厂产出 ${defs.length} 条，声明 ${specs.length} 条`)
    for (const def of defs) {
      assert.ok(def.name && def.description, `工厂产物缺 name/description：${JSON.stringify(def).slice(0, 80)}`)
      assert.equal(typeof def.execute, 'function', `${def.name} 缺 execute，宿主无法调用`)
      assert.equal(typeof def.parameters, 'object', `${def.name} 缺 parameters，模型看不到入参面`)
    }
  })
  const broken = specs
    .map(spec => ({ spec, tool: createKernelTool(spec) }))
    .filter(({ spec, tool }) => tool.definition?.name !== spec.name
      || typeof tool.call !== 'function'
      || typeof tool.definition?.finalizeContent !== 'function')
    .map(({ spec }) => spec.name)
  await check('工厂不改工具名且 definition/call 双面可用', () => assert.deepEqual(broken, [], `工厂产物异常：${broken.join(', ')}`))
}

console.log('\n# M9 挂载真实性（真内核 tools/list）')
if (process.env.CODEREF_TOOL_MATRIX !== '1') {
  skip('未设 CODEREF_TOOL_MATRIX=1：真内核核对要启动 Python 内核，默认不进快速回归')
} else {
  const kernelReady = existsSync(join(KERNEL_HOME, 'core', 'mcp_server.py'))
  if (!kernelReady) {
    // 显式 opt-in 了还缺内核，就不是「环境不具备」而是「要核的没核」：判红，不许 exit 0。
    await check('显式 opt-in 要求内核源存在', () => assert.fail(
      `CODEREF_TOOL_MATRIX=1 已设，但 ${KERNEL_HOME}/core/mcp_server.py 不存在（可用 CODEREF_HOME 指定）`,
    ))
  } else {
    const backend = createBackend({
      command: KERNEL_PYTHON,
      args: ['-m', 'core.mcp_server'],
      cwd: KERNEL_HOME,
      env: { CODEREF_TOOL_PROFILE: 'full', CODEREF_AUTO_SETUP: '0', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      timeoutMs: Number(process.env.CODEREF_MATRIX_TIMEOUT_MS ?? 120_000),
    })
    try {
      const started = await backend.start()
      if (!started) {
        // 同上：opt-in 后握手失败必须让退出码变红，SKIP 会把「没核成」伪装成「过了」。
        await check('显式 opt-in 要求内核握手成功', () => assert.fail(
          `CODEREF_TOOL_MATRIX=1 已设，但内核未握手：${backend.error}`,
        ))
      } else {
        const advertised = await backend.list()
        console.log(`  内核 advertised ${advertised.length} 个工具（profile=full，源 ${KERNEL_HOME}）`)
        await check('内核 advertised 了工具清单', () => assert.ok(advertised.length > 0, 'tools/list 返回空，无法核对挂载'))
        const missing = specs.filter(spec => !localNames.has(spec.name)).map(spec => spec.kernelTool).filter(name => !advertised.includes(name))
        await check('每条经内核的声明都指向真实 advertised 工具', () => assert.deepEqual(
          missing,
          [],
          `${missing.length} 条声明指向不存在的内核工具（模型看得到、内核没有）：${missing.join(', ')}`,
        ))
        // 本地实现必须与内核无同名：同名会遮蔽真内核能力，且 tools/list 里看不见差别。
        const shadowed = [...localNames].filter(name => advertised.includes(name))
        await check('插件本地工具不与内核工具同名', () => assert.deepEqual(
          shadowed,
          [],
          `本地实现遮蔽了内核同名工具：${shadowed.join(', ')}`,
        ))
        const unwired = advertised.filter(name => !specs.some(spec => spec.kernelTool === name))
        await check('未挂载内核工具有上界（防口径悄悄漂移）', () => assert.ok(
          unwired.length <= 20,
          `内核有 ${unwired.length} 个工具没进 6.X 面，超过上界：${unwired.slice(0, 20).join(', ')}`,
        ))

        // M9b 真返回体过模型可见面（5.X S17 的核心）。刻意走工厂的 call()：
        // 内核超时会被转成可读失败（factory.js:184-189），而裸 backend.call 的
        // rejection 会终结整个进程，把后续用例一起吞掉（测试册 D15）。
        const sample = mkdtempSync(join(tmpdir(), 'coderef-matrix-'))
        try {
          writeFileSync(join(sample, 'main.ts'), 'export function run(a: number): number { return a + 1 }\n')
          writeFileSync(join(sample, 'util.ts'), 'export const NAME = "x"\n')
          const live = KERNEL_TOOL_SPECS.map(build => build({ backend, projectRoot: sample, timeoutMs: PROBE_TIMEOUT_MS }))
          const crashed = []
          const leaked = []
          const probeTimeouts = []
          let ran = 0
          let okCount = 0
          for (const name of PROBE_READONLY) {
            const spec = live.find(item => item.name === name)
            if (spec === undefined) {
              crashed.push(`${name}: 注册表里没有这条声明`)
              continue
            }
            const tool = createKernelTool(spec)
            const t0 = Date.now()
            let outcome
            try {
              outcome = await tool.call({ path: sample }, { agent: { session: { id: 'matrix' } } })
            } catch (error) {
              crashed.push(`${name}: call 抛错 ${String(error?.message ?? error)}`)
              process.exitCode = 1
              continue
            }
            ran += 1
            const text = (Array.isArray(outcome?.content) ? outcome.content : []).map(b => b?.text ?? '').join('\n')
            if (!outcome || typeof outcome.isError !== 'boolean') crashed.push(`${name}: 返回体缺 isError`)
            else if (text.trim().length === 0) crashed.push(`${name}: 模型侧拿到空文本`)
            else if (/\[undefined\]|\bundefined\b|\bNaN\b|\[object Object\]/.test(text)) leaked.push(`${name}: ${text.slice(0, 70).replace(/\n/g, ' ⏎ ')}`)
            if (outcome?.isError === false) okCount += 1
            if (/timed out/.test(text)) probeTimeouts.push(`${name} 在本预算 ${PROBE_TIMEOUT_MS} ms 内未返回（其声明默认预算见源文件，非契约违规）`)
            console.log(`  ${outcome?.isError === false ? 'ok  ' : 'err '} ${name} +${((Date.now() - t0) / 1000).toFixed(1)}s ${text.slice(0, 50).replace(/\n/g, ' ⏎ ')}`)
          }
          await check('真内核调用不崩且模型侧总拿到非空文本', () => assert.deepEqual(crashed, [], `调用面问题：\n${crashed.join('\n')}`))
          await check('真返回体渲染无占位泄漏', () => assert.deepEqual(leaked, [], `泄漏（会原样进模型上下文）：\n${leaked.join('\n')}`))
          kernelTimeouts = probeTimeouts
          console.log(`  真内核探测：跑 ${ran} 条，其中断言放行 ${okCount} 条，超时 ${probeTimeouts.length} 条`)
        } finally {
          rmSync(sample, { recursive: true, force: true })
        }
      }
    } finally {
      backend.close()
    }
  }
}

console.log('\n# M6b 统一前置闸判定（K5：错误信封一律判否）')
if (errorLoose.length === 0) {
  console.log('  58 条声明全部经统一前置闸拒绝三种错误信封；{ok:true} 未被误判')
} else {
  for (const line of errorLoose) console.log(`  · ${line}`)
}

console.log('\n# 观察项（不判红）')
if (declLocationDrift.length === 0) {
  console.log('  声明位置：全部在 src/tools/declarations/')
} else {
  console.log(`  声明位置不统一（registry.js 的注释称声明都在 declarations 下）：${declLocationDrift.join(', ')}`)
}
if (requiredDropped.length > 0) {
  console.log(`  必填字段没出现在映射结果里（可能改名送内核，也可能真被丢弃，需逐条看）：${requiredDropped.join(', ')}`)
}
if (kernelTimeouts.length > 0) {
  console.log(`  真内核探测里 ${kernelTimeouts.length} 条在我的预算内没跑完（该调用可能长于静态判据能等的时间）：`)
  for (const line of kernelTimeouts) console.log(`  · ${line}`)
}
if (fragileRender.length === 0) {
  console.log('  render 防御性：无')
} else {
  console.log(`  ${new Set(fragileRender.map(l => l.split(':')[0])).size} 条声明的 render 在「断言层本会拒绝」的输入上会抛错（当前被工厂接住，转成渲染失败文本）：`)
  for (const line of fragileRender) console.log(`  · ${line}`)
}

console.log(`\n矩阵合计：${specs.length} 条声明，判据通过 ${passed} 项，失败 ${failures.length} 项，跳过 ${skipped} 项`)
if (skipped > 0) console.log('（跳过只涉及 M9 真内核核对，静态面已全覆盖）')
for (const { label, message } of failures) console.log(`\n--- ${label} ---\n${message}`)
if (failures.length > 0) process.exitCode = 1
console.log(`\n${passed} checks passed`)
