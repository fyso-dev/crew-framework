import { fork, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { events } from '../../src/events.js'
import { readJson, UsageError } from '../lib/harness.mjs'
import { exportEvidence } from './export.mjs'
import { executable } from './isolation.mjs'
import { claudeEffort, claudeModel } from './provider.mjs'

const phases = {
  planning: ['Planificación', 'Planificador', 'plan'],
  attempt: ['Implementación', 'Desarrollador', 'worker'],
  verifying: ['Controles', 'Factory'],
  reviewing: ['Revisión', 'Revisor', 'review'],
  grading: ['Aceptación', 'Laboratorio'],
}
const now = () => new Date().toISOString()

// Resolve the desktop launcher before the experiment removes the caller's environment.
export function browserCommand() {
  const env = {}
  for (const key of ['HOME', 'PATH', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  try {
    return { path: executable(process.platform === 'darwin' ? 'open' : 'xdg-open'), env }
  } catch {
    return null
  }
}

function launch(browser, url, server) {
  console.error('Crew en vivo · ' + url)
  return new Promise(resolve => {
    const timer = setTimeout(done, 5000)
    function done() {
      clearTimeout(timer)
      server.off('message', done)
      resolve()
    }
    function manual() {
      console.error('Abrí el enlace de Crew en el navegador para seguir la ejecución.')
      done()
    }
    if (!browser) return manual()
    server.once('message', done)
    const opener = spawn(browser.path, [url], { env: browser.env, stdio: 'ignore' })
    opener.on('error', manual)
    opener.on('exit', code => { if (code) manual() })
    opener.unref()
  })
}

function connect(server, feed) {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new UsageError('No se pudo iniciar Crew en modo de lectura.'))
    server.once('error', failed)
    server.once('exit', failed)
    server.once('message', port => {
      if (!Number.isInteger(port)) return failed()
      resolve('http://127.0.0.1:' + port + '/')
    })
    server.send({ feed })
  })
}

// Keep the original Factory journal private. Only the observed transitions enter the Crew feed.
function watch(box, id, transition, warn) {
  const directory = join(box.repo, '.git', 'crew-runs')
  let position = 0
  const poll = () => {
    let history
    try { history = events(directory, id) } catch { return warn() }
    for (const event of history.slice(position)) {
      if (event.id !== id || !Number.isFinite(Date.parse(event.time))) continue
      if (Object.hasOwn(phases, event.type)) transition(event.type, event.time)
      if (event.type === 'check-failed') transition('rejected', event.time)
      if (event.type === 'review-verdict' && ['approved', 'changes-requested'].includes(event.verdict)) {
        transition(event.verdict, event.time)
      }
    }
    position = history.length
  }
  const timer = setInterval(poll, 250)
  return () => {
    clearInterval(timer)
    poll()
  }
}

// Each actual Factory run owns a ticket. Each stage invocation has a separate conversation key.
// The provider's own session id stays private, as in the sealed receipts.
function startRun(feed, slot, item, config, log, send, warn) {
  const task = slot.runId
  const provider = config.provider === 'fixture' ? 'Simulación' : config.provider === 'claude' ? 'Claude Code' : 'Codex'
  const side = slot.arm === 'baseline' ? 'Base' : 'Candidata'
  const inventory = config.suite === 'inventario'
  const memory = slot.memory === 'on' ? 'Con memoria' : 'Sin memoria'
  const reference = inventory ? [slot.ticket, memory, item.headline] :
    [item.id, side, slot.commit.slice(0, 8)]
  const steps = Object.values(phases).map(([status, agent]) => ({ status, agent, retryable: false }))
  const routes = Object.values(phases).map(([, , role]) => role ? {
    provider, model: config.models?.[role] ?? config.model,
    ...(config.provider === 'claude' && { effort: claudeEffort(role) }),
  } : null)
  const createdAt = now()
  const flow = { task, session: task, flow: 'Lab · ' + (inventory ? slot.ticket + ' · ' + memory : item.id),
    runId: task, createdAt, updatedAt: createdAt,
    status: 'starting', step: 1, steps, routes, timeline: [], after: [], completionJobs: [], version: config.harness }
  const ticket = { session: task, steps: [], blocked: [] }
  feed.progress.push(ticket)
  feed.flows.push(flow)
  feed.currentTask = task
  feed.flowOwned[task] = true
  feed.taskRefs[task] = [...reference, provider, slot.repeat > 1 && 'Par ' + slot.repeat].filter(Boolean).join(' · ')
  feed.flowTemplates[flow.flow] = steps
  feed.flowVersions[flow.flow] = flow.version

  let box, step, record, calls = 0
  function message(text, time) {
    step.lastActivity = Date.parse(time)
    feed.events.push({ ...record, type: 'message', time, text })
  }
  function event(event, at) {
    flow.updatedAt = at
    const row = { event, step: flow.step, at, session: task, sessionId: record.sessionId, agent: step.agent }
    flow.timeline.push(row)
    try { appendFileSync(log, JSON.stringify(row) + '\n') } catch { warn() }
  }
  function end(status, at) {
    if (!step?.live) return
    step.end = Date.parse(at)
    step.live = false
    step.failed = status !== 'succeeded'
    const route = routes[flow.step - 1]
    if (route && box && config.provider !== 'fixture') {
      const prefix = join(box.root, String(calls))
      const result = readJson(prefix + '.provider')
      const usage = readJson(prefix + '.usage')
      if (claudeModel(result?.model)) route.model = result.model
      const details = [route.model, Number.isSafeInteger(usage?.input) && usage.input + ' tokens de entrada',
        Number.isSafeInteger(usage?.output) && usage.output + ' de salida'].filter(Boolean)
      if (result && details.length) message(details.join(' · '), at)
    }
    event(status, at)
  }
  function transition(kind, at) {
    const verdict = { approved: 'Revisión aprobada', 'changes-requested': 'El revisor pidió cambios',
      rejected: 'Fallaron los controles visibles' }
    if (Object.hasOwn(verdict, kind)) {
      if (step?.live) {
        end(kind === 'approved' ? 'succeeded' : 'rejected', at)
        message(verdict[kind], at)
        send()
      }
      return
    }
    end('succeeded', at)
    const [label, agent, role] = phases[kind]
    flow.status = 'running'
    flow.step = Object.keys(phases).indexOf(kind) + 1
    const route = routes[flow.step - 1]
    if (role) calls++
    const sessionId = randomUUID()
    record = { session: task, sessionId, agent, provider: role ? provider : 'Node.js', action: 'lab' }
    step = { action: label, group: sessionId, agent, provider: record.provider, start: Date.parse(at),
      live: true, conversationId: sessionId, exact: true, overlap: [] }
    ticket.steps.push(step)
    feed.events.push({ ...record, type: 'activity', marker: true, text: '', time: at })
    const title = [label, record.provider, route?.model, route?.effort].filter(Boolean).join(' · ')
    const detail = kind === 'planning' ? (inventory ? memory + ' · ' : '') + item.request : kind === 'attempt' ? item.task.files.join(', ') :
      kind === 'verifying' ? item.task.checks.map(command => command.join(' ')).join('\n') : ''
    message([title, detail].filter(Boolean).join('\n\n'), at)
    event('running', at)
    send()
  }
  function received(run) {
    const at = run.finishedAt
    const checks = Object.entries(run.checks ?? {})
    const result = run.accepted === null ? 'Incompleta' : run.accepted ? 'Aceptada' : 'Rechazada'
    const score = checks.length ? ' · ' + checks.filter(([, ok]) => ok).length + '/' + checks.length + ' controles externos' : ''
    flow.status = run.accepted ? 'completed' : 'blocked'
    flow.updatedAt = at
    if (!run.accepted) flow.reason = result + ' · ' + run.reason
    if (step) {
      end(run.accepted === null ? 'blocked' : run.accepted ? 'succeeded' : 'rejected', at)
      if (inventory) message(run.recall ? 'Lección de T03 recuperada para el plan' : 'Sin lección recuperada', at)
      if (checks.length) message(checks.map(([key, ok]) => '- ' + (ok ? '✓ ' : '✗ ') + item.acceptance[key]).join('\n'), at)
      message(result + score + (run.accepted ? '' : ' · ' + run.reason), at)
    }
    send()
  }
  return {
    watch(workspace) {
      box = workspace
      return watch(box, task, transition, warn)
    },
    grading() { transition('grading', now()) },
    received,
  }
}

export async function openLab(dir, item, plan, browser) {
  const inventory = plan.config.suite === 'inventario'
  const { ticket } = inventory ? await import('./inventory/case.mjs') : {}
  const render = inventory ? (await import('./inventory/presentation.mjs')).exportSuite : exportEvidence
  const log = openSync(join(dir, 'progress.jsonl'), 'wx', 0o600)
  const feed = { events: [], progress: [], flows: [], usage: {}, flowOwned: {}, taskRefs: {},
    flowTemplates: {}, flowVersions: {} }
  const server = fork(new URL('./ui-server.mjs', import.meta.url), {
    cwd: dir, execArgv: [], env: { PATH: process.env.PATH }, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let warned = false
  function warn() {
    if (!warned) console.error('Se interrumpió el seguimiento en Crew. Consultá los recibos con --report.')
    warned = true
  }
  function send(report) {
    if (!server.connected) return warn()
    server.send({ feed, report }, error => { if (error) warn() })
  }
  function close() {
    closeSync(log)
    if (server.connected) server.disconnect()
    server.unref()
  }
  const begin = slot => startRun(feed, slot, inventory ? ticket(slot.ticket) : item, plan.config, log, send, warn)
  let current = begin(plan.slots[0])
  try {
    const url = await connect(server, feed)
    await launch(browser, url + '#' + new URLSearchParams({ ticket: feed.currentTask }), server)
  } catch (error) {
    close()
    throw error
  }
  server.on('error', warn)
  function start(slot) {
    if (slot.runId !== feed.currentTask) current = begin(slot)
    send()
    return current
  }
  function finish(report) {
    feed.finished = true
    const target = join(dir, 'informe')
    let html
    try {
      render(report, target)
      html = readFileSync(join(target, 'report.html'), 'utf8')
      feed.reportReady = true
    } catch {
      console.error('No se pudo generar el informe para Crew. Los recibos siguen disponibles con --report.')
    }
    // A large report can still be in transit when the producer disconnects.
    if (!server.connected) return warn()
    return new Promise(resolve => {
      const timer = setTimeout(failed, 3000)
      function done() {
        clearTimeout(timer)
        server.off('message', received)
        server.off('disconnect', failed)
        resolve()
      }
      function failed() { warn(); done() }
      function received(message) { if (message === 'finished') done() }
      server.on('message', received)
      server.once('disconnect', failed)
      send(html)
    })
  }
  return { start, received: run => current.received(run), finish, close }
}
