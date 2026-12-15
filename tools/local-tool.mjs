import { closeSync, lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openStateLog, readStateFile } from './state-root.mjs'
import { evaluateTool } from './tool-evaluation.mjs'
import { asText, maxBytes, transform } from './tool-recipe.mjs'
import { available, proposeTool, readTool, toolDirectory, toolIndex, validName } from './tool-registry.mjs'

const print = value => process.stdout.write(JSON.stringify(value) + '\n')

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

async function jsonInput() {
  try { return JSON.parse(await input(65536)) } catch { throw Error('Invalid tool specification or examples') }
}

function measurements(path,registry,selected) {
  const stat = lstatSync(path,{throwIfNoEntry:false})
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error('Invalid tool usage file')
  const records = (readStateFile(path,{optional:true}) ?? '').split('\n').filter(Boolean).map(JSON.parse)
  const totals = {runs:0,inputBytes:0,outputBytes:0}
  for (const row of records) {
    if (!registry.versions.some(v => v.proof === row.proof) ||
        ![row.inputBytes,row.outputBytes].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw Error('Tool measurement mismatch')
    }
    if (row.proof !== selected.proof) continue
    totals.runs++
    totals.inputBytes += row.inputBytes
    totals.outputBytes += row.outputBytes
  }
  return totals
}

export async function localTool(root, args, identity) {
  const [action, name, request] = args
  const size = {make:3,revise:3,test:2,approve:3,evaluate:3,rollback:3,run:2,list:1,show:2,disable:2}
  if (!Object.hasOwn(size,action) || (size[action] !== args.length && !(['run','show'].includes(action) && args.length === 3)) ||
      (action !== 'list' && !validName(name))) {
    throw Error('Use crew tool make|revise NAME <request|--spec>, test NAME, approve NAME RECEIPT, evaluate NAME PROOF, rollback NAME REVISION, run NAME [PROOF], list, show NAME [REVISION] or disable NAME')
  }
  if (!['run','list','show'].includes(action) &&
      (process.env.CREW_DELEGATING || process.env.CREW_EVOLVING || process.env.CREW_MAKING_TOOL || identity.agent === 'tool-maker')) {
    throw Error('Tool decisions need an operator request outside supervised work')
  }
  if (action === 'list') return print(toolIndex(root))
  const directory = toolDirectory(root,action === 'make')
  if (action === 'make' && !available(directory,name)) throw Error('Tool name already in use')
  const registry = action === 'make' ? null : readTool(directory,name)
  if (action === 'make' || action === 'revise') {
    if (registry?.disabled) throw Error('Tool disabled')
    let spec, generation
    if (request === '--spec') spec = await jsonInput()
    else {
      const { designTool } = await import('./tool-maker.mjs')
      const result = await designTool(root,request,identity)
      spec = result.spec
      generation = result.generation
    }
    const origin = generation ? 'tool-maker' : 'operator-spec'
    return print(registry ? registry.revise(spec,identity,origin,generation) :
      proposeTool(directory,name,spec,identity,origin,generation))
  }
  if (action === 'test') return print(registry.test(await jsonInput(),identity))
  if (action === 'approve') return print(registry.approve(request,identity))
  if (action === 'rollback') return print(registry.rollback(request,identity))
  if (action === 'disable') return print(registry.disable(identity))
  if (action === 'evaluate') {
    if (registry.active?.proof !== request) throw Error('Select the exact approved tool')
    const assessment = evaluateTool(registry.active,await jsonInput())
    const result = registry.evaluate(assessment,identity)
    print(result)
    if (!assessment.quality) throw Error('Comparison failed. Tool quarantined')
    return
  }
  const path = join(directory,name + '.runs.jsonl')
  if (action === 'show') {
    const selected = request === undefined ? registry.latest : registry.versions.find(v => String(v.revision) === request)
    if (!selected) throw Error('Unknown tool revision')
    const {inputs,holdoutInputs,...visible} = selected
    return print({...visible,stage:registry.disabled ? 'retired' : selected.stage,
      active:selected === registry.active,activeRevision:registry.active?.revision ?? null,
      history:registry.history,...measurements(path,registry,selected)})
  }
  const tool = registry.active
  if (!tool || (request !== undefined && request !== tool.proof)) throw Error('No matching approved active tool')
  const text = await input(maxBytes)
  if (text.includes('\0')) throw Error('Expected UTF-8 lines')
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  const started = performance.now()
  const output = asText(transform(tool.steps,lines))
  const current = readTool(directory,name)
  if (current.active?.proof !== tool.proof || current.last !== registry.last) throw Error('Tool changed during use')
  const event = {at:new Date().toISOString(),session:identity.session,agent:identity.agent,
    proof:tool.proof,revision:tool.revision,inputBytes:Buffer.byteLength(text),outputBytes:Buffer.byteLength(output),
    durationMs:Math.round(performance.now()-started)}
  const fd = openStateLog(path)
  try { writeFileSync(fd,JSON.stringify(event) + '\n') } finally { closeSync(fd) }
  process.stdout.write(output)
}
