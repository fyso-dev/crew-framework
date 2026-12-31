import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { recordSession, runOperatorChat, runOperatorJobTurn } from './operator.mjs'

async function fixture(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-operator-cli-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const state = join(workspace,'.crew'), bin = join(workspace,'bin'), inherited = join(workspace,'inherited')
  const localBin = join(state,'toolchain','node_modules','.bin')
  const installed = join(state,'toolchain','node_modules','@fyso-dev','crew-framework','crew-ui')
  await Promise.all([bin,inherited,localBin,installed,join(workspace,'worktrees','ETP-1')].map(path =>
    mkdir(path,{recursive:true,mode:0o700})))
  const executable = (path,source) => writeFile(path,'#!' + process.execPath + '\n' + source,{mode:0o700})
  await executable(join(installed,'entry.mjs'),"console.log('installed Crew')")
  await symlink('../.crew/toolchain/node_modules/@fyso-dev/crew-framework/crew-ui',join(bin,'crew-ui'))
  await symlink('../../../../bin/crew-ui/entry.mjs',join(localBin,'crew'))
  await executable(join(inherited,'crew'),"console.log('inherited Crew')")
  await executable(join(inherited,'probe'),"console.log('inherited probe')")
  for (const name of ['claude','probe']) await executable(join(localBin,name),"throw Error('unexpected PATH shadow')")
  await executable(join(inherited,'claude'),`
const {execFileSync} = require('node:child_process')
const args = process.argv.slice(2)
process.stdin.resume().on('end', () => process.stdout.write(JSON.stringify({result:JSON.stringify({
  crew:execFileSync('crew',{encoding:'utf8'}).trim(),
  probe:execFileSync('probe',{encoding:'utf8'}).trim(),
  credential:process.env.ANTHROPIC_API_KEY ?? null,
  cwd:process.cwd(),
  path:process.env.PATH,
  prompt:args[args.indexOf('--append-system-prompt') + 1],
})})))
`)
  const env = {...process.env,PATH:inherited + delimiter + process.env.PATH,
    CREW_CLAUDE_BIN:'claude',ANTHROPIC_API_KEY:'fixture-only-secret'}
  const legacyId = randomUUID()
  await recordSession(state,'ETP-1','chat',legacyId)
  const chat = options => runOperatorChat({workspace,state,env,text:'status',...options}).then(result => JSON.parse(result.reply))
  const job = options => runOperatorJobTurn({workspace,state,env,context:[],onSpawn:()=>{},
    job:{id:randomUUID(),sessionId:randomUUID(),scope:'thread',text:'status',...options}})
    .then(result => JSON.parse(result.answer))
  return {workspace,state,localBin,inherited,env,legacyId,chat,job}
}

test('Etendo operator direct, legacy and durable turns resolve only the installed Crew ahead of the inherited PATH', async t => {
  const p = await fixture(t)
  const results = [
    await p.chat({etendo:true}),
    await p.chat({etendo:true,ticket:'ETP-1',sessionId:p.legacyId}),
    await p.job({etendo:true}),
  ]
  for (const response of results) {
    assert.equal(response.crew,'installed Crew')
    assert.equal(response.probe,'inherited probe')
    assert.equal(response.credential,null)
    assert.deepEqual(response.path.split(delimiter).slice(1),p.env.PATH.split(delimiter))
    assert.match(response.prompt,/existing Etendo ticket.*crew_start_ticket.*crew start ETP-n/i)
    assert.match(response.prompt,/crew_start_flow via MCP for other authorized project flows/i)
    assert.match(response.prompt,/Dagu starts on demand.*without \.dagu.*legacy.*ui_snapshot\.flowEngine/i)
    assert.match(response.prompt,/never.*direct.*schedul.*approv.*retr/i)
  }
  assert.equal(results[1].cwd,join(p.workspace,'worktrees','ETP-1'))
  assert.deepEqual((await readdir(join(p.state,'operator-chat'))).filter(name => name.startsWith('operator-bin-')),[])
  for (const response of [await p.chat({etendo:false}),await p.job({etendo:false})]) {
    assert.equal(response.crew,'inherited Crew')
    assert.equal(response.path,p.env.PATH)
    assert.doesNotMatch(response.prompt,/Dagu starts on demand/)
  }
})

test('Etendo operator keeps the inherited PATH when the project CLI points outside its installed entry', async t => {
  const p = await fixture(t)
  await rm(join(p.localBin,'crew'))
  await symlink(join(p.inherited,'probe'),join(p.localBin,'crew'))
  const response = await p.chat({etendo:true})
  assert.equal(response.crew,'inherited Crew')
  assert.equal(response.path,p.env.PATH)
})
