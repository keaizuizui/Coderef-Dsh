/**
 * Intent record schema, validation, and normalisation.
 *
 * Three tiers, one rule: a record may enter a guard only when it compiles to a
 * decidable predicate. Anything else stays L2 and is served as semantic
 * pre-activation (a skill hint) instead of a hard constraint.
 */

/** @typedef {'L0' | 'L1' | 'L2'} Tier */
/** @typedef {'confirmed' | 'open' | 'retired'} Status */

const TIERS = /** @type {const} */ (['L0', 'L1', 'L2'])
/**
 * Lifecycle. `open` means the decision is still being formed; `proposed` means it
 * is formed but nobody has approved it; only `confirmed` is loaded and enforced by
 * the guards. The distinction matters because a draft must be able to show what it
 * would compile to without ever being enforced.
 */
const STATUSES = /** @type {const} */ (['confirmed', 'proposed', 'open', 'retired'])

/** Statuses whose `compiles_to` is meaningful: a draft previews, a decision enforces. */
const COMPILABLE_STATUSES = ['confirmed', 'proposed']

/** Compilable forms. L0 denies immediately; L1 compiles to an acceptance check. */
const COMPILE_KINDS = /** @type {const} */ (['forbid_paths', 'forbid_imports', 'verified_by'])

/** Dream note ids are `dream-` plus a lowercase alphanumeric suffix. */
const DERIVED_FROM_PATTERN = /^dream-[0-9a-z]+$/i

class IntentError extends Error {
  /** @param {string} id @param {string} message */
  constructor(id, message) {
    super(`intent "${id}": ${message}`)
    this.name = 'IntentError'
    this.intentId = id
  }
}

/**
 * Validate the optional `derived_from` lineage list and normalise it.
 *
 * Lineage exists so a conclusion can be traced back to the dream notes that
 * produced it. The same shape is accepted in both directories, but the two
 * carry different weight:
 *   - `intent/<id>.json` — confirmed assets; lineage feeds `false_memory_check`,
 *     i.e. a later pass can re-read the cited notes and verify the conclusion
 *     still follows from them.
 *   - `intent/.proposals/<id>.json` — drafts; lineage is context for the human
 *     confirming the draft, never a runtime input.
 *
 * A missing value normalises to `[]`. Duplicates are rejected rather than
 * collapsed: duplicated lineage would be counted twice by a review pass, which
 * silently inflates how well-supported a conclusion looks.
 *
 * @param {unknown} value raw `derived_from` value, possibly absent
 * @param {string} id owning intent id, for diagnostics
 * @returns {string[]} normalised list, order preserved
 */
export function validateDerivedFrom(value, id) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new IntentError(id, '"derived_from" must be an array of dream note ids when present')
  }
  /** @type {Set<string>} */
  const seen = new Set()
  /** @type {string[]} */
  const out = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new IntentError(id, '"derived_from" entries must be non-empty strings')
    }
    if (!DERIVED_FROM_PATTERN.test(entry)) {
      throw new IntentError(id, `"derived_from" entry ${JSON.stringify(entry)} must match "dream-<id>"`)
    }
    const key = entry.toLowerCase()
    if (seen.has(key)) {
      throw new IntentError(id, `"derived_from" entry ${JSON.stringify(entry)} is listed twice`)
    }
    seen.add(key)
    out.push(entry)
  }
  return out
}

/**
 * Validate one raw record. Fails loud: a malformed intent must never silently
 * stop guarding, because a silently dropped guard reads as "no violation".
 * @param {unknown} raw
 * @param {string} source file the record came from, for diagnostics
 * @returns {Record<string, any>}
 */
export function validateIntent(raw, source) {
  if (raw === null || typeof raw !== 'object') {
    throw new Error(`intent file ${source}: expected a JSON object`)
  }
  const r = /** @type {Record<string, any>} */ (raw)
  const id = r.id
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error(`intent file ${source}: missing string "id"`)
  }
  if (!TIERS.includes(r.tier)) {
    throw new IntentError(id, `tier must be one of ${TIERS.join(' | ')}, got ${JSON.stringify(r.tier)}`)
  }
  if (!STATUSES.includes(r.status)) {
    throw new IntentError(id, `status must be one of ${STATUSES.join(' | ')}, got ${JSON.stringify(r.status)}`)
  }
  for (const field of ['title', 'statement']) {
    if (typeof r[field] !== 'string' || r[field].trim().length === 0) {
      throw new IntentError(id, `missing string "${field}"`)
    }
  }

  const compiled = r.compiles_to
  if (r.tier === 'L2') {
    // The rule of the whole design: an unformed intent may not become a guard.
    if (compiled !== undefined) {
      throw new IntentError(id, 'tier L2 must not declare compiles_to (L2 never enters a guard)')
    }
    if (typeof r.skill_hint !== 'string' || r.skill_hint.trim().length === 0) {
      throw new IntentError(id, 'tier L2 requires "skill_hint" (semantic pre-activation instead of a guard)')
    }
    if (!Array.isArray(r.open_questions)) {
      throw new IntentError(id, 'tier L2 requires "open_questions" (what still needs deciding)')
    }
  } else {
    if (compiled === null || typeof compiled !== 'object') {
      throw new IntentError(id, `tier ${r.tier} requires "compiles_to"`)
    }
    // Only a confirmed intent may pre-commit to a guard: a draft that already
    // carries compiles_to would let an unconfirmed decision guard real writes.
    if (!COMPILABLE_STATUSES.includes(r.status)) {
      throw new IntentError(id, `"compiles_to" is only allowed on confirmed|proposed intents, got status ${JSON.stringify(r.status)}`)
    }
    if (!COMPILE_KINDS.includes(compiled.kind)) {
      throw new IntentError(id, `compiles_to.kind must be one of ${COMPILE_KINDS.join(' | ')}, got ${JSON.stringify(compiled.kind)}`)
    }
    if (compiled.kind === 'forbid_paths') {
      if (!Array.isArray(compiled.patterns) || compiled.patterns.length === 0) {
        throw new IntentError(id, 'compiles_to.patterns must be a non-empty array of glob strings')
      }
      for (const p of compiled.patterns) {
        if (typeof p !== 'string' || p.length === 0) {
          throw new IntentError(id, 'compiles_to.patterns entries must be non-empty strings')
        }
      }
    }
    if (compiled.kind === 'verified_by' && typeof compiled.check !== 'string') {
      throw new IntentError(id, 'compiles_to.check must be a string describing the acceptance check')
    }
    if (compiled.kind === 'forbid_imports') {
      if (!Array.isArray(compiled.patterns) || compiled.patterns.length === 0) {
        throw new IntentError(id, 'compiles_to.patterns must be a non-empty array of file globs for forbid_imports')
      }
      if (!Array.isArray(compiled.modules) || compiled.modules.length === 0) {
        throw new IntentError(id, 'compiles_to.modules must be a non-empty array of module globs for forbid_imports')
      }
      for (const m of compiled.modules) {
        if (typeof m !== 'string' || m.length === 0) {
          throw new IntentError(id, 'compiles_to.modules entries must be non-empty strings')
        }
      }
    }
  }

  const prov = r.provenance
  if (prov !== null && prov !== undefined) {
    if (typeof prov !== 'object') throw new IntentError(id, '"provenance" must be an object when present')
    if (prov.quote !== undefined && typeof prov.quote !== 'string') {
      throw new IntentError(id, '"provenance.quote" must be a string when present')
    }
  }

  return { ...r, derived_from: validateDerivedFrom(r.derived_from, id), source }
}

/** Tier order used for stable rendering: decisions first, open questions last. */
export function tierRank(tier) {
  return TIERS.indexOf(/** @type {Tier} */ (tier))
}
