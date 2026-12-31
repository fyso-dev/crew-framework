import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { auditIssues } from '../scripts/audit-issues.mjs'
import { install, runScheduled, schedulePaths, schedulePlist, status, uninstall } from '../scripts/schedule-audit.mjs'

const script = fileURLToPath(new URL('../scripts/audit-issues.mjs', import.meta.url))
const scheduler = fileURLToPath(new URL('../scripts/schedule-audit.mjs', import.meta.url))
const gitEnv = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
}

// Each fake records its call and answers from scenario.json. None reaches a real service.
const fake = `#!${process.execPath}
const fs = require('fs')
const path = require('path')
const name = path.basename(process.argv[1])
const args = process.argv.slice(2)
const dir = path.dirname(process.argv[1])
const scenario = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json')))
const input = args.includes('--body-file') ? fs.readFileSync(0, 'utf8') : undefined
const log = path.join(dir, name + '.jsonl')
const call = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').length - 1 : 0
fs.appendFileSync(log, JSON.stringify({ args, input }) + '\\n')
if (name === 'launchctl' && args[0] === 'print') process.exitCode = scenario.print || 0
if (name === 'npx') {
  const run = scenario.runs[call]
  process.stdout.write(run.stdout)
  process.exitCode = run.code
}
if (name === 'gh') {
  if (args[0] === 'issue' && args[1] === 'list') console.log(JSON.stringify(scenario.issues || []))
  if (args[0] === 'label' && args[1] === 'list') console.log(JSON.stringify(scenario.labels || []))
  if (args[1] === 'create') console.log('https://example.invalid/issues/1')
}
`

// One executable shared through links: macOS scans every new executable on its first run.
const master = mkdtempSync(join(tmpdir(), 'fake-'))
writeFileSync(join(master, 'fake'), fake, { mode: 0o755 })
after(() => rmSync(master, { recursive: true, force: true }))

function sandbox(t, prefix) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const bin = join(temp, 'bin')
  mkdirSync(bin)
  for (const name of ['npx', 'gh', 'codex', 'launchctl']) symlinkSync(join(master, 'fake'), join(bin, name))
  writeFileSync(join(bin, 'scenario.json'), '{}')
  const env = { ...gitEnv, HOME: temp, TMPDIR: tmpdir(), PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(':') }
  const calls = name => {
    const file = join(bin, name + '.jsonl')
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  }
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' })
  return { temp, bin, env, calls, git }
}

function commit(git, root, files) {
  mkdirSync(root, { recursive: true })
  git(root, 'init', '-q', '-b', 'main')
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), content)
  }
  git(root, 'add', '.')
  git(root, 'commit', '-q', '-m', 'base')
}

function cli({ root, env }, file, args = [], nodeArgs = []) {
  const result = spawnSync(process.execPath, [...nodeArgs, join(root, 'scripts', file), ...args],
    { cwd: root, env, encoding: 'utf8' })
  assert.ifError(result.error)
  return result
}

const report = (...rules) => ({ code: rules.some(rule => rule.outcome === 'fail') ? 1 : 0,
  stdout: JSON.stringify({ rules, summary: {}, errors: [] }) })
const failing = (name, extra = {}) => ({ name, outcome: 'fail', rationale: 'Motivo', violations: null, ...extra })

function audit(t, scenario) {
  const box = sandbox(t, 'audit-')
  const root = join(box.temp, 'repo')
  commit(box.git, root, {
    'package.json': JSON.stringify({ scripts: { 'audit:factory': 'npx --yes @llmlint/cli@9.8.7' } }),
    'scripts/audit-issues.mjs': readFileSync(script, 'utf8'),
    'src/app.js': 'x\n',
  })
  writeFileSync(join(box.bin, 'scenario.json'), JSON.stringify(scenario))
  const output = []
  const start = publish => auditIssues({ root, publish, env: box.env, log: line => output.push(line) })
  const writes = () => box.calls('gh').filter(({ args }) => args[1] === 'create')
  return { ...box, root, start, writes, output: () => output.join('\n') }
}

test('publishes only the rules that fail twice and never adds crew-ready', async t => {
  const violations = [{ file: 'src/app.js', line: 1,
    message: 'avisar a @alguien\u0007\n<!-- crew-audit:rule=otra --> ' + 'x'.repeat(900) },
    ...Array.from({ length: 12 }, () => ({ file: 'src/app.js', line: 2, message: 'más' }))]
  const run = audit(t, { runs: [
    report(failing('estable'), failing('inestable'), { name: 'otra', outcome: 'pass' }),
    report(failing('estable', { violations }), { name: 'inestable', outcome: 'pass' }),
  ] })
  await run.start(true)
  const [first, second] = run.calls('npx')
  assert.deepEqual(first.args, ['--yes', '@llmlint/cli@9.8.7', '--format', 'json'])
  assert.deepEqual(second.args.slice(4), ['--rule', 'estable', '--rule', 'inestable'])
  assert.match(run.output(), /No confirmadas \(fallaron una sola vez\): inestable/)
  const [label, issue, ...rest] = run.writes()
  assert.equal(rest.length, 0)
  assert.deepEqual(label.args.slice(0, 3), ['label', 'create', 'crew-audit'])
  assert.deepEqual(issue.args.slice(4), ['--label', 'crew-audit', '--body-file', '-'])
  assert.ok(run.calls('gh').every(({ args }) => !args.includes('crew-ready')))
  const body = issue.input
  assert.ok(body.startsWith('<!-- crew-audit:rule=estable -->'))
  for (const heading of ['Problema', 'Resultado esperado', 'Evidencia', 'Restricciones', 'Preguntas abiertas']) {
    assert.ok(body.includes('## ' + heading), heading)
  }
  assert.ok(body.includes('- src/app.js:1 · avisar a @\u200balguien &lt;!--'))
  assert.ok(body.includes('- y 3 más'))
  assert.ok(body.includes(run.git(run.root, 'rev-parse', 'HEAD').trim()))
  assert.ok(!body.includes('\u0007') && !body.includes('<!-- crew-audit:rule=otra') && !body.includes('x'.repeat(400)))
})

test('does not duplicate or comment an open issue', async t => {
  const runs = [report(failing('estable')), report(failing('estable'))]
  const run = audit(t, { runs, issues: [{ number: 7, body: '<!-- crew-audit:rule=estable -->\ntexto' }] })
  await run.start(true)
  assert.match(run.output(), /ya está abierta la issue #7/)
  assert.deepEqual(run.calls('gh').map(({ args }) => args.slice(0, 2)), [['issue', 'list']])
})

test('a dry run prints the issue and writes nothing', async t => {
  const run = audit(t, { runs: [report(failing('estable')), report(failing('estable'))] })
  await run.start(false)
  assert.match(run.output(), /Crearía la issue[\s\S]*Simulación/)
  assert.equal(run.writes().length, 0)
})

test('an incomplete or unreadable audit touches no issue', async t => {
  const fail = report(failing('estable'))
  const errored = report({ name: 'estable', outcome: 'errored' })
  for (const runs of [[{ ...fail, code: 2 }], [{ code: 0, stdout: 'no es json' }], [errored],
    [fail, { ...fail, code: 2 }], [{ ...report(), code: 1 }]]) {
    const run = audit(t, { runs })
    await assert.rejects(run.start(true), /llmlint/)
    assert.equal(run.calls('gh').length, 0)
  }
})

test('publishes only locations for committed secrets', async t => {
  const secret = 'ghp_SECRETVALUE123'
  const found = failing('no_committed_secrets', { rationale: 'Vale ' + secret, violations: [
    { file: 'src/app.js', line: 1, message: 'token ' + secret },
    { file: secret, line: 2, message: secret },
  ] })
  const run = audit(t, { runs: [report(found), report(found)] })
  await run.start(false)
  await run.start(true).catch(() => {})
  assert.match(run.output(), /- src\/app\.js:1\n- \(ruta no reconocida\):2\n/)
  assert.ok(!run.output().includes(secret))
})

test('the command exits 2 on a wrong argument without calling anything', t => {
  const box = sandbox(t, 'audit-')
  const result = spawnSync(process.execPath, [script, '--publicar'], { env: box.env, encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /Uso:/)
  assert.equal(box.calls('npx').length, 0)
})

test('audit CLI previews the issue without writing to GitHub', t => {
  const run = audit(t, { runs: [report(failing('estable')), report(failing('estable'))] })
  const result = cli(run, 'audit-issues.mjs')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Crearía la issue «Auditoría: no se cumple la regla estable»/)
  assert.match(result.stdout, /<!-- crew-audit:rule=estable -->[\s\S]*Simulación/)
  assert.deepEqual(run.calls('gh').map(({ args }) => args.slice(0, 2)), [['issue', 'list']])
})

test('audit CLI publishes only the new confirmed issue with the audit label', t => {
  const run = audit(t, {
    runs: [
      report(failing('estable'), failing('duplicada'), failing('inestable')),
      report(failing('estable'), failing('duplicada'), { name: 'inestable', outcome: 'pass' }),
    ],
    issues: [{ number: 7, body: '<!-- crew-audit:rule=duplicada -->' }],
    labels: [{ name: 'crew-audit' }],
  })
  const result = cli(run, 'audit-issues.mjs', ['--publish'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /duplicada: ya está abierta la issue #7/)
  assert.match(result.stdout, /estable: issue creada https:\/\/example\.invalid\/issues\/1/)
  assert.deepEqual(run.calls('gh').map(({ args }) => args.slice(0, 2)),
    [['issue', 'list'], ['label', 'list'], ['issue', 'create']])
  const [issue] = run.writes()
  assert.deepEqual(issue.args, ['issue', 'create', '--title', 'Auditoría: no se cumple la regla estable',
    '--label', 'crew-audit', '--body-file', '-'])
  assert.ok(issue.input.startsWith('<!-- crew-audit:rule=estable -->'))
})

test('audit CLI fails without touching GitHub when a report is malformed or a rerun errors', t => {
  const fail = report(failing('estable'))
  for (const [runs, message] of [
    [[{ code: 0, stdout: 'no es json' }], /llmlint no devolvió un JSON válido/],
    [[fail, { code: 2, stdout: '' }], /llmlint no completó la auditoría/],
  ]) {
    const run = audit(t, { runs })
    const result = cli(run, 'audit-issues.mjs', ['--publish'])
    assert.equal(result.status, 2, result.stderr)
    assert.match(result.stderr, message)
    assert.deepEqual(run.calls('gh'), [])
  }
})

test('the launchd job runs Mondays at 09:00 and escapes its values', () => {
  const home = '/Users/a&b<c>'
  const xml = schedulePlist({ home, tools: ['/n/bin/node', '/n/bin/npx', '/usr/bin/git', '/g/bin/gh', '/c/bin/codex'] })
  assert.ok(!xml.includes('a&b<c>') && xml.includes('<string>/Users/a&amp;b&lt;c&gt;</string>'))
  assert.match(xml, /<string>\/n\/bin:\/usr\/bin:\/g\/bin:\/c\/bin:\/bin:\/usr\/sbin:\/sbin<\/string>/)
  assert.match(xml, /Weekday<\/key><integer>1<[\s\S]*Hour<\/key><integer>9<[\s\S]*Minute<\/key><integer>0</)
  assert.match(xml, /repo\/factory\/scripts\/schedule-audit\.mjs<\/string>\n\s*<string>run</)
  assert.ok(!xml.includes('RunAtLoad') && !/TOKEN/i.test(xml))
})

function schedule(t, files) {
  const box = sandbox(t, 'schedule-')
  const root = join(box.temp, 'source')
  const home = join(box.temp, 'home')
  mkdirSync(home)
  commit(box.git, root, files)
  box.git(root, 'remote', 'add', 'origin', root)
  const options = { root, home, env: box.env, platform: 'darwin', uid: 501, log: () => {} }
  return { ...box, root, home, options }
}

test('install refuses until main has the scripts and leaves nothing behind', t => {
  const { home, options, calls } = schedule(t, { 'README.md': 'x' })
  assert.throws(() => install(options), /todavía no tiene factory\/scripts\/audit-issues\.mjs/)
  assert.deepEqual(readdirSync(home), [])
  assert.equal(calls('launchctl').length, 0)
  assert.throws(() => install({ ...options, platform: 'linux' }), /macOS/)
})

test('install clones main and the weekly run only works inside that clone', t => {
  const { root, home, env, options, calls } = schedule(t, {
    'factory/scripts/audit-issues.mjs': 'process.exit(process.argv[2] === "--publish" ? 0 : 1)\n',
    'factory/scripts/schedule-audit.mjs': '',
  })
  install(options)
  const { repo, plist } = schedulePaths(home)
  assert.ok(readFileSync(plist, 'utf8').includes(repo))
  assert.deepEqual(calls('launchctl').at(-1).args, ['bootstrap', 'gui/501', plist])
  assert.throws(() => runScheduled({ root, home, env }), /clon dedicado/)
  writeFileSync(join(repo, 'factory/scripts/audit-issues.mjs'), 'process.exit(1)\n')
  assert.equal(runScheduled({ root: join(repo, 'factory'), home, env, log: () => {} }), 0)
})

test('install checks out main when the remote default branch lacks its scripts', t => {
  const box = sandbox(t, 'schedule-')
  const origin = join(box.temp, 'origin')
  const home = join(box.temp, 'home')
  const root = join(box.temp, 'source')
  mkdirSync(home)
  commit(box.git, origin, {
    'factory/scripts/audit-issues.mjs': 'main audit\n',
    'factory/scripts/schedule-audit.mjs': 'main schedule\n',
  })
  box.git(origin, 'switch', '-q', '--orphan', 'default')
  writeFileSync(join(origin, 'README.md'), 'default branch\n')
  box.git(origin, 'add', 'README.md')
  box.git(origin, 'commit', '-q', '-m', 'default branch without audit entrypoints')
  mkdirSync(root)
  box.git(root, 'init', '-q', '-b', 'main')
  box.git(root, 'remote', 'add', 'origin', origin)
  const options = { root, home, env: box.env, platform: 'darwin', uid: 501, log: () => {} }

  install(options)

  const { repo, plist } = schedulePaths(home)
  assert.equal(box.git(repo, 'branch', '--show-current').trim(), 'main')
  assert.equal(readFileSync(join(repo, 'factory/scripts/audit-issues.mjs'), 'utf8'), 'main audit\n')
  assert.equal(readFileSync(join(repo, 'factory/scripts/schedule-audit.mjs'), 'utf8'), 'main schedule\n')
  assert.deepEqual(box.calls('launchctl').at(-1).args, ['bootstrap', 'gui/501', plist])
})

test('install rejects a reused checkout missing a main entrypoint without changing local edits', t => {
  const { root, home, options, git, env, calls } = schedule(t, {
    'factory/scripts/audit-issues.mjs': 'audit\n',
    'factory/scripts/schedule-audit.mjs': 'schedule\n',
  })
  const repo = schedulePaths(home).repo
  mkdirSync(dirname(repo), { recursive: true })
  git(root, 'clone', '--quiet', '--branch', 'main', '--', root, repo)
  writeFileSync(join(repo, 'factory/scripts/audit-issues.mjs'), 'user edit\n')
  rmSync(join(repo, 'factory/scripts/schedule-audit.mjs'))
  const before = readFileSync(join(repo, 'factory/scripts/audit-issues.mjs'), 'utf8')

  assert.throws(() => install(options), error => {
    assert.ok(error.message.includes(join(repo, 'factory/scripts/schedule-audit.mjs')))
    assert.match(error.message, /restaurá solo ese archivo desde origin\/main/i)
    assert.match(error.message, /corregí sus permisos de lectura/i)
    return true
  })

  assert.equal(readFileSync(join(repo, 'factory/scripts/audit-issues.mjs'), 'utf8'), before)
  assert.ok(!existsSync(join(repo, 'factory/scripts/schedule-audit.mjs')))
  mkdirSync(join(repo, 'factory/scripts/schedule-audit.mjs'))
  assert.throws(() => install(options), /no es un archivo regular legible/)
  assert.equal(calls('launchctl').length, 0)
  assert.ok(existsSync(repo))
  assert.equal(env.HOME, dirname(home))
})

function scheduled(t, scenario = {}) {
  const box = sandbox(t, 'schedule-')
  writeFileSync(join(box.bin, 'scenario.json'), JSON.stringify(scenario))
  const output = []
  const options = { home: box.temp, env: box.env, platform: 'darwin', uid: 501, log: line => output.push(line) }
  return { ...box, ...schedulePaths(box.temp), options, output }
}

const service = 'gui/501/dev.fyso.crew-framework-factory-audit'

test('schedule CLI installs, reports status and uninstalls using the fake launchctl', t => {
  const box = schedule(t, {
    'factory/scripts/audit-issues.mjs': readFileSync(script, 'utf8'),
    'factory/scripts/schedule-audit.mjs': readFileSync(scheduler, 'utf8'),
  })
  const env = { ...box.env, HOME: box.home }
  const nodeArgs = []
  if (process.platform !== 'darwin') {
    const preload = join(box.temp, 'darwin.cjs')
    writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' })\n")
    nodeArgs.push('--require', preload)
  }
  const invoke = action => {
    const result = cli({ root: join(box.root, 'factory'), env }, 'schedule-audit.mjs', [action], nodeArgs)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const { repo, plist, log } = schedulePaths(box.home)
  const domain = 'gui/' + process.getuid()
  const target = domain + '/dev.fyso.crew-framework-factory-audit'
  const scenario = join(box.bin, 'scenario.json')
  writeFileSync(scenario, '{"print":113}')
  const installed = invoke('install')
  assert.match(installed, /Auditoría programada para los lunes a las 09:00/)
  assert.ok(installed.includes('Plist: ' + plist))
  assert.ok(readFileSync(plist, 'utf8').includes(join(repo, 'factory/scripts/schedule-audit.mjs')))
  assert.ok(existsSync(join(repo, 'factory/scripts/audit-issues.mjs')))

  writeFileSync(scenario, '{}')
  const statusOutput = invoke('status')
  assert.match(statusOutput, /dev\.fyso\.crew-framework-factory-audit: cargado/)
  assert.ok(statusOutput.includes('Sin log todavía: ' + log))
  assert.ok(invoke('uninstall').includes('Auditoría programada desinstalada. El clon sigue en ' + repo))
  assert.ok(!existsSync(plist) && existsSync(repo))
  assert.deepEqual(box.calls('launchctl').map(({ args }) => args),
    [['print', target], ['bootstrap', domain, plist], ['print', target], ['print', target], ['bootout', target]])
})

test('status reports whether launchd has the job and handles a missing log', t => {
  for (const [print, state] of [[0, 'cargado'], [113, 'no cargado']]) {
    const { log, options, output, calls } = scheduled(t, { print })
    status(options)
    assert.deepEqual(output, ['dev.fyso.crew-framework-factory-audit: ' + state, 'Sin log todavía: ' + log])
    assert.deepEqual(calls('launchctl').map(({ args }) => args), [['print', service]])
  }
})

test('status prints the last 20 log lines without control characters', t => {
  const { log, options, output } = scheduled(t)
  mkdirSync(dirname(log), { recursive: true })
  const lines = Array.from({ length: 24 }, (_, index) => 'línea ' + index)
  writeFileSync(log, [...lines, 'a\u001b[31m\u0007b\r\u009bc\td', ''].join('\n'))
  status(options)
  assert.deepEqual(output.slice(1), ['Últimas líneas de ' + log + ':', ...lines.slice(5), 'a [31m b  c\td'])
})

test('uninstall boots out only a loaded job, removes the plist and keeps the clone', t => {
  for (const [print, actions] of [[0, ['print', 'bootout']], [113, ['print']]]) {
    const { repo, plist, options, output, calls } = scheduled(t, { print })
    mkdirSync(repo, { recursive: true })
    mkdirSync(dirname(plist), { recursive: true })
    writeFileSync(plist, 'x')
    uninstall(options)
    assert.deepEqual(calls('launchctl').map(({ args }) => args), actions.map(action => [action, service]))
    assert.ok(!existsSync(plist) && existsSync(repo))
    assert.deepEqual(output, ['Auditoría programada desinstalada. El clon sigue en ' + repo])
  }
})
