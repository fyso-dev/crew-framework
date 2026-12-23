// An external Dagu: a loopback service this project did not start. Crew only calls its API. See docs/dagu.md.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const daguSettings = ['CREW_DAGU_URL','CREW_DAGU_USERNAME','CREW_DAGU_PASSWORD']
const loopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/
let held

// Read once and removed, so no process started from here inherits the credentials.
// Importing this module does it, before another module can keep a copy of the environment.
function take() {
  if (daguSettings.every(name => process.env[name] === undefined)) return
  held = daguSettings.map(name => process.env[name])
  for (const name of daguSettings) delete process.env[name]
}
take()

/** The external connection, or null without settings. Partial or unsafe settings throw, never echoing a value. */
export function externalDagu() {
  take()
  if (!held) return null
  const [url,username,password] = held
  if (!url || !username || !password)
    throw Error('An external Dagu needs CREW_DAGU_URL, CREW_DAGU_USERNAME and CREW_DAGU_PASSWORD together')
  const match = loopback.exec(url)
  if (!match || match[0] !== url || Number(match[1]) > 65535)
    throw Error('CREW_DAGU_URL must be exactly http://127.0.0.1:<port> or http://[::1]:<port>')
  if (/[:\x00-\x1f\x7f]/.test(username)) throw Error('CREW_DAGU_USERNAME cannot contain ":" or control characters')
  return {url:url+'/api/v1', authorization:'Basic '+Buffer.from(username+':'+password).toString('base64')}
}

// A scheduling server declares an external service here, without URL or credentials, for the
// processes that do not hold the settings: they must neither use nor start a private service.
const declaration = state => join(state,'scheduler','engine.json')

/** 'external' or 'private'. An unreadable declaration counts as external, which never starts anything. */
export function daguKind(state) {
  if (externalDagu()) return 'external'
  try { return JSON.parse(readFileSync(declaration(state),'utf8')).kind === 'private' ? 'private' : 'external' }
  catch (error) { return error.code === 'ENOENT' ? 'private' : 'external' }
}

function write(path, content) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700})
  const temporary = path+'.'+process.pid+'.tmp'
  writeFileSync(temporary,content,{mode:0o600})
  renameSync(temporary,path)
}

// One file per declaring server, named after its pid, so another server can tell whether it is still running.
const servers = state => join(state,'scheduler','external-servers')

function startedAt(pid) {
  try {
    return execFileSync('ps',['-o','lstart=','-p',String(pid)],
      {env:{PATH:process.env.PATH,LC_ALL:'C'},encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
  } catch { return '' }
}

// Without proof that a server is gone it counts as running, which never starts a private service.
function running(pid, started) {
  try { process.kill(pid,0) }
  catch (error) { if (error.code !== 'EPERM') return false }
  const now = startedAt(pid)
  return !started || !now || now === started
}

/** Whether a server that declared the external service is still running. */
export function declaringServer(state) {
  let names
  try { names = readdirSync(servers(state)) }
  catch (error) { return error.code !== 'ENOENT' }
  return names.filter(name => /^[1-9][0-9]*$/.test(name)).some(name => {
    const path = join(servers(state),name)
    let started = ''
    try { started = readFileSync(path,'utf8') } catch { /* Judged by its pid alone. */ }
    if (running(Number(name),started)) return true
    rmSync(path,{force:true})
    return false
  })
}

/** A process without the settings in a project that uses an external service. */
export const delegated = state => !externalDagu() && daguKind(state) === 'external'

/** Declares this server's external service. Without settings it changes nothing: only usePrivateDagu withdraws it. */
export function declareDaguService(state) {
  if (!externalDagu()) return
  write(join(servers(state),String(process.pid)),startedAt(process.pid))
  write(declaration(state),JSON.stringify({kind:'external'}))
}

/** The explicit return to the private service, once no server holding the settings runs. */
export function usePrivateDagu(state) {
  if (externalDagu()) throw Error('Remove the CREW_DAGU_* settings before returning to the private Dagu service')
  if (declaringServer(state)) throw Error('A Crew server with the external Dagu settings is still running. Stop it first.')
  rmSync(declaration(state),{force:true})
}
