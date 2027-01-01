// The one cheap-model call behind every short description (operator threads, agent sessions): `claude -p --model haiku` with the
// CLI's own login, no tools, nothing persisted. A single shared queue (concurrency 1) and an hourly cap protect the spend.
import {spawn} from 'node:child_process'
import {mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {withoutIssueToken} from './issue-origin.mjs'
import {claudeBinary,harnessEnv} from './operator.mjs'

export const summaryModel = 'haiku'
const timeoutMs = 60000
const capEnv = Number(process.env.CREW_SUMMARY_PER_HOUR)
export const summaryHourlyCap = Number.isInteger(capEnv) && capEnv > 0 ? capEnv : 60
export const summaryInputChars = 4000
export const summaryStats = {calls:0,failures:0,capped:0,ms:0,costUsd:0}
const calls = []
let chain = Promise.resolve(), cwd

// Over-long model output is cut at a word boundary with an ellipsis, never mid-word.
const fit = (value,max) => {
  const text = clean(value,10000)
  if (text.length <= max) return text
  const head = text.slice(0,max-1), space = head.lastIndexOf(' ')
  return (space > max*.6 ? head.slice(0,space) : head).replace(/[\s,;:.-]+$/,'') + '…'
}
export const clean = (value,max) => String(value ?? '').replace(/\s+/g,' ').trim().slice(0,max)

const system = 'Describes conversaciones de un proyecto de software (hilos con un operador o sesiones de agentes). Responde SOLO con un objeto JSON de una línea, sin texto extra ni bloques de código: ' +
  '{"title":"...","summary":"..."}. "title": tema en español, máximo 60 caracteres, sin punto final (ej: "Protocolo de merge y aprendizaje"). ' +
  '"summary": estado actual o próximo paso en español, máximo 140 caracteres (ej: "Flujos 6769 y 6750 relanzados; esperan publicación. Falta tu OK para push."). ' +
  'Mensajes cortos del usuario ("si", "2") son solo contexto: describe el tema real.'

function parse(result) {
  const match = /\{[\s\S]*\}/.exec(String(result ?? ''))
  if (!match) return null
  try {
    const value = JSON.parse(match[0])
    const title = fit(value.title,60), summary = fit(value.summary,140)
    return title ? {title,summary} : null
  } catch { return null }
}

function ask(input,env,signal) {
  return new Promise(resolve => {
    cwd ??= (() => { const dir = join(tmpdir(),'crew-thread-summary'); mkdirSync(dir,{recursive:true}); return dir })()
    const args = ['-p','--model',summaryModel,'--effort','low','--output-format','json','--no-session-persistence','--tools','',
      '--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--disable-slash-commands','--system-prompt',system]
    const started = Date.now()
    let out = '', done = false
    const child = spawn(claudeBinary(env),args,{cwd,env:harnessEnv(env),stdio:['pipe','pipe','ignore']})
    const finish = value => {
      if (done) return
      done = true; clearTimeout(timer); signal?.removeEventListener('abort',stop)
      const ms = Date.now()-started
      summaryStats.calls++; summaryStats.ms += ms
      if (!value) summaryStats.failures++
      resolve({value,ms})
    }
    const stop = () => { child.kill('SIGKILL'); finish(null) }
    const timer = setTimeout(stop,timeoutMs)
    signal?.addEventListener('abort',stop,{once:true}) // the server closed: nobody is left to read the answer
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk => { if (out.length < 200000) out += chunk })
    child.on('error',() => finish(null))
    child.on('close',code => {
      if (code !== 0) return finish(null)
      try {
        const envelope = JSON.parse(out)
        const parsed = envelope.is_error ? null : parse(envelope.result)
        const cost = Number(envelope.total_cost_usd)
        if (Number.isFinite(cost)) summaryStats.costUsd += cost
        finish(parsed && {...parsed,...(Number.isFinite(cost) ? {cost} : {})})
      } catch { finish(null) }
    })
    child.stdin.on('error',() => {})
    child.stdin.end(input)
  })
}

/** Shared queue, concurrency 1. Resolves {title,summary,ms,cost?}, {capped:true} when the hourly cap is spent, or null on
 * failure or once `signal` aborts: a queued call then never starts and a running one is killed. */
export function runSummary({kind,id,input,state,env = process.env,signal}) {
  const turn = chain.then(async () => {
    const childEnv = await withoutIssueToken(state,env)
    if (signal?.aborted) return null // checked last: the server may have closed while this call waited its turn
    const now = Date.now()
    while (calls.length && now-calls[0] > 3600000) calls.shift()
    if (calls.length >= summaryHourlyCap) { summaryStats.capped++; return {capped:true} }
    calls.push(now)
    const {value,ms} = await ask(String(input).slice(0,summaryInputChars),childEnv,signal)
    console.error(`Crew summary [${kind} ${String(id).slice(0,8)}] ${value ? 'ok' : 'failed'} ${ms} ms${value?.cost !== undefined ? ' $' + value.cost.toFixed(5) : ''} (${calls.length}/${summaryHourlyCap} this hour)`)
    return value && {...value,ms}
  })
  chain = turn.catch(() => { /* The caller gets the failure; this only keeps the chain alive. */ })
  return turn
}
