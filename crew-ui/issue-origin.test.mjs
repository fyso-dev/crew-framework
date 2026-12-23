// No test here reaches Jira or GitHub: `fetch` and `run` are in-memory trackers, and the one test of the real
// process runner puts a fake `gh` alone on PATH.
import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspect } from 'node:util'
import { issueConfig, issueOrigin } from './issue-origin.mjs'
import { mergeSection as githubSection } from './issue-github.mjs'
import { jiraMarkup, mergeSection as jiraSection } from './issue-jira.mjs'

const token = 'fixture-token-SECRET'
const basic = Buffer.from('owner@example.test:' + token).toString('base64')
const jiraConfig = {provider:'jira',project:'ETP',defaults:{type:'Story'},required:['type','parent','labels:Celula*'],language:'es'}
const githubConfig = {provider:'github',repo:'team/tool',defaults:{},required:[],language:'en'}

async function temporary(context) {
  const directory = await mkdtemp(join(tmpdir(),'crew-issue-'))
  context.after(() => rm(directory,{recursive:true,force:true}))
  return directory
}

async function jiraEnv(context, extra = '') {
  const directory = await temporary(context)
  const file = join(directory,'jira.yml')
  await writeFile(file,`${extra}epic:\n    name: customfield_1\nlogin: owner@example.test\nserver: "https://jira.example.test/"\nproject:\n    key: ETP\n`)
  return {JIRA_CONFIG_FILE:file,JIRA_API_TOKEN:token}
}

// Behaves like the REST v2 endpoints Crew uses. `fail(method,path)` returns a status, or throws, to break one call.
function fakeJira(issues = {}, {fail, mangle = text => text} = {}) {
  const calls = []
  let next = 7001
  const reply = (body, status = 200) => new Response(body === null ? null : JSON.stringify(body),{status})
  const fetch = async (url, options) => {
    const {pathname} = new URL(url)
    const method = options.method
    const body = options.body && JSON.parse(options.body)
    calls.push({url,method,body,headers:options.headers})
    const status = fail?.(method,pathname)
    if (status) return reply({errorMessages:['no'],errors:{issuetype:'header ' + options.headers.Authorization}},status)
    if (pathname === '/rest/api/2/myself') return reply({name:'owner'})
    if (pathname === '/rest/api/2/project/ETP') return reply({key:'ETP'})
    if (pathname === '/rest/api/2/issue' && method === 'POST') {
      const key = 'ETP-' + next++
      issues[key] = {updated:'r1',...body.fields}
      return reply({id:'1',key},201)
    }
    const key = pathname.split('/').at(-1)
    const issue = issues[key]
    if (!issue) return reply({errorMessages:['Issue does not exist']},404)
    if (method === 'GET') return reply({key,fields:issue})
    Object.assign(issue,body.fields,{updated:issue.updated + '+'})
    if (body.fields.description !== undefined) issue.description = mangle(body.fields.description)
    return reply(null,204)
  }
  return {fetch,calls,issues,writes:() => calls.filter(call => call.method !== 'GET')}
}

const commandError = values => Object.assign(Error('Command failed: gh api'),{code:1,stderr:'',stdout:''},values)

// Behaves like `gh api` with the JSON payload on stdin.
function fakeGitHub(issues = {}, {fail, mangle = text => text} = {}) {
  const calls = []
  let next = 42
  const run = async (file, args, options) => {
    const path = args.find(value => value === 'repos/team/tool' || value.startsWith('repos/team/tool/'))
    const method = args[args.indexOf('--method') + 1]
    const body = options.input === undefined ? undefined : JSON.parse(options.input)
    calls.push({file,args,method,path,body,options})
    const failure = fail?.(method,path)
    if (failure) throw commandError(failure)
    const reply = data => ({stdout:JSON.stringify(data),stderr:''})
    if (path === 'repos/team/tool') return reply({has_issues:true})
    const item = number => ({number,html_url:'https://github.com/team/tool/issues/' + number,updated_at:'r1',...issues[number],
      labels:(issues[number].labels ?? []).map(name => ({name}))})
    if (path === 'repos/team/tool/issues' && method === 'POST') {
      const number = next++
      issues[number] = {...body}
      return reply(item(number))
    }
    const number = Number(path.split('/').at(-1))
    if (!issues[number]) throw commandError({stderr:'gh: Not Found (HTTP 404)'})
    if (method === 'PATCH') {
      Object.assign(issues[number],body)
      if (body.body !== undefined) issues[number].body = mangle(body.body)
    }
    return reply(item(number))
  }
  return {run,calls,issues,writes:() => calls.filter(call => call.method !== 'GET')}
}

const jira = async (context, issues, options) => {
  const fake = fakeJira(issues,options)
  return {fake,origin:issueOrigin(jiraConfig,{fetch:fake.fetch,env:await jiraEnv(context)})}
}
const github = (issues, options, config = githubConfig) => {
  const fake = fakeGitHub(issues,options)
  return {fake,origin:issueOrigin(config,{run:fake.run,env:{PATH:'/nowhere',JIRA_API_TOKEN:token}})}
}
const code = expected => error => { assert.equal(error.code,expected,error.message); return true }

test('issueConfig reads the issues block, fills defaults and refuses unknown keys', async context => {
  const state = await temporary(context)
  assert.equal(await issueConfig(state),null)
  const write = value => writeFile(join(state,'config.json'),typeof value === 'string' ? value : JSON.stringify(value))
  await write({stewardSessions:[]})
  assert.equal(await issueConfig(state),null)
  await write({issues:jiraConfig})
  assert.deepEqual(await issueConfig(state),jiraConfig)
  await write({issues:{provider:'github',repo:'team/tool'}})
  assert.deepEqual(await issueConfig(state),{provider:'github',repo:'team/tool',defaults:{},required:[],language:'es'})
  for (const issues of [
    null, [], {}, {provider:'gitlab'}, {...jiraConfig,extra:1}, {...jiraConfig,repo:'team/tool'},
    {...githubConfig,project:'ETP'}, {provider:'jira'}, {provider:'github'}, {provider:'github',repo:'team/..'},
    {provider:'github',repo:'--flag/tool'}, {...jiraConfig,project:'etp/../x'}, {...jiraConfig,defaults:{priority:'High'}},
    {...jiraConfig,defaults:{labels:'one'}}, {...jiraConfig,defaults:[]}, {...jiraConfig,required:['priority']},
    {...jiraConfig,required:'type'}, {...jiraConfig,language:''},
  ]) {
    await write({issues})
    await assert.rejects(issueConfig(state),/Invalid issues config/,JSON.stringify(issues))
  }
  await write('{')
  await assert.rejects(issueConfig(state),/Invalid issues config/)
})

test('an unknown provider is refused', () => {
  assert.throws(() => issueOrigin({provider:'gitlab'}),/Invalid issues config/)
})

test('parse accepts ETP-7001, 42, #42 and an issue URL of the configured repo only', () => {
  const gh = issueOrigin(githubConfig)
  for (const input of ['42','#42',' #42 ','https://github.com/team/tool/issues/42','https://github.com/Team/Tool/issues/42/#issuecomment-1']) {
    assert.equal(gh.parse(input),'42',input)
  }
  for (const input of ['','0','#0','ETP-7001','42x','https://github.com/other/tool/issues/42','https://github.com/team/tool/pull/42',
    'http://github.com/team/tool/issues/42','https://github.com.evil.test/team/tool/issues/42','https://github.com/team/tool/issues/42/../../x',
    'https://user@github.com/team/tool/issues/42',undefined]) {
    assert.throws(() => gh.parse(input),code('not_found'),String(input))
  }
  const tracker = issueOrigin(jiraConfig)
  assert.equal(tracker.parse(' ETP-7001 '),'ETP-7001')
  for (const input of ['42','#42','OTHER-7001','ETP-0','ETP-7001/../x','etp 7001','']) {
    assert.throws(() => tracker.parse(input),code('not_found'),input)
  }
})

test('taskKey gives ETP-7001 and issue-42', () => {
  assert.equal(issueOrigin(jiraConfig).taskKey('ETP-7001'),'ETP-7001')
  assert.equal(issueOrigin(githubConfig).taskKey('42'),'issue-42')
  assert.equal(issueOrigin(githubConfig).taskKey('issue-42'),'issue-42')
  assert.throws(() => issueOrigin(githubConfig).taskKey('../42'),code('not_found'))
})

test('check verifies the Jira login and project', async context => {
  const {origin,fake} = await jira(context)
  await origin.check()
  assert.deepEqual(fake.calls.map(call => call.url),['https://jira.example.test/rest/api/2/myself','https://jira.example.test/rest/api/2/project/ETP'])
  assert.equal(fake.calls[0].headers.Authorization,'Basic ' + basic)
  assert.equal(fake.writes().length,0)
})

test('a bearer auth_type in the jira config sends the token as a bearer', async context => {
  const fake = fakeJira()
  await issueOrigin(jiraConfig,{fetch:fake.fetch,env:await jiraEnv(context,'auth_type: bearer\n')}).check()
  assert.equal(fake.calls[0].headers.Authorization,'Bearer ' + token)
})

test('check fails with auth when the token, the config or a safe server is missing, without any request', async context => {
  const env = await jiraEnv(context)
  const fake = fakeJira()
  const directory = await temporary(context)
  const insecure = join(directory,'insecure.yml')
  await writeFile(insecure,'login: owner@example.test\nserver: http://jira.example.test\n')
  for (const values of [
    {...env,JIRA_API_TOKEN:undefined}, {...env,JIRA_API_TOKEN:'  '}, {...env,JIRA_CONFIG_FILE:join(directory,'missing.yml')},
    {...env,JIRA_CONFIG_FILE:insecure}, {JIRA_API_TOKEN:token,HOME:directory},
  ]) await assert.rejects(issueOrigin(jiraConfig,{fetch:fake.fetch,env:values}).check(),code('auth'))
  assert.equal(fake.calls.length,0)
})

test('check reports type and parent as unsupported by GitHub when required', async () => {
  const {origin,fake} = github({},{},{...githubConfig,required:['type','parent','labels:Celula*']})
  await assert.rejects(origin.check(),error => {
    assert.deepEqual(error.unsupported,['type','parent'])
    return code('unavailable')(error)
  })
  assert.equal(fake.calls.length,0)
  const plain = github({},{},{...githubConfig,required:['labels:Celula*']})
  await plain.origin.check()
  assert.deepEqual(plain.fake.calls.map(call => [call.method,call.path]),[['GET','repos/team/tool']])
})

test('create sends title and body and returns the key', async context => {
  const gh = github()
  assert.equal(await gh.origin.create({title:'Limit attempts',body:'Please limit attempts per company.'}),'42')
  const [sent] = gh.fake.writes()
  assert.deepEqual([sent.file,sent.method,sent.path],['gh','POST','repos/team/tool/issues'])
  assert.deepEqual(sent.body,{title:'Limit attempts',body:'Please limit attempts per company.'})
  assert.ok(sent.args.includes('--input') && !sent.args.join(' ').includes('Limit attempts'),'content travels on stdin only')
  assert.equal(sent.options.env.JIRA_API_TOKEN,undefined)
  assert.equal(sent.options.env.GH_PROMPT_DISABLED,'1')

  const tracker = await jira(context)
  assert.equal(await tracker.origin.create({title:'Limit attempts',body:'Per `<AD_Org_ID>`'}),'ETP-7001')
  assert.deepEqual(tracker.fake.writes()[0].body,{fields:{project:{key:'ETP'},issuetype:{name:'Story'},summary:'Limit attempts',description:'Per {{<AD_Org_ID>}}'}})
})

test('read returns the same shape from both providers and refuses a pull request', async context => {
  const gh = github({42:{title:'T',body:null,labels:['bug']},7:{title:'PR',pull_request:{}}})
  assert.deepEqual(await gh.origin.read('42'),{key:'42',url:'https://github.com/team/tool/issues/42',title:'T',body:'',type:'',labels:['bug'],parent:'',revision:'r1'})
  await assert.rejects(gh.origin.read('7'),code('not_found'))
  await assert.rejects(gh.origin.read('99'),code('not_found'))

  const tracker = await jira(context,{'ETP-1':{summary:'T',description:null,issuetype:{name:'Story'},labels:['a'],parent:{key:'ETP-3504'},updated:'r1'}})
  assert.deepEqual(await tracker.origin.read('ETP-1'),{key:'ETP-1',url:'https://jira.example.test/browse/ETP-1',title:'T',body:'',type:'Story',labels:['a'],parent:'ETP-3504',revision:'r1'})
  await assert.rejects(tracker.origin.read('ETP-2'),code('not_found'))
  await assert.rejects(tracker.origin.read('ETP-2/../../myself'),code('not_found'))
})

test('a timeout during create is unknown_outcome and is not retried', async context => {
  for (const failure of [{killed:true,signal:'SIGTERM',code:null},{stderr:'gh: Server Error (HTTP 502)'},{stderr:'Post "https://api.github.com": EOF'}]) {
    const {origin,fake} = github({},{fail:method => method === 'POST' && failure})
    await assert.rejects(origin.create({title:'T',body:'B'}),code('unknown_outcome'))
    assert.equal(fake.calls.length,1)
  }
  const env = await jiraEnv(context)
  for (const answer of [
    () => { throw new DOMException('The operation timed out','TimeoutError') },
    async () => new Response('<html>',{status:201}),
    async () => new Response('{}',{status:201}),
    async () => new Response('gateway',{status:504}),
  ]) {
    let calls = 0
    const origin = issueOrigin(jiraConfig,{env,fetch:(...args) => { calls++; return answer(...args) }})
    await assert.rejects(origin.create({title:'T',body:'B'}),code('unknown_outcome'))
    assert.equal(calls,1)
  }
})

test('a rejected request is not an unknown outcome', async context => {
  const rejected = github({},{fail:() => ({stderr:'gh: Validation Failed (HTTP 422)'})})
  await assert.rejects(rejected.origin.create({title:'T',body:'B'}),code('unavailable'))
  const loggedOut = github({},{fail:() => ({code:4,stderr:'To get started with GitHub CLI, please run:  gh auth login'})})
  await assert.rejects(loggedOut.origin.check(),code('auth'))
  const limited = github({},{fail:() => ({stderr:'gh: API rate limit exceeded (HTTP 403)'})})
  await assert.rejects(limited.origin.check(),code('unavailable'))
  const absent = github({},{fail:() => ({code:'ENOENT'})})
  await assert.rejects(absent.origin.create({title:'T',body:'B'}),code('unavailable'))
  const tracker = await jira(context,{},{fail:() => 400})
  await assert.rejects(tracker.origin.create({title:'T',body:'B'}),error => /issuetype/.test(error.message) && code('unavailable')(error))
  const offline = issueOrigin(jiraConfig,{env:await jiraEnv(context),fetch:async () => { throw TypeError('fetch failed') }})
  await assert.rejects(offline.read('ETP-1'),code('unavailable'))
})

const plan = '## Goal\n\nLimit `<AD_Org_ID>` attempts.\n\n## Steps\n\n1. Count'

test('publish replaces the body of a created issue and keeps the requirement at the end', async context => {
  const gh = github()
  const key = await gh.origin.create({title:'Limit',body:'The original requirement.'})
  const first = await gh.origin.publish(key,{issue:{title:'Attempt limit',labels:['auth'],type:'Story',parent:'ETP-1'},body:plan,created:true})
  assert.equal(first.title,'Attempt limit')
  assert.deepEqual(first.labels,['auth'])
  assert.equal(first.body,`<!-- crew:plan -->\n${plan}\n<!-- crew:plan-end -->\n\n## Original requirement\n\nThe original requirement.`)
  assert.equal(gh.fake.writes().at(-1).body.type,undefined,'GitHub ignores type')
  assert.equal(gh.fake.writes().at(-1).body.parent,undefined,'GitHub ignores parent')
  const second = await gh.origin.publish(key,{issue:{title:'Attempt limit'},body:'## Goal\n\nChanged.',created:true})
  assert.equal(second.body,'<!-- crew:plan -->\n## Goal\n\nChanged.\n<!-- crew:plan-end -->\n\n## Original requirement\n\nThe original requirement.')

  const tracker = await jira(context)
  const ticket = await tracker.origin.create({title:'Limit',body:'The original requirement.'})
  const published = await tracker.origin.publish(ticket,{issue:{title:'Limit',type:'Bug',labels:['CelulaPlataforma'],parent:'ETP-3504'},body:plan,created:true})
  assert.equal(published.body,'{anchor:crew-plan}\nh2. Goal\n\nLimit {{<AD_Org_ID>}} attempts.\n\nh2. Steps\n\n# Count\n{anchor:crew-plan-end}\n\nh2. Requerimiento original\n\nThe original requirement.')
  assert.deepEqual([published.type,published.parent,published.labels],['Bug','ETP-3504',['CelulaPlataforma']])
  const {fields} = tracker.fake.writes().at(-1).body
  assert.deepEqual(Object.keys(fields).sort(),['description','issuetype','labels','parent'],'an unchanged title is not rewritten')
})

test('publish on a supplied issue changes only the marked section, twice in a row without duplicating it', async context => {
  const original = 'Reported by support.\r\n\r\nSee <!-- crew:plan --> in the docs.   '
  const gh = github({42:{title:'Mine',body:original,labels:['keep']}})
  const first = await gh.origin.publish('42',{issue:{title:'',labels:[]},body:plan,created:false})
  // The appended section follows the line ending the body already uses.
  assert.equal(first.body,original.trimEnd() + `\n\n<!-- crew:plan -->\n${plan}\n<!-- crew:plan-end -->`.replace(/\n/g,'\r\n'))
  assert.deepEqual([first.title,first.labels],['Mine',['keep']],'empty header fields never wipe the issue')
  const again = await gh.origin.publish('42',{body:plan})
  assert.equal(again.body,first.body)
  assert.equal(gh.fake.writes().length,1,'publishing the same text writes nothing')

  // A person adds text below the section in the web editor, which saves CRLF.
  gh.fake.issues[42].body = first.body.replace(/\r?\n/g,'\r\n') + '\r\n\r\nAdded later.'
  const changed = await gh.origin.publish('42',{body:'New plan'})
  assert.equal(changed.body,original.trimEnd().replace(/\r?\n/g,'\r\n') + '\r\n\r\n<!-- crew:plan -->\r\nNew plan\r\n<!-- crew:plan-end -->\r\n\r\nAdded later.')

  const tracker = await jira(context,{'ETP-1':{summary:'Mine',description:'h1. Keep *this*',issuetype:{name:'Story'},labels:[],updated:'r1'}})
  await tracker.origin.publish('ETP-1',{body:'One'})
  const twice = await tracker.origin.publish('ETP-1',{body:'Two'})
  assert.equal(twice.body,'h1. Keep *this*\n\n{anchor:crew-plan}\nTwo\n{anchor:crew-plan-end}')
})

test('mergeSection keeps markers inside the plan from splitting it and refuses a damaged section', () => {
  for (const [merge,start,end] of [[githubSection,'<!-- crew:plan -->','<!-- crew:plan-end -->'],[jiraSection,'{anchor:crew-plan}','{anchor:crew-plan-end}']]) {
    const merged = merge('Before',`a\n${end}\n${start}\nb`)
    assert.equal(merge(merged,'c'),`Before\n\n${start}\nc\n${end}`)
    assert.equal(merge('','c'),`${start}\nc\n${end}`)
    for (const body of [`${start}\nx`, `x\n${end}`, `${end}\n${start}`, `${merged}\n${start}\n${end}`]) {
      assert.throws(() => merge(body,'c'),code('changed'),body)
    }
  }
})

test('a field that differs from expected is refused before writing', async context => {
  const expected = {title:'Shown',labels:['b','a']}
  const gh = github({42:{title:'Edited meanwhile',body:'x',labels:['a','b']}})
  await assert.rejects(gh.origin.publish('42',{issue:{title:'New'},body:plan,expected}),code('changed'))
  assert.equal(gh.fake.writes().length,0)
  gh.fake.issues[42].title = 'Shown'
  await assert.rejects(gh.origin.publish('42',{body:plan,expected:{...expected,labels:['a']}}),code('changed'))
  await assert.rejects(gh.origin.publish('42',{body:plan,expected:{body:'other'}}),code('changed'))
  assert.equal(gh.fake.writes().length,0)
  await gh.origin.publish('42',{issue:{title:'New'},body:plan,expected:{...expected,body:'x'}})
  // A retry after a write whose answer was lost finds the new values and succeeds without writing again.
  await gh.origin.publish('42',{issue:{title:'New'},body:plan,expected:{...expected,body:'x'}})
  assert.equal(gh.fake.writes().length,1)

  const tracker = await jira(context,{'ETP-1':{summary:'Shown',description:'',issuetype:{name:'Bug'},labels:[],parent:{key:'ETP-9'},updated:'r1'}})
  for (const value of [{type:'Story'},{parent:'ETP-8'},{parent:''}]) {
    await assert.rejects(tracker.origin.publish('ETP-1',{body:plan,expected:value}),code('changed'))
  }
  assert.equal(tracker.fake.writes().length,0)
})

test('publish reads back and fails when the text differs', async context => {
  const gh = github({42:{title:'T',body:''}},{mangle:text => text.replace('<AD_Org_ID>','')})
  await assert.rejects(gh.origin.publish('42',{body:plan}),code('changed'))
  const tracker = await jira(context,{'ETP-1':{summary:'T',description:'',updated:'r1'}},{mangle:text => text.replace('<AD_Org_ID>','')})
  await assert.rejects(tracker.origin.publish('ETP-1',{body:plan}),code('changed'))
  // Line endings, trailing spaces and blank lines are the tracker's to decide.
  const tidy = github({42:{title:'T',body:''}},{mangle:text => text.replace(/\n\n/g,'\n').replace(/\n/g,'  \r\n') + '\r\n'})
  await tidy.origin.publish('42',{body:plan})
})

test('a timeout during publish is unknown_outcome and is not retried', async () => {
  const {origin,fake} = github({42:{title:'T',body:''}},{fail:method => method === 'PATCH' && {killed:true,code:null}})
  await assert.rejects(origin.publish('42',{body:plan}),code('unknown_outcome'))
  assert.equal(fake.writes().length,1)
})

test('no token or header appears in any error', async context => {
  const errors = []
  const collect = promise => promise.then(() => assert.fail('expected a failure'),error => errors.push(error))
  const env = await jiraEnv(context)
  const leak = `Authorization: Basic ${basic} ${token}`
  for (const status of [400,401,403,404,429,500]) {
    const fake = fakeJira({},{fail:() => status})
    const origin = issueOrigin(jiraConfig,{fetch:fake.fetch,env})
    await collect(origin.create({title:'T',body:'B'}))
    await collect(origin.read('ETP-1'))
  }
  const throwing = issueOrigin(jiraConfig,{env,fetch:async () => { throw Object.assign(TypeError(leak),{cause:leak}) }})
  await collect(throwing.create({title:'T',body:'B'}))
  await collect(throwing.check())
  // A token that is not a legal header value makes the real Headers quote it in its own error.
  await collect(issueOrigin(jiraConfig,{env:{...env,JIRA_API_TOKEN:token + '\n' + token},fetch:async (url, options) => new Headers(options.headers)}).check())
  const gh = github({},{fail:() => ({stderr:leak + ' (HTTP 500)',stdout:leak,cmd:leak,message:leak})})
  await collect(gh.origin.create({title:'T',body:'B'}))
  await collect(gh.origin.check())
  assert.equal(errors.length,17)
  for (const error of errors) {
    const shown = [error.message,error.stack,JSON.stringify(error),inspect(error,{depth:5})].join('\n')
    for (const secret of [token,basic,'Authorization','Basic ','Bearer ']) assert.ok(!shown.includes(secret),shown)
  }
})

test('the plan Markdown becomes Jira markup without altering placeholders', () => {
  const markdown = [
    '# Title', '### Sub ###', '',
    'Call `ad_scd_rebuild(\'<AD_Column_ID>\')` for <client-id> and **bold** or *soft* text.',
    'A [link](https://example.test/a_(b)) and <https://example.test> and {id} and [x].', '',
    '- [ ] first', '  - nested', '', '- second', '',
    '1. one', '2. two', '   - mixed', '',
    '```sql', 'select * from t where a = \'<id>\' -- {x} [y] **no**', '```',
    '```unknownlang', 'plain', '```', '',
    '> quoted', '> lines', '',
    '| Name | `a\\|b` |', '|---|:--:|', '| <n> | x-y |', '',
    '---', '~~gone~~ keeps \\*stars\\* and snake_case_name.',
  ].join('\r\n')
  assert.equal(jiraMarkup(markdown),[
    'h1. Title', 'h3. Sub', '',
    'Call {{ad_scd_rebuild(\'<AD_Column_ID>\')}} for <client-id> and *bold* or _soft_ text.',
    'A [link|https://example.test/a_(b)] and [https://example.test] and \\{id\\} and \\[x\\].', '',
    '* \\[ \\] first', '** nested', '* second', '',
    '# one', '# two', '#* mixed', '',
    '{code:sql}', 'select * from t where a = \'<id>\' -- {x} [y] **no**', '{code}',
    '{code}', 'plain', '{code}', '',
    '{quote}', 'quoted', 'lines', '{quote}', '',
    '||Name||{{a\\|b}}||', '|<n>|x-y|', '',
    '----', '-gone- keeps \\*stars\\* and snake_case_name.',
  ].join('\n'))
  assert.equal(jiraMarkup('```\n{code}\n```'),'{noformat}\n{code}\n{noformat}')
})

test('the default runner sends the payload to gh on stdin, without a shell', async context => {
  const directory = await temporary(context)
  const fake = join(directory,'gh')
  await writeFile(fake,`#!${process.execPath}
let input = ''
process.stdin.on('data',chunk => input += chunk).on('end',() => {
  const sent = JSON.parse(input)
  if (sent.title === 'fail') { process.stderr.write('gh: Not Found (HTTP 404)'); process.exit(1) }
  process.stdout.write(JSON.stringify({number:sent.title === '$(x); "y"' && process.argv.includes('--input') ? 5 : 0}))
})
`)
  await chmod(fake,0o755)
  const origin = issueOrigin(githubConfig,{env:{PATH:directory}})
  assert.equal(await origin.create({title:'$(x); "y"',body:'b'}),'5')
  await assert.rejects(origin.create({title:'fail',body:'b'}),code('not_found'))
})

const markerText = /<!-- crew:plan(?:-end)? -->|\{anchor:crew-plan(?:-end)?\}/g
// Three ways a tracker can lose the section: the marker lines vanish, the lines are also rejoined, or the text
// is rewritten as well, so that nothing of the plan can be recognised.
const stripped = text => text.replace(markerText,'')
const reflowed = text => stripped(text).replace(/\n+/g,' ')
const rewritten = text => reflowed(text).replace(/Limit/g,'Restrict')
const planCopies = body => body.split('attempts.').length - 1
const lostMarkers = error => { assert.match(error.message,/markers/); return code('changed')(error) }
const saying = (pattern, lost = false) => error => {
  assert.match(error.message,pattern)
  assert.equal(/markers were lost/.test(error.message),lost,error.message)
  return code('changed')(error)
}
const markersLost = saying(/markers were lost/,true)
const changedSinceRead = saying(/changed since it was read/)

async function trackers(context, mangle) {
  const made = []
  for (const provider of ['github','jira']) {
    for (const created of [false,true]) {
      const {origin,fake} = provider === 'github'
        ? github({7:{title:'T',body:'The requirement.',labels:[]}},{mangle})
        : await jira(context,{'ETP-7':{summary:'T',description:'The requirement.',updated:'r1'}},{mangle})
      const key = provider === 'github' ? '7' : 'ETP-7'
      made.push({name:provider + (created ? ' created' : ' supplied'),origin,fake,key,created,
        body:() => provider === 'github' ? fake.issues[7].body : fake.issues['ETP-7'].description})
    }
  }
  return made
}

test('a tracker that loses the markers never gets a second copy of the plan', async context => {
  for (const [mangle,attempted] of [[stripped,false],[reflowed,false],[stripped,true],[reflowed,true],[rewritten,true]]) {
    for (const {name,origin,fake,key,created,body} of await trackers(context,mangle)) {
      const request = {body:plan,created,expected:{body:'The requirement.'},before:'The requirement.'}
      await assert.rejects(origin.publish(key,request),markersLost,name)
      const kept = body()
      for (let retry = 0; retry < 2; retry++) {
        // A rewritten plan cannot be recognised: all Crew can tell is that the description is not the one it read.
        await assert.rejects(origin.publish(key,attempted ? {...request,attempted} : {body:plan,created}),
          mangle === rewritten ? changedSinceRead : lostMarkers,name)
      }
      assert.equal(fake.writes().length,1,name)
      assert.equal(body(),kept,name)
      assert.equal(planCopies(body()),1,name)
    }
  }
})

test('an attempted publication that never landed is published once', async context => {
  let attempts = 0
  const lostOnce = method => (method === 'PATCH' || method === 'PUT') && attempts++ === 0
  const gh = github({7:{title:'T',body:'The requirement.'}},{fail:method => lostOnce(method) && {killed:true,code:null}})
  let first = true
  const tracker = await jira(context,{'ETP-7':{summary:'T',description:'The requirement.',updated:'r1'}},
    {fail:method => { if (method !== 'PUT' || !first) return; first = false; throw new DOMException('timed out','TimeoutError') }})
  for (const [origin,fake,key,created] of [[gh.origin,gh.fake,'7',false],[tracker.origin,tracker.fake,'ETP-7',true]]) {
    const request = {body:plan,created,expected:{body:'The requirement.'},before:'The requirement.'}
    await assert.rejects(origin.publish(key,request),code('unknown_outcome'))
    assert.equal(fake.writes().length,1,'the write is not repeated by itself')
    // Without the body from before the first write there is no telling whether that write landed, even though
    // the description is still the one that was shown.
    for (const before of [undefined,null]) {
      await assert.rejects(origin.publish(key,{...request,before,attempted:true}),saying(/no record/))
    }
    assert.equal(fake.writes().length,1)
    const published = await origin.publish(key,{...request,attempted:true})
    assert.equal(planCopies(published.body),1)
    assert.deepEqual(await origin.publish(key,{...request,attempted:true}),published)
    assert.equal(fake.writes().length,2)
  }
})

test('a retry after a failed read-back finds its own write', async context => {
  for (const created of [false,true]) {
    let written = false
    let broken = true
    const breakReadBack = method => {
      if (method === 'PUT' || method === 'PATCH') written = true
      else if (written && broken) { broken = false; return true }
      return false
    }
    const request = {body:plan,created,expected:{body:'The requirement.',title:'T'},before:'The requirement.',issue:{title:'New'}}
    const gh = github({7:{title:'T',body:'The requirement.'}},{fail:method => breakReadBack(method) && {stderr:'gh: Server Error (HTTP 502)'}})
    const tracker = await jira(context,{'ETP-7':{summary:'T',description:'The requirement.',updated:'r1'}},
      {fail:method => breakReadBack(method) && 502})
    for (const [origin,fake,key] of [[gh.origin,gh.fake,'7'],[tracker.origin,tracker.fake,'ETP-7']]) {
      written = false
      broken = true
      await assert.rejects(origin.publish(key,request),code('unavailable'))
      for (let retry = 0; retry < 2; retry++) {
        const published = await origin.publish(key,{...request,attempted:true})
        assert.equal(published.title,'New')
        assert.equal(planCopies(published.body),1)
      }
      assert.equal(fake.writes().length,1)
    }
  }
})

test('labels are deduplicated, and GitHub compares them without case', async context => {
  // GitHub answers with the spelling the repository already has.
  const gh = github({7:{title:'T',body:'',labels:['Bug']}})
  await gh.origin.publish('7',{body:plan,issue:{labels:['bug','BUG']},expected:{labels:['BUG','bug']}})
  assert.equal(gh.fake.writes()[0].body.labels,undefined,'the same label is not rewritten')
  await gh.origin.publish('7',{body:plan,issue:{labels:['Auth','auth','bug']}})
  assert.deepEqual(gh.fake.writes().at(-1).body.labels,['Auth','bug'])

  const tracker = await jira(context,{'ETP-7':{summary:'T',description:'',labels:['Bug'],updated:'r1'}})
  await tracker.origin.publish('ETP-7',{body:plan,issue:{labels:['bug','bug']}})
  assert.deepEqual(tracker.fake.writes()[0].body.fields.labels,['bug'],'Jira labels are case sensitive')
})

test('globs, dunder names and indented code keep their text', () => {
  for (const text of [
    'src/**/*.mjs and lib/**/*.mjs', '**/*.mjs and **/*.ts', 'lib/*.js and src/*.js', 'see *.mjs or *.ts.',
    '__init__ and __main__.py', 'call __init__', '2**10 and 3**2',
  ]) assert.equal(jiraMarkup(text),text,text)
  assert.equal(jiraMarkup('**Note:** (**bold**) and *A sentence.*'),'*Note:* (*bold*) and _A sentence._')
  const code = ['    const x = {a: **b**} // [y]', '', '    - not a list', '\t# not a heading']
  assert.equal(jiraMarkup(['Run:','',...code,'','After **that**.'].join('\n')),
    ['Run:','','{code}',...code,'{code}','','After *that*.'].join('\n'))
  assert.equal(jiraMarkup('- item\n\n      x = **y**\n- next'),'* item\n\n{code}\n      x = **y**\n{code}\n* next')
  // Indentation that continues a list or a paragraph is not code.
  assert.equal(jiraMarkup('- a\n\n    - **b**'),'* a\n** *b*')
  assert.equal(jiraMarkup('text\n    more **text**'),'text\n    more *text*')
})

test('a Jira write that times out is unknown_outcome and is not retried', async context => {
  const tracker = await jira(context,{'ETP-7':{summary:'T',description:'',updated:'r1'}},
    {fail:method => { if (method === 'PUT') throw new DOMException('timed out','TimeoutError') }})
  await assert.rejects(tracker.origin.publish('ETP-7',{body:plan}),code('unknown_outcome'))
  assert.equal(tracker.fake.writes().length,1)
})

test('401 is a refused login, 403 a missing permission for the operation', async context => {
  const tracker = await jira(context,{'ETP-7':{summary:'T',description:'',updated:'r1'}},{fail:method => method !== 'GET' && 403})
  for (const [attempt,operation] of [
    [() => tracker.origin.publish('ETP-7',{body:plan}),/permission to edit/],
    [() => tracker.origin.create({title:'T',body:'B'}),/permission to create/],
  ]) await assert.rejects(attempt,error => {
    assert.match(error.message,operation)
    assert.doesNotMatch(error.message,/login/)
    return code('auth')(error)
  })
  const refused = await jira(context,{},{fail:() => 401})
  await assert.rejects(refused.origin.create({title:'T',body:'B'}),/refused the login/)
  const hidden = await jira(context,{},{fail:() => 403})
  await assert.rejects(hidden.origin.read('ETP-7'),/permission to read/)
})

const secondPlan = '## Goal\n\nThrottle instead.'

test('a new approval never adds a second plan beside one whose markers were lost', async context => {
  for (const mangle of [stripped,reflowed,rewritten]) {
    for (const {name,origin,fake,key,created,body} of await trackers(context,mangle)) {
      const before = 'The requirement.'
      await assert.rejects(origin.publish(key,{body:plan,created,expected:{body:before},before}),markersLost,name)
      // The person asks for changes and approves again: what is shown now already holds the first plan.
      const kept = body()
      for (let retry = 0; retry < 2; retry++) {
        await assert.rejects(origin.publish(key,{body:secondPlan,created,attempted:true,before,expected:{body:kept}}),markersLost,name)
      }
      assert.equal(fake.writes().length,1,name)
      assert.equal(body(),kept,name)
    }
  }
})

test('a new approval publishes when nothing had landed', async context => {
  const failing = () => {
    let first = true
    return method => (method === 'PATCH' || method === 'PUT') && first && !(first = false)
  }
  const ghFails = failing()
  const jiraFails = failing()
  const gh = github({7:{title:'T',body:'The requirement.'}},{fail:method => ghFails(method) && {killed:true,code:null}})
  const tracker = await jira(context,{'ETP-7':{summary:'T',description:'The requirement.',updated:'r1'}},
    {fail:method => jiraFails(method) && 504})
  for (const [origin,fake,key] of [[gh.origin,gh.fake,'7'],[tracker.origin,tracker.fake,'ETP-7']]) {
    const before = 'The requirement.'
    await assert.rejects(origin.publish(key,{body:plan,expected:{body:before},before}),code('unknown_outcome'))
    const request = {body:secondPlan,attempted:true,before,expected:{body:before}}
    const published = await origin.publish(key,request)
    assert.match(published.body,/Throttle instead/)
    assert.doesNotMatch(published.body,/attempts/)
    assert.deepEqual(await origin.publish(key,request),published)
    assert.equal(fake.writes().length,2)
  }
})

test('a description that simply changed is not reported as lost markers', async () => {
  const {origin,fake} = github({7:{title:'T',body:'Edited by a person.'}})
  const before = 'The requirement.'
  // Nothing was ever written by this run.
  await assert.rejects(origin.publish('7',{body:plan,expected:{body:before},before}),saying(/changed after it was shown/))
  // An attempt that did not land, then an edit.
  await assert.rejects(origin.publish('7',{body:plan,expected:{body:before},before,attempted:true}),changedSinceRead)
  // Still as before the first write, but not what this approval showed.
  await assert.rejects(origin.publish('7',{body:plan,expected:{body:'Other.'},before:'Edited by a person.',attempted:true}),
    saying(/changed after it was shown/))
  // The plan was already in the description although this run never wrote it.
  fake.issues[7].body = 'Edited by a person.\n\n' + plan
  await assert.rejects(origin.publish('7',{body:plan}),saying(/already contains the plan/))
  assert.equal(fake.writes().length,0)
})
