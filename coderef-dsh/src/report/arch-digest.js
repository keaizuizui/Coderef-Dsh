/**
 * 「人话架构图」：把知识图谱里的「谁调用谁」翻成不懂代码的人也能看懂的一张图。
 *
 * 为什么单独一个文件：`arch-plain.js` 负责「体检结论的人话化」，它拿的是评分卡，
 * 里面只有数量和分数；这里拿的是图谱里真实的调用/引用关系，所以能画出
 * 「A 调了 B、B 又调回 A」这种具体形状。两者互补，谁也不冒充谁。
 *
 * 诚实边界（硬约束）：
 * - 没有依赖关系就不画图，明说「这次没拿到结构数据」，绝不按目录名猜一张图；
 * - 数字全部来自入参（summary 或 graph），不臆造、不补零；
 * - 不说行话：既不用「大文件叫成某某模块」这类黑话，也不出现健康分；
 * - 只保留「会不会踩坑」的判断与最要紧的那一处，其余细节放进 HTML 页。
 *
 * 数据从哪来：
 *   1. `summary`：`.coderef/peer_summary.json` 的 `summary`（只有计数）；
 *   2. `graph`：知识图谱（`cache/kg/*.db`）里聚合出的模块调用关系，
 *      用 `readKgGraph()` / `locateKgGraph()` 现读。有 graph 才能画图。
 *
 * 这是纯函数文件（build/render 部分不读盘）；唯一的 I/O 集中在文件末尾两个
 * 显式命名的函数里，方便调用方决定要不要用。
 */
import { createRequire } from 'node:module'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, extname, join, relative } from 'node:path'

/** 一个文件里塞了多少个函数/类，超过这个数就算「塞得太满」（与内核同口径）。 */
export const LARGE_SYMBOL_THRESHOLD = 20
/** 一个文件直接用了多少个别的文件，超过这个数就算「绑得太宽」（与内核同口径）。 */
export const GOD_FANOUT_THRESHOLD = 15

/** 这些目录里的是副本 / 构建产物，算「不用管」。 */
const NOISE_SEGMENTS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'out', '.next',
  '.patch-backups', 'vendor', 'vendors', 'third_party', 'third-party',
])
/** 这些目录里的是测试，测试文件很大 / 依赖很多属于正常。 */
const TEST_SEGMENTS = new Set(['test', 'tests', '__tests__', '__mocks__', 'spec', 'specs'])

const CJK = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/

/** @param {unknown} value */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function asText(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** @param {unknown} value @returns {number|null} 非负整数，否则 null（绝不把缺失当 0） */
function toCount(value) {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null
}

/** 去掉扩展名，只留文件名（展示用）。 */
function stem(name) {
  const base = basename(String(name ?? '').replace(/\\/g, '/'))
  return extname(base) ? base.slice(0, -extname(base).length) : base
}

/** 一个文件在图里的短名字：取路径最后一段（同名时会带上一级）。 */
export function shortModuleName(name) {
  const parts = String(name ?? '').replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0) return '未知的一块'
  const last = stem(parts[parts.length - 1])
  if (parts.length === 1) return last
  const prev = stem(parts[parts.length - 2])
  // 同级同名（如 a/index、b/index）才补上一级，避免名字看着一样。
  return last === 'index' || last === 'main' ? `${prev}/${last}` : last
}

/** 完整相对路径（HTML 里给小字用）。 */
function fullName(name) {
  return String(name ?? '').replace(/\\/g, '/')
}

/** 是否副本 / 构建产物。 */
export function isNoisyModule(name) {
  return String(name ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .some((seg) => NOISE_SEGMENTS.has(seg))
}

/** 是否测试文件（任何一层目录叫 test/tests，或文件名 *.test/*.spec）。 */
export function isTestModule(name) {
  const parts = String(name ?? '').replace(/\\/g, '/').split('/')
  if (parts.some((seg) => TEST_SEGMENTS.has(seg))) return true
  const last = parts[parts.length - 1] ?? ''
  return /\.(test|spec)\.[a-z0-9]+$/i.test(last) || /^test_/.test(last)
}

/** 人话里不值得提的通用零件名（避免「被借得最多的是 os」这种废话）。 */
const GENERIC_LEAVES = new Set([
  'os', 'fs', 'path', 'util', 'utils', 'index', 'main', '__init__', 'common',
  'config', 'settings', 'constants', 'types', 'helpers', 'helper', 'base', 'core',
])

/** @param {string} name */
function isGenericLeaf(name) {
  return GENERIC_LEAVES.has(stem(String(name ?? '').split('/').pop() ?? '').toLowerCase())
}

/** 「这一块」的归属区域：mods/xxx 取两级，其余取顶层目录。 */
function areaOf(name) {
  const parts = String(name ?? '').replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0) return '(根)'
  if (parts[0] === 'mods' && parts.length > 1) return `${parts[0]}/${parts[1]}`
  return parts[0]
}

/** 显示宽度：中文占两格，ASCII 图才对得齐。 */
function widthOf(text) {
  return [...String(text)].reduce((n, ch) => n + (CJK.test(ch) ? 2 : 1), 0)
}

/** 按显示宽度右侧补空格。 */
function padTo(text, width) {
  const s = String(text)
  return s + ' '.repeat(Math.max(0, width - widthOf(s)))
}

/** 两行之间不空行的小工具。 */
function push(lines, ...items) {
  for (const item of items) lines.push(item)
}

/**
 * 找出所有「绕成圈」的组（强连通分量，迭代版 Kosaraju，避免长链递归爆栈）。
 * @param {string[]} nodes
 * @param {(node: string) => string[]} next
 * @returns {string[][]}
 */
function stronglyConnected(nodes, next) {
  const visited = new Set()
  const order = []
  for (const start of nodes) {
    if (visited.has(start)) continue
    visited.add(start)
    /** @type {Array<[string, number]>} */
    const stack = [[start, 0]]
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      const list = next(frame[0])
      if (frame[1] < list.length) {
        const w = list[frame[1]]
        frame[1] += 1
        if (!visited.has(w)) {
          visited.add(w)
          stack.push([w, 0])
        }
      } else {
        order.push(frame[0])
        stack.pop()
      }
    }
  }

  const reverse = new Map()
  for (const v of nodes) reverse.set(v, [])
  for (const v of nodes) {
    for (const w of next(v)) if (reverse.has(w)) reverse.get(w).push(v)
  }

  const comps = []
  const seen = new Set()
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const start = order[i]
    if (seen.has(start)) continue
    seen.add(start)
    const comp = []
    const stack = [start]
    while (stack.length > 0) {
      const v = stack.pop()
      comp.push(v)
      for (const w of reverse.get(v) ?? []) {
        if (!seen.has(w)) {
          seen.add(w)
          stack.push(w)
        }
      }
    }
    comps.push(comp)
  }
  return comps
}

/**
 * 在一个圈里挑一条能走回起点的路（只用于 3 块以上的大圈）。
 * @param {string[]} comp
 * @param {(node: string) => string[]} next
 * @returns {string[]}
 */
function cyclePath(comp, next) {
  if (comp.length > 500) return comp.slice(0, 5)
  const allow = new Set(comp)
  const start = comp[0]
  const path = [start]
  const onPath = new Set([start])
  const walk = (v) => {
    for (const w of next(v)) {
      if (!allow.has(w)) continue
      if (w === start) return true
      if (onPath.has(w)) continue
      path.push(w)
      onPath.add(w)
      if (walk(w)) return true
      path.pop()
      onPath.delete(w)
    }
    return false
  }
  return walk(start) ? [...path, start] : [start]
}

/**
 * 画一个「你调我、我调你」的小回路（三行字符图，按显示宽度对齐）。
 * @returns {string[]}
 */
function loopLines(left, right, out, back) {
  const top = `${left} ──${out} 处──▶ ${right}`
  const rightCol = widthOf(top) - 1
  const mid = `▲${' '.repeat(Math.max(0, rightCol - 1))}│`
  const inner = Math.max(4, rightCol - 1)
  const label = `${back} 处`
  const padLeft = Math.max(0, Math.floor((inner - widthOf(label)) / 2))
  const padRight = Math.max(0, inner - padLeft - widthOf(label))
  const bottom = `└${'─'.repeat(padLeft)}${label}${'─'.repeat(padRight)}┘`
  return [top, mid, bottom]
}

/** 把 summary 归一成六个计数（缺的保持 null）。 */
function readSummary(summary) {
  const s = isRecord(summary) ? summary : {}
  return {
    cycles: toCount(s.cycles),
    godModules: toCount(s.god_modules),
    largeModules: toCount(s.large_modules),
    layerViolations: toCount(s.layer_violations),
    functionRecursions: toCount(s.function_recursions),
    selfLoops: toCount(s.self_loops),
    health: typeof s.health === 'number' && Number.isFinite(s.health) ? s.health : null,
  }
}

/** 把 graph 的模块列表归一成 `{ name, symbols }`。 */
function readModules(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (const item of list) {
    if (typeof item === 'string') {
      out.push({ name: item, symbols: 0 })
      continue
    }
    if (!isRecord(item)) continue
    const name = asText(item.name) || asText(item.id) || asText(item.module)
    if (!name) continue
    out.push({ name, symbols: toCount(item.symbols) ?? 0 })
  }
  return out
}

/** 把关系边归一成 `{ from, to, count }`，并丢掉自环。 */
function readEdges(raw) {
  const list = Array.isArray(raw) ? raw : []
  const merged = new Map()
  for (const item of list) {
    if (!isRecord(item)) continue
    const from = asText(item.from) || asText(item.source)
    const to = asText(item.to) || asText(item.target)
    if (!from || !to || from === to) continue
    const key = `${from}\u0000${to}`
    const count = toCount(item.count) ?? 1
    const prev = merged.get(key)
    if (prev) prev.count += Math.max(1, count)
    else merged.set(key, { from, to, count: Math.max(1, count), example: isRecord(item.example) ? item.example : null })
  }
  return [...merged.values()]
}

/** 把一张关系表变成「谁能走到谁」的查表函数。 */
function adjacency(edges) {
  const map = new Map()
  for (const e of edges) {
    if (!map.has(e.from)) map.set(e.from, [])
    map.get(e.from).push(e.to)
  }
  return (node) => map.get(node) ?? []
}

/**
 * 合并多组关系边为并集：同一对 (from,to) 只保留一条，计数相加。
 * 调用边优先保留 example，导入边补上没有调用证据的依赖。
 * @param {Array<Array<{from:string,to:string,count:number,example?:any}>>} groups
 * @returns {Array<{from:string,to:string,count:number,example?:any}>}
 */
function unionEdges(...groups) {
  const merged = new Map()
  for (const group of groups) {
    for (const edge of group) {
      const key = `${edge.from}\u0000${edge.to}`
      const prev = merged.get(key)
      if (prev) {
        prev.count += edge.count
        if (!prev.example && edge.example) prev.example = edge.example
      } else {
        merged.set(key, { ...edge })
      }
    }
  }
  return [...merged.values()]
}

/**
 * 人话架构图的核心：把 summary + 图谱关系算成一份「可渲染的事实」。
 *
 * @param {object} [input]
 * @param {string} [input.project]
 * @param {string} [input.generatedAt]
 * @param {Record<string, unknown>} [input.summary] peer_summary 的 summary
 * @param {object|null} [input.graph] `{ modules, pairs, imports, coverage }`
 * @returns {object} digest
 */
export function buildArchDigest(input = {}) {
  const safe = isRecord(input) ? input : {}
  const project = asText(safe.project)
  const generatedAt = asText(safe.generatedAt)
  const summary = readSummary(safe.summary)
  const rawGraph = isRecord(safe.graph) ? safe.graph : null

  const modules = rawGraph ? readModules(rawGraph.modules) : []
  const calls = rawGraph ? readEdges(rawGraph.pairs ?? rawGraph.calls) : []
  const imports = rawGraph ? readEdges(rawGraph.imports) : []
  const coverageRaw = rawGraph && isRecord(rawGraph.coverage) ? rawGraph.coverage : null

  // 只有真的拿到关系，才敢叫「能画图」；只给计数就只给计数。
  const hasGraph = rawGraph !== null && (calls.length > 0 || imports.length > 0)
  const status = hasGraph ? 'full' : rawGraph !== null || summary.cycles !== null || summary.godModules !== null || summary.largeModules !== null
    ? 'summary'
    : 'empty'

  const digest = {
    status,
    project,
    generatedAt,
    judgment: '',
    tone: 'steady',
    headline: null,
    cycles: { count: summary.cycles, realCount: null, noisyCount: 0, pairs: [] },
    keyCycle: null,
    god: { count: summary.godModules, list: [], realCount: null },
    big: { count: summary.largeModules, top: [], realCount: null, noisyCount: 0, testCount: 0 },
    areas: [],
    arcs: [],
    coverage: {
      files: toCount(coverageRaw?.files) ?? toCount(summary.files),
      modules: toCount(coverageRaw?.modules),
      calls: toCount(coverageRaw?.calls),
      imports: toCount(coverageRaw?.imports),
    },
  }

  if (!hasGraph) return finalizeDigest(digest, summary)

  // ---- 模块规模 ----
  const symbols = new Map()
  for (const m of modules) symbols.set(m.name, m.symbols)
  for (const e of [...calls, ...imports]) {
    if (!symbols.has(e.from)) symbols.set(e.from, 0)
    if (!symbols.has(e.to)) symbols.set(e.to, 0)
  }

  const relation = calls.length > 0 ? calls : imports
  // 环检测不能二选一：调用边与导入边都是真实依赖，任一单独成环都算绕圈。
  const dependencyEdges = unionEdges(calls, imports)
  const next = adjacency(dependencyEdges)
  const nodes = [...symbols.keys()]
  const comps = stronglyConnected(nodes, next)
  const cycleComps = comps.filter((c) => c.length >= 2)

  const callCount = new Map()
  for (const e of dependencyEdges) callCount.set(`${e.from}\u0000${e.to}`, e.count)

  const pairs = []
  for (const comp of cycleComps) {
    if (comp.length === 2) {
      const [a, b] = comp
      const ab = callCount.get(`${a}\u0000${b}`) ?? 0
      const ba = callCount.get(`${b}\u0000${a}`) ?? 0
      pairs.push({
        modules: [a, b],
        a, b,
        aName: shortModuleName(a),
        bName: shortModuleName(b),
        aToB: ab,
        bToA: ba,
        example: exampleOf(dependencyEdges, a, b),
        isNoise: isNoisyModule(a) && isNoisyModule(b),
        isTest: isTestModule(a) || isTestModule(b),
      })
    } else {
      const path = cyclePath(comp, next)
      pairs.push({
        modules: comp,
        a: comp[0],
        b: comp[1] ?? comp[0],
        aName: shortModuleName(comp[0]),
        bName: comp[1] ? shortModuleName(comp[1]) : shortModuleName(comp[0]),
        aToB: 0,
        bToA: 0,
        path: path.map(shortModuleName),
        example: null,
        isNoise: comp.every(isNoisyModule),
        isTest: comp.some(isTestModule),
      })
    }
  }
  pairs.sort((x, y) => (y.aToB + y.bToA) - (x.aToB + x.bToA) || y.modules.length - x.modules.length)
  digest.cycles = {
    count: pairs.length,
    realCount: pairs.filter((p) => !p.isNoise && !p.isTest).length,
    noisyCount: pairs.filter((p) => p.isNoise).length,
    testCount: pairs.filter((p) => p.isTest && !p.isNoise).length,
    pairs,
  }
  digest.keyCycle = pairs.find((p) => !p.isNoise && !p.isTest) ?? pairs.find((p) => !p.isNoise) ?? null

  // ---- 绑得太宽（扇出） ----
  const fanOut = new Map()
  for (const e of relation) {
    if (!fanOut.has(e.from)) fanOut.set(e.from, new Set())
    fanOut.get(e.from).add(e.to)
  }
  const god = [...fanOut.entries()]
    .filter(([, targets]) => targets.size > GOD_FANOUT_THRESHOLD)
    .map(([name, targets]) => ({
      name,
      label: shortModuleName(name),
      fanOut: targets.size,
      isNoise: isNoisyModule(name),
      isTest: isTestModule(name),
    }))
    .sort((x, y) => y.fanOut - x.fanOut)
  digest.god = {
    count: god.length,
    realCount: god.filter((g) => !g.isNoise && !g.isTest).length,
    list: god,
  }

  // ---- 塞得太满 ----
  const big = [...symbols.entries()]
    .filter(([, n]) => n > LARGE_SYMBOL_THRESHOLD)
    .map(([name, n]) => ({ name, label: shortModuleName(name), symbols: n, isNoise: isNoisyModule(name), isTest: isTestModule(name) }))
    .sort((x, y) => y.symbols - x.symbols)
  digest.big = {
    count: big.length,
    realCount: big.filter((b) => !b.isNoise && !b.isTest).length,
    noisyCount: big.filter((b) => b.isNoise).length,
    testCount: big.filter((b) => b.isTest && !b.isNoise).length,
    top: big,
  }

  // ---- 分区与跨区借东西 ----
  const participants = new Set()
  for (const e of [...relation, ...imports]) {
    participants.add(e.from)
    participants.add(e.to)
  }
  const areaFiles = new Map()
  for (const name of participants) {
    const area = areaOf(name)
    areaFiles.set(area, (areaFiles.get(area) ?? 0) + 1)
  }
  // 「被别处借得最多」按「多少个不同文件在用」算，不按调用次数——
  // 一个文件里调 100 次也只算一个借它的人，这样对不懂代码的人才说得通。
  const callers = new Map()
  for (const e of [...relation, ...imports]) {
    if (!callers.has(e.to)) callers.set(e.to, new Set())
    callers.get(e.to).add(e.from)
  }
  const topByArea = new Map()
  for (const [name, set] of callers) {
    if (isNoisyModule(name) || isTestModule(name)) continue
    // 通用零件（os / util / index 这类）人人都用，说「被借得最多」没有信息量。
    if (isGenericLeaf(name)) continue
    const count = set.size
    const area = areaOf(name)
    const prev = topByArea.get(area)
    if (!prev || count > prev.count) topByArea.set(area, { name, count })
  }
  const totalParticipants = participants.size || 1
  digest.areas = [...areaFiles.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, 6)
    .map(([area, files]) => ({
      name: area,
      files,
      share: Math.round((files / totalParticipants) * 100),
      busiest: topByArea.get(area)?.count >= 5
        ? { name: shortModuleName(topByArea.get(area).name), count: topByArea.get(area).count, unit: '个文件在用' }
        : null,
    }))

  const arcCount = new Map()
  for (const e of imports) {
    const a = areaOf(e.from)
    const b = areaOf(e.to)
    if (a === b) continue
    const key = `${a}\u0000${b}`
    arcCount.set(key, (arcCount.get(key) ?? 0) + e.count)
  }
  const areaLinks = new Map()
  for (const [key, count] of arcCount) {
    const [from, to] = key.split('\u0000')
    areaLinks.set(from, (areaLinks.get(from) ?? 0) + count)
    areaLinks.set(to, (areaLinks.get(to) ?? 0) + count)
  }
  for (const area of digest.areas) area.links = areaLinks.get(area.name) ?? 0
  digest.arcs = [...arcCount.entries()]
    .map(([key, count]) => {
      const [from, to] = key.split('\u0000')
      return { from, to, fromName: from, toName: to, count }
    })
    .sort((x, y) => y.count - x.count)
    .slice(0, 4)

  return finalizeDigest(digest, summary)
}

/** 取 A→B 或 B→A 里的一个真实函数调用，作为「具体到哪两个函数」的证据。 */
function exampleOf(edges, a, b) {
  const forward = edges.find((e) => e.from === a && e.to === b)
  const back = edges.find((e) => e.from === b && e.to === a)
  const pick = (e) => (e?.example && (asText(e.example.fromFunc) || asText(e.example.toFunc))
    ? { from: asText(e.example.fromFunc), to: asText(e.example.toFunc) }
    : null)
  return { forward: pick(forward), back: pick(back) }
}

/** 统一生成判断、最要紧那一处与口吻。 */
function finalizeDigest(digest, summary) {
  const full = digest.status === 'full'
  const realCycles = full ? digest.cycles.realCount ?? 0 : summary.cycles ?? 0
  const godReal = full ? digest.god.realCount ?? 0 : summary.godModules ?? 0
  const bigReal = full ? digest.big.realCount ?? 0 : summary.largeModules ?? 0

  let tone = 'steady'
  if (full) {
    const files = digest.coverage.files ?? 0
    const bigShare = files > 0 && bigReal > 0 ? bigReal / files : 0
    if (realCycles >= 5 || godReal >= 3 || (realCycles >= 3 && bigShare > 0.02)) tone = 'fragile'
    else if (realCycles >= 1 || godReal >= 1 || bigReal >= 1) tone = 'watch'
  } else if (digest.status === 'summary') {
    tone = realCycles >= 3 ? 'fragile' : realCycles > 0 || godReal > 0 || bigReal > 0 ? 'watch' : 'steady'
  }
  digest.tone = tone

  digest.judgment = (() => {
    if (digest.status === 'empty') return '这次没拿到项目的结构数据，所以画不了图——没数据不等于结构没问题。'
    if (digest.status === 'summary') {
      const bits = []
      if (realCycles > 0) bits.push(`${realCycles} 处代码互相绕圈`)
      if (godReal > 0) bits.push(`${godReal} 块跟太多地方绑在一起`)
      if (bigReal > 0) bits.push(`${bigReal} 个文件塞得太满`)
      return `系统给的体检说有 ${bits.length > 0 ? bits.join('、') : '一些结构问题'}，但这次没拿到具体是哪几处，只能先记着。`
    }
    if (tone === 'fragile') return '结构有点乱：几处代码互相牵扯，改一处可能牵动一大片，最好先看清楚再动。'
    if (tone === 'watch') return '结构整体能用，但有些地方改起来容易连带碰坏别处，动手前多看一眼。'
    return '这项目的结构挺顺：各块之间基本是一条线，没有绕回来互相牵扯的地方。'
  })()

  digest.headline = (() => {
    if (!full) return null
    const key = digest.keyCycle
    if (key) {
      const many = Math.max(key.aToB, key.bToA)
      const back = Math.min(key.aToB, key.bToA)
      const direction = key.aToB >= key.bToA
        ? `${key.aName} 用了 ${key.bName} 的东西 ${many} 处，${key.bName} 又反过来用 ${key.aName} 的 ${back} 处`
        : `${key.bName} 用了 ${key.aName} 的东西 ${many} 处，${key.aName} 又反过来用 ${key.bName} 的 ${back} 处`
      return {
        kind: 'cycle',
        title: `${digest.cycles.count} 处代码互相绕圈`,
        text: direction,
        why: '这两块你叫我、我叫你，改其中一个，容易把另一个弄坏。',
        detail: digest.cycles.pairs.length > 1 ? `另外还有 ${digest.cycles.pairs.length - 1} 处也是这种绕法。` : '',
      }
    }
    const god = digest.god.list.find((g) => !g.isNoise && !g.isTest)
    if (god) {
      return {
        kind: 'god',
        title: '有一块跟太多地方绑在一起',
        text: `${god.label} 一个文件直接用了 ${god.fanOut} 块别的代码`,
        why: '它一动，牵着的地方太多，改起来容易顾此失彼。',
        detail: '',
      }
    }
    const big = digest.big.top.find((b) => !b.isNoise && !b.isTest)
    if (big) {
      return {
        kind: 'big',
        title: '有一块特别大',
        text: `${big.label} 一个文件里挤了 ${big.symbols} 个函数`,
        why: '什么都往里塞，想找一处改动得先翻半天，也更容易改错。',
        detail: '',
      }
    }
    return null
  })()

  return digest
}

/**
 * 进注入的一行：判断 + 最要紧那一处 + 一个选择。
 * 不出现分数、不出现行话；没有数据时明确说没拿到。
 * @param {object} digest buildArchDigest 的返回
 * @returns {string}
 */
export function renderArchLine(digest) {
  const d = isRecord(digest) ? digest : {}
  const prefix = '[结构] '

  if (d.status === 'empty') {
    return `${prefix}这次没拿到项目结构的数据，画不了图。要现在扫一遍吗？`
  }

  if (d.status === 'summary') {
    const cycles = toCount(d.cycles?.count)
    const big = toCount(d.big?.count)
    const god = toCount(d.god?.count)
    // 只指一个：有绕圈先说绕圈，其次绑得太宽，最后才说大文件——不堆一串计数。
    const worst = cycles > 0
      ? `${cycles} 处代码互相绕圈`
      : god > 0
        ? `${god} 块跟太多地方绑在一起`
        : big > 0
          ? `${big} 个文件塞得太满`
          : ''
    if (worst === '') {
      return `${prefix}系统这次没报出结构问题，但也没给具体数据。要看一眼整体吗？`
    }
    return `${prefix}系统说这项目有 ${worst}，但这次没拿到具体是哪几处。要重新扫一遍结构吗？`
  }

  const cycles = d.cycles?.count ?? 0
  const key = d.keyCycle

  if (key && cycles > 0) {
    const many = Math.max(key.aToB, key.bToA)
    const back = Math.min(key.aToB, key.bToA)
    const [first, second] = key.aToB >= key.bToA ? [key.aName, key.bName] : [key.bName, key.aName]
    const lead = d.tone === 'fragile' ? `结构有点乱：${cycles} 处` : `结构能用，但有 ${cycles} 处`
    return `${prefix}${lead}代码互相绕圈，最要紧的是 ${first} 和 ${second}：${first} 用了 ${second} ${many} 处，${second} 又反过来用 ${first} ${back} 处，改一个容易碰坏另一个。要看图吗？`
  }

  // 有圈，但都在旧备份 / 测试里：这不算真坑，得说清楚，别吓人。
  if (cycles > 0) {
    return `${prefix}查到 ${cycles} 处代码互相绕圈，但都在旧备份或测试里，不是在跑的代码，可以先不管。要看整体结构吗？`
  }

  const god = d.god?.list?.find((g) => !g.isNoise && !g.isTest)
  if (god) {
    return `${prefix}结构没有绕圈，但 ${god.label} 一个文件直接用了 ${god.fanOut} 块别的代码，动它容易牵一片。要看图吗？`
  }

  const big = d.big?.top?.find((b) => !b.isNoise && !b.isTest)
  if (big) {
    return `${prefix}结构没有绕圈，但有一块特别大：${big.label} 一个文件里挤了 ${big.symbols} 个函数，什么都往里塞，改起来容易顾此失彼。要看图吗？`
  }

  return `${prefix}这项目的结构挺顺：各块之间基本是一条线，没有绕回来互相牵扯的地方。要看整体长什么样吗？`
}

/**
 * 字符版结构图（放报告 / 注入都行，零依赖）。
 * @param {object} digest
 * @returns {string}
 */
export function renderArchAscii(digest) {
  const d = isRecord(digest) ? digest : {}
  const lines = []
  let step = 0
  const mark = (heading) => {
    step += 1
    const badge = '①②③④⑤'[step - 1] ?? `(${step})`
    return `${badge} ${heading}`
  }
  const title = d.project ? `项目结构，一眼看懂 —— ${d.project}` : '项目结构，一眼看懂'
  push(lines, title)
  if (d.generatedAt) push(lines, `数据时间：${d.generatedAt}`)
  push(lines, '', `一句话：${d.judgment ?? ''}`)

  if (d.status !== 'full') {
    push(lines, '')
    if (d.status === 'summary') {
      push(lines, '这次只拿到体检计数，没拿到具体的依赖关系，所以画不出「谁连着谁」。')
      push(lines, '要画图的话，需要先扫一遍结构（生成知识图谱）再看。')
    } else {
      push(lines, '这次没拿到任何结构数据，画不了图。')
    }
    push(lines, '', '要看完整、能点开的图吗？')
    return lines.join('\n')
  }

  const coverage = isRecord(d.coverage) ? d.coverage : {}
  if (d.areas?.length > 0) {
    push(lines, '', mark('平时互相调用的文件，主要分在这几块（数字是文件数）'))
    const max = d.areas[0].files || 1
    const labelWidth = Math.max(...d.areas.map((a) => widthOf(a.name))) + 2
    for (const area of d.areas) {
      const bar = '█'.repeat(Math.max(1, Math.round((area.files / max) * 16)))
      push(lines, `   ${padTo(area.name, labelWidth)}${String(area.files).padStart(4)}  ${bar}`)
      if (area.busiest) {
        push(lines, `   ${padTo('', labelWidth)}       被别处借得最多：${area.busiest.name}（${area.busiest.count} 个文件在用）`)
      }
    }
    const files = coverage.files
    const modules = coverage.modules
    if (toCount(files) !== null && toCount(modules) !== null && files > modules) {
      push(lines, `   其余 ${files - modules} 个文件这次没有调用记录，可能是没调别人，也可能是没扫到。`)
    }
  }

  if (d.arcs?.length > 0) {
    push(lines, '', mark('这几块之间怎么借东西（箭头是「用了」）'))
    for (const arc of d.arcs) {
      push(lines, `   ${arc.from} ──${arc.count} 处──▶ ${arc.to}`)
    }
  }

  if (d.cycles?.count > 0) {
    push(lines, '', mark(`绕成圈的地方 ※ 一共 ${d.cycles.count} 处`))
    for (const pair of d.cycles.pairs.slice(0, 3)) {
      if (Array.isArray(pair.path) && pair.path.length > 2) {
        push(lines, `   ${pair.path.join(' ──▶ ')}`)
        continue
      }
      for (const row of loopLines(pair.aName, pair.bName, pair.aToB, pair.bToA)) {
        push(lines, `   ${row}`)
      }
    }
    if (d.cycles.noisyCount > 0) {
      push(lines, `   其中 ${d.cycles.noisyCount} 处在旧备份目录里，不是正在跑的代码，可以不管。`)
    }
    const ex = d.keyCycle?.example
    if (ex?.forward || ex?.back) {
      const f = ex.forward ? `${ex.forward.from}() 用了 ${ex.forward.to}()` : ''
      const b = ex.back ? `${ex.back.from}() 又用回 ${ex.back.to}()` : ''
      push(lines, `   实际例子：${[f, b].filter(Boolean).join('，')}。`)
    }
    push(lines, '   说人话：这两块你叫我、我叫你，改一边容易把另一边带坏。')
  } else {
    push(lines, '', mark('没有发现互相绕圈的地方。'))
  }

  const extras = []
  const god = d.god?.list?.filter((g) => !g.isNoise && !g.isTest) ?? []
  if (god.length > 0) {
    extras.push(`绑得太宽：${god.slice(0, 2).map((g) => `${g.label}（直接用了 ${g.fanOut} 块）`).join('、')}`)
  }
  const bigTop = d.big?.top?.filter((b) => !b.isNoise && !b.isTest) ?? []
  if (bigTop.length > 0) {
    const b = bigTop[0]
    let note = `塞得太满：${b.label}（${b.symbols} 个函数挤在一个文件里）`
    if (d.big.count > 1) {
      note += `；这样的文件一共 ${d.big.count} 个`
      const noise = (d.big.noisyCount ?? 0) + (d.big.testCount ?? 0)
      if (noise > 0) note += `，其中 ${noise} 个是测试或旧备份`
    }
    extras.push(note)
  }
  if (extras.length > 0) {
    push(lines, '', mark('另外要留意的'))
    for (const item of extras) push(lines, `   - ${item}`)
  }

  push(lines, '', '要看完整、能点开的图吗？')
  return lines.join('\n')
}

/** HTML 转义。 */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 一句话卡片的颜色。 */
function toneColor(tone) {
  if (tone === 'fragile') return '#B42318'
  if (tone === 'watch') return '#B54708'
  return '#3F7A5A'
}

/** 循环图（红框里的字符图）。 */
function loopFigure(pair) {
  if (Array.isArray(pair.path) && pair.path.length > 2) {
    return pair.path.join(' ──▶ ')
  }
  return loopLines(pair.aName, pair.bName, pair.aToB, pair.bToA).join('\n')
}

/**
 * 可独立打开的 HTML 页：有块、有箭头、绕圈处红标、每块一句话。
 * 不引任何外部资源，直接写文件就能看。
 * @param {object} digest
 * @returns {string}
 */
export function renderArchHtml(digest) {
  const d = isRecord(digest) ? digest : {}
  const safe = {
    project: d.project || '这个项目',
    generatedAt: d.generatedAt || '',
    judgment: d.judgment || '',
    tone: d.tone || 'steady',
  }
  const sections = []

  // ① 分区
  if (d.areas?.length > 0) {
    const max = d.areas[0].files || 1
    const cards = d.areas.map((area) => {
      const pct = Math.max(4, Math.round((area.files / max) * 100))
      const note = area.busiest
        ? `这块被别处借得最多的是 <b>${esc(area.busiest.name)}</b>（${area.busiest.count} 个文件在用），是大家共用的零件。`
        : area.links > 0
          ? `这块跟外面有 ${area.links} 处来往，但没有哪一块特别常被借。`
          : '这块主要在自己内部用，跟外面的来往不多，像一个独立的小部门。'
      return `<div class="area">
        <div class="area-head"><span class="area-name">${esc(area.name)}</span><span class="area-count">${area.files} 个文件</span></div>
        <div class="bar"><span style="width:${pct}%"></span></div>
        <p class="note">${note}</p>
      </div>`
    }).join('\n')
    const files = d.coverage?.files
    const modules = d.coverage?.modules
    const rest = toCount(files) !== null && toCount(modules) !== null && files > modules
      ? `<p class="faint">另外 ${files - modules} 个文件这次没有调用记录（可能没调别人，也可能没扫到），没画进来。</p>`
      : ''
    sections.push(`<section id="map"><h2>项目大概长什么样</h2>
      <p class="lead">数字是「平时会互相调用的文件」有多少个。块越大，改它的机会越多。</p>
      ${cards}
      ${rest}
    </section>`)
  }

  // ② 跨块箭头
  if (d.arcs?.length > 0) {
    const rows = d.arcs.map((arc) => `<div class="arc">
      <span class="pill">${esc(arc.from)}</span>
      <span class="arrow">── ${arc.count} 处 ──▶</span>
      <span class="pill">${esc(arc.to)}</span>
      <span class="faint">（${esc(arc.from)} 用了 ${esc(arc.to)} 的东西）</span>
    </div>`).join('\n')
    sections.push(`<section id="arcs"><h2>这几块之间怎么互相借东西</h2>
      <p class="lead">箭头从 A 指向 B，表示 A 用了 B 的东西。线越粗（数字越大），两边贴得越紧。</p>
      ${rows}
    </section>`)
  }

  // ③ 绕圈
  if (d.cycles?.count > 0) {
    const blocks = d.cycles.pairs.map((pair, index) => `<div class="cycle">
      <div class="cycle-head">第 ${index + 1} 处：${esc(pair.modules.map(shortModuleName).join(' ↔ '))}</div>
      <pre class="loop">${esc(loopFigure(pair))}</pre>
      <p><b>说人话：</b>这两块你叫我、我叫你。改其中一个，容易把另一个弄坏。</p>
      ${pair.example?.forward ? `<p class="faint">实际例子：${esc(pair.example.forward.from)}() 用了 ${esc(pair.example.forward.to)}()${pair.example.back ? `；${esc(pair.example.back.from)}() 又用回 ${esc(pair.example.back.to)}()` : ''}。</p>` : ''}
      ${pair.isNoise ? '<p class="faint">这一处在旧备份目录里，不是正在跑的代码，可以不管。</p>' : ''}
      ${pair.isTest ? '<p class="faint">这一处在测试目录里，不算真正要改的地方。</p>' : ''}
    </div>`).join('\n')
    const noise = (d.cycles.noisyCount ?? 0) + (d.cycles.testCount ?? 0)
    sections.push(`<section id="cycles"><h2>绕成圈的地方 <span class="tag-red">红色标注</span></h2>
      <p class="lead">A 用了 B，B 又用回 A。这种地方改一边容易碰坏另一边${noise > 0 ? `；其中 ${noise} 处在备份或测试里，不用管` : ''}。</p>
      ${blocks}
    </section>`)
  } else if (d.status === 'full') {
    sections.push(`<section id="no-cycles"><h2>绕成圈的地方</h2><p class="lead">这次没有发现你调我、我调回你的地方。</p></section>`)
  }

  // ④ 大块 / 绑太宽
  const godReal = (d.god?.list ?? []).filter((g) => !g.isNoise && !g.isTest)
  const godNoise = (d.god?.list ?? []).filter((g) => g.isNoise || g.isTest)
  const bigReal = (d.big?.top ?? []).filter((b) => !b.isNoise && !b.isTest)
  if (godReal.length > 0 || bigReal.length > 0) {
    const godCards = godReal.slice(0, 3).map((g) => `<div class="mini">
      <b>${esc(g.label)}</b>
      <span>直接用了 ${g.fanOut} 块别的代码</span>
      <p class="faint">跟太多地方绑在一起，动它容易牵一片。</p>
    </div>`).join('')
    const bigCards = bigReal.slice(0, 3).map((b) => `<div class="mini">
      <b>${esc(b.label)}</b>
      <span>一个文件里挤了 ${b.symbols} 个函数</span>
      <p class="faint">什么都往里塞，找一处改动要先翻半天。</p>
    </div>`).join('')
    const noiseNote = (d.big?.noisyCount ?? 0) + (d.big?.testCount ?? 0) > 0
      ? `<p class="faint">计数里还包含 ${(d.big.noisyCount ?? 0) + (d.big.testCount ?? 0)} 个测试或旧备份文件，那些不用改。</p>`
      : ''
    const godNoiseNote = godNoise.length > 0
      ? `<p class="faint">另外还有 ${godNoise.length} 块也在名单里，但都不在正在跑的代码里，不用管。</p>`
      : ''
    sections.push(`<section id="extras"><h2>另外要留意的地方</h2>
      ${godCards ? `<h3>绑得太宽的</h3>${godCards}` : ''}
      ${godNoiseNote}
      ${bigCards ? `<h3>塞得太满的</h3>${bigCards}` : ''}
      ${noiseNote}
    </section>`)
  }

  // ⑤ 建议
  const advice = (() => {
    if (d.status === 'empty') return '这次没有结构数据，先扫一遍再谈改不改。'
    if (d.status === 'summary') return '先补一次结构扫描，拿到具体的依赖关系，才能指出是哪几处、要不要修。'
    const key = d.keyCycle
    if (key) return `先看 ${key.aName} 和 ${key.bName} 这一处：把两边互相调用的地方理出一条线，再决定怎么拆。`
    const god = godReal[0]
    if (god) return `先看 ${god.label}：它直接用了 ${god.fanOut} 块别的代码，把能挪出去的挪出去，牵动就少了。`
    const big = bigReal[0]
    if (big) return `先看 ${big.label}：一个文件 ${big.symbols} 个函数，挑最独立的那几组先分出去。`
    return '保持现状即可，暂时不需要动结构。'
  })()

  sections.push(`<section class="advice" id="advice"><h2>如果只做一件事</h2><p>${esc(advice)}</p></section>`)

  const honesty = d.status === 'full'
    ? '这张图只画了图谱里能看到的调用关系；图谱没覆盖的文件不算在内，所以「没画出来」不等于「没关系」。'
    : d.status === 'summary'
      ? '这次只拿到了体检的计数，没有拿到具体的依赖关系，所以没有画图——不猜、不补。'
      : '这次什么都没拿到，所以这张页面上没有图，也没有结论。'

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>项目结构，一眼看懂</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 20px 64px; background: #F7F6F2; color: #2C2C2A;
         font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
         font-size: 15px; line-height: 1.75; }
  main { max-width: 880px; margin: 0 auto; }
  header { background: #FFFFFF; border: 1px solid #E4E2DA; border-radius: 14px; padding: 28px 32px; margin-bottom: 20px; }
  h1 { font-size: 24px; font-weight: 600; margin: 0 0 6px; }
  h2 { font-size: 18px; font-weight: 600; margin: 0 0 10px; }
  h3 { font-size: 15px; font-weight: 600; margin: 18px 0 8px; color: #5F5E5A; }
  .meta { color: #6B6A64; font-size: 13px; margin-bottom: 16px; }
  .verdict { border-left: 4px solid ${toneColor(safe.tone)}; background: #FAF9F5;
             border-radius: 0 10px 10px 0; padding: 14px 18px; margin: 0; }
  section { background: #FFFFFF; border: 1px solid #E4E2DA; border-radius: 14px;
            padding: 24px 28px; margin-bottom: 18px; }
  .lead { color: #5F5E5A; margin: 0 0 16px; font-size: 14px; }
  .faint { color: #8A8982; font-size: 12.5px; margin: 6px 0 0; }
  .area { padding: 12px 0; border-bottom: 1px solid #F0EEE7; }
  .area:last-child { border-bottom: 0; }
  .area-head { display: flex; justify-content: space-between; align-items: baseline; }
  .area-name { font-weight: 600; }
  .area-count { color: #6B6A64; font-size: 13px; }
  .bar { height: 8px; background: #EFEEE8; border-radius: 6px; margin: 8px 0 2px; overflow: hidden; }
  .bar span { display: block; height: 100%; background: #9DB8A6; border-radius: 6px; }
  .note { margin: 4px 0 0; font-size: 13px; color: #6B6A64; }
  .arc { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 9px 0;
         border-bottom: 1px solid #F0EEE7; }
  .arc:last-child { border-bottom: 0; }
  .pill { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #F1EFE8;
          border: 1px solid #E4E2DA; font-size: 13px; }
  .arrow { color: #5F5E5A; font-family: ui-monospace, Consolas, monospace; font-size: 13px; }
  .tag-red { display: inline-block; margin-left: 8px; padding: 1px 8px; border-radius: 6px;
             background: #FEF3F2; color: #B42318; border: 1px solid #F0C2BC; font-size: 12px; }
  .cycle { border: 1px solid #F0C2BC; background: #FEF7F6; border-radius: 12px;
           padding: 16px 18px; margin: 12px 0; }
  .cycle-head { color: #B42318; font-weight: 600; margin-bottom: 8px; font-size: 14px; }
  .loop { margin: 0 0 10px; padding: 12px 14px; background: #FFFFFF; border: 1px dashed #F0C2BC;
          border-radius: 8px; overflow-x: auto; font-family: ui-monospace, Consolas, monospace;
          font-size: 12.5px; color: #7A271A; line-height: 1.8; }
  .cycle p { margin: 6px 0; }
  .mini { border: 1px solid #EDEBE3; border-radius: 10px; padding: 12px 14px; margin: 8px 0; }
  .mini b { display: block; }
  .mini span { font-size: 13px; color: #5F5E5A; }
  .advice { border-left: 4px solid #B54708; }
  footer { color: #8A8982; font-size: 12.5px; line-height: 1.8; padding: 4px 6px; }
</style>
</head>
<body>
<main>
  <header>
    <h1>项目结构，一眼看懂</h1>
    <div class="meta">${esc(safe.project)}${safe.generatedAt ? ` · 数据时间 ${esc(safe.generatedAt)}` : ''}</div>
    <p class="verdict">${esc(safe.judgment)}</p>
  </header>
  ${sections.join('\n')}
  <footer>${esc(honesty)}</footer>
</main>
</body>
</html>
`
}

// ---------------------------------------------------------------------------
// 下面是仅有的两个 I/O 函数：从知识图谱 db 里读真实依赖，读不到就如实说。
// ---------------------------------------------------------------------------

/**
 * 在项目根下找到知识图谱 db（内核固定放在 `cache/kg/<hash>.db`）。
 * @param {string} projectRoot
 * @returns {{ ok: boolean, path?: string, reason?: string }}
 */
export function locateKgGraph(projectRoot) {
  try {
    const dir = join(String(projectRoot), 'cache', 'kg')
    if (!existsSync(dir)) return { ok: false, reason: '这个项目还没有结构图谱（cache/kg 不存在）' }
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.db') && !name.endsWith('.lock'))
      .map((name) => join(dir, name))
      .filter((path) => {
        try {
          return statSync(path).isFile() && statSync(path).size > 0
        } catch {
          return false
        }
      })
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    if (files.length === 0) return { ok: false, reason: '结构图谱目录是空的' }
    return { ok: true, path: files[0] }
  } catch (error) {
    return { ok: false, reason: `找结构图谱时出错：${String(error?.message ?? error)}` }
  }
}

/**
 * 从知识图谱 db 聚合出「谁调用谁」。只读，不改库。
 *
 * 返回 `{ ok: true, graph: { modules, pairs, imports, coverage } }`，
 * 或 `{ ok: false, reason }`——读不到时调用方应退回 summary 口径，绝不编数据。
 *
 * @param {string} dbPath
 * @param {{ projectRoot?: string }} [options]
 */
export function readKgGraph(dbPath, options = {}) {
  let db = null
  try {
    if (!existsSync(dbPath)) return { ok: false, reason: '结构图谱文件不存在' }
    const require = createRequire(import.meta.url)
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(dbPath, { readOnly: true })

    const rows = db.prepare('SELECT id, type, name, file_path FROM nodes').all()
    const meta = new Map(db.prepare('SELECT key, value FROM meta').all().map((r) => [r.key, r.value]))
    const projectRoot = asText(options.projectRoot) || asText(meta.get('project_path'))

    const nodes = new Map()
    for (const row of rows) nodes.set(row.id, row)

    const norm = (p) => String(p ?? '').replace(/\\/g, '/')
    const moduleOf = (id) => {
      const node = nodes.get(id)
      const file = node?.file_path ? norm(node.file_path) : ''
      if (!file) return ''
      if (projectRoot) {
        const rel = norm(relative(norm(projectRoot), file))
        if (rel && !rel.startsWith('..')) return rel.replace(/\.[^./]+$/, '')
      }
      return basename(file).replace(/\.[^./]+$/, '')
    }
    const isTopTest = (m) => ['test', 'tests'].includes(m.split('/')[0])

    const symbols = new Map()
    for (const row of rows) {
      if (!['function', 'method', 'class'].includes(row.type)) continue
      const module = moduleOf(row.id)
      if (!module) continue
      symbols.set(module, (symbols.get(module) ?? 0) + 1)
    }

    const calls = db.prepare("SELECT source, target FROM edges WHERE type = 'CALLS'").all()
    const imports = db.prepare("SELECT source, target FROM edges WHERE type = 'IMPORTS'").all()

    const pairKey = (a, b) => `${a}\u0000${b}`
    const pairs = new Map()
    for (const edge of calls) {
      const from = moduleOf(edge.source)
      const to = moduleOf(edge.target)
      if (!from || !to || from === to) continue
      if (isTopTest(from) || isTopTest(to)) continue
      const key = pairKey(from, to)
      const prev = pairs.get(key)
      if (prev) prev.count += 1
      else {
        const fromNode = nodes.get(edge.source)
        const toNode = nodes.get(edge.target)
        pairs.set(key, {
          from,
          to,
          count: 1,
          example: { fromFunc: fromNode?.name ?? '', toFunc: toNode?.name ?? '' },
        })
      }
    }

    const importPairs = new Map()
    for (const edge of imports) {
      const from = moduleOf(edge.source)
      const to = moduleOf(edge.target)
      if (!from || !to || from === to) continue
      if (isTopTest(from) || isTopTest(to)) continue
      const key = pairKey(from, to)
      importPairs.set(key, (importPairs.get(key) ?? 0) + 1)
    }

    const modules = [...symbols.entries()].map(([name, count]) => ({ name, symbols: count }))
    const participants = new Set()
    for (const p of pairs.values()) {
      participants.add(p.from)
      participants.add(p.to)
    }
    for (const key of importPairs.keys()) {
      const [from, to] = key.split('\u0000')
      participants.add(from)
      participants.add(to)
    }
    const moduleCount = rows.filter((row) => row.type === 'module').length
    const coverage = {
      files: moduleCount > 0 ? moduleCount : symbols.size,
      modules: participants.size,
      calls: calls.length,
      imports: imports.length,
    }

    return {
      ok: true,
      graph: {
        modules,
        pairs: [...pairs.values()],
        imports: [...importPairs.entries()].map(([key, count]) => {
          const [from, to] = key.split('\u0000')
          return { from, to, count }
        }),
        coverage,
      },
    }
  } catch (error) {
    const message = String(error?.message ?? error)
    const reason = /Cannot find module 'node:sqlite'|node:sqlite/i.test(message)
      ? '这台机器的 Node 不带读图谱的能力（node:sqlite 不可用）'
      : `读结构图谱失败：${message}`
    return { ok: false, reason }
  } finally {
    try {
      db?.close()
    } catch {
      /* 关不掉也不影响返回 */
    }
  }
}
