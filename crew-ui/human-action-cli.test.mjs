// End-to-end tests of `crew actions`. The owner is simulated by a pseudo-terminal harness (Python) that runs the real CLI
// as an orphaned process, typing into a real tty. No production bypass exists: refusals are asserted with pipes, markers and a fake agent ancestor.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, constants, cpSync, existsSync, mkdirSync, openSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { proposeHumanAction, getHumanAction } from './human-actions.mjs'
import { inertStep } from '../tests/fixtures/human-action.mjs'
import { escapeText, quote } from './human-action-preview.mjs'
import { digestOf } from './human-action-schema.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const crew = join(root, 'crew.mjs')
const python = spawnSync('python3', ['-I', '-c', 'import pty, os; os.waitstatus_to_exitcode'], {stdio: 'ignore'}).status === 0
const skip = python ? false : 'python3 with pty is required to simulate the owner terminal'
const future = '2099-01-01T00:00:00Z'
const creator = {session: 'dev-session', role: 'developer'}
const markerCases = [
  {key: 'CREW_SESSION', value: 'x1', ownerPty: true},
  {key: 'CREW_AGENT', value: 'x1', ownerPty: true},
  {key: 'CREW_MODEL', value: '', ownerPty: true, bothVerbs: true, stateRoot: true},
  {key: 'CLAUDECODE', value: '', ownerPty: true, bothVerbs: true, stateRoot: true},
  {key: 'CLAUDE_CODE_ENTRYPOINT', value: '', ownerPty: true},
  {key: 'CLAUDE_CODE_SESSION_ID', value: '', ownerPty: true},
  {key: 'CODEX_SANDBOX', value: '', ownerPty: true},
  {key: 'CODEX_THREAD_ID', value: '', ownerPty: true},
  {key: 'CODEX_CI', value: '', ownerPty: true},
  {key: 'CREW_SESSION', value: '', bothVerbs: true, stateRoot: true, roleCheck: true},
  {key: 'CREW_AGENT', value: '', bothVerbs: true, stateRoot: true, roleCheck: true},
  {key: 'CREW_AGENT', value: 'tool-maker', bothVerbs: true, stateRoot: true, roleCheck: true},
  {key: 'CREW_SESSION', value: 'agent-1', bothVerbs: true, stateRoot: true},
]
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'crew-actions-cli-')))
test.after(() => rmSync(scratch, {recursive: true, force: true}))

const harness = join(scratch, 'pty-harness.py')
writeFileSync(harness, `
import fcntl, json, os, pty, re, select, subprocess, sys, termios, time
spec = json.load(open(sys.argv[1]))
def finish(result):
    tmp = spec['out'] + '.tmp'
    open(tmp, 'w').write(json.dumps(result))
    os.rename(tmp, spec['out'])
if spec.get('orphan'):
    # Leave the caller's process tree, as a person's own terminal would be.
    if os.fork():
        deadline = time.time() + spec['timeout'] + 10
        while time.time() < deadline and not os.path.exists(spec['out']):
            time.sleep(0.05)
        sys.exit(0)
    os.setsid()
    if os.fork():
        os._exit(0)
# A pty pair and a plain Popen with bounded reads and waits: no pty.spawn or pty.fork, which can hang on macOS.
master, slave = pty.openpty()
def controlling_terminal():
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
child = subprocess.Popen(spec['argv'], cwd=spec['cwd'], env=spec['env'], stdin=slave, stdout=slave, stderr=slave,
                         close_fds=True, start_new_session=True, preexec_fn=controlling_terminal)
os.close(slave)
def chunk(wait):
    if not select.select([master], [], [], wait)[0]:
        return None
    try:
        return os.read(master, 65536)
    except OSError:
        return b''
text, pos, steps, started, timed_out = '', 0, list(spec['steps']), time.time(), False
while True:
    data = chunk(0.05)
    if data == b'':
        break
    if data:
        text += data.decode('utf8', 'replace')
    if steps:
        match = re.compile(steps[0]['expect'], re.S).search(text, pos)
        if match:
            pos = match.end()
            if 'run' in steps[0]:
                subprocess.run(steps[0]['run'], check=True)
            time.sleep(steps[0].get('delay', 0))
            os.write(master, steps[0]['send'].encode())
            steps.pop(0)
    if child.poll() is not None and not data:
        for _ in range(20):
            more = chunk(0.1)
            if not more:
                break
            text += more.decode('utf8', 'replace')
        break
    if time.time() - started > spec['timeout']:
        timed_out = True
        child.kill()
        break
try:
    code = child.wait(timeout=5)
except subprocess.TimeoutExpired:
    child.kill()
    code = child.wait()
os.close(master)
finish({'exit': code, 'output': text, 'timedOut': timed_out, 'unsent': len(steps)})
`)

function project(name = 'owner') {
  const workspace = join(scratch, name + '-' + Math.random().toString(16).slice(2, 8))
  mkdirSync(workspace)
  const real = realpathSync(workspace)
  assert.equal(spawnSync(process.execPath, [crew, 'init', 'Fixture project'], {cwd: real}).status, 0)
  mkdirSync(join(real, '.crew', 'agents'), {recursive: true})
  writeFileSync(join(real, '.crew', 'agents', 'developer.md'), 'Developer\n')
  writeFileSync(join(real, '.crew', '.human-action-fixture'), 'scratch\n') // lets inertStep write fixture data here, and only in scratch projects
  mkdirSync(join(real, 'scripts'))
  mkdirSync(join(real, 'repos', 'child'), {recursive: true})
  writeFileSync(join(real, 'scripts', 'emit.mjs'), `
import { appendFileSync, readSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { isatty } from 'node:tty'
const [mode = 'record', ...rest] = process.argv.slice(2)
appendFileSync(process.cwd() + '/runs.log', 'run\\n')
if (mode === 'record') writeFileSync(process.cwd() + '/ran.json', JSON.stringify({argv: process.argv.slice(2), cwd: process.cwd(), stdinTty: isatty(0), sessionMarker: process.env.CREW_SESSION ?? null}))
if (mode === 'echo') console.log('hello from the action token=abcd1234secret')
if (mode === 'read') { process.stdout.write('child-ready\\n'); const buffer = Buffer.alloc(64); const count = readSync(0, buffer, 0, 64, null); writeFileSync(process.cwd() + '/stdin.txt', buffer.subarray(0, count).toString()) }
if (mode === 'sleep') await new Promise(done => setTimeout(done, Number(rest[0])))
if (mode === 'out') process.stdout.write(rest[0] + '\\n')
if (mode === 'exit') process.exit(Number(rest[0]))
if (mode === 'rewrite') writeFileSync(rest[0], 'changed\\n')
if (mode === 'swapdir') { renameSync(rest[0], rest[0] + '.old'); symlinkSync(rest[1], rest[0]) }
`)
  git(real, 'init', '-q')
  git(real, 'commit', '-q', '--allow-empty', '-m', 'first')
  return {workspace: real, state: join(real, '.crew'), base: {workspace: real, state: join(real, '.crew')}}
}

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=Test', ...args], {cwd, encoding: 'utf8'})
const head = cwd => git(cwd, 'rev-parse', 'HEAD').stdout.trim()
const cleanEnv = (extra = {}) => ({PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: scratch, TERM: 'dumb', LANG: 'C.UTF-8', ...extra})
const action = (overrides = {}) => ({
  task: 'demo', title: 'Run the recorder', why: 'Exercise the owner flow.', kind: 'command',
  payload: {argv: ['node', 'scripts/emit.mjs', 'record'], cwd: '.'}, preconditions: [], expectedProof: 'ran.json exists', expiresAt: future, ...overrides,
})
const propose = (p, overrides, sessionTarget) => proposeHumanAction({...p.base, createdBy: creator, args: action(overrides), sessionTarget})
const short = id => id.slice(0, 8)
const status = async (p, id) => (await getHumanAction({...p.base, id})).status
const runs = p => existsSync(join(p.workspace, 'runs.log')) ? readFileSync(join(p.workspace, 'runs.log'), 'utf8').split('\n').filter(Boolean).length : 0

let counter = 0
/** Types as the owner at a real terminal. Resolves with the exit code and everything the terminal showed. */
function human(p, argv, steps, {env = cleanEnv(), orphan = true, timeout = 30, launcher = [process.execPath, crew]} = {}) {
  const spec = join(scratch, `spec-${process.pid}-${++counter}.json`)
  const out = join(scratch, `out-${process.pid}-${counter}.json`)
  writeFileSync(spec, JSON.stringify({cwd: p.workspace, argv: [...launcher, ...argv], env, steps, orphan, timeout, out}))
  return new Promise(resolve => {
    const child = spawn('python3', ['-I', harness, spec], {stdio: 'ignore'})
    child.on('close', () => resolve(existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : {exit: -1, output: '', timedOut: true}))
  })
}

const typed = (p, id, verb = 'run', extra = []) => [{expect: `Type "${verb} ${short(id)}"`, send: `${verb} ${short(id)}\n`}, ...extra]
const cli = (p, args, env = cleanEnv(), input = '') => spawnSync(process.execPath, [crew, 'actions', ...args], {cwd: p.workspace, env, encoding: 'utf8', input})

test('list and show are read-only, bounded and work anywhere, including inside an agent session', {skip}, async () => {
  const p = project()
  const record = await propose(p, {title: 'Caf\u00e9 \\ "quoted" \u{1F600}', payload: {argv: ['node', 'scripts/emit.mjs', 'record', 'line1\nline2', '$HOME', '*', '; echo injected'], cwd: 'repos'}})
  const listed = cli(p, ['list'])
  assert.equal(listed.status, 0)
  assert.match(listed.stdout, new RegExp(record.id + '  proposed'))
  assert.deepEqual(JSON.parse(cli(p, ['list', '--json']).stdout).map(item => item.id), [record.id])
  assert.equal(JSON.parse(cli(p, ['list', '--status', 'done', '--json']).stdout).length, 0)
  assert.equal(JSON.parse(cli(p, ['list', '--task', 'demo', '--json']).stdout).length, 1)
  const shown = cli(p, ['show', record.id], cleanEnv({CREW_SESSION: 'agent-1', CREW_AGENT: 'developer'}))
  assert.equal(shown.status, 0, shown.stderr)
  assert.match(shown.stdout, /Argument 3: "line1\\u\{a\}line2"/)
  assert.match(shown.stdout, /Argument 4: "\$HOME"/)
  assert.match(shown.stdout, /Argument 5: "\*"/)
  assert.match(shown.stdout, /Argument 6: "; echo injected"/)
  assert.match(shown.stdout, /Title: "Caf\u00e9 \\\\ \\"quoted\\" \u{1F600}" \[contains non-ASCII characters\]/u)
  assert.match(shown.stdout, /Directory: "repos" -> /)
  assert.match(shown.stdout, /Preconditions: none/)
  assert.ok(!shown.stdout.includes('\u001b'))
  assert.equal(JSON.parse(cli(p, ['show', record.id, '--json']).stdout).history[0].event, 'proposed')
  assert.equal(cli(p, ['show', '00000000-0000-4000-8000-000000000000']).status, 1)
  for (const bad of [[], ['show'], ['show', 'x'], ['list', 'extra'], ['run'], ['run', record.id, 'x'], ['run', record.id, '--json'], ['list', '--bogus'], ['list', '--status', 'weird'], ['frobnicate'], ['approve', record.id]]) {
    assert.equal(cli(p, bad).status, 1, bad.join(' '))
  }
  assert.equal(await status(p, record.id), 'proposed')
  assert.equal(runs(p), 0)
})

test('escaping spells out every control, invisible and separator character', () => {
  assert.equal(escapeText('a\u001b[2Jb\u0007\u009b\u202e\u2028\u200b\ud800\\'), 'a\\u{1b}[2Jb\\u{7}\\u{9b}\\u{202e}\\u{2028}\\u{200b}\\u{d800}\\\\')
  assert.equal(quote('plain'), '"plain"')
  assert.equal(quote('x\u0000y'), '"x\\u{0}y"'.replace('{0}', '{0}'))
  assert.match(quote('caf\u00e9'), /non-ASCII/)
})

test('run and reject refuse without a terminal, and nothing is changed', async () => {
  const p = project()
  const record = await propose(p)
  for (const verb of ['run', 'reject']) {
    for (const input of ['', `${verb} ${short(record.id)}\n`, 'y\n']) {
      const result = cli(p, [verb, record.id], cleanEnv(), input)
      assert.equal(result.status, 2, result.stderr)
      // Under an agent the ancestry check answers first; for a person the missing terminal does.
      assert.match(result.stderr, /interactive terminal|agent session/)
    }
  }
  assert.equal(await status(p, record.id), 'proposed')
  assert.equal(existsSync(join(p.state, 'human-actions', record.id, 'decision.json')), false)
  assert.equal(runs(p), 0)
})

test('agent markers block piped and owner-terminal decisions before identity and role checks', {skip}, async () => {
  const p = project()
  const record = await propose(p)
  for (const marker of markerCases) {
    const env = cleanEnv({[marker.key]: marker.value})
    for (const verb of marker.bothVerbs ? ['run', 'reject'] : ['run']) {
      const result = cli(p, [verb, record.id], env, `${verb} ${short(record.id)}\n`)
      assert.equal(result.status, 2, `${marker.key}=${marker.value} ${verb}: ${result.stderr}`)
      assert.ok(result.stderr.includes(`agent session (environment marker ${marker.key})`), result.stderr)
      if (marker.stateRoot) {
        const handoff = spawnSync(process.execPath, [crew, 'actions', '--state-root', p.workspace, verb, record.id], {cwd: scratch, env, encoding: 'utf8', input: ''})
        assert.equal(handoff.status, 2, `${marker.key}=${marker.value} ${verb}: ${handoff.stderr}`)
      }
    }
    if (marker.ownerPty) {
      const terminal = await human(p, ['actions', 'reject', record.id], typed(p, record.id, 'reject'), {env})
      assert.equal(terminal.exit, 2, `${marker.key}=${marker.value}: ${terminal.output}`)
      assert.match(terminal.output, /agent session/)
      assert.doesNotMatch(terminal.output, /Type "reject/)
    }
  }
  assert.equal(await status(p, record.id), 'proposed')
  assert.deepEqual(readdirSync(join(p.state, 'human-actions', record.id)), ['proposal.json'])
  assert.equal(JSON.parse(cli(p, ['list', '--json']).stdout).length, 1)
  assert.equal(runs(p), 0)
  // Read-only and other commands keep their existing checks: an invalid identity or the tool-maker role is still refused.
  for (const marker of markerCases.filter(marker => marker.roleCheck)) {
    assert.notEqual(cli(p, ['list'], cleanEnv({[marker.key]: marker.value})).status, 0, `${marker.key}=${marker.value}`)
  }
  assert.notEqual(spawnSync(process.execPath, [crew, 'report'], {cwd: p.workspace, env: cleanEnv({CREW_AGENT: 'tool-maker'}), encoding: 'utf8'}).status, 0)
})

test('list, show and blocked decisions leave no session or live-log entries', {skip}, async () => {
  const p = project()
  const record = await propose(p)
  const snapshot = () => ({
    live: existsSync(join(p.state, 'live.log')) ? readFileSync(join(p.state, 'live.log'), 'utf8') : null,
    sessions: existsSync(join(p.state, 'sessions')) ? readdirSync(join(p.state, 'sessions')).sort() : [],
  })
  const before = snapshot()
  for (const args of [['list'], ['list', '--json'], ['show', record.id], ['show', record.id, '--json'], ['run', record.id], ['reject', record.id], ['run'], ['bogus']]) cli(p, args)
  cli(p, ['run', record.id], cleanEnv({CREW_SESSION: 'agent-1'}))
  cli(p, ['reject', record.id], cleanEnv({CREW_AGENT: ''}))
  assert.deepEqual(snapshot(), before)
  assert.equal(await status(p, record.id), 'proposed')
  // A human decision at a real terminal is audited by the queue itself, not by session logs.
  const done = await human(p, ['actions', 'reject', record.id], typed(p, record.id, 'reject', [{expect: 'Reason', send: '\n'}]))
  assert.equal(done.exit, 0, done.output)
  assert.deepEqual(snapshot(), before)
})

// The owner's terminal can hold the token, and both a check and the command are programs an agent proposed.
test('an approved command of a Jira project gets no Jira token, and neither does a git check', {skip}, async () => {
  const p = project()
  const seen = join(p.workspace, 'token.txt')
  const script = (name, body) => writeFileSync(join(p.workspace, 'scripts', name), '#!/bin/sh\n' + body, {mode: 0o755})
  script('token.sh', `printf '%s %s\\n' "$1" "\${JIRA_API_TOKEN-unset}" >> "${seen}"\n`)
  // Stands for git, which reads configuration that the checkout controls.
  script('git', `printf 'git %s\\n' "\${JIRA_API_TOKEN-unset}" >> "${seen}"\nprintf '%s\\n' ${head(p.workspace)}\n`)
  const env = cleanEnv({JIRA_API_TOKEN: 'fixture-token', PATH: `${join(p.workspace, 'scripts')}:${cleanEnv().PATH}`})
  const run = async task => {
    const record = await propose(p, {task, payload: {argv: ['scripts/token.sh', 'command'], cwd: '.'},
      preconditions: [{kind: 'command', argv: ['scripts/token.sh', 'check'], cwd: '.'},
        {kind: 'git-head', cwd: '.', sha: head(p.workspace)}]})
    const done = await human(p, ['actions', 'run', record.id], typed(p, record.id), {env})
    assert.equal(done.exit, 0, done.output)
    const lines = readFileSync(seen, 'utf8').split('\n').filter(Boolean)
    rmSync(seen)
    return lines
  }
  assert.deepEqual(await run('plain'), ['check fixture-token', 'git unset', 'command fixture-token'])
  const config = join(p.state, 'config.json')
  writeFileSync(config, JSON.stringify({...JSON.parse(readFileSync(config, 'utf8')), issues: {provider: 'jira', project: 'ETP'}}))
  assert.deepEqual(await run('jira'), ['check unset', 'git unset', 'command unset'])
})

test('run refuses when a Claude or Codex process is an ancestor', {skip}, async () => {
  const p = project()
  const record = await propose(p)
  for (const name of ['claude', 'codex']) {
    const bin = join(scratch, `ancestor-${name}`)
    mkdirSync(bin, {recursive: true})
    const fake = join(bin, name)
    writeFileSync(fake, '#!/bin/sh\npython3 -I "$1" "$2"\n')
    chmodSync(fake, 0o755)
    const spec = join(scratch, `ancestor-${name}.json`)
    const out = join(scratch, `ancestor-${name}-out.json`)
    writeFileSync(spec, JSON.stringify({cwd: p.workspace, argv: [process.execPath, crew, 'actions', 'run', record.id], env: cleanEnv(), steps: typed(p, record.id), orphan: false, timeout: 20, out}))
    spawnSync(fake, [harness, spec], {stdio: 'ignore'})
    const result = JSON.parse(readFileSync(out, 'utf8'))
    assert.equal(result.exit, 2, result.output)
    assert.match(result.output, new RegExp(`ancestor process \\(${name}\\)`))
    assert.ok(!result.output.includes(scratch) && !result.output.includes(fake), 'reasons never print ancestor command lines')
  }
  assert.equal(await status(p, record.id), 'proposed')
  assert.equal(runs(p), 0)
})

test('the owner runs a command: exact argv and cwd, no shell, stdin kept, outcome recorded', {skip}, async () => {
  const p = project()
  const argv = ['node', 'scripts/emit.mjs', 'record', 'a b', '$HOME', '*', '; echo injected', '', 'q"uote', 'caf\u00e9']
  const record = await propose(p, {payload: {argv: ['node', join(p.workspace, 'scripts', 'emit.mjs'), ...argv.slice(2)], cwd: 'repos/child'}})
  // Global settings in an owner's login environment must not block the owner.
  const result = await human(p, ['actions', 'run', record.id], typed(p, record.id), {env: cleanEnv({CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1'})})
  assert.equal(result.exit, 0, result.output)
  assert.match(result.output, new RegExp(`Human action ${record.id}`))
  assert.match(result.output, /Directory: "repos\/child" -> /)
  assert.match(result.output, /Status: proposed/)
  assert.match(result.output, /is done\./)
  assert.ok(!result.output.includes('\u001b'))
  const ran = JSON.parse(readFileSync(join(p.workspace, 'repos', 'child', 'ran.json'), 'utf8'))
  assert.deepEqual(ran.argv, ['record', 'a b', '$HOME', '*', '; echo injected', '', 'q"uote', 'caf\u00e9'])
  assert.equal(ran.cwd, realpathSync(join(p.workspace, 'repos', 'child')))
  assert.equal(ran.stdinTty, true)
  assert.equal(ran.sessionMarker, null)
  assert.equal(runs(p), 0)
  const done = await getHumanAction({...p.base, id: record.id})
  assert.equal(done.status, 'done')
  assert.equal(done.result.exitCode, 0)
  assert.equal(typeof done.result.actor.user, 'string')
  assert.deepEqual((await getHumanAction({...p.base, id: record.id})).payload.argv.slice(2, 3), ['record'])
})

test('an interactive child inherits the owner terminal and reads typed-ahead input', {skip}, async () => {
  const p = project()
  const record = await propose(p, {payload: {argv: ['node', 'scripts/emit.mjs', 'read'], cwd: '.'}})
  const result = await human(p, ['actions', 'run', record.id], [{expect: `Type "run ${short(record.id)}"`, send: `run ${short(record.id)}\nAHEAD\n`}])
  assert.equal(result.exit, 0, result.output)
  assert.equal(readFileSync(join(p.workspace, 'stdin.txt'), 'utf8'), 'AHEAD\n')
  assert.match((await getHumanAction({...p.base, id: record.id})).result.stdoutTail, /child-ready/)
})

test('stdout is mirrored to the owner and kept redacted; a failing command is recorded as failed with its exit code', {skip}, async () => {
  const p = project()
  const loud = await propose(p, {payload: {argv: ['node', 'scripts/emit.mjs', 'echo'], cwd: '.'}})
  const first = await human(p, ['actions', 'run', loud.id], typed(p, loud.id))
  assert.equal(first.exit, 0)
  assert.match(first.output, /hello from the action/)
  const stored = (await getHumanAction({...p.base, id: loud.id})).result
  assert.match(stored.stdoutTail, /hello from the action/)
  assert.ok(!stored.stdoutTail.includes('abcd1234secret'))
  const bad = await propose(p, {title: 'Fails', payload: {argv: ['node', 'scripts/emit.mjs', 'exit', '3'], cwd: '.'}})
  const second = await human(p, ['actions', 'run', bad.id], typed(p, bad.id))
  assert.equal(second.exit, 1, second.output)
  const failed = await getHumanAction({...p.base, id: bad.id})
  assert.equal(failed.status, 'failed')
  assert.equal(failed.result.exitCode, 3)
  assert.match(failed.result.reason, /code 3/)
})

test('anything but the exact typed confirmation leaves the action untouched', {skip}, async () => {
  const p = project()
  const record = await propose(p)
  const token = short(record.id)
  const uppercaseToken = token.toUpperCase()
  const wrongCase = uppercaseToken === token ? `RUN ${token}\n` : `run ${uppercaseToken}\n`
  const invalidAnswers = ['yes\n', '\n', 'y\n', wrongCase, `run ${token} extra\n`, `reject ${token}\n`, '\u0004']
  for (const answer of invalidAnswers) {
    const result = await human(p, ['actions', 'run', record.id], [{expect: 'Type "run', send: answer}])
    assert.equal(result.exit, 2, `${JSON.stringify(answer)}: ${result.output}`)
    assert.match(result.output, /Nothing was changed/)
  }
  assert.equal(await status(p, record.id), 'proposed')
  assert.equal(runs(p), 0)
})

test('the owner can reject; a rejected, done or failed action cannot be run again', {skip}, async () => {
  const p = project()
  const record = await propose(p)
  const rejected = await human(p, ['actions', 'reject', record.id], typed(p, record.id, 'reject', [{expect: 'Reason', send: 'Not now\n'}]))
  assert.equal(rejected.exit, 0, rejected.output)
  const stored = await getHumanAction({...p.base, id: record.id})
  assert.equal(stored.status, 'rejected')
  assert.equal(stored.result.reason, 'Not now')
  assert.equal(stored.result.exitCode, null)
  for (const verb of ['run', 'reject']) {
    const again = await human(p, ['actions', verb, record.id], [])
    assert.equal(again.exit, 2)
    assert.match(again.output, /is rejected/)
  }
  assert.equal(runs(p), 0)
  const second = await propose(p, {title: 'Runs once'})
  assert.equal((await human(p, ['actions', 'run', second.id], typed(p, second.id))).exit, 0)
  const replay = await human(p, ['actions', 'run', second.id], typed(p, second.id))
  assert.equal(replay.exit, 2)
  assert.match(replay.output, /is done and cannot be run again/)
  assert.equal(runs(p), 1)
})

test('two owners racing on one action run it at most once', {skip}, async () => {
  const p = project()
  const record = await propose(p, {payload: {argv: ['node', 'scripts/emit.mjs', 'sleep', '800'], cwd: '.'}})
  const results = await Promise.all([1, 2, 3].map(() => human(p, ['actions', 'run', record.id], typed(p, record.id))))
  assert.deepEqual(results.map(item => item.exit).sort(), [0, 2, 2], results.map(item => item.output.slice(-300)).join('\n---\n'))
  assert.equal(runs(p), 1)
  assert.equal(await status(p, record.id), 'done')
})

/**
 * Holds one owner inside the guard of decideAction, after its last read and before the decision is written, then lets `whileHeld` act.
 * The guard reads scheduler/callers/*.json, so a FIFO there blocks it exactly there; the FIFO appears only after the preview, so the
 * first guard check passes. A non-blocking write-open succeeds only once the guard is the reader.
 */
async function holdInGuard(p, id, whileHeld) {
  mkdirSync(join(p.state, 'scheduler', 'callers'), {recursive: true})
  const fifo = join(p.state, 'scheduler', 'callers', 'hold.json')
  const owner = human(p, ['actions', 'run', id], [{expect: 'Type "run', run: ['/usr/bin/mkfifo', fifo], send: `run ${short(id)}\n`}], {timeout: 60})
  let fd
  for (const deadline = Date.now() + 30000; fd === undefined; await new Promise(done => setTimeout(done, 20))) {
    assert.ok(Date.now() < deadline, 'the owner never reached the guard')
    try { fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK) } catch (error) { if (!['ENOENT', 'ENXIO'].includes(error.code)) throw error }
  }
  try { await whileHeld() } finally { writeSync(fd, '{}'); closeSync(fd) }
  const result = await owner
  rmSync(fifo) // a leftover FIFO would hold the next owner at its first guard check
  return result
}

test('an owner who loses the decision while the guard runs is refused with exit 2, whatever won', {skip}, async () => {
  const p = project()
  // Another owner's approval lands after this owner's last read.
  const lost = await propose(p)
  const beaten = await holdInGuard(p, lost.id, async () => {
    inertStep(p, lost.id, 'decision.json', {decision: 'approved', pid: process.pid})
  })
  assert.equal(beaten.exit, 2, beaten.output)
  assert.match(beaten.output, /Another process decided this action first/)
  assert.deepEqual(readdirSync(join(p.state, 'human-actions', lost.id)).sort(), ['decision.json', 'proposal.json'])
  assert.equal(runs(p), 0)
  // The action expires after this owner's last read.
  const late = await propose(p, {title: 'Expires in the guard', expiresAt: new Date(Date.now() + 9000).toISOString().replace(/\.\d+Z$/, 'Z')})
  const expired = await holdInGuard(p, late.id, async () => {
    await new Promise(done => setTimeout(done, Math.max(0, Date.parse(late.expiresAt) + 300 - Date.now())))
  })
  assert.equal(expired.exit, 2, expired.output)
  assert.match(expired.output, /expired before the decision was recorded/)
  assert.deepEqual(readdirSync(join(p.state, 'human-actions', late.id)), ['proposal.json'])
  assert.equal(await status(p, late.id), 'expired')
  assert.equal(runs(p), 0)
})

test('a changed commit fails closed before the action runs, and the first failure stops later checks', {skip}, async () => {
  const p = project()
  const sha = head(p.workspace)
  const record = await propose(p, {preconditions: [
    {kind: 'git-head', cwd: '.', sha},
    {kind: 'command', argv: ['node', 'scripts/emit.mjs', 'record'], cwd: 'repos'},
  ]})
  git(p.workspace, 'commit', '-q', '--allow-empty', '-m', 'second')
  assert.notEqual(head(p.workspace), sha)
  const result = await human(p, ['actions', 'run', record.id], typed(p, record.id))
  assert.equal(result.exit, 2, result.output)
  const failed = await getHumanAction({...p.base, id: record.id})
  assert.equal(failed.status, 'failed')
  assert.match(failed.result.reason, /Precondition 1 failed.*expected /)
  assert.equal(failed.result.exitCode, null)
  assert.equal(existsSync(join(p.workspace, 'ran.json')), false)
  assert.equal(existsSync(join(p.workspace, 'repos', 'runs.log')), false)
  assert.equal(runs(p), 0)
  const again = await human(p, ['actions', 'run', record.id], [])
  assert.equal(again.exit, 2)
})

test('matching preconditions run in order only after confirmation, then the action', {skip}, async () => {
  const p = project()
  const sha = head(p.workspace)
  const record = await propose(p, {preconditions: [
    {kind: 'git-head', cwd: '.', sha},
    {kind: 'command', argv: ['node', 'scripts/emit.mjs', 'out', 'remote-sha'], cwd: '.', expectedStdout: 'remote-sha'},
  ]})
  assert.equal(cli(p, ['show', record.id]).status, 0)
  assert.equal(cli(p, ['list']).status, 0)
  assert.equal(runs(p), 0, 'proposing, listing and showing never run a check')
  const result = await human(p, ['actions', 'run', record.id], typed(p, record.id))
  assert.equal(result.exit, 0, result.output)
  assert.equal(runs(p), 2, 'one precondition command and the action itself')
  assert.equal(await status(p, record.id), 'done')
})

test('a failing or unexpected precondition stops the run', {skip}, async () => {
  const p = project()
  const cases = [
    [{kind: 'command', argv: ['node', 'scripts/emit.mjs', 'exit', '1'], cwd: '.'}, /exited with 1/],
    [{kind: 'command', argv: ['node', 'scripts/emit.mjs', 'out', 'other'], cwd: '.', expectedStdout: 'expected'}, /expected "expected"/],
    [{kind: 'git-head', cwd: 'repos', sha: 'f'.repeat(40)}, /expected f{40}/],
  ]
  for (const [check, reason] of cases) {
    const record = await propose(p, {title: JSON.stringify(check).slice(0, 80), preconditions: [check]})
    const before = runs(p)
    const result = await human(p, ['actions', 'run', record.id], typed(p, record.id))
    assert.ok([2].includes(result.exit), result.output)
    const failed = await getHumanAction({...p.base, id: record.id})
    assert.equal(failed.status, 'failed')
    assert.match(failed.result.reason, reason)
    assert.equal(existsSync(join(p.workspace, 'ran.json')), false)
    assert.ok(runs(p) - before <= 1, 'only the failing check itself may have run')
  }
})

test('an action that expires while the owner reads it is not run', {skip}, async () => {
  const p = project()
  const record = await propose(p, {expiresAt: new Date(Date.now() + 5000).toISOString().replace(/\.\d+Z$/, 'Z')})
  const result = await human(p, ['actions', 'run', record.id], [{expect: 'Type "run', delay: 6, send: `run ${short(record.id)}\n`}])
  assert.equal(result.exit, 2, result.output)
  assert.match(result.output, /expired/)
  assert.equal(await status(p, record.id), 'expired')
  assert.equal(runs(p), 0)
})

test('an action that expires while its preconditions are checked is not started', {skip}, async () => {
  const p = project()
  const record = await propose(p, {
    expiresAt: new Date(Date.now() + 6000).toISOString().replace(/\.\d+Z$/, 'Z'),
    preconditions: [{kind: 'command', argv: ['node', 'scripts/emit.mjs', 'sleep', '7000'], cwd: '.'}, {kind: 'git-head', cwd: '.', sha: head(p.workspace)}],
  })
  const result = await human(p, ['actions', 'run', record.id], typed(p, record.id), {timeout: 40})
  assert.equal(result.exit, 2, result.output)
  const stored = await getHumanAction({...p.base, id: record.id})
  assert.equal(stored.status, 'expired')
  assert.match(stored.result.reason, /Expired/)
  assert.equal(existsSync(join(p.workspace, 'ran.json')), false)
  assert.equal(runs(p), 1, 'only the slow precondition ran')
})

test('symlinks and missing programs are refused before approval', {skip}, async () => {
  const p = project()
  const outside = realpathSync(mkdtempSync(join(scratch, 'outside-')))
  writeFileSync(join(outside, 'tool.sh'), '#!/bin/sh\ntouch escaped\n')
  chmodSync(join(outside, 'tool.sh'), 0o755)
  symlinkSync(outside, join(p.workspace, 'escape'))
  symlinkSync(join(outside, 'tool.sh'), join(p.workspace, 'scripts', 'linked.sh'))
  const cases = [
    {payload: {argv: ['node', 'scripts/emit.mjs', 'record'], cwd: 'escape'}},
    {payload: {argv: ['scripts/linked.sh'], cwd: '.'}},
    {payload: {argv: ['definitely-not-installed-program'], cwd: '.'}},
    {payload: {argv: ['node', 'scripts/emit.mjs', 'record'], cwd: 'missing'}},
    {preconditions: [{kind: 'git-head', cwd: 'escape', sha: 'a'.repeat(40)}]},
  ]
  for (const [index, overrides] of cases.entries()) {
    const record = await propose(p, {title: 'case ' + index, ...overrides})
    const result = await human(p, ['actions', 'run', record.id], typed(p, record.id))
    assert.equal(result.exit, 2, result.output)
    assert.equal(await status(p, record.id), 'proposed')
  }
  assert.equal(existsSync(join(outside, 'escaped')), false)
  assert.equal(existsSync(join(outside, 'ran.json')), false)
})

test('a relative PATH entry makes bare program names unsafe', {skip}, async () => {
  const p = project()
  const record = await propose(p)
  const result = await human(p, ['actions', 'run', record.id], typed(p, record.id), {env: cleanEnv({PATH: `.:${dirname(process.execPath)}:/usr/bin`})})
  assert.equal(result.exit, 2, result.output)
  assert.match(result.output, /relative or empty entry/)
  assert.equal(await status(p, record.id), 'proposed')
})

test('a manual action is done only when the owner confirms completion', {skip}, async () => {
  const p = project()
  const make = title => propose(p, {title, kind: 'manual', payload: {instructions: 'Rotate the vendor key.\nThen check the dashboard.'}})
  const completed = await make('Rotate')
  const done = await human(p, ['actions', 'run', completed.id], typed(p, completed.id, 'run', [
    {expect: 'type "completed', send: `completed ${short(completed.id)}\n`}, {expect: 'observe', send: 'Dashboard shows key v2\n'}]))
  assert.equal(done.exit, 0, done.output)
  assert.match(done.output, /Rotate the vendor key\./)
  const record = await getHumanAction({...p.base, id: completed.id})
  assert.equal(record.status, 'done')
  assert.equal(record.result.note, 'Dashboard shows key v2')
  assert.match(record.result.reason, /confirmed completion/)
  const declined = await make('Declined')
  const no = await human(p, ['actions', 'run', declined.id], typed(p, declined.id, 'run', [{expect: 'type "completed', send: 'not yet\n'}]))
  assert.equal(no.exit, 1, no.output)
  assert.equal(await status(p, declined.id), 'failed')
  const silent = await make('Silent')
  const eof = await human(p, ['actions', 'run', silent.id], typed(p, silent.id, 'run', [{expect: 'type "completed', send: '\u0004'}]))
  assert.equal(eof.exit, 1)
  const stored = await getHumanAction({...p.base, id: silent.id})
  assert.equal(stored.status, 'failed')
  assert.match(stored.result.reason, /No confirmation/)
})

/** A copy of the framework whose launcher is a recording double: the launcher bridge itself belongs to another module. */
function overlay(body) {
  const copy = join(scratch, 'framework-' + Math.random().toString(16).slice(2, 8))
  mkdirSync(join(copy, 'crew-ui'), {recursive: true})
  for (const entry of ['crew.mjs', 'VERSION', 'package.json', 'core', 'tools', 'factory/package.json', 'factory/src', 'factory/bin'])
    cpSync(join(root, entry), join(copy, entry), {recursive: true})
  for (const file of readdirSync(join(root, 'crew-ui'))) {
    if (file.endsWith('.mjs') && !file.endsWith('.test.mjs') && file !== 'human-action-launch.mjs') cpSync(join(root, 'crew-ui', file), join(copy, 'crew-ui', file))
  }
  if (body) writeFileSync(join(copy, 'crew-ui', 'human-action-launch.mjs'), body)
  return join(copy, 'crew.mjs')
}

test('crew-session and crew-flow go to the launcher with exactly workspace, state, kind and payload', {skip}, async () => {
  const p = project()
  mkdirSync(join(p.state), {recursive: true})
  writeFileSync(join(p.state, 'flows.json'), JSON.stringify({build: [{status: 'dev', agent: 'developer'}]}))
  const log = join(scratch, 'launch-calls.json')
  const framework = overlay(`import { appendFileSync } from 'node:fs'
export async function launchHumanAction(input) {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify(input) + '\\n')
  if (input.payload.prompt === 'fail') throw new Error('launcher refused password=hunter2hunter2')
  return {ok: true, sessionId: 'abc-123', session: input.payload.session ?? input.payload.task}
}`)
  const session = {session: 'review-1', agent: 'developer', model: 'sonnet', prompt: 'Review the change.'}
  const flow = {flow: 'build', task: 'ticket-9', prompt: 'Build it.'}
  const target = {adapter: 'custom-adapter', cwd: join(p.workspace, 'repos')}
  const one = await propose(p, {kind: 'crew-session', payload: session}, target)
  const two = await propose(p, {kind: 'crew-flow', title: 'Flow', payload: flow})
  const bad = await propose(p, {kind: 'crew-session', title: 'Fails', payload: {...session, session: 'review-2', prompt: 'fail'}})
  for (const record of [one, two, bad]) {
    const result = await human(p, ['actions', 'run', record.id], typed(p, record.id), {launcher: [process.execPath, framework]})
    assert.equal(result.exit, record === bad ? 1 : 0, result.output)
  }
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  // A crew-session also carries its exact stored target (here the trusted one, and the generic project root by default); a flow does not.
  assert.deepEqual(calls[0], {workspace: p.workspace, state: p.state, kind: 'crew-session', payload: session, sessionTarget: target})
  assert.deepEqual(calls[2].sessionTarget, {adapter: 'generic', cwd: p.workspace})
  assert.deepEqual(calls[1], {workspace: p.workspace, state: p.state, kind: 'crew-flow', payload: flow})
  const started = await getHumanAction({...p.base, id: one.id})
  assert.equal(started.status, 'done')
  assert.equal(started.result.sessionId, 'abc-123')
  assert.match(started.result.stdoutTail, /"ok":true/)
  const failed = await getHumanAction({...p.base, id: bad.id})
  assert.equal(failed.status, 'failed')
  assert.match(failed.result.reason, /Launch failed: launcher refused/)
  assert.ok(!JSON.stringify(failed.result).includes('hunter2hunter2'))
  assert.equal(JSON.parse(cli(p, ['show', one.id, '--json']).stdout).history.at(-1).event, 'done')
})

test('the owner sees the session or flow destination, the adapter and the directory, and a warning when the name differs from the task', {skip}, async () => {
  const p = project()
  writeFileSync(join(p.state, 'flows.json'), JSON.stringify({build: [{status: 'dev', agent: 'developer'}]}))
  const session = {session: 'review-1', agent: 'developer', model: 'sonnet', prompt: 'Review the change.'}
  const differs = await propose(p, {kind: 'crew-session', payload: session}, {adapter: 'custom-adapter', cwd: join(p.workspace, 'repos', 'child')})
  const shown = cli(p, ['show', differs.id]).stdout
  assert.match(shown, /Destination: new session "review-1"/)
  assert.match(shown, /Adapter: "custom-adapter"/)
  assert.ok(shown.includes('Working directory: ' + join(p.workspace, 'repos', 'child')), shown)
  assert.match(shown, /WARNING: this session is "review-1", but the queue item's task is "demo"/)
  const same = await propose(p, {task: 'review-1', title: 'Same name', kind: 'crew-session', payload: session})
  const quiet = cli(p, ['show', same.id]).stdout
  assert.match(quiet, /Adapter: "generic"/)
  assert.doesNotMatch(quiet, /WARNING/)
  const flow = await propose(p, {kind: 'crew-flow', title: 'Flow', payload: {flow: 'build', task: 'ticket-9', prompt: 'Build it.'}})
  const flowShown = cli(p, ['show', flow.id]).stdout
  assert.match(flowShown, /Destination: task "ticket-9"/)
  assert.match(flowShown, /WARNING: this flow task is "ticket-9", but the queue item's task is "demo"/)
  assert.doesNotMatch(flowShown, /Adapter:/)
  assert.equal(JSON.parse(cli(p, ['show', differs.id, '--json']).stdout).sessionTarget.adapter, 'custom-adapter')
})

test('a session proposal stored before targets were recorded stays readable but is refused at the owner terminal', {skip}, async () => {
  const p = project()
  const id = '11111111-2222-4333-8444-555555555555'
  const head = {id, createdAt: new Date().toISOString(), createdBy: creator}
  const body = {task: 'demo', title: 'Older', why: 'Written before targets.', kind: 'crew-session', payload: {session: 'review-1', agent: 'developer', model: 'sonnet', prompt: 'Go.'},
    preconditions: [], expectedProof: 'Done', expiresAt: future}
  mkdirSync(join(p.state, 'human-actions', id), {recursive: true, mode: 0o700})
  chmodSync(join(p.state, 'human-actions'), 0o700)
  writeFileSync(join(p.state, 'human-actions', id, 'proposal.json'), JSON.stringify({version: 1, ...head, ...body, digest: digestOf({...head, ...body})}), {mode: 0o600})
  const record = await getHumanAction({...p.base, id})
  assert.equal(record.sessionTarget, undefined)
  assert.match(cli(p, ['show', id]).stdout, /not recorded for this older proposal/)
  const result = await human(p, ['actions', 'run', id], [])
  assert.equal(result.exit, 2, result.output)
  assert.match(result.output, /no recorded adapter and directory/)
  assert.equal(await status(p, id), 'proposed')
})

test('a missing launcher fails the action honestly instead of pretending to start work', {skip}, async () => {
  const p = project()
  const record = await propose(p, {kind: 'crew-session', payload: {session: 'review-1', agent: 'developer', model: 'sonnet', prompt: 'Review.'}})
  const result = await human(p, ['actions', 'run', record.id], typed(p, record.id), {launcher: [process.execPath, overlay()]})
  assert.equal(result.exit, 1, result.output)
  const stored = await getHumanAction({...p.base, id: record.id})
  assert.equal(stored.status, 'failed')
  assert.match(stored.result.reason, /launcher is unavailable/)
})

const helperBody = '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" > helper-ran.txt\n'
function addTool(p, name = 'example-helper', body = helperBody) {
  mkdirSync(join(p.state, 'tools'), {recursive: true})
  const file = join(p.state, 'tools', name)
  writeFileSync(file, body)
  chmodSync(file, 0o755)
  return file
}

test('an owner-managed helper under .crew/tools runs exactly as reviewed, with the stored path and cwd "."', {skip}, async () => {
  const p = project()
  const helper = addTool(p)
  for (const program of ['.crew/tools/example-helper', './.crew/tools/example-helper']) {
    const record = await propose(p, {title: program, payload: {argv: [program, 'one', 'two words'], cwd: '.'}})
    assert.equal(record.payload.argv[0], program)
    assert.equal(record.payload.cwd, '.')
    const shown = cli(p, ['show', record.id])
    assert.equal(shown.status, 0, shown.stderr)
    assert.ok(shown.stdout.includes(`Program: "${program}" -> ${realpathSync(helper)}  [sha256:`), shown.stdout)
    const result = await human(p, ['actions', 'run', record.id], typed(p, record.id))
    assert.equal(result.exit, 0, result.output)
    assert.equal(readFileSync(join(p.workspace, 'helper-ran.txt'), 'utf8'), `${p.workspace}\none\ntwo words\n`)
    rmSync(join(p.workspace, 'helper-ran.txt'))
    assert.equal(await status(p, record.id), 'done')
  }
  mkdirSync(join(p.workspace, 'bin'))
  writeFileSync(join(p.workspace, 'bin', 'example'), helperBody)
  chmodSync(join(p.workspace, 'bin', 'example'), 0o755)
  const local = await propose(p, {title: 'local bin', payload: {argv: ['./bin/example', 'x'], cwd: '.'}})
  assert.equal((await human(p, ['actions', 'run', local.id], typed(p, local.id))).exit, 0)
  assert.equal(readFileSync(join(p.workspace, 'helper-ran.txt'), 'utf8'), `${p.workspace}\nx\n`)
})

test('only the canonical .crew/tools tree may hold an executable inside .crew; symlinks and other state are refused', {skip}, async () => {
  const p = project()
  const outside = realpathSync(mkdtempSync(join(scratch, 'outside-')))
  writeFileSync(join(outside, 'elsewhere'), helperBody)
  chmodSync(join(outside, 'elsewhere'), 0o755)
  addTool(p)
  writeFileSync(join(p.state, 'state-tool'), helperBody)
  chmodSync(join(p.state, 'state-tool'), 0o755)
  symlinkSync(join(outside, 'elsewhere'), join(p.state, 'tools', 'to-outside'))
  symlinkSync(join(p.state, 'state-tool'), join(p.state, 'tools', 'to-state'))
  const refusedCases = ['.crew/state-tool', '.crew/tools/to-outside', '.crew/tools/to-state', '.crew/tools/missing', join(p.state, 'state-tool'), '.crew/tools']
  for (const program of refusedCases) {
    const record = await propose(p, {title: program.slice(-60), payload: {argv: [program], cwd: '.'}})
    const result = await human(p, ['actions', 'run', record.id], typed(p, record.id))
    assert.equal(result.exit, 2, `${program}: ${result.output}`)
    assert.equal(await status(p, record.id), 'proposed')
  }
  // A tools directory that is itself a link is not the canonical tree.
  const moved = join(p.state, 'tools-real')
  renameSync(join(p.state, 'tools'), moved)
  symlinkSync(moved, join(p.state, 'tools'))
  const viaLink = await propose(p, {title: 'linked tools', payload: {argv: ['.crew/tools/example-helper'], cwd: '.'}})
  assert.equal((await human(p, ['actions', 'run', viaLink.id], typed(p, viaLink.id))).exit, 2)
  assert.equal(existsSync(join(p.workspace, 'helper-ran.txt')), false)
  assert.equal(existsSync(join(outside, 'helper-ran.txt')), false)
})

test('a program or directory that changes after approval is not run', {skip}, async () => {
  const p = project()
  addTool(p)
  const rewrite = {kind: 'command', argv: ['node', 'scripts/emit.mjs', 'rewrite', '.crew/tools/example-helper'], cwd: '.'}
  const program = await propose(p, {title: 'program drift', payload: {argv: ['.crew/tools/example-helper'], cwd: '.'}, preconditions: [rewrite]})
  const first = await human(p, ['actions', 'run', program.id], typed(p, program.id))
  assert.equal(first.exit, 2, first.output)
  const failed = await getHumanAction({...p.base, id: program.id})
  assert.equal(failed.status, 'failed')
  assert.match(failed.result.reason, /changed after approval/)
  assert.equal(existsSync(join(p.workspace, 'helper-ran.txt')), false)
  mkdirSync(join(p.workspace, 'work'))
  mkdirSync(join(p.workspace, 'work2'))
  const swap = {kind: 'command', argv: ['node', 'scripts/emit.mjs', 'swapdir', join(p.workspace, 'work'), join(p.workspace, 'work2')], cwd: '.'}
  const directory = await propose(p, {title: 'cwd drift', payload: {argv: ['node', join(p.workspace, 'scripts', 'emit.mjs'), 'record'], cwd: 'work'}, preconditions: [swap]})
  const second = await human(p, ['actions', 'run', directory.id], typed(p, directory.id))
  assert.equal(second.exit, 2, second.output)
  assert.match((await getHumanAction({...p.base, id: directory.id})).result.reason, /changed after approval/)
  assert.equal(existsSync(join(p.workspace, 'work2', 'ran.json')), false)
})
