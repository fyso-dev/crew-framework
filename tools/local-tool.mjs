import { createHash, randomUUID } from 'node:crypto'
import { closeSync, linkSync, lstatSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openStateLog, readStateFile, stateDirectory } from './state-root.mjs'
import { asText, maxBytes, transform, validateSteps, verifyRecipe } from './tool-recipe.mjs'

const validName = name => typeof name === 'string' && name.length <= 48 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const print = value => process.stdout.write(JSON.stringify(value) + '\n')
const exists = path => Boolean(lstatSync(path,{throwIfNoEntry:false}))

async function input(limit) {
  if (process.stdin.isTTY) throw Error('Pipe non-sensitive input to this command')
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > limit) throw Error('Tool input too large')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks))
}

// Publish an already-tested definition exclusively. A concurrent reader never
// observes half a JSON record, and a name cannot silently change behavior.
function publish(directory, path, record) {
  const file = join(directory,'.' + randomUUID() + '.tmp')
  writeFileSync(file,JSON.stringify(record) + '\n',{mode:0o600,flag:'wx'})
  try { linkSync(file,path) } finally { unlinkSync(file) }
}

export async function localTool(root, args, identity) {
  const [action, name, request] = args
  const size = {make:3,run:2,list:1,show:2,disable:2}
  if (!Object.hasOwn(size,action) || size[action] !== args.length || (action !== 'list' && !validName(name))) {
    throw Error('Use crew tool make NAME <request|--spec>, run NAME, list, show NAME or disable NAME')
  }
  if (['make','disable'].includes(action) && (process.env.CREW_DELEGATING || process.env.CREW_EVOLVING || process.env.CREW_MAKING_TOOL)) {
    throw Error('Tool changes need an explicit request outside supervised work')
  }
  const history = stateDirectory(join(root,'.crew','history'))
  const directory = stateDirectory(join(history,'tools'),{create:action === 'make',optional:action === 'list'})
  const stamp = () => ({at:new Date().toISOString(),session:identity.session,agent:identity.agent})
  const definition = id => join(directory,id + '.json')
  const disabled = id => join(directory,id + '.disabled')
  const usage = id => join(directory,id + '.runs.jsonl')
  function read(id) {
    const path = definition(id)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw Error('Invalid tool file')
    const { proof, ...data } = JSON.parse(readStateFile(path))
    if (data.version !== 1 || data.name !== id || proof !== digest(data)) throw Error('Tool verification mismatch')
    validateSteps(data.steps)
    return {...data,proof,active:!exists(disabled(id))}
  }

  if (action === 'list') {
    const ids = directory ? readdirSync(directory).filter(file => file.endsWith('.json'))
      .map(file => file.slice(0,-5)).filter(validName).sort() : []
    print(ids.map(id => {
      try {
        const {name,active,steps,tests} = read(id)
        return {name,active,operations:steps.map(step => step.op),tests}
      } catch { return {name:id,active:false,reason:'invalid-definition'} }
    }))
    return
  }
  if (action === 'make') {
    if (exists(definition(name)) || exists(disabled(name))) throw Error('Tool name already in use')
    let spec, generation
    if (request === '--spec') {
      try { spec = JSON.parse(await input(65536)) } catch { throw Error('Invalid tool specification') }
    } else {
      const { designTool } = await import('./tool-maker.mjs')
      const result = await designTool(root,request,identity)
      spec = result.spec
      generation = result.generation
    }
    const verified = verifyRecipe(spec)
    const data = {version:1,name,...verified,examplesHash:digest(spec.examples),createdBy:identity.agent,
      createdAt:new Date().toISOString(),session:identity.session,generation}
    const proof = digest(data)
    publish(directory,definition(name),{...data,proof})
    print({name,active:true,tests:verified.tests,proof})
    return
  }
  const tool = read(name)
  if (action === 'show') {
    const records = (readStateFile(usage(name),{optional:true}) ?? '').split('\n').filter(Boolean).map(JSON.parse)
    const totals = {runs:0,inputBytes:0,outputBytes:0}
    for (const row of records) {
      if (row.proof !== tool.proof || ![row.inputBytes,row.outputBytes].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw Error('Tool measurement mismatch')
      }
      totals.runs++
      totals.inputBytes += row.inputBytes
      totals.outputBytes += row.outputBytes
    }
    print({...tool,...totals})
    return
  }
  if (!tool.active) throw Error('Tool disabled')
  if (action === 'disable') {
    publish(directory,disabled(name),{...stamp(),proof:tool.proof})
    print({name,active:false})
    return
  }
  const text = await input(maxBytes)
  if (text.includes('\0')) throw Error('Expected UTF-8 lines')
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  const output = asText(transform(tool.steps,lines))
  const current = read(name)
  if (!current.active || current.proof !== tool.proof) throw Error('Tool changed during use')
  const event = {...stamp(),proof:tool.proof,inputBytes:Buffer.byteLength(text),outputBytes:Buffer.byteLength(output)}
  const fd = openStateLog(usage(name))
  try { writeFileSync(fd,JSON.stringify(event) + '\n') } finally { closeSync(fd) }
  process.stdout.write(output)
}
