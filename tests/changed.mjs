import { execFileSync, spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { planTests } from './test-plan.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const suites = ['framework', 'factory']

function parseArgs(args) {
  const options = { base: 'origin/main', list: false }
  const seen = new Set()
  while (args.length) {
    const flag = args.shift()
    if (seen.has(flag)) throw new Error(`Repeated option ${flag}`)
    seen.add(flag)
    if (flag === '--list') {
      options.list = true
      continue
    }
    if (flag !== '--base' && flag !== '--suite') throw new Error(`Unknown option ${flag}`)
    const value = args.shift()
    if (!value || value.startsWith('-')) throw new Error(`Expected a value for ${flag}`)
    if (flag === '--suite' && !suites.includes(value)) throw new Error(`Unknown suite ${value}`)
    options[flag.slice(2)] = value
  }
  return options
}

function git(...args) {
  return execFileSync('git', args, {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function nulFields(output) {
  if (output.length === 0) return []
  if (output.at(-1) !== 0) throw new Error('Git returned incomplete path data')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output).slice(0, -1).split('\0')
}

function collectChanges(base) {
  const changes = new Set()
  let reason
  let step = `could not resolve base ${JSON.stringify(base)}`
  try {
    const baseCommit = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).toString().trim()
    step = `could not find a merge base with ${JSON.stringify(base)}`
    const mergeBase = git('merge-base', 'HEAD', baseCommit).toString().trim()

    step = 'could not read Git changes'
    const diffArgs = ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=none']
    for (const range of [[mergeBase, 'HEAD'], ['--cached', 'HEAD'], []]) {
      const fields = nulFields(git(...diffArgs, ...range, '--'))
      for (let index = 0; index < fields.length; index += 2) {
        const record = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([AMDUTX])$/.exec(fields[index])
        const path = fields[index + 1]
        if (!record || !path) throw new Error('Unrecognized Git diff record')
        changes.add(path)
        const [, oldMode, newMode, status] = record
        const regularModes = ['000000', '100644', '100755']
        if (status === 'D') reason ??= `deleted path ${JSON.stringify(path)}`
        if (status === 'U' || status === 'X' || !regularModes.includes(oldMode) || !regularModes.includes(newMode)) {
          reason ??= `unsafe file type or status for ${JSON.stringify(path)}`
        }
      }
    }

    for (const path of nulFields(git('ls-files', '--others', '--exclude-standard', '-z'))) {
      changes.add(path)
    }
    if (!reason) {
      step = 'could not inspect a changed path'
      for (const path of changes) {
        if (!lstatSync(join(root, path)).isFile()) {
          reason = `unsafe file type for ${JSON.stringify(path)}`
          break
        }
      }
    }
    if (changes.size === 0) reason = 'no changes detected'
  } catch {
    reason = step
  }
  return { changes: [...changes].sort(), reason }
}

function runSuite(suite, plan) {
  const { full, files, reasons } = plan
  const summary = full ? 'full suite' : `${files.length} selected test files`
  console.log(`${suite}: ${summary} (${reasons.join('; ')})`)
  const result = full
    ? spawnSync('npm', ['run', `test:${suite}`], { cwd: root, stdio: 'inherit' })
    : spawnSync(process.execPath, [
        '--test', '--test-concurrency=4', '--',
        ...files.map(path => `./${suite === 'factory' ? path.slice('factory/'.length) : path}`),
      ], { cwd: suite === 'factory' ? join(root, 'factory') : root, stdio: 'inherit' })
  if (result.error) console.error(result.error.message)
  if (result.signal) console.error(`${suite} tests terminated by ${result.signal}`)
  return result.status ?? 1
}

function main(args) {
  let options
  try {
    options = parseArgs(args)
  } catch (error) {
    console.error(error.message)
    console.error('Usage: node tests/changed.mjs [--base <ref>] [--suite framework|factory] [--list]')
    return 2
  }
  const { base, list, suite } = options
  const { changes, reason } = collectChanges(base)
  const selected = suite ? [suite] : suites
  const plan = planTests({ changes, reason })
  if (list) {
    console.log(JSON.stringify({ base, changes, ...Object.fromEntries(selected.map(name => [name, plan[name]])) }, null, 2))
    return 0
  }
  let exitCode = 0
  for (const name of selected) {
    const status = runSuite(name, plan[name])
    if (exitCode === 0) exitCode = status
  }
  return exitCode
}

process.exitCode = main(process.argv.slice(2))
