/**
 * 宿主版本区间：把 engines.dsh 从「声明」变成「可执行的判据」。
 *
 * 背景：插件的两个 package.json 都声明 `engines.dsh`，宿主侧用
 * `semver.satisfies(version, range, { includePrerelease: true })` 判定。
 * 预发布版（0.3.0-rc.1）在 semver 里**小于** 0.3.0，所以写成 `<0.3.0` 会把
 * 未经实测的 rc 静默放行——声明看起来封了板，实际没封。因此第一段上界用
 * `<0.3.0-0`（连 0.3.0 的任何预发布都不含），0.3 线单独开一段。
 *
 * 本驱动器不启动宿主，只做两件事：
 *   R1 engines 区间必须是「实测过的上界」，两个包一致，且与 README 的声明一致；
 *   R2 用与宿主同口径的 includePrerelease 比较，逐条断言哪些版本进得来、哪些进不来。
 *
 * 全静态，秒级完成；semver 比较按规范内置实现，不引入依赖。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
// 比较实现只有一份：与插件运行时用的是同一个模块，测试不会测一个"影子实现"。
import { satisfiesRange } from '../src/health/host.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = dirname(HERE)
const UI = resolve(PKG, '..', 'coderef-ui')
const ROOT_README = resolve(PKG, '..', 'README.md')

/**
 * 实测通过的 0.3 线版本。npm 上当前没有 0.3.0 正式版（2026-12-23 起 latest 是 rc.4、
 * next 是 rc.5，alpha 已出 0.4.0-alpha.1）；区间允许 0.3.0 正式版进入是因为它落在
 * 已实测的 0.3 线上，不是因为单独验过。rc.4 / rc.5 尚未逐版真宿主复跑，只按区间语义放行。
 */
const VERIFIED = ['0.3.0-rc.2', '0.3.0-rc.3', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0-rc.2']
/** 改这里必须同时改两个插件包 package.json（含 lock）、仓库根 package.json 与 README。 */
const RANGE = '>=0.2.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.4.0-alpha.2 || >=0.4.0-rc.1 <0.4.0-rc.2 || >=0.4.0-rc.2 <0.4.0-rc.3'

let passed = 0
const failures = []

/** @param {string} label @param {() => any} fn */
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

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))

console.log('\n# R1 engines 区间与实测上界一致')
{
  const hostEngines = readJson(join(PKG, 'package.json')).engines?.dsh ?? ''
  const uiEngines = readJson(join(UI, 'package.json')).engines?.dsh ?? ''
  const uiLockEngines = readJson(join(UI, 'package-lock.json')).packages?.['']?.engines?.dsh ?? ''
  console.log(`  coderef-dsh: ${hostEngines} ／ coderef-ui: ${uiEngines} ／ lock: ${uiLockEngines}`)
  check('两个包的 engines.dsh 相同', () => {
    assert.equal(hostEngines, uiEngines, '两个包声明了不同的宿主区间，装哪个都说不清支持范围')
  })
  check('仓库根 package.json（若存在）的 engines.dsh 与插件包一致', () => {
    const rootPkgFile = resolve(PKG, '..', 'package.json')
    if (!existsSync(rootPkgFile)) return
    const rootEngines = readJson(rootPkgFile).engines?.dsh ?? ''
    assert.equal(rootEngines, hostEngines, `根 package.json 的 engines.dsh 是 ${rootEngines}，与插件包 ${hostEngines} 不一致`)
  })
  check('lock 里的 engines.dsh 与 package.json 一致', () => {
    assert.equal(uiLockEngines, uiEngines, 'package-lock 与 package.json 区间不一致：按 lock 安装会得到另一个支持范围')
  })
  check(`engines.dsh 就是实测区间 ${RANGE}`, () => {
    assert.equal(hostEngines, RANGE, `engines.dsh 是 ${hostEngines}，与实测区间 ${RANGE} 不一致`)
  })
  check('README 写明了实测宿主版本', () => {
    const readme = join(PKG, 'README.md')
    assert.ok(existsSync(readme), 'coderef-dsh/README.md 不存在')
    const text = readFileSync(readme, 'utf8')
    for (const version of VERIFIED) {
      assert.ok(text.includes(version),
        `coderef-dsh/README.md 没有写明实测过的宿主版本 ${version}，读者无从判断区间从哪来`)
    }
    if (existsSync(ROOT_README)) {
      const root = readFileSync(ROOT_README, 'utf8')
      for (const version of VERIFIED) {
        assert.ok(root.includes(version), `README.md 没有写明实测过的宿主版本 ${version}`)
      }
    }
  })
}

console.log('\n# R2 区间判定（includePrerelease: true，与宿主同口径）')
{
  for (const version of VERIFIED) {
    check(`实测版本 ${version} 在区间内`, () => assert.ok(satisfiesRange(version, RANGE), '实测通过的版本反而进不来'))
  }
  check('0.3 线起点 0.3.0-rc.1 在区间内', () => assert.ok(satisfiesRange('0.3.0-rc.1', RANGE)))
  check('新下界 0.2.3 含端点在内', () => assert.ok(satisfiesRange('0.2.3', RANGE)))
  check('旧下界 0.2.2-rc.3 / 0.2.2 被拒（宿主路由准入需 >=0.2.3）', () => {
    assert.ok(!satisfiesRange('0.2.2-rc.3', RANGE))
    assert.ok(!satisfiesRange('0.2.2', RANGE))
  })
  check('0.2.1 被拒', () => assert.ok(!satisfiesRange('0.2.1', RANGE)))
  check('0.2.5 这类未逐版实测的补丁版仍在区间内（区间语义如此，不是断言它被实测过）', () => {
    assert.ok(satisfiesRange('0.2.5', RANGE))
  })
  check('0.3.0-0 被拒（第一段上界不含 0.3 的任何预发布）', () => {
    assert.ok(!satisfiesRange('0.3.0-0', RANGE), '0.3.0-0 不该被第一段放行')
  })
  check('0.3.0 正式版在区间内（0.3 线已实测到 rc.3，npm 无正式版）', () => {
    assert.ok(satisfiesRange('0.3.0', RANGE))
  })
  check('0.3.0-rc.4 这类同线后续 rc 仍在区间内', () => {
    assert.ok(satisfiesRange('0.3.0-rc.4', RANGE))
  })
  check('0.3.0-rc.5 仍在区间内（区间语义放行，不等于已实测）', () => {
    assert.ok(satisfiesRange('0.3.0-rc.5', RANGE))
  })
  check('0.4.0-alpha.1 已实测放行、未测的 0.4.0-alpha.2 仍被拒', () => {
    assert.ok(satisfiesRange('0.4.0-alpha.1', RANGE))
    assert.ok(!satisfiesRange('0.4.0-alpha.2', RANGE), '未实测的 0.4.0-alpha.2 不该被第三段连带放行')
  })
  check('0.4.0-rc.1 与 0.4.0-rc.2 已实测放行；未测的 alpha.2 / alpha.3 / 0.4.0 与 0.4.1-alpha.1 仍被拒', () => {
    assert.ok(satisfiesRange('0.4.0-rc.1', RANGE))
    assert.ok(satisfiesRange('0.4.0-rc.2', RANGE))
    for (const v of ['0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0', '0.4.1-alpha.1']) {
      assert.ok(!satisfiesRange(v, RANGE), `未实测的 ${v} 不该被放行`)
    }
  })
  check('0.4 线被拒：0.4.0', () => assert.ok(!satisfiesRange('0.4.0', RANGE)))
  check('0.3 线之后的 0.5.0 被拒', () => assert.ok(!satisfiesRange('0.5.0', RANGE)))
  check('旧的 <0.3.0 写法确实会放行 0.3.0-rc.1（这就是改用 <0.3.0-0 的理由）', () => {
    assert.ok(satisfiesRange('0.3.0-rc.1', '>=0.2.2-rc.3 <0.3.0'),
      '旧写法没能重现问题，说明本驱动器的比较口径与宿主不一致')
  })
  check('非法 token 即便在另一段也抛错（不顺带静默跳过）', () => {
    assert.throws(() => satisfiesRange('0.3.0-rc.3', '>=0.2.2-rc.3 || ^0.3.0'), /unsupported range token/)
  })
}

console.log(`\n合计：通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) process.exitCode = 1
console.log(`\n${passed} checks passed`)
