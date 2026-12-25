/**
 * Dependency-free smoke test: every claim in README.md that can be checked
 * without a running harness is checked here.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createContextMessage } from '../src/context/index.js'
import { createToolObserver } from '../src/observation/observe.js'
import { createTrace, escalationNote, renderTurnChanges } from '../src/observation/trace.js'
import { createChangeGuard, countGuardSignals } from '../src/guards/change.js'
import { createIntentAssetGuard, createIntentGuard } from '../src/guards/index.js'
import { createImportGuard, extractImports } from '../src/guards/imports.js'
import { parsePatch, touchedPaths } from '../src/guards/patch.js'
import { createShellGuard } from '../src/guards/shell.js'
import { createAuditToolDefinition, shape } from '../src/tools/audit.js'
import { compileGuards, digestHash, importRules, pathRules, renderDigest } from '../src/intent/compile.js'
import { globNeedle, globToRegExp, relativeTo, toPosix } from '../src/intent/glob.js'
import { loadIntents } from '../src/intent/load.js'
import { validateIntent } from '../src/intent/schema.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let passed = 0
const check = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

console.log('\n# glob')
check('** crosses directories', () => {
  const re = globToRegExp('**/mcp/**')
  assert.ok(re.test('mcp/server.js'))
  assert.ok(re.test('src/mcp/transport/http.js'))
  assert.ok(!re.test('src/mcpx/a.js'))
})
check('* stays in one segment', () => {
  assert.ok(globToRegExp('*.json').test('a.json'))
  assert.ok(!globToRegExp('*.json').test('sub/a.json'))
})
check('windows paths normalise', () => {
  assert.equal(toPosix('D:\\repo\\a\\b.js'), 'D:/repo/a/b.js')
  assert.equal(relativeTo('D:/repo/src/a.js', 'D:/repo'), 'src/a.js')
})
check('needle extracts the literal fragment', () => {
  assert.equal(globNeedle('**/mcp/**'), 'mcp')
  assert.equal(globNeedle('**/*mcp_server*'), 'mcp_server')
  assert.equal(globNeedle('**/*.json'), '')
})

console.log('\n# schema')
check('L2 may not compile', () => {
  assert.throws(
    () => validateIntent({ id: 'X', tier: 'L2', status: 'open', title: 't', statement: 's', compiles_to: { kind: 'forbid_paths', patterns: ['a'] }, skill_hint: 'h', open_questions: [] }, 'x.json'),
    /L2 must not declare compiles_to/,
  )
})
check('L0 requires compiles_to', () => {
  assert.throws(
    () => validateIntent({ id: 'X', tier: 'L0', status: 'confirmed', title: 't', statement: 's' }, 'x.json'),
    /requires "compiles_to"/,
  )
})
const dupeDir = mkdtempSync(join(tmpdir(), 'coderef-dupe-'))
const dupeRecord = { id: 'L0-9999', tier: 'L0', status: 'confirmed', title: 't', statement: 's', compiles_to: { kind: 'forbid_paths', patterns: ['a'] } }
writeFileSync(join(dupeDir, 'a.json'), JSON.stringify(dupeRecord))
writeFileSync(join(dupeDir, 'b.json'), JSON.stringify(dupeRecord))
const dupeError = await loadIntents(dupeDir).then(() => null, error => error)
check('duplicate ids are refused at load', () => {
  assert.ok(dupeError instanceof Error, '重复 id 必须拒绝加载')
  assert.match(dupeError.message, /declared twice/)
})

console.log('\n# load')
const set = await loadIntents(join(root, 'intent'))
check('loads five records', () => assert.equal(set.records.length, 5))
check('tier ordered L0 -> L2', () => assert.deepEqual(set.records.map(r => r.tier), ['L0', 'L0', 'L1', 'L1', 'L2']))
check('four active, one open', () => {
  assert.equal(set.active.length, 4)
  assert.equal(set.records.filter(r => r.status === 'open').length, 1)
})
const missing = await loadIntents(join(root, 'intent-does-not-exist'))
check('missing directory is reported, not thrown', () => assert.equal(missing.missing, true))

console.log('\n# compile')
const rules = compileGuards(set)
check('two intents compile, one per kind', () => {
  assert.equal(rules.length, 2)
  assert.deepEqual(pathRules(set).map(r => r.intentId), ['L0-0001'])
  assert.deepEqual(importRules(set).map(r => r.intentId), ['L0-0005'])
})
const digest = renderDigest(set)
check('digest carries every id', () => {
  for (const id of ['L0-0001', 'L0-0005', 'L1-0002', 'L1-0003', 'L2-0004']) assert.ok(digest.includes(id), id)
})
check('digest marks L2 as non-binding with its skill', () => {
  assert.ok(digest.includes('未定型，不得当作约束执行'))
  assert.ok(digest.includes('coderef-dream-interaction'))
})
check('digest hash is stable', () => assert.equal(digestHash(digest), digestHash(renderDigest(set))))

console.log('\n# patch parsing')
check('str_replace_editor writes are covered, view is not', () => {
  assert.deepEqual(touchedPaths('str_replace_editor', { command: 'create', path: 'a.js' }), ['a.js'])
  assert.deepEqual(touchedPaths('str_replace_editor', { command: 'str_replace', path: 'a.js' }), ['a.js'])
  assert.deepEqual(touchedPaths('str_replace_editor', { command: 'view', path: 'a.js' }), [])
})
check('parses every header type', () => {
  const p = parsePatch('*** Begin Patch\n*** Add File: a.js\n+x\n*** Update File: b.js\n*** Move to: c.js\n*** Delete File: d.test.js\n*** End Patch')
  assert.deepEqual(p.adds, ['a.js'])
  assert.deepEqual(p.updates, ['b.js'])
  assert.deepEqual(p.moves, ['c.js'])
  assert.deepEqual(p.deletes, ['d.test.js'])
})

console.log('\n# intent guard')
const guard = createIntentGuard({ intentSet: () => set, projectRoot: () => root })
check('blocks a forbidden path', () => {
  const reason = guard({ name: 'write', arguments: { file_path: join(root, 'mcp/server.js') } })
  assert.ok(reason)
  assert.match(reason, /L0-0001/)
  assert.match(reason, /用户原话/)
})
check('blocks a relative forbidden path', () => {
  assert.ok(guard({ name: 'edit', arguments: { file_path: 'src/mcp/transport.js' } }))
})
check('blocks a forbidden path arriving through apply_patch', () => {
  const reason = guard({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Add File: mcp/server.py\n+x\n*** End Patch' } })
  assert.ok(reason)
  assert.match(reason, /L0-0001/)
})
check('allows an ordinary path', () => {
  assert.equal(guard({ name: 'write', arguments: { file_path: join(root, 'src/ok.js') } }), undefined)
})
check('ignores non-mutation tools', () => {
  assert.equal(guard({ name: 'read', arguments: { file_path: join(root, 'mcp/server.js') } }), undefined)
})

const assetGuard = createIntentAssetGuard({ patterns: () => ['intent/**'], allow: () => ['intent/.proposals/**'], projectRoot: () => root })
check('refuses model writes to intent assets', () => {
  const reason = assetGuard({ name: 'write', arguments: { file_path: join(root, 'intent/L0-0001.json') } })
  assert.ok(reason)
  assert.match(reason, /只由人维护/)
})
check('allows unrelated files through the asset guard', () => {
  assert.equal(assetGuard({ name: 'write', arguments: { file_path: join(root, 'src/ok.js') } }), undefined)
})


check('allows the proposals channel through the asset guard', () => {
  assert.equal(assetGuard({ name: 'write', arguments: { file_path: join(root, 'intent/.proposals/L1-0006.json') } }), undefined)
})
check('still refuses confirmed intent files', () => {
  assert.match(assetGuard({ name: 'write', arguments: { file_path: join(root, 'intent/L0-0001.json') } }), /只由人维护/)
})
check('refusal points at the proposals channel', () => {
  const reason = assetGuard({ name: 'write', arguments: { file_path: join(root, 'intent/L0-0001.json') } })
  assert.match(reason, /intent\/\.proposals\//)
})

console.log('\n# path guards are case-insensitive (Windows/macOS semantics)')
// NTFS 与默认 APFS 都不区分大小写：`Intent/` 与 `intent/` 是同一个目录。
// 这些用例锁住"换个大小写就能改写人维护的意图资产"这条绕过。
check('blocks a case-variant asset path', () => {
  for (const p of ['Intent/L0-0005.json', 'INTENT/L0-0005.json', 'InTeNt/L0-0005.json']) {
    assert.match(assetGuard({ name: 'write', arguments: { file_path: join(root, p) } }) ?? '', /只由人维护/, p)
  }
})
check('blocks a case-variant asset path arriving through apply_patch', () => {
  const reason = assetGuard({
    name: 'apply_patch',
    arguments: { input: '*** Begin Patch\n*** Update File: Intent/L0-0005.json\n+x\n*** End Patch' },
  })
  assert.ok(reason)
  assert.match(reason, /只由人维护/)
})
check('still allows the proposals channel regardless of case', () => {
  assert.equal(assetGuard({ name: 'write', arguments: { file_path: join(root, 'Intent/.proposals/L1-0006.json') } }), undefined)
})
check('a case-insensitive match does not spread to unrelated paths', () => {
  for (const p of ['src/intent/L0-0001.json', 'docs/Intent.md', 'src/ok.js']) {
    assert.equal(assetGuard({ name: 'write', arguments: { file_path: join(root, p) } }), undefined, p)
  }
})
check('blocks a case-variant forbidden path through write', () => {
  for (const p of ['MCP/server.js', 'mcp/SERVER.js']) {
    assert.ok(guard({ name: 'write', arguments: { file_path: join(root, p) } }), p)
  }
})
check('keeps an ordinary path allowed', () => {
  assert.equal(guard({ name: 'write', arguments: { file_path: join(root, 'src/Mcp-notes.js') } }), undefined)
})

console.log('\n# shell guard')
const shell = createShellGuard({ intentSet: () => set })
check('denies a redirect into a forbidden path', () => {
  const reason = shell({ name: 'bash', arguments: { command: "echo 'x' > mcp/server.js" } })
  assert.ok(reason)
  assert.match(reason, /L0-0001/)
})
check('denies a case-variant redirect into a forbidden path', () => {
  for (const command of ['printf x > MCP/server.js', "echo x > 'Mcp/server.js'", 'New-Item -Path MCP/a.js']) {
    assert.ok(shell({ name: 'bash', arguments: { command } }), command)
  }
})
check('denies pwsh Out-File into a forbidden path', () => {
  assert.ok(shell({ name: 'pwsh', arguments: { command: 'New-Item -Path mcp/server.js -Value x' } }))
})
check('denies rm of a forbidden path', () => {
  assert.ok(shell({ name: 'bash', arguments: { command: 'rm -rf mcp/' } }))
})
check('allows reading a forbidden name', () => {
  assert.equal(shell({ name: 'bash', arguments: { command: 'grep -r mcp README.md' } }), undefined)
})
check('allows an unrelated mutation', () => {
  assert.equal(shell({ name: 'bash', arguments: { command: 'echo x > src/ok.js' } }), undefined)
})
check('ignores non-shell tools', () => {
  assert.equal(shell({ name: 'write', arguments: { command: 'echo x > mcp/a' } }), undefined)
})
check('denies interpreter inline code writing a forbidden path（-c/-e 也算写动作）', () => {
  for (const command of [
    `python3 -c "open('mcp/server.js','w').write('x')"`,
    `python3 -u -c "import os; os.remove('mcp/server.js')"`,
    `py -c "open('mcp/a.js','a')"`,
    `node -e "require('fs').writeFileSync('mcp/server.js','x')"`,
    `perl -e "unlink 'mcp/server.js'"`,
  ]) {
    assert.ok(shell({ name: 'bash', arguments: { command } }), command)
  }
})
check('interpreter inline code without a forbidden fragment stays allowed', () => {
  assert.equal(shell({ name: 'bash', arguments: { command: `python3 -c "print(1)"` } }), undefined)
  // `-c` 只在解释器后算写动作：tar/awk 之类的 -c 不能误伤。
  assert.equal(shell({ name: 'bash', arguments: { command: 'tar -c notes' } }), undefined)
})
check('interpreter inline code that only reads is allowed even when the fragment appears', () => {
  // 2026-12-25 收窄：只读打印（没有写入迹象）不再被当写动作。
  for (const command of [
    `python3 -c "print('src/mcp/report')"`,
    `python3 -c "print(open('src/mcp/report.py').read())"`,
    `node -e "console.log('mcp')"`,
  ]) {
    assert.equal(shell({ name: 'bash', arguments: { command } }), undefined, command)
  }
})
check('interpreter inline code that writes is still denied after narrowing', () => {
  for (const command of [
    `python3 -c "import shutil; shutil.rmtree('mcp')"`,
    `python3 -c "from pathlib import Path; Path('mcp/x').write_text('x')"`,
    `python3 -c "import os; os.system('rm -rf mcp')"`,
  ]) {
    assert.ok(shell({ name: 'bash', arguments: { command } }), command)
  }
})

console.log('\n# change guard')
const work = mkdtempSync(join(tmpdir(), 'coderef-change-'))
const guarded = join(work, 'service.js')
writeFileSync(guarded, [
  'export function run(x) {',
  '  if (!x) throw new Error("missing")',
  '  try { return x.v } catch (e) { throw e }',
  '}',
].join('\n'), 'utf8')
const change = createChangeGuard({ projectRoot: () => work, mode: 'all' })

check('counts guard signals', () => {
  assert.ok(countGuardSignals('throw a; try { x } catch (e) {}') >= 2)
})
check('denies a rewrite that drops guard clauses', () => {
  const reason = change({ name: 'write', arguments: { file_path: 'service.js', content: 'export function run(x) {\n  return x.v\n}\n' } })
  assert.ok(reason)
  assert.match(reason, /CHANGE-02/)
})
check('allows a rewrite that keeps them', () => {
  const content = [
    'export function run(x) {',
    '  if (!x) throw new Error("missing")',
    '  try { return x.v } catch (e) { throw e }',
    '  // comment added',
    '}',
  ].join('\n')
  assert.equal(change({ name: 'write', arguments: { file_path: 'service.js', content } }), undefined)
})
check('allows writing a brand new file', () => {
  assert.equal(change({ name: 'write', arguments: { file_path: 'brand-new.js', content: 'export const a = 1\n' } }), undefined)
})
check('denies deleting a test file', () => {
  const reason = change({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Delete File: src/a.test.js\n*** End Patch' } })
  assert.ok(reason)
  assert.match(reason, /CHANGE-01/)
})
check('allows deleting a normal file', () => {
  assert.equal(change({ name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Delete File: src/old.js\n*** End Patch' } }), undefined)
})
check('mode off disables it entirely', () => {
  const off = createChangeGuard({ projectRoot: () => work, mode: 'off' })
  assert.equal(off({ name: 'write', arguments: { file_path: 'service.js', content: 'x' } }), undefined)
})

console.log('\n# import guard')
const importGuard = createImportGuard({ intentSet: () => set, projectRoot: () => root })
check('extracts every import form', () => {
  const found = extractImports([
    "import { a } from '@deepseek-ai/dsh-tools'",
    "const x = require('legacy')",
    "await import('dynamic')",
    'import os',
    'from fastapi import FastAPI',
  ].join('\n'))
  for (const spec of ['@deepseek-ai/dsh-tools', 'legacy', 'dynamic', 'os', 'fastapi']) {
    assert.ok(found.includes(spec), spec)
  }
})
check('denies importing the host packages', () => {
  const reason = importGuard({
    name: 'write',
    arguments: { file_path: join(root, 'src/nope.js'), content: "import { x } from '@deepseek-ai/dsh-tools'\n" },
  })
  assert.ok(reason)
  assert.match(reason, /L0-0005/)
})
check('denies the same import arriving through an edit', () => {
  const reason = importGuard({
    name: 'edit',
    arguments: { file_path: join(root, 'src/nope.js'), old_string: 'a', new_string: "const t = require('@deepseek-ai/dsh-llm')" },
  })
  assert.ok(reason)
})
check('denies the same import through apply_patch', () => {
  const reason = importGuard({
    name: 'apply_patch',
    arguments: { input: "*** Begin Patch\n*** Update File: src/nope.js\n+import { x } from '@deepseek-ai/dsh-agent'\n*** End Patch" },
  })
  assert.ok(reason)
})
check('allows a file outside the guarded globs', () => {
  assert.equal(importGuard({
    name: 'write',
    arguments: { file_path: join(root, 'test/nope.mjs'), content: "import { x } from '@deepseek-ai/dsh-tools'\n" },
  }), undefined)
})
check('allows unrelated dependencies', () => {
  assert.equal(importGuard({
    name: 'write',
    arguments: { file_path: join(root, 'src/ok.js'), content: "import { readFile } from 'node:fs'\n" },
  }), undefined)
})
check('denies require.resolve of a host subpath', () => {
  const reason = importGuard({
    name: 'write',
    arguments: { file_path: join(root, 'src/nope.js'), content: "const p = require.resolve('@deepseek-ai/dsh/package.json')\n" },
  })
  assert.ok(reason)
  assert.match(reason, /L0-0005/)
})
check('denies createRequire(...).resolve of a host subpath', () => {
  const reason = importGuard({
    name: 'write',
    arguments: {
      file_path: join(root, 'src/nope.js'),
      content: "import { createRequire } from 'node:module'\nconst r = createRequire(import.meta.url)\nr.resolve('@deepseek-ai/dsh/package.json')\n",
    },
  })
  assert.ok(reason)
  assert.match(reason, /L0-0005/)
})
check('denies import.meta.resolve of a host package', () => {
  const reason = importGuard({
    name: 'write',
    arguments: { file_path: join(root, 'src/nope.js'), content: "import.meta.resolve('@deepseek-ai/dsh')\n" },
  })
  assert.ok(reason)
})
check('the plugin itself obeys the rule (independent scan, not the guard)', () => {
  // 独立实现：刻意不复用 importGuard / extractImports。用被测对象证明被测对象
  // 在原理上发现不了它自己的盲区（P1-05 就是这么漏掉 require.resolve 的）。
  const HOST_REFERENCE = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|\.\s*resolve\s*\(\s*)['"](@deepseek-ai\/[^'"]+)['"]/g
  const stripComments = text => text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])
  const violations = []
  for (const file of walk(join(root, 'src'))) {
    const code = stripComments(readFileSync(file, 'utf8'))
    for (const match of code.matchAll(HOST_REFERENCE)) violations.push(`${file}: ${match[1]}`)
  }
  assert.deepEqual(violations, [], `src/ 不得引用宿主包：${violations.join('; ')}`)
})

console.log('\n# observation trace')
const trace = createTrace()
check('records writes per session and clears on read', () => {
  trace.recordWrite('s1', 'src/a.js')
  trace.recordWrite('s1', 'src/a.js')
  trace.recordWrite('s1', 'src/b.js')
  trace.recordWrite('s2', 'src/other.js')
  const turn = trace.takeTurnChanges('s1')
  assert.equal(turn.total, 3)
  assert.deepEqual(turn.files[0], { path: 'src/a.js', count: 2 })
  assert.equal(trace.takeTurnChanges('s1').total, 0)
  assert.equal(trace.takeTurnChanges('s2').total, 1, 'sessions are isolated')
})
check('counts denials per rule', () => {
  trace.recordDenial('s1', 'L0-0001')
  trace.recordDenial('s1', 'L0-0001')
  assert.equal(trace.denialCount('s1', 'L0-0001'), 2)
  assert.equal(trace.denialCount('s1', 'L0-0005'), 0)
})
check('escalates only from the third refusal', () => {
  assert.equal(escalationNote(0), '')
  assert.equal(escalationNote(1), '')
  assert.match(escalationNote(2), /停止重试/)
})
check('renders a turn-changes line', () => {
  assert.equal(renderTurnChanges({ files: [], total: 0 }), '')
  assert.match(renderTurnChanges({ files: [{ path: 'a.js', count: 2 }], total: 2 }), /a\.js×2/)
})

console.log('\n# tool observer')
const observeTrace = createTrace()
const observe = createToolObserver({ trace: observeTrace, projectRoot: () => root })
let observed = await observe(
  { name: 'write', arguments: { file_path: join(root, 'src/x.js') }, agent: { session: { id: 'obs' } } },
  async () => ({ isError: false, content: [] }),
)
check('records a landed mutation', () => {
  assert.equal(observed.isError, false)
  assert.equal(observeTrace.takeTurnChanges('obs').total, 1)
})
const failedResult = { isError: true, error: {}, content: [] }
const passedThrough = await observe(
  { name: 'write', arguments: { file_path: join(root, 'src/y.js') }, agent: { session: { id: 'obs' } } },
  async () => failedResult,
)
check('ignores a failed mutation', () => assert.equal(observeTrace.takeTurnChanges('obs').total, 0))
check('passes the result through untouched', () => {
  assert.equal(passedThrough, failedResult, 'observer 必须原样返回工具结果')
})

console.log('\n# escalation in a guard')
const busy = createIntentGuard({ intentSet: () => set, projectRoot: () => root, trace: createTrace() })
check('first refusal is plain, third escalates', () => {
  const exec = { name: 'write', arguments: { file_path: join(root, 'mcp/a.js') }, agent: { session: { id: 'esc' } } }
  const first = busy(exec)
  const second = busy(exec)
  const third = busy(exec)
  assert.ok(!first.includes('停止重试'))
  assert.ok(!second.includes('停止重试'))
  assert.match(third, /停止重试/)
  assert.match(third, /已被拒绝 2 次/)
})

console.log('\n# audit tool')
const backendCalls = []
const fakeBackend = {
  available: true,
  call: async (name, args) => {
    backendCalls.push({ name, args })
    return {
      status: 'completed',
      report: '# 报告\n扫描 3 个文件',
      summary: { total_files: 3, total_lines: 10, findings: 0, high: 0, medium: 0, low: 0 },
    }
  },
}
const auditTool = createAuditToolDefinition({ backend: fakeBackend, projectRoot: () => '/default' })
check('tool definition matches the host shape', () => {
  assert.equal(auditTool.name, 'coderef_audit')
  assert.equal(auditTool.parameters.type, 'object')
  assert.equal(auditTool.output.schema.required[0], 'report')
  assert.equal(typeof auditTool.output.render, 'function')
})
const defaultRun = await auditTool.execute({}, {})
check('forwards to the kernel with the project root', () => {
  assert.equal(backendCalls[0].name, 'coderef_audit')
  assert.equal(backendCalls[0].args.project_path, '/default')
  assert.equal(backendCalls[0].args.background, false)
  assert.match(defaultRun.report, /3 个文件/)
  assert.doesNotMatch(defaultRun.report, /# 报告/, '默认摘要不返回报告正文')
})
const explicitRun = await auditTool.execute({ path: '/elsewhere' }, {})
check('honours an explicit path', () => assert.equal(backendCalls[1].args.project_path, '/elsewhere'))
check('renders the report as one text block', () => {
  assert.equal(auditTool.output.render({}, defaultRun)[0].type, 'text')
})

console.log('\n# audit response shaping')
check('default summary does not dump the plain report body', () => {
  const text = shape({ status: 'completed', report: '# r', summary: { findings: 0 } })
  assert.doesNotMatch(text, /# r/)
  assert.match(text, /报告正文与 findings 明细未载入上下文/)
})
check('surfaces a spilled payload by path instead of truncating it', () => {
  const text = shape({ status: 'completed', file_path: '/tmp/result.json', chars: 13268 })
  assert.match(text, /13268/)
  assert.match(text, /\/tmp\/result\.json/)
  assert.match(text, /不要凭记忆复述/)
})
check('reports a kernel error honestly', () => assert.match(shape({ error: 'boom' }), /审计失败：boom/))
check('handles a missing response', () => assert.equal(shape(null), '审计未返回结果。'))

console.log('\n# context message')
check('produces an immutable attributed user message', () => {
  const msg = createContextMessage('hello')
  assert.equal(msg.role, 'user')
  assert.equal(msg.source.kind, 'coderef-intent')
  assert.ok(msg.id)
  assert.ok(Object.isFrozen(msg))
})

console.log(`\n${passed} checks passed\n`)
