import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { startUi } from './server.mjs'
import { archiveSession, restoreSession } from './session-archive.mjs'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-review-queue-')))
  const workspace = join(root, 'project'), state = join(workspace, '.crew')
  const log = join(state, 'live.log'), sessions = join(state, 'sessions')
  await mkdir(workspace, {mode:0o700})
  await mkdir(state, {mode:0o700})
  await mkdir(sessions, {mode:0o700})
  await writeFile(log, '')
  const env = {CREW_UI_PORT:'0', CREW_SCHEDULER:'0', CREW_THREAD_SUMMARIES:'0', CREW_ETENDO_LINK_SYNC:'0',
    CODEX_HOME:join(root,'codex'), CLAUDE_CONFIG_DIR:join(root,'claude')}
  const original = Object.fromEntries(Object.keys(env).map(key => [key,process.env[key]]))
  Object.assign(process.env, env)
  const servers = []
  t.after(async () => {
    for (const server of servers) await new Promise(done => server.close(done))
    for (const [key,value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, {recursive:true, force:true})
  })
  const events = async (etendo, mode) => {
    const server = await startUi(log, {etendo,mode})
    servers.push(server)
    if (!server.listening) await once(server,'listening')
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/events')
    assert.equal(response.status,200)
    return response.json()
  }
  return {root,workspace,sessions,events}
}

test('Etendo returns bounded review notes and exact typed GitHub links without requiring modern queue metadata', async t => {
  const {sessions,events} = await fixture(t)
  const file = join(sessions,'review-queue.sqlite')
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  await chmod(file,0o600)
  db.exec(`CREATE TABLE tasks (id INTEGER PRIMARY KEY, ticket TEXT, status TEXT, priority INTEGER, note TEXT);
    INSERT INTO tasks(ticket,status,priority,note) VALUES ('ETP-1','checkpoint',1,'Legacy note');`)
  const legacy = (await events(true)).queue[0]
  assert.equal(legacy.note,'Legacy note')
  assert.deepEqual(legacy.pullRequests ?? [],[])
  assert.deepEqual(legacy.githubIssues ?? [],[])
  db.exec('ALTER TABLE tasks ADD COLUMN pull_requests TEXT; ALTER TABLE tasks ADD COLUMN github_issues TEXT;')
  const link = 'https://github.com/crew/repo/'
  const prs = Array.from({length:35}, (_,i) => link + 'pull/' + (i + 1))
  const note = 'Beginning\n' + 'text '.repeat(850) + '\nLatest checkpoint'
  db.prepare('UPDATE tasks SET note=?, pull_requests=?, github_issues=? WHERE ticket=?')
    .run(note,JSON.stringify([null,link + 'pull/1?tab=files',link + 'issues/5',link + 'pull/4\n',
      'https://github.com/crew/../pull/99', 'https://github.com.evil/crew/repo/pull/2',prs[0],...prs]),
    JSON.stringify([link + 'issues/5',link + 'issues/3#comment',link + 'pull/3','http://github.com/crew/repo/issues/7']), 'ETP-1')
  db.exec(`INSERT INTO tasks(ticket,status,priority,note,pull_requests,github_issues)
    VALUES ('ETP-2','queued',2,'Broken links','[','{}'), ('OTHER-1','running',1,'Unrelated','[]','[]');`)
  const view = await events(true)
  assert.deepEqual(view.queue.map(task => task.ticket),['ETP-1','ETP-2'])
  assert.ok(view.queue[0].note.length > 240 && view.queue[0].note.length <= 4000)
  assert.match(view.queue[0].note,/^Beginning/)
  assert.match(view.queue[0].note,/Latest checkpoint/)
  assert.deepEqual(view.queue[0].pullRequests,prs.slice(0,30))
  assert.deepEqual(view.queue[0].githubIssues,[link + 'issues/5'])
  assert.deepEqual(view.queue[1].pullRequests,[])
  assert.deepEqual(view.queue[1].githubIssues,[])
  assert.deepEqual((await events(false)).queue,[])
})

test('Etendo shows exact project-bound Codex threads once and keeps its historical ticket conversations', async t => {
  const {root,workspace,sessions,events} = await fixture(t)
  const day = join(root,'codex','sessions','2026','12','21')
  const local = join(workspace,'worktrees','ETP-7'), foreign = join(root,'other-project')
  await Promise.all([day,local,foreign].map(path => mkdir(path,{recursive:true})))
  const time = '2026-12-21T12:00:00Z'
  const ids = Array.from({length:6}, (_,i) => '01234567-1234-1234-1234-01234567890' + i)
  const bindings = [[ids[0],'project-review'],[ids[1],'ETP-7'],[ids[2],'foreign-review'],[ids[3],'wrong-filename'],[ids[5],'ETP-99']]
  await writeFile(join(sessions,'codex-links.jsonl'),bindings.map(([id,session]) =>
    JSON.stringify({id,session,agent:'reviewer',started:time})).join('\n') + '\n',{mode:0o600})
  for (const [filename,id,cwd] of [[ids[0],ids[0],workspace],[ids[1],ids[1],local],
    [ids[2],ids[2],foreign],[ids[3],ids[2],workspace],[ids[4],ids[4],local],[ids[5],ids[5],local]]) {
    await writeFile(join(day,'rollout-' + filename + '.jsonl'),JSON.stringify({
      timestamp:time,type:'session_meta',payload:{cwd,id},
    }) + '\n')
  }
  for (const mode of ['--codex','--claude']) {
    const view = await events(true,mode)
    const markers = view.events.filter(event => event.marker && ids.includes(event.sessionId))
    assert.deepEqual(markers.map(event => [event.sessionId,event.session,event.agent]).sort(),[
      [ids[0],'project-review','reviewer'],[ids[1],'ETP-7','reviewer'],[ids[4],'ETP-7','Codex'],[ids[5],'ETP-7','Codex'],
    ])
  }
})

test('archiving an Etendo Codex binding hides its prompt, usage and role file until restored', async t => {
  const {root,workspace,sessions,events} = await fixture(t)
  const state = join(workspace,'.crew'), agents = join(state,'agents')
  const day = join(root,'codex','sessions','2026','12','21')
  const worktree = join(workspace,'worktrees','ETP-22')
  await Promise.all([agents,day,worktree].map(path => mkdir(path,{recursive:true})))
  const time = '2026-12-21T12:00:00Z'
  const examples = [
    {id:'01234567-1234-1234-1234-012345678921',session:'root-review',agent:'root-reviewer',cwd:workspace},
    {id:'01234567-1234-1234-1234-012345678922',session:'ETP-22',agent:'ticket-reviewer',cwd:worktree},
    {id:'01234567-1234-1234-1234-012345678923',session:'active-review',agent:'active-reviewer',cwd:workspace},
  ]
  const bindingFile = join(sessions,'codex-links.jsonl')
  const bindings = examples.map(({id,session,agent}) => JSON.stringify({id,session,agent,started:time})).join('\n') + '\n'
  await writeFile(bindingFile,bindings,{mode:0o600})
  for (const {id,agent,cwd} of examples) {
    const lines = [
      {type:'session_meta',payload:{cwd,id}},
      {type:'event_msg',payload:{type:'user_message',message:'Prompt for ' + agent}},
      {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:11,output_tokens:7,total_tokens:18}}}},
    ]
    await writeFile(join(day,'rollout-' + id + '.jsonl'),lines.map(line => JSON.stringify({timestamp:time,...line})).join('\n') + '\n')
    await writeFile(join(agents,agent + '.md'),'Role instructions for ' + agent)
  }
  const [archivedRoot,archivedTicket,active] = examples
  const assertVisible = (view,{id,agent}) => {
    assert.ok(view.events.some(event => event.marker && event.sessionId === id))
    assert.equal(view.instructions[id].recorded.text,'Prompt for ' + agent)
    assert.equal(view.usage[id].input,11)
    assert.equal(view.files.roles[agent].text,'Role instructions for ' + agent)
  }
  const initial = await events(true,'--codex')
  for (const example of examples) assertVisible(initial,example)
  await archiveSession(state,archivedRoot.session)
  await archiveSession(state,archivedTicket.session)
  const archived = await events(true,'--codex')
  for (const {id,agent} of [archivedRoot,archivedTicket]) {
    assert.ok(!archived.events.some(event => event.sessionId === id))
    assert.ok(!Object.hasOwn(archived.instructions,id))
    assert.ok(!Object.hasOwn(archived.usage,id))
    assert.ok(!Object.hasOwn(archived.files.roles,agent))
  }
  assertVisible(archived,active)
  assert.equal(await readFile(bindingFile,'utf8'),bindings)
  await restoreSession(state,archivedRoot.session)
  const restored = await events(true,'--codex')
  assertVisible(restored,archivedRoot)
  assertVisible(restored,active)
})

test('automatic link sync starts only for a trusted Etendo adapter and supports opt-out', async t => {
  const {workspace,sessions} = await fixture(t)
  const state = join(workspace,'.crew'), tools = join(state,'tools')
  const file = join(sessions,'review-queue.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE queue_control(id INTEGER PRIMARY KEY, paused INTEGER); INSERT INTO queue_control VALUES(1,0);')
  db.close()
  await chmod(file,0o600)
  await mkdir(tools, {mode:0o700})
  const helper = join(tools,'review-queue.py')
  await writeFile(helper,`import sys
from pathlib import Path
assert sys.argv[1:] == ["sync-links"]
with (Path.cwd() / "sync-called").open("a") as marker:
    marker.write("sync-links\\n")
`,{mode:0o600})
  const child = `
    import { once } from 'node:events'
    import { readFile, rm } from 'node:fs/promises'
    import { join } from 'node:path'
    import { setTimeout } from 'node:timers/promises'
    import { startGlobalUi, startUi } from ${JSON.stringify(new URL('./server.mjs',import.meta.url).href)}
    const [workspace, etendo, expected, mode] = process.argv.slice(1)
    const marker = join(workspace,'sync-called')
    const server = mode === 'global'
      ? await startGlobalUi(workspace,{etendo:etendo === '1'})
      : await startUi(join(workspace,'.crew','live.log'),{etendo:etendo === '1',dev:mode === 'dev'})
    if (!server.listening) await once(server,'listening')
    const deadline = Date.now() + (expected === '1' ? 2500 : 250)
    let content
    while (Date.now() < deadline) {
      content = await readFile(marker,'utf8').catch(() => '')
      if (content) break
      await setTimeout(20)
    }
    await new Promise(done => server.close(done))
    if (content) await rm(marker)
    if (content !== (expected === '1' ? 'sync-links\\n' : '')) throw Error('Unexpected sync marker: ' + content)
  `
  const env = {...process.env}
  delete env.NODE_TEST_CONTEXT
  delete env.CREW_ETENDO_LINK_SYNC
  const run = (etendo, expected, options = {}, mode = 'standalone') => promisify(execFile)(process.execPath,
    ['--input-type=module','-e',child,workspace,etendo,expected,mode],{env:{...env,...options},timeout:5000})
  await run('1','1')
  await run('1','1',{},'global')
  await run('1','0',{},'dev')
  await run('1','0',{CREW_ETENDO_LINK_SYNC:'0'})
  await run('0','0')
  await chmod(helper,0o666)
  await run('1','0')
})
