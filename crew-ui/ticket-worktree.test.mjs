// Issues #30-#33: launch validation and effective directory, placement evidence, worktree creation, session relocation.
// The adapter is a fake bin/crew that execs the REAL crew.mjs (so the directory guard and the run-directory evidence are the
// production code); bin/worktree, the Claude binary and the live processes are fakes. Git repositories are real temporary ones.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import { createHandler } from './mcp-crew.mjs'
import { claudeEvents } from './claude.mjs'
import { acquireLock } from './task-locks.mjs'
import { linkRelocation, readLaunchRecord, readRegistry, recordSession, workspaceId, writeLaunchRecord } from './operator.mjs'
import { launchTarget, readRunCwds, sessionPlacement } from './placement.mjs'
import { processIdentity } from './processes.mjs'
import { relocateSession, verifyArtifact } from './recovery.mjs'
import { createTicketWorktree } from './worktree-action.mjs'
import { ensureTicketSettings } from './ticket-settings.mjs'

const crewCli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const wait = ms => new Promise(done => setTimeout(done, ms))
const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {cwd, encoding:'utf8', stdio:'pipe'}).trim()
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const sid = n => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-dddddddddddd`
const rawLines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean)
const payload = response => JSON.parse(response.result.content[0].text)
const call = (handle, name, args = {}) => handle({jsonrpc:'2.0', id:1, method:'tools/call', params:{name, arguments:args}})
const text = response => response.result.content[0].text

async function until(read, ms = 8000) {
  for (let waited = 0; waited < ms; waited += 50) {
    const value = await read()
    // A launch directory can contain a staging name while writeJson is
    // publishing the record. Never use its temporary suffix as a session ID.
    const pending = Array.isArray(value) && value.some(entry =>
      typeof entry === 'string' && /^ETP-\d+-[\da-f-]{36}\.json\./i.test(entry))
    if (!pending && (value?.length ?? value)) return value
    await wait(50)
  }
  throw Error('timed out')
}

const adapter = `#!/usr/bin/env bash
set -euo pipefail
ticket="$1"; shift
workspace="$(cd "$(dirname "$0")/.." && pwd -P)"
printf '%s %s\\n' "$ticket" "$*" >> "$FAKE_ADAPTER_LOG"
action="\${1:-help}"; (($#)) && shift
task="$workspace/worktrees/$ticket"
[[ -d "$task" && ! -L "$task" ]] || { echo 'crew: missing ticket worktree' >&2; exit 2; }
here="$(pwd -P)"
case "$here" in "$task"|"$task"/*) code="$here" ;; *) code="$task" ;; esac
[[ -d "$code" ]] || { echo 'crew: missing checkout' >&2; exit 2; }
[[ -z "\${FAKE_ADAPTER_ESCAPE:-}" ]] || code="$FAKE_ADAPTER_ESCAPE"
export CREW_SESSION="$ticket" CREW_AGENT="\${CREW_AGENT:-EtendoAgent}" CREW_MODEL="\${CREW_MODEL:-unknown}"
case "$action" in
  status) echo "adapter $ticket status cwd=$(pwd -P)" ;;
  run) cd "$code"; exec node "$CREW_REPO/crew.mjs" run --state-root "$workspace" --cwd "$code" "$@" ;;
  *) echo "unsupported $action" >&2; exit 2 ;;
esac
`

const worktreeScript = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_WT_LOG"
ticket="$1"
workspace="$(cd "$(dirname "$0")/.." && pwd -P)"
if [[ "\${2:-}" == --dry-run ]]; then echo "plan for $ticket"; exit 0; fi
[[ -z "\${FAKE_WT_SLEEP:-}" ]] || sleep "$FAKE_WT_SLEEP"
dest="$workspace/worktrees/$ticket"
[[ ! -e "$dest" ]] || { echo "worktree: task worktree already exists" >&2; exit 2; }
[[ -z "\${CREW_REPOSITORY-}" ]] || { echo "worktree: an inherited CREW_REPOSITORY reached the script" >&2; exit 2; }
mkdir -p "$dest/schema-forge"
if [[ "\${FAKE_WT_FAIL:-}" == 1 ]]; then echo 'worktree: could not merge' >&2; exit 2; fi
git init -q "$dest"; git init -q "$dest/schema-forge"
echo "core - feature/$ticket" > "$dest/worktree.conf"
# The root is a checkout from here on, while the creation goes on.
while [[ -n "\${FAKE_WT_HOLD:-}" && ! -e "$FAKE_WT_HOLD" ]]; do sleep 0.05; done
[[ "\${FAKE_WT_FAIL:-}" != late ]] || { echo 'worktree: could not align' >&2; exit 2; }
echo "Worktree: $dest"
`

async function fixture({tickets = ['ETP-1']} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ticket-worktree-')))
  const workspace = join(root, 'ws')
  await mkdir(join(workspace, 'bin'), {recursive:true})
  await mkdir(join(workspace, 'worktrees'))
  execFileSync(process.execPath, [crewCli, 'init'], {cwd:workspace, stdio:'pipe'})
  await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
  for (const role of ['schema-forge-developer', 'qa']) await writeFile(join(workspace, '.crew', 'agents', role + '.md'), '# role\n')
  await writeFile(join(workspace, 'bin', 'crew'), adapter, {mode:0o755})
  await writeFile(join(workspace, 'bin', 'worktree'), worktreeScript, {mode:0o755})
  for (const ticket of tickets) {
    const code = join(workspace, 'worktrees', ticket, 'schema-forge')
    await mkdir(code, {recursive:true})
    git(join(workspace, 'worktrees', ticket), 'init', '-q')
    git(code, 'init', '-q')
  }
  const fakeClaude = join(root, 'claude-bin')
  await writeFile(fakeClaude, `#!${process.execPath}
const fs = require('fs')
fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({argv:process.argv.slice(2), cwd:process.cwd()}) + '\\n')
let input = ''; process.stdin.on('data', c => input += c).on('end', () => { fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({stdin:input}) + '\\n') })
`, {mode:0o755})
  const logs = {adapter:join(root, 'adapter.log'), worktree:join(root, 'worktree.log'), claude:join(root, 'claude.log')}
  const claudeRoot = join(root, 'claude-config', 'projects')
  await mkdir(claudeRoot, {recursive:true})
  const env = {...process.env, CREW_REPO:fileURLToPath(new URL('..', import.meta.url)), CREW_CLAUDE_BIN:fakeClaude, FAKE_ADAPTER_LOG:logs.adapter,
    FAKE_WT_LOG:logs.worktree, FAKE_CLAUDE_LOG:logs.claude, CLAUDE_CONFIG_DIR:join(root, 'claude-config'), ANTHROPIC_API_KEY:'secret', CREW_REPOSITORY:'inherited'}
  const state = join(workspace, '.crew')
  const dispatch = createHandler({workspace, state, etendo:true, env})
  // This fixture models sequential launches. Log output precedes process exit
  // and lock release, so neither a log line nor a fixed delay is a barrier.
  const handle = async request => {
    const result = await dispatch(request)
    const {name, arguments:args} = request.params ?? {}
    if (['crew_start_session','crew_continue_session'].includes(name) && !result.result?.isError) {
      await until(() => !existsSync(join(state, 'operator-chat', args.ticket + '.lock')))
    }
    return result
  }
  return {root, workspace, state, env, logs, claudeRoot, handle, project:workspaceId(workspace)}
}

const start = (handle, ticket, extra = {}) => call(handle, 'crew_start_session', {ticket, agent:'qa', model:'sonnet', prompt:'hola', ...extra})

// --- #30 ------------------------------------------------------------------------------------------------------------

test('#30 a ticket without a worktree is rejected explicitly before any process starts', async () => {
  const f = await fixture()
  try {
    const response = await start(f.handle, 'ETP-9')
    assert.equal(response.result.isError, true)
    assert.match(text(response), /ETP-9 has no worktree.*nothing was launched.*create-worktree/s)
    assert.deepEqual(await rawLines(f.logs.adapter), [], 'bin/crew was never invoked')
    assert.deepEqual(await readdir(join(f.state, 'operator-chat')).catch(() => []), [], 'no lock, log or launch record was created')
    assert.equal(existsSync(join(f.workspace, 'worktrees', 'ETP-9')), false, 'nothing was created as a fallback')
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#30 unsafe or non-checkout worktrees are refused: symlinks, non-git directories, parent checkouts', async () => {
  const f = await fixture({tickets:['ETP-1']})
  try {
    const {workspace, root} = f
    await mkdir(join(root, 'elsewhere', 'schema-forge'), {recursive:true})
    git(join(root, 'elsewhere', 'schema-forge'), 'init', '-q')
    await symlink(join(root, 'elsewhere'), join(workspace, 'worktrees', 'ETP-2'))            // whole worktree is a symlink
    await mkdir(join(workspace, 'worktrees', 'ETP-3'))                                         // a directory that is not a checkout
    await mkdir(join(workspace, 'worktrees', 'ETP-4', 'schema-forge'), {recursive:true})       // plain schema-forge inside a git worktree root
    git(join(workspace, 'worktrees', 'ETP-4'), 'init', '-q')
    await mkdir(join(workspace, 'worktrees', 'ETP-5'))
    git(join(workspace, 'worktrees', 'ETP-5'), 'init', '-q')
    await symlink(join(root, 'elsewhere', 'schema-forge'), join(workspace, 'worktrees', 'ETP-5', 'schema-forge')) // checkout symlinked out
    const codes = {}
    for (const ticket of ['ETP-2', 'ETP-3', 'ETP-4', 'ETP-5']) codes[ticket] = (await launchTarget(workspace, ticket).catch(error => error)).code
    // The directory is always the worktree root, so a plain or symlinked schema-forge no longer decides launchability.
    assert.deepEqual(codes, {'ETP-2':'unsafe_worktree', 'ETP-3':'not_a_checkout', 'ETP-4':undefined, 'ETP-5':undefined})
    for (const ticket of ['ETP-2', 'ETP-3']) assert.equal((await start(f.handle, ticket)).result.isError, true)
    assert.deepEqual(await rawLines(f.logs.adapter), [], 'the refused ones never reached bin/crew')
    // The symlinked checkout is never granted: it stays out of the shared settings.
    const settings = await ensureTicketSettings(join(workspace, 'worktrees', 'ETP-5'))
    assert.deepEqual([settings.repos, settings.skipped.map(item => item.repo).includes('schema-forge')], [['.'], true])
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#30 a valid worktree runs in the ticket worktree root for every role, with the shared settings written first', async () => {
  const f = await fixture()
  try {
    const started = payload(await start(f.handle, 'ETP-1'))
    const code = join(f.workspace, 'worktrees', 'ETP-1')
    assert.equal(started.cwd, code)
    const settingsFile = join(code, '.claude', 'settings.local.json')
    const permissions = JSON.parse(await readFile(settingsFile, 'utf8')).permissions.allow
    assert.ok(permissions.includes(`Bash(git -C ${join(code, 'schema-forge')} *)`) && permissions.includes(`Edit(/${code}/**)`))
    const claudeRun = (await until(async () => (await lines(f.logs.claude)).filter(entry => entry.argv))).at(0)
    assert.equal(await realpath(claudeRun.cwd), code, 'the Claude process really ran in the authorized checkout')
    const [evidence] = await until(() => readRunCwds(f.state))
    assert.equal(evidence.cwd, code)
    assert.equal(evidence.requiredRoot, join(f.workspace, 'worktrees', 'ETP-1'))
    assert.equal(evidence.session, 'ETP-1')
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#30 every role gets the same root directory and the same settings; an old native session resumes where it began', async () => {
  const f = await fixture()
  try {
    const root = join(f.workspace, 'worktrees', 'ETP-1'), forge = join(root, 'schema-forge')
    const first = payload(await start(f.handle, 'ETP-1', {agent:'qa'}))
    const settingsFile = join(root, '.claude', 'settings.local.json')
    const afterQa = await readFile(settingsFile, 'utf8')
    await until(async () => (await lines(f.logs.claude)).filter(entry => entry.argv))
    await until(async () => !(await rawLines(join(f.state, 'operator-chat')).catch(() => []).length)) // lock is released when the fake exits
    const second = payload(await start(f.handle, 'ETP-1', {agent:'schema-forge-developer'}))
    assert.deepEqual([first.cwd, second.cwd], [root, root])
    assert.equal(await readFile(settingsFile, 'utf8'), afterQa, 'a different role changes nothing')
    // An older session that began in schema-forge (native transcript) is resumed from exactly that directory.
    const old = sid(5)
    await transcript(f, old, forge)
    await recordSession(f.state, 'ETP-1', 'dev', old)
    await until(async () => !(await lines(f.logs.claude)).length || (await lines(f.logs.claude)).filter(entry => entry.argv).length >= 2)
    const resumed = payload(await call(f.handle, 'crew_continue_session', {ticket:'ETP-1', agent:'qa', model:'sonnet', session_id:old, prompt:'sigue'}))
    assert.equal(resumed.cwd, forge)
    assert.equal(resumed.exception.kind, 'legacy_resume_cwd')
    const runs = (await until(async () => { const all = (await lines(f.logs.claude)).filter(entry => entry.argv); return all.length >= 3 && all })).at(-1)
    assert.equal(await realpath(runs.cwd), forge)
    assert.deepEqual(runs.argv.slice(runs.argv.indexOf('--add-dir'), runs.argv.indexOf('--add-dir') + 4), ['--add-dir', root, '--settings', settingsFile])
    assert.ok(runs.argv.includes('--resume'))
    const wrapped = (await rawLines(f.logs.adapter)).filter(line => / run /.test(line)).at(-1)
    assert.doesNotMatch(wrapped.split(' -- ')[0] ?? '', /--add-dir|--settings/, 'the flags go to the Claude executable only')
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#30 crew.mjs refuses an adapter that points the run outside the ticket worktree: nothing runs, nothing is logged as started', async () => {
  const f = await fixture()
  try {
    await mkdir(join(f.root, 'other-checkout'))
    git(join(f.root, 'other-checkout'), 'init', '-q')
    const handle = createHandler({workspace:f.workspace, state:f.state, etendo:true, env:{...f.env, FAKE_ADAPTER_ESCAPE:join(f.root, 'other-checkout')}})
    await start(handle, 'ETP-1')
    await until(async () => (await rawLines(f.logs.adapter)).length)
    await wait(1200)
    assert.deepEqual(await lines(f.logs.claude), [], 'Claude never ran in the other checkout')
    assert.deepEqual(await readRunCwds(f.state), [], 'no run-directory evidence for a refused run')
    assert.doesNotMatch(await readFile(join(f.state, 'live.log'), 'utf8').catch(() => ''), /ETP-1.*START/)
    // A symlink inside the worktree that resolves outside is refused as well.
    await symlink(join(f.root, 'other-checkout'), join(f.workspace, 'worktrees', 'ETP-1', 'link'))
    const handle2 = createHandler({workspace:f.workspace, state:f.state, etendo:true, env:{...f.env, FAKE_ADAPTER_ESCAPE:join(f.workspace, 'worktrees', 'ETP-1', 'link')}})
    await start(handle2, 'ETP-1')
    await wait(1200)
    assert.deepEqual(await lines(f.logs.claude), [])
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

// --- #31 ------------------------------------------------------------------------------------------------------------

async function transcript(f, id, cwd, {edits = []} = {}) {
  const dir = join(f.claudeRoot, 'proj-' + id.slice(0, 8))
  await mkdir(dir, {recursive:true})
  const rows = [
    {type:'user', sessionId:id, cwd, timestamp:'2026-01-01T00:00:00.000Z', message:{role:'user', content:'Implement the change for ETP-1'}},
    {type:'assistant', sessionId:id, cwd, timestamp:'2026-01-01T00:00:05.000Z', message:{id:'m1', model:'claude-sonnet', role:'assistant',
      content:[{type:'text', text:'Editing the files now.'}, ...edits.map((file, index) => ({type:'tool_use', id:'t' + index, name:file.endsWith('new.txt') ? 'Write' : 'Edit', input:{file_path:file}}))]}},
  ]
  await writeFile(join(dir, id + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
}

test('#31 crew_status flags sessions observed outside the worktree with their real path, keeps inside ones unmarked and legacy ones unknown', async () => {
  const f = await fixture()
  try {
    const outsidePath = join(f.workspace, 'stack', 'etendo_core')
    await mkdir(outsidePath, {recursive:true})
    const [inside, outside, legacy] = [sid(1), sid(2), sid(3)]
    const code = join(f.workspace, 'worktrees', 'ETP-1', 'schema-forge')
    await transcript(f, inside, code)
    await transcript(f, outside, outsidePath)
    for (const id of [inside, outside, legacy]) await recordSession(f.state, 'ETP-1', 'dev', id)
    const status = payload(await call(f.handle, 'crew_status', {ticket:'ETP-1'}))
    const by = Object.fromEntries(status.sessions.map(item => [item.sessionId, item.placement]))
    assert.deepEqual([by[inside].state, by[inside].path], ['inside', code])
    assert.deepEqual([by[outside].state, by[outside].path, by[outside].source], ['outside', outsidePath, 'claude-transcript'])
    assert.deepEqual([by[legacy].state, by[legacy].path], ['unknown', null], 'no evidence stays unknown')
    assert.deepEqual(status.outsideWorktree, [{sessionId:outside, path:outsidePath}])
    assert.deepEqual(status.resumable.sort(), [inside, outside, legacy].sort(), 'historical sessions remain consultable')
    assert.equal(status.worktree.ready, true)
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#31 crew-run evidence alone marks a session; conflicting evidence marks it too; resume of an outside session is refused', async () => {
  const f = await fixture()
  try {
    const id = sid(4)
    await mkdir(join(f.state, 'sessions'), {recursive:true})
    await writeFile(join(f.state, 'sessions', 'run-cwd.jsonl'), JSON.stringify({time:'2026-01-01T00:00:00.000Z', session:'ETP-1', agent:'qa', label:'claude-' + id.slice(0, 8), cwd:join(f.root, 'somewhere')}) + '\n')
    await recordSession(f.state, 'ETP-1', 'dev', id)
    const status = payload(await call(f.handle, 'crew_status', {ticket:'ETP-1'}))
    assert.equal(status.sessions[0].placement.state, 'outside')
    assert.equal(status.sessions[0].placement.source, 'crew-run')
    const resumed = await call(f.handle, 'crew_continue_session', {ticket:'ETP-1', agent:'qa', model:'sonnet', session_id:id, prompt:'go on'})
    assert.equal(resumed.result.isError, true)
    assert.match(text(resumed), /ran outside the ETP-1 worktree.*crew_relocate_session/s)
    assert.deepEqual((await rawLines(f.logs.adapter)).filter(line => / run /.test(line)), [], 'a resume never silently runs in another directory')
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#31 the feed marker carries the real directory, including sessions inside the workspace but outside any worktree', async () => {
  const f = await fixture()
  try {
    const key = f.workspace.replace(/[^a-zA-Z0-9]/g, '-')
    const stray = join(f.workspace, 'stack', 'etendo_core')
    const id = sid(5)
    const dir = join(f.claudeRoot, key + '-stack-etendo_core')
    await mkdir(dir, {recursive:true})
    await writeFile(join(dir, id + '.jsonl'), [{type:'user', sessionId:id, cwd:stray, timestamp:new Date().toISOString(), message:{role:'user', content:'Work on ETP-1 as the qa agent'}}].map(row => JSON.stringify(row)).join('\n') + '\n')
    const crew = [{type:'activity', provider:'claude', session:'ETP-1', agent:'qa', action:'claude-x', time:new Date(Date.now() - 2000).toISOString(), text:'START executor=process model=claude-sonnet'}]
    const {events} = await claudeEvents(f.workspace, crew, f.claudeRoot)
    const marker = events.find(event => event.marker)
    assert.equal(marker.sessionId, id)
    assert.equal(marker.session, 'ETP-1')
    assert.equal(marker.cwd, stray)
    const placement = await sessionPlacement({workspace:f.workspace, state:f.state, ticket:'ETP-1', sessionId:id, nativeCwd:marker.cwd, claudeRoot:f.claudeRoot})
    assert.deepEqual([placement.state, placement.path], ['outside', stray])
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

// --- #32 ------------------------------------------------------------------------------------------------------------

test('#32 creating a ticket worktree runs only bin/worktree <ticket>, verifies the directory and unlocks status and start', async () => {
  const f = await fixture({tickets:[]})
  try {
    const before = payload(await call(f.handle, 'crew_status', {ticket:'ETP-7'}))
    assert.equal(before.worktree.ready, false)
    assert.equal(before.worktree.create, 'crew_create_worktree')
    const created = payload(await call(f.handle, 'crew_create_worktree', {ticket:'ETP-7'}))
    assert.deepEqual([created.status, created.created], ['created', true])
    assert.equal(created.cwd, join(f.workspace, 'worktrees', 'ETP-7'))
    // Fresh creation writes the shared permissions itself, whatever toolchain the adapter has: the fake bin/worktree never does.
    const settingsFile = join(f.workspace, 'worktrees', 'ETP-7', '.claude', 'settings.local.json')
    assert.equal(created.settings.file, settingsFile)
    assert.deepEqual(created.settings.repos, ['.', 'schema-forge'])
    assert.ok(JSON.parse(await readFile(settingsFile, 'utf8')).permissions.allow.includes(`Bash(git -C ${join(f.workspace, 'worktrees', 'ETP-7', 'schema-forge')} *)`))
    assert.deepEqual((await readFile(f.logs.worktree, 'utf8')).trim().split('\n'), ['ETP-7'], 'fixed argument vector: the ticket only')
    const after = payload(await call(f.handle, 'crew_status', {ticket:'ETP-7'}))
    assert.equal(after.worktree.ready, true)
    assert.match(after.adapter, /adapter ETP-7 status/)
    const startedSession = payload(await start(f.handle, 'ETP-7'))
    assert.equal(startedSession.cwd, created.cwd)
    await until(async () => (await lines(f.logs.claude)).length)
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#32 repeating the action keeps the existing worktree and never runs bin/worktree again', async () => {
  const f = await fixture({tickets:[]})
  try {
    await call(f.handle, 'crew_create_worktree', {ticket:'ETP-7'})
    const marker = join(f.workspace, 'worktrees', 'ETP-7', 'schema-forge', 'work.txt')
    await writeFile(marker, 'uncommitted work')
    const again = payload(await call(f.handle, 'crew_create_worktree', {ticket:'ETP-7'}))
    assert.deepEqual([again.status, again.created], ['exists', false])
    assert.equal(await readFile(marker, 'utf8'), 'uncommitted work')
    assert.equal((await readFile(f.logs.worktree, 'utf8')).trim().split('\n').length, 1)
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#32 no arbitrary path, option or command reaches bin/worktree; dry_run previews without creating', async () => {
  const f = await fixture({tickets:[]})
  try {
    for (const ticket of ['../x', 'ETP-7 --root /tmp', 'feature/ETP-7', 'ETP-7;ls', '', undefined]) {
      assert.equal((await call(f.handle, 'crew_create_worktree', {ticket})).result.isError, true, String(ticket))
    }
    assert.equal((await call(f.handle, 'crew_create_worktree', {ticket:'ETP-7', root:'/tmp/evil', base:'x'})).result.isError ?? false, false, 'unknown fields are ignored, never forwarded')
    assert.deepEqual((await readFile(f.logs.worktree, 'utf8')).trim().split('\n'), ['ETP-7'])
    await rm(join(f.workspace, 'worktrees', 'ETP-7'), {recursive:true})
    const dry = payload(await call(f.handle, 'crew_create_worktree', {ticket:'ETP-8', dry_run:true}))
    assert.deepEqual([dry.status, dry.created], ['dry_run', false])
    assert.deepEqual((await readFile(f.logs.worktree, 'utf8')).trim().split('\n'), ['ETP-7', 'ETP-8 --dry-run'])
    assert.equal(existsSync(join(f.workspace, 'worktrees', 'ETP-8')), false)
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#32 a failed or cut-off creation is reported with where it stopped, kept as is, and not retried over', async () => {
  const f = await fixture({tickets:[]})
  try {
    const failing = createHandler({workspace:f.workspace, state:f.state, etendo:true, env:{...f.env, FAKE_WT_FAIL:'1'}})
    const failed = payload(await call(failing, 'crew_create_worktree', {ticket:'ETP-7'}))
    assert.equal(failed.status, 'failed')
    assert.match(failed.output, /could not merge/)
    assert.equal(existsSync(join(f.workspace, 'worktrees', 'ETP-7', 'schema-forge')), true, 'the partial worktree is left in place')
    const again = payload(await call(f.handle, 'crew_create_worktree', {ticket:'ETP-7'}))
    assert.equal(again.status, 'incomplete')
    assert.equal(again.path, join(f.workspace, 'worktrees', 'ETP-7'))
    assert.equal((await readFile(f.logs.worktree, 'utf8')).trim().split('\n').length, 1, 'bin/worktree was not run again over the partial worktree')
    assert.match((await start(f.handle, 'ETP-7').then(text)), /nothing was launched/)
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#32 a folder that is already a checkout is not ready while its creation runs or after it was cut short', async () => {
  const f = await fixture({tickets:[]})
  try {
    const release = join(f.root, 'release')
    const held = createHandler({workspace:f.workspace, state:f.state, etendo:true, env:{...f.env, FAKE_WT_HOLD:release}})
    const create = async (ticket, handle = f.handle) => payload(await call(handle, 'crew_create_worktree', {ticket}))
    const first = create('ETP-7', held)
    await until(() => existsSync(join(f.workspace, 'worktrees', 'ETP-7', 'worktree.conf')))
    assert.equal((await create('ETP-7')).status, 'in_progress')
    await writeFile(release, '')
    assert.equal((await first).status, 'created')
    assert.equal((await create('ETP-7')).status, 'exists')

    // Nothing recorded its end: the process that ran it went away. The answer never asks to remove the folder.
    const journal = join(f.state, 'operator-chat', 'worktree-ETP-7.json')
    await writeFile(journal, JSON.stringify({ticket:'ETP-7', status:'running'}))
    const cut = await create('ETP-7')
    assert.equal(cut.status, 'incomplete')
    assert.doesNotMatch(cut.note, /remove|delete/i)
    assert.equal(payload(await call(f.handle, 'crew_status', {ticket:'ETP-7'})).worktree.ready, false)
    // The answer names the way out for a project whose script does not write the journal.
    assert.ok(cut.note.includes(`set "status" to "created" in ${journal}`), cut.note)
    await writeFile(journal, JSON.stringify({ticket:'ETP-7', status:'created'}))
    assert.equal((await create('ETP-7')).status, 'exists')
    assert.equal(payload(await call(f.handle, 'crew_status', {ticket:'ETP-7'})).worktree.ready, true)
    assert.equal(payload(await start(f.handle, 'ETP-7')).cwd, join(f.workspace, 'worktrees', 'ETP-7'))
    // A held lock blocks whatever the journal says.
    const lock = await acquireLock(f.state, 'ETP-7', process.pid, 'worktree-ETP-7')
    assert.equal((await create('ETP-7')).status, 'in_progress')
    await lock.release()

    // A reported failure does not block a folder that is already a checkout.
    const failing = createHandler({workspace:f.workspace, state:f.state, etendo:true, env:{...f.env, FAKE_WT_FAIL:'late'}})
    assert.equal((await create('ETP-8', failing)).status, 'failed')
    assert.equal((await create('ETP-8')).status, 'exists')
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('#156 a script that ends at once leaves no lock update behind: nothing recreates the state folder after the call', async () => {
  const f = await fixture({tickets:[]})
  let removed, asked, timer
  // The identity of the script is held back until the state folder is gone, or for a while if the call waits for it.
  const folderRemoved = new Promise(done => { removed = done })
  const heldBack = new Promise(done => { timer = setTimeout(done, 3000) })
  const identity = pid => {
    if (pid === process.pid) return processIdentity(pid)
    return asked = Promise.race([folderRemoved, heldBack]).then(() => null)
  }
  try {
    const result = await createTicketWorktree({workspace:f.workspace, state:f.state, ticket:'ETP-7', env:{...f.env, FAKE_WT_FAIL:'1'}, lockDeps:{identity}})
    assert.equal(result.status, 'failed')
    await rm(f.state, {recursive:true})
    removed()
    assert.ok(asked, 'the lock asked for the script')
    await asked
    await wait(500)
    assert.equal(existsSync(f.state), false)
  } finally {
    clearTimeout(timer)
    removed()
    await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150})
  }
})

test('#32 concurrent creations of the same ticket start bin/worktree once', async () => {
  const f = await fixture({tickets:[]})
  try {
    const slow = createHandler({workspace:f.workspace, state:f.state, etendo:true, env:{...f.env, FAKE_WT_SLEEP:'1'}})
    const results = (await Promise.all([call(slow, 'crew_create_worktree', {ticket:'ETP-7'}), call(slow, 'crew_create_worktree', {ticket:'ETP-7'})])).map(payload)
    assert.deepEqual(results.map(item => item.status).sort(), ['created', 'in_progress'])
    assert.equal((await readFile(f.logs.worktree, 'utf8')).trim().split('\n').length, 1)
    assert.equal(payload(await call(slow, 'crew_status', {ticket:'ETP-7'})).worktree.ready, true)
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

// --- #33 ------------------------------------------------------------------------------------------------------------

function childCleanup(child) {
  const closed = new Promise(done => child.once('close', done))
  return async () => {
    child.ref()
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
}

/** A source repository (where the session wrongly ran) and the ticket worktree as a git worktree of the same repository. */
async function relocationFixture({sameRepo = true} = {}) {
  const f = await fixture({tickets:[]})
  let stopLive
  const cleanup = async () => {
    try { await stopLive?.() }
    finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
  }
  try {
    const source = join(f.workspace, 'stack', 'schema-forge-src')
    await mkdir(source, {recursive:true})
    git(source, 'init', '-q', '-b', 'main')
    for (const [name, body] of [['a.txt', 'one\n'], ['b.txt', 'one\n']]) await writeFile(join(source, name), body)
    git(source, 'add', '.'); git(source, 'commit', '-q', '-m', 'base')
    const task = join(f.workspace, 'worktrees', 'ETP-1')
    await mkdir(task, {recursive:true})
    git(task, 'init', '-q')
    const code = join(task, 'schema-forge')
    if (sameRepo) git(source, 'worktree', 'add', '-q', '-b', 'feature/ETP-1', code)
    else { await mkdir(code); git(code, 'init', '-q', '-b', 'main'); await writeFile(join(code, 'a.txt'), 'one\n'); git(code, 'add', '.'); git(code, 'commit', '-q', '-m', 'base') }
    // The mislocated session edited a.txt and created new.txt (its own tool calls); b.txt was already dirty (not its change).
    await writeFile(join(source, 'a.txt'), 'one\nsession change\n')
    await writeFile(join(source, 'b.txt'), 'one\nsomeone else\n')
    await writeFile(join(source, 'new.txt'), 'created by the session\n')
    const id = randomUUID()
    await transcript(f, id, source, {edits:[join(source, 'a.txt'), join(source, 'new.txt')]})
    await recordSession(f.state, 'ETP-1', 'dev', id)
    // The live Claude process Crew launched: argv carries the session id, identity (pid + start time) is in the launch record.
    const live = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', '--', '--session-id', id], {stdio:'ignore', detached:true})
    stopLive = childCleanup(live)
    await once(live, 'spawn')
    live.unref()
    const identity = await until(() => processIdentity(live.pid))
    await writeLaunchRecord(f.state, {ticket:'ETP-1', sessionId:id, pid:live.pid, started:identity.started, cwd:source, worktree:task, label:'claude-' + id.slice(0, 8), at:new Date().toISOString()})
    const snapshot = () => ({status:git(source, 'status', '--porcelain'), a:execFileSync('cat', [join(source, 'a.txt')], {encoding:'utf8'}), b:execFileSync('cat', [join(source, 'b.txt')], {encoding:'utf8'}), newFile:existsSync(join(source, 'new.txt'))})
    const run = (extra = {}) => relocateSession({workspace:f.workspace, state:f.state, project:f.project, ticket:'ETP-1', sessionId:id, env:f.env, claudeRoot:f.claudeRoot,
      graceMs:3000, verifyMs:6000, ...extra})
    return {...f, source, task, code, id, live, snapshot, run, cleanup}
  } catch (error) {
    await cleanup()
    throw error
  }
}

test('#33 the plan is read-only: nothing is stopped, written or changed', async () => {
  const r = await relocationFixture()
  try {
    const before = r.snapshot()
    const plan = await r.run()
    assert.equal(plan.status, 'plan')
    assert.deepEqual(plan.blockers, [])
    assert.equal(plan.placement.state, 'outside')
    assert.deepEqual([plan.process.state, plan.process.pid], ['owned_live', r.live.pid])
    assert.deepEqual(plan.changes.files.sort(), ['a.txt', 'new.txt'])
    assert.deepEqual(plan.changes.unattributed, ['b.txt'], 'b.txt is not provably the session\'s change')
    assert.equal(plan.changes.carry, 'apply')
    assert.deepEqual([plan.continuation.mode, plan.continuation.providerResume], ['context-handoff', 'unavailable'])
    assert.equal(alive(r.live.pid), true)
    assert.deepEqual(r.snapshot(), before)
    assert.equal(existsSync(join(r.state, 'recovery')), false)
    assert.equal(existsSync(join(r.state, 'operator-chat', 'relocations')), false)
  } finally { await r.cleanup() }
})

test('#33 apply stops only the owned process, preserves everything in a verified artifact, carries only the session\'s changes and links a verified new session', async () => {
  const r = await relocationFixture()
  try {
    const before = r.snapshot()
    const done = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(done.status, 'done', JSON.stringify(done))
    await until(() => !alive(r.live.pid))
    // The original checkout was never reset, cleaned or modified: it still holds all its changes.
    assert.deepEqual(r.snapshot(), before)
    // The artifact is complete, hashed and holds the whole source state, the transcript and the handoff.
    const manifest = await verifyArtifact(done.artifact.dir)
    assert.ok(manifest?.complete)
    const names = manifest.files.map(file => file.path)
    for (const name of ['source.patch', 'attributed.patch', 'untracked/new.txt', 'transcript.jsonl', 'HANDOFF.md', 'untracked.json', 'status.txt', 'source.json']) assert.ok(names.includes(name), name)
    const patch = await readFile(join(done.artifact.dir, 'source.patch'), 'utf8')
    assert.match(patch, /a\.txt/); assert.match(patch, /b\.txt/, 'the whole source state is preserved, including changes that were not carried')
    assert.doesNotMatch(await readFile(join(done.artifact.dir, 'attributed.patch'), 'utf8'), /b\.txt/)
    assert.match(await readFile(join(done.artifact.dir, 'HANDOFF.md'), 'utf8'), /Implement the change for ETP-1/)
    // The worktree got the session's changes and nothing else.
    assert.equal(await readFile(join(r.code, 'a.txt'), 'utf8'), 'one\nsession change\n')
    assert.equal(await readFile(join(r.code, 'new.txt'), 'utf8'), 'created by the session\n')
    assert.equal(await readFile(join(r.code, 'b.txt'), 'utf8'), 'one\n')
    // The new session is linked and verified in the worktree; the provider cannot resume across directories.
    assert.equal(done.newSession.verified, true)
    assert.equal(done.newSession.evidence.cwd, r.task)
    assert.deepEqual([done.continuation.mode, done.continuation.providerResume], ['context-handoff', 'unavailable'])
    const registry = (await readRegistry(r.state))['ETP-1']
    assert.equal(registry.moved[r.id].to, done.newSession.sessionId)
    assert.ok(registry.dev.includes(done.newSession.sessionId))
    const claudeRun = (await until(async () => (await lines(r.logs.claude)).filter(entry => entry.argv))).at(0)
    assert.equal(await realpath(claudeRun.cwd), r.task, 'the continuation really runs in the worktree')
    assert.ok(claudeRun.argv.includes('--session-id') && !claudeRun.argv.includes('--resume'), 'a new session, never a resume in another directory')
    const prompt = (await until(async () => (await lines(r.logs.claude)).filter(entry => entry.stdin))).at(0).stdin
    assert.match(prompt, new RegExp(done.recoveryId)); assert.match(prompt, /HANDOFF\.md/)
    const status = payload(await call(r.handle, 'crew_status', {ticket:'ETP-1'}))
    assert.equal(status.sessions.find(item => item.sessionId === r.id).relocatedTo, done.newSession.sessionId)
    assert.equal(status.sessions.find(item => item.sessionId === done.newSession.sessionId).placement.state, 'inside')
  } finally { await r.cleanup() }
})

test('#33 concurrent relocation fixtures do not share a provider session identity', async t => {
  const first = await relocationFixture()
  t.after(first.cleanup)
  const second = await relocationFixture()
  t.after(second.cleanup)
  assert.notEqual(first.id, second.id)
  const done = await first.run({apply:true, agent:'qa', model:'sonnet'})
  assert.equal(done.status, 'done', JSON.stringify(done))
  assert.equal(alive(second.live.pid), true)
})

test('#33 repeating a finished relocation is idempotent: no second stop, artifact or session', async () => {
  const r = await relocationFixture()
  try {
    const first = await r.run({apply:true, agent:'qa', model:'sonnet'})
    const launches = (await readdir(join(r.state, 'operator-chat', 'launches'))).length
    const second = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(second.idempotent, true)
    assert.equal(second.recoveryId, first.recoveryId)
    assert.equal(second.newSession.sessionId, first.newSession.sessionId)
    assert.equal((await readdir(join(r.state, 'operator-chat', 'launches'))).length, launches)
    assert.deepEqual(await readdir(join(r.state, 'recovery', 'ETP-1')), [first.recoveryId])
  } finally { await r.cleanup() }
})

test('#33 PID reuse protection: a process that is not the recorded one is never signalled; unowned live sessions block', async () => {
  const r = await relocationFixture()
  let stopUnrelated
  try {
    // The recorded pid now belongs to an unrelated process (same pid, different start time and command).
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'ignore'})
    stopUnrelated = childCleanup(unrelated)
    await once(unrelated, 'spawn')
    await until(() => processIdentity(unrelated.pid))
    r.live.kill('SIGKILL')
    const record = await readLaunchRecord(r.state, 'ETP-1', r.id)
    await writeLaunchRecord(r.state, {...record, pid:unrelated.pid})
    const done = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(done.status, 'done')
    assert.equal(alive(unrelated.pid), true, 'the unrelated process that reuses the pid survived')
  } finally {
    try { await stopUnrelated?.() }
    finally { await r.cleanup() }
  }
  const u = await relocationFixture()
  try {
    // A live session Crew did not launch (no launch record): refuse, do not kill.
    await rm(join(u.state, 'operator-chat', 'launches'), {recursive:true})
    await assert.rejects(u.run({apply:true, agent:'qa', model:'sonnet'}), {code:'unowned_live_process'})
    assert.equal(alive(u.live.pid), true)
    assert.equal(existsSync(join(u.state, 'recovery')), false)
  } finally { await u.cleanup() }
})

test('#209 a process that cannot be checked refuses the relocation: nothing is stopped, moved or started', async () => {
  const r = await relocationFixture()
  try {
    for (const failing of [{identity:async () => null}, {identity:async () => null, sessionProcesses:async () => null}]) {
      await assert.rejects(r.run({apply:true, agent:'qa', model:'sonnet', ...failing}), {code:'process_unverified'})
      assert.equal(alive(r.live.pid), true)
      assert.equal(existsSync(join(r.state, 'recovery')), false)
      assert.equal(existsSync(join(r.code, 'new.txt')), false)
      assert.equal(existsSync(join(r.state, 'operator-chat', 'relocations')), false)
      assert.equal((await readdir(join(r.state, 'operator-chat', 'launches'))).length, 1)
    }
  } finally { await r.cleanup() }
})

test('#209 a check that fails only after planning blocks before the copy, and a retry finishes', async () => {
  // The process exits while its wrapper is being stopped, but the list of the remaining ones cannot be read.
  const listed = await relocationFixture()
  try {
    const blocked = await listed.run({apply:true, agent:'qa', model:'sonnet', graceMs:600, sessionProcesses:async () => null})
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.step, 'planned')
    assert.match(blocked.reason, /could not check/)
    assert.equal(existsSync(join(listed.state, 'recovery')), false)
    assert.equal(existsSync(join(listed.code, 'new.txt')), false)
    const done = await listed.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(done.status, 'done', JSON.stringify(done))
  } finally { await listed.cleanup() }
  // The identity stops answering between the plan and the signal: nothing is signalled.
  const r = await relocationFixture()
  try {
    let reads = 0
    const blocked = await r.run({apply:true, agent:'qa', model:'sonnet',
      identity:async pid => reads++ ? null : processIdentity(pid)})
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.step, 'planned')
    assert.match(blocked.reason, /could not check/)
    assert.equal(alive(r.live.pid), true)
    assert.equal(existsSync(join(r.state, 'recovery')), false)
    const done = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(done.status, 'done', JSON.stringify(done))
  } finally { await r.cleanup() }
})

test('#33 not provably mislocated sessions are refused untouched: unknown and inside', async () => {
  const r = await relocationFixture()
  try {
    const legacy = sid(9)
    await recordSession(r.state, 'ETP-1', 'dev', legacy)
    const plan = await r.run({sessionId:legacy})
    assert.equal(plan.blockers[0].code, 'not_provably_outside')
    await assert.rejects(r.run({sessionId:legacy, apply:true, agent:'qa', model:'sonnet'}), /not provably mislocated/)
    const inside = sid(10)
    await transcript(r, inside, r.code)
    await recordSession(r.state, 'ETP-1', 'dev', inside)
    await assert.rejects(r.run({sessionId:inside, apply:true, agent:'qa', model:'sonnet'}), /nothing to relocate/)
    await assert.rejects(r.run({sessionId:sid(11)}), {code:'unknown_session'})
    assert.equal(alive(r.live.pid), true)
  } finally { await r.cleanup() }
})

test('#33 a conflict keeps every change recoverable, overwrites nothing and resumes when the conflict is gone', async () => {
  const r = await relocationFixture()
  try {
    await writeFile(join(r.code, 'a.txt'), 'one\nlocal edit in the worktree\n')    // uncommitted work already in the target
    const blocked = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.reason, /overwrite existing changes/)
    assert.equal(blocked.where.original, r.source); assert.ok(blocked.where.artifact); assert.equal(blocked.where.worktree, r.task)
    assert.equal(await readFile(join(r.code, 'a.txt'), 'utf8'), 'one\nlocal edit in the worktree\n', 'target changes were not overwritten')
    assert.equal(existsSync(join(r.code, 'new.txt')), false)
    assert.ok(await verifyArtifact(blocked.where.artifact), 'the artifact preserved the changes')
    assert.equal(r.snapshot().a, 'one\nsession change\n', 'and so did the original checkout')
    assert.equal(alive(r.live.pid), false, 'the owned process had been stopped')
    assert.deepEqual(await readdir(join(r.state, 'operator-chat', 'launches')), ['ETP-1-' + r.id + '.json'], 'no continuation session was started')
    git(r.code, 'checkout', '--', 'a.txt')                                              // the user resolves the conflict
    const done = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(done.status, 'done')
    assert.equal(done.recoveryId, blocked.recoveryId, 'the same recovery resumed')
    assert.equal(await readFile(join(r.code, 'a.txt'), 'utf8'), 'one\nsession change\n')
  } finally { await r.cleanup() }
})

test('#33 an interruption after the changes were carried resumes without applying them twice or starting two sessions', async () => {
  const r = await relocationFixture()
  try {
    // The continuation cannot be started (the adapter is missing): the relocation is interrupted after stop, archive and apply.
    await rename(join(r.workspace, 'bin', 'crew'), join(r.workspace, 'bin', 'crew.off'))
    const error = await r.run({apply:true, agent:'qa', model:'sonnet'}).catch(error => error)
    assert.match(error.message, /no bin\/crew adapter/)
    assert.equal(error.recovery.status, 'interrupted')
    assert.equal(error.recovery.step, 'applied')
    assert.ok(error.recovery.where.artifact && error.recovery.where.original)
    assert.equal(await readFile(join(r.code, 'a.txt'), 'utf8'), 'one\nsession change\n')
    await rename(join(r.workspace, 'bin', 'crew.off'), join(r.workspace, 'bin', 'crew'))
    const done = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(done.status, 'done')
    assert.equal(done.recoveryId, error.recovery.recoveryId)
    assert.equal(await readFile(join(r.code, 'a.txt'), 'utf8'), 'one\nsession change\n', 'not applied twice')
    assert.equal((await readdir(join(r.state, 'recovery', 'ETP-1'))).length, 1)
    assert.equal((await rawLines(r.logs.adapter)).filter(line => /^ETP-1 run -- /.test(line)).length, 1, 'exactly one continuation session (command records only, not prompt text)')
  } finally { await r.cleanup() }
})

test('#33 an invalid agent, model or missing input is rejected before anything is stopped, archived or written', async () => {
  const r = await relocationFixture()
  try {
    await writeFile(join(r.state, 'agents', 'tool-maker.md'), '# Tool maker\n')
    const before = r.snapshot()
    for (const [input, code] of [
      [{agent:'no-such-role', model:'sonnet'}, 'invalid_agent'],
      [{agent:'tool-maker', model:'sonnet'}, 'invalid_agent'],
      [{agent:'qa', model:'not a model'}, 'invalid_model'],
      [{agent:'qa'}, 'missing_agent_model'],
      [{model:'sonnet'}, 'missing_agent_model'],
    ]) {
      await assert.rejects(r.run({apply:true, ...input}), {code})
      assert.equal(alive(r.live.pid), true, 'the session was not stopped')
      assert.equal(existsSync(join(r.state, 'recovery')), false)
      assert.equal(existsSync(join(r.state, 'operator-chat', 'relocations')), false)
      assert.equal(existsSync(join(r.code, 'new.txt')), false)
      assert.deepEqual(r.snapshot(), before)
    }
  } finally { await r.cleanup() }
})

test('#33 a child that outlives the stopped wrapper blocks the copy: nothing is archived, carried or started', async () => {
  const r = await relocationFixture()
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', '--', '--session-id', r.id], {stdio:'ignore', detached:true})
  child.unref()
  try {
    await until(() => processIdentity(child.pid))
    const blocked = await r.run({apply:true, agent:'qa', model:'sonnet', graceMs:600})
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.reason, new RegExp('pid ' + child.pid))
    assert.equal(alive(r.live.pid), false, 'the recorded wrapper was stopped')
    assert.equal(alive(child.pid), true, 'the child Crew did not launch was not signalled')
    assert.equal(existsSync(join(r.state, 'recovery')), false)
    assert.equal(existsSync(join(r.code, 'new.txt')), false)
    assert.equal(r.snapshot().a, 'one\nsession change\n')
    child.kill('SIGKILL')
    await until(() => !alive(child.pid))
    const done = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(done.status, 'done', JSON.stringify(done))
    assert.equal(done.recoveryId, blocked.recoveryId)
  } finally { try { child.kill('SIGKILL') } catch {} await r.cleanup() }
})

test('#33 start_without_changes leaves the worktree untouched even when the changes would apply cleanly', async () => {
  const r = await relocationFixture()
  try {
    const done = await r.run({apply:true, agent:'qa', model:'sonnet', startWithoutChanges:true})
    assert.equal(done.status, 'done', JSON.stringify(done))
    assert.equal(done.changes.mode, 'skipped')
    assert.deepEqual([done.changes.tracked, done.changes.untracked], [[], []])
    assert.equal(await readFile(join(r.code, 'a.txt'), 'utf8'), 'one\n')
    assert.equal(existsSync(join(r.code, 'new.txt')), false)
    assert.ok(await verifyArtifact(done.artifact.dir), 'the changes stay recoverable in the artifact')
    assert.equal(r.snapshot().a, 'one\nsession change\n')
    const prompt = (await until(async () => (await lines(r.logs.claude)).filter(entry => entry.stdin))).at(0).stdin
    assert.match(prompt, /No changes were carried/)
  } finally { await r.cleanup() }
})

/** A relocation whose only attributed change is an untracked file under `sub/`, and whose worktree has `sub` pointing outside. */
async function symlinkFixture(link) {
  const r = await relocationFixture()
  await mkdir(join(r.source, 'sub'))
  await writeFile(join(r.source, 'sub', 'x.txt'), 'escape?\n')
  await transcript(r, r.id, r.source, {edits:[join(r.source, 'a.txt'), join(r.source, 'new.txt'), join(r.source, 'sub', 'x.txt')]})
  const outside = join(r.root, 'outside')
  await mkdir(outside)
  await link(r, outside)
  return {...r, outside}
}

test('#33 an untracked file is never written through a symlinked parent of the worktree: blocked, nothing written anywhere', async () => {
  const r = await symlinkFixture(async (f, outside) => { await symlink(outside, join(f.code, 'sub')) })
  try {
    const plan = await r.run()
    assert.equal(plan.changes.carry, 'blocked')
    assert.match(JSON.stringify(plan.changes.conflicts), /symlink/)
    const blocked = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(blocked.status, 'blocked')
    assert.deepEqual(await readdir(r.outside), [], 'nothing escaped the worktree')
    assert.equal(existsSync(join(r.code, 'new.txt')), false, 'all-or-nothing: no other file was written either')
    assert.equal(await readFile(join(r.code, 'a.txt'), 'utf8'), 'one\n')
    assert.ok(await verifyArtifact(blocked.where.artifact))
    assert.equal(r.snapshot().a, 'one\nsession change\n')
    // Explicitly continuing without the changes is still safe.
    const done = await r.run({apply:true, agent:'qa', model:'sonnet', startWithoutChanges:true})
    assert.equal(done.status, 'done', JSON.stringify(done))
    assert.deepEqual(await readdir(r.outside), [])
  } finally { await r.cleanup() }
})

test('#33 a target that turns into a symlink after planning is still refused at write time (fail closed, no write)', async () => {
  const r = await symlinkFixture(async () => {})
  try {
    const plan = await r.run()
    assert.equal(plan.changes.carry, 'apply')
    // The parent becomes a symlink between planning and applying: the carry re-validates every ancestor before its first write.
    await symlink(r.outside, join(r.code, 'sub'))
    const blocked = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(blocked.status, 'blocked')
    assert.deepEqual(await readdir(r.outside), [])
    assert.equal(existsSync(join(r.code, 'new.txt')), false)
    assert.equal(await readFile(join(r.code, 'a.txt'), 'utf8'), 'one\n')
  } finally { await r.cleanup() }
})

test('#33 a symlink at the destination itself is not written through either', async () => {
  const r = await symlinkFixture(async (f, outside) => { await mkdir(join(f.code, 'sub')); await symlink(join(outside, 'target.txt'), join(f.code, 'sub', 'x.txt')) })
  try {
    const blocked = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(blocked.status, 'blocked')
    assert.deepEqual(await readdir(r.outside), [])
  } finally { await r.cleanup() }
})

test('#33 with an older installed CLI that logs no run directory, the new session\'s native Claude transcript verifies the worktree', async () => {
  const old = `#!/usr/bin/env bash
set -euo pipefail
ticket="$1"; shift; action="$1"; shift
workspace="$(cd "$(dirname "$0")/.." && pwd -P)"
code="$workspace/worktrees/$ticket/schema-forge"
case "$action" in run) shift; shift; cd "$code"; exec "$@" ;; *) exit 2 ;; esac
`
  const launches = r => join(r.state, 'operator-chat', 'launches')
  const newSession = async r => (await until(async () => (await readdir(launches(r))).filter(name => !name.includes(r.id)))).at(0).replace(/^ETP-1-/, '').replace(/\.json$/, '')
  for (const [cwdOf, verified] of [[r => r.task, true], [r => r.source, false], [null, false]]) {
    const r = await relocationFixture()
    try {
      await writeFile(join(r.workspace, 'bin', 'crew'), old, {mode:0o755})
      const pending = r.run({apply:true, agent:'qa', model:'sonnet', verifyMs:2500})
      const id = await newSession(r)
      if (cwdOf) await transcript(r, id, cwdOf(r))
      const done = await pending
      assert.deepEqual(await readRunCwds(r.state), [], 'the old adapter records no run directory')
      if (verified) {
        assert.equal(done.status, 'done', JSON.stringify(done))
        assert.equal(done.newSession.evidence.source, 'claude-transcript')
        assert.equal(done.newSession.evidence.cwd, r.task)
      } else {
        // Neither a contradicting transcript nor the mere launch record (the directory Crew asked for) proves the placement.
        assert.equal(done.status, 'started_unverified')
        assert.equal(done.newSession.verified, false)
      }
    } finally { await r.cleanup() }
  }
})

test('#33 changes that cannot be carried (different repository) stay put; start_without_changes continues from the handoff', async () => {
  const r = await relocationFixture({sameRepo:false})
  try {
    const blocked = await r.run({apply:true, agent:'qa', model:'sonnet'})
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.reason, /different repository/)
    assert.ok(await verifyArtifact(blocked.where.artifact))
    assert.equal(r.snapshot().a, 'one\nsession change\n')
    const done = await r.run({apply:true, agent:'qa', model:'sonnet', startWithoutChanges:true})
    assert.equal(done.status, 'done')
    assert.equal(done.changes.mode, 'artifact_only')
    assert.equal(await readFile(join(r.code, 'a.txt'), 'utf8'), 'one\n', 'nothing was written to the unrelated worktree')
    assert.equal(r.snapshot().a, 'one\nsession change\n')
  } finally { await r.cleanup() }
})

test('#33 the MCP tool defaults to a plan and applies only on request', async () => {
  const r = await relocationFixture()
  try {
    const plan = payload(await call(r.handle, 'crew_relocate_session', {ticket:'ETP-1', session_id:r.id}))
    assert.equal(plan.status, 'plan')
    assert.equal(alive(r.live.pid), true)
    assert.equal((await call(r.handle, 'crew_relocate_session', {ticket:'ETP-1', session_id:r.id, apply:true})).result.isError, true, 'agent and model are required to apply')
    const done = payload(await call(r.handle, 'crew_relocate_session', {ticket:'ETP-1', session_id:r.id, apply:true, agent:'qa', model:'sonnet'}))
    assert.equal(done.status, 'done')
  } finally { await r.cleanup() }
})

test('linkRelocation keeps earlier links', async () => {
  const f = await fixture()
  try {
    await linkRelocation(f.state, 'ETP-1', sid(1), sid(2), 'r1')
    await linkRelocation(f.state, 'ETP-1', sid(3), sid(4), 'r2')
    assert.deepEqual(Object.keys((await readRegistry(f.state))['ETP-1'].moved).sort(), [sid(1), sid(3)])
    assert.equal((await lstat(join(f.state, 'operator-chat', 'sessions.json'))).isFile(), true)
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

// --- UI endpoints and feed -------------------------------------------------------------------------------------------

test('UI: the feed exposes readiness and placements; the ticket actions are same-origin, fixed-shape POSTs', async () => {
  const r = await relocationFixture()
  const saved = {...process.env}
  let server
  try {
    Object.assign(process.env, {...r.env, CREW_UI_PORT:'0'})
    const {startUi} = await import('./server.mjs')
    await writeFile(join(r.state, 'live.log'), '')
    server = await startUi(join(r.state, 'live.log'), {etendo:true, mode:'--claude'})
    const origin = new URL(await until(async () => JSON.parse(await readFile(join(r.state, 'crew-ui.json'), 'utf8').catch(() => 'null'))?.url)).origin
    const good = {Origin:origin, 'X-Crew-Request':'ticket-action'}
    const post = (path, headers = good) => fetch(origin + path, {method:'POST', headers})
    // Feed: the mislocated session is flagged with its real path; the worktree list says which tickets are launchable.
    const feed = await (await fetch(origin + '/events')).json()
    assert.deepEqual(feed.worktreeReady, ['ETP-1'])
    assert.deepEqual(feed.placements[r.id], {ticket:'ETP-1', state:'outside', path:r.source, source:'claude-transcript'})
    // The served page carries the placement/worktree UI and its inline scripts still parse.
    const page = await (await fetch(origin + '/')).text()
    for (const hook of ['id="ticket-worktree"', 'placement-flag', "'X-Crew-Request':'ticket-action'", 'Crear worktree', 'Trasladar al worktree'])
      assert.ok(page.includes(hook), hook)
    for (const [, code] of page.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)) if (code.trim().length < 2_000_000) assert.doesNotThrow(() => new vm.Script(code))
    // Same-origin discipline.
    assert.equal((await post('/ticket-actions/worktree?ticket=ETP-7', {...good, Origin:'http://evil.example'})).status, 403)
    assert.equal((await post('/ticket-actions/worktree?ticket=ETP-7', {Origin:origin})).status, 403)
    assert.equal((await post('/ticket-actions/worktree?ticket=ETP-7', {...good, 'X-Crew-Request':'operator'})).status, 403)
    assert.equal((await fetch(origin + '/ticket-actions/worktree?ticket=ETP-7')).status, 404)
    for (const bad of ['?ticket=../x', '?ticket=ETP-7&root=/tmp', '', '?ticket=ETP-7;ls']) assert.equal((await post('/ticket-actions/worktree' + bad)).status, 400, bad)
    assert.equal(existsSync(r.logs.worktree), false, 'no rejected request reached bin/worktree')
    // Create, then repeat: the second call keeps the worktree.
    const created = await (await post('/ticket-actions/worktree?ticket=ETP-7')).json()
    assert.deepEqual([created.status, created.cwd], ['created', join(r.workspace, 'worktrees', 'ETP-7')])
    assert.equal((await (await post('/ticket-actions/worktree?ticket=ETP-7')).json()).status, 'exists')
    assert.deepEqual((await (await fetch(origin + '/events')).json()).worktreeReady, ['ETP-1', 'ETP-7'])
    // Relocation plan over HTTP changes nothing.
    const plan = await (await post(`/ticket-actions/relocate?ticket=ETP-1&session=${r.id}`)).json()
    assert.equal(plan.status, 'plan')
    assert.equal(alive(r.live.pid), true)
    assert.equal((await post('/ticket-actions/relocate?ticket=ETP-1&session=nope')).status, 400)
    assert.equal((await post(`/ticket-actions/relocate?ticket=ETP-1&session=${sid(11)}`)).status, 404)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    server?.close?.(); server?.closeAllConnections?.()
    await r.cleanup()
  }
})

// --- stale task locks ------------------------------------------------------------------------------------------------

test('stale locks: crew_status shows task liveness, clear is explicit and dry-runnable, a launch is not blocked, a live lock is denied', async () => {
  const f = await fixture()
  try {
    const gone = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding:'utf8'}))
    const lock = join(f.state, 'operator-chat', 'ETP-1.lock')
    await mkdir(join(f.state, 'operator-chat'), {recursive:true})
    await writeFile(lock, String(gone))
    await writeLaunchRecord(f.state, {ticket:'ETP-1', sessionId:sid(3), pid:gone, started:'Tue Dec 15 14:04:57 2026', cwd:join(f.workspace, 'worktrees', 'ETP-1'), agent:'qa', model:'opus', at:'2026-12-15T17:04:57.441Z'})
    const status = payload(await call(f.handle, 'crew_status', {ticket:'ETP-1'}))
    assert.equal(status.running, false)
    assert.deepEqual([status.task.state, status.task.cause, status.task.pid, status.task.sessionId, status.task.agent, status.task.legacy], ['stale', 'pid_not_found', gone, sid(3), 'qa', true])
    assert.deepEqual(payload(await call(f.handle, 'crew_status')).staleTasks.map(item => [item.ticket, item.kind, item.cause]), [['ETP-1', 'session', 'pid_not_found']])
    // Exposed only to Etendo operators, with an explicit ticket.
    assert.ok((await f.handle({jsonrpc:'2.0', id:1, method:'tools/list'})).result.tools.some(tool => tool.name === 'crew_clear_stale_task'))
    assert.equal((await call(createHandler({workspace:f.workspace, state:f.state, etendo:false, env:f.env}), 'crew_clear_stale_task', {ticket:'ETP-1'})).result.isError, true)
    assert.equal((await call(f.handle, 'crew_clear_stale_task', {})).result.isError, true)
    assert.equal((await call(f.handle, 'crew_clear_stale_task', {ticket:'ETP-1', dry_run:'yes'})).result.isError, true)
    const readonly = createHandler({workspace:f.workspace, state:f.state, ticket:'ETP-1', mode:'readonly', etendo:true, env:f.env})
    assert.equal((await call(readonly, 'crew_clear_stale_task', {ticket:'ETP-1'})).result.isError, true)
    // dry_run changes nothing.
    const dry = payload(await call(f.handle, 'crew_clear_stale_task', {ticket:'ETP-1', dry_run:true}))
    assert.deepEqual([dry.status, dry.locks[0].action], ['would_release', 'would_release'])
    assert.equal(existsSync(lock), true)
    assert.equal(existsSync(join(f.state, 'operator-chat', 'task-lock-audit.jsonl')), false)
    // A new launch is not blocked by the proven stale lock and takes the lock over (audited).
    const started = payload(await start(f.handle, 'ETP-1'))
    assert.equal(started.started, true)
    assert.deepEqual((await lines(join(f.state, 'operator-chat', 'task-lock-audit.jsonl'))).map(line => [line.action, line.by, line.sessionId]), [['reclaimed', 'acquire', sid(3)]])
    await until(async () => !existsSync(lock))
    // Explicit clear of a stale lock, and the audit line.
    await writeFile(lock, String(gone))
    const cleared = payload(await call(f.handle, 'crew_clear_stale_task', {ticket:'ETP-1'}))
    assert.deepEqual([cleared.status, cleared.locks[0].action], ['released', 'released'])
    assert.equal(existsSync(lock), false)
    assert.equal((await lines(join(f.state, 'operator-chat', 'task-lock-audit.jsonl'))).at(-1).action, 'released')
    // A legacy pid-only lock on a live pid is unknown: it blocks and is denied, but is not reported as running.
    await writeFile(lock, String(process.pid))
    const denied = payload(await call(f.handle, 'crew_clear_stale_task', {ticket:'ETP-1'}))
    assert.deepEqual([denied.status, denied.locks[0].action], ['denied', 'denied'])
    const unknown = payload(await call(f.handle, 'crew_status', {ticket:'ETP-1'}))
    assert.deepEqual([unknown.liveness, unknown.running, unknown.blocked, unknown.task.cause], ['unknown', false, true, 'identity_unverified'])
    assert.equal(await readFile(lock, 'utf8'), String(process.pid))
    // The active task is chosen across every kind: a verified live worktree creation outranks the unknown session lock and a stale relocation.
    await writeFile(join(f.state, 'operator-chat', 'relocate-ETP-1.lock'), String(gone))
    const held = await acquireLock(f.state, 'ETP-1', process.pid, 'worktree-ETP-1', {})
    const mixed = payload(await call(f.handle, 'crew_status', {ticket:'ETP-1'}))
    assert.deepEqual([mixed.liveness, mixed.running, mixed.blocked, mixed.task.kind, mixed.locks.map(item => item.state).sort()], ['alive', true, true, 'create_worktree', ['alive', 'stale', 'unknown']])
    assert.ok(!JSON.stringify(mixed.locks).includes('"command":'))
    await held.release()
    await rm(join(f.state, 'operator-chat', 'ETP-1.lock')); await writeFile(lock, String(gone))
    const onlyStale = payload(await call(f.handle, 'crew_status', {ticket:'ETP-1'}))
    assert.deepEqual([onlyStale.liveness, onlyStale.running, onlyStale.blocked], ['stale', false, false])
  } finally { await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150}) }
})

test('stale locks: startup reconcile, the feed, the same-origin clear action and the page hooks', async () => {
  const f = await fixture()
  const saved = {...process.env}
  let server
  try {
    const gone = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding:'utf8'}))
    const area = join(f.state, 'operator-chat')
    await mkdir(area, {recursive:true})
    await writeFile(join(area, 'ETP-1.lock'), String(gone)); await writeFile(join(area, 'worktree-ETP-6.lock'), String(gone))
    const healthy = await acquireLock(f.state, 'ETP-2', process.pid, 'ETP-2', {})   // a verified task of a previous run: must be left alone
    await writeFile(join(area, 'chat-project.lock'), String(gone))       // task-agnostic: never reconciled
    Object.assign(process.env, {...f.env, CREW_UI_PORT:'0'})
    const {startUi} = await import('./server.mjs')
    await writeFile(join(f.state, 'live.log'), '')
    server = await startUi(join(f.state, 'live.log'), {etendo:true, mode:'--claude'})
    const origin = new URL(await until(async () => JSON.parse(await readFile(join(f.state, 'crew-ui.json'), 'utf8').catch(() => 'null'))?.url)).origin
    await until(async () => (await readdir(join(area, 'stale-tasks')).catch(() => [])).length === 2)
    assert.deepEqual((await readdir(join(area, 'stale-tasks'))).sort(), ['ETP-1.json', 'worktree-ETP-6.json'])
    assert.equal(await readFile(join(area, 'ETP-2.lock'), 'utf8'), String(process.pid)); assert.equal(existsSync(join(area, 'chat-project.lock')), true)
    // The feed carries the liveness; the page has the badge and the same-origin action.
    const feed = await (await fetch(origin + '/events')).json()
    assert.deepEqual(feed.taskLocks.map(item => [item.name, item.state, item.cause]).sort(), [['ETP-1', 'stale', 'pid_not_found'], ['ETP-2', 'alive', 'running'], ['worktree-ETP-6', 'stale', 'pid_not_found']])
    const page = await (await fetch(origin + '/')).text()
    for (const hook of ['Obsoleta', 'Liberar', "ticketAction('clear-stale'", 'taskLocks']) assert.ok(page.includes(hook), hook)
    for (const [, code] of page.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)) if (code.trim().length < 2_000_000) assert.doesNotThrow(() => new vm.Script(code))
    const good = {Origin:origin, 'X-Crew-Request':'ticket-action'}
    const post = (path, headers = good) => fetch(origin + path, {method:'POST', headers})
    assert.equal((await post('/ticket-actions/clear-stale?ticket=ETP-1', {Origin:'http://evil.example', 'X-Crew-Request':'ticket-action'})).status, 403)
    assert.equal((await post('/ticket-actions/clear-stale?ticket=ETP-1', {Origin:origin})).status, 403)
    assert.equal((await fetch(origin + '/ticket-actions/clear-stale?ticket=ETP-1')).status, 404)
    for (const bad of ['', '?ticket=../x', '?ticket=ETP-1&path=/tmp']) assert.equal((await post('/ticket-actions/clear-stale' + bad)).status, 400, bad)
    assert.equal(existsSync(join(area, 'ETP-1.lock')), true, 'rejected requests changed nothing')
    const dry = await (await post('/ticket-actions/clear-stale?ticket=ETP-1&dry_run=1')).json()
    assert.deepEqual([dry.status, existsSync(join(area, 'ETP-1.lock'))], ['would_release', true])
    const released = await (await post('/ticket-actions/clear-stale?ticket=ETP-1')).json()
    assert.deepEqual([released.status, existsSync(join(area, 'ETP-1.lock'))], ['released', false])
    assert.deepEqual((await (await fetch(origin + '/events')).json()).taskLocks.map(item => item.name).sort(), ['ETP-2', 'worktree-ETP-6'])
    // The healthy task is denied through the same route.
    const live = await (await post('/ticket-actions/clear-stale?ticket=ETP-2')).json()
    assert.equal(live.status, 'denied'); assert.equal(await readFile(join(area, 'ETP-2.lock'), 'utf8'), String(process.pid))
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    server?.close?.(); server?.closeAllConnections?.()
    await rm(f.root, {recursive:true, force:true, maxRetries:10, retryDelay:150})
  }
})
