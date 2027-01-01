import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {runInNewContext} from 'node:vm'
import {promisify} from 'node:util'
import {readFactoryConfiguration} from './factory-configuration.mjs'
import {factoryPolicy} from './factory-target.mjs'
import {taskPolicy} from '../factory/src/inbox.js'
import {startGlobalUi} from './server.mjs'
import {dashboardSource} from './dashboard-source.mjs'

const exec = promisify(execFile)
const secret = 'SECRET_SENTINEL_NEVER_PUBLISH'
async function fixture(t,configured = true) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-factory-configuration-')))
  const state = join(workspace,'.crew')
  await mkdir(join(state,'agents'),{recursive:true})
  t.after(() => rm(workspace,{recursive:true,force:true}))
  const write = (name,data) => writeFile(join(state,name),JSON.stringify(data))
  if (configured) {
    const git = (...args) => exec('git',args,{cwd:workspace})
    await git('init','-b','main')
    await git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','Fixture')
    await git('remote','add','origin','https://user:'+secret+'@github.com/example/project.git')
    await write('config.json',{name:'Demo project',token:secret})
    await write('repositories.json',{repositories:[{repo:'example/service',path:'services/api',base:'main',requireCurrentBase:false}]})
    await write('factory.json',{task:{scope:{allow:['src/**'],protected:['test/**']},checks:[['node','--test']],workflow:{worker:{provider:'claude',model:'sonnet'},maxAttempts:3}}})
    await write('workflow.json',{roles:{dev:{agent:'developer',model:'sonnet',effort:'high',escalate:[{model:'opus'}]}}})
    await write('flows.json',{delivery:{steps:[{status:'dev',agent:'developer',model:'haiku',instruction:secret}],after:[]}})
    await writeFile(join(state,'agents','developer.md'),'---\nmodel: opus\n---\n'+secret)
  }
  return {workspace,state,write}
}
test('configuration exposes actual project policies, model precedence and no sensitive raw values; reading never writes',async t => {
  const project = await fixture(t)
  const before = await readFile(join(project.state,'flows.json'))
  const data = await readFactoryConfiguration({...project,operator:true})
  assert.equal(data.project,'Demo project')
  assert.equal(data.checkout.repository,'example/project')
  assert.equal(data.checkout.branch,'main')
  assert.match(data.checkout.head,/^[a-f0-9]{40}$/)
  assert.deepEqual(data.repositories.rows,[{repo:'example/service',path:'services/api',base:'main',requireCurrentBase:false}])
  assert.equal(data.factory.policies[0].status,'valid')
  assert.equal(data.factory.policies[0].maxAttempts,3)
  assert.equal(data.factory.policies[0].checks,1)
  const template = data.templates.rows[0]
  assert.equal(template.name,'delivery')
  assert.equal(template.canDraft,true)
  assert.match(template.version,/^[a-f0-9]{64}$/)
  assert.equal(template.steps[0].model,'haiku')
  assert.equal(template.steps[0].modelOrigin,'template')
  assert.equal(template.steps[0].effort,'high')
  assert.equal(template.steps[0].effortOrigin,'role')
  assert.deepEqual(template.steps[0].escalate,[{model:'opus'}])
  assert.equal((await readFactoryConfiguration(project)).templates.rows[0].canDraft,false)
  const json = JSON.stringify(data)
  assert.ok(!json.includes(secret))
  assert.ok(!json.includes('--test'))
  assert.ok(!json.includes('https://user:'))
  assert.deepEqual(await readFile(join(project.state,'flows.json')),before)
})
test('unconfigured and invalid files are distinguishable, and an invalid role cannot be edited',async t => {
  const project = await fixture(t,false)
  let data = await readFactoryConfiguration({...project,operator:true})
  assert.equal(data.repositories.status,'missing')
  assert.equal(data.factory.status,'missing')
  assert.equal(data.templates.status,'missing')
  assert.equal(data.checkout,null)
  await project.write('flows.json',{wrong:[{status:'dev',agent:'unknown',instruction:secret}]})
  data = await readFactoryConfiguration({...project,operator:true})
  assert.equal(data.templates.rows[0]?.canDraft,false)
  await writeFile(join(project.state,'workflow.json'),'{'+secret)
  await symlink(join(project.state,'flows.json'),join(project.state,'repositories.json'))
  data = await readFactoryConfiguration({...project,operator:true})
  assert.equal(data.repositories.status,'invalid')
  assert.equal(data.workflow.status,'invalid')
  assert.equal(data.templates.rows.length,0)
  assert.ok(!JSON.stringify(data).includes(secret))
})
test('selected project mount exposes read-only same-origin configuration, not cross-origin or POST writes',async t => {
  const one = await fixture(t)
  const two = await fixture(t,false)
  await writeFile(join(one.state,'global-projects.json'),JSON.stringify([two.workspace]),{mode:0o600})
  const port = process.env.CREW_UI_PORT
  process.env.CREW_UI_PORT = '0'
  const server = await startGlobalUi(one.workspace,{dev:true}).finally(() => {
    if (port === undefined) delete process.env.CREW_UI_PORT
    else process.env.CREW_UI_PORT = port
  })
  t.after(() => server.drain())
  const origin = 'http://127.0.0.1:'+server.address().port
  const mount = root => '/projects/'+createHash('sha256').update(root).digest('hex').slice(0,16)+'/'
  const endpoint = origin+mount(one.workspace)+'factory-configuration'
  const response = await fetch(endpoint)
  assert.equal(response.status,200)
  assert.equal((await response.json()).project,'Demo project')
  assert.equal((await (await fetch(origin+mount(two.workspace)+'factory-configuration')).json()).repositories.status,'missing')
  assert.equal((await fetch(endpoint,{headers:{origin:'https://example.org'}})).status,403)
  assert.equal((await fetch(endpoint,{method:'POST'})).status,403)
  assert.match(dashboardSource,/#view=factory-configuration/)
})

test('template form changes only staged model/effort, never silently discards a draft, and starts with no action enabled',async t => {
  const data = await readFactoryConfiguration({...await fixture(t),operator:true})
  class Node {
    constructor(tag,text = '',cls) { this.tag = tag; this.textContent = text; this.className = cls; this.children = []; this.value = '' }
    append(...children) { this.children.push(...children) }
    replaceChildren(...children) { this.children = children; if (this.tag === 'select') this.value = children[0]?.value ?? '' }
    setAttribute(name,value) { this[name] = value }
    all() { return [this,...this.children.filter(child => child instanceof Node).flatMap(child => child.all())] }
    focus() {} select() {}
  }
  const nodes = new Map(), document = {querySelector(selector) {
    if (!nodes.has(selector)) nodes.set(selector,new Node('div'))
    return nodes.get(selector)
  }}
  const context = {document,element:(...args) => new Node(...args),
    Option:class extends Node {constructor(text,value){super('option',text);this.value=value}},
    navigator:{clipboard:{writeText:async () => {throw Error('Clipboard unavailable')}}},
    factoryConfigurationView:() => true,
  }
  const source = await readFile(new URL('./scripts/factory-configuration.js',import.meta.url),'utf8')
  // Run the actual view generator with a deterministic DOM model, without an agent or network.
  const drafts = []
  context.crewFactoryConfigDraft = draft => {if (drafts.length) return false; drafts.push(draft); return true}
  // Native select chooses its first appended option.
  const append = Node.prototype.append
  Node.prototype.append = function(...children) {
    const first = this.children.length === 0
    append.call(this,...children)
    if (first && this.tag === 'select') this.value = children[0]?.value ?? ''
  }
  runInNewContext(source,context)
  const form = context.factoryConfigDraft(data.templates.rows[0])
  const [stage,model,effort] = form.all().filter(node => node.tag === 'select')
  const preview = form.all().find(node => node.tag === 'textarea')
  const button = form.all().find(node => node.textContent === 'Abrir borrador en operador')
  assert.equal(stage.value,'dev')
  assert.equal(model.value,'haiku')
  assert.equal(effort.value,'')
  assert.equal(button.disabled,true)
  assert.equal(drafts.length,0)
  model.value = 'opus'; model.onchange()
  effort.value = 'medium'; effort.onchange()
  assert.equal(button.disabled,false)
  assert.match(preview.value,/Cambiar model a opus.*Cambiar effort a medium/)
  assert.ok(preview.value.includes(data.templates.rows[0].version))
  assert.match(preview.value,/Solo después de mi confirmación/)
  assert.ok(!preview.value.includes(secret))
  button.onclick()
  assert.equal(drafts.length,1)
  assert.equal(drafts[0],preview.value)
  button.onclick()
  assert.equal(drafts.length,1)
  assert.ok(form.all().some(node => node.textContent.includes('ya tiene un borrador')))
})

test('a Factory policy requiring offline checks is invalid in the same adapter guard even if core syntax accepts it',async t => {
  const project = await fixture(t)
  const wrong = {scope:{allow:['src/**'],protected:['test/**']},checks:[['npm','test','--offline']],workflow:{worker:{provider:'claude',model:'sonnet'}}}
  assert.doesNotThrow(() => taskPolicy(wrong))
  await project.write('factory.json',{task:wrong})
  await assert.rejects(factoryPolicy(project.state),/--offline/)
  const data = await readFactoryConfiguration(project)
  assert.equal(data.factory.policies[0].status,'invalid')
  assert.ok(!JSON.stringify(data).includes('--offline'))
})
