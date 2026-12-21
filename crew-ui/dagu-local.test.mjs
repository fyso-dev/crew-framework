import assert from 'node:assert/strict'
import {execFileSync,spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {daguConnection} from './dagu-local.mjs'

const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
const port = 55219
const password = 'a'.repeat(64)
const connectionOptions = {
  url:'http://127.0.0.1:'+port+'/api/v1',
  authorization:'Basic '+Buffer.from('crew:'+password).toString('base64'),
}

async function project(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(),'crew-dagu-service-')))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  execFileSync(process.execPath,[cli,'init'],{cwd:workspace,stdio:'pipe'})
  const state = join(workspace,'.crew')
  const home = join(state,'scheduler','dagu')
  return {workspace,state,home,connection:join(home,'connection.json')}
}

test('the local Dagu resolver requires a private connection bound to this project',async t => {
  const p = await project(t)
  await assert.rejects(daguConnection(p.state),{code:'unavailable'})
  await mkdir(p.home,{recursive:true,mode:0o700})
  await writeFile(p.connection,JSON.stringify({port,password}),{mode:0o600})
  assert.deepEqual(await daguConnection(p.state),connectionOptions)
  await chmod(p.connection,0o644)
  await assert.rejects(daguConnection(p.state),{code:'unavailable'})
  const target = join(p.workspace,'copied.json')
  await writeFile(target,JSON.stringify({port,password}),{mode:0o600})
  await rm(p.connection)
  await symlink(target,p.connection)
  await assert.rejects(daguConnection(p.state),{code:'unavailable'})
  await rm(p.connection)
  await writeFile(p.connection,JSON.stringify({port:0,password}),{mode:0o600})
  await assert.rejects(daguConnection(p.state),{code:'unavailable'})
})

test('Dagu resolves the selected project without falling back to another connection',async t => {
  const first = await project(t)
  const second = await project(t)
  const secondPassword = 'b'.repeat(64)
  await mkdir(first.home,{recursive:true,mode:0o700})
  await writeFile(first.connection,JSON.stringify({port,password}),{mode:0o600})
  assert.deepEqual(await daguConnection(first.state),connectionOptions)
  await assert.rejects(daguConnection(second.state),{code:'unavailable'})
  await mkdir(second.home,{recursive:true,mode:0o700})
  await writeFile(second.connection,JSON.stringify({port:port+1,password:secondPassword}),{mode:0o600})
  assert.deepEqual(await daguConnection(second.state),{
    url:'http://127.0.0.1:'+(port+1)+'/api/v1',
    authorization:'Basic '+Buffer.from('crew:'+secondPassword).toString('base64'),
  })
  await rm(second.home,{recursive:true})
  await symlink(first.home,second.home)
  await assert.rejects(daguConnection(second.state),{code:'unavailable'})
  assert.deepEqual(await daguConnection(first.state),connectionOptions)
})

test('the Dagu command rejects invalid arguments, unsafe directories and missing binaries',async t => {
  const p = await project(t)
  const env = {
    PATH:join(p.workspace,'empty-bin'),
    NODE_OPTIONS:'--import=data:text/javascript,'+encodeURIComponent(fakeDaguApi([[port,p]])),
  }
  const run = (...args) => spawnSync(process.execPath,[cli,'dagu',...args],{cwd:p.workspace,env,encoding:'utf8'})
  const invalid = run('--port','99999')
  assert.notEqual(invalid.status,0)
  assert.match(invalid.stderr,/Usage: crew dagu/)
  await mkdir(join(p.workspace,'other'))
  await symlink(join(p.workspace,'other'),join(p.state,'scheduler'))
  const unsafe = run()
  assert.notEqual(unsafe.status,0)
  assert.match(unsafe.stderr,/Unsafe Dagu project directory/)
  await rm(join(p.state,'scheduler'))
  const absent = run('--port',String(port))
  assert.notEqual(absent.status,0)
  assert.match(absent.stderr,/Dagu binary not found on PATH/)
  await assert.rejects(lstat(p.connection),{code:'ENOENT'})
})

test('an occupied port is refused before spawning or sending authentication',async t => {
  const p = await project(t)
  const script = `import assert from 'node:assert/strict'
globalThis.fetch = async (url,options) => {
  assert.equal(url,'http://127.0.0.1:${port}/api/v1/dag-runs?limit=1')
  assert.equal(options.headers,undefined)
  return new Response(null,{status:401})
}`
  const result = spawnSync(process.execPath,[cli,'dagu','--port',String(port)],{
    cwd:p.workspace,encoding:'utf8',
    env:{PATH:join(p.workspace,'empty-bin'),NODE_OPTIONS:'--import=data:text/javascript,'+encodeURIComponent(script)},
  })
  assert.notEqual(result.status,0)
  assert.match(result.stderr,/port.*already in use/)
  await assert.rejects(lstat(p.connection),{code:'ENOENT'})
})

async function fakeDaguBinary(p) {
  const bin = join(p.workspace,'bin')
  await mkdir(bin)
  // This process records only non-secret configuration. Its password is never printed.
  const executable = join(bin,'dagu')
  await writeFile(executable,`#!${process.execPath}
const fs = require('node:fs')
const {env,argv} = process
const keys = ['DAGU_HOME','DAGU_AUTH_MODE','DAGU_AUTH_BASIC_USERNAME','DAGU_SCHEDULER_PORT','DAGU_COORDINATOR_ENABLED','DAGU_CHECK_UPDATES']
fs.writeFileSync('native.json',JSON.stringify({
  config:Object.fromEntries(keys.map(key => [key,env[key]])),
  args:argv.slice(2),passwordValid:/^[a-f0-9]{64}$/.test(env.DAGU_AUTH_BASIC_PASSWORD),
  inheritedSecret:Object.hasOwn(env,'UNRELATED_SECRET'),home:env.HOME,
}))
for (const signal of ['SIGTERM','SIGINT']) process.on(signal,() => {
  fs.unlinkSync('native.json')
  process.exit(0)
})
setInterval(() => {}, 1000)
`,{mode:0o700})
  return bin
}

function fakeDaguApi(projects) {
  return `import {access} from 'node:fs/promises'
const endpoints = new Map(${JSON.stringify(projects.map(([port,p]) => [
  'http://127.0.0.1:'+port+'/api/v1/dag-runs?limit=1',join(p.home,'native.json'),
]))})
globalThis.fetch = async (url,options) => {
  await access(endpoints.get(url))
  const auth = options.headers?.authorization
  if (!auth) return new Response(null,{status:401})
  if (!auth.startsWith('Basic ') || !/^crew:[a-f0-9]{64}$/.test(Buffer.from(auth.slice(6),'base64').toString()))
    throw Error('wrong credentials')
  return new Response(null,{status:200})
}`
}

test('the foreground launcher proves authentication, isolates the native process and removes its connection on exit',async t => {
  const p = await project(t)
  const bin = await fakeDaguBinary(p)
  const env = {
    PATH:bin+':/usr/bin:/bin', UNRELATED_SECRET:'fixture-secret',
    NODE_OPTIONS:'--import=data:text/javascript,'+encodeURIComponent(fakeDaguApi([[port,p]])),
  }
  const args = ['dagu','--state-root',p.workspace,'--port',String(port)]
  const child = spawn(process.execPath,[cli,...args],{cwd:p.workspace,env,stdio:['ignore','pipe','pipe']})
  const closed = once(child,'close')
  let output = ''
  child.stdout.setEncoding('utf8').on('data',chunk => { output += chunk })
  child.stderr.setEncoding('utf8').on('data',chunk => { output += chunk })

  try {
    for (let wait = 0; wait < 100 && !output.includes('Dagu ready'); wait++) {
      if (child.exitCode !== null) break
      await delay(50)
    }
    assert.match(output,/Dagu ready on 127\.0\.0\.1:/)
    const details = JSON.parse(await readFile(p.connection,'utf8'))
    assert.equal(details.port,port)
    assert.match(details.password,/^[a-f0-9]{64}$/)
    assert.equal((await lstat(p.home)).mode & 0o777,0o700)
    assert.equal((await lstat(p.connection)).mode & 0o777,0o600)
    assert.equal((await daguConnection(p.state)).url,connectionOptions.url)
    assert.ok(!output.includes(details.password))
    const native = JSON.parse(await readFile(join(p.home,'native.json'),'utf8'))
    assert.deepEqual(native,{
      config:{
        DAGU_HOME:p.home,DAGU_AUTH_MODE:'basic',DAGU_AUTH_BASIC_USERNAME:'crew',DAGU_SCHEDULER_PORT:'0',
        DAGU_COORDINATOR_ENABLED:'false',DAGU_CHECK_UPDATES:'false',
      },
      args:['start-all','--host','127.0.0.1','--port',String(port)],
      passwordValid:true,inheritedSecret:false,home:p.home,
    })
    const duplicate = spawnSync(process.execPath,[cli,...args],
      {cwd:p.workspace,env,encoding:'utf8',timeout:5000})
    assert.notEqual(duplicate.status,0)
    assert.match(duplicate.stderr,/already has a service/)
    assert.deepEqual(JSON.parse(await readFile(p.connection,'utf8')),details)
  } finally {
    child.kill('SIGTERM')
    assert.equal((await closed)[0],0)
  }
  await assert.rejects(lstat(p.connection),{code:'ENOENT'})
})

const serviceModule = new URL('./dagu-service.mjs',import.meta.url).href

// The service still starts a real stub child and uses actual project state and locks.
// Only its local listener allocation and HTTP readiness are simulated.
function fakeAutoPorts(ports) {
  return `import assert from 'node:assert/strict'
import {Server} from 'node:net'
const ports = ${JSON.stringify(ports)}
let allocations = 0
Server.prototype.listen = function(options) {
  assert.equal(options.port,0)
  assert.equal(options.host,'127.0.0.1')
  const selected = ports[allocations++]
  assert.ok(selected)
  this.address = () => ({port:selected})
  this.close = callback => { callback() }
  queueMicrotask(() => this.emit('listening'))
  return this
}`
}

const waitForFile = `async function waitForFile(name) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { return JSON.parse(await readFile(name,'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    await delay(30)
  }
  assert.fail('Dagu connection was not published')
}`

test('project controllers share signal handlers, avoid duplicate starts, restart and stop only their own children',async t => {
  const first = await project(t)
  const second = await project(t)
  const bin = await fakeDaguBinary(first)
  const script = `${fakeAutoPorts([port,port+1,port+2])}
${fakeDaguApi([[port,first],[port+1,second],[port+2,first]])}
import {lstat,readFile} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {projectDagu} from ${JSON.stringify(serviceModule)}
${waitForFile}
const one = projectDagu(${JSON.stringify(first.workspace)})
const two = projectDagu(${JSON.stringify(second.workspace)})
const duplicate = projectDagu(${JSON.stringify(first.workspace)})
const firstFile = ${JSON.stringify(first.connection)}
const secondFile = ${JSON.stringify(second.connection)}
const previous = [process.listenerCount('SIGINT'),process.listenerCount('SIGTERM')]
try {
  one.ensure()
  const initial = await waitForFile(firstFile)
  assert.equal(initial.port,${port})
  for (let i = 0; i < 8; i++) one.ensure()
  duplicate.ensure()
  two.ensure()
  assert.equal((await waitForFile(secondFile)).port,${port+1})
  await duplicate.stop()
  assert.deepEqual(JSON.parse(await readFile(firstFile,'utf8')),initial)
  assert.equal(allocations,2)
  assert.deepEqual([process.listenerCount('SIGINT'),process.listenerCount('SIGTERM')],previous.map(count => count+1))
  await one.stop()
  await assert.rejects(lstat(firstFile),{code:'ENOENT'})
  assert.equal((await waitForFile(secondFile)).port,${port+1})
  one.ensure()
  const restarted = await waitForFile(firstFile)
  assert.equal(restarted.port,${port+2})
  assert.notEqual(restarted.password,initial.password)
  assert.equal(allocations,3)
} catch (error) {
  await Promise.allSettled([one.stop(),two.stop(),duplicate.stop()])
  throw error
}
process.kill(process.pid,'SIGTERM')
`
  const result = spawnSync(process.execPath,['--input-type=module','-e',script],{
    cwd:first.workspace,env:{PATH:bin+':/usr/bin:/bin'},encoding:'utf8',timeout:10000,
  })
  assert.ifError(result.error)
  assert.equal(result.signal,'SIGTERM',result.stderr)
  for (const p of [first,second]) {
    await assert.rejects(lstat(p.connection),{code:'ENOENT'})
    await assert.rejects(lstat(join(p.home,'native.json')),{code:'ENOENT'})
  }
})

test('an automatic start with no binary reports once, backs off, and can be reset',async t => {
  const p = await project(t)
  const script = `${fakeAutoPorts([port,port+1])}
import {setTimeout as delay} from 'node:timers/promises'
import {projectDagu} from ${JSON.stringify(serviceModule)}
globalThis.fetch = async () => { throw Error('No HTTP listener') }
const controller = projectDagu(${JSON.stringify(p.workspace)})
const previous = process.listenerCount('SIGTERM')
const logged = []
console.error = message => logged.push(message)
async function missing(count) {
  for (let attempt = 0; attempt < 100 && logged.length < count; attempt++) await delay(10)
  assert.equal(logged.length,count)
  assert.match(logged.at(-1),/binary not found on PATH/)
}
try {
  controller.ensure()
  await missing(1)
  for (let i = 0; i < 8; i++) controller.ensure()
  await delay(100)
  assert.equal(logged.length,1)
  assert.equal(allocations,1)
  assert.equal(process.listenerCount('SIGTERM'),previous)
  await controller.stop()
  controller.ensure()
  await missing(2)
  assert.equal(allocations,2)
} finally {
  await controller.stop()
}
`
  const result = spawnSync(process.execPath,['--input-type=module','-e',script],{
    cwd:p.workspace,env:{PATH:join(p.workspace,'empty-bin')},encoding:'utf8',timeout:5000,
  })
  assert.ifError(result.error)
  assert.equal(result.status,0,result.stderr)
  await assert.rejects(lstat(p.connection),{code:'ENOENT'})
})
