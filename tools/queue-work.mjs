import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { maxBytes } from './tool-recipe.mjs'
import { dirname, join } from 'node:path'
import { revision, safeOutputs } from './queue-check.mjs'
import { stateDirectory } from './state-root.mjs'
import { assertCwdWithin } from './run-cwd.mjs'

function pending(history,attempt) {
  if (!/^[0-9a-f-]{36}$/.test(attempt)) throw Error('Invalid staged attempt')
  return join(stateDirectory(join(history,'pending'),{create:true}),attempt)
}

const mode = task => (lstatSync(task.files[0],{throwIfNoEntry:false})?.mode ?? 0o600) & 0o777

export function baseline(task) {
  if (!safeOutputs({files:[...task.inputs,...task.files]})) throw Error('Invalid scope')
  return existsSync(task.files[0]) ? revision(task) : 'absent-' + revision({files:task.inputs})
}

export function stagedRevision(history,task,event) {
  if (baseline(task) !== event.original) throw Error('Destination changed')
  return revision(task,process.cwd(),pending(history,event.attempt))
}

function verifyTree(cwd,files,relative='') {
  for (const entry of readdirSync(join(cwd,relative),{withFileTypes:true})) {
    const path = relative + entry.name
    if (entry.isDirectory() && files.some(file => file.startsWith(path+'/'))) verifyTree(cwd,files,path+'/')
    else if (!entry.isFile() || !files.includes(path)) throw Error('Unexpected workspace file')
  }
}

function environment(worker) {
  const keys = ['PATH','HOME','USER','CODEX_HOME','LANG','LC_ALL','TMPDIR','SYSTEMROOT',
    'CREW_SESSION','CREW_MODEL','CREW_EVOLVING','CREW_LOCK_OWNER','CREW_REQUIRE_CWD_WITHIN']
  return {...Object.fromEntries(keys.filter(k => process.env[k] !== undefined).map(k => [k,process.env[k]])),
    CREW_AGENT:worker}
}

// The provider never works in the delivery tree or project state. Each stage
// gets a new directory with the declared inputs and at most one target.
export function workspace(history,task,event,prior) {
  if (baseline(task) !== event.original) throw Error('Destination changed')
  const required = process.env.CREW_REQUIRE_CWD_WITHIN
  const cwd = realpathSync(mkdtempSync(join(required ? process.cwd() : tmpdir(),'.crew-step-')))
  const clean = () => rmSync(cwd,{recursive:true,force:true})
  const output = task.files[0]
  const path = join(cwd,output)
  const source = prior?.revision ? prior : event.revision ? event : null
  try {
    if (required) assertCwdWithin(cwd,required)
    for (const file of task.inputs) {
      mkdirSync(dirname(join(cwd,file)),{recursive:true})
      copyFileSync(file,join(cwd,file))
    }
    mkdirSync(dirname(path),{recursive:true})
    if (source) {
      if (stagedRevision(history,task,source) !== source.revision) throw Error('Stale candidate')
      copyFileSync(pending(history,source.attempt),path)
      chmodSync(path,mode(task))
      if (revision(task,cwd) !== source.revision) throw Error('Wrong candidate')
    } else if (existsSync(output)) copyFileSync(output,path)
    const verify = () => {
      verifyTree(cwd,[...task.inputs,output])
      const inputs = {files:task.inputs}
      if (baseline(task) !== event.original || revision(inputs,cwd) !== revision(inputs)) throw Error('Inputs changed')
    }
    verify()
    return {cwd,env:environment(event.worker),clean,
      inspect() {
        verify()
        if (revision(task,cwd) !== event.revision) throw Error('Changed candidate')
      },
      save() {
        verify()
        const stat = lstatSync(path,{throwIfNoEntry:false})
        if (!stat) return null
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8*1024*1024 || realpathSync(path) !== path) {
          throw Error('Invalid candidate')
        }
        chmodSync(path,mode(task))
        const expected = revision(task,cwd)
        writeFileSync(pending(history,event.attempt),readFileSync(path),{mode:0o600,flag:'wx',flush:true})
        if (stagedRevision(history,task,event) !== expected) throw Error('Changed candidate')
        return expected
      },
    }
  } catch (error) { clean(); throw error }
}

// An approved event precedes installation. If the runner stopped after the
// atomic rename, the matching destination is already the intended receipt.
export function deliver(history,task,event) {
  if (baseline(task) === event.revision) return
  if (stagedRevision(history,task,event) !== event.revision) throw Error('Stale approval')
  const output = task.files[0]
  const directory = dirname(output)
  mkdirSync(directory,{recursive:true})
  const tmp = join(process.cwd(),directory,'.crew-' + event.attempt + '.tmp')
  if (!existsSync(tmp)) {
    writeFileSync(tmp,readFileSync(pending(history,event.attempt)),{mode:0o600,flag:'wx',flush:true})
  }
  if (revision(task,process.cwd(),tmp) !== event.revision || baseline(task) !== event.original) {
    throw Error('Changed destination')
  }
  chmodSync(tmp,mode(task))
  renameSync(tmp,output)
  if (revision(task) !== event.revision) throw Error('Changed delivery')
}

export function discard(history,attempt) {
  const path = pending(history,attempt)
  try { unlinkSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

// Execute the same approved recipe and usage recorder as the portable CLI.
// This child has no model and accepts only the operator-pinned definition.
export function runRecipe(root,grant,area,task) {
  const file = join(area.cwd,task.inputs[0])
  if (lstatSync(file).size > maxBytes) throw Error('Tool input too large')
  const {tool,timeoutMs} = grant
  const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
  const result = spawnSync(process.execPath,[cli,'tool','--state-root',root,'run',tool.name,tool.proof],{
    cwd:area.cwd,env:area.env,timeout:timeoutMs,maxBuffer:maxBytes,killSignal:'SIGKILL',
    input:readFileSync(file),stdio:['pipe','pipe','ignore',3],
  })
  if (result.error || result.status !== 0 || result.signal) throw Error('Tool run failed')
  writeFileSync(join(area.cwd,task.files[0]),result.stdout)
}
