/**
 * UI（coderef-ui）测试的聚合入口，供 run-all 统一执行。
 *
 * 侧栏卡片的 12 个用例此前只在 `coderef-ui/test/` 下手工跑，宿主全量里看不到；
 * 结果就是「宿主 115 文件全绿」与「UI 是否通过」是两套口径。这里逐个 spawn，
 * 汇总通过数并保持非零退出，run-all 把它当成一个普通文件即可。
 *
 * 依赖：UI 测试需要 coderef-ui/node_modules（jsdom / react / esbuild）。
 * 未安装时整文件 skipped（如实说明缺环境），不把「没跑」伪装成通过。
 */
import { existsSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const UI_ROOT = join(REPO, 'coderef-ui')
const UI_TEST_DIR = join(UI_ROOT, 'test')

if (!existsSync(UI_TEST_DIR) || !existsSync(join(UI_ROOT, 'node_modules'))) {
  console.log('  --  skipped: coderef-ui 依赖未安装（cd coderef-ui && npm install）')
  process.exit(0)
}

const files = readdirSync(UI_TEST_DIR).filter(name => name.endsWith('.mjs')).sort()
const timeoutMs = Number(process.env.TEST_TIMEOUT_MS ?? 330_000)

/** 解析单个用例的通过数：自研计数器优先，node:test 的 TAP / spec 汇总兜底。 */
function passCount(output) {
  const custom = [...output.matchAll(/(\d+)\s*checks passed/g)].map(m => Number(m[1]))
  if (custom.length > 0) return custom[custom.length - 1]
  const tap = [...output.matchAll(/^(?:#|ℹ)\s+pass\s+(\d+)\s*$/gm)].map(m => Number(m[1]))
  if (tap.length > 0) return tap[tap.length - 1]
  return null
}

const failures = []
let total = 0
console.log(`# coderef-ui 用例（${files.length} 个文件）`)
for (const file of files) {
  const result = spawnSync(process.execPath, [join(UI_TEST_DIR, file)], {
    cwd: UI_ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  const checks = passCount(output)
  if (typeof checks === 'number') total += checks
  const ok = result.status === 0 && typeof checks === 'number' && checks > 0
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${file}${typeof checks === 'number' ? `（${checks}）` : ''}`)
  if (!ok) failures.push({ file, output })
}

if (failures.length > 0) {
  for (const { file, output } of failures) {
    const tail = output.trimEnd().split('\n').slice(-15).join('\n')
    console.error(`\n--- ${file} 末尾输出 ---\n${tail}`)
  }
  process.exitCode = 1
}

console.log(`\n${total} checks passed`)
