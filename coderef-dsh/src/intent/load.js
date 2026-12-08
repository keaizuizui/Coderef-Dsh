/**
 * Load intent records from a directory of JSON files.
 *
 * The directory is the unit of governance: it belongs to the project being
 * governed, not to this plugin. A missing directory is reported, never
 * swallowed — a governance layer that silently governs nothing is worse than
 * one that is absent.
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { tierRank, validateIntent } from './schema.js'

/**
 * @typedef {object} IntentSet
 * @property {string} dir
 * @property {boolean} missing directory did not exist
 * @property {Record<string, any>[]} records validated records, tier-ordered
 * @property {Record<string, any>[]} active records with status `confirmed`
 * @property {Map<string, Record<string, any>>} byId
 * @property {number} proposals drafts awaiting human confirmation
 */

/**
 * @param {string} dir
 * @returns {Promise<IntentSet>}
 */
/**
 * Drafts live beside the assets so a model can propose without being able to
 * decide. Counting them is enough: an unconfirmed draft must never read as a
 * constraint, but the human should know one is waiting.
 * @param {string} dir
 * @returns {Promise<number>}
 */
async function countProposals(dir) {
  try {
    const entries = await readdir(join(dir, '.proposals'))
    return entries.filter(name => name.endsWith('.json')).length
  } catch {
    return 0
  }
}

export async function loadIntents(dir) {
  /** @type {string[]} */
  let entries
  try {
    entries = await readdir(dir)
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      return { dir, missing: true, records: [], active: [], byId: new Map(), proposals: 0 }
    }
    throw error
  }

  const files = entries.filter(name => name.endsWith('.json')).sort()
  /** @type {Record<string, any>[]} */
  const records = []
  const byId = new Map()

  for (const file of files) {
    const source = join(dir, file)
    const text = await readFile(source, 'utf8')
    /** @type {unknown} */
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`intent file ${source}: invalid JSON (${/** @type {Error} */ (error).message})`)
    }
    const record = validateIntent(parsed, source)
    if (byId.has(record.id)) {
      throw new Error(`intent "${record.id}" is declared twice: ${byId.get(record.id).source} and ${source}`)
    }
    byId.set(record.id, record)
    records.push(record)
  }

  records.sort((a, b) => tierRank(a.tier) - tierRank(b.tier) || String(a.id).localeCompare(String(b.id)))
  const active = records.filter(r => r.status === 'confirmed')
  return { dir, missing: false, records, active, byId, proposals: await countProposals(dir) }
}
