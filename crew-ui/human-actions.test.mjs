import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, linkSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { recordBrowserDecisions } from './flows.mjs'
import * as queue from './human-actions.mjs'
import * as cli from './human-action-cli.mjs'
import { agentEvidence, assertHumanTerminal, markersPresent } from './human-action-guard.mjs'
import { fixtureProject, inertStep } from '../tests/fixtures/human-action.mjs'
import { digestOf, validateProposal, validateStoredProposal } from './human-action-schema.mjs'
import * as store from './human-action-store.mjs'
import { buildResult, createEntry, readEntries, readEntry } from './human-action-store.mjs'

const run = promisify(execFile)
const {proposeHumanAction, listHumanActions, getHumanAction} = queue
const storeUrl = new URL('./human-action-store.mjs', import.meta.url).href
const creator = {session: 'dev-session', role: 'developer'}
const future = '2099-01-01T00:00:00Z'

const proposal = (overrides = {}) => ({
  task: 'demo', title: 'Check the local console', why: 'Confirm the owner can inspect it.', kind: 'command',
  payload: {argv: ['echo', 'ok'], cwd: '.'}, preconditions: [], expectedProof: 'Exit code 0 and output ok', expiresAt: future, ...overrides,
})

async function withProject(work) {
  const project = fixtureProject()
  try { await work(project) } finally { project.cleanup() }
}

const propose = (project, args, by = creator) => proposeHumanAction({...project.base, createdBy: by, args})
const refuses = async (project, args, pattern) => assert.rejects(propose(project, args), pattern)
const entryDir = (project, id) => join(project.state, 'human-actions', id)

test('the queue exposes proposing and reading only, and the CLI module exports nothing but its entry point', () => {
  assert.deepEqual(Object.keys(queue).sort(), ['getHumanAction', 'humanActionCli', 'listHumanActions', 'proposeHumanAction'])
  assert.deepEqual(Object.keys(cli), ['humanActionCli'])
})

test('stores the documented proposal privately with server-assigned identity, status and no result', () => withProject(async project => {
  const record = await propose(project, proposal({preconditions: []}))
  assert.match(record.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(record.status, 'proposed')
  assert.equal(record.result, null)
  assert.deepEqual(record.createdBy, creator)
  assert.deepEqual(Object.keys(record), ['id', 'createdAt', 'createdBy', 'task', 'title', 'why', 'kind', 'payload', 'preconditions', 'expectedProof', 'expiresAt', 'status', 'result'])
  assert.deepEqual(record.payload, {argv: ['echo', 'ok'], cwd: '.'})
  assert.equal(record.expiresAt, future)
  assert.equal(statSync(join(project.state, 'human-actions')).mode & 0o777, 0o700)
  assert.equal(statSync(entryDir(project, record.id)).mode & 0o777, 0o700)
  assert.equal(statSync(join(entryDir(project, record.id), 'proposal.json')).mode & 0o777, 0o600)
  assert.deepEqual(await getHumanAction({...project.base, id: record.id}), record)
}))

test('lists complete records newest first and filters by task', () => withProject(async project => {
  const first = await propose(project, proposal({title: 'First'}))
  await new Promise(done => setTimeout(done, 5))
  const second = await propose(project, proposal({title: 'Second', task: 'other'}))
  assert.deepEqual((await listHumanActions(project.base)).map(item => item.id), [second.id, first.id])
  assert.deepEqual((await listHumanActions({...project.base, task: 'demo'})).map(item => item.id), [first.id])
  assert.deepEqual(await listHumanActions({...project.base, task: 'missing'}), [])
  await assert.rejects(listHumanActions({...project.base, task: '../x'}), /valid name/)
  assert.deepEqual(await listHumanActions({workspace: project.workspace, state: project.state}), [second, first])
}))

test('an empty project lists nothing and creates nothing', () => withProject(async project => {
  assert.deepEqual(await listHumanActions(project.base), [])
  assert.throws(() => statSync(join(project.state, 'human-actions')), {code: 'ENOENT'})
  await assert.rejects(getHumanAction({...project.base, id: '00000000-0000-4000-8000-000000000000'}), /Unknown human action/)
  await assert.rejects(getHumanAction({...project.base, id: '../../etc'}), /Unknown human action/)
}))

test('rejects mismatched or non-canonical project paths', () => withProject(async project => {
  await assert.rejects(listHumanActions({workspace: project.workspace, state: join(project.workspace, 'elsewhere')}), /\.crew/)
  const link = join(tmpdir(), 'crew-actions-link-' + process.pid)
  symlinkSync(project.workspace, link)
  try { await assert.rejects(listHumanActions({workspace: link, state: join(link, '.crew')}), /canonical/) } finally { rmSync(link) }
}))

test('refuses unknown fields and any attempt to choose status, result, identity or approver', () => withProject(async project => {
  for (const extra of [{status: 'approved'}, {result: {exitCode: 0}}, {id: '1'}, {createdBy: creator}, {createdAt: 'x'}, {approvedBy: 'me'}, {approved: true}, {autoRun: true}]) {
    await refuses(project, proposal(extra), /unknown field/)
  }
  await refuses(project, proposal({payload: {argv: ['echo'], cwd: '.', env: {A: '1'}}}), /unknown field/)
  await refuses(project, proposal({payload: {argv: ['echo'], cwd: '.', shell: true}}), /unknown field/)
  for (const field of ['task', 'title', 'why', 'kind', 'payload', 'expectedProof', 'expiresAt']) {
    const {[field]: _removed, ...rest} = proposal()
    await refuses(project, rest, /required/)
  }
  assert.deepEqual(await listHumanActions(project.base), [])
}))

test('refuses prototype tricks, accessors, inherited fields and non-plain data', () => withProject(async project => {
  const poisoned = JSON.parse(JSON.stringify(proposal()).replace('{"task"', '{"__proto__":{"status":"done"},"task"'))
  await refuses(project, poisoned, /unknown field/)
  await refuses(project, proposal({payload: JSON.parse('{"argv":["echo"],"cwd":".","__proto__":{"x":1}}')}), /unknown field/)
  await refuses(project, proposal({payload: JSON.parse('{"argv":["echo"],"cwd":".","constructor":{}}')}), /unknown field/)
  await refuses(project, Object.create(proposal()), /plain object/)
  const getter = proposal()
  Object.defineProperty(getter, 'why', {enumerable: true, get: () => 'late'})
  await refuses(project, getter, /plain data/)
  await refuses(project, proposal({payload: {argv: Object.assign(['echo'], {extra: 1}), cwd: '.'}}), /dense/)
  await refuses(project, proposal({payload: {argv: new Array(2), cwd: '.'}}), /dense/)
  await refuses(project, proposal({payload: {argv: ['echo', Symbol.iterator], cwd: '.'}}), /text/)
  await refuses(project, proposal({task: '__proto__'}), /valid name/)
  await refuses(project, proposal({task: 'constructor'}), /valid name/)
  await refuses(project, [], /object/)
  await refuses(project, null, /object/)
  await refuses(project, proposal({kind: 'exec'}), /kind must be/)
  assert.equal(Object.prototype.status, undefined)
}))

test('validates the author derived by the server', () => withProject(async project => {
  for (const by of [{session: 'a'}, {session: 'a', role: 'b', extra: 1}, {session: '../a', role: 'b'}, null, {session: 'a', role: ''}]) {
    await assert.rejects(propose(project, proposal(), by))
  }
}))

test('command payloads are closed, direct argument vectors inside the project', () => withProject(async project => {
  const command = (argv, cwd = '.') => proposal({payload: {argv, cwd}})
  await propose(project, command(['git', 'status', '--short'], 'repos/child'))
  await propose(project, command(['/usr/bin/env-not-checked', '--flag=value'], '.'))
  await propose(project, command(['scripts/run.sh', ''], '.'))
  // Owner-managed helpers and project scripts: stored exactly as given, with or without a leading ./
  for (const program of ['.crew/tools/example-helper', './.crew/tools/example-helper', './bin/example', 'bin/example']) {
    assert.equal((await propose(project, proposal({title: program, payload: {argv: [program, 'arg'], cwd: '.'}}))).payload.argv[0], program)
  }
  for (const cwd of ['/tmp', '..', '../x', 'a/../b', './a', 'a/', 'a//b', '.crew', '.crew/human-actions', 'a\\b', '', ' ', 'a b', '~', 5]) {
    await refuses(project, command(['echo'], cwd), /project|text|path|Crew state/)
  }
  for (const argv of [[], 'echo ok', ['echo', 5], [''], [' echo'], ['echo\n'], ['../bin/tool'], ['./../tool'], ['././tool'], ['./'], ['a/./b'], ['.crew/tools/../config.json'], ['a//b'], ['bad name'], ['echo', 'a\u0000b'], ['echo', '\u001b[2J'],
    ['echo', 'x\u202ey'], ['echo', '\u200b'], ['echo', 'a'.repeat(9000)], Array.from({length: 65}, () => 'x')]) {
    await refuses(project, command(argv), /argv|control|invisible|longer|path|program|items/)
  }
}))

test('refuses obvious shell trampolines and interpreted code', () => withProject(async project => {
  const trampolines = [
    ['sh', '-c', 'echo hi'], ['bash', 'script.sh'], ['/bin/zsh', '-c', 'x'], ['fish', '-c', 'x'], ['cmd', '/c', 'dir'], ['pwsh', '-Command', 'x'],
    ['env', 'sh', '-c', 'x'], ['env', '-i', 'bash'], ['env', '-S', 'bash -c x'], ['nohup', 'bash', '-c', 'x'], ['timeout', '5', 'sh', '-c', 'x'],
    ['command', 'zsh'], ['exec', 'sh'], ['sudo', 'rm', 'file'], ['doas', 'ls'], ['su', '-c', 'x'], ['xargs', 'rm'], ['watch', 'ls'],
    ['node', '-e', 'process.exit()'], ['node', '--eval=1'], ['node', '-p', '1'], ['nodejs', '-pe', '1'], ['bun', '-e', '1'], ['deno', 'eval', '1'],
    ['python3', '-c', 'import os'], ['python3.12', '-c', 'x'], ['python', '-Sc', 'x'], ['perl', '-e', 'x'], ['ruby', '-e', 'x'], ['php', '-r', 'x'],
    ['npx', '-c', 'x'], ['npm', 'exec', '--call=x'],
    ['git', '-c', 'alias.x=!sh', 'x'], ['git', '-calias.x=!sh', 'x'], ['git', '-c', 'core.sshCommand=ssh', 'fetch'], ['git', 'fetch', '--upload-pack=x'], ['git', '-c', 'x.y=!rm', 'x'],
  ]
  for (const argv of trampolines) await refuses(project, proposal({payload: {argv, cwd: '.'}}), /trampoline/)
  await refuses(project, proposal({preconditions: [{kind: 'command', argv: ['bash', '-c', 'true'], cwd: '.'}]}), /trampoline/)
  for (const argv of [['node', 'scripts/check.mjs', '--flag'], ['python3', 'scripts/check.py'], ['git', 'status'], ['git', '-c', 'color.ui=false', 'log']]) await propose(project, proposal({title: argv.join(' '), payload: {argv, cwd: '.'}}))
}))

test('refuses credentials, control characters and oversized text in every text field', () => withProject(async project => {
  await refuses(project, proposal({why: 'Use password: hunter2 for the console'}), /credential/)
  await refuses(project, proposal({payload: {argv: ['tool', '--token', 'abcdef123456'], cwd: '.'}}), /credential/)
  await refuses(project, proposal({payload: {argv: ['curl', 'https://user:secret@example.com/x'], cwd: '.'}}), /credential/)
  await refuses(project, proposal({expectedProof: 'ghp_' + 'a'.repeat(30)}), /credential/)
  await refuses(project, proposal({title: '\u001b[31mred'}), /control/)
  await refuses(project, proposal({title: 'two\nlines'}), /control/)
  await refuses(project, proposal({title: '   '}), /empty/)
  await refuses(project, proposal({title: ' padded'}), /whitespace/)
  await refuses(project, proposal({title: 'x'.repeat(121)}), /longer/)
  await refuses(project, proposal({why: 'x'.repeat(1001)}), /longer/)
  await refuses(project, proposal({expectedProof: ''}), /empty/)
  await refuses(project, proposal({why: 'bell\u0007'}), /control/)
  await refuses(project, proposal({why: 'right\u202eleft'}), /invisible/)
  await refuses(project, proposal({why: 'lone\ud800surrogate'}), /invisible/)
  await propose(project, proposal({why: 'Multi\nline\treason is fine'}))
}))

test('expiry must be an explicit, valid, future ISO time', () => withProject(async project => {
  for (const expiresAt of ['2099-01-01', '2099-01-01T00:00:00', 'tomorrow', '2099-02-30T00:00:00Z', '2099-13-01T00:00:00Z', '2099-01-01T24:00:00Z', '2000-01-01T00:00:00Z', 5, null, '2099-01-01T00:00:00+25:00']) {
    await refuses(project, proposal({expiresAt}), /expiresAt/)
  }
  await propose(project, proposal({expiresAt: '2099-01-01T00:00:00.500+02:00'}))
}))

test('git-head and command preconditions are closed and exact', () => withProject(async project => {
  const sha = 'a'.repeat(40)
  const record = await propose(project, proposal({preconditions: [
    {kind: 'git-head', cwd: '.', sha},
    {kind: 'command', argv: ['git', 'ls-remote', 'origin', 'main'], cwd: 'repos/child', expectedStdout: 'abc\trefs/heads/main'},
    {kind: 'git-head', cwd: 'repos/child', sha: 'b'.repeat(64)},
  ]}))
  assert.equal(record.preconditions.length, 3)
  for (const bad of [
    {kind: 'git-head', cwd: '.', sha: 'a'.repeat(39)}, {kind: 'git-head', cwd: '.', sha: 'A'.repeat(40)}, {kind: 'git-head', cwd: '.', sha: 'HEAD'},
    {kind: 'git-head', cwd: '.', sha: 'abc'}, {kind: 'git-head', cwd: '.'}, {kind: 'git-head', sha}, {kind: 'git-head', cwd: '.', sha, extra: 1},
    {kind: 'git-head', cwd: '/', sha}, {kind: 'git-head', cwd: '..', sha}, {kind: 'command', cwd: '.'}, {kind: 'command', argv: ['true']},
    {kind: 'command', argv: ['true'], cwd: '.', expectedStdout: ' padded '}, {kind: 'command', argv: ['true'], cwd: '.', expectedStdout: ''},
    {kind: 'command', argv: ['true'], cwd: '.', status: 'ok'}, {kind: 'file', cwd: '.'}, {}, 'git-head', null,
  ]) await refuses(project, proposal({title: JSON.stringify(bad).slice(0, 100), preconditions: [bad]}), /./)
  const same = {kind: 'git-head', cwd: '.', sha}
  await refuses(project, proposal({title: 'twice', preconditions: [same, {...same}]}), /repeat/)
  await refuses(project, proposal({title: 'many', preconditions: Array.from({length: 9}, (_, index) => ({kind: 'git-head', cwd: '.', sha: String(index).repeat(40)}))}), /items/)
}))

test('crew-session and crew-flow payloads reuse the launcher validation', () => withProject(async project => {
  const session = {session: 'review-1', agent: 'developer', model: 'sonnet', prompt: 'Review the change.'}
  const record = await propose(project, proposal({kind: 'crew-session', payload: session}))
  assert.deepEqual(record.payload, session)
  for (const bad of [{...session, agent: 'ghost'}, {...session, agent: 'tool-maker'}, {...session, model: 'gpt'}, {...session, session: '../x'}, {...session, prompt: ' '}, {...session, prompt: 'x'.repeat(4001)},
    {...session, extra: 1}, {session: 'a'}]) {
    await refuses(project, proposal({kind: 'crew-session', payload: bad}), /./)
  }
  const flow = {flow: 'build', task: 'ticket-9', prompt: 'Build it.', model: 'opus', board: {ref: 'acme/repo#12', itemId: 'PVTI_abc-1', type: 'Issue'}}
  assert.deepEqual((await propose(project, proposal({kind: 'crew-flow', payload: flow}))).payload, flow)
  assert.deepEqual((await propose(project, proposal({kind: 'crew-flow', title: 'minimal', payload: {flow: 'build', task: 'ticket-10', prompt: 'Go.'}}))).payload, {flow: 'build', task: 'ticket-10', prompt: 'Go.'})
  for (const bad of [{...flow, flow: 'unknown'}, {...flow, task: 'x-12-dev'}, {...flow, task: 'mejora-continua'}, {...flow, prompt: 'x'.repeat(1801)}, {...flow, model: 'nope'},
    {...flow, board: {ref: 'acme/repo', itemId: 'PVTI_abc', type: 'Issue'}}, {...flow, board: {ref: 'acme/repo#1', itemId: 'abc', type: 'Issue'}}, {...flow, board: {ref: 'acme/repo#1', itemId: 'PVTI_a', type: 'Epic'}},
    {...flow, board: {ref: 'acme/repo#1', itemId: 'PVTI_a', type: 'Issue', x: 1}}, {...flow, extra: 1}]) {
    await refuses(project, proposal({kind: 'crew-flow', title: 'bad', payload: bad}), /./)
  }
}))

test('an interactive template of a project with an issue origin is proposed from a requirement, not as a flow', () => withProject(async project => {
  writeFileSync(join(project.state, 'agents', 'reviewer.md'), 'Reviewer\n')
  writeFileSync(join(project.state, 'flows.json'), JSON.stringify({build: [{status: 'dev', agent: 'developer'}],
    planned: {extends: 'design', stages: ['design', 'dev'], after: []}}))
  const flow = {flow: 'planned', task: 'ticket-11', prompt: 'Build it.'}
  const offer = () => proposal({kind: 'crew-flow', title: 'design it', payload: flow})
  // Without an issue origin the design starts from the prompt, as any flow.
  assert.deepEqual((await propose(project, offer())).payload, flow)
  writeFileSync(join(project.state, 'config.json'), JSON.stringify({issues: {provider: 'github', repo: 'acme/app'}}))
  await refuses(project, proposal({kind: 'crew-flow', title: 'design again', payload: {...flow, task: 'ticket-12'}}), /Nueva tarea.*crew_new_task/)
  assert.ok((await propose(project, proposal({kind: 'crew-flow', title: 'build only', payload: {flow: 'build', task: 'ticket-13', prompt: 'Go.'}}))).id)
}))

test('where browser decisions are off an interactive template is not proposed, with or without an issue origin', () => withProject(async project => {
  writeFileSync(join(project.state, 'agents', 'reviewer.md'), 'Reviewer\n')
  writeFileSync(join(project.state, 'flows.json'), JSON.stringify({build: [{status: 'dev', agent: 'developer'}],
    planned: {extends: 'design', stages: ['design', 'dev'], after: []}}))
  const offer = task => proposal({kind: 'crew-flow', title: 'design ' + task, payload: {flow: 'planned', task, prompt: 'Build it.'}})
  await recordBrowserDecisions(project.state, false)
  await refuses(project, offer('ticket-11'), /CREW_UI_APPROVALS=1/)
  assert.ok((await propose(project, proposal({kind: 'crew-flow', title: 'build only', payload: {flow: 'build', task: 'ticket-12', prompt: 'Go.'}}))).id)
  // With an issue origin, pointing to Nueva tarea would be wrong: it starts nothing either.
  writeFileSync(join(project.state, 'config.json'), JSON.stringify({issues: {provider: 'github', repo: 'acme/app'}}))
  await refuses(project, offer('ticket-13'), /CREW_UI_APPROVALS=1/)
}))

test('manual payload carries only instructions', () => withProject(async project => {
  const record = await propose(project, proposal({kind: 'manual', payload: {instructions: 'Rotate the key in the vendor console.\nThen confirm.'}}))
  assert.equal(record.kind, 'manual')
  for (const payload of [{}, {instructions: ''}, {instructions: 'x', argv: ['echo']}, {instructions: 5}, {instructions: 'a\u001bb'}]) await refuses(project, proposal({kind: 'manual', payload}), /./)
}))

test('identical open proposals and queue floods are refused', () => withProject(async project => {
  await propose(project, proposal())
  await refuses(project, proposal({title: 'Same action, different title'}), /identical/)
  for (let index = 0; index < 49; index++) await propose(project, proposal({task: 'flood', payload: {argv: ['echo', String(index)], cwd: '.'}}))
  await refuses(project, proposal({task: 'flood', payload: {argv: ['echo', 'one more'], cwd: '.'}}), /Too many/)
}))

test('concurrent processes proposing at once all succeed with distinct ids', () => withProject(async project => {
  const script = `import {proposeHumanAction} from ${JSON.stringify(new URL('./human-actions.mjs', import.meta.url).href)}
    const n = process.argv[1]
    const r = await proposeHumanAction({workspace:${JSON.stringify(project.workspace)},state:${JSON.stringify(project.state)},createdBy:{session:'s',role:'r'},
    args:{...${JSON.stringify(proposal())}, title:'t'+n, payload:{argv:['echo',n],cwd:'.'}}})
    console.log(r.id)`
  // All eight start together: execFile returns at once and the children overlap.
  const runs = await Promise.all(Array.from({length: 8}, (_, index) => run(process.execPath, ['--input-type=module', '-e', script, String(index)])))
  assert.equal(new Set(runs.map(item => item.stdout.trim())).size, 8)
  assert.equal((await listHumanActions(project.base)).length, 8)
}))

test('every mutation refuses outside a human terminal, whatever it is told about the actor', () => withProject(async project => {
  const {id} = await propose(project, proposal())
  const {digest} = readEntry({...project.base, id})
  assert.deepEqual(Object.keys(store).filter(name => /^(?:record|decide|start|finish)/.test(name)).sort(), ['decideAction', 'finishAction', 'startAction'])
  const script = `import * as store from ${JSON.stringify(storeUrl)}
    const o = {workspace:${JSON.stringify(project.workspace)},state:${JSON.stringify(project.state)},id:${JSON.stringify(id)},digest:${JSON.stringify(digest)},actor:{user:'root',uid:0},now:new Date(0)}
    const attempts = [() => store.decideAction({...o,decision:'approved'}), () => store.decideAction({...o,decision:'rejected'}), () => store.startAction(o),
      () => store.finishAction({...o,status:'done',outcome:{exitCode:0,actor:{user:'root',uid:0},at:'2000-01-01T00:00:00Z'}})]
    for (const attempt of attempts) { try { await attempt(); console.log('ALLOWED') } catch (error) { console.log(error.code) } }`
  const environments = [{}, {CREW_SESSION: 'agent-1'}, {CLAUDECODE: ''}, {CODEX_THREAD_ID: 'x'}]
  const results = await Promise.all(environments.map(extra => run(process.execPath, ['--input-type=module', '-e', script], {env: {PATH: process.env.PATH, ...extra}})))
  for (const result of results) assert.deepEqual(result.stdout.trim().split('\n'), Array(4).fill('human-terminal-required'))
  assert.deepEqual(readdirSync(entryDir(project, id)), ['proposal.json'])
  assert.equal((await getHumanAction({...project.base, id})).status, 'proposed')
}))

test('status follows the recorded transitions; each step is written once and in order', () => withProject(async project => {
  const {id} = await propose(project, proposal())
  assert.throws(() => inertStep(project, id, 'running.json', {pid: process.pid}) || readEntry({...project.base, id}), /approved/)
  rmSync(join(entryDir(project, id), 'running.json'))
  inertStep(project, id, 'decision.json', {decision: 'approved', pid: process.pid})
  assert.equal((await getHumanAction({...project.base, id})).status, 'approved')
  inertStep(project, id, 'running.json', {pid: process.pid})
  assert.equal((await getHumanAction({...project.base, id})).status, 'running')
  assert.throws(() => inertStep(project, id, 'running.json', {pid: process.pid}), {code: 'EEXIST'})
  inertStep(project, id, 'final.json', {status: 'done', result: buildResult({exitCode: 0, stdout: 'finished\n'})})
  const done = await getHumanAction({...project.base, id})
  assert.equal(done.status, 'done')
  assert.equal(done.result.exitCode, 0)
  assert.equal(done.result.stdoutTail, 'finished\n')
  assert.equal(typeof done.result.actor.user, 'string')
}))

test('inconsistent step files are unreadable: done without running, or a decision for another proposal', () => withProject(async project => {
  const first = await propose(project, proposal())
  inertStep(project, first.id, 'decision.json', {decision: 'approved', pid: process.pid})
  inertStep(project, first.id, 'final.json', {status: 'done', result: buildResult({exitCode: 0})})
  assert.equal(readEntries(project.base).problems.length, 1)
  const second = await propose(project, proposal({title: 'Second'}))
  writeFileSync(join(entryDir(project, second.id), 'decision.json'), JSON.stringify({version: 1, decision: 'approved', pid: process.pid, at: new Date().toISOString(), actor: {user: 'x', uid: 1}, digest: 'a'.repeat(64)}), {mode: 0o600})
  assert.equal(readEntries(project.base).problems.length, 2)
}))

test('rejection is terminal and honest about who and why', () => withProject(async project => {
  const {id} = await propose(project, proposal())
  inertStep(project, id, 'decision.json', {decision: 'rejected', reason: 'Too risky'})
  const rejected = await getHumanAction({...project.base, id})
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.result.exitCode, null)
  assert.equal(rejected.result.reason, 'Too risky')
}))

test('a proposal that waits past its expiry reads as expired without a decision', () => withProject(async project => {
  const created = await createEntry({...project.base, createdBy: creator, args: proposal({expiresAt: new Date(Date.now() + 1000).toISOString()}), now: Date.now() - 5000})
  assert.equal(created.status, 'proposed')
  await new Promise(done => setTimeout(done, 1100))
  const late = await getHumanAction({...project.base, id: created.id})
  assert.equal(late.status, 'expired')
  assert.equal(late.result.exitCode, null)
  assert.match(late.result.reason, /Expired/)
  assert.equal(late.result.actor.user, 'crew')
  assert.deepEqual((await listHumanActions(project.base)).map(item => item.status), ['expired'])
}))

test('a runner that disappeared leaves a failed, interrupted action that can never run again', () => withProject(async project => {
  const {id} = await propose(project, proposal())
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  inertStep(project, id, 'decision.json', {decision: 'approved', pid: gone})
  inertStep(project, id, 'running.json', {pid: gone})
  const record = await getHumanAction({...project.base, id})
  assert.equal(record.status, 'failed')
  assert.match(record.result.reason, /Interrupted/)
}))

test('results are redacted, bounded and show control characters instead of emitting them', () => {
  const result = buildResult({exitCode: 1, stdout: 'x'.repeat(10000) + '\u001b[2Jtoken=abcd1234secret\nTail line\u0007', reason: 'Authorization: Bearer abcdefghijklmnop failed', actor: {user: 'owner', uid: 501}})
  assert.ok([...result.stdoutTail].length <= 4000)
  assert.ok(result.stdoutTail.endsWith('Tail line\\u{7}'))
  assert.ok(!result.stdoutTail.includes('abcd1234secret'))
  assert.ok(!result.stdoutTail.includes('\u001b'))
  assert.ok(!result.reason.includes('abcdefghijklmnop'))
  assert.deepEqual(result.actor, {user: 'owner', uid: 501})
})

test('unsafe, linked, corrupt, tampered and foreign storage fails closed', () => withProject(async project => {
  const kept = await propose(project, proposal({title: 'Kept'}))
  const victim = await propose(project, proposal({title: 'Victim', task: 'victim'}))
  const file = join(entryDir(project, victim.id), 'proposal.json')
  const original = readFileSync(file, 'utf8')
  const broken = async (mutate, restore) => {
    mutate()
    try {
      assert.deepEqual((await listHumanActions(project.base)).map(item => item.id), [kept.id])
      assert.equal(readEntries(project.base).problems.length, 1)
      await assert.rejects(getHumanAction({...project.base, id: victim.id}))
    } finally { restore() }
    assert.equal((await getHumanAction({...project.base, id: victim.id})).status, 'proposed')
  }
  await broken(() => writeFileSync(file, original.slice(0, 40), {mode: 0o600}), () => writeFileSync(file, original))
  await broken(() => writeFileSync(file, original.replace('Victim', 'Edited'), {mode: 0o600}), () => writeFileSync(file, original))
  await broken(() => writeFileSync(file, original.replace('"task":"victim"', '"task":"victim","status":"done"'), {mode: 0o600}), () => writeFileSync(file, original))
  await broken(() => chmodSync(file, 0o644), () => chmodSync(file, 0o600))
  await broken(() => chmodSync(entryDir(project, victim.id), 0o755), () => chmodSync(entryDir(project, victim.id), 0o700))
  const elsewhere = join(project.workspace, 'elsewhere.json')
  await broken(() => { renameSync(file, elsewhere); symlinkSync(elsewhere, file) }, () => { rmSync(file); renameSync(elsewhere, file) })
  await broken(() => linkSync(file, join(project.workspace, 'second-name')), () => rmSync(join(project.workspace, 'second-name')))
  const tampered = join(entryDir(project, victim.id), 'decision.json')
  writeFileSync(tampered, JSON.stringify({version: 1, decision: 'approved', at: new Date().toISOString(), actor: {user: 'x', uid: 1}, digest: 'f'.repeat(64), pid: process.pid}), {mode: 0o600})
  assert.equal(readEntries(project.base).problems.length, 1)
  rmSync(tampered)
  writeFileSync(join(entryDir(project, victim.id), 'final.json'), JSON.stringify({version: 1, status: 'done'}), {mode: 0o600})
  assert.equal(readEntries(project.base).problems.length, 1)
}))

test('a linked, foreign-mode or symlinked queue directory is never used', () => withProject(async project => {
  const root = join(project.state, 'human-actions')
  await propose(project, proposal())
  chmodSync(root, 0o755)
  await assert.rejects(listHumanActions(project.base), /Unsafe/)
  await assert.rejects(propose(project, proposal({title: 'Another'})), /Unsafe/)
  chmodSync(root, 0o700)
  const real = join(project.workspace, 'moved')
  renameSync(root, real)
  symlinkSync(real, root)
  await assert.rejects(listHumanActions(project.base), /Unsafe/)
}))

test('a crew-session carries a trusted launch target in its digest; commands keep their digests', () => withProject(async project => {
  const session = {session: 'review-1', agent: 'developer', model: 'sonnet', prompt: 'Review it.'}
  const direct = await propose(project, proposal({kind: 'crew-session', payload: session}))
  assert.deepEqual(direct.sessionTarget, {adapter: 'generic', cwd: project.workspace})
  assert.deepEqual(Object.keys(direct).slice(-4), ['expiresAt', 'sessionTarget', 'status', 'result'])
  const trusted = {adapter: 'custom-adapter', cwd: join(project.workspace, 'repos', 'not-created-yet')}
  const pinned = await proposeHumanAction({...project.base, createdBy: creator, args: proposal({title: 'Pinned', kind: 'crew-session', payload: session}), sessionTarget: trusted})
  assert.deepEqual(pinned.sessionTarget, trusted)
  // The digest covers the target: the stored fingerprint is exactly the canonical form, and editing the target makes the entry unreadable.
  const {id, createdAt, createdBy, status: _s, result: _r, ...fields} = pinned
  assert.equal(readEntry({...project.base, id}).digest, digestOf({id, createdAt, createdBy, ...fields}))
  const file = join(entryDir(project, id), 'proposal.json')
  const original = readFileSync(file, 'utf8')
  writeFileSync(file, original.replace('custom-adapter', 'other-adapter'))
  assert.throws(() => readEntry({...project.base, id}), /modified/)
  writeFileSync(file, original)
  // Reading never touches the directory: it was never created.
  assert.deepEqual((await getHumanAction({...project.base, id})).sessionTarget, trusted)
  // A command has no target and keeps the digest it always had.
  const command = await propose(project, proposal())
  assert.equal('sessionTarget' in command, false)
  const {id: commandId, createdAt: at, createdBy: by, status: _c, result: _d, ...commandFields} = command
  assert.equal(readEntry({...project.base, id: commandId}).digest, digestOf({id: commandId, createdAt: at, createdBy: by, ...commandFields}))
}))

test('the session target comes only from the trusted caller, with a closed, absolute, normalized, in-project shape', () => withProject(async project => {
  const session = proposal({kind: 'crew-session', payload: {session: 'review-1', agent: 'developer', model: 'sonnet', prompt: 'Review it.'}})
  const target = {adapter: 'generic', cwd: project.workspace}
  // Never from the agent's arguments or payload.
  await refuses(project, {...session, sessionTarget: target}, /unknown field/)
  await refuses(project, {...session, payload: {...session.payload, sessionTarget: target}}, /unknown field/)
  await refuses(project, {...session, payload: {...session.payload, cwd: '/'}}, /unknown field/)
  const bad = [{adapter: 'generic'}, {cwd: project.workspace}, {...target, extra: 1}, {...target, adapter: '../x'}, {...target, adapter: ''}, {...target, cwd: 'relative/dir'},
    {...target, cwd: project.workspace + '/../elsewhere'}, {...target, cwd: project.workspace + '/'}, {...target, cwd: project.workspace + '/a/./b'}, {...target, cwd: tmpdir()},
    {...target, cwd: project.workspace + '/x\u001by'}, {...target, cwd: project.workspace + '/' + 'a'.repeat(5000)}, {...target, cwd: 5}, 'generic', [], null]
  for (const sessionTarget of bad) {
    await assert.rejects(proposeHumanAction({...project.base, createdBy: creator, args: session, sessionTarget}), /./, JSON.stringify(sessionTarget))
  }
  // Other kinds never take one.
  for (const other of [proposal(), proposal({kind: 'manual', payload: {instructions: 'Do it.'}}), proposal({kind: 'crew-flow', payload: {flow: 'build', task: 'ticket-9', prompt: 'Go.'}})]) {
    await assert.rejects(proposeHumanAction({...project.base, createdBy: creator, args: other, sessionTarget: target}), /Only a crew-session/)
  }
  assert.deepEqual(await listHumanActions(project.base), [])
}))

test('agent evidence is detected by presence of any marker, even when empty, and named without values or command lines', () => {
  assert.deepEqual(markersPresent({PATH: '/bin', HOME: '/home/owner', CODEX_HOME: '/home/owner/.codex'}), [])
  for (const name of ['CREW_SESSION', 'CREW_AGENT', 'CREW_MODEL', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_AGENT_ID', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'CODEX_CI', 'CREW_CLI']) {
    assert.deepEqual(markersPresent({PATH: '/bin', [name]: ''}), [name])
  }
  // Settings many owners keep in their normal login environment are not session markers.
  assert.deepEqual(markersPresent({PATH: '/bin', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', CLAUDE_CODE_USE_BEDROCK: '1', CODEX_HOME: '/x', ANTHROPIC_API_KEY: 'x'}), [])
  assert.deepEqual(agentEvidence({PATH: '/bin', CREW_SESSION: 'secret-value'}, () => ['claude']), ['environment marker CREW_SESSION', 'ancestor process (claude)'])
  assert.deepEqual(agentEvidence({PATH: '/bin'}, () => []), [])
})

test('the guard needs a state directory and refuses a pipe even for a clean environment', async () => {
  await assert.rejects(assertHumanTerminal(''), {code: 'human-terminal-required'})
  const result = await run(process.execPath, ['--input-type=module', '-e', `import {assertHumanTerminal} from ${JSON.stringify(new URL('./human-action-guard.mjs', import.meta.url).href)}
    await assertHumanTerminal('/tmp/none').catch(error => console.log(error.code))`], {env: {PATH: process.env.PATH}})
  assert.equal(result.stdout.trim(), 'human-terminal-required')
})

test('a new proposal and a stored one share one shape', () => withProject(async project => {
  const fresh = await validateProposal(proposal({kind: 'crew-session', payload: {session: 's1', agent: 'developer', model: 'sonnet', prompt: 'Go.'}, preconditions: [{kind: 'git-head', cwd: '.', sha: 'a'.repeat(40)}]}), project.base)
  assert.deepEqual(validateStoredProposal(structuredClone(fresh)), fresh)
  assert.throws(() => validateStoredProposal({...fresh, status: 'done'}), /unknown field/)
  assert.throws(() => validateStoredProposal({...fresh, payload: {...fresh.payload, agent: '../x'}}), /valid name/)
}))

test('the source of the queue modules offers no programmatic approval or run', () => {
  for (const file of ['human-actions.mjs', 'human-action-cli.mjs']) {
    const source = readFileSync(fileURLToPath(new URL('./' + file, import.meta.url)), 'utf8')
    assert.doesNotMatch(source, /process\.env\.(?:CREW_HUMAN|HUMAN_ACTION)|--yes|--force|--confirm|--approve/i)
  }
})
