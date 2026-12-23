import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withTaskClaim } from '../crew-ui/flow-policy.mjs'
import { saveFlow } from '../crew-ui/flows.mjs'

const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const sha = text => createHash('sha256').update(text).digest('hex')
const role = (name, instructions = 'Do the work of ' + name + '.', description = 'The ' + name) => ({name, description, instructions})
const documentOf = (roles, source = 'team') => ({version:1, source, roles})

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'crew-roles-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const env = {...process.env, CREW_SESSION:'roles-test', CREW_AGENT:'developer', CREW_MODEL:'fixture'}
  delete env.CREW_STATE_ROOT
  delete env.CREW_MAKING_TOOL
  delete env.CREW_REQUIRE_CWD_WITHIN
  execFileSync(process.execPath, [cli, 'init'], {cwd:root, env, stdio:'pipe'})
  const state = join(root, '.crew')
  const path = name => join(state, 'agents', name + '.md')
  const run = (input, ...args) => {
    const result = spawnSync(process.execPath, [cli, 'roles', 'import', '-', '--state-root', root, ...args],
      {cwd:tmpdir(), env, encoding:'utf8', input:typeof input === 'string' ? input : JSON.stringify(input)})
    let report
    try { report = JSON.parse(result.stdout) } catch {}
    return {...result, report}
  }
  const apply = (roles, source) => {
    const result = run(documentOf(roles, source))
    assert.ok([0,3].includes(result.status), result.stderr)
    return result
  }
  const read = name => readFileSync(path(name), 'utf8')
  const recordFile = join(state, 'roles-imported.json')
  const snapshot = () => Object.fromEntries(readdirSync(join(state, 'agents')).map(file => [file, readFileSync(join(state, 'agents', file), 'utf8')]))
  return {root, state, env, path, run, apply, read, recordFile, snapshot}
}

const names = report => report.conflicts.map(entry => entry.name)

test('an import creates, repeats unchanged, updates and removes its own roles', t => {
  const p = project(t)
  const first = p.apply([role('developer'), role('reviewer')])
  assert.equal(first.status, 0)
  assert.deepEqual(first.report, {created:['developer','reviewer'], updated:[], unchanged:[], removed:[], conflicts:[]})
  assert.match(p.read('developer').split('\n')[0], /^<!-- .*"team".* -->$/)
  assert.match(p.read('developer'), /^description: The developer$/m)
  assert.match(p.read('developer'), /Do the work of developer\.\n$/)
  assert.equal(statSync(p.path('developer')).mode & 0o777, 0o600)
  assert.equal(statSync(p.recordFile).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(p.recordFile, 'utf8')).sources.team,
    {developer:{sha256:sha(p.read('developer'))}, reviewer:{sha256:sha(p.read('reviewer'))}})

  assert.deepEqual(p.apply([role('developer'), role('reviewer')]).report.unchanged, ['developer','reviewer'])
  const next = p.apply([role('developer', 'Changed.')])
  assert.equal(next.status, 0)
  assert.deepEqual([next.report.updated, next.report.removed], [['developer'], ['reviewer']])
  assert.match(p.read('developer'), /Changed\./)
  assert.ok(!existsSync(p.path('reviewer')))
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(p.recordFile, 'utf8')).sources.team), ['developer'])
})

test('the record is ignored by git, also in a project initialized before the command existed', t => {
  const p = project(t)
  writeFileSync(join(p.state, '.gitignore'), '/history/\n')
  execFileSync('git', ['init', '-q'], {cwd:p.root})
  p.apply([role('developer')])
  assert.equal(spawnSync('git', ['check-ignore', '-q', '.crew/roles-imported.json'], {cwd:p.root}).status, 0)
})

test('manual files, edited generated files and roles of another source are conflicts and stay untouched', t => {
  const p = project(t)
  writeFileSync(p.path('manual'), 'Written by a person\n')
  p.apply([role('edited'), role('kept')])
  writeFileSync(p.path('edited'), p.read('edited') + 'A local note\n')
  writeFileSync(p.path('kept'), p.read('kept') + 'A local note\n')
  p.apply([role('foreign')], 'other')
  const before = p.snapshot()
  // "kept" is no longer in the document: an edited file is not removed either.
  const result = p.run(documentOf([role('manual'), role('edited', 'New.'), role('foreign'), role('safe')]))
  assert.equal(result.status, 3, result.stderr)
  assert.deepEqual(names(result.report).sort(), ['edited','foreign','kept','manual'])
  for (const entry of result.report.conflicts) assert.ok(entry.reason)
  assert.deepEqual(result.report.created, ['safe'])
  for (const file of Object.keys(before)) assert.equal(p.snapshot()[file], before[file], file)
})

test('a generated role a person deleted is created again', t => {
  const p = project(t)
  p.apply([role('developer')])
  rmSync(p.path('developer'))
  assert.deepEqual(p.apply([role('developer')]).report.created, ['developer'])
})

test('a change of letter case replaces the role in one import', t => {
  const p = project(t)
  p.apply([role('Builder')])
  const result = p.apply([role('builder')])
  assert.equal(result.status, 0, result.stdout)
  assert.deepEqual([result.report.created, result.report.removed], [['builder'], ['Builder']])
  assert.match(p.read('builder'), /Do the work of builder/)
})

test('an interrupted change of letter case repeats without a conflict', t => {
  for (const [label, next, flows] of [['same document', 'New.', '{}'], ['newer document', 'Newer.', '{}'],
    ['used by a flow', 'New.', JSON.stringify({delivery:{steps:[{status:'dev', agent:'builder'}], after:[]}})],
    ['dropped from the document', null, '{}']]) {
    const p = project(t)
    p.apply([role('Builder')])
    const old = p.read('Builder')
    p.apply([role('builder', 'New.')])
    // Stopped after writing builder.md and before the last save of the record: both names are on it.
    writeFileSync(p.recordFile, JSON.stringify({version:1, sources:{team:{Builder:{sha256:sha(old)}, builder:{sha256:sha(p.read('builder'))}}}}))
    writeFileSync(join(p.state, 'flows.json'), flows)
    const result = p.run(documentOf(next ? [role('builder', next)] : []))
    assert.equal(result.status, 0, label + ': ' + result.stdout)
    assert.deepEqual(result.report.conflicts, [], label)
    const sources = JSON.parse(readFileSync(p.recordFile, 'utf8')).sources
    if (next) {
      assert.match(p.read('builder'), new RegExp(next.replace('.', '\\.')), label)
      assert.deepEqual(sources.team, {builder:{sha256:sha(p.read('builder'))}}, label)
    } else {
      assert.ok(!existsSync(p.path('builder')), label)
      assert.equal(sources.team, undefined, label)
    }
  }
})

test('a removed role used by a flow is a conflict, not a removal', t => {
  const p = project(t)
  p.apply([role('developer'), role('qa'), role('closer'), role('spare')])
  writeFileSync(join(p.state, 'flows.json'), JSON.stringify({
    delivery:[{status:'dev', agent:'developer'}], other:{steps:[{status:'qa', agent:'qa'}], after:['closer']},
  }))
  const result = p.run(documentOf([]))
  assert.equal(result.status, 3, result.stderr)
  assert.deepEqual(names(result.report).sort(), ['closer','developer','qa'])
  assert.deepEqual(result.report.removed, ['spare'])
  assert.match(result.report.conflicts[0].reason, /flow/)
  assert.ok(existsSync(p.path('developer')) && existsSync(p.path('qa')) && existsSync(p.path('closer')))
  // Once no flow uses them, the same document removes them.
  writeFileSync(join(p.state, 'flows.json'), '{}')
  assert.deepEqual(p.apply([]).report.removed, ['closer','developer','qa'])
})

test('an extended flow uses the roles of its resolved stages, not only those it names', t => {
  const p = project(t)
  p.apply([role('designer'), role('developer'), role('builder'), role('spare')])
  writeFileSync(join(p.state, 'flows.json'), JSON.stringify({
    planned:{extends:'design', stages:['design','dev'], steps:{dev:{agent:'builder'}}, after:[]},
  }))
  const result = p.run(documentOf([]))
  assert.equal(result.status, 3, result.stderr)
  assert.deepEqual(names(result.report).sort(), ['builder','designer'])
  assert.deepEqual(result.report.removed, ['developer','spare'])
})

test('a flow that names no completion roles uses the default ones', t => {
  const p = project(t)
  p.apply([role('developer'), role('mejora-continua'), role('token-saver')])
  const steps = [{status:'dev', agent:'developer'}]
  for (const flow of [steps, {steps}]) {
    writeFileSync(join(p.state, 'flows.json'), JSON.stringify({delivery:flow}))
    const result = p.run(documentOf([role('developer')]))
    assert.equal(result.status, 3, result.stdout)
    assert.deepEqual(names(result.report).sort(), ['mejora-continua','token-saver'])
    assert.deepEqual(result.report.removed, [])
    assert.ok(existsSync(p.path('mejora-continua')) && existsSync(p.path('token-saver')))
  }
  writeFileSync(join(p.state, 'flows.json'), JSON.stringify({delivery:{steps, after:[]}}))
  assert.deepEqual(p.apply([role('developer')]).report.removed, ['mejora-continua','token-saver'])
})

test('saving a flow checks its roles only while no import can change them', async t => {
  const p = project(t)
  await withTaskClaim(p.state, ':templates', () => assert.rejects(
    saveFlow({workspace:p.root, state:p.state, flow:'delivery', mode:'create', steps:[{status:'dev', agent:'absent'}]}),
    {code:'busy'}))
})

test('an unreadable flows file removes nothing', t => {
  const p = project(t)
  p.apply([role('developer')])
  writeFileSync(join(p.state, 'flows.json'), '{broken')
  const result = p.run(documentOf([]))
  assert.equal(result.status, 3, result.stderr)
  assert.deepEqual(names(result.report), ['developer'])
  assert.ok(existsSync(p.path('developer')))
})

test('an invalid document applies nothing', t => {
  const p = project(t)
  p.apply([role('developer')])
  writeFileSync(join(p.state, 'config.json'), JSON.stringify({...JSON.parse(readFileSync(join(p.state, 'config.json'), 'utf8')), stewardSessions:['Night-Watch']}))
  const before = p.snapshot(), record = readFileSync(p.recordFile, 'utf8')
  const good = role('fresh')
  const many = Array.from({length:51}, (_, i) => role('r' + i))
  const big = Array.from({length:17}, (_, i) => role('b' + i, 'x'.repeat(64 * 1024)))
  const cases = {
    'not JSON':'{', 'not an object':'[]',
    'wrong version':{...documentOf([good]), version:2},
    'unknown document key':{...documentOf([good]), extra:1},
    'bad source':documentOf([good], 'a b'),
    'roles not a list':{version:1, source:'team', roles:{}},
    'unknown role key':documentOf([{...good, extra:1}]),
    'missing instructions':documentOf([{name:'x', description:'x'}]),
    'path name':documentOf([good, role('../escape')]),
    'hidden name':documentOf([role('.hidden')]),
    'long name':documentOf([role('a'.repeat(81))]),
    'duplicate name':documentOf([role('twice'), role('Twice')]),
    'reserved supervisor':documentOf([good, role('supervisor')]),
    'reserved operator':documentOf([role('Operator')]),
    'reserved owner':documentOf([role('owner')]),
    'reserved tool-maker':documentOf([role('tool-maker')]),
    'default steward':documentOf([role('crew-steward')]),
    'other default steward':documentOf([role('crew-improve')]),
    'configured steward':documentOf([role('night-watch')]),
    'too many roles':documentOf(many),
    'instructions too large':documentOf([role('large', 'x'.repeat(64 * 1024 + 1))]),
    'document too large':documentOf(big),
    'escape in instructions':documentOf([role('c', 'a\u001bb')]),
    'carriage return':documentOf([role('c', 'a\r\nb')]),
    'control in description':documentOf([role('c', 'ok', 'a\u0000b')]),
  }
  for (const [label, input] of Object.entries(cases)) {
    const result = p.run(input)
    assert.equal(result.status, 1, label + ': ' + result.stdout)
    assert.equal(result.stdout, '', label)
    assert.match(result.stderr, /^crew roles import: /, label)
    assert.deepEqual(p.snapshot(), before, label)
    assert.equal(readFileSync(p.recordFile, 'utf8'), record, label)
  }
})

test('the limits themselves are accepted, with newlines, tabs, digits and 80-character names', t => {
  const p = project(t)
  const roles = [role('a'.repeat(80), 'x'.repeat(64 * 1024)), role('2nd-shift', 'a\n\tb', 'two\nlines'),
    ...Array.from({length:48}, (_, i) => role('r' + i))]
  const result = p.apply(roles)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.report.created.length, 50)
  assert.match(p.read('2nd-shift'), /^description: two lines$/m)
})

test('symlinked, hard linked and non-regular targets are refused before any write', t => {
  const p = project(t)
  const outside = join(p.root, 'outside.md')
  writeFileSync(outside, 'outside\n')
  const traps = {
    symlink:() => symlinkSync(outside, p.path('trap')),
    'dangling symlink':() => symlinkSync(join(p.root, 'absent'), p.path('trap')),
    'hard link':() => linkSync(outside, p.path('trap')),
    directory:() => mkdirSync(p.path('trap')),
  }
  for (const [label, make] of Object.entries(traps)) {
    make()
    const result = p.run(documentOf([role('first'), role('trap')]))
    assert.equal(result.status, 1, label + ': ' + result.stdout)
    assert.match(result.stderr, /Unsafe/, label)
    assert.ok(!existsSync(p.path('first')), label)
    assert.ok(!existsSync(p.recordFile), label)
    assert.equal(readFileSync(outside, 'utf8'), 'outside\n', label)
    rmSync(p.path('trap'), {recursive:true})
  }
  for (const [label, path] of [['record', p.recordFile], ['ignore file', join(p.state, '.gitignore')]]) {
    rmSync(path, {force:true})
    symlinkSync(outside, path)
    const result = p.run(documentOf([role('first')]))
    assert.equal(result.status, 1, label)
    assert.ok(!existsSync(p.path('first')), label)
    assert.equal(readFileSync(outside, 'utf8'), 'outside\n', label)
    rmSync(path)
  }
  rmSync(join(p.state, 'agents'), {recursive:true})
  mkdirSync(join(p.root, 'elsewhere'))
  symlinkSync(join(p.root, 'elsewhere'), join(p.state, 'agents'))
  assert.equal(p.run(documentOf([role('first')])).status, 1)
  assert.deepEqual(readdirSync(join(p.root, 'elsewhere')), [])
})

test('a tampered record cannot reach a file outside the roles folder', t => {
  const p = project(t)
  const victim = join(p.state, 'victim.md')
  writeFileSync(victim, 'keep\n')
  writeFileSync(p.recordFile, JSON.stringify({version:1, sources:{team:{'../victim':{sha256:sha('keep\n')}}}}))
  assert.equal(p.run(documentOf([])).status, 1)
  assert.equal(readFileSync(victim, 'utf8'), 'keep\n')
})

test('a dry run reports the same changes and writes nothing', t => {
  const p = project(t)
  p.apply([role('developer'), role('gone')])
  writeFileSync(p.path('manual'), 'mine\n')
  const before = p.snapshot(), record = readFileSync(p.recordFile, 'utf8')
  const result = p.run(documentOf([role('developer', 'New.'), role('manual'), role('added')]), '--dry-run')
  assert.equal(result.status, 3, result.stderr)
  assert.deepEqual([result.report.created, result.report.updated, result.report.removed, names(result.report)],
    [['added'], ['developer'], ['gone'], ['manual']])
  assert.deepEqual(p.snapshot(), before)
  assert.equal(readFileSync(p.recordFile, 'utf8'), record)
})

test('the document can be a file, and the options can precede it', t => {
  const p = project(t)
  writeFileSync(join(p.root, 'roles.json'), JSON.stringify(documentOf([role('developer')])))
  const result = spawnSync(process.execPath, [cli, 'roles', '--state-root', '.', 'import', '--dry-run', 'roles.json'], {cwd:p.root, env:p.env, encoding:'utf8'})
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout).created, ['developer'])
  for (const args of [['roles'], ['roles', 'import'], ['roles', 'import', 'a', 'b'], ['roles', 'import', '--force'], ['roles', 'export', 'roles.json']]) {
    const refused = spawnSync(process.execPath, [cli, ...args], {cwd:p.root, env:p.env, encoding:'utf8'})
    assert.equal(refused.status, 1, args.join(' '))
    assert.match(refused.stderr, /Usage: crew roles import/, args.join(' '))
  }
})

test('a concurrent import is refused, and a lock left by a dead process is reclaimed', async t => {
  const p = project(t)
  await withTaskClaim(p.state, ':roles', async () => {
    const result = p.run(documentOf([role('developer')]))
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /in progress/)
    assert.ok(!existsSync(p.path('developer')))
  })
  const locks = new URL('../crew-ui/flow-policy.mjs', import.meta.url).href
  execFileSync(process.execPath, ['--input-type=module', '-e',
    `const {withTaskClaim} = await import(${JSON.stringify(locks)}); await withTaskClaim(${JSON.stringify(p.state)}, ':roles', async () => process.exit(0))`])
  assert.equal(p.apply([role('developer')]).status, 0)
})

test('an import interrupted between its writes repeats safely, even with a newer document', t => {
  const p = project(t)
  p.apply([role('developer'), role('reviewer')])
  const old = p.read('developer')
  // The state a stopped update leaves: the intent is recorded, one file is written and the other is not.
  p.apply([role('developer'), role('reviewer', 'Second.')])
  const written = p.read('reviewer')
  writeFileSync(p.recordFile, JSON.stringify({version:1, sources:{team:{
    developer:{sha256:sha('never written'), previous:sha(old)},
    reviewer:{sha256:sha(written), previous:sha('older')},
    added:{sha256:sha('never written')},
  }}}))
  writeFileSync(join(p.state, 'agents', '.role-import-00000000-0000-4000-8000-000000000000.tmp'), 'partial')
  const result = p.apply([role('developer', 'Third.'), role('reviewer', 'Third.'), role('added')])
  assert.equal(result.status, 0, result.stdout)
  assert.deepEqual([result.report.updated, result.report.created], [['developer','reviewer'], ['added']])
  assert.deepEqual(readdirSync(join(p.state, 'agents')).sort(), ['added.md','developer.md','reviewer.md','tool-maker.md'])
  assert.deepEqual(JSON.parse(readFileSync(p.recordFile, 'utf8')).sources.team.developer, {sha256:sha(p.read('developer'))})
})

test('the tool-maker role cannot import', t => {
  const p = project(t)
  const result = spawnSync(process.execPath, [cli, 'roles', 'import', '-'], {cwd:p.root, encoding:'utf8',
    env:{...p.env, CREW_AGENT:'tool-maker'}, input:JSON.stringify(documentOf([role('developer')]))})
  assert.equal(result.status, 1)
  assert.ok(!existsSync(p.path('developer')))
})
