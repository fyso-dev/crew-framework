// One stderr line for a failure Crew deliberately survives, once per scope and error
// code (or name) per process, so a polling loop cannot flood the log.
// ENOENT, ENOTDIR and AbortError stay silent: a missing file or a shutdown is a
// normal state here. Scopes are fixed text: never paths, tickets or request data.
import {bounded} from './redact.mjs'

const seen = new Set()
const limit = 200
const normal = new Set(['ENOENT', 'ENOTDIR', 'ABORT_ERR', 'AbortError'])

export function logOnce(scope, error) {
  try {
    const code = error?.code, name = error?.name
    if (normal.has(code) || normal.has(name)) return
    const key = `${scope}\n${code ?? name ?? typeof error}`
    if (seen.has(key)) return
    if (seen.size >= limit) seen.delete(seen.values().next().value)
    seen.add(key)
    // A parser message can quote the file it was reading.
    const detail = name === 'SyntaxError' ? 'invalid JSON'
      : bounded(String(code ?? String(error?.message ?? error).split('\n', 1)[0]).slice(0, 4000), 200).replaceAll('\n', ' ')
    console.error(`Crew: ${scope}: ${detail}`)
  } catch { /* Reporting a tolerated failure must never become one. */ }
}

/** Handler for .catch(): reports the failure and returns the given value. */
export const fallback = (scope, value) => error => { logOnce(scope, error); return value }
