/**
 * Compatibility shim for the audit declaration.
 *
 * `auditToolSpec` now lives in `declarations/audit.js` with the other 51 model-facing
 * declarations, so the registry has exactly one directory to scan. This file stays
 * only because tests and other callers still import the old path; it re-exports
 * everything the original file exposed and holds no declaration of its own.
 */
export {
  createAuditToolDefinition,
  auditToolSpec,
  assertAuditResult,
  shape,
} from './declarations/audit.js'
