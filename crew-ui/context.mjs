import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, createReadStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { bounded, readsSecrets } from './redact.mjs'

const privateRead = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const bytes = Buffer.byteLength
const maxInput = 8 * 1024 * 1024

function directory(parent, name) {
  const path = join(parent, name)
  if (!lstatSync(parent).isDirectory()) throw Error('Invalid Crew directory')
  try { mkdirSync(path, {mode:0o700}) } catch (error) { if (error.code !== 'EEXIST') throw error }
  if (!lstatSync(path).isDirectory()) throw Error('Invalid context directory')
  return path
}

function record(folder, data) {
  const fd = openSync(join(folder,'metrics.jsonl'), constants.O_WRONLY | constants.O_APPEND |
    constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  try { writeSync(fd, JSON.stringify({...data, time:new Date().toISOString()}) + '\n') }
  finally { closeSync(fd) }
}

export function recentMetrics(folder) {
  let fd
  try {
    fd = openSync(join(folder,'metrics.jsonl'),privateRead)
    const stat = fstatSync(fd)
    if (!stat.isFile()) return []
    const buffer = Buffer.alloc(Math.min(stat.size, 512 * 1024))
    const start = stat.size - buffer.length
    const length = readSync(fd,buffer,0,buffer.length,start)
    return buffer.subarray(0,length).toString().split('\n').slice(start ? 1 : 0,-1).flatMap(line => {
      try { return [JSON.parse(line)] } catch { return [] }
    })
  } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  finally { if (fd !== undefined) closeSync(fd) }
}

export function metricsSummary(events) {
  const runs = events.filter(event => event.kind === 'run')
  const ids = new Set(runs.map(run => run.id))
  const reads = events.filter(event => event.kind === 'read' && ids.has(event.id))
  const sum = (rows,key) => rows.reduce((total,row) => total + row[key],0)
  return {runs:runs.length, raw:sum(runs,'raw'), sent:sum(runs,'sent'), recovered:sum(reads,'sent'),
    reads:reads.length, rtk:runs.filter(run => run.filter.startsWith('rtk')).length}
}

export function policy(agent, kind, history) {
  const prior = history.filter(row => row.kind === 'run' && row.agent === agent && row.operation === kind).slice(-5)
  const reopened = new Set(history.filter(row => row.kind === 'read').map(row => row.id))
  const needsDetail = prior.filter(row => reopened.has(row.id)).length >= 3
  if (kind === 'diff' && /^(alex|crisol-ui|vigia-ui|reviewer|qa)$/i.test(agent)) return 'full'
  if (needsDetail) return 'expanded'
  return /^(workflow|coordinator|compas-ui|okr-coordinator)$/.test(agent) ? 'brief' : 'standard'
}

function operation(args) {
  if (args[0].split('/').at(-1) === 'git' && args.some(arg => ['diff','show'].includes(arg))) return 'diff'
  if (args[0] === 'git' && args[1] === 'log') return 'history'
  if (['rg','grep','find'].includes(args[0])) return 'search'
  if (args.some(arg => /^(--test|test|vitest|pytest|jest|playwright|test:.*)$/.test(arg))) return 'tests'
  return 'log'
}

export function summarize(raw, kind, mode, code) {
  const budget = {brief:1600,standard:4500,expanded:12000}[mode]
  if (mode === 'full' || raw.length <= budget || raw.includes(0)) return null
  const text = raw.toString('utf8').replace(/\x1b\[[0-9;]*m/g,'')
  const lines = text.split('\n')
  let result
  let filter = 'crew-' + kind
  if (code !== 0 || kind === 'tests') {
    const totals = lines.filter(line => /^(?:\s*[#ℹ]?\s*(?:tests?|suites|pass|fail|skipped|cancelled|todo|duration_ms)\b|.*\b\d+ (?:passed|failed|skipped)\b|\s*(?:Test Files|Tests:|Test Suites:|BUILD (?:SUCCESSFUL|FAILED)))/i.test(line))
    const first = lines.findIndex(line => /(?:^not ok|✖|❯|\berror\b|\bFAIL(?:ED)?\b|exception)/i.test(line) && !/fail(?:ed)?[: ]+0\b/i.test(line))
    const failure = first < 0 ? [] : lines.slice(Math.max(first-2,0),first+12)
    result = [...new Set([...failure,...lines.slice(-10),...totals.slice(-15)])].join('\n')
    filter = 'crew-checks'
  } else if (kind === 'diff' || kind === 'log') {
    const args = kind === 'diff' ? ['diff','-'] : ['log']
    const output = spawnSync('rtk',args,{input:raw,encoding:'utf8',timeout:5000,maxBuffer:maxInput})
    if (output.status === 0 && output.stdout.trim() && bytes(output.stdout) < raw.length) {
      result = output.stdout
      filter = 'rtk-' + kind
    }
  } else if (kind === 'history') {
    result = text.split(/^commit /m).slice(1).map(block => {
      const subject = block.match(/^    (.+)$/m)?.[1]
      return subject ? block.slice(0,12) + ' ' + subject : ''
    }).filter(Boolean).join('\n')
  }
  return {filter, text:bounded(result?.trim() || text,budget)}
}

async function emit(chunk) {
  if (!process.stdout.write(chunk)) await once(process.stdout, 'drain')
}

async function retrieve(folder, ticket, [id,from,to,...extra]) {
  if (!/^[a-f0-9]{24}$/.test(id ?? '') || extra.length) throw Error('Expected context ID and optional line range')
  const start = Number(from ?? 1)
  const end = Number(to ?? Number.MAX_SAFE_INTEGER)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) throw Error('Invalid line range')
  const dir = directory(folder,ticket)
  const path = join(dir,id + '.log')
  if (!lstatSync(path).isFile()) throw Error('Invalid result')
  const input = createReadStream(path,{flags:privateRead})
  let sent = 0
  try {
    if (!from) {
      for await (const chunk of input) {
        sent += chunk.length
        await emit(chunk)
      }
    } else {
      let number = 0
      for await (const line of createInterface({input,crlfDelay:Infinity})) {
        if (++number >= start) {
          sent += bytes(line) + 1
          await emit(line + '\n')
        }
        if (number >= end) break
      }
    }
  } finally { input.destroy() }
  record(folder,{kind:'read',id,sent})
}

async function run(workspace,ticket,action,args) {
  if (!/^ETP-\d+$/.test(ticket)) throw Error('Invalid ticket')
  const folder = directory(directory(join(workspace,'.crew'),'optimization'),'context')
  if (action === 'show') return retrieve(folder,ticket,args)
  const [label,...command] = args
  if (!label || !command.length || readsSecrets(command.join(' '))) throw Error('Use context only for non-sensitive commands')
  const agent = process.env.CREW_AGENT ?? 'EtendoAgent'
  const kind = operation(command)
  const mode = policy(agent,kind,recentMetrics(folder))
  const id = randomBytes(12).toString('hex')
  const path = join(directory(folder,ticket),id + '.log')
  const fd = openSync(path,'wx',0o600)
  const cli = join(workspace,'.crew/toolchain/node_modules/.bin/crew')
  let child
  try {
    child = spawnSync(cli,['run','--state-root',workspace,'--cwd',process.cwd(),label,...command],
      {stdio:['inherit',fd,fd]})
  } finally { closeSync(fd) }
  if (child.error) throw child.error
  const code = child.status ?? 1
  process.exitCode = code
  const raw = lstatSync(path).size
  const hint = 'exit=' + code + ' · ' + raw + ' B · bin/crew ' + ticket + ' show ' + id + ' [first last]\n'
  let sent = raw
  let filter = 'full'
  let preview
  if (raw > maxInput && mode !== 'full') {
    const input = openSync(path,privateRead)
    try {
      const end = Buffer.alloc(3500)
      readSync(input,end,0,end.length,raw-end.length)
      preview = {text:bounded(end.toString(),3200),filter:'crew-tail'}
    } finally { closeSync(input) }
  } else if (mode !== 'full') {
    preview = summarize(readFileSync(path),kind,mode,code)
  }
  const message = preview && hint + preview.text + '\n'
  if (message && bytes(message) < raw) {
    process.stdout.write(message)
    sent = bytes(message)
    filter = preview.filter
  } else {
    for await (const chunk of createReadStream(path)) await emit(chunk)
  }
  record(folder,{kind:'run',id,ticket,agent,operation:kind,mode,filter,code,raw,sent})
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [, ,workspace,ticket,action,...args] = process.argv
  run(workspace,ticket,action,args).catch(error => {
    console.error('Crew context:',error.code ?? error.message)
    process.exitCode ||= 1
  })
}
