import {execFile} from 'node:child_process'
import {createHash} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat, open, realpath} from 'node:fs/promises'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const source = fileURLToPath(new URL('../',import.meta.url))
const pkg = 'node_modules/@fyso-dev/crew-framework'
const sha = value => typeof value === 'string' && /^[a-f0-9]{7,40}$/i.test(value) ? value.toLowerCase() : null

async function bytes(path) {
  let file
  try {
    file = await open(path,constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    const info = await file.stat()
    if (info.isFile() && info.size <= 1048576) return await file.readFile()
  } catch { /* Missing or unreadable files cannot prove alignment. */ }
  finally { await file?.close() }
}

async function json(path) {
  try { return JSON.parse(await bytes(path)) ?? {} } catch { return {} }
}

async function digest(path) {
  const data = await bytes(path)
  return data && createHash('sha256').update(data).digest('hex')
}

async function identity(root) {
  const meta = await json(join(root,'package.json'))
  const version = typeof meta.version === 'string' && /^\d+\.\d+\.\d+[\w.+-]*$/.test(meta.version) ? meta.version : null
  const snapshot = sha((await json(join(root,'.crew-snapshot.json'))).sha)
  let revision = snapshot || sha(meta.gitHead)
  if (!revision && await lstat(join(root,'.git')).catch(() => null)) {
    try {
      const {stdout} = await promisify(execFile)('git',['rev-parse','--verify','HEAD'],{cwd:root,timeout:1500})
      revision = sha(stdout.trim())
    } catch { /* A source export may have no readable git metadata. */ }
  }
  return {version,revision,snapshot:Boolean(snapshot)}
}

// Only Etendo ticket launches use bin/crew and its external toolchain.
// Generic sessions use the same crew.mjs as the server.
export function runnerMonitor(workspace,{etendo,dev,root=source,ttl=15000} = {}) {
  if (!etendo) return () => null
  const toolchain = join(workspace,'.crew/toolchain')
  const installed = join(toolchain,pkg)
  const server = identity(root).then(info => ({...info,kind:dev ? 'DEV' : info.snapshot ? 'snapshot' : 'servidor'}))
  const files = ['crew.mjs','entry.mjs','launch.py']
  const expected = Promise.all(files.map(name => digest(join(root,name === 'crew.mjs' ? '' : 'crew-ui',name))))
  let expires = 0, pending
  async function inspect() {
    const target = await realpath(join(toolchain,'node_modules/.bin/crew')).catch(() => '')
    const wrapper = [join(workspace,'bin/crew-ui/entry.mjs'),join(installed,'crew-ui/entry.mjs')].includes(target)
    const direct = target === join(installed,'crew.mjs')
    const cli = await identity(installed)
    const resolved = (await json(join(toolchain,'package-lock.json'))).packages?.[pkg]?.resolved
    if (!cli.revision && typeof resolved === 'string')
      cli.revision = sha(resolved.match(/(?:#|\/crew-|^file:crew-)([a-f0-9]{7,40})(?:\.tgz)?$/i)?.[1])
    const ui = await server
    const different = [], unknown = []
    if (cli.version && ui.version) {
      if (cli.version !== ui.version) different.push('versión')
    } else unknown.push('versión')
    if (cli.revision && ui.revision) {
      if (!cli.revision.startsWith(ui.revision) && !ui.revision.startsWith(cli.revision)) different.push('revisión')
    } else unknown.push('revisión')
    if (!wrapper && !direct) unknown.push('entrada del runner')
    const hashes = await expected
    for (const [i,name] of files.entries()) {
      if (i && !wrapper) continue
      const actual = await digest(join(i ? dirname(target) : installed,name))
      if (!actual || !hashes[i]) unknown.push(name)
      else if (hashes[i] !== actual) different.push(name)
    }
    return {server:ui,runner:cli,entry:wrapper ? 'entry.mjs' : direct ? 'crew.mjs' : null,different,unknown}
  }
  return () => {
    if (!pending || Date.now() >= expires) {
      expires = Date.now()+ttl
      pending = inspect()
    }
    return pending
  }
}
