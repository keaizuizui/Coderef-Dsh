/**
 * 人话架构图测试。
 *
 * 重点不是排版，而是三件事：
 *   1. 有依赖关系才画图，缺数据时明说「没拿到」，不按目录名猜一张；
 *   2. 说人话——不出现「上帝模块 / 循环依赖 / 耦合度 / 抽象层次」，也不出现健康分；
 *   3. 只指最要紧的一处，并给用户一个选择。
 *
 * 数据分两路：合成数据（确定、可预期）+ 临时 sqlite 图谱（读真库那条路）。
 * 不碰任何真实盘上的项目，临时目录用完即删。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  GOD_FANOUT_THRESHOLD,
  LARGE_SYMBOL_THRESHOLD,
  buildArchDigest,
  locateKgGraph,
  readKgGraph,
  renderArchAscii,
  renderArchHtml,
  renderArchLine,
} from '../src/report/arch-digest.js'

let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

/** 这份报告里一律不许出现的行话 / 分数。 */
const JARGON = /上帝模块|循环依赖|耦合度|抽象层次|健康\s*\d|\d+\s*\/\s*10/

/** 一个够用的小项目：两个绕圈 + 一个特别大的文件 + 一份副本 + 一份测试。 */
const GRAPH = {
  modules: [
    { name: 'src/core/engine', symbols: 34 },
    { name: 'src/core/config', symbols: 5 },
    { name: 'src/web/server', symbols: 22 },
    { name: 'src/web/views', symbols: 3 },
    { name: 'vendor/lib', symbols: 40 },
    { name: 'tests/big.test', symbols: 60 },
    { name: 'src/util', symbols: 2 },
  ],
  pairs: [
    { from: 'src/core/engine', to: 'src/core/config', count: 9, example: { fromFunc: 'run', toFunc: 'load' } },
    { from: 'src/core/config', to: 'src/core/engine', count: 2, example: { fromFunc: 'reload', toFunc: 'apply' } },
    { from: 'src/web/server', to: 'src/web/views', count: 1 },
    { from: 'src/web/views', to: 'src/web/server', count: 1 },
    { from: 'src/util', to: 'src/core/engine', count: 3 },
  ],
  imports: [
    { from: 'src/web/server', to: 'src/core/engine', count: 12 },
    { from: 'src/core/engine', to: 'vendor/lib', count: 4 },
  ],
  coverage: { files: 120, modules: 7, calls: 16, imports: 2 },
}

const digest = buildArchDigest({ project: '演示项目', generatedAt: '2026-01-01 00:00', summary: { cycles: 2 }, graph: GRAPH })
const line = renderArchLine(digest)
const ascii = renderArchAscii(digest)
const html = renderArchHtml(digest)

console.log('\n# A 有依赖关系：能画图，只指最要紧的一处')

check('A1 有真关系时状态是 full，并数出两处绕圈', () => {
  assert.equal(digest.status, 'full')
  assert.equal(digest.cycles.count, 2)
})

check('A2 最要紧的一处挑的是调用最多的一对（engine / config）', () => {
  const key = digest.keyCycle
  assert.ok(key, '应挑出一处')
  assert.deepEqual([key.aName, key.bName].sort(), ['config', 'engine'])
  assert.equal(Math.max(key.aToB, key.bToA), 9)
  assert.equal(Math.min(key.aToB, key.bToA), 2)
})

check('A3 一行里说清「几处 + 哪一对 + 为什么危险 + 选择」', () => {
  assert.match(line, /^\[结构\]/)
  assert.match(line, /2 处代码互相绕圈/)
  assert.match(line, /engine/)
  assert.match(line, /config/)
  assert.match(line, /改一个容易碰坏另一个/)
  assert.match(line, /要看图吗？$/)
})

check('A4 一行里没有分数、没有行话', () => {
  assert.doesNotMatch(line, JARGON)
  assert.doesNotMatch(ascii, JARGON)
  assert.doesNotMatch(html, JARGON)
})

check('A5 判断给的是「会不会踩坑」，不是「几分」', () => {
  assert.ok(['steady', 'watch', 'fragile'].includes(digest.tone))
  assert.match(digest.judgment, /结构/)
  assert.doesNotMatch(digest.judgment, /分|评分|健康/)
})

console.log('\n# B 字符图：有块、有箭头、绕圈处看得出来')

check('B1 字符图包含分区、跨区箭头与绕圈回路', () => {
  assert.match(ascii, /①/)
  assert.match(ascii, /③/)
  assert.match(ascii, /──▶/)
  assert.match(ascii, /└/)
  assert.match(ascii, /2 处代码互相绕圈|一共 2 处/)
})

check('B2 绕圈回路的三行同宽（对齐不靠手数空格）', () => {
  const section = ascii.split('③')[1]?.split('④')[0] ?? ''
  const rows = section.split('\n').map((row) => row.trim()).filter(Boolean)
  const width = (text) => [...text].reduce((n, ch) => n + (/[\u2E80-\uA4CF\uFF00-\uFF60]/.test(ch) ? 2 : 1), 0)
  let pairsChecked = 0
  for (let i = 0; i + 2 < rows.length; i += 1) {
    if (!rows[i].includes('──▶')) continue
    assert.equal(width(rows[i]), width(rows[i + 1]), `回路第 2 行没对齐：${rows[i]} / ${rows[i + 1]}`)
    assert.equal(width(rows[i]), width(rows[i + 2]), `回路第 3 行没对齐：${rows[i]} / ${rows[i + 2]}`)
    pairsChecked += 1
  }
  assert.ok(pairsChecked > 0, '字符图里应有至少一处回路')
})

check('B3 副本 / 测试不会被推成「要修的那一处」', () => {
  assert.doesNotMatch(line, /vendor|tests/)
  assert.notEqual(digest.keyCycle.aName, 'lib')
})

console.log('\n# C HTML 页：红标绕圈、每块一句话、能直接打开')

check('C1 是完整 HTML、没有脚本、有红色标注区', () => {
  assert.match(html, /^<!DOCTYPE html>/)
  assert.match(html, /<meta charset="utf-8">/)
  assert.doesNotMatch(html, /<script/i)
  assert.match(html, /id="cycles"/)
  assert.match(html, /class="cycle"/)
  assert.match(html, /#B42318/)
})

check('C2 每块旁边都有一句话说明它是干嘛的', () => {
  assert.match(html, /这块被别处借得最多的是|这块跟外面有|这块主要在自己内部用/)
})

check('C4 分区里指出「最常被借的那块」，按不同文件数算', () => {
  const callers = Array.from({ length: 6 }, (_, i) => ({ name: `src/core/c${i}`, symbols: 2 }))
  const shared = buildArchDigest({
    graph: {
      modules: [{ name: 'src/core/hub', symbols: 2 }, ...callers],
      pairs: callers.map((c) => ({ from: c.name, to: 'src/core/hub', count: 99 })),
      coverage: { files: 7, modules: 7 },
    },
  })
  assert.equal(shared.areas[0].busiest.name, 'hub')
  assert.equal(shared.areas[0].busiest.count, 6, '应按 6 个不同文件算，不是 6×99 次调用')
  assert.match(renderArchHtml(shared), /6 个文件在用/)
  assert.doesNotMatch(renderArchHtml(shared), /594 个文件在用/)
})

check('C3 项目名和文件名的特殊字符被转义（不拼 HTML）', () => {
  const evil = buildArchDigest({
    project: '<img src=x onerror=alert(1)>',
    summary: { cycles: 1 },
    graph: {
      modules: [{ name: 'src/<b>a', symbols: 3 }, { name: 'src/b', symbols: 3 }],
      pairs: [{ from: 'src/<b>a', to: 'src/b', count: 2 }, { from: 'src/b', to: 'src/<b>a', count: 1 }],
      coverage: { files: 2, modules: 2 },
    },
  })
  const page = renderArchHtml(evil)
  assert.ok(!page.includes('<img src=x'))
  assert.ok(!page.includes('<b>a'))
  assert.match(page, /&lt;img src=x/)
})

console.log('\n# D 数据不够时：明说没拿到，不硬画')

check('D1 只有计数时退回 summary 口径，并说清「没拿到是哪几处」', () => {
  const partial = buildArchDigest({ summary: { cycles: 3, god_modules: 2, large_modules: 82 } })
  assert.equal(partial.status, 'summary')
  const text = renderArchLine(partial)
  assert.match(text, /系统说/)
  assert.match(text, /3 处代码互相绕圈/)
  assert.match(text, /没拿到具体是哪几处/)
  assert.match(text, /要重新扫一遍/)
  assert.match(renderArchAscii(partial), /画不出/)
})

check('D2 什么都没拿到时，不编结论，直接说画不了图', () => {
  const empty = buildArchDigest({})
  assert.equal(empty.status, 'empty')
  assert.match(renderArchLine(empty), /画不了图/)
  assert.match(renderArchHtml(empty), /没有图，也没有结论/)
  assert.doesNotMatch(renderArchLine(empty), JARGON)
})

check('D3 空图（有对象没边）也按「没拿到」处理', () => {
  const hollow = buildArchDigest({ graph: { modules: [], pairs: [], imports: [] }, summary: { large_modules: 4 } })
  assert.equal(hollow.status, 'summary')
  assert.match(renderArchLine(hollow), /没拿到具体是哪几处/)
})

check('D4 圈全在旧备份里：不吓人，明说可以先不管', () => {
  const backup = buildArchDigest({
    graph: {
      modules: [{ name: 'vendor/a', symbols: 3 }, { name: 'vendor/b', symbols: 3 }],
      pairs: [{ from: 'vendor/a', to: 'vendor/b', count: 4 }, { from: 'vendor/b', to: 'vendor/a', count: 2 }],
      coverage: { files: 2, modules: 2 },
    },
  })
  const text = renderArchLine(backup)
  assert.match(text, /旧备份或测试/)
  assert.match(text, /可以先不管/)
  assert.doesNotMatch(text, /最要紧的是/)
  assert.match(renderArchAscii(backup), /不是正在跑的代码/)
})

console.log('\n# E 没有绕圈时，也要指出真正的问题')

check('E1 没有绕圈：指「特别大的一块」而不是空话', () => {
  const bulky = buildArchDigest({
    graph: {
      modules: [{ name: 'src/core/monster', symbols: 40 }, { name: 'src/core/small', symbols: 2 }],
      pairs: [{ from: 'src/core/small', to: 'src/core/monster', count: 1 }],
      coverage: { files: 2, modules: 2 },
    },
  })
  const text = renderArchLine(bulky)
  assert.match(text, /结构没有绕圈/)
  assert.match(text, /特别大/)
  assert.match(text, /挤了 40 个函数/)
})

check('E2 没有绕圈也没有大块：说结构挺顺，并给开图的选择', () => {
  const clean = buildArchDigest({
    graph: {
      modules: [{ name: 'src/a', symbols: 2 }, { name: 'src/b', symbols: 2 }],
      pairs: [{ from: 'src/a', to: 'src/b', count: 1 }],
      coverage: { files: 2, modules: 2 },
    },
  })
  const text = renderArchLine(clean)
  assert.match(text, /结构挺顺/)
  assert.match(text, /要看整体长什么样吗？$/)
})

check('E3 一个文件依赖太多块：说「动它容易牵一片」', () => {
  const targets = Array.from({ length: 16 }, (_, i) => ({ name: `src/m${i}`, symbols: 1 }))
  const hub = buildArchDigest({
    graph: {
      modules: [{ name: 'src/hub', symbols: 2 }, ...targets],
      pairs: targets.map((t) => ({ from: 'src/hub', to: t.name, count: 1 })),
      coverage: { files: 17, modules: 17 },
    },
  })
  const text = renderArchLine(hub)
  assert.match(text, /直接用了 16 块别的代码/)
  assert.match(text, /牵一片/)
  assert.equal(GOD_FANOUT_THRESHOLD, 15)
  assert.equal(LARGE_SYMBOL_THRESHOLD, 20)
})

console.log('\n# F 从真图谱库里读（临时 sqlite，不碰真实项目）')

check('F1 临时图谱能读出调用关系并算出绕圈', () => {
  const require = createRequire(import.meta.url)
  let DatabaseSync
  try {
    DatabaseSync = require('node:sqlite').DatabaseSync
  } catch (error) {
    // 读不了临时图谱就是这条用例没跑成，必须让退出码变红，不能装作通过。
    throw new Error(`这台机器的 Node 带不动 node:sqlite，无法验证读图谱路径：${String(error?.message ?? error)}`)
  }

  const root = mkdtempSync(join(tmpdir(), 'coderef-arch-digest-'))
  try {
    mkdirSync(join(root, 'src'), { recursive: true })
    const dbPath = join(root, 'graph.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE nodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, file_path TEXT);
      CREATE TABLE edges (source TEXT, target TEXT, type TEXT, props TEXT);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    `)
    const addNode = db.prepare('INSERT INTO nodes (id, type, name, file_path) VALUES (?, ?, ?, ?)')
    addNode.run('mod:src/a', 'module', 'a', join(root, 'src', 'a.js'))
    addNode.run('mod:src/b', 'module', 'b', join(root, 'src', 'b.js'))
    addNode.run('mod:tests/t', 'module', 't', join(root, 'tests', 't.js'))
    addNode.run('func:src/a:run', 'function', 'run', join(root, 'src', 'a.js'))
    addNode.run('func:src/a:apply', 'function', 'apply', join(root, 'src', 'a.js'))
    addNode.run('func:src/b:load', 'function', 'load', join(root, 'src', 'b.js'))
    addNode.run('func:src/b:reload', 'function', 'reload', join(root, 'src', 'b.js'))
    const addEdge = db.prepare('INSERT INTO edges (source, target, type, props) VALUES (?, ?, ?, ?)')
    addEdge.run('func:src/a:run', 'func:src/b:load', 'CALLS', '{}')
    addEdge.run('func:src/b:reload', 'func:src/a:apply', 'CALLS', '{}')
    addEdge.run('mod:src/a', 'mod:src/b', 'IMPORTS', '{}')
    addEdge.run('mod:tests/t', 'mod:src/a', 'IMPORTS', '{}')
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('project_path', root)
    db.close()

    const read = readKgGraph(dbPath, { projectRoot: root })
    assert.equal(read.ok, true, read.reason ?? '')
    assert.equal(read.graph.pairs.length, 2)
    assert.equal(read.graph.coverage.files, 3)
    assert.equal(read.graph.coverage.calls, 2)
    assert.equal(read.graph.coverage.imports, 2)
    assert.equal(read.graph.imports.length, 1, 'IMPORTS 边也必须排除顶层 tests/ 模块')
    assert.equal(read.graph.imports[0].from, 'src/a')
    const built = buildArchDigest({ project: root, graph: read.graph })
    assert.equal(built.status, 'full')
    assert.equal(built.cycles.count, 1)
    assert.match(renderArchLine(built), /1 处代码互相绕圈/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

check('F2 图谱不存在 / 目录为空时如实返回原因', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coderef-arch-empty-'))
  try {
    const missing = readKgGraph(join(dir, 'nope.db'))
    assert.equal(missing.ok, false)
    assert.match(missing.reason, /不存在/)
    const located = locateKgGraph(dir)
    assert.equal(located.ok, false)
    assert.match(located.reason, /cache\/kg/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log('\n# G 输入再脏也不崩')

check('G1 null / 字符串 / 数组都当成空输入，不抛异常', () => {
  for (const bad of [null, undefined, 'x', 42, []]) {
    const d = buildArchDigest(bad)
    assert.equal(d.status, 'empty')
    assert.equal(typeof renderArchLine(d), 'string')
    assert.equal(typeof renderArchAscii(d), 'string')
    assert.equal(typeof renderArchHtml(d), 'string')
  }
})

check('G2 依赖边缺字段 / 自环 / 负数计数都被安全丢掉', () => {
  const messy = buildArchDigest({
    graph: {
      modules: [{ name: 'a', symbols: 2 }, { name: 'b', symbols: 2 }, { bad: true }],
      pairs: [
        { from: 'a', to: 'a', count: 5 },
        { from: 'a', to: 'b', count: -3 },
        { from: '', to: 'b', count: 2 },
        null,
      ],
      coverage: { files: 'x', modules: undefined },
    },
  })
  assert.match(renderArchLine(messy), /\[结构\]/)
  assert.doesNotMatch(renderArchLine(messy), /NaN|Infinity|undefined/)
})

console.log('\n# H 导入期环：CALLS 为空时 IMPORTS 不能再被丢掉')

check('H1 只有 import 互相成环时也能画出来', () => {
  const imported = buildArchDigest({
    graph: {
      modules: [{ name: 'src/a', symbols: 2 }, { name: 'src/b', symbols: 2 }],
      pairs: [],
      imports: [
        { from: 'src/a', to: 'src/b', count: 3 },
        { from: 'src/b', to: 'src/a', count: 2 },
      ],
      coverage: { files: 2, modules: 2, calls: 0, imports: 2 },
    },
  })
  assert.equal(imported.status, 'full')
  assert.equal(imported.cycles.count, 1, 'CALLS 为空时 IMPORTS 的环必须被算出来')
  assert.equal(imported.keyCycle.aToB + imported.keyCycle.bToA, 5)
  assert.match(renderArchLine(imported), /1 处代码互相绕圈/)
})

check('H2 大 SCC 的路径渲染保留全部成员（不截成两节点假回环）', () => {
  const ring = ['src/a', 'src/b', 'src/c', 'src/d', 'src/e']
  const large = buildArchDigest({
    graph: {
      modules: ring.map((name) => ({ name, symbols: 2 })),
      pairs: ring.map((name, i) => ({ from: name, to: ring[(i + 1) % ring.length], count: 1 })),
      coverage: { files: 5, modules: 5 },
    },
  })
  assert.equal(large.cycles.count, 1)
  assert.equal(large.cycles.pairs[0].modules.length, 5)
  assert.equal(large.cycles.pairs[0].path.length, 6, '路径应首尾相接覆盖 5 个模块')
  assert.match(renderArchAscii(large), /──▶/)
})

console.log(`\n  ${passed} checks passed`)
