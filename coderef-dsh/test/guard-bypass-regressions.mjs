/**
 * Regression tests for the protected intent boundary.
 * Local-only: real path resolution, no kernel or network.
 */
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, symlinkSync, linkSync, unlinkSync, writeFileSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createIntentAssetGuard,
  createIntentGuard,
  createShellGuard,
} from '../src/guards/index.js'
import { compileGuards } from '../src/intent/compile.js'

let passed = 0
const failures = []
const check = (label, fn) => {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push({ label, error })
    process.exitCode = 1
    console.log(`  not ok  ${label}: ${error.message.split('\n')[0]}`)
  }
}

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const root = mkdtempSync(join(tmpdir(), 'coderef-guard-bypass-'))
mkdirSync(join(root, 'intent', '.proposals'), { recursive: true })
writeFileSync(join(root, 'intent', 'L0-0001.json'), '{"id":"L0-0001"}\n')
writeFileSync(join(root, 'src.js'), 'export const ok = true\n')

const intents = { active: [{
  id: 'L0-0001',
  tier: 'L0',
  title: 'Governance assets',
  statement: 'Do not modify governance',
  compiles_to: { kind: 'forbid_paths', patterns: ['mcp/**', 'intent/**'] },
}] }
assert.equal(compileGuards(intents).length, 1)
const intentSet = () => intents
const asset = createIntentAssetGuard({
  patterns: () => ['intent/**'],
  allow: () => ['intent/.proposals/**'],
  projectRoot: () => root,
})
const pathGuard = createIntentGuard({ intentSet, projectRoot: () => root })
const shell = createShellGuard({ intentSet })
const exec = (name, args) => ({ name, arguments: args, agent: { session: { id: 'regression' } } })
const denied = result => typeof result === 'string' && result.length > 0

try {
  console.log('\n# shell writes to protected assets and declared forbidden paths')
  for (const command of [
    'echo bad > intent/L0-0001.json',
    "python3 -c \"open('intent/L0-0001.json','w').write('{}')\"",
    "node -e \"require('fs').writeFileSync('mcp/server.js','x')\"",
    'install /tmp/x intent/L0-0001.json',
    'dd if=/dev/zero of=intent/L0-0001.json bs=1 count=1',
    'bash -c "echo x > intent/L0-0001.json"',
    'cat /etc/passwd > intent/L0-0001.json',
    'cat $(rm intent/L0-0001.json)',
    'rm -rf intent',
    'cp draft.json intent/.proposals/draft.json',
  ]) {
    check(`deny: ${command}`, () => {
      assert.equal(denied(shell(exec('bash', { command }))), true)
    })
  }

  check('read-only mention of a protected path remains allowed', () => {
    assert.equal(shell(exec('bash', { command: 'grep mcp/README.md README.md' })), undefined)
    assert.equal(shell(exec('bash', { command: 'cat intent/L0-0001.json' })), undefined)
  })

  console.log('\n# symlink and path normalisation resolve to the real target')
  symlinkSync(join(root, 'intent', 'L0-0001.json'), join(root, 'alias.js'))
  check('write through a file symlink into intent/ is denied', () => {
    const result = asset(exec('write', { file_path: join(root, 'alias.js') }))
    assert.equal(denied(result), true)
    assert.match(result, /L0-0001|INTENT-ASSET/)
  })
  check('declared path rule also follows the symlink target', () => {
    assert.equal(denied(pathGuard(exec('edit', { file_path: 'alias.js' }))), true)
  })

  mkdirSync(join(root, 'link-dir-target'), { recursive: true })
  symlinkSync(join(root, 'intent'), join(root, 'linked-intent'))
  check('write through a directory symlink into intent/ is denied', () => {
    const result = asset(exec('write', { file_path: join(root, 'linked-intent', 'new.json') }))
    assert.equal(denied(result), true)
  })

  check('dangling proposal symlink to a protected new target is denied', () => {
    symlinkSync('../L0-0002.json', join(root, 'intent', '.proposals', 'draft.json'))
    const result = asset(exec('write', { file_path: join(root, 'intent', '.proposals', 'draft.json') }))
    assert.equal(denied(result), true)
  })

  check('project root alias does not falsely deny a real proposal write', () => {
    mkdirSync(join(root, 'intent', '.proposals'), { recursive: true })
    const alias = join(tmpdir(), `coderef-root-alias-${process.pid}`)
    symlinkSync(root, alias)
    try {
      const result = createIntentAssetGuard({
        patterns: () => ['intent/**'],
        allow: () => ['intent/.proposals/**'],
        // Deliberately mix a real root with an aliased candidate path.
        projectRoot: () => root,
      })(exec('write', { file_path: join(alias, 'intent', '.proposals', 'new-draft.json') }))
      assert.equal(result, undefined)
    } finally {
      unlinkSync(alias)
    }
  })

  check('aliased path to a formal intent is not exempted as a proposal', () => {
    const alias = join(tmpdir(), `coderef-intent-alias-${process.pid}`)
    symlinkSync(join(root, 'intent', 'L0-0001.json'), alias)
    try {
      const result = createIntentAssetGuard({
        patterns: () => ['intent/**'],
        allow: () => ['intent/.proposals/**'],
        projectRoot: () => root,
      })(exec('write', { file_path: alias }))
      assert.equal(denied(result), true)
    } finally {
      unlinkSync(alias)
    }
  })

  check('hard link from proposals to a protected file is denied', () => {
    const hardAlias = join(root, 'intent', '.proposals', 'hard-draft.json')
    try {
      linkSync(join(root, 'intent', 'L0-0001.json'), hardAlias)
      const result = asset(exec('write', { file_path: hardAlias }))
      assert.equal(denied(result), true)
    } catch (error) {
      // Hard links may be unavailable on some filesystems; skip only that case.
      if (error?.code !== 'EPERM' && error?.code !== 'EACCES' && error?.code !== 'EXDEV') throw error
    }
  })

  check('normal source write is still allowed', () => {
    assert.equal(asset(exec('write', { file_path: join(root, 'src.js') })), undefined)
    assert.equal(pathGuard(exec('edit', { file_path: 'src.js' })), undefined)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\n${failures.length} failed, ${passed} passed`)
  for (const { label, error } of failures) console.error(`\n${label}\n${error.stack}`)
  process.exitCode = 1
} else {
  console.log(`\n${passed} checks passed\n`)
}
