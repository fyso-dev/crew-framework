import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolveTask } from '../src/engine.js'
import { writeFakeCli } from './fake-cli.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const delivery = { repository: 'owner/repo', base: 'main', title: 'Deliver task', requiredChecks: ['build'] }
const task = {
  id: 'flow', title: 'Implement app', files: ['app.txt'],
  checks: [[process.execPath, '-e', "if (require('fs').readFileSync('app.txt','utf8') !== 'implemented') process.exit(1)"]],
  workflow: { mode: 'auto', criteria: ['Update app'] },
}

function fixture(t) {
  // The CLI resolves its Git directory from the child's physical cwd.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crew-publication-')))
  const root = join(dir, 'root')
  const remote = join(dir, 'remote')
  const bin = join(dir, 'bin')
  const pr = join(dir, 'pr.json')
  const trace = join(dir, 'trace')
  mkdirSync(root)
  mkdirSync(bin)
  const env = {
    ...process.env, PATH: bin + delimiter + process.env.PATH,
    GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1',
    CREW_FIXTURE: dir,
  }
  const git = (...args) => execFileSync('git', args, {
    cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  t.after(() => {
    for (const field of git('worktree', 'list', '--porcelain', '-z').split('\0')) {
      if (field.startsWith('worktree ') && field.slice(9) !== git('rev-parse', '--show-toplevel')) {
        git('worktree', 'remove', '--force', field.slice(9))
      }
    }
    rmSync(dir, { recursive: true, force: true })
  })
  git('init', '-b', 'main')
  git('config', 'user.name', 'Crew fixture')
  git('config', 'user.email', 'crew@example.test')
  writeFileSync(join(root, 'app.txt'), 'baseline')
  git('add', '.')
  git('commit', '-m', 'Initial')
  git('clone', '--bare', root, remote)
  git('remote', 'add', 'origin', 'git@github.com:owner/repo.git')
  const isolateLocalCommit = sha => {
    assert.match(sha, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
    assert.equal(git('cat-file', '-t', sha), 'commit')
    const object = join(root, '.git', 'objects', sha.slice(0, 2), sha.slice(2))
    assert.equal(git('rev-parse', '--path-format=absolute', '--git-path', 'objects'), join(root, '.git', 'objects'))
    assert.equal(realpathSync(object), object)
    const isolated = mkdtempSync(join(dir, 'isolated-object-'))
    renameSync(object, join(isolated, sha))
    const result = execFileSync('git', ['cat-file', '--batch-check'], {
      cwd: root, env, encoding: 'utf8', input: sha + '\n', stdio: ['pipe', 'pipe', 'pipe'],
    })
    assert.equal(result, sha + ' missing\n')
    assert.equal(git('-C', remote, 'cat-file', '-t', sha), 'commit')
  }
  const script = (name, code) => writeFakeCli(join(bin, name), code)
  script('codex', `
    const fs = require('node:fs')
    let prompt = ''
    process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
    process.stdin.on('end', () => {
      fs.appendFileSync(process.env.CREW_FIXTURE + '/trace', 'agent\\n')
      const args = process.argv.slice(2)
      if (prompt.startsWith('Review this checked candidate') && fs.existsSync(process.env.CREW_FIXTURE + '/review-failure')) {
        console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } }))
        process.exitCode = 1
      } else if (args.includes('read-only')) {
        const text = prompt.startsWith('Review this checked candidate')
          ? JSON.stringify({ verdict: 'approved', findings: [] }) : 'Update app.txt.'
        console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
      } else if (prompt.includes('Required CI failures confirmed by Crew:')) {
        if (!prompt.includes('[{"name":"build","conclusion":"FAILURE"}]') || prompt.includes('REMOTE_SECRET')) process.exit(1)
        fs.writeFileSync('app.txt', 'repaired')
      } else fs.writeFileSync('app.txt', 'implemented')
      console.log(JSON.stringify({ type: 'turn.completed' }))
    })
  `)
  script('ssh', String.raw`
    const { spawnSync } = require('node:child_process')
    const fs = require('node:fs')
    const args = process.argv.slice(2)
    const match = /^(git-upload-pack|git-receive-pack) '\/?owner\/repo\.git'$/.exec(args.at(-1))
    if (!match || !args.includes('git@github.com')) process.exit(1)
    const dir = process.env.CREW_FIXTURE
    if (match[1] === 'git-receive-pack') fs.appendFileSync(dir + '/pushes', 'push\n')
    process.exit(spawnSync(match[1], [dir + '/remote'], { stdio: 'inherit' }).status ?? 1)
  `)
  script('gh', String.raw`
    const fs = require('node:fs')
    const { execFileSync } = require('node:child_process')
    const dir = process.env.CREW_FIXTURE
    const file = dir + '/pr.json'
    const args = process.argv.slice(2)
    const emit = value => console.log(JSON.stringify(value))
    const repo = { full_name: 'owner/repo' }
    fs.appendFileSync(dir + '/github-calls', 'gh\n')
    const existing = fs.existsSync(file) && JSON.parse(fs.readFileSync(file))
    const remoteSha = ref => execFileSync('git', ['-C', dir + '/remote', 'rev-parse', ref], { encoding: 'utf8' }).trim()
    if (args[0] === 'pr' && args[1] === 'view' && args[2] === '1' && existing) {
      if (fs.existsSync(dir + '/fail-view')) process.exit(1)
      if (fs.existsSync(dir + '/hold-view')) {
        fs.writeFileSync(dir + '/view-started', '')
        const deadline = Date.now() + 12_000
        const sleeper = new Int32Array(new SharedArrayBuffer(4))
        while (!fs.existsSync(dir + '/release-view') && Date.now() < deadline) {
          Atomics.wait(sleeper, 0, 0, 50)
        }
        fs.writeFileSync(dir + '/view-finished', '')
      }
      const merged = fs.existsSync(dir + '/merged')
      const inspection = fs.existsSync(dir + '/inspection.json')
        ? JSON.parse(fs.readFileSync(dir + '/inspection.json')) : {}
      const head = fs.existsSync(dir + '/follow-head') ? remoteSha('refs/heads/' + existing.head.ref) : existing.head.sha
      if (head !== existing.head.sha && fs.existsSync(dir + '/fail-repaired-refresh')) {
        const marker = dir + '/saw-repaired-head'
        if (fs.existsSync(marker)) process.exit(1)
        fs.writeFileSync(marker, '')
      }
      const changeCI = dir + '/change-ci-before-dispatch'
      if (fs.existsSync(changeCI)) {
        if (fs.existsSync(changeCI + '.seen')) {
          inspection.conclusion = 'SUCCESS'
          fs.unlinkSync(changeCI)
        } else fs.writeFileSync(changeCI + '.seen', '')
      }
      const conclusion = fs.existsSync(dir + '/follow-head') && head !== existing.head.sha
        ? (fs.existsSync(dir + '/passed') ? 'SUCCESS' : inspection.newConclusion ?? null)
        : Object.hasOwn(inspection, 'conclusion') ? inspection.conclusion
        : (fs.existsSync(dir + '/passed') ? 'SUCCESS' : null)
      return emit({
        url: existing.html_url, headRefOid: inspection.head ?? head, headRefName: existing.head.ref,
        baseRefName: inspection.base ?? 'main', baseRefOid: inspection.parent ?? remoteSha('refs/heads/main'),
        headRepository: { nameWithOwner: 'owner/repo' }, isCrossRepository: false,
        state: merged ? 'MERGED' : 'OPEN', isDraft: inspection.draft ?? false,
        mergeable: inspection.mergeable ?? 'MERGEABLE', reviewDecision: inspection.reviewDecision ?? null,
        mergeCommit: merged ? { oid: inspection.merge ?? existing.head.sha } : null,
        mergedBy: merged && !Object.hasOwn(inspection, 'mergedBy')
          ? { id: 'user-id', is_bot: false, login: 'operator', name: '' } : inspection.mergedBy,
        statusCheckRollup: inspection.rollup ?? (conclusion || inspection.checkStatus ?
          [{ __typename: 'CheckRun', name: 'build',
            status: inspection.checkStatus ?? 'COMPLETED', conclusion, detailsUrl: 'REMOTE_SECRET' }] : []),
      })
    }
    if (args[0] !== 'api' || !args.includes('github.com') || fs.existsSync(dir + '/view-only')) process.exit(1)
    if (args.includes('repos/owner/repo') && args.includes('GET')) return emit(repo)
    if (!args.includes('repos/owner/repo/pulls') || !args.includes('base=main')) process.exit(1)
    if (args.includes('GET')) return emit(existing ? [[existing]] : [[]])
    if (!args.includes('POST') || existing || fs.existsSync(dir + '/fail-post')) process.exit(1)
    const ref = args.find(arg => arg.startsWith('head=')).slice(5)
    const pr = { number: 1, html_url: 'https://github.com/owner/repo/pull/1',
      base: { ref: 'main', repo }, head: { ref, repo, sha: remoteSha('refs/heads/' + ref) } }
    fs.writeFileSync(file, JSON.stringify(pr))
    emit(pr)
  `)
  const options = { cwd: root, env, encoding: 'utf8', timeout: 45_000 }
  const crew = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], options)
    assert.ifError(result.error)
    return result
  }
  const json = (name, value) => {
    const file = join(dir, name)
    writeFileSync(file, JSON.stringify(value))
    return file
  }
  const runs = join(root, '.git', 'crew-runs')
  const stateFile = id => join(runs, id, 'state.json')
  const historyFile = id => join(runs, id + '.jsonl')
  const interruptStartup = contract => {
    const preload = join(dir, 'interrupt.cjs')
    writeFileSync(preload, `
      const fs = require('node:fs')
      const rename = fs.renameSync
      fs.renameSync = (source, target) => {
        rename(source, target)
        if (target === ${JSON.stringify(stateFile(task.id))}) process.kill(process.pid, 'SIGKILL')
      }
      require('node:module').syncBuiltinESMExports()
    `)
    const result = spawnSync(process.execPath, ['--require', preload, cli, 'run', contract], options)
    assert.ifError(result.error)
    assert.equal(result.signal, 'SIGKILL', result.stderr)
    assert.equal(JSON.parse(readFileSync(stateFile(task.id))).phase, 'starting')
    assert.equal(existsSync(historyFile(task.id)), false)
  }
  const read = name => readFileSync(join(dir, name), 'utf8')
  return {
    crew, json, git, pr, remote, stateFile, historyFile, read, interruptStartup, isolateLocalCommit,
    state: (id = task.id) => JSON.parse(readFileSync(stateFile(id))),
    mark: name => writeFileSync(join(dir, name), ''),
    unmark: name => rmSync(join(dir, name)),
    exists: name => existsSync(join(dir, name)),
    start: (...args) => spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] }),
  }
}


export { assert, createHash, delimiter, dirname, existsSync, fixture, join, mkdirSync, once, readFileSync, readdirSync, renameSync, resolveTask, rmSync, spawn, spawnSync, test, writeFileSync, task, delivery, delay }
