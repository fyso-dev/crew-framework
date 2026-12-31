import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { writeFakeCli } from './fake-cli.js'
import { agent, check, pullRequestPolicy, validation } from './flow.js'

export const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
export const branch = 'feature/ETP-7-new-item'

// Fake GitHub: only the two reads that starting and finishing a validation need.
// pr.json holds the fields that differ from a normal open pull request.
export const gh = String.raw`
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const dir = process.env.FLOW_TEST
const args = process.argv.slice(2)
const repo = { full_name: 'owner/repo' }
fs.appendFileSync(dir + '/github-calls', args.at(-1) + '\n')
if (args[0] !== 'api' || !args.includes('github.com') || !args.includes('GET') || fs.existsSync(dir + '/fail-github')) process.exit(1)
const prefix = 'repos/owner/repo/branches/'
if (args.at(-1) === 'repos/owner/repo') {
  const named = fs.existsSync(dir + '/default-branch') && fs.readFileSync(dir + '/default-branch', 'utf8')
  console.log(JSON.stringify({ ...repo, default_branch: named || 'main' }))
} else if (args.at(-1).startsWith(prefix) && !fs.existsSync(dir + '/fail-branches')) {
  const name = decodeURIComponent(args.at(-1).slice(prefix.length))
  console.log(JSON.stringify({ name, protected: fs.existsSync(dir + '/protected') }))
} else if (args.at(-1) === 'repos/owner/repo/pulls/7') {
  const change = JSON.parse(fs.readFileSync(dir + '/pr.json'))
  const remote = ref => execFileSync('git', ['-C', dir + '/remote', 'rev-parse', 'refs/heads/' + ref], { encoding: 'utf8' }).trim()
  console.log(JSON.stringify({
    number: 7, html_url: 'https://github.com/owner/repo/pull/7', state: 'open', mergeable: true,
    title: 'Add the new item', body: 'It adds an item.', ...change,
    base: { ref: 'main', repo, ...change.base },
    head: { ref: '${branch}', repo, sha: remote(change.head?.ref ?? '${branch}'), ...change.head },
  }))
} else process.exit(1)
`

export const ssh = String.raw`
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const args = process.argv.slice(2)
const match = /^(git-upload-pack|git-receive-pack) '\/?owner\/repo\.git'$/.exec(args.at(-1))
if (!match || !args.includes('git@github.com')) process.exit(1)
const dir = process.env.FLOW_TEST
if (match[1] === 'git-receive-pack') {
  fs.appendFileSync(dir + '/pushes', 'push\n')
  // The author changes the branch just as the push connects, after every check of Crew.
  if (fs.existsSync(dir + '/before-push')) {
    spawnSync('git', ['-C', dir + '/remote', ...JSON.parse(fs.readFileSync(dir + '/before-push'))])
  }
}
process.exit(spawnSync(match[1], [dir + '/remote'], { stdio: 'inherit' }).status ?? 1)
`

// A repository, its remote with an open pull request, and another clone that
// plays its author. The person's clone never has the branch of the PR.
export function pullRequestFixture(t, { app = 'feature', policy: change } = {}) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-pr-test-')))
  const root = join(temp, 'repo')
  const remote = join(temp, 'remote')
  const author = join(temp, 'author')
  const bin = join(temp, 'bin')
  mkdirSync(root)
  mkdirSync(bin)
  const env = {
    ...process.env, PATH: bin + delimiter + process.env.PATH, FLOW_TEST: temp, TMPDIR: temp,
    GIT_CONFIG_GLOBAL: join(temp, 'global'), GIT_CONFIG_NOSYSTEM: '1',
  }
  writeFileSync(join(temp, 'global'), '[user]\n\tname = Test\n\temail = test@example.test\n')
  const gitIn = cwd => (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const git = gitIn(root)
  git('init', '-q', '-b', 'main')
  for (const name of ['app.txt', 'docs.txt', 'protected.txt']) writeFileSync(join(root, name), 'baseline')
  git('add', '.')
  git('commit', '-qm', 'Baseline')
  git('clone', '-q', '--bare', root, remote)
  git('remote', 'add', 'origin', 'git@github.com:owner/repo.git')
  git('clone', '-q', remote, author)
  const authorGit = gitIn(author)
  const commit = (files, message = 'Change') => {
    for (const [name, content] of Object.entries(files)) {
      if (content === null) rmSync(join(author, name))
      else writeFileSync(join(author, name), content)
    }
    authorGit('add', '-A')
    authorGit('commit', '-qm', message)
    authorGit('push', '-q', 'origin', 'HEAD')
    return authorGit('rev-parse', 'HEAD')
  }
  authorGit('checkout', '-qb', branch)
  commit({ 'app.txt': app, 'protected.txt': 'changed by the author' }, 'Add the new item')

  writeFakeCli(join(bin, 'codex'), agent)
  writeFakeCli(join(bin, 'claude'), agent)
  writeFakeCli(join(bin, 'gh'), gh)
  writeFakeCli(join(bin, 'ssh'), ssh)
  writeFileSync(join(temp, 'check.js'), check)
  writeFileSync(join(temp, 'pr.json'), '{}')
  writeFileSync(join(temp, 'script.json'), '{}')
  const policy = {
    scope: { allow: ['*.txt'], protected: ['protected.txt'] },
    checks: [[process.execPath, join(temp, 'check.js')]],
    pullRequest: pullRequestPolicy(),
    workflow: { maxAttempts: 3, flow: validation() },
  }
  change?.(policy)
  const config = join(temp, 'project.json')
  writeFileSync(config, JSON.stringify({ task: policy }))

  const children = []
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
  })
  const options = { cwd: root, env, encoding: 'utf8', timeout: 60_000 }
  const runs = join(root, '.git', 'crew-runs')
  const read = name => existsSync(join(temp, name)) ? readFileSync(join(temp, name), 'utf8') : ''
  const lines = text => text.split('\n').slice(0, -1).filter(Boolean)
  const f = {
    temp, root, env, git, config, commit, authorGit,
    crew: (...args) => spawnSync(process.execPath, [cli, ...args], options),
    request: (...flags) => f.crew('request', config, 'pr', '--pull-request', '7', ...flags),
    start(...args) {
      const child = spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
      child.output = ''
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { child.output += text })
      child.exited = once(child, 'exit')
      children.push(child)
      return child
    },
    script: value => writeFileSync(join(temp, 'script.json'), JSON.stringify(value)),
    github: value => writeFileSync(join(temp, 'pr.json'), JSON.stringify(value)),
    head: (name = branch) => gitIn(remote)('rev-parse', 'refs/heads/' + name),
    remoteGit: gitIn(remote),
    state: () => JSON.parse(readFileSync(join(runs, 'pr', 'state.json'), 'utf8')),
    row: () => JSON.parse(f.crew('requests', 'pr').stdout).requests[0],
    events: () => lines(existsSync(join(runs, 'pr.jsonl')) ? readFileSync(join(runs, 'pr.jsonl'), 'utf8') : '').map(line => JSON.parse(line)),
    agents: () => lines(read('agents.log')).map(line => JSON.parse(line)),
    route: () => f.agents().map(item => item.stage),
    launches: () => f.events().filter(event => event.type === 'attempt').map(event => event.stageId),
    checksRun: () => read('checks.log').length,
    pushes: () => lines(read('pushes')).length,
    mark: name => writeFileSync(join(temp, name), ''),
    unmark: name => rmSync(join(temp, name), { force: true }),
    exists: name => existsSync(join(temp, name)),
    async until(ready, child) {
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        if (await ready()) return
        await delay(20)
      }
      assert.fail('Timed out ' + (child?.output ?? ''))
    },
  }
  return f
}
