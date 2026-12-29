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

const source = fileURLToPath(new URL('../scripts/audit-prs.mjs', import.meta.url))
const remoteUrl = 'https://github.com/fyso-dev/crew-factory.git'
const policies = ['llmlint.pr.yml', 'llmlint.yml', 'oneharness.toml']
const workflows = ['.github/workflows/llmlint.yml', '.github/workflows/tests.yml']
const workflowContent = 'jobs:\n  example:\n    steps:\n      - run: touch workflow-executed\n'

function command(name, args, options) {
  const result = spawnSync(name, args, { encoding: 'utf8', ...options })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function fixture(t, { symlink = false, scopeOnly = false, workflowInputs = false, conflict = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'crew-audit-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'trusted')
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
  git('init', '--initial-branch=main', '--template=')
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
    script, scopeOnly, home, config, codex, data, npmCache, workflows, workflowContent, workflowInputs }
  function fake(name, body) {
    writeFileSync(join(bin, name), String.raw`#!${process.execPath}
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
`, { mode: 0o700 })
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
const prefix = 'repos/fyso-dev/crew-factory/'
assert(endpoint.startsWith(prefix))
const pr = (number, base = c.base, head = c.head) => ({
  number, state: 'open', base: { sha: base, repo: { full_name: 'fyso-dev/crew-factory' } }, head: { sha: head },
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
    ['permissions.crew-audit.filesystem={":minimal"="read",' + JSON.stringify(snapshot) + '="read"}'])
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
  const approved = git('show', c.base + ':' + name)
  const trusted = spawnSync(c.realGit, ['show', 'HEAD:' + name], { cwd: c.root })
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
    state: join(home, '.crew-audit-prs-fyso-dev-crew-factory'),
    release: () => writeFileSync(scenario + '.release', ''),
    statuses: () => events().flatMap(event => event.status ? [event.status] : []),
    judges: () => events().filter(event => event.judge).length,
  }
}

test('exige una sesión ChatGPT antes de iniciar el juez', t => {
  const f = fixture(t)
  const rejected = f.audit({ apiKey: true }, '1')
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /suscripción de ChatGPT/)
  const retried = f.audit({ apiKey: true }, '1')
  assert.equal(retried.status, 1)
  assert.match(retried.stdout, /error reintentable/)
  assert.deepEqual(f.statuses().map(status => status.state), ['error'])
  assert.equal(f.judges(), 0)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['error', 'success'])
  assert.equal(f.events().filter(event => event.restrictedCodex).length, 1)
})

test('conserva el último veredicto remoto de ese PR y base sin caché local', t => {
  const f = fixture(t)
  assert.equal(f.audit({ mode: 'failure' }, '1').status, 1)
  rmSync(join(f.state, `1-${f.base}-${f.head}.json`))
  assert.equal(f.audit({ apiKey: true }, '2').status, 1)
  const retried = f.audit({ apiKey: true }, '1')
  assert.equal(retried.status, 1)
  assert.match(retried.stdout, /error reintentable/)
  assert.deepEqual(f.statuses().map(status => status.state), ['failure', 'error'])
  assert.equal(f.audit({}, '1').status, 0)
  assert.deepEqual(f.statuses().map(status => status.state), ['failure', 'error', 'success'])
})

test('deduplica entre páginas, procesos y ejecuciones solapadas', t => {
  const f = fixture(t)
  assert.equal(f.audit({ queue: true, overlap: true }).status, 0)
  assert.match(f.audit({}, '1').stdout, /ya registrada/)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => [status.context, status.state]), [
    [`Crew llmlint #1 · ${f.base}`, 'success'], [`Crew llmlint #2 · ${f.base}`, 'success'],
  ])
})

test('audits a conflicting pull request from its common ancestor', t => {
  const f = fixture(t, { conflict: true })
  assert.match(f.mergeConflict, /src\/sample\.js/)
  assert.notEqual(f.base, f.head)
  assert.notEqual(f.base, f.fork)
  assert.equal(f.git('merge-base', f.base, f.head), f.fork)
  assert.match(f.git('diff', `${f.fork}..${f.head}`, '--', 'src/sample.js'), /value = 2/)

  const run = f.audit({}, '1')
  assert.equal(run.status, 0, run.stderr)
  assert.equal(f.judges(), 1)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => [status.state, status.context]), [
    ['success', `Crew llmlint #1 · ${f.base}`],
  ])
  assert.match(f.statuses()[0].description, /T1/)
})

for (const stale of ['head', 'base', 'closed']) {
  test(`descarta el resultado cuando cambia ${stale}`, t => {
    const f = fixture(t)
    const run = f.audit({ stale }, '1')
    assert.equal(run.status, 0)
    assert.match(run.stdout, /obsoleto/)
    assert.equal(f.judges(), 1)
    assert.deepEqual(f.statuses(), [])
    assert.equal(f.audit({}, '1').status, 0)
    assert.equal(f.judges(), 2)
    assert.deepEqual(f.statuses().map(status => status.state), ['success'])
  })
}

const advisoryRules = [
  'docs_match_implementation', 'architecture_covers_main_components', 'vision_status_is_current',
  'user_facing_changes_are_documented', 'plans_match_the_change',
]

test('receipt contract rejects coherent advisory-only evidence missing a planned blocking rule', t => {
  const f = fixture(t)
  const failed = [advisoryRules[0]]
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ failed, omitted: 'blocking_rule' }, '1').status, 1)
  assert.equal(f.audit({ failed, invalidPlan: { agents: [], skipped: [{ rule: 1 }] } }, '1').status, 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['error'])
  assert.equal(existsSync(path), false)
  assert.equal(f.audit({ failed, skipped: 'out_of_scope' }, '1').status, 0)
  assert.equal(f.judges(), 3)
  assert.equal(JSON.parse(readFileSync(path)).result.totals, 'T2 A0 F1 O1 N0 I0')
})

test('receipt contract accepts absent skips and rejects mismatched skipped outcomes', t => {
  const f = fixture(t)
  const failed = [advisoryRules[0]]
  const skipped = 'out_of_scope'
  assert.equal(f.audit({ failed, invalidPlan: { agents: [], skipped: [{ rule: failed[0] }] } }, '1').status, 1)
  assert.equal(f.audit({
    failed, skipped, invalidPlan: { agents: [{ judges: [{ batches: [{ rules: [...failed, skipped] }] }] }] },
  }, '1').status, 1)
  const agents = [{ judges: [{ batches: [{ rules: failed }] }] }]
  assert.equal(f.audit({ failed, invalidPlan: { agents, skipped: null } }, '1').status, 1)
  assert.equal(f.audit({ failed }, '1').status, 0)
  assert.equal(f.judges(), 4)
})

for (const posted of [false, true]) {
  test('receipt contract reevaluates a repository-less v1 receipt with posted=' + posted, t => {
    const f = fixture(t)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    assert.equal(f.audit({ postError: !posted }, '1').status, posted ? 0 : 1)
    const receipt = JSON.parse(readFileSync(path))
    assert.equal(receipt.posted, posted)
    delete receipt.repository
    writeFileSync(path, JSON.stringify(receipt))

    const retry = f.audit({ mode: 'failure' }, '1')
    assert.equal(retry.status, 1, retry.stderr)
    assert.equal(f.judges(), 2)
    assert.equal(f.statuses().at(-1).state, 'failure')
    assert.equal(JSON.parse(readFileSync(path)).repository, 'fyso-dev/crew-factory')
  })
}

test('receipt contract reevaluates oversized cache entries and bounds both writes', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const limit = 256 * 1024
  assert.equal(f.audit({}, '1').status, 0)
  const posted = readFileSync(path, 'utf8')
  writeFileSync(path, posted.padEnd(limit + 1))
  const failed = Array.from({ length: 500 }, (_, index) => `blocking_${index}`)
  const violations = Array.from({ length: 20 }, (_, index) => ({ file: 'src/sample.js', line: index + 1 }))
  assert.equal(f.audit({ failed, violations, postError: true }, '1').status, 1)
  const pending = readFileSync(path)
  assert.ok(pending.length <= limit)
  assert.equal(JSON.parse(pending).posted, false)
  assert.deepEqual(JSON.parse(pending).result.failed, failed)
  assert.equal(f.audit({}, '1').status, 1)
  const final = readFileSync(path)
  assert.ok(final.length <= limit)
  assert.equal(JSON.parse(final).posted, true)
  assert.deepEqual(JSON.parse(final).result.failed, failed)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'failure'])
})

test('rejects malformed advisory violations and retries with a fresh report', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const failed = [advisoryRules[0]]
  const run = f.audit({ failed, violations: { file: 'src/sample.js', line: 1 } }, '1')
  assert.equal(run.status, 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['error'])
  assert.equal(existsSync(path), false)
  const malformedEntry = f.audit({ failed, violations: [null] }, '1')
  assert.equal(malformedEntry.status, 1)
  assert.match(malformedEntry.stderr, /Lista de hallazgos inválida/)
  assert.equal(existsSync(path), false)
  assert.equal(f.audit({ failed }, '1').status, 0)
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(path)).result, 'locations'), false)
  assert.deepEqual(f.statuses().map(status => status.state), ['error', 'success'])
  assert.equal(f.judges(), 3)
})

test('keeps only sanitized advisory report evidence across publication recovery', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const rawPath = path + '.raw'
  const violations = [
    { file: 'src/sample.js', line: 1, message: 'private advisory message' },
    { file: 'src/missing.js', line: 1 },
    { file: './src/sample.js', line: 1 },
    { file: 'src/sample.js', line: '1' },
    {},
  ]
  const first = f.audit({ failed: [advisoryRules[0]], violations, lostPostResponse: true }, '1')
  assert.equal(first.status, 1)
  assert.equal(existsSync(rawPath), false)
  const pending = readFileSync(path, 'utf8')
  const evidence = {
    state: 'success',
    totals: 'T1 A0 F1 O0 N0 I0',
    failed: [advisoryRules[0]],
    locations: { [advisoryRules[0]]: [{ file: 'src/sample.js', line: 1 }] },
  }
  assert.equal(JSON.parse(pending).posted, false)
  assert.deepEqual(JSON.parse(pending).result, evidence)
  const retry = f.audit({}, '1')
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(existsSync(rawPath), false)
  const posted = readFileSync(path, 'utf8')
  assert.equal(JSON.parse(posted).posted, true)
  assert.deepEqual(JSON.parse(posted).result, evidence)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
  for (const output of [pending, posted, JSON.stringify(f.events()), JSON.stringify(f.statuses()),
    first.stdout, first.stderr, retry.stdout, retry.stderr]) {
    assert.doesNotMatch(output, /private advisory|missing\.js/)
  }
})

for (const [posted, field] of [[false, 'message'], [false, 'raw'], [true, 'raw']]) {
  test(`reevaluates a ${posted ? 'published' : 'pending'} receipt with private advisory report field ${field}`, t => {
    const f = fixture(t)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    const failed = [advisoryRules[0]]
    assert.equal(f.audit({ failed, lostPostResponse: !posted }, '1').status, posted ? 0 : 1)
    const receipt = JSON.parse(readFileSync(path))
    assert.equal(receipt.posted, posted)
    receipt.result[field] = 'private receipt payload'
    writeFileSync(path, JSON.stringify(receipt))

    const retry = f.audit({ failed }, '1')
    assert.equal(retry.status, 0, retry.stderr)
    assert.equal(f.judges(), 2)
    assert.equal(f.statuses().length, 1)
    const recovered = JSON.parse(readFileSync(path))
    assert.equal(recovered.posted, true)
    assert.deepEqual(recovered.result, { state: 'success', totals: 'T1 A0 F1 O0 N0 I0', failed })
    assert.doesNotMatch(retry.stdout + retry.stderr + JSON.stringify(f.events()), /private receipt payload/)
  })
}

for (const corruption of ['foreign pending', 'foreign posted', 'legacy with private report']) {
  test(`reevaluates a recibo privado with ${corruption}`, t => {
    const f = fixture(t)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    const lostPostResponse = corruption === 'foreign pending'
    assert.equal(f.audit({ lostPostResponse }, '1').status, lostPostResponse ? 1 : 0)
    const receipt = JSON.parse(readFileSync(path))
    if (corruption.startsWith('foreign')) receipt.repository = 'other/project'
    else {
      delete receipt.repository
      receipt.raw = 'private receipt payload'
    }
    writeFileSync(path, JSON.stringify(receipt))

    const retry = f.audit({}, '1')
    assert.equal(retry.status, 0, retry.stderr)
    assert.equal(f.judges(), 2)
    assert.equal(f.statuses().length, 1)
    const recovered = JSON.parse(readFileSync(path))
    assert.equal(recovered.repository, 'fyso-dev/crew-factory')
    assert.equal(recovered.posted, true)
    assert.equal(Object.hasOwn(recovered, 'raw'), false)
  })
}

test('publishes all five advisory findings and recovers a lost response without judging again', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ failed: advisoryRules, lostPostResponse: true,
    violations: [{ file: 'src/sample.js', line: 1 }] }, '1').status, 1)
  const pending = JSON.parse(readFileSync(path))
  assert.equal(pending.posted, false)
  assert.match(pending.policy, /^[a-f0-9]{64}$/)
  assert.deepEqual(pending.result.failed, advisoryRules)
  assert.equal(pending.result.totals, 'T5 A0 F5 O0 N0 I0')
  assert.deepEqual(pending.result.locations.docs_match_implementation, [{ file: 'src/sample.js', line: 1 }])
  const [posted] = f.statuses()
  assert.equal(posted.state, 'success')
  assert.equal(posted.context, `Crew llmlint #1 · ${f.base}`)
  assert.match(posted.description, /5 avisos/)
  const retry = f.audit({}, '1')
  assert.equal(retry.status, 0, retry.stderr)
  assert.match(retry.stdout, /5 avisos.*ya registrada/)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

test('shows blocking IDs first even when advisory IDs come first in the report', t => {
  const f = fixture(t)
  const safety = 'task_work_is_isolated'
  const unknown = 'docs_match_implementation_extra'
  const run = f.audit({ failed: [...advisoryRules, safety, unknown] }, '1')
  assert.equal(run.status, 1)
  const [posted] = f.statuses()
  assert.equal(posted.state, 'failure')
  for (const output of [run.stdout, posted.description]) {
    assert.match(output, /5 avisos.*task_work_is_isolated,docs_match_implementation_extra/)
  }
  assert(posted.description.length <= 140)
})

for (const [label, posted, locations] of [
  ['pending with an absolute path', false, { docs_match_implementation: [{ file: '/src/sample.js', line: 1 }] }],
  ['published with line zero', true, { docs_match_implementation: [{ file: 'src/sample.js', line: 0 }] }],
  ['published with an unknown rule', true, { other_rule: [{ file: 'src/sample.js', line: 1 }] }],
  ['published with too many locations', true, {
    docs_match_implementation: Array.from({ length: 21 }, () => ({ file: 'src/sample.js', line: 1 })),
  }],
]) {
  test(`reevaluates an invalid receipt ${label}`, t => {
    const f = fixture(t)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    assert.equal(f.audit({ failed: [advisoryRules[0]], postError: !posted }, '1').status, posted ? 0 : 1)
    const receipt = JSON.parse(readFileSync(path))
    assert.equal(receipt.posted, posted)
    receipt.result.locations = locations
    writeFileSync(path, JSON.stringify(receipt))

    const retry = f.audit({ mode: 'failure' }, '1')
    assert.equal(retry.status, 1, retry.stderr)
    assert.equal(f.judges(), 2)
    assert.equal(f.statuses().at(-1).state, 'failure')
    assert.equal(JSON.parse(readFileSync(path)).result.locations, undefined)
  })
}

test('reevaluates a published receipt with a mismatched context', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ failed: [advisoryRules[0]] }, '1').status, 0)
  const receipt = JSON.parse(readFileSync(path))
  receipt.context = `Crew llmlint #2 · ${f.base}`
  writeFileSync(path, JSON.stringify(receipt))

  const retry = f.audit({ mode: 'failure' }, '1')
  assert.equal(retry.status, 1, retry.stderr)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'failure'])
})

test('receipt contract replaces a published success backed by a pending receipt from a different policy', async t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ failed: advisoryRules, lostPostResponse: true }, '1').status, 1)
  const receipt = JSON.parse(readFileSync(path))
  assert.equal(receipt.posted, false)
  const published = f.statuses()
  assert.deepEqual(published.map(status => status.state), ['success'])

  const policy = join(f.root, 'llmlint.yml')
  writeFileSync(policy, readFileSync(policy, 'utf8') + '\n# Another approved policy\n')
  f.git('add', 'llmlint.yml')
  f.git('commit', '-m', 'approve changed policy')
  f.configure({})
  const retry = await f.launch(['1']).done
  assert.equal(retry.status, 1, retry.stderr)
  assert.match(retry.stderr, /política de la base difiere/)
  assert.match(retry.stdout, /error reintentable/)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error'])
  assert.deepEqual(JSON.parse(readFileSync(path)), receipt)
})

test('receipt contract preserves a pending local verdict that cannot fit as posted', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ postError: true }, '1').status, 1)
  const receipt = JSON.parse(readFileSync(path))
  assert.equal(receipt.posted, false)
  const failed = Array.from({ length: 3160 }, (_, index) => `blocking_${index}`.padEnd(80, '_'))
  receipt.result = { state: 'failure', totals: 'T3160 A0 F3160 O0 N0 I0', failed }
  const limit = 256 * 1024
  let excess = Buffer.byteLength(JSON.stringify(receipt)) - limit
  for (let index = 0; excess > 0; index++) {
    const trim = Math.min(excess, 60)
    failed[index] = failed[index].slice(0, -trim)
    excess -= trim
  }
  const pending = JSON.stringify(receipt)
  assert.equal(Buffer.byteLength(pending), limit)
  assert.ok(Buffer.byteLength(JSON.stringify({
    ...receipt, posted: true, context: `Crew llmlint #1 · ${f.base}`,
  })) > limit)
  writeFileSync(path, pending)

  const retry = f.audit({}, '1')
  assert.equal(retry.status, 1)
  assert.match(retry.stderr, /Se puede reintentar/)
  assert.match(retry.stdout, /se conservó el veredicto local/)
  assert.deepEqual(f.statuses(), [])
  assert.equal(readFileSync(path, 'utf8'), pending)
})

test('evaluates again before deduplicating an unversioned receipt', t => {
  const f = fixture(t)
  assert.equal(f.audit({}, '1').status, 0)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const receipt = JSON.parse(readFileSync(path))
  delete receipt.version
  writeFileSync(path, JSON.stringify(receipt))
  assert.equal(f.audit({ failed: ['docs_match_implementation_extra'] }, '1').status, 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'failure'])
  assert.equal(f.judges(), 2)
  assert.equal(JSON.parse(readFileSync(path)).policy, receipt.policy)
})

test('reconciles a lost POST response after reevaluating an invalid receipt', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const failed = [advisoryRules[0]]
  assert.equal(f.audit({ failed, lostPostResponse: true }, '1').status, 1)
  const receipt = JSON.parse(readFileSync(path))
  assert.equal(receipt.posted, false)
  const published = f.statuses()
  assert.deepEqual(published.map(status => status.state), ['success'])
  writeFileSync(path, '{')

  const retry = f.audit({ failed }, '1')
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses(), published)
  assert.deepEqual(JSON.parse(readFileSync(path)), {
    ...receipt, posted: true, context: published[0].context,
  })
})

test('replaces an unverified previous success with a retryable error', t => {
  const f = fixture(t)
  assert.equal(f.audit({}, '1').status, 0)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const receipt = JSON.parse(readFileSync(path))
  delete receipt.version
  writeFileSync(path, JSON.stringify(receipt))

  for (const mode of ['malformed', 'crash']) {
    const run = f.audit({ mode }, '1')
    assert.equal(run.status, 1)
    assert.match(run.stdout, /error reintentable/)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error'])
    assert.equal(f.statuses()[1].context, `Crew llmlint #1 · ${f.base}`)
    assert.deepEqual(JSON.parse(readFileSync(path)), receipt)
  }
  assert.equal(f.audit({}, '1').status, 0)
  assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error', 'success'])
})

for (const corruption of ['invalid totals', 'invalid JSON']) {
  test(`blocks a previous success when the receipt has ${corruption} and reevaluation fails`, t => {
    const f = fixture(t)
    assert.equal(f.audit({}, '1').status, 0)
    const path = join(f.state, `1-${f.base}-${f.head}.json`)
    const receipt = JSON.parse(readFileSync(path))
    receipt.result.totals = 'T2 A1 F1 O0 N0 I0'
    const invalid = corruption === 'invalid JSON' ? '{' : JSON.stringify(receipt)
    writeFileSync(path, invalid)

    for (let retry = 0; retry < 2; retry++) {
      const run = f.audit({ mode: 'crash' }, '1')
      assert.equal(run.status, 1)
      assert.match(run.stderr, corruption === 'invalid JSON' ? /JSON inválida/ : /Veredicto local inválido/)
      assert.match(run.stdout, /error reintentable/)
      assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error'])
      assert.equal(f.statuses()[1].context, `Crew llmlint #1 · ${f.base}`)
      assert.equal(readFileSync(path, 'utf8'), invalid)
    }
    assert.equal(f.audit({}, '1').status, 0)
    assert.equal(f.audit({}, '1').status, 0)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error', 'success'])
    assert.equal(f.judges(), 4)
  })
}

test('publica reglas incumplidas con su identidad y sigue procesando la cola', t => {
  const f = fixture(t)
  const fresh = f.audit({ mode: 'failure', queue: true })
  assert.equal(fresh.status, 1)
  const cached = f.audit({}, '1')
  assert.equal(cached.status, 1)
  assert.match(cached.stdout, /reglas incumplidas.*example_rule.*ya registrada/)
  assert.equal(f.statuses().length, 2)
  const [failed, clean] = f.statuses()
  assert.equal(failed.state, 'failure')
  assert.equal(failed.context, `Crew llmlint #1 · ${f.base}`)
  assert.match(failed.description, new RegExp(f.base.slice(0, 12) + '.*T1.*F1.*example_rule'))
  assert.equal(clean.state, 'success')
  assert.equal(f.judges(), 2)
})

for (const mode of ['malformed', 'inconsistent', 'crash', 'timeout', 'overflow']) {
  test(`el error ${mode} es reintentable y la cola continúa`, t => {
    const f = fixture(t)
    const run = f.audit({ mode, queue: true })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /reintentar/)
    if (mode === 'timeout') assert.match(run.stderr, /excedió el tiempo/)
    assert.equal(f.audit({}, '1').status, 0)
    assert.equal(f.judges(), 3)
    assert.deepEqual(f.statuses().map(status => status.state), ['error', 'success', 'success'])
  })
}

test('receipt contract acepta una revisión de scripts, evals y cambios sin reglas aplicables', t => {
  const f = fixture(t, { scopeOnly: true })
  const run = f.audit({ mode: 'uncovered' }, '1')
  assert.equal(run.status, 0, run.stderr)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
  assert.match(f.statuses()[0].description, /T0 A0 F0/)
})

test('termina el grupo huérfano del juez fallido y procesa el siguiente PR', t => {
  const f = fixture(t)
  try {
    const run = f.audit({ mode: 'orphan', queue: true })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /no completó la evaluación/)
    assert(f.events().some(event => event.descendant))
    assert.equal(f.judges(), 2)
    assert.deepEqual(f.statuses().map(status => status.state), ['error', 'success'])
  } catch (error) {
    const pid = f.events().find(event => event.descendant)?.descendant
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (cleanupError) {
        if (cleanupError.code !== 'ESRCH') throw cleanupError
      }
    }
    throw error
  }
})

test('termina el grupo huérfano después de recibir un veredicto válido', async t => {
  const f = fixture(t)
  try {
    const run = f.audit({ mode: 'orphan-success', queue: true })
    assert.equal(run.status, 0, run.stderr)
    assert(f.events().some(event => event.descendant))
    assert.equal(f.judges(), 2)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'success'])
    const heartbeat = f.heartbeat()
    await delay(350)
    assert.equal(f.heartbeat(), heartbeat)
  } finally {
    const pid = f.events().find(event => event.descendant)?.descendant
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
  }
})

test('materializa solo los dos workflows permitidos como datos inertes', t => {
  const f = fixture(t, { workflowInputs: true })
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
})

test('conserva solo ubicaciones seguras en el recibo privado al reintentar un fallo', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const violations = [
    { file: 'src/sample.js', line: 1, message: 'private message' },
    ...['src/../src/sample.js', './src/sample.js', '/src/sample.js', 'src//sample.js',
      '.git/HEAD', 'src/.codex/config.toml', 'src', 'src/missing.js', 'src/\x1b[31m.js']
      .map(file => ({ file, line: 1 })),
    ...[0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER].map(line => ({ file: 'src/sample.js', line })),
    {},
  ]
  const first = f.audit({ mode: 'failure', postError: true, violations }, '1')
  assert.equal(first.status, 1)
  const pending = JSON.parse(readFileSync(path))
  assert.equal(pending.posted, false)
  const repository = 'fyso-dev/crew-factory'
  const pr = { repository, number: 1, sha: f.head }
  const facts = [{ name: 'Crew llmlint #{pr} · {baseSha}', conclusion: 'FAILURE' }]
  const advisories = target => llmlintAdvisories(f.root, target, f.base, facts, ['src/sample.js'], f.home)
  assert.equal(pending.repository, repository)
  assert.equal(advisories(pr), null)
  assert.deepEqual(pending.result.locations, { example_rule: [{ file: 'src/sample.js', line: 1 }] })
  const retry = f.audit({}, '1')
  assert.equal(retry.status, 1)
  const posted = JSON.parse(readFileSync(path))
  assert.equal(posted.posted, true)
  assert.equal(posted.repository, repository)
  assert.deepEqual(advisories(pr), {
    ids: ['example_rule'], locations: [{ rule: 'example_rule', file: 'src/sample.js', line: 1 }],
  })
  assert.equal(advisories({ ...pr, repository: 'fyso/dev-crew-factory' }), null)
  assert.deepEqual(posted.result, pending.result)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
  assert.doesNotMatch(JSON.stringify(f.events()) + first.stdout + first.stderr + retry.stdout + retry.stderr,
    /src\/sample\.js|private message|private rationale|missing\.js/)
  assert.doesNotMatch(JSON.stringify(posted), /raw private|private message|private rationale|missing\.js/)

  delete posted.repository
  writeFileSync(path, JSON.stringify(posted))
  assert.equal(advisories(pr), null)
  const reevaluated = f.audit({ mode: 'failure', violations: [violations[0]] }, '1')
  assert.match(reevaluated.stderr, /Se vuelve a evaluar/)
  posted.repository = repository
  assert.deepEqual(JSON.parse(readFileSync(path)), posted)
  assert.deepEqual(advisories(pr), {
    ids: ['example_rule'], locations: [{ rule: 'example_rule', file: 'src/sample.js', line: 1 }],
  })
  assert.equal(f.statuses().length, 1)

  delete posted.result.locations
  writeFileSync(path, JSON.stringify(posted))
  assert.match(f.audit({}, '1').stdout, /ya registrada/)
  assert.equal(f.judges(), 2)
})

test('reintenta una publicación interrumpida sin repetir el juicio', t => {
  const f = fixture(t)
  assert.equal(f.audit({ postError: true }, '1').status, 1)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

test('recupera una publicación aceptada cuya respuesta se perdió', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  assert.equal(f.audit({ lostPostResponse: true }, '1').status, 1)
  assert.equal(JSON.parse(readFileSync(path)).posted, false)
  assert.equal(f.statuses().length, 1)

  assert.equal(f.audit({ statusLookupError: true }, '1').status, 1)
  assert.equal(JSON.parse(readFileSync(path)).posted, false)
  const retried = f.audit({}, '1')
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(JSON.parse(readFileSync(path)).posted, true)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

test('reintenta la consulta final fallida sin repetir el juicio', t => {
  const f = fixture(t)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const failedLookup = f.audit({ lookupError: true }, '1')
  assert.equal(failedLookup.status, 1)
  assert.match(failedLookup.stderr, /Falló gh/)
  assert.deepEqual(f.statuses(), [])
  assert.equal(JSON.parse(readFileSync(path)).posted, false)

  const retried = f.audit({}, '1')
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
  assert.equal(JSON.parse(readFileSync(path)).posted, true)
})

test('una consulta que devuelve otro PR no autoriza la publicación', t => {
  const f = fixture(t)
  const invalid = f.audit({ wrongPr: true }, '1')
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /Respuesta de PR inválida/)
  assert.deepEqual(f.statuses(), [])
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => status.context), [`Crew llmlint #1 · ${f.base}`])
})

test('reconcilia un pendiente ausente del listado abierto y vuelve a evaluar si se reabre', t => {
  const f = fixture(t)
  assert.equal(f.audit({ lookupError: true }, '1').status, 1)
  assert.equal(f.audit({ closed: true }).status, 0)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses(), [])
  assert(!readdirSync(f.state).some(name => name.endsWith('.json')))
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
})

for (const missing of ['receipt', 'version', 'policy']) {
  test(`blocks an unverified success on a base-policy mismatch without ${missing}`, async t => {
    const f = fixture(t)
    assert.equal(f.audit({}, '1').status, 0)
    const path = join(f.state, ['1', f.base, f.head].join('-') + '.json')
    const record = JSON.parse(readFileSync(path))
    if (missing === 'receipt') {
      rmSync(path)
    } else {
      delete record[missing]
      writeFileSync(path, JSON.stringify(record))
    }

    const policy = join(f.root, 'llmlint.yml')
    writeFileSync(policy, readFileSync(policy, 'utf8') + '\n# Otra política aprobada\n')
    f.git('add', 'llmlint.yml')
    f.git('commit', '-m', 'approve changed policy')
    const changed = await f.launch(['1']).done
    assert.equal(changed.status, 1, changed.stderr)
    assert.match(changed.stderr, /política de la base difiere/)
    if (missing === 'receipt') assert.equal(existsSync(path), false)
    else assert.deepEqual(JSON.parse(readFileSync(path)), record)
    assert.deepEqual(f.statuses().map(status => [status.state, status.context]), [
      ['success', `Crew llmlint #1 · ${f.base}`],
      ['error', `Crew llmlint #1 · ${f.base}`],
    ])

    f.git('revert', '--no-edit', 'HEAD')
    const restored = await f.launch(['1']).done
    assert.equal(restored.status, 0, restored.stderr)
    assert.match(restored.stdout, /aprobado/)
    assert.doesNotMatch(restored.stdout, /ya registrada/)
    assert.match(JSON.parse(readFileSync(path)).policy, /^[a-f0-9]{64}$/)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error', 'success'])
    assert.equal(f.judges(), 2)
  })
}

test('vuelve a evaluar un pendiente sin huella de política', t => {
  const f = fixture(t)
  assert.equal(f.audit({ lookupError: true, mode: 'failure' }, '1').status, 1)
  const path = join(f.state, `1-${f.base}-${f.head}.json`)
  const record = JSON.parse(readFileSync(path))
  delete record.policy
  writeFileSync(path, JSON.stringify(record))

  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 2)
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
})

test('rechaza argumentos inválidos antes de consultar GitHub', t => {
  const f = fixture(t)
  assert.match(f.audit({}, '-1').stderr, /Uso:/)
  assert.deepEqual(f.events(), [])
})

test('rechaza un enlace del PR antes de iniciar el juez', t => {
  const f = fixture(t, { symlink: true })
  const run = f.audit({}, '1')
  assert.equal(run.status, 1)
  assert.match(run.stderr, /enlaces/)
  assert.equal(f.judges(), 0)
  assert.equal(f.statuses()[0].state, 'error')
})

function abandonedLock(f, pid) {
  const path = join(f.home, '.crew-audit-prs-fyso-dev-crew-factory', 'pass.lock')
  mkdirSync(path, { recursive: true, mode: 0o700 })
  writeFileSync(join(path, 'owner'), 'owner-2147483647-aB123z')
  if (pid) writeFileSync(join(path, 'judge'), String(pid))
}

test('retoma la auditoría si el proceso que dejó el bloqueo ya terminó', t => {
  const f = fixture(t)
  abandonedLock(f)
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
})

test('conserva el bloqueo mientras sobrevive el grupo del juez', async t => {
  const f = fixture(t)
  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true, stdio: 'ignore',
  })
  const exited = once(worker, 'exit')
  await once(worker, 'spawn')
  try {
    abandonedLock(f, worker.pid)
    assert.match(f.audit({}, '1').stdout, /Auditoría ocupada/)
    assert.equal(f.judges(), 0)
  } finally {
    process.kill(-worker.pid, 'SIGKILL')
    await exited
  }
  assert.equal(f.audit({}, '1').status, 0)
  assert.equal(f.judges(), 1)
})

test('solo una ejecución concurrente adquiere el bloqueo de la pasada', async t => {
  const f = fixture(t)
  abandonedLock(f)
  f.configure({ hold: true })
  const attempts = [f.launch(['1']), f.launch(['1'])]
  try {
    const first = await Promise.race(attempts.map(run => run.done))
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /Auditoría ocupada/)
  } finally {
    f.release()
    await Promise.all(attempts.map(run => run.done))
  }
  const results = await Promise.all(attempts.map(run => run.done))
  assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
  assert.equal(results.filter(run => /aprobado/.test(run.stdout)).length, 1)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

async function until(predicate) {
  for (let attempt = 0; attempt < 1200; attempt++) {
    if (predicate()) return
    await delay(25)
  }
  assert.fail('La CLI no produjo el resultado esperado.')
}

test('publica el veredicto pendiente tras reiniciar la CLI sin repetir el juicio', async t => {
  const f = fixture(t)
  f.configure({ hold: true })
  const run = f.launch(['1'])
  let group
  try {
    await until(() => {
      assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
      return f.judges() === 1
    })
    group = Number(readFileSync(join(f.state, 'pass.lock', 'judge'), 'utf8'))
  } finally {
    run.child.kill('SIGKILL')
    await run.done
    f.release()
  }
  await until(() => {
    try {
      process.kill(group, 0)
      return false
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
      return true
    }
  })
  assert.equal(f.statuses().length, 0)
  const retry = f.audit({}, '1')
  assert.equal(retry.status, 0, retry.stderr)
  assert.match(retry.stdout, /aprobado/)
  assert.equal(f.judges(), 1)
  assert.deepEqual(f.statuses().map(status => [status.context, status.state]), [
    [`Crew llmlint #1 · ${f.base}`, 'success'],
  ])
  assert.match(f.audit({}, '1').stdout, /ya registrada/)
  assert.equal(f.judges(), 1)
  assert.equal(f.statuses().length, 1)
})

test('vence el plazo del juez aunque muera el supervisor', async t => {
  const f = fixture(t)
  f.configure({ mode: 'timeout' })
  const run = f.launch(['1'], '15000')
  const judgeFile = join(f.state, 'pass.lock', 'judge')
  let group
  try {
    await until(() => {
      assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
      return f.judges() === 1
    })
    group = Number(readFileSync(judgeFile, 'utf8'))
  } finally {
    run.child.kill('SIGKILL')
    await run.done
  }
  await until(() => {
    try {
      process.kill(group, 0)
      return false
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
      return true
    }
  })
  f.configure({})
  const retry = await f.launch(['1']).done
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
  assert.equal(f.judges(), 2)
  const [retired] = readdirSync(f.state).filter(name => name.startsWith('retired-'))
  assert(retired)
  assert(!existsSync(join(f.state, retired, 'workspace')))
  assert.deepEqual(f.statuses().map(status => status.state), ['success'])
})

test('omite publicar si cambia la política aprobada durante el juicio', async t => {
  const f = fixture(t)
  f.configure({ hold: true })
  const run = f.launch(['1'])
  try {
    await until(() => {
      assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
      return f.judges() === 1
    })
    const path = join(f.root, 'llmlint.pr.yml')
    writeFileSync(path, readFileSync(path, 'utf8') + '\n# Nueva política aprobada\n')
    f.git('add', 'llmlint.pr.yml')
    f.git('commit', '-m', 'approve changed policy')
  } finally {
    f.release()
    await run.done
  }
  const result = await run.done
  assert.equal(result.status, 1)
  assert.match(result.stderr, /cambió la política aprobada/)
  assert.deepEqual(f.statuses(), [])
  assert.equal(f.judges(), 1)
})

test('watch relee la política de HEAD y coteja la base aunque exista un veredicto', async t => {
  const f = fixture(t)
  f.configure({})
  const watch = f.launch(['--watch'])
  try {
    await until(() => {
      assert.equal(f.events().find(event => event.fakeAssertion)?.fakeAssertion, undefined)
      return f.statuses().some(status => status.state === 'success')
    })
    const path = join(f.root, 'llmlint.pr.yml')
    writeFileSync(path, readFileSync(path, 'utf8') + '\n# Nueva política aprobada\n')
    f.git('add', 'llmlint.pr.yml')
    f.git('commit', '-m', 'approve changed policy')
    await until(() => f.statuses().at(-1)?.state === 'error' &&
      watch.stderr().includes('política de la base difiere'))
    const previousOutput = watch.stdout().length
    f.git('revert', '--no-edit', 'HEAD')
    await until(() => watch.stdout().slice(previousOutput).includes('revisión ya registrada'))
    assert.equal(f.judges(), 1)
    assert.deepEqual(f.statuses().map(status => status.state), ['success', 'error', 'success'])
  } finally {
    watch.child.kill()
    await watch.done
  }
})
