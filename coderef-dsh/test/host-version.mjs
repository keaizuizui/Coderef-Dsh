/**
 * 宿主版本探针：三种结论必须分得开。
 *
 * 探针存在的理由不是「多打一行日志」，而是把三种情况区分开：
 *   - 在实测区间内：不说（每轮报「一切正常」只会训练用户忽略真告警）；
 *   - 明确在区间外：说清楚「判定照常执行，但可信度按未验证版本算」；
 *   - 读不到版本：说「读不到」，不冒充「匹配」。
 *
 * 全部离线：版本来自 env 或注入的 resolver，不启动宿主、不发请求。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  compareVersions,
  declaredHostRange,
  detectHostVersion,
  hasManifest,
  probeHost,
  satisfiesRange,
} from '../src/health/host.js'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))
const RANGE = '>=0.2.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.4.0-alpha.2 || >=0.4.0-rc.1 <0.4.0-rc.2 || >=0.4.0-rc.2 <0.4.0-rc.3'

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

console.log('\n# 版本比较（预发布排序）')
{
  check('0.3.0-rc.1 小于 0.3.0（这就是假封板的成因）', () => {
    assert.equal(compareVersions('0.3.0-rc.1', '0.3.0'), -1)
  })
  check('rc.1 小于 rc.2', () => assert.equal(compareVersions('0.3.0-rc.1', '0.3.0-rc.2'), -1))
  check('0.2.2-rc.3 小于 0.2.2', () => assert.equal(compareVersions('0.2.2-rc.3', '0.2.2'), -1))
  check('正式版之间按数值比较，不按字典序', () => {
    assert.equal(compareVersions('0.2.10', '0.2.9'), 1)
  })
  check('无法解析的版本返回 null，不抛也不猜', () => {
    assert.equal(compareVersions('not-a-version', '0.3.0'), null)
  })
}

console.log('\n# 区间判定')
{
  check('区间内的版本通过', () => assert.ok(satisfiesRange('0.3.0-rc.3', RANGE)))
  check('0.2 线区间内的版本通过', () => assert.ok(satisfiesRange('0.2.5', RANGE)))
  check('区间外的版本不通过', () => assert.ok(!satisfiesRange('0.4.0', RANGE)))
  check('无法解析的版本一律不通过（不因读不懂就放行）', () => {
    assert.ok(!satisfiesRange('nightly', RANGE))
  })
  check('空区间不通过', () => assert.ok(!satisfiesRange('0.3.0-rc.3', '')))
  check('不认识的比较符直接抛错，不默默忽略', () => {
    assert.throws(() => satisfiesRange('0.3.0-rc.3', '^0.3.0'), /unsupported range token/)
  })
  check('|| 并集：任一段满足即通过', () => {
    assert.ok(satisfiesRange('0.2.5', '>=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0'))
    assert.ok(!satisfiesRange('0.2.1', '>=0.2.2-rc.3 <0.3.0-0 || >=0.3.0-rc.1 <0.4.0-0'))
  })
}

console.log('\n# 探针结论三分')
{
  check('DSH_VERSION 优先，且来源可追溯', () => {
    const detected = detectHostVersion({ env: { DSH_VERSION: '0.3.0-rc.1' }, resolve: () => '9.9.9' })
    assert.equal(detected.version, '0.3.0-rc.1')
    assert.equal(detected.source, 'env')
  })
  check('区间内：不给注入行（不制造噪音）', () => {
    const verdict = probeHost({ env: { DSH_VERSION: '0.3.0-rc.3' }, range: RANGE })
    assert.equal(verdict.supported, true)
    assert.equal(verdict.line, '')
  })
  check('0.3.0-rc.5 在区间内：同样不注入噪音', () => {
    const verdict = probeHost({ env: { DSH_VERSION: '0.3.0-rc.5' }, range: RANGE })
    assert.equal(verdict.supported, true)
    assert.equal(verdict.line, '')
  })
  check('0.4.0-alpha.1 已实测在区间内：不注入噪音，且未测的 alpha.2 仍被拒', () => {
    const verdict = probeHost({ env: { DSH_VERSION: '0.4.0-alpha.1' }, range: RANGE })
    assert.equal(verdict.supported, true)
    assert.equal(verdict.line, '')
    assert.equal(satisfiesRange('0.4.0-alpha.2', RANGE), false)
  })
  check('0.4.0-rc.1 已实测在区间内：不注入噪音', () => {
    const verdict = probeHost({ env: { DSH_VERSION: '0.4.0-rc.1' }, range: RANGE })
    assert.equal(verdict.supported, true)
    assert.equal(verdict.line, '')
  })
  check('0.4.0-rc.2 已实测在区间内：不注入噪音，且未测的 0.4.0 / 0.4.1-alpha.1 仍被拒', () => {
    const verdict = probeHost({ env: { DSH_VERSION: '0.4.0-rc.2' }, range: RANGE })
    assert.equal(verdict.supported, true)
    assert.equal(verdict.line, '')
    assert.equal(satisfiesRange('0.4.0', RANGE), false)
    assert.equal(satisfiesRange('0.4.1-alpha.1', RANGE), false)
  })
  check('区间外：给出明确告警，并承认判定仍照常执行', () => {
    const verdict = probeHost({ env: { DSH_VERSION: '0.4.0' }, range: RANGE })
    assert.equal(verdict.supported, false)
    assert.match(verdict.line, /不在实测区间/)
    assert.match(verdict.line, /判定照常执行/)
  })
  check('读不到版本：说「读不到」，不说「匹配」', () => {
    const verdict = probeHost({ env: {}, resolve: () => { throw new Error('cannot resolve') }, range: RANGE })
    assert.equal(verdict.supported, null)
    assert.match(verdict.line, /读不到宿主的版本/)
    assert.doesNotMatch(verdict.line, /匹配$/)
  })
  check('resolver 返回空串同样按「读不到」处理', () => {
    const verdict = probeHost({ env: {}, resolve: () => '', range: RANGE })
    assert.equal(verdict.supported, null)
  })
  check('宿主经 ctx 注入的版本优先，来源标 ctx', () => {
    const detected = detectHostVersion({ env: { DSH_VERSION: '9.9.9' }, ctx: { version: '0.3.0-rc.1' } })
    assert.equal(detected.version, '0.3.0-rc.1')
    assert.equal(detected.source, 'ctx')
  })
  check('ctx 没有版本时回落到 DSH_VERSION', () => {
    const detected = detectHostVersion({ env: { DSH_VERSION: '0.3.0-rc.1' }, ctx: {} })
    assert.equal(detected.source, 'env')
  })
  check('既无 ctx 也无环境变量时如实说读不到（不解析宿主包）', () => {
    const detected = detectHostVersion({ env: {} })
    assert.equal(detected.version, '')
    assert.equal(detected.source, 'none')
  })
}

console.log('\n# 区间来源不漂移')
{
  check('插件自己的 package.json 可读', () => assert.ok(hasManifest()))
  check('声明的区间就是实测区间（改区间必须同时改测试与 README）', () => {
    assert.equal(declaredHostRange(), RANGE)
  })
  check('package.json 与测试同源（不写第二份字面量）', () => {
    const parsed = JSON.parse(
      // 直接读文件：declaredHostRange() 读的是同一份，这里只是把它再钉一次。
      readFileSync(resolve(PKG, 'package.json'), 'utf8'),
    )
    assert.equal(parsed.engines.dsh, RANGE)
  })
}

console.log(`\n合计：通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) process.exitCode = 1
console.log(`\n${passed} checks passed`)
