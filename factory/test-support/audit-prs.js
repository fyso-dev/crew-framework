import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'

import { llmlintAdvisories } from '../src/pr-status.js'
import { writeFakeCli } from './fake-cli.js'

const source = fileURLToPath(new URL('../scripts/audit-prs.mjs', import.meta.url))
const remoteUrl = 'https://github.com/fyso-dev/crew-framework.git'
const policies = ['llmlint.pr.yml', 'llmlint.yml', 'oneharness.toml']
const workflows = ['.github/workflows/llmlint.yml', '.github/workflows/tests.yml']
const workflowContent = 'jobs:\n  example:\n    steps:\n      - run: touch workflow-executed\n'

function command(name, args, options) {
  const result = spawnSync(name, args, { encoding: 'utf8', ...options })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function fixture(t, { symlink = false, scopeOnly = false, workflowInputs = false, conflict = false, nested = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crew-audit-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const checkout = join(dir, 'trusted')
  const root = nested ? join(checkout, 'factory') : checkout
  const prefix = nested ? 'factory/' : ''
  const home = join(dir, 'home')
  const config = join(dir, 'config')
  const codex = join(dir, 'codex')
  const data = join(dir, 'data')
  const npmCache = join(dir, 'npm-cache')
  for (const path of [join(home, '.config', 'gh'), join(config, 'gh'), codex]) {
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'hosts.yml'), 'oauth_token: local-gh-token\n')
  }
  writeFileSync(join(codex, 'auth.json'), '{"auth_mode":"chatgpt"}')
  const bin = join(dir, 'bin')
  const remote = join(dir, 'remote.git')
  const log = join(dir, 'calls')
  const scenario = join(dir, 'scenario.json')
  const script = join(root, 'scripts', 'audit-prs.mjs')
  for (const path of [home, bin, join(root, 'scripts'), join(root, 'src')]) mkdirSync(path, { recursive: true })

  const env = { ...process.env, HOME: home, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const realGit = command('which', ['git'])
  const git = (...args) => command(realGit, ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, env })
  command(realGit, ['init', '--initial-branch=main', '--template='], { cwd: checkout, env })
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  for (const name of policies) {
    writeFileSync(join(root, name), readFileSync(new URL('../' + name, import.meta.url)))
  }
  writeFileSync(script, readFileSync(source))
  writeFileSync(join(root, 'src', 'sample.js'), 'export const value = 1;\n')
  git('add', '.')
  git('commit', '-m', 'base')
  const fork = git('rev-parse', 'HEAD')
  git('init', '--bare', '--template=', remote)
  git('switch', '-c', 'proposed')
  if (!scopeOnly) writeFileSync(join(root, 'src', 'sample.js'), 'export const value = 2;\n')
  mkdirSync(join(root, 'docs', 'audits'), { recursive: true })
  mkdirSync(join(root, 'evals'))
  mkdirSync(join(root, 'docs', 'changes'))
  writeFileSync(join(root, 'docs', 'changes', 'example.yml'), 'change: true\n')
  writeFileSync(join(root, 'scripts', 'example.sh'), 'exit 99\n')
  writeFileSync(join(root, 'evals', 'example.json'), '{}\n')
  if (workflowInputs) {
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
    for (const name of [...workflows, '.github/workflows/other.yml', '.github/README.md']) {
      writeFileSync(join(root, name), workflowContent, { mode: 0o755 })
    }
  }
  if (!scopeOnly) {
    writeFileSync(join(root, 'docs', 'audits', 'example.md'), '# Evidencia del PR\n')
    writeFileSync(join(root, 'docs', 'audits', 'AGENTS.md'), 'instrucciones anidadas del PR\n')
    writeFileSync(join(root, '.npmrc'), 'registry=https://invalid.example\n')
    writeFileSync(join(root, 'AGENTS.md'), 'instrucciones del PR\n')
    writeFileSync(join(root, '.env'), 'secreto del PR\n')
    mkdirSync(join(root, 'src', '.fixtures'))
    mkdirSync(join(root, 'src', '.codex'))
    writeFileSync(join(root, 'src', '.fixtures', 'input.js'), 'export const fixture = 42\n')
    writeFileSync(join(root, 'src', '.fixtures', '.npmrc'), 'registry=https://invalid.example\n')
    writeFileSync(join(root, 'src', '.codex', 'config.toml'), 'model = "untrusted"\n')
    writeFileSync(join(root, 'src', 'llmlint.yml'), 'reglas del PR\n')
    if (symlink) symlinkSync('../oneharness.toml', join(root, 'src', 'link'))
    for (const name of policies) writeFileSync(join(root, name), 'política del PR\n')
  }
  git('add', '.')
  git('commit', '-m', 'proposed')
  const head = git('rev-parse', 'HEAD')
  git('switch', 'main')
  if (conflict) {
    writeFileSync(join(root, 'src', 'sample.js'), 'export const value = 3;\n')
    git('add', 'src/sample.js')
  }
  git('commit', '--allow-empty', '-m', 'base advanced')
  const base = git('rev-parse', 'HEAD')
  let mergeConflict
  if (conflict) {
    const merge = spawnSync(realGit, ['merge-tree', '--write-tree', '--name-only', base, head], {
      cwd: root, encoding: 'utf8', env: { ...env, LC_ALL: 'C' },
    })
    assert.ifError(merge.error)
    if (merge.status === 129 && /unknown option [`'](?:write-tree|name-only)'/.test(merge.stderr)) {
      // Older Git reports conflicts as markers in the three-tree diff and exits successfully.
      mergeConflict = git('merge-tree', fork, base, head)
      assert.match(mergeConflict,
        /^changed in both\n(?:  (?:base|our|their) +\d+ [0-9a-f]+ src\/sample\.js\n){3}@@[^\n]*\n(?:[ +\-][^\n]*\n)*?\+<<<<<<< /m)
    } else {
      mergeConflict = merge.stdout + merge.stderr
      assert.equal(merge.status, 1, mergeConflict)
      assert.match(merge.stdout, /src\/sample\.js/)
    }
  }
  git('push', remote, `${base}:refs/heads/main`, `${head}:refs/pull/1/head`, `${head}:refs/pull/2/head`)
  writeFileSync(join(root, '.env'), 'credencial local\n')
  writeFileSync(join(root, 'oneharness.toml'), 'cambio local sin aprobar\n')
  const initialStatus = git('status', '--porcelain')

  const constants = { root, remote, remoteUrl, realGit, base, fork, head, conflict, log, scenario, policies,
    script, scopeOnly, home, config, codex, data, npmCache, workflows, workflowContent, workflowInputs, prefix }
  function fake(name, body) {
    writeFakeCli(join(bin, name), String.raw`
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { dirname, join } = require('node:path')
const { spawnSync } = require('node:child_process')
const c = ${JSON.stringify(constants)}
const args = process.argv.slice(2)
const read = () => fs.readFileSync(c.log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
const add = (event) => fs.appendFileSync(c.log, JSON.stringify(event) + '\n')
process.on('uncaughtExceptionMonitor', error => add({ fakeAssertion: error.stack }))
const scenario = JSON.parse(fs.readFileSync(c.scenario, 'utf8'))
${body}
`)
  }
  writeFileSync(log, '')
  fake('git', String.raw`
const fetch = args.indexOf('fetch')
if (fetch !== -1) {
  assert.equal(process.env.GH_TOKEN, 'local-gh-token')
  assert.equal(process.env.GITHUB_TOKEN, 'local-github-token')
  assert.equal(process.env.GH_CONFIG_DIR, c.root)
  assert(args.includes(c.remoteUrl))
  assert.deepEqual(args.slice(fetch - 4, fetch), [
    '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
  ])
  assert.notEqual(process.cwd(), c.root)
  const remoteIndex = args.indexOf(c.remoteUrl)
  args[remoteIndex] = c.remote
  args.splice(fetch, 0, '-c', 'protocol.file.allow=always')
}
const run = spawnSync(c.realGit, args, { stdio: 'inherit' })
assert.ifError(run.error)
process.exit(run.status ?? 1)
`)
  fake('gh', String.raw`
assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com'])
const endpoint = args[3]
const prefix = 'repos/fyso-dev/crew-framework/'
assert(endpoint.startsWith(prefix))
const pr = (number, base = c.base, head = c.head) => ({
  number, state: 'open', base: { sha: base, repo: { full_name: 'fyso-dev/crew-framework' } }, head: { sha: head },
})
if (endpoint === prefix + 'pulls?state=open&per_page=100') {
  assert.deepEqual(args.slice(4), ['--paginate', '--slurp'])
  console.log(JSON.stringify(scenario.closed ? [[]] : scenario.queue ? [[pr(1)], [pr(2), pr(1)]] : [[pr(1)]]))
} else if (endpoint.startsWith(prefix + 'pulls/')) {
  const number = Number(endpoint.split('/').at(-1))
  const recheck = read().filter(event => event.detail === number).length % 2 === 1
  add({ detail: number })
  const changes = recheck && number === 1
  if (changes && scenario.lookupError) process.exit(1)
  if (changes && scenario.wrongPr) {
    console.log(JSON.stringify(pr(number + 1)))
    return
  }
  if (scenario.closed || (changes && scenario.stale === 'closed')) {
    console.log(JSON.stringify({ number, state: 'closed' }))
    return
  }
  console.log(JSON.stringify(pr(number,
    changes && scenario.stale === 'base' ? 'a'.repeat(40) : c.base,
    changes && scenario.stale === 'head' ? 'b'.repeat(40) : c.head)))
} else if (endpoint === prefix + 'commits/' + c.head + '/statuses?per_page=100') {
  assert.deepEqual(args.slice(4), ['--paginate', '--slurp'])
  if (scenario.statusLookupError) process.exit(1)
  const statuses = read().flatMap(event => event.status ? [event.status] : []).reverse()
  console.log(JSON.stringify([[], statuses]))
} else {
  assert.equal(endpoint, prefix + 'statuses/' + c.head)
  assert.deepEqual(args.slice(4, 6), ['--method', 'POST'])
  const fields = Object.fromEntries(args.slice(6).filter((_, i) => i % 2).map(field => {
    const index = field.indexOf('=')
    return [field.slice(0, index), field.slice(index + 1)]
  }))
  if (scenario.postError) process.exit(1)
  add({ status: fields })
  if (scenario.lostPostResponse) process.exit(1)
  console.log('{}')
}
`)
  fake('codex', String.raw`
assert.equal(process.env.CODEX_HOME, c.codex)
assert.equal(process.env.OPENAI_API_KEY, undefined)
assert.equal(process.env.GH_TOKEN, undefined)
assert.equal(process.env.GITHUB_TOKEN, undefined)
assert.equal(process.env.GH_CONFIG_DIR, undefined)
if (args[0] === 'login') {
  assert.deepEqual(args, ['login', '-c', 'cli_auth_credentials_store="auto"', 'status'])
  console.error(scenario.apiKey ? 'API key configured - fake' : 'Logged in using ChatGPT')
} else {
  assert.equal(args[0], 'exec')
  assert(args.includes('--ignore-user-config'))
  assert(args.includes('--ignore-rules'))
  assert(args.includes('--ephemeral'))
  assert(!args.includes('--sandbox'))
  const config = args.flatMap((arg, index) => arg === '-c' ? [args[index + 1]] : [])
  assert(config.includes('default_permissions="crew-audit"'))
  assert(config.includes('forced_login_method="chatgpt"'))
  assert(config.includes('approval_policy="never"'))
  assert(config.includes('permissions.crew-audit.network.enabled=false'))
  const snapshot = fs.realpathSync(process.cwd())
  const externalCredential = join(c.config, 'gh', 'hosts.yml')
  assert(fs.existsSync(externalCredential))
  assert(!externalCredential.startsWith(snapshot + '/'))
  assert.deepEqual(config.filter(value => value.startsWith('permissions.crew-audit.filesystem')),
    ['permissions.crew-audit.filesystem={":minimal"="read",' + JSON.stringify(c.prefix ? dirname(snapshot) : snapshot) + '="read"}'])
  add({ restrictedCodex: snapshot })
}
`)
  fake('npx', String.raw`
assert.equal(process.cwd(), process.env.HOME)
const snapshot = args[3]
assert.deepEqual(args, ['--yes', '@llmlint/cli@0.4.31', '--cwd', snapshot, '--config',
  'llmlint.pr.yml', '--diff', '--diff-base', c.base, '--format', 'json', '--no-history'])
assert.notEqual(snapshot, c.root)
assert.equal(process.env.GH_TOKEN, undefined)
assert.equal(process.env.GITHUB_TOKEN, undefined)
assert.equal(process.env.GH_CONFIG_DIR, undefined)
assert.equal(process.env.OPENAI_API_KEY, undefined)
assert.notEqual(process.env.HOME, c.home)
assert.notEqual(process.env.XDG_CONFIG_HOME, c.config)
for (const dir of [join(process.env.HOME, '.config'), process.env.XDG_CONFIG_HOME]) {
  assert.throws(() => fs.readFileSync(join(dir, 'gh', 'hosts.yml')), { code: 'ENOENT' })
}
assert.equal(process.env.CODEX_HOME, c.codex)
assert.equal(process.env.XDG_DATA_HOME, join(process.cwd(), '.local', 'share'))
assert.equal(process.env.npm_config_cache, c.npmCache)
assert(!fs.readdirSync(dirname(snapshot), { recursive: true }).some(path => path.endsWith('auth.json')))
assert(!fs.existsSync(join(process.env.HOME, '.codex')))
const codex = spawnSync('codex', ['exec', '--sandbox', 'read-only', '--model', 'gpt-6.2-sol', '--json', '-'],
  { cwd: snapshot })
assert.equal(codex.status, 0, codex.stderr?.toString())

const git = (...argv) => {
  const run = spawnSync(c.realGit, argv, { cwd: snapshot })
  assert.equal(run.status, 0, run.stderr)
  return run.stdout
}
assert.equal(git('rev-parse', 'HEAD').toString().trim(), c.head)
assert.equal(git('merge-base', c.base, c.head).toString().trim(), c.fork)
if (!c.scopeOnly) {
  assert.match(git('diff', c.base + '...HEAD', '--', 'src/sample.js').toString(), /value = 2/)
  if (c.conflict) {
    const diffBase = args[args.indexOf('--diff-base') + 1]
    assert.equal(diffBase, c.base)
    const commonAncestor = git('merge-base', diffBase, c.head).toString().trim()
    assert.equal(commonAncestor, c.fork)
    const patch = git('diff', commonAncestor + '..HEAD', '--', 'src/sample.js').toString()
    assert.match(patch, /^-export const value = 1;$/m)
    assert.match(patch, /^\+export const value = 2;$/m)
    assert.doesNotMatch(patch, /value = 3/)
  }
  assert.match(fs.readFileSync(join(snapshot, 'src/sample.js'), 'utf8'), /value = 2/)
  assert.equal(fs.readFileSync(join(snapshot, 'src/.fixtures/input.js'), 'utf8'), 'export const fixture = 42\n')
} else {
  assert.deepEqual(git('diff', '--name-only', c.base + '...HEAD').toString().trim().split('\n'),
    ['docs/changes/example.yml', 'evals/example.json', 'scripts/example.sh'])
}
for (const name of c.policies) {
  const content = fs.readFileSync(join(snapshot, name))
  const approved = git('show', c.base + ':' + c.prefix + name)
  const trusted = spawnSync(c.realGit, ['show', 'HEAD:' + c.prefix + name], { cwd: c.root })
  assert.ifError(trusted.error)
  assert.equal(trusted.status, 0, trusted.stderr?.toString())
  assert.deepEqual(content, approved, name)
  assert.deepEqual(content, trusted.stdout, name)
  if (name === 'oneharness.toml') {
    const homePolicy = join(process.cwd(), name)
    assert.deepEqual(fs.readFileSync(homePolicy), trusted.stdout, homePolicy)
    const entry = fs.lstatSync(homePolicy)
    assert(entry.isFile())
    assert.equal(entry.mode & 0o777, 0o400)
  }
}
for (const [name, content] of [
  ['scripts/example.sh', 'exit 99\n'],
  ['evals/example.json', '{}\n'],
  ['docs/changes/example.yml', 'change: true\n'],
]) {
  assert.equal(fs.readFileSync(join(snapshot, name), 'utf8'), content)
}
if (!c.scopeOnly) {
  assert.equal(fs.readFileSync(join(snapshot, 'docs/audits/example.md'), 'utf8'), '# Evidencia del PR\n')
}
if (c.workflowInputs) {
  assert.deepEqual(fs.readdirSync(join(snapshot, '.github')), ['workflows'])
  assert.deepEqual(fs.readdirSync(join(snapshot, '.github/workflows')).sort(), ['llmlint.yml', 'tests.yml'])
  for (const name of c.workflows) {
    const path = join(snapshot, name)
    const entry = fs.lstatSync(path)
    assert(entry.isFile())
    assert.equal(entry.mode & 0o111, 0)
    assert.equal(fs.readFileSync(path, 'utf8'), c.workflowContent)
  }
  assert(!fs.existsSync(join(snapshot, 'workflow-executed')))
  assert(!fs.existsSync('workflow-executed'))
}
for (const name of ['.env', '.npmrc', 'AGENTS.md', 'docs/audits/AGENTS.md', 'src/llmlint.yml',
  'src/.fixtures/.npmrc', 'src/.codex']) {
  assert(!fs.existsSync(join(snapshot, name)))
}
add({ judge: snapshot })
if (scenario.overlap) {
  const run = spawnSync(process.execPath, [c.script, '1'], { encoding: 'utf8', env: { ...process.env, HOME: c.home } })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /Auditoría ocupada/)
}
const mode = read().filter(event => event.detail).at(-1)?.detail === 2 ? 'clean' : scenario.mode
if (mode === 'timeout') {
  setInterval(() => {}, 1000)
  return
}
const summary = { total: 0, passed: 0, failed: 0, skipped: 0, not_relevant: 0, ignored: 0, errored: 0 }
if (mode === 'malformed') {
  console.log('raw private model output')
  process.exit(0)
}
if (mode === 'overflow') {
  process.stdout.write('x'.repeat(17 * 1024 * 1024))
  return
}
if (mode === 'orphan') {
  const descendant = require('node:child_process').spawn(process.execPath,
    ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  descendant.once('spawn', () => {
    add({ descendant: descendant.pid })
    process.exit(2)
  })
  return
}
if (mode === 'orphan-success') {
  const descendant = require('node:child_process').spawn(process.execPath, ['-e',
    'setInterval(() => require("node:fs").appendFileSync(process.argv[1], "."), 25)',
    c.scenario + '.heartbeat'], { stdio: 'ignore' })
  descendant.unref()
  add({ descendant: descendant.pid })
}
if (mode === 'crash') process.exit(2)
const rules = []
if (scenario.failed && mode !== 'clean') {
  summary.total = summary.failed = scenario.failed.length
  for (const name of scenario.failed) {
    rules.push({ name, outcome: 'fail', violations: scenario.violations, raw: 'private advisory raw output',
      rationale: 'private advisory rationale' })
  }
} else if (mode === 'failure' || mode === 'inconsistent') {
  summary.total = 1
  summary.failed = 1
  rules.push({ name: 'example_rule', outcome: 'fail', raw: 'raw private model output',
    rationale: 'private rationale', violations: scenario.violations })
} else if (mode !== 'uncovered') {
  summary.total = 1
  summary.passed = 1
  rules.push({ name: 'example_rule', outcome: 'pass' })
}
if (scenario.skipped) {
  rules.push({ name: scenario.skipped, outcome: 'skipped' })
  summary.total++
  summary.skipped++
}
function finish() {
  const ids = rules.filter(rule => rule.outcome !== 'skipped').map(rule => rule.name)
  if (scenario.omitted) ids.push(scenario.omitted)
  const skipped = rules.filter(rule => rule.outcome === 'skipped').map(rule => ({ rule: rule.name }))
  const plan = {
    agents: ids.length ? [{ judges: [{ batches: [{ rules: ids }] }, { batches: [{ rules: ids }] }] }] : [],
    ...(skipped.length ? { skipped } : {}),
  }
  console.log(JSON.stringify({ summary, rules, errors: [], plan: scenario.invalidPlan ?? plan }))
  process.exitCode = summary.failed && mode !== 'inconsistent' ? 1 : 0
}
if (scenario.hold) {
  const timer = setInterval(() => {
    if (!fs.existsSync(c.scenario + '.release')) return
    clearInterval(timer)
    finish()
  }, 20)
} else finish()
`)

  const cliEnv = { ...env, PATH: bin + delimiter + env.PATH, GH_TOKEN: 'local-gh-token',
    GITHUB_TOKEN: 'local-github-token', GH_CONFIG_DIR: root, XDG_CONFIG_HOME: config, CODEX_HOME: codex,
    XDG_DATA_HOME: data, npm_config_cache: npmCache, OPENAI_API_KEY: 'local-api-key',
    CREW_AUDIT_JUDGE_TIMEOUT_MS: '30000' }
  const configure = config => writeFileSync(scenario, JSON.stringify(config))

  function launch(args, timeout = cliEnv.CREW_AUDIT_JUDGE_TIMEOUT_MS) {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: dir, env: { ...cliEnv, CREW_AUDIT_WATCH_INTERVAL_MS: '100',
        CREW_AUDIT_JUDGE_TIMEOUT_MS: timeout },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const done = once(child, 'close').then(([status]) => ({ status, stdout, stderr }))
    return { child, done, stdout: () => stdout, stderr: () => stderr }
  }

  function audit(config, ...args) {
    configure(config)
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: dir, env: config.mode === 'timeout'
        ? { ...cliEnv, CREW_AUDIT_JUDGE_TIMEOUT_MS: '15000' } : cliEnv,
      encoding: 'utf8', timeout: 60_000,
    })
    assert.ifError(result.error)
    assert.equal(events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
    assert.doesNotMatch(result.stdout + result.stderr, /raw private model output|local-gh-token/)
    assert.equal(git('branch', '--show-current'), 'main')
    assert.equal(git('rev-parse', 'HEAD'), base)
    assert.equal(git('status', '--porcelain'), initialStatus)
    assert.equal(readFileSync(join(root, 'oneharness.toml'), 'utf8'), 'cambio local sin aprobar\n')
    assert(events().filter(event => event.judge).every(event => !existsSync(event.judge)))
    return result
  }

  const events = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  return {
    audit, configure, launch, events, base, fork, git, root, remote, head, home, mergeConflict,
    heartbeat: () => readdirSync(dir).includes('scenario.json.heartbeat')
      ? readFileSync(scenario + '.heartbeat', 'utf8').length : 0,
    state: join(home, '.crew-audit-prs-fyso-dev-crew-framework'),
    release: () => writeFileSync(scenario + '.release', ''),
    statuses: () => events().flatMap(event => event.status ? [event.status] : []),
    judges: () => events().filter(event => event.judge).length,
  }
}


export { spawn, spawnSync, delay, once, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, tmpdir, delimiter, join, fileURLToPath, assert, test, llmlintAdvisories, source, remoteUrl, policies, workflows, workflowContent, command, fixture }
