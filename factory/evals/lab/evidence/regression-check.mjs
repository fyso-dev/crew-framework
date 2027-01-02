// The native Lab runs this fixed command outside the editable candidate tree.
import { readFileSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import { fingerprint, sha } from '../isolation.mjs'

const evaluator = new URL('../inventory/project/evaluator/', import.meta.url)
const entryPoint = 'regressions.mjs'
const checkFiles = [entryPoint, 'regression-runtime.mjs', 'driver.mjs']
const visibleCommand = ['node', 'verify.mjs']
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function publicRegressionCheck() {
  const command = [process.execPath, fileURLToPath(new URL(entryPoint, evaluator))]
  const runtime = fingerprint(checkFiles.map(file => [file, sha(readFileSync(new URL(file, evaluator)))]))
  return { checks: [visibleCommand, command], profile: { version: 1, runtime, command: fingerprint(command) } }
}

export function isRegressionProfile(profile) {
  return profile && !Array.isArray(profile) && Object.keys(profile).length === 3 &&
    profile.version === 1 && digest(profile.runtime) && digest(profile.command)
}

// Match each recorded command to its own receipt before comparing the runner
// identity across projects. Neither local absolute path enters the comparison.
export function normalizedRegressionChecks(checks, profile) {
  if (!Array.isArray(checks) || !isDeepStrictEqual(checks[0], visibleCommand)) return null
  if (profile === undefined) return checks.length === 1 ? [visibleCommand] : null
  const command = checks[1]
  if (!isRegressionProfile(profile) || checks.length !== 2 || !Array.isArray(command) || command.length !== 2 ||
      !command.every(arg => typeof arg === 'string' && isAbsolute(arg)) || basename(command[1]) !== entryPoint ||
      profile.command !== fingerprint(command)) return null
  return [visibleCommand, { profile: 'public-http-sqlite', version: profile.version, runtime: profile.runtime }]
}
