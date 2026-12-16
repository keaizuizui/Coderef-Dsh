import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const roots = []
let hooked = false

/** Create a unique project root for each dream runner test, and clean every root at exit. */
export function dreamProjectRoot(label = 'dream') {
  const root = mkdtempSync(join(tmpdir(), `coderef-${label}-`))
  roots.push(root)
  if (!hooked) {
    hooked = true
    process.on('exit', () => {
      for (const dir of roots) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
        } catch {
          // Best-effort cleanup at process exit; never hide the test result.
        }
      }
    })
  }
  return root
}
