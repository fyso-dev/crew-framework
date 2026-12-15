import { once } from 'node:events'
import { isUtf8 } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, createReadStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync, writeSync } from 'node:fs'
import { constants as osConstants } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { bounded, readsSecrets, redact } from './redact.mjs'

const privateRead = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const bytes = Buffer.byteLength
const maxInput = 8 * 1024 * 1024
const sessionId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/
const etendoTicket = /^ETP-\d+$/
const budgets = {brief:1600, standard:4500, expanded:12000}

function directory(parent, name, {create = true, privateMode = true} = {}) {
  const path = join(parent, name)
  if (create) {
    try { mkdirSync(path, {mode:0o700}) } catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const stat = lstatSync(path)
  if (!stat.isDirectory() || (stat.mode & (privateMode ? 0o077 : 0o022))) throw Error('Unsafe context directory')
  return path
}

function contextFolder(stateRoot, create) {
  const state = directory(stateRoot, '.crew', {create:false, privateMode:false})
  const optimization = directory(state, 'optimization', {create, privateMode:false})
  return directory(optimization, 'context', {create})
}

function openPrivate(path, flags = privateRead) {
  const fd = openSync(path, flags, 0o600)
  const stat = fstatSync(fd)
  if (stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077)) return fd
  closeSync(fd)
  throw Error('Unsafe context file')
}

function record(folder, data) {
  const fd = openPrivate(join(folder,'metrics.jsonl'), constants.O_WRONLY | constants.O_APPEND |
    constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try { writeSync(fd, JSON.stringify({...data, time:new Date().toISOString()}) + '\n') }
  finally { closeSync(fd) }
}

export function recentMetrics(folder) {
  let fd
  try {
    fd = openPrivate(join(folder,'metrics.jsonl'))
    const stat = fstatSync(fd)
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

function subcommand(args) {
  let index = 1
  while (args[index]?.startsWith('-')) {
    const option = args[index++]
    if (['-C','-c','--git-dir','--work-tree','--namespace','--config-env','--repo','-R'].includes(option)) index++
  }
  return args[index] ?? ''
}

function operation(args) {
  const program = basename(args[0])
  if (program === 'git') {
    const action = subcommand(args)
    if (['diff','show'].includes(action)) return 'diff'
    if (action === 'log') return 'history'
    if (['ls-files','ls-tree','status','grep'].includes(action)) return 'search'
  }
  if (['rg','grep','find','ls','fd','tree'].includes(program)) return 'search'
  if (args.some(arg => /^(--test|test|vitest|pytest|jest|playwright|test:.*)$/.test(arg))) return 'tests'
  return 'log'
}

export function summarize(raw, kind, mode, code) {
  const budget = budgets[mode]
  if (mode === 'full' || raw.length <= budget || raw.includes(0) || !isUtf8(raw)) return null
  const text = raw.toString('utf8').replace(/\x1b\[[0-9;]*m/g,'')
  let result
  let filter = 'crew-' + kind
  if (code !== 0 || kind === 'tests') {
    const lines = text.split('\n')
    const totals = lines.filter(line => /^(?:\s*[#ℹ]?\s*(?:tests?|suites|pass|fail|skipped|cancelled|todo|duration_ms)\b|.*\b\d+ (?:passed|failed|skipped)\b|\s*(?:Test Files|Tests:|Test Suites:|BUILD (?:SUCCESSFUL|FAILED)))/i.test(line))
    const first = lines.findIndex(line => /(?:^not ok|✖|❯|\berror\b|\bFAIL(?:ED)?\b|exception)/i.test(line) && !/fail(?:ed)?[: ]+0\b/i.test(line))
    const failure = first < 0 ? [] : lines.slice(Math.max(first-2,0),first+12)
    result = [...new Set([...failure,...lines.slice(-10),...totals.slice(-15)])].join('\n')
    filter = 'crew-checks'
  } else if (kind === 'diff' || kind === 'log') {
    const args = kind === 'diff' ? ['diff','-'] : ['log']
    const output = !readsSecrets(text) && redact(text) === text && spawnSync('rtk',args,{
      input:raw, encoding:'utf8', timeout:5000, killSignal:'SIGKILL', maxBuffer:maxInput,
      env:{...process.env, RTK_TEE:'0', RTK_RECALL:'0', RTK_NO_TOML:'1', RTK_TELEMETRY_DISABLED:'1'},
    })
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

function ticketDirectory(folder, ticket, create) {
  // Preserve the existing Etendo directories. Hash generic IDs so even a
  // case-insensitive filesystem keeps case variants in different directories.
  const name = etendoTicket.test(ticket) ? ticket : 'session-' + createHash('sha256').update(ticket).digest('hex')
  return directory(folder, name, {create})
}

async function retrieve(folder, ticket, [id,from,to,...extra]) {
  if (!/^[a-f0-9]{24}$/.test(id ?? '') || extra.length) throw Error('Expected context ID and optional line range')
  const start = Number(from ?? 1)
  const end = Number(to ?? Number.MAX_SAFE_INTEGER)
  if ([from,to].some(value => value !== undefined && !/^[0-9]+$/.test(value)) ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) throw Error('Invalid line range')
  const dir = ticketDirectory(folder, ticket, false)
  const fd = openPrivate(join(dir, id + '.log'))
  const input = createReadStream(null, {fd})
  let sent = 0
  let line = 1
  for await (const chunk of input) {
    let startOffset = 0
    let endOffset = chunk.length
    if (from !== undefined) {
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) {
        if (line < start) startOffset = i + 1
        if (++line > end) {
          endOffset = i + 1
          break
        }
      }
    }
    if (line >= start && endOffset > startOffset) {
      const selected = chunk.subarray(startOffset, endOffset)
      await emit(selected)
      sent += selected.length
    }
    if (line > end) break
  }
  record(folder,{kind:'read',id,ticket,sent})
}

export function showContext(stateRoot, ticket, args) {
  if (typeof ticket !== 'string' || !sessionId.test(ticket)) throw Error('Invalid Crew session')
  return retrieve(contextFolder(stateRoot, false), ticket, args)
}

function validateCommand(command, legacy) {
  if (!command[0]) throw Error('Expected a context label and executable')
  const input = command.join(' ')
  if (readsSecrets(input)) throw Error('Use context only for direct, non-sensitive commands')
  if (legacy) return
  const program = basename(command[0])
  const credentialTools = /^(?:env|printenv|set|export|op|security|pass|vault|secret-tool|gpg|ssh-add)$/
  const inlineCode = /^(?:sh|bash|dash|zsh|fish|ksh|node|bun|deno|python[\d.]*|perl|ruby|php|pwsh)$/.test(program) &&
    command.slice(1).some(arg => /^-[a-z]*[cepr]|^--(?:eval|print|command)(?:=|$)/i.test(arg))
  const action = subcommand(command)
  const credentialAction = (program === 'git' && /^(?:credential|config)/.test(action)) ||
    (['gh','glab','aws','gcloud','az'].includes(program) && /^(?:auth|configure|secrets?|secretsmanager|keyvault)$/.test(action)) ||
    (['docker','podman','npm'].includes(program) && /^(?:login|token)$/.test(action)) ||
    (['kubectl','oc'].includes(program) && command.slice(1).some(arg => /^secrets?(?:[/.]|$)/.test(arg)))
  const credentialArgs = /(?:^|\s)--(?:password|passwd|token|secret|client-secret|api-key|access-key|private-key|credentials|user)(?:[=\s]|$)|(?:^|[\s/])(?:\.git-credentials|\.docker\/config\.json|\.kube\/config|\.ssh\/|\.crew\/optimization\/context\b|proc\/[^\s/]+\/environ\b)/i
  if (credentialTools.test(program) || inlineCode || credentialAction || credentialArgs.test(input) ||
      redact(input) !== input) {
    throw Error('Use context only for direct, non-sensitive commands')
  }
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

export async function captureContext({stateRoot, ticket, agent, command, cli}, launch) {
  const legacy = cli === undefined
  if (typeof ticket !== 'string' || !sessionId.test(ticket)) throw Error('Invalid Crew session')
  validateCommand(command, legacy)
  const folder = contextFolder(stateRoot, true)
  if (!legacy) {
    // The rule covers the original output and the measurements, including in existing projects.
    try { writeFileSync(join(folder, '.gitignore'), '*\n', {flag:'wx', mode:0o600}) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const kind = operation(command)
  const mode = policy(agent,kind,recentMetrics(folder))
  const id = randomBytes(12).toString('hex')
  const dir = ticketDirectory(folder, ticket, true)
  const fd = openSync(join(dir, id + '.log'), 'wx+', 0o600)
  try {
    const code = await launch(fd)
    try {
      await publishResult({stateRoot, ticket, agent, cli, folder, id, fd, kind, mode, code})
    } catch (error) {
      console.error('Crew context:', error.code ?? error.message)
    }
    return code
  } finally { closeSync(fd) }
}

async function publishResult({stateRoot, ticket, agent, cli, folder, id, fd, kind, mode, code}) {
  const raw = fstatSync(fd).size
  const show = cli === undefined ? 'bin/crew ' + ticket + ' show' :
    'node ' + shellQuote(cli) + ' show --state-root ' + shellQuote(stateRoot)
  const hint = 'exit=' + code + ' · ' + raw + ' B · ' + show + ' ' + id + ' [first last]\n'
  let preview
  if (mode !== 'full' && raw > budgets[mode]) {
    const size = raw > maxInput ? 3500 : raw
    const buffer = Buffer.alloc(size)
    const length = readSync(fd, buffer, 0, size, raw - size)
    const excerpt = buffer.subarray(0, length)
    if (raw > maxInput) {
      if (!excerpt.includes(0) && isUtf8(excerpt)) preview = {text:bounded(excerpt.toString(),3200),filter:'crew-tail'}
    } else {
      preview = summarize(excerpt,kind,mode,code)
    }
  }
  const message = preview && hint + preview.text + '\n'
  let sent = 0
  let filter = 'full'
  if (message && bytes(message) < raw) {
    await emit(message)
    sent = bytes(message)
    filter = preview.filter
  } else if (raw) {
    for await (const chunk of createReadStream(null, {fd, start:0, autoClose:false})) {
      await emit(chunk)
      sent += chunk.length
    }
  }
  record(folder,{kind:'run',id,ticket,agent,operation:kind,mode,filter,code,raw,sent})
}

async function run(workspace,ticket,action,args) {
  if (!etendoTicket.test(ticket)) throw Error('Invalid ticket')
  if (action === 'show') return retrieve(contextFolder(workspace, false), ticket, args)
  const [label,...command] = args
  if (!label) throw Error('Expected a context label')
  const cli = join(workspace,'.crew/toolchain/node_modules/.bin/crew')
  process.exitCode = await captureContext({stateRoot:workspace, ticket, agent:process.env.CREW_AGENT ?? 'EtendoAgent', command}, fd => {
    const child = spawnSync(cli,['run','--state-root',workspace,'--cwd',process.cwd(),label,...command],
      {stdio:['inherit',fd,fd]})
    if (child.error) throw child.error
    return child.status ?? (child.signal ? 128 + osConstants.signals[child.signal] : 1)
  })
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [, ,workspace,ticket,action,...args] = process.argv
  run(workspace,ticket,action,args).catch(error => {
    console.error('Crew context:',error.code ?? error.message)
    process.exitCode ||= 1
  })
}
