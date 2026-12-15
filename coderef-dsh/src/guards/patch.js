/**
 * Patch and mutation-target parsing.
 *
 * Every guard needs the same two facts: *which* paths a call writes, and which
 * ones it removes. Keeping that in one place means a new mutation tool is one
 * entry here, not a hunt through every guard.
 */

/** Tools whose arguments name a single path directly. */
const SINGLE_PATH = new Set(['write', 'edit'])

/**
 * @typedef {object} PatchPaths
 * @property {string[]} adds
 * @property {string[]} updates
 * @property {string[]} deletes
 * @property {string[]} moves destination paths (`*** Move to:`)
 * @property {string[]} movesFrom source paths (the `*** Update File:` a Move belongs to)
 */

/**
 * Parse one `apply_patch` body into its path groups.
 *
 * `Move to` is a rename: the source stops existing and the destination starts.
 * The source used to be dropped entirely, so a patch could move a file (or a
 * test) around and every path rule only ever saw the destination.
 *
 * @param {unknown} input
 * @returns {PatchPaths}
 */
export function parsePatch(input) {
  const empty = { adds: [], updates: [], deletes: [], moves: [], movesFrom: [] }
  if (typeof input !== 'string') return empty
  const lines = input.split(/\r?\n/)
  let lastUpdate = ''
  for (const line of lines) {
    const m = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
    if (!m) continue
    const path = m[2].trim()
    if (path.length === 0) continue
    if (m[1] === 'Add File') empty.adds.push(path)
    else if (m[1] === 'Update File') {
      lastUpdate = path
      empty.updates.push(path)
    } else if (m[1] === 'Delete File') empty.deletes.push(path)
    else {
      empty.moves.push(path)
      empty.movesFrom.push(lastUpdate)
    }
  }
  return empty
}

/**
 * Rename pairs of a patch (`{ from, to }`); `from` may be empty for a
 * malformed `Move to` without a preceding `Update File`.
 *
 * @param {any} args
 * @returns {Array<{ from: string, to: string }>}
 */
export function movePairs(args) {
  if (args === null || typeof args !== 'object') return []
  const p = parsePatch(args.input)
  return p.moves.map((to, index) => ({ from: p.movesFrom[index] ?? '', to }))
}

/**
 * Every path a call may write or create.
 * @param {string} toolName
 * @param {any} args
 * @returns {string[]}
 */
export function touchedPaths(toolName, args) {
  if (args === null || typeof args !== 'object') return []
  if (SINGLE_PATH.has(toolName)) {
    return typeof args.file_path === 'string' ? [args.file_path] : []
  }
  if (toolName === 'apply_patch') {
    const p = parsePatch(args.input)
    // 两端都要：Move 的源被移走、目标被写入，只看一端就有一条路绕过路径规则。
    return [...new Set([...p.adds, ...p.updates, ...p.deletes, ...p.moves, ...p.movesFrom].filter(Boolean))]
  }
  if (toolName === 'str_replace_editor') {
    // `view` is read-only; every other command writes.
    if (args.command === 'view') return []
    return typeof args.path === 'string' ? [args.path] : []
  }
  return []
}

/**
 * Paths a call removes.
 * @param {string} toolName
 * @param {any} args
 * @returns {string[]}
 */
export function removedPaths(toolName, args) {
  if (args === null || typeof args !== 'object') return []
  if (toolName === 'apply_patch') return parsePatch(args.input).deletes
  return []
}

/** Shell tools whose arguments carry a command line. */
const SHELL_TOOLS = new Set(['bash', 'pwsh'])

/**
 * The command text of a shell tool call, if any.
 * @param {string} toolName
 * @param {any} args
 * @returns {string | undefined}
 */
export function shellCommand(toolName, args) {
  if (!SHELL_TOOLS.has(toolName) || args === null || typeof args !== 'object') return undefined
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof args[key] === 'string' && args[key].length > 0) return args[key]
  }
  return undefined
}

export { SHELL_TOOLS }
