/**
 * Client 半的构建产物必须能按宿主的 loader 形状加载。
 *
 * 这条测试是补上「构建链断了却没人发现」的那个洞：之前 `npm run bundle` 引用
 * 仓库外的 `packages/client/tsdown.client.ts`，单仓 checkout 构建必失败；而产物
 * `lib/client.js` 是提交进仓库的，所以运行期看起来一切正常——断了也看不见。
 *
 * 断言三件事：
 *   B1 构建脚本不依赖仓库外文件；
 *   B2 产物外壳是 `window.__ModuleLoader__.load({id, factory})`，id 等于包名；
 *   B3 用真实 loader 形状取 factory 并调用，能拿到 apply/inject（react 由宿主注入）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'))
const bundle = readFileSync(join(PKG, 'lib', 'client.js'), 'utf8')

let passed = 0
const failures = []

function check(label, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push(label)
    process.exitCode = 1
    console.log(`  NOT OK  ${label}\n    ${String(error?.message ?? error).replace(/\n/g, '\n    ')}`)
  }
}

console.log('\n# B1 构建链不依赖仓库外文件')
{
  check('bundle 脚本存在且是本地文件', () => {
    const script = String(manifest.scripts?.bundle ?? '')
    assert.match(script, /^node\s+\S+\.mjs$/, `bundle 脚本是 ${script || '(缺失)'}`)
    assert.ok(!script.includes('tsdown'), '构建脚本仍指向 tsdown 预设')
  })
  check('构建脚本里没有 ../../packages 这类仓库外引用', () => {
    const source = readFileSync(join(PKG, 'build', 'client-bundle.mjs'), 'utf8')
      // 注释里可以解释历史（这行改动的原因），判据只看真正生效的代码。
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter(line => !line.trim().startsWith('//'))
      .join('\n')
    assert.ok(!source.includes('../../packages'), '构建脚本仍引用仓库外的 dsh 包')
    assert.ok(!source.includes('tsdown.client'), '构建脚本仍引用仓库外的 tsdown 预设')
  })
  check('仓库里不再有 tsdown.config.ts（外部预设的入口）', () => {
    assert.throws(() => readFileSync(join(PKG, 'tsdown.config.ts'), 'utf8'), /ENOENT/)
  })
}

console.log('\n# B2 产物外壳与包名一致')
{
  check('产物注入了工具卡样式（真 GUI 里曾只剩裸文本）', () => {
    assert.ok(bundle.includes('.coderef-card{'), '产物里没有 .coderef-card 样式，卡片会裸奔')
  })
  check('产物用宿主的 createElement 造元素（React 18/19 元素形状差异）', () => {
    // 压缩会把内部函数名改掉，所以看的是对外行为留下的痕迹：
    // 必须从宿主 react 取 createElement，而不是只靠手搓 $$typeof 描述符。
    assert.ok(bundle.includes('createElement'), '产物没有用宿主的 createElement，React 19 上会 #525')
    assert.ok(/require\(["']react["']\)/.test(bundle), '产物没有向宿主 require react')
  })
  check('外壳是 ModuleLoader.load({id, factory})', () => {
    assert.ok(bundle.startsWith('window.__ModuleLoader__.load('), '产物不是 ModuleLoader 格式')
    assert.match(bundle, /id:`[^`]+`,factory:require=>/)
  })
  check(`id 是包名 ${manifest.name}`, () => {
    assert.ok(bundle.includes(`id:\`${manifest.name}\``), 'loader id 与 package.json 的 name 不一致')
  })
}

console.log('\n# B3 真实 loader 形状下能取到 apply/inject')
{
  check('factory 返回带 apply/inject 的模块，且只向宿主借 react', () => {
    let loaded = null
    const fakeWindow = {
      __ModuleLoader__: {
        load(registration) {
          loaded = registration
        },
      },
    }
    // 产物只用 window 与 factory 参数里的 require，不碰别的主机对象。
    const run = new Function('window', bundle)
    run(fakeWindow)
    assert.ok(loaded, '产物没有调用 __ModuleLoader__.load')
    const requested = []
    const requireStub = specifier => {
      requested.push(specifier)
      if (specifier === 'react') return { useState: () => [null, () => {}] }
      throw new Error(`unexpected host module: ${specifier}`)
    }
    const exported = loaded.factory(requireStub)
    assert.equal(typeof exported.apply, 'function', '没有导出 apply')
    assert.ok(Array.isArray(exported.inject), '没有导出 inject 数组')
    assert.ok(exported.inject.includes('slots'), `inject 里没有 slots：${exported.inject.join(',')}`)
    assert.deepEqual(requested, ['react'], `向宿主借了额外的模块：${requested.join(',')}`)
  })
}

console.log(`\n合计：通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) process.exitCode = 1
console.log(`\n${passed} checks passed`)
