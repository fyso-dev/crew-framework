import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { codexInstructions } from '../tools/agent-context.mjs'
import { enqueueQuestion, listQuestions } from '../tools/supervisor-inbox.mjs'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const delegate = fileURLToPath(new URL('../tools/delegate.mjs', import.meta.url))
const model = 'gpt-6.2-sol'
const session = 'qa-ticket-42'
const profile = 'Review tax rounding against the posted invoice totals. The available roles lack accounting expertise.'
const assignment = 'Inspect the invoice diff in the selected commit.'
const report = 'Verifiqué el cálculo en el commit abc123. Queda pendiente la prueba de integración.'
const update = 'La revisión del commit abc123 confirmó el cálculo. Falta la prueba de integración.'
const verdictUpdate = 'La revisión quedó pendiente en el commit abc123. QA debe ejecutar la prueba de integración.'
const goal = 'Revisar HEAD $(touch unexpected) y la ruta "invoice"'

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-delegate-')))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const project = join(root, 'Fyso project')
  const cwd = join(root, 'review worktree')
  mkdirSync(project)
  mkdirSync(cwd)
  const state = join(project, '.crew')
  const agents = join(state, 'agents')
  const captures = join(root, 'captured')
  const env = {
    ...process.env, PATH: root + ':' + process.env.PATH, CREW_AGENT: 'operator',
    CREW_SESSION: session, CREW_MODEL: 'operator-model', STUB_CAPTURE: captures,
    STUB_SELECTION: JSON.stringify({role: 'invoice-qa', assignment, profile}),
  }
  delete env.CREW_DELEGATING
  const run = (entry, args, extra = {}) => spawnSync(process.execPath, [entry, ...args], {
    cwd: project, env: {...env, ...extra}, encoding: 'utf8', timeout: 10_000,
  })
  const init = run(cli, ['init'])
  assert.equal(init.status, 0, init.stderr)
  const other = run(cli, ['say', 'Otro ticket'], {CREW_SESSION: 'other'})
  assert.equal(other.status, 0, other.stderr)
  writeFileSync(join(root, 'codex'), `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
const input = fs.readFileSync(0, 'utf8')
const {CREW_AGENT: role, CREW_SESSION: session, CREW_MODEL: model, CREW_STATE_ROOT: state,
  CREW_DELEGATING: nested, STUB_CAPTURE: capture} = process.env
const step = role !== 'supervisor' ? 'worker' : input.includes('Worker result:') ? 'summary' : 'selection'
fs.appendFileSync(capture, JSON.stringify({args, role, session, model, state, nested, step, input, cwd:process.cwd()}) + '\\n')
if (step === process.env.STUB_CHANGE_GOAL) fs.writeFileSync(state + '/.crew/goal.md', 'A new Goal')
if (step === 'selection' && process.env.STUB_COLLISION) {
  fs.symlinkSync(process.env.STUB_COLLISION, state + '/.crew/agents/invoice-qa.md')
}
const emit = (type, data) => console.log(JSON.stringify({type, ...data}))
const message = text => emit('item.completed', {item:{type:'agent_message', text}})
const id = String(['selection', 'worker', 'summary'].indexOf(step) + 1)
emit('thread.started', {thread_id:'00000000-0000-0000-0000-00000000000' + id})
message('PRIVATE_INTERMEDIATE')
if (step === process.env.STUB_FAIL) {
  emit('turn.failed', {error:{message:'PRIVATE_ERROR'}})
  process.exitCode = 7
} else {
  message(step === 'selection' ? process.env.STUB_SELECTION :
    step === 'worker' ? ${JSON.stringify(JSON.stringify({report}))} : process.env.CREW_REVIEW_VERDICT === '1' ? process.env.STUB_SUMMARY ?? ${JSON.stringify(JSON.stringify({update: verdictUpdate, verdict:'waiting'}))} : ${JSON.stringify(JSON.stringify({update}))})
  emit('turn.completed', {usage:{input_tokens:3, output_tokens:2}})
  if (step === process.env.STUB_LATE) message('{"update":"Late unverified result"}')
}
`, {mode: 0o700})
  return {
    root, project, cwd, state, agents,
    invoke: extra => run(delegate, ['--state-root', project, '--cwd', cwd, '--goal', goal], extra),
    calls: () => existsSync(captures) ? readFileSync(captures, 'utf8').trim().split('\n').map(JSON.parse) : [],
    log: (ticket = session) => readFileSync(join(state, 'sessions', ticket + '.log'), 'utf8'),
  }
}

test('creates a private specialist, shares Spanish updates, and preserves the supervisor inbox and session', t => {
  const f = fixture(t)
  const question = {ticket: session, id: randomUUID(), text: 'PRIVATE_QUESTION'}
  enqueueQuestion(f.state, question)
  const result = f.invoke()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '')
  const created = join(f.agents, 'invoice-qa.md')
  assert.equal(statSync(created).mode & 0o777, 0o600)
  assert.match(readFileSync(created, 'utf8'), /Review tax rounding/)
  assert.match(readFileSync(created, 'utf8'), /read-only checks/)

  const calls = f.calls()
  assert.deepEqual(calls.map(call => [call.step, call.role]), [
    ['selection', 'supervisor'], ['worker', 'invoice-qa'], ['summary', 'supervisor'],
  ])
  const flags = ['exec', '--ignore-user-config', '--sandbox', 'read-only', '-m', model,
    '-c', 'model_reasoning_effort="medium"']
  for (const call of calls) {
    const expected = call === calls[0] ? ['exec', '--ephemeral', ...flags.slice(1)] : flags
    const mode = call.step === 'worker' ? 'specialist' : 'supervisor'
    assert.deepEqual(call.args, [...expected, ...codexInstructions(mode), '--json', '-'])
    assert.ok(!call.args.some(arg => [goal, assignment, report, question.text].some(secret => arg.includes(secret))))
    assert.equal(call.cwd, f.cwd)
    assert.equal(call.state, f.project)
    assert.equal(call.session, session)
    assert.equal(call.model, model)
    assert.equal(call.nested, '1')
  }
  assert.ok(calls[0].input.includes(JSON.stringify(goal)))
  assert.ok(calls[0].input.includes(question.text))
  assert.equal(listQuestions(f.state, session)[0].status, 'delivered')
  assert.ok(!calls[1].input.includes(question.text))
  assert.ok(!calls[2].input.includes(question.text))
  assert.ok(calls[1].input.includes(assignment))
  assert.ok(calls[2].input.includes(report))
  assert.ok(!existsSync(join(f.cwd, 'unexpected')))

  const messages = f.log().split('\n').filter(line => line.includes(' MESSAGE '))
  assert.deepEqual(messages.map(line => line.split('  ').slice(1).join('  ')), [
    `${session}  autopilot  say  MODEL ${model} MESSAGE Delegué la verificación independiente a invoice-qa con acceso de solo lectura.`,
    `${session}  invoice-qa  say  MODEL ${model} MESSAGE ${report}`,
    `${session}  supervisor  say  MODEL ${model} MESSAGE ${update}`,
  ])
  assert.match(f.log(), new RegExp(`${session}  supervisor  say  MODEL `))
  assert.doesNotMatch(f.log(), /PRIVATE_|"assignment"|"report"|touch unexpected/)
  assert.doesNotMatch(f.log('other'), /Delegué|invoice-qa|Verifiqué/)
  const links = readFileSync(join(f.state, 'sessions', 'codex-links.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(links.map(({agent, session}) => [agent, session]), calls.map(call => [call.role, call.session]))
  assert.equal(f.log().match(/USAGE input=3 output=2/g).length, 3)
})

test('reuses an existing role and preserves its profile', t => {
  const f = fixture(t)
  const existing = join(f.agents, 'qa.md')
  writeFileSync(existing, 'Existing QA profile', {mode: 0o600})
  const result = f.invoke({STUB_SELECTION: JSON.stringify({role: 'qa', assignment, profile: null})})
  assert.equal(result.status, 0, result.stderr)
  assert.ok(f.calls()[0].input.includes('Existing QA profile'))
  assert.ok(f.calls()[1].input.includes('Existing QA profile'))
  assert.equal(f.calls()[1].role, 'qa')
  assert.equal(readFileSync(existing, 'utf8'), 'Existing QA profile')
  assert.deepEqual(readdirSync(f.agents).sort(), ['qa.md', 'tool-maker.md'])
})

test('passes only bounded profile excerpts during selection and the full profile to the worker', t => {
  const f = fixture(t)
  const tail = 'TAIL_MARKER_BEYOND_EXCERPT'
  for (let i = 0; i < 150; i++) {
    const body = `# role ${i}\n` + 'x'.repeat(20_000 - 100) + (i === 42 ? tail : '')
    writeFileSync(join(f.agents, `role-${String(i).padStart(3, '0')}.md`), body, {mode: 0o600})
  }
  const result = f.invoke({STUB_SELECTION: JSON.stringify({role: 'role-042', assignment, profile: null})})
  assert.equal(result.status, 0, result.stderr)
  const [selection, worker] = f.calls()
  assert.equal(selection.step, 'selection')
  assert.ok(!selection.input.includes(tail))
  assert.ok(selection.input.length < 60_000, String(selection.input.length))
  assert.ok(Buffer.byteLength(selection.input) < 50_000)
  assert.ok(selection.input.includes('role-042'))
  assert.ok(selection.input.includes('catalog was truncated'))
  assert.equal(worker.role, 'role-042')
  assert.ok(worker.input.includes(tail))
})

test('rejects unsafe or conflicting selections and nested or unassigned invocations', t => {
  const f = fixture(t)
  writeFileSync(join(f.agents, 'qa.md'), 'Existing QA profile')
  for (const selection of [
    {role: '../escape', assignment, profile},
    {role: 'invoice-qa\n', assignment, profile},
    {role: 'supervisor', assignment, profile},
    {role: 'qa', assignment, profile},
    {role: 'absent', assignment, profile: null},
    {role: 'new-qa', assignment, profile, cwd: '/'},
    'PRIVATE_INVALID_JSON',
  ]) {
    const result = f.invoke({STUB_SELECTION: typeof selection === 'string' ? selection : JSON.stringify(selection)})
    assert.equal(result.status, 1, result.stderr)
    assert.doesNotMatch(result.stderr, /PRIVATE_INVALID_JSON/)
  }
  assert.equal(f.invoke({CREW_DELEGATING: '1'}).status, 1)
  assert.equal(f.invoke({CREW_SESSION: ''}).status, 1)
  assert.ok(f.calls().every(call => call.step === 'selection'))
  assert.equal(f.calls().length, 7)
  assert.deepEqual(readdirSync(f.agents).sort(), ['qa.md', 'tool-maker.md'])
  assert.doesNotMatch(f.log(), /Delegué|PRIVATE_/)
})

test('rejects the reserved autopilot role without creating a profile or publishing a notice', t => {
  const f = fixture(t)
  const result = f.invoke({STUB_SELECTION: JSON.stringify({role: 'autopilot', assignment, profile})})
  assert.equal(result.status, 1)
  assert.deepEqual(f.calls().map(call => call.step), ['selection'])
  assert.deepEqual(readdirSync(f.agents), ['tool-maker.md'])
  assert.doesNotMatch(f.log(), /Delegué/)
})

test('rejects a symlink created during selection and on subsequent inventory reads', t => {
  const f = fixture(t)
  const outside = join(f.root, 'outside')
  writeFileSync(outside, 'External content')
  const collision = f.invoke({STUB_COLLISION: outside})
  assert.equal(collision.status, 1)
  assert.match(collision.stderr, /EEXIST/)
  const result = f.invoke()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Unsafe project state file/)
  assert.deepEqual(f.calls().map(call => call.step), ['selection'])
  assert.equal(readFileSync(outside, 'utf8'), 'External content')
})

test('signs a selection blocker as autopilot, not supervisor', t => {
  const f = fixture(t)
  const result = f.invoke({STUB_SELECTION: 'PRIVATE_INVALID_JSON'})
  assert.equal(result.status, 1)
  assert.match(f.log(), /autopilot  say  .*La delegación se detuvo antes de iniciar la revisión\./)
  assert.doesNotMatch(f.log(), /supervisor  say/)
})

test('stops after a failed worker, preserving a Spanish blocker without publishing raw output', t => {
  const f = fixture(t)
  const result = f.invoke({STUB_FAIL: 'worker'})
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Codex failed during verification \(exit 7\)/)
  assert.deepEqual(f.calls().map(call => call.step), ['selection', 'worker'])
  assert.match(f.log(), /La revisión se detuvo sin un resultado verificable/)
  assert.doesNotMatch(f.log(), /PRIVATE_|Verifiqué|confirmó/)
})

test('a conflicting Goal can stop selection without creating a specialist or leaking the project Goal', t => {
  const f = fixture(t)
  const north = 'Observe invoice accuracy only. Criterion: 100% correct tax on three invoices.'
  writeFileSync(join(f.state, 'goal.md'), north)
  const result = f.invoke({STUB_SELECTION: JSON.stringify({blocked:'goal-conflict'})})
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Supervisor blocked the review: goal-conflict/)
  assert.equal(f.calls().length, 1)
  assert.ok(f.calls()[0].input.includes(north))
  assert.ok(!f.calls()[0].args.join(' ').includes(north) && !f.log().includes(north))
  assert.deepEqual(readdirSync(f.agents), ['tool-maker.md'])
})

test('a Goal changed by the time verification returns prevents the summary', t => {
  const f = fixture(t)
  const north = 'Project criterion: 100% tax accuracy for sample A.'
  writeFileSync(join(f.state, 'goal.md'), north)
  const result = f.invoke({STUB_CHANGE_GOAL:'worker'})
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Project Goal changed/)
  assert.deepEqual(f.calls().map(call => call.step), ['selection', 'worker'])
  assert.ok(!f.calls()[1].input.includes(north))
  assert.doesNotMatch(f.log(), /Verifiqué|confirmó/)
})

test('a late provider message cannot replace a completed supervisor answer', t => {
  const f = fixture(t)
  const result = f.invoke({STUB_LATE:'summary'})
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Codex failed during summary/)
  assert.doesNotMatch(f.log(), /Late unverified result|confirmó/)
})

test('returns a queue verdict with a Spanish conclusion, evidence and next action', t => {
  const f = fixture(t)
  const result = f.invoke({CREW_REVIEW_VERDICT:'1'})
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), {verdict:'waiting', update:verdictUpdate})
  assert.match(f.calls()[2].input, /exact reviewed SHA.*acceptance checks/i)
})

test('rejects a missing or invalid review verdict', t => {
  for (const summary of ['{"update":"Conclusión confirmada. Evidencia abc123."}', '{"update":"Conclusión confirmada.","verdict":"maybe"}', '{"update":"x","verdict":"approved","extra":true}']) {
    const f = fixture(t)
    assert.equal(f.invoke({CREW_REVIEW_VERDICT:'1', STUB_SUMMARY:summary}).status, 1)
  }
})

test('accepts each defined queue verdict', t => {
  for (const verdict of ['waiting','changes-requested','approved']) {
    const f = fixture(t)
    const update = verdict === 'approved' ? 'Aprobado en abc123. Las pruebas pasaron.' : `La conclusión es ${verdict}. Revisamos abc123 y la persona responsable de QA debe actuar.`
    const result = f.invoke({CREW_REVIEW_VERDICT:'1', STUB_SUMMARY:JSON.stringify({update, verdict})})
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), {verdict, update})
  }
})
