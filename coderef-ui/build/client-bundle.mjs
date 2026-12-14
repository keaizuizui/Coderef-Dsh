/**
 * Client 半的本地构建：把 `src/client/index.js` 打成宿主 ModuleLoader 能吃的单文件。
 *
 * 之前这里 `import { clientBundle } from '../../packages/client/tsdown.client.ts'`，
 * 借的是 dsh 仓库里的打包预设。后果是：本仓**单独 checkout 就构建不了**，而那行
 * 引用在别的机器上指向一个不存在的文件。现在改成自带一份最小实现：
 *
 *   - 入口：src/client/index.js
 *   - 外部化：只留 `react`（宿主注入，Client 半不打包它）
 *   - 外壳：`window.__ModuleLoader__.load({id, factory})`，与宿主发布格式一致
 *   - 产物：lib/client.js + lib/client.js.map
 *
 * 不追求与上游预设逐字节一致：只要求产物能被宿主的 loader 取到 apply/inject
 * 并正常挂载。产物是否可加载由 `test/client-bundle.mjs` 在真实 loader 形状下断言。
 */
import { build } from 'esbuild'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(dirname(fileURLToPath(import.meta.url)))
const ENTRY = join(HERE, 'src', 'client', 'index.js')
const OUT_DIR = join(HERE, 'lib')
const OUT_FILE = join(OUT_DIR, 'client.js')
const MAP_FILE = join(OUT_DIR, 'client.js.map')

const manifest = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'))
const name = manifest.name

const result = await build({
  entryPoints: [ENTRY],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  // 宿主用 require('react') 注入；把它打进包里会出现第二份 React。
  external: ['react'],
  write: false,
  minify: true,
  legalComments: 'none',
  sourcemap: 'external',
  outfile: OUT_FILE,
})

const output = result.outputFiles ?? []
const script = output.find(file => file.path === OUT_FILE)
const map = output.find(file => file.path === `${OUT_FILE}.map`)
if (script === undefined) throw new Error('esbuild 没有产出 client.js')

// 与宿主发布格式对齐：factory 拿到 module/exports 与 require，返回 module.exports。
const wrapped = `window.__ModuleLoader__.load({id:\`${name}\`,factory:require=>{var module={exports:{}};var exports=module.exports;Object.defineProperty(exports,Symbol.toStringTag,{value:\`Module\`});\n${script.text}\nreturn module.exports}});\n//# sourceMappingURL=client.js.map\n`

mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(OUT_FILE, wrapped)
if (map !== undefined) writeFileSync(MAP_FILE, map.text)
console.log(`built ${OUT_FILE} (${wrapped.length} bytes)${map === undefined ? ' without a source map' : ''}`)
