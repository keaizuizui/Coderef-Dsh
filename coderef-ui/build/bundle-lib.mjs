/**
 * Client 半的打包实现（供 build/client-bundle.mjs 与 test/bundle-fresh.mjs 共用）。
 *
 * 只负责「把 src/client/index.js 打成宿主 ModuleLoader 能吃的单文件字符串」，
 * 不碰磁盘：CLI 负责写文件，测试负责拿它和已提交的产物比对。
 *
 * 纪律：产物是否可加载由 `test/client-bundle.mjs` 在真实 loader 形状下断言；
 * 这里只保证同一份源码永远打出同一份字符串。
 */
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(dirname(fileURLToPath(import.meta.url)))

export const ENTRY = join(HERE, 'src', 'client', 'index.js')
export const OUT_FILE = join(HERE, 'lib', 'client.js')
export const MAP_FILE = join(HERE, 'lib', 'client.js.map')

/**
 * 打出 client.js 的完整文本与 sourcemap 文本。
 * @returns {Promise<{ wrapped: string, map: string | undefined, name: string }>}
 */
export async function buildClientBundle() {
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
  // CJS 外壳显式声明严格模式：源码是 ESM（天然严格），打成 CJS 后若丢掉这一行，
  // `this === undefined`、静默失败的赋值等语义会跟着变；历史产物也一直带这行。
  // bundle-fresh 之前就是被"产物多一行 use strict"卡住的，现在由构建器统一产出。
  const wrapped = `window.__ModuleLoader__.load({id:\`${name}\`,factory:require=>{var module={exports:{}};var exports=module.exports;Object.defineProperty(exports,Symbol.toStringTag,{value:\`Module\`});"use strict";\n${script.text}\nreturn module.exports}});\n//# sourceMappingURL=client.js.map\n`
  return { wrapped, map: map?.text, name }
}
