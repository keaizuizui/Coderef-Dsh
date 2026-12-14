/**
 * Client 半的本地构建 CLI：把 build/bundle-lib.mjs 打出的单文件写到 lib/。
 *
 * 之前这里 `import { clientBundle } from '../../packages/client/tsdown.client.ts'`，
 * 借的是 dsh 仓库里的打包预设：本仓单独 checkout 就构建不了。现在自带实现，
 * 打包逻辑在 bundle-lib.mjs（测试也用同一份，防止产物漂移）。
 *
 *   - 入口：src/client/index.js
 *   - 外部化：只留 `react`（宿主注入，Client 半不打包它）
 *   - 外壳：`window.__ModuleLoader__.load({id, factory})`，与宿主发布格式一致
 *   - 产物：lib/client.js + lib/client.js.map
 *
 * 不追求与上游预设逐字节一致：只要求产物能被宿主的 loader 取到 apply/inject
 * 并正常挂载。产物是否新鲜由 `test/bundle-fresh.mjs` 检查。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { buildClientBundle, OUT_FILE, MAP_FILE } from './bundle-lib.mjs'

const { wrapped, map } = await buildClientBundle()

mkdirSync(new URL('../lib/', import.meta.url), { recursive: true })
writeFileSync(OUT_FILE, wrapped)
if (map !== undefined) writeFileSync(MAP_FILE, map)
console.log(`built ${OUT_FILE} (${wrapped.length} bytes)${map === undefined ? ' without a source map' : ''}`)
