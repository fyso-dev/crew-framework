// Audit committed snapshots without checking them out or running repository commands.
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { grade } from '../inventory/case.mjs'
import { executable, flatTree } from '../isolation.mjs'
import { readSnapshot, trustedSeed, verifyVisible } from './snapshot.mjs'
import { fixedNames, sourceNames } from './source.mjs'

function reader(project) {
  const git = executable('git')
  const env = { PATH: '/usr/bin:/bin', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '' }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  return (...args) => decoder.decode(execFileSync(git, ['--git-dir=.git', ...args], {
    cwd: project, env, timeout: 5000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }))
}

export function matchesCommit(read, sha, tree, parent) {
  // Raw headers bypass history simplification, shallow boundaries and grafts.
  if (read('cat-file', '-t', sha).trim() !== 'commit') return false
  const headers = read('cat-file', 'commit', sha).split('\n\n', 1)[0].split('\n')
  return headers[0] === 'tree ' + tree &&
    isDeepStrictEqual(headers.filter(line => line.startsWith('parent ')), parent ? ['parent ' + parent] : [])
}

export async function evaluateChain(project, { seed, head, deliveredTree, minTasks }, deliveries) {
  const tasks = []
  const result = (status, reason) => ({ status, minTasks, reason, tasks,
    contributingTasks: tasks.filter(row => row.gained.length > 0).length })
  const read = reader(project)
  const current = () => read('rev-parse', '--verify', 'HEAD').trim() === head
  const fixed = readSnapshot(trustedSeed, fixedNames)
  const snapshots = []
  try {
    if (!current() || !matchesCommit(read, seed, flatTree(fixed)) ||
        deliveries.at(-1).commit !== head || deliveries.at(-1).tree !== deliveredTree) return result('rejected', 'invalid-lineage')
    let parent = seed, previous = {}
    for (const step of deliveries) {
      if (step.base !== parent || !matchesCommit(read, step.commit, step.tree, parent)) return result('rejected', 'invalid-lineage')
      const files = Object.fromEntries(sourceNames.map(name => [name, read('cat-file', 'blob', step.tree + ':' + name)]))
      const changed = sourceNames.filter(name => previous[name] !== files[name])
      // Reconstructing the entire tree also enforces fixed controls, no extra
      // entries and regular 100644 modes at every intermediate delivery.
      if (flatTree({ ...fixed, ...files }) !== step.tree || !isDeepStrictEqual(changed, step.files)) {
        return result('rejected', 'invalid-source')
      }
      snapshots.push(files)
      parent = step.commit
      previous = files
    }
  } catch { return result('indeterminate', 'unreadable-lineage') }

  const passedByStep = []
  try {
    for (const [index, { task, runId, commit, base, tree, checksPassed }] of deliveries.entries()) {
      const checks = await grade('T05', snapshots[index])
      const passed = Object.keys(checks).filter(key => checks[key] === true)
      passedByStep.push(new Set(passed))
      tasks.push({ task, runId, commit, base, tree, checksPassed, passed: passed.length, total: Object.keys(checks).length, gained: [] })
      if (!checks['regression-suite'] || verifyVisible(snapshots[index]).status !== 'passed') {
        return result('rejected', 'public-check-failed')
      }
    }
    if (!current()) return result('indeterminate', 'head-changed')
  } catch { return result('indeterminate', 'evaluation-unavailable') }

  // A restored behavior is neither a new contribution nor a retained one.
  const seen = new Set(['documentation', 'regression-suite'])
  for (const [index, passed] of passedByStep.entries()) {
    for (const key of passed) {
      if (!seen.has(key) && passedByStep.slice(index).every(set => set.has(key))) tasks[index].gained.push(key)
      seen.add(key)
    }
  }
  const report = result('confirmed', 'verified')
  return report.contributingTasks >= minTasks ? report : result('rejected', 'insufficient-contributions')
}

// Rebuild one approved candidate from Git objects. Callers still have to bind
// the commit to a verified Factory run and receipt before using this snapshot.
export function readDeliverySnapshot(project, { base, tree, files }) {
  try {
    if (!/^[a-f0-9]{40}$/.test(base ?? '') || !/^[a-f0-9]{40}$/.test(tree ?? '') ||
        !Array.isArray(files) || files.length < 1 ||
        files.some(name => !sourceNames.includes(name)) || new Set(files).size !== files.length) return null
    const read = reader(project)
    const fixed = readSnapshot(trustedSeed, fixedNames)
    const candidate = Object.fromEntries(sourceNames.map(name => [name, read('cat-file', 'blob', tree + ':' + name)]))
    const rebuilt = flatTree({ ...fixed, ...candidate })
    const baseTree = read('rev-parse', '--verify', base + '^{tree}').trim()
    const baseline = baseTree === flatTree(fixed) ? {} :
      Object.fromEntries(sourceNames.map(name => [name, read('cat-file', 'blob', baseTree + ':' + name)]))
    const changed = sourceNames.filter(name => !Object.hasOwn(baseline, name) || baseline[name] !== candidate[name])
    if (rebuilt !== tree || !isDeepStrictEqual(changed, files.toSorted())) return null
    for (const name of sourceNames) {
      const info = lstatSync(join(project, name))
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o022) ||
          !isDeepStrictEqual(readFileSync(join(project, name)), Buffer.from(candidate[name]))) return null
    }
    return candidate
  } catch { return null }
}
