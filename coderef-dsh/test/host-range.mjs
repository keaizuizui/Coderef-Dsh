/**
 * 宿主版本区间：把 engines.dsh 从「声明」变成「可执行的判据」。
 *
 * 背景：插件的两个 package.json 都声明 `engines.dsh`，宿主侧用
 * `semver.satisfies(version, range, { includePrerelease: true })` 判定。
 * 预发布版（0.3.0-rc.1）在 semver 里**小于** 0.3.0，所以写成 `<0.3.0` 会把
 * 未经实测的 rc 静默放行——声明看起来封了板，实际没封。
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

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = dirname(HERE)
const UI = resolve(PKG, '..', 'coderef-ui')
const ROOT_README = resolve(PKG, '..', 'README.md')

/** 实测通过的上界；改这里必须同时改两个 package.json 与 README。 */
const VERIFIED = '0.3.0-rc.1'
const RANGE = `>=0.2.2-rc.3 <=${VERIFIED}`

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

/** @param {string} text */
const parse = text => {
  const matched = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(text).trim())
  if (!matched) throw new Error(`不是 semver 版本：${text}`)
  return {
    major: Number(matched[1]),
    minor: Number(matched[2]),
    patch: Number(matched[3]),
    pre: matched[4] === undefined ? [] : matched[4].split('.'),
  }
}

/** @param {string} a @param {string} b @returns {number} -1 / 0 / 1 */
const compare = (a, b) => {
  const left = parse(a)
  const right = parse(b)
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  // 无预发布 > 有预发布；两段预发布按标识符逐段比较（纯数字按数值，其余按字典序）。
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i += 1) {
    const x = left.pre[i]
    const y = right.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny && Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
    if (nx !== ny) return nx ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/**
 * 与宿主同口径的判定：`includePrerelease: true`。
 * 只支持本仓 engines 实际用到的比较符（>= / <= / > / <），遇到别的直接报错，
 * 免得「测了一个宿主不会用的区间」还当成验证过。
 * @param {string} version @param {string} range
 */
const satisfies = (version, range) => {
  for (const token of range.trim().split(/\s+/)) {
    const matched = /^(>=|<=|>|<)(.+)$/.exec(token)
    if (!matched) throw new Error(`区间里有本驱动器不认识的写法：${token}`)
    const order = compare(version, matched[2].trim())
    const operator = matched[1]
    if (operator === '>=' && order < 0) return false
    if (operator === '<=' && order > 0) return false
    if (operator === '>' && order <= 0) return false
    if (operator === '<' && order >= 0) return false
  }
  return true
}

const readJson = file => JSON.parse(readFileSync(file, 'utf8'))

console.log('\n# R1 engines 区间与实测上界一致')
{
  const hostEngines = readJson(join(PKG, 'package.json')).engines?.dsh ?? ''
  const uiEngines = readJson(join(UI, 'package.json')).engines?.dsh ?? ''
  console.log(`  coderef-dsh: ${hostEngines} ／ coderef-ui: ${uiEngines}`)
  check('两个包的 engines.dsh 相同', () => {
    assert.equal(hostEngines, uiEngines, '两个包声明了不同的宿主区间，装哪个都说不清支持范围')
  })
  check(`engines.dsh 就是实测区间 ${RANGE}`, () => {
    assert.equal(hostEngines, RANGE, `engines.dsh 是 ${hostEngines}，与实测区间 ${RANGE} 不一致`)
  })
  check('README 写明了实测宿主版本', () => {
    const readme = join(PKG, 'README.md')
    assert.ok(existsSync(readme), 'coderef-dsh/README.md 不存在')
    assert.ok(readFileSync(readme, 'utf8').includes(VERIFIED),
      `coderef-dsh/README.md 没有写明实测过的宿主版本 ${VERIFIED}，读者无从判断区间从哪来`)
    if (existsSync(ROOT_README)) {
      assert.ok(readFileSync(ROOT_README, 'utf8').includes(VERIFIED),
        `README.md 没有写明实测过的宿主版本 ${VERIFIED}`)
    }
  })
}

console.log('\n# R2 区间判定（includePrerelease: true，与宿主同口径）')
{
  check(`实测版本 ${VERIFIED} 在区间内`, () => assert.ok(satisfies(VERIFIED, RANGE), '实测通过的版本反而进不来'))
  check('下界 0.2.2-rc.3 含端点在内', () => assert.ok(satisfies('0.2.2-rc.3', RANGE)))
  check('下界之前的 0.2.2-rc.2 被拒', () => assert.ok(!satisfies('0.2.2-rc.2', RANGE)))
  check('0.2.1 被拒', () => assert.ok(!satisfies('0.2.1', RANGE)))
  check('0.2.5 这类未逐版实测的补丁版仍在区间内（区间语义如此，不是断言它被实测过）', () => {
    assert.ok(satisfies('0.2.5', RANGE))
  })
  check('上界之后的 0.3.0-rc.2 被拒', () => assert.ok(!satisfies('0.3.0-rc.2', RANGE),
    '0.3.0-rc.2 未经实测却被放行，等于又一次假封板'))
  check('正式版 0.3.0 被拒', () => assert.ok(!satisfies('0.3.0', RANGE),
    '0.3.0 尚未实测，不能凭「rc 过了正式版也该过」放行'))
  check('旧的 <0.3.0 写法确实会放行 0.3.0-rc.1（这就是收紧的理由）', () => {
    assert.ok(satisfies('0.3.0-rc.1', '>=0.2.2-rc.3 <0.3.0'),
      '旧写法没能重现问题，说明本驱动器的比较口径与宿主不一致')
  })
}

console.log(`\n合计：通过 ${passed} 项，失败 ${failures.length} 项`)
if (failures.length > 0) process.exitCode = 1
console.log(`\n${passed} checks passed`)
