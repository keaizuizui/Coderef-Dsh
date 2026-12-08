/**
 * Dream, read side.
 *
 * The kernel owns everything about *making* a dream: selection, proposal,
 * verification, notes, the six sections. Rewriting that here would create a
 * second source of truth for what a dream is, which is the one thing this
 * component must not do.
 *
 * So the plugin only reads the rendered slice. Absent a dream it says nothing —
 * an empty `DREAM.md` is a fact ("the kernel has not dreamt here yet"), not a
 * prompt to improvise one.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Where the kernel renders its slice, relative to the governed project. */
export const DREAM_MD = join('.coderef', 'dream', 'DREAM.md')

/**
 * @param {string} projectRoot
 * @returns {Promise<string>} the rendered dream, or '' when there is none
 */
export async function readDream(projectRoot) {
  try {
    const text = await readFile(join(projectRoot, DREAM_MD), 'utf8')
    return text.trim().length > 0 ? text.trim() : ''
  } catch {
    return ''
  }
}
