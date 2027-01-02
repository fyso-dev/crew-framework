import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, symlinkSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync, spawnSync } from 'node:child_process'
import { exportProfile, previewProfile, stageProfile, validateProfile } from '../tools/project-profile.mjs'
import { developmentRoles, agentRoles, rolePath } from '../crew-ui/operator.mjs'
import { crewCatalog } from '../crew-ui/crew.mjs'
import { factoryRolePrompts } from '../crew-ui/factory-state.mjs'
import { factoryPolicy } from '../crew-ui/factory-target.mjs'
import { repositoryDefinitions } from '../crew-ui/repository-plan.mjs'
import { pullRequestPolicy, validation } from '../factory/test-support/flow.js'

const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const framework = readFileSync(new URL('../VERSION',import.meta.url),'utf8').trim()
const write = (path,value) => writeFileSync(path,JSON.stringify(value,null,2)+'\n')
const parse = path => JSON.parse(readFileSync(path,'utf8'))
const command = (cwd,args) => execFileSync(process.execPath,[cli,'profile',...args],{cwd,encoding:'utf8'})
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'crew-profile-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const source = join(root,'first-project'), dest = join(root,'different-project')
  mkdirSync(join(source,'.crew','agents'),{recursive:true})
  mkdirSync(join(source,'.crew','skills'))
  mkdirSync(join(source,'.crew','factory-prompts'))
  mkdirSync(join(source,'.crew','history'))
  mkdirSync(join(source,'.crew','approvals'))
  mkdirSync(join(source,'.crew','flows'))
  mkdirSync(join(dest,'other-checkout'),{recursive:true})
  const state = join(source,'.crew')
  write(join(state,'config.json'),{name:'example',framework,purpose:'Scoped development',retention:{doneDays:20},
    evolution:{model:'gpt-5',queue:{revokedLessons:['PRIVATE-LESSON']}},stewardSessions:['supervisor'],localHome:'/home/person/secret'})
  write(join(state,'repositories.json'),{repositories:[{repo:'example/app',path:'packages/app',base:'develop'},{repo:'example/service',path:null,base:'main'}]})
  write(join(state,'workflow.json'),{routing:{model:'sonnet',effort:'medium'},roles:{dev:'developer'},limits:{ticketTokens:3000},
    flowPolicy:{strict:false,agentCommands:['npm test'],approvalActions:['merge']},
    taskCommands:['jira issue view {task}'],localStages:{qa:['npm','test']}})
  write(join(state,'flows.json'),{build:{steps:[{status:'dev',agent:'developer',engine:'factory'}],after:[]}})
  write(join(state,'factory.json'),{task:{scope:{allow:['src/**'],protected:['package.json']},checks:[['npm','test']],workflow:{mode:'supervised'}},
    ticketOverrides:{'TICKET-5':{planApproval:'automatic'}},defaultFlow:'build'})
  writeFileSync(join(state,'purpose.md'),'Develop a scoped project.\n')
  writeFileSync(join(state,'agents','developer.md'),'---\nmodel: sonnet\n---\nDevelop and verify.\n')
  writeFileSync(join(state,'agents','tool-maker.md'),'LOCAL GENERATED\n')
  writeFileSync(join(state,'skills','verify.md'),'Run the scoped tests.\n')
  writeFileSync(join(state,'factory-prompts','review.md'),'Review independently.\n')
  writeFileSync(join(state,'history','tasks.jsonl'),'PRIVATE-RECORD')
  writeFileSync(join(state,'approvals','one.json'),'PRIVATE-APPROVAL')
  writeFileSync(join(state,'flows','one.json'),'PRIVATE-RUN')
  writeFileSync(join(state,'.env'),'PRIVATE-ENV')
  return {root,source,dest,state}
}

test('real CLI exports a deterministic portable proposal, preview maps the destination and staging is inert', t => {
  const {root,source,dest,state} = fixture(t)
  const out = join(root,'portable.json'), bindings = join(root,'bindings.json'), candidate = join(root,'review')
  const first = command(source,['export'])
  assert.equal(command(source,['export']),first)
  assert.doesNotMatch(first,/PRIVATE-|LOCAL GENERATED|\/home\/person|stewardSessions|revokedLessons/)
  // Omission names describe missing local authority but are never stored as executable fields.
  const profile = JSON.parse(first)
  assert.ok(profile.omissions.includes('workflow.json: flowPolicy.agentCommands'))
  assert.equal(profile.configuration['workflow.json'].flowPolicy.agentCommands,undefined)
  assert.equal(profile.resources['purpose.md'],'Develop a scoped project.\n')
  assert.ok(profile.resources['agents/developer.md'])
  assert.ok(profile.resources['skills/verify.md'])
  assert.ok(profile.resources['factory-prompts/review.md'])
  assert.deepEqual(profile.configuration['factory.json'].task.checks,[['npm','test']])
  write(out,profile)
  write(bindings,{'example/app':'other-checkout'})
  const preview = JSON.parse(command(dest,['preview',out,'--bindings',bindings]))
  assert.equal(preview.repositories[0].path,'other-checkout')
  assert.equal(preview.repositories[0].local,'directory-present')
  assert.equal(preview.repositories[1].local,'no-checkout')
  assert.equal(preview.activated,false)
  assert.equal(preview.reviewRequired,true)
  assert.equal(existsSync(join(dest,'.crew')),false)
  assert.equal(existsSync(join(state,'live.log')),false)
  const staged = JSON.parse(command(dest,['stage',out,'--out',candidate,'--bindings',bindings]))
  assert.equal(staged.activated,false)
  assert.equal(existsSync(join(candidate,'repositories.json')),false)
  assert.equal(parse(join(candidate,'repositories.json.proposed')).repositories[0].path,'other-checkout')
  assert.equal(Object.hasOwn(parse(join(candidate,'repositories.json.proposed')).repositories[0],'requireCurrentBase'),false)
  assert.equal(preview.repositories[0].requireCurrentBase,true)
  assert.deepEqual(parse(join(candidate,'REVIEW.json.proposed')),preview)
  // Synthetic operator-reviewed native project, in a different directory.
  mkdirSync(join(dest,'.crew','agents'),{recursive:true})
  mkdirSync(join(dest,'.crew','skills'))
  mkdirSync(join(dest,'.crew','factory-prompts'))
  for (const [name] of Object.entries(profile.configuration)) {
    const data = readFileSync(join(candidate,name + '.proposed'))
    writeFileSync(join(dest,'.crew',name),data)
  }
  for (const name of Object.keys(profile.resources)) {
    writeFileSync(join(dest,'.crew',name),readFileSync(join(candidate,name.split('/').map(part=>part+'.proposed').join('/'))))
  }
  const second = exportProfile(dest,framework)
  assert.deepEqual(second.configuration['flows.json'], profile.configuration['flows.json'])
  assert.deepEqual(second.resources,profile.resources)
  assert.equal(second.configuration['repositories.json'].repositories[0].path,'other-checkout')
  assert.equal(existsSync(join(dest,'.crew','flows')),false)
  assert.deepEqual(parse(join(state,'workflow.json')).flowPolicy.agentCommands,['npm test'])
})

test('plan approval defaults stay local: export omits them and a profile carrying one is refused', t => {
  const {source,state} = fixture(t)
  const task = {scope:{allow:['src/**'],protected:['package.json']},checks:[['npm','test']]}
  const pair = planApproval => ({...(planApproval && {planApproval}),task,
    pullRequest:{...(planApproval && {planApproval}),task:{...task,pullRequest:pullRequestPolicy(),workflow:{flow:validation()}}}})
  for (const config of [planApproval => pair(planApproval),planApproval => ({repositories:{'example/app':pair(planApproval)}})]) {
    write(join(state,'factory.json'),config('automatic'))
    const profile = exportProfile(source,framework)
    assert.deepEqual(profile.configuration['factory.json'],config())
    assert.ok(profile.omissions.includes('factory.json: planApproval'))
    const factory = config()
    for (const owner of [factory.repositories?.['example/app'] ?? factory,(factory.repositories?.['example/app'] ?? factory).pullRequest]) {
      const carried = structuredClone(profile)
      owner.planApproval = 'automatic'
      carried.configuration['factory.json'] = factory
      assert.throws(() => validateProfile(carried,framework),/Invalid native/)
      delete owner.planApproval
    }
  }
})

test('accidentally moving staged files into live state does not discover or configure roles or Factory resources', async t => {
  const {root,source,dest} = fixture(t)
  const profile = exportProfile(source,framework)
  const candidate = join(root,'review')
  stageProfile(dest,framework,profile,candidate)
  const state = join(dest,'.crew')
  assert.ok(existsSync(join(candidate,'agents.proposed','developer.md.proposed')))
  assert.ok(existsSync(join(candidate,'skills.proposed','verify.md.proposed')))
  assert.ok(existsSync(join(candidate,'factory-prompts.proposed','review.md.proposed')))
  renameSync(candidate,state)
  assert.deepEqual(await agentRoles(dest),[])
  assert.deepEqual(await developmentRoles(dest),[])
  assert.deepEqual(await crewCatalog(dest),[])
  assert.deepEqual(await repositoryDefinitions({workspace:dest,state}),[])
  assert.deepEqual(await factoryRolePrompts(state,{}),{})
  await assert.rejects(factoryPolicy(state),/factory.json/)
  for (const name of ['config.json','repositories.json','workflow.json','flows.json','factory.json','purpose.md','REVIEW.json'])
    assert.equal(existsSync(join(state,name)),false)
  // Even if an individual resource folder is renamed to its native name,
  // a proposal file itself must not become launchable or appear in the catalog.
  for (const name of ['agents','skills','factory-prompts']) renameSync(join(state,name+'.proposed'),join(state,name))
  writeFileSync(join(state,'agents','existing.md'),'An existing native role.\n')
  assert.deepEqual(await agentRoles(dest),['existing'])
  assert.deepEqual(await developmentRoles(dest),['existing'])
  assert.equal(existsSync(rolePath(dest,'developer')),false)
  assert.equal(existsSync(rolePath(dest,'developer.proposed')),false)
  const catalog = await crewCatalog(dest)
  assert.deepEqual(catalog.map(({group,name})=>({group,name})),[{group:'agents',name:'existing'}])
  assert.deepEqual(await factoryRolePrompts(state,{}),{})
  assert.equal(existsSync(join(state,'tools')),false)
  assert.equal(existsSync(join(state,'knowledge')),false)
})

test('repository defaults remain implicit in proposals and equivalent native policies are not conflicts', t => {
  const {root,source,state} = fixture(t)
  const profile = exportProfile(source,framework)
  // An exact portable source has no omitted local settings to report as conflicts.
  for (const [name,value] of Object.entries(profile.configuration)) write(join(state,name),value)
  const out = join(root,'portable.json'), bindings = join(root,'same-binding.json')
  writeFileSync(out,command(source,['export']))
  write(bindings,{'example/app':'packages/app'})
  const fileStatus = result => result.changes.find(row => row.file === 'repositories.json').status
  const original = JSON.parse(command(source,['preview',out]))
  assert.equal(original.conflicts,false)
  assert.equal(fileStatus(original),'same')
  assert.equal(original.repositories[0].requireCurrentBase,true)
  const withBinding = JSON.parse(command(source,['preview',out,'--bindings',bindings]))
  assert.equal(withBinding.conflicts,false)
  assert.equal(fileStatus(withBinding),'same')
  const native = parse(join(state,'repositories.json'))
  native.repositories[0].requireCurrentBase = true
  write(join(state,'repositories.json'),native)
  assert.equal(fileStatus(JSON.parse(command(source,['preview',out]))),'same')
  native.repositories[0].requireCurrentBase = false
  write(join(state,'repositories.json'),native)
  assert.equal(fileStatus(JSON.parse(command(source,['preview',out]))),'conflict')
  native.repositories[0].requireCurrentBase = true
  native.repositories[0].path = 'different-checkout'
  write(join(state,'repositories.json'),native)
  assert.equal(fileStatus(JSON.parse(command(source,['preview',out]))),'conflict')
})

test('native Factory development and pull request policies transfer independently or together', t => {
  const {root,source,dest,state} = fixture(t)
  const task = {scope:{allow:['src/**'],protected:['package.json']},checks:[['npm','test']]}
  const pullRequest = {task:{...task,pullRequest:pullRequestPolicy(),workflow:{flow:validation()}}}
  const cases = [
    {task}, {pullRequest}, {task,pullRequest},
    {repositories:{'example/app':{task},'example/service':{pullRequest}}},
    {repositories:{'example/app':{pullRequest}},defaultRepository:'example/app'},
    {repositories:{'example/app':{task,pullRequest}}},
  ]
  for (const [index,policy] of cases.entries()) {
    write(join(state,'factory.json'),policy)
    const profile = JSON.parse(command(source,['export']))
    assert.deepEqual(profile.configuration['factory.json'],policy)
    const out = join(root,'policy-'+index+'.json')
    const candidate = join(root,'policy-'+index)
    write(out,profile)
    assert.equal(JSON.parse(command(dest,['preview',out])).activated,false)
    assert.equal(JSON.parse(command(dest,['stage',out,'--out',candidate])).activated,false)
    assert.deepEqual(parse(join(candidate,'factory.json.proposed')),policy)
    assert.equal(existsSync(join(dest,'.crew')),false)
  }
  const profile = exportProfile(source,framework)
  const malformed = [
    {}, {task:null}, {pullRequest:null}, {pullRequest:{}}, {pullRequest:{task:null}},
    {pullRequest:{task}}, {task:null,pullRequest}, {task,pullRequest:null},
    {task,pullRequest:{task:{...pullRequest.task,pullRequest:null}}},
    {task,pullRequest:{...pullRequest,extra:true}},
    {repositories:null}, {repositories:{}}, {repositories:{'example/app':null}},
    {repositories:{'example/app':{}}}, {repositories:{'example/app':{pullRequest:null}}},
    {repositories:{'example/app':{task:null,pullRequest}}},
    {repositories:{'example/app':{task,pullRequest:null}}},
    {repositories:{'example/app':{pullRequest:{task}}}},
    {repositories:{'example/app':{pullRequest}},task:null},
    {repositories:{'example/app':{pullRequest}},pullRequest:null},
    {repositories:{'example/app':{pullRequest}},defaultRepository:'example/missing'},
  ]
  for (const [index,policy] of malformed.entries()) {
    const input = structuredClone(profile)
    input.configuration['factory.json'] = policy
    assert.throws(()=>validateProfile(input,framework),/Factory declaration/,`case ${index}`)
    const candidate = join(root,'malformed-'+index)
    assert.throws(()=>stageProfile(dest,framework,input,candidate),/Factory declaration/,`case ${index}`)
    assert.equal(existsSync(candidate),false)
  }
  write(join(state,'factory.json'),{task,pullRequest:null})
  const rejected = spawnSync(process.execPath,[cli,'profile','export'],{cwd:source,encoding:'utf8'})
  assert.equal(rejected.status,1)
  assert.equal(rejected.stdout,'')
})

test('preview detects collision without showing or overwriting local values', t => {
  const {root,source,dest} = fixture(t)
  const profile = exportProfile(source,framework)
  mkdirSync(join(dest,'.crew'))
  write(join(dest,'.crew','config.json'),{name:'different',framework,private:'DO-NOT-PRINT'})
  const before = readFileSync(join(dest,'.crew','config.json'),'utf8')
  const result = previewProfile(dest,framework,profile)
  assert.equal(result.conflicts,true)
  assert.equal(result.changes.find(x => x.file === 'config.json').status,'conflict')
  assert.doesNotMatch(JSON.stringify(result),/DO-NOT-PRINT/)
  stageProfile(dest,framework,profile,join(root,'staging'))
  assert.equal(readFileSync(join(dest,'.crew','config.json'),'utf8'),before)
  assert.throws(()=>stageProfile(dest,framework,profile,join(root,'staging')),/new directory/)
  assert.throws(()=>stageProfile(dest,framework,profile,join(dest,'.crew','staging')),/outside .crew/)
})

test('malicious profiles, version mismatch, bad bindings, symlinks, credentials and path traversal fail before writes', t => {
  const {root,source,dest,state} = fixture(t)
  const profile = exportProfile(source,framework)
  const changed = edit => {const p=structuredClone(profile);edit(p);return p}
  const malformed = [
    changed(p=>p.version=2),
    changed(p=>p.framework='999.1.0'),
    changed(p=>p.configuration['unknown.json']={}),
    changed(p=>p.configuration['repositories.json']=null),
    changed(p=>p.configuration['repositories.json'].repositories[0].path='../escape'),
    changed(p=>p.configuration['repositories.json'].repositories[0].path='/tmp/private'),
    changed(p=>p.configuration['workflow.json'].flowPolicy.agentCommands=['bash run.sh']),
    changed(p=>p.configuration['config.json'].apiKey='not-a-real-key'),
    changed(p=>p.configuration['factory.json'].task.checks=[['npm','--token','secret-example']]),
    changed(p=>p.resources['agents/../escape.md']='bad'),
    changed(p=>p.resources['agents/Developer.md']='bad'),
    changed(p=>p.resources['skills/verify.md']='Bearer testonly-credential12345678'),
    changed(p=>p.resources['skills/verify.md']='Read /home/person/private'),
    changed(p=>p.omissions=['new arbitrary text']),
    changed(p=>p.configuration['flows.json'].build.steps[0].agent='bad/name'),
    changed(p=>p.configuration['factory.json'].task.checks='broken'),
  ]
  for (const input of malformed) {
    assert.throws(()=>validateProfile(input,framework))
    assert.throws(()=>stageProfile(dest,framework,input,join(root,'never-written')))
    assert.equal(existsSync(join(root,'never-written')),false)
  }
  assert.throws(()=>previewProfile(dest,framework,profile,{'other/repo':'other-checkout'}),/Unknown repository/)
  assert.throws(()=>previewProfile(dest,framework,profile,{'example/app':'../outside'}))
  symlinkSync(root,join(dest,'link'))
  assert.throws(()=>previewProfile(dest,framework,profile,{'example/app':'link'}),/real directory/)
  const outside = join(root,'secret-data')
  writeFileSync(outside,'DO-NOT-READ')
  symlinkSync(outside,join(state,'agents','fake.md'))
  assert.throws(()=>exportProfile(source,framework),/regular configuration file/)
  rmSync(join(state,'agents','fake.md'))
  writeFileSync(join(state,'skills','verify.md'),'Use --password not-a-real-password')
  assert.throws(()=>exportProfile(source,framework),/Recognizable secret/)
})

test('portable scanner rejects visible and encoded local path references at prose delimiters but keeps relative paths', t => {
  const {root,source,dest,state} = fixture(t)
  const profile = exportProfile(source,framework)
  const escaped = [
    'Run `/home/alice/private/tool`.',
    'Run ``/home/alice/private/tool``.',
    '```sh\n/home/alice/private/tool\n```',
    '- [/home/alice/private/tool](docs/help.md)',
    '[tool](/home/alice/private/tool)',
    '[tool]: </home/alice/private/tool>',
    'Use (/var/private/file), [/etc/passwd], {/opt/tool}.',
    'Use “/Users/alice/tool”, ‘/Users/alice/tool’, «/Users/alice/tool».',
    '<code>/home/alice/private/tool</code>',
    '<a href="/mnt/private/tool">tool</a>',
    'table|/home/alice/private/tool|next',
    'Use **/home/alice/private/tool**.',
    'Use _/home/alice/private/tool_.',
    'Run;~/private/tool',
    'Read `~alice/private/tool`',
    'Read `$HOME/private/tool`',
    'Read `${HOME}/private/tool`',
    'Read $env:USERPROFILE\\private\\tool',
    'Read %USERPROFILE%\\private\\tool',
    'Read `C:\\Users\\alice\\tool.ps1`',
    'Read [C:/Users/alice/tool.ps1]',
    'Read `\\\\server\\share\\tool`',
    'Read `\\Users\\alice\\tool`',
    'Read [share](//server/share/tool)',
    '[tool](file:///home/alice/tool)',
    '[tool](FILE:/home/alice/tool)',
    'Read &#47;home/alice/private/tool',
    'Read &grave;&sol;home/alice/private/tool&grave;',
    'Read `%2fhome%2falice%2fprivate%2ftool`',
    'Read &#x60;&#x2f;home/alice/private/tool&#x60;',
    'Read ／home/alice/private/tool',
    '[link](https://example.test/page?file=/home/alice/private/tool)',
    'Run gcc -I/home/alice/private',
    'Path `../outside`',
    'Path `src/../outside`',
    'Path `src\\..\\outside`',
    'Read `.env`',
    'Read [secrets](config/credentials.json)',
    'Read `src\\.env`',
    'Run `--token`',
    'Use `/` as cwd',
    'Use `~` as cwd',
    'Read `${env:USERPROFILE}\\private\\tool`',
    'Read &frasl;home/alice/private/tool',
    'Read %20%2fhome/alice/tool',
    'Read &amp;sol;home/alice/tool',
  ]
  const out = join(root,'invalid-path-profile.json')
  const resource = join(state,'skills','verify.md')
  for (const [index,text] of escaped.entries()) {
    const candidate = join(root,'path-candidate-'+index)
    const input = structuredClone(profile)
    input.resources['skills/verify.md'] = text
    assert.throws(()=>validateProfile(input,framework),/Recognizable secret or machine-specific path/,text)
    assert.throws(()=>stageProfile(dest,framework,input,candidate),/Recognizable secret or machine-specific path/,text)
    assert.equal(existsSync(candidate),false)
    // The export and CLI stage paths both use the same scanner; exercise
    // representative Markdown, Unicode/encoded, Windows and secret variants.
    if ([0,2,8,19,27,36].includes(index)) {
      writeFileSync(resource,text)
      const exported = spawnSync(process.execPath,[cli,'profile','export'],{cwd:source,encoding:'utf8'})
      assert.equal(exported.status,1,text)
      assert.equal(exported.stdout,'')
      write(out,input)
      const staged = spawnSync(process.execPath,[cli,'profile','stage',out,'--out',candidate],{cwd:dest,encoding:'utf8'})
      assert.equal(staged.status,1,text)
      assert.equal(staged.stdout,'')
      assert.equal(existsSync(candidate),false)
    }
  }
  const legitimate = [
    'Read `src/app.ts`, `./scripts/test.sh`, `.crew/agents/developer.md`.',
    '[See docs](docs/help.md), [website](https://example.test/docs/page).',
    '<code>src/app.ts</code> and <a href="docs/help.md">docs</a>',
    'Scope: **/*.js, src/**, **/src/**.',
    'Windows relative path: src\\app.ts',
    'Repository owner/repo and refs/heads/main.',
    'The operator chooses $PWD and relative directory ./src.',
  ]
  for (const text of legitimate) {
    const input = structuredClone(profile)
    input.resources['skills/verify.md'] = text
    assert.doesNotThrow(()=>validateProfile(input,framework),text)
  }
  writeFileSync(resource,legitimate.join('\n'))
  const exported = JSON.parse(command(source,['export']))
  assert.equal(exported.resources['skills/verify.md'],legitimate.join('\n'))
  for (const path of ['/home/alice/tool','../outside','C:/Users/alice','\\\\server\\share','~/private','%2fhome/alice','src/../outside']) {
    const candidate = join(root,'bad-binding')
    assert.throws(()=>stageProfile(dest,framework,profile,candidate,{'example/app':path}),path)
    assert.equal(existsSync(candidate),false)
  }
  write(out,exported)
  const binding = join(root,'bad-binding.json')
  write(binding,{'example/app':'/home/alice/tool'})
  const result = spawnSync(process.execPath,[cli,'profile','stage',out,'--out',join(root,'bad-binding'),'--bindings',binding],{cwd:dest,encoding:'utf8'})
  assert.equal(result.status,1)
  assert.equal(existsSync(join(root,'bad-binding')),false)
})

test('CLI refuses malformed profiles without creating output or emitting telemetry', t => {
  const {root,dest} = fixture(t)
  const input=join(root,'broken.json'), out=join(root,'candidate')
  write(input,{version:9})
  const result=spawnSync(process.execPath,[cli,'profile','stage',input,'--out',out],{cwd:dest,encoding:'utf8'})
  assert.equal(result.status,1)
  assert.match(result.stderr,/Incompatible/)
  assert.equal(existsSync(out),false)
  assert.deepEqual(readdirSync(dest),['other-checkout'])
})
