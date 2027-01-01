// The session → task/stage link: its formats and conflicts, the CLI that declares it and the history it reaches.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { evolutionHistory, recordEvolutionOutcome } from '../tools/evolution.mjs'
import { checkTaskLink, historyFields, linkTask, parseTask, readTaskLinks } from '../tools/task-links.mjs'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-task-links-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const env = {PATH:process.env.PATH, CREW_AGENT:'developer', CREW_MODEL:'sonnet'}
  const crew = (args, extra = {}) => spawnSync(process.execPath, [cli, ...args], {cwd:root, encoding:'utf8', env:{...env, ...extra}})
  const init = crew(['init'])
  assert.equal(init.status, 0, init.stderr)
  return {root, crew, state:join(root, '.crew')}
}
const printEnv = [process.execPath, '-e', 'console.log(JSON.stringify([process.env.CREW_TASK ?? null, process.env.CREW_STAGE ?? null]))']
const linkRows = state => readFileSync(join(state, 'sessions', 'task-links.jsonl'), 'utf8').split('\n').filter(Boolean)

test('a task is owner/repo#n or a name, and a key belongs to one reference', t => {
  assert.deepEqual(parseTask('fyso-dev/crew-framework#54'), {task:'fyso-dev/crew-framework#54', key:'crew-framework-54'})
  assert.deepEqual(parseTask('fb-5-review'), {task:'fb-5', key:'fb-5'})
  for (const bad of ['', 'a b', 'owner/repo', 'owner/repo#0', '#4', 'a/b/c#1', 'o/.github#1', 5, undefined])
    assert.throws(() => parseTask(bad), /Invalid task/, String(bad))

  const {state} = project(t)
  assert.equal(checkTaskLink(state, 'alpha'), null)
  assert.throws(() => checkTaskLink(state, 'alpha', {stage:'dev'}), /requires a task/)
  assert.throws(() => checkTaskLink(state, 'alpha', {task:'a/app#1', stage:'Dev'}), /Invalid stage/)
  assert.equal(existsSync(join(state, 'sessions', 'task-links.jsonl')), false, 'checking writes nothing')

  linkTask(state, 'alpha', {task:'a/app#1', stage:'plan'})
  linkTask(state, 'alpha', {task:'a/app#1'})
  linkTask(state, 'alpha')
  assert.equal(linkRows(state).length, 1, 'only changes are written')
  assert.throws(() => linkTask(state, 'alpha', {task:'a/app#2'}), /already belongs to task a\/app#1/)
  assert.throws(() => linkTask(state, 'beta', {task:'b/app#1'}), /same key \(app-1\)/)
  assert.throws(() => linkTask(state, 'beta', {task:'app-1'}), /same key/)
  // A key and a session of the same name cannot stand for different tasks, in either order.
  assert.throws(() => linkTask(state, 'app-1', {task:'a/app#8'}), /share a name/)
  linkTask(state, 'docs-2', {task:'a/docs#9'})
  assert.throws(() => linkTask(state, 'writer', {task:'a/docs#2'}), /share a name/)
  linkTask(state, 'alpha', {stage:'dev'})
  assert.deepEqual(readTaskLinks(state).sessions.get('alpha'), {task:'a/app#1', key:'app-1', stage:'dev'})
  assert.deepEqual(historyFields(state, 'alpha'), {taskRef:'a/app#1', stage:'dev'})
  assert.deepEqual(historyFields(state, 'beta'), {})

  // A truncated row is ignored; of two racing rows the first one wins.
  const file = join(state, 'sessions', 'task-links.jsonl')
  appendFileSync(file, '{"session":"beta","ta')
  linkTask(state, 'gamma', {task:'work-7'})
  appendFileSync(file, '\n' + JSON.stringify({session:'gamma', task:'work-8', stage:null}) + '\n' +
    JSON.stringify({session:'delta', task:'b/app#1', stage:null}) + '\n')
  const {sessions, keys} = readTaskLinks(state)
  assert.deepEqual(sessions.get('gamma'), {task:'work-7', key:'work-7', stage:null})
  assert.equal(sessions.has('beta'), false)
  assert.equal(sessions.has('delta'), false)
  assert.equal(keys.get('app-1'), 'a/app#1')
})

test('crew run links by option or environment, hands it to the child and refuses another task before logging', t => {
  const {state, crew} = project(t)
  const byOption = crew(['run', '--task', 'a/app#3', '--stage', 'plan', 'work', ...printEnv], {CREW_SESSION:'free-name'})
  assert.equal(byOption.status, 0, byOption.stderr)
  assert.deepEqual(JSON.parse(byOption.stdout), ['a/app#3', 'plan'])
  const stored = crew(['run', 'work', ...printEnv], {CREW_SESSION:'free-name'})
  assert.deepEqual(JSON.parse(stored.stdout), ['a/app#3', 'plan'], 'the recorded link reaches a later run')
  const byEnv = crew(['run', 'work', ...printEnv], {CREW_SESSION:'other-name', CREW_TASK:'a/app#3', CREW_STAGE:'review'})
  assert.deepEqual(JSON.parse(byEnv.stdout), ['a/app#3', 'review'])
  const optionWins = crew(['run', '--stage', 'qa', 'work', ...printEnv], {CREW_SESSION:'other-name', CREW_TASK:'a/app#3', CREW_STAGE:'review'})
  assert.deepEqual(JSON.parse(optionWins.stdout), ['a/app#3', 'qa'])

  const before = readFileSync(join(state, 'live.log'), 'utf8')
  const refused = crew(['run', '--task', 'a/app#4', 'work', process.execPath, '-e', 'console.log("ran")'], {CREW_SESSION:'free-name'})
  assert.notEqual(refused.status, 0)
  assert.equal(refused.stdout, '')
  assert.match(refused.stderr, /already belongs to task a\/app#3/)
  assert.equal(readFileSync(join(state, 'live.log'), 'utf8'), before)

  const said = crew(['say', 'Listo'], {CREW_SESSION:'say-name', CREW_TASK:'a/app#3'})
  assert.equal(said.status, 0, said.stderr)
  assert.deepEqual(readTaskLinks(state).sessions.get('say-name'), {task:'a/app#3', key:'app-3', stage:null})
  const message = readFileSync(join(state, 'live.log'), 'utf8').split('\n').find(line => line.includes('MESSAGE Listo'))
  assert.equal(message.includes('a/app#3'), false, 'the log format does not change')

  // Outside an Etendo workspace the name is an ordinary session name.
  const plain = crew(['say', 'Hola'], {CREW_SESSION:'ETP-8', CREW_TASK:'a/app#3'})
  assert.equal(plain.status, 0, plain.stderr)
  assert.equal(readTaskLinks(state).sessions.get('ETP-8').task, 'a/app#3')

  mkdirSync(join(state, 'toolchain'))
  const ticket = crew(['say', 'Hola'], {CREW_SESSION:'ETP-9', CREW_TASK:'a/app#3'})
  assert.equal(ticket.status, 0, ticket.stderr)
  assert.equal(readTaskLinks(state).sessions.has('ETP-9'), false)
  const declared = crew(['run', '--task', 'a/app#3', 'work', ...printEnv], {CREW_SESSION:'ETP-9'})
  assert.notEqual(declared.status, 0)
  assert.match(declared.stderr, /Etendo ticket session cannot declare/)
})

test('a session that loses the race for its link is refused, also when both declare the same stage', t => {
  const {state} = project(t)
  linkTask(state, 'other', {task:'a/app#9'})
  // Another process links the same session between the check and the reread.
  const read = fs.readFileSync
  let reads = 0
  const restore = () => { fs.readFileSync = read; syncBuiltinESMExports() }
  t.after(restore)
  fs.readFileSync = (...args) => {
    if (++reads === 2) appendFileSync(join(state, 'sessions', 'task-links.jsonl'),
      JSON.stringify({session:'racer', task:'a/app#2', stage:null}) + '\n')
    return read(...args)
  }
  syncBuiltinESMExports()
  assert.throws(() => linkTask(state, 'racer', {task:'a/app#1'}), /already belongs to task a\/app#2/)
  restore()
  assert.equal(readTaskLinks(state).sessions.get('racer').task, 'a/app#2')
})

test('crew report --task counts only the records of that task, and evolution writes its reference', t => {
  const {root, state, crew} = project(t)
  mkdirSync(join(state, 'history'), {recursive:true})
  const record = (id, extra = {}) => ({id, task:'description ' + id, status:'resolved', evidence:'e-' + id,
    agents:{developer:1}, lesson:null, reuses:[], ...extra})
  writeFileSync(join(state, 'history', 'tasks.jsonl'), [record('one', {taskRef:'a/app#3', stage:'dev'}),
    record('two', {taskRef:'a/app#4'}), record('three', {reuses:['two']})].map(row => JSON.stringify(row)).join('\n') + '\n')
  const all = crew(['report'])
  assert.match(all.stdout, /^Tasks 3 · resolved 3/)
  for (const task of ['a/app#3', 'app-3']) {
    const filtered = crew(['report', '--task', task])
    assert.equal(filtered.status, 0, filtered.stderr)
    assert.match(filtered.stdout, /^Tasks 1 · resolved 1 · blocked 0\nKnown spend · USD 1\n/)
    assert.match(filtered.stdout, /description one/)
    assert.doesNotMatch(filtered.stdout, /description (two|three)/)
  }

  assert.match(crew(['report', '--task', 'b/app#3']).stdout, /^Tasks 0 /, 'another owner with the same key')
  linkTask(state, 'evolving', {task:'a/app#3', stage:'dev'})
  const outcome = {status:'complete', outcome:'Done', evidence:'proof', next:'none', blocker:null}
  const options = {agent:'developer', model:'sonnet', durationMs:1, usage:null}
  const linked = recordEvolutionOutcome(evolutionHistory(root, 'evolving', 'goal'), outcome, {...options, session:'evolving'})
  assert.deepEqual([linked.task, linked.taskRef, linked.stage], ['Done', 'a/app#3', 'dev'])
  const plain = recordEvolutionOutcome(evolutionHistory(root, 'plain', 'goal'), outcome, {...options, session:'plain'})
  assert.equal(Object.hasOwn(plain, 'taskRef') || Object.hasOwn(plain, 'stage'), false)
})
