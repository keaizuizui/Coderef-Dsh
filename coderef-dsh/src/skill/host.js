/**
 * Reading host services without throwing.
 *
 * A Cordis context throws on `ctx.userQuestions` when the service was never
 * injected: "cannot get property without inject". This layer must be able to
 * ask "is the question channel there?" and get "no" — a missing service is a
 * fact to degrade on, not an exception to propagate into a tool call.
 *
 * So every host service is read through one reader that tries the least
 * invasive route first and never throws.
 */

/**
 * Read a service from a host context, or `undefined` when it is absent.
 *
 * @param {any} ctx host context
 * @param {string} name service name
 * @returns {any} the service, or undefined
 */
export function readService(ctx, name) {
  if (ctx === null || ctx === undefined) return undefined
  // `ctx.reflect.get(name, false)` is the unchecked read: it returns undefined
  // for a service nobody provided, without the inject requirement.
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const found = ctx.reflect.get(name, false)
      if (found !== undefined) return found
    }
  } catch {
    // fall through to the other routes
  }
  try {
    if (typeof ctx.get === 'function') {
      const found = ctx.get(name)
      if (found !== undefined) return found
    }
  } catch {
    // fall through to the direct property read
  }
  try {
    const found = ctx[name]
    return found === undefined ? undefined : found
  } catch {
    return undefined
  }
}

/**
 * Whether a function-valued service is present and callable.
 *
 * @param {any} ctx host context
 * @param {string} name service name
 * @param {string} method method that must exist on it
 * @returns {boolean}
 */
export function hasMethod(ctx, name, method) {
  const service = readService(ctx, name)
  return service !== null && service !== undefined && typeof service[method] === 'function'
}
