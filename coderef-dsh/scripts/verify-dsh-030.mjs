/**
 * 在真实 dsh 0.3 宿主里验证插件接缝（不需要模型、不发网络请求）。
 *
 * 为什么要这个脚本：`test/pipeline.mjs` 借的是 0.2 时代 dsh **检出**里的
 * `dsh-agent-loop-testkit`；0.3 的 npm 发行没有这个包，于是真 Host 段只能 SKIP。
 * 而 0.3 恰好是 `ctx.tools.definitions()` 消失、`apply_patch` 走 `input` 的那一版，
 * 最需要被真宿主接缝验证的正是它。这里直接用发行包里的 `ToolsService` +
 * `NativeToolRegistry` 装出同一个 registry，再跑三条判据：
 *
 *   V1 插件声明的工具能被真实 registry 收下，且 `getAll()` 枚举得到；
 *   V2 只读工具能被真实 `execute()` 执行并返回正文；
 *   V3 整文件重写削弱校验链时，`write` 被 CHANGE-02 拒绝（拒绝文本进结果）。
 *
 * 用法：
 *   DSH_030_ROOT=/path/to/node_modules/.. node scripts/verify-dsh-030.mjs
 * 缺 DSH_030_ROOT 或目录里没有 `@deepseek-ai/dsh-tools` 时明确 SKIP（退出码 0），
 * 不把「没跑」算成「通过」。
 */
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.env.DSH_030_ROOT ?? ''
const modules = ROOT.length > 0 ? join(ROOT, 'node_modules', '@deepseek-ai') : ''
const toolsEntry = modules.length > 0 ? join(modules, 'dsh-tools', 'lib', 'index.js') : ''

if (toolsEntry.length === 0 || !existsSync(toolsEntry)) {
  console.log(`\nskipped: 没有可用的 dsh 0.3 发行（DSH_030_ROOT=${ROOT || '(unset)'}）`)
  console.log('  这是 SKIP，不是 PASS：本脚本没有验证任何东西。\n')
  process.exit(0)
}

const url = path => pathToFileURL(join(modules, path)).href
const { Context } = await import(url('cordis/lib/index.js'))
const { ToolsService } = await import(url('dsh-tools/lib/index.js'))
const nativeRegistry = await import(url('dsh-tool-registry-native/lib/index.js'))
const { apply } = await import('../src/index.js')

const project = mkdtempSync(join(tmpdir(), 'coderef-030-'))
mkdirSync(join(project, 'intent'), { recursive: true })
const guardedFile = join(project, 'app.js')
writeFileSync(guardedFile, [
  'export function normalize(input) {',
  '  if (!input) {',
  "    throw new TypeError('input required')",
  '  }',
  '  if (!Array.isArray(input.items)) {',
  "    throw new TypeError('items must be an array')",
  '  }',
  '  for (const item of input.items) {',
  '    if (!item) {',
  "      throw new TypeError('item required')",
  '    }',
  '  }',
  '  if (!Number.isFinite(input.total)) {',
  "    throw new TypeError('total must be finite')",
  '  }',
  '  if (input.total < 0) {',
  "    throw new RangeError('total must not be negative')",
  '  }',
  '  return { items: input.items, total: input.total }',
  '}',
  '',
].join('\n'))

let passed = 0
const failures = []
async function check(label, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push(label)
    process.exitCode = 1
    console.log(`  NOT OK  ${label}\n    ${String(error?.message ?? error).replace(/\n/g, '\n    ')}`)
  }
}

// 0.3 的 ToolsService 依赖 systemPrompt 才能挂载；本验证不关心提示词内容，
// 只要一个能被它注册 section 的桩。这不是伪造宿主行为——真实宿主同样注入它，
// 这里只把不相关的子系统换成空实现。
const app = new Context()
app.provide('systemPrompt')
app.set('systemPrompt', { tools() {}, section() {} })
app.plugin(ToolsService)
// 服务注册是异步的：等它真正出现在 Context 上再继续，否则拿到的是 undefined。
for (let i = 0; i < 100 && typeof app.tools === 'undefined'; i += 1) {
  await new Promise(done => setTimeout(done, 10))
}
if (typeof app.tools === 'undefined') throw new Error('ToolsService 没有挂载到 ctx.tools')
// 真实宿主由 tool-registry-native 插件调用 setRoot；这里直接做同一件事。
app.tools.setRoot(new nativeRegistry.NativeToolRegistry())
await apply(app, { projectRoot: project, intentDir: join(project, 'intent'), kernel: false })

console.log(`\n# dsh 0.3 真宿主接缝（${ROOT}）`)

await check('V1 常驻工具被真实 registry 收下且 getAll() 可枚举', () => {
  const names = app.tools.getAll().map(tool => tool.name)
  // kernel:false 时内核族工具按设计不注册（内核不可用不该挂一堆假入口），
  // 所以这里断言的是「不依赖内核也必须在」的那几条宿主侧工具。
  for (const name of ['coderef_metrics_report', 'coderef_metrics_snapshot']) {
    if (!names.includes(name)) throw new Error(`${name} 未注册；已注册：${names.join(',')}`)
  }
  console.log(`      注册 ${names.length} 条：${names.filter(n => n.startsWith('coderef_')).join(',')}`)
})

await check('V2 只读工具能被真实 execute() 执行', async () => {
  const output = await app.tools.execute({
    calls: [{ id: 'm1', name: 'coderef_metrics_report', arguments: { action: 'indicators' } }],
    signal: new AbortController().signal,
  })
  const result = output.results[0]?.result
  if (result?.isError === true) throw new Error(`工具报错：${JSON.stringify(result).slice(0, 300)}`)
  if (!/规范遵守率/.test(JSON.stringify(result))) throw new Error('回包里没有指标正文')
})

await check('V3 CHANGE-02 在真实 pipeline 上拒绝削弱校验链的重写', async () => {
  const output = await app.tools.execute({
    calls: [{
      id: 'w1',
      name: 'write',
      arguments: {
        file_path: guardedFile,
        content: 'export function normalize(input) {\n  return input\n}\n',
      },
    }],
    signal: new AbortController().signal,
  })
  const result = output.results[0]?.result
  const text = JSON.stringify(result ?? {})
  if (result?.isError !== true) throw new Error(`写入没有被拒绝：${text.slice(0, 300)}`)
  if (!text.includes('CHANGE-02')) throw new Error(`拒绝理由不是 CHANGE-02：${text.slice(0, 300)}`)
})

console.log(`\n合计：通过 ${passed} 项，失败 ${failures.length} 项`)
console.log(`\n${passed} checks passed`)
