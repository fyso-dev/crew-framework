import { setTimeout as delay } from 'node:timers/promises'
import { events, latestPhase, runIds } from './events.js'
import { taskStages } from './monitor.js'
import { publicationStatus } from './publication.js'
import { runState } from './run-state.js'

const running = new Set(['starting', 'active', 'running'])
const finished = new Set(['accepted', 'completed', 'review', 'merged'])
// Pauses that leave the current step unfinished without it having failed.
const harmlessPauses = new Set(['operator', 'worker-launch-interrupted', 'candidate-changed', 'provider-error'])
const statuses = {
  starting: 'Iniciando', active: 'En ejecución', running: 'En ejecución', ready: 'Lista',
  paused: 'En pausa', interrupted: 'Interrumpida', failed: 'Falló', blocked: 'Bloqueada',
  intervention: 'Requiere intervención', 'awaiting-approval': 'Espera aprobación',
  review: 'Lista para revisar', pending: 'Pendiente', merged: 'Integrada', accepted: 'Aceptada',
  completed: 'Completada', waiting: 'En espera',
}
const marks = { done: '█', active: '▓', pending: '░', failed: '×' }
const colors = { '█': 32, '▓': 33, '░': 90, '×': 31 }
const clean = value => String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')

export function runBlocks(history) {
  const plan = history.find(event => event.type === 'plan')
  if (!plan) return []
  const block = (kind, label) => ({ kind, label: clean(label), state: 'pending' })
  const planning = plan.workflow ? [block('plan', 'Planificación')] : []
  const files = (plan.files ?? []).map(file => block('file', file))
  const checks = (plan.checks ?? []).map(command => block('check', [command].flat().join(' ')))
  const review = plan.workflow ? [block('review', 'Revisión')] : []
  const blocks = [...planning, ...files, ...checks, ...review]
  const set = (list, state) => list.forEach(item => { item.state = state })
  const activeBlocks = () => blocks.filter(item => item.state === 'active')
  let stage, workspace = false, next = 0

  // Only a step already in progress can be blamed. Planning is recorded before
  // the worktree exists, so an earlier failure belongs to its preparation.
  function fail() {
    set(activeBlocks(), stage === 'planning' && !workspace ? 'pending' : 'failed')
  }
  function verifying() {
    stage = 'verifying'
    set([...planning, ...files], 'done')
  }

  for (const event of history) {
    switch (event.type) {
      case 'workspace':
        workspace = true
        break
      case 'planning':
        stage = 'planning'
        set(planning, 'active')
        break
      case 'workflow-plan':
        set(planning, 'done')
        break
      case 'worker-preparing':
        stage = 'preparing'
        set(planning, 'done')
        break
      case 'attempt':
        stage = 'executing'
        next = 0
        set(planning, 'done')
        set([...files, ...checks, ...review], 'pending')
        break
      case 'scope':
        if (stage !== 'executing') break
        // Recorded paths identify files; labels are only for display.
        files.forEach((item, index) => {
          item.state = event.files?.includes(plan.files[index]) ? 'active' : 'pending'
        })
        break
      case 'verifying':
        verifying()
        next = 0
        break
      case 'check':
        verifying()
        if (checks[next]) checks[next].state = 'active'
        break
      case 'checked':
        if (checks[next]) checks[next++].state = 'done'
        break
      case 'check-failed': {
        const failed = checks[event.checkNumber - 1]
        if (failed) failed.state = 'failed'
        break
      }
      case 'reviewing':
        verifying()
        stage = 'reviewing'
        set(review, 'active')
        break
      case 'review-verdict':
        set(review, event.verdict === 'changes-requested' ? 'failed' : 'done')
        break
      case 'failed':
        fail()
        break
      case 'paused':
        if (!harmlessPauses.has(event.reason)) fail()
        set(activeBlocks(), 'pending')
        break
      case 'interrupted':
        set(activeBlocks(), 'pending')
        break
      case 'review':
        set(blocks, 'done')
        break
      case 'publication':
        if (event.status === 'merged') set(blocks, 'done')
        break
    }
  }
  return blocks
}

// East Asian wide and fullwidth ranges plus emoji take two terminal columns.
const wide = /[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{18d8f}\u{1aff0}-\u{1b2ff}\u{20000}-\u{3fffd}\p{Emoji_Presentation}]/u

function charWidth(char) {
  if (wide.test(char)) return 2
  // The emoji variation selector can widen the character before it.
  return char !== '\ufe0f' && /[\p{Mn}\p{Me}]/u.test(char) ? 0 : 1
}

const textWidth = text => [...text].reduce((sum, char) => sum + charWidth(char), 0)

function fit(text, width) {
  if (textWidth(text) <= width) return text
  if (width <= 0) return ''
  let result = '', used = 1
  for (const char of text) {
    used += charWidth(char)
    if (used > width) break
    result += char
  }
  return result + '…'
}

const has = (blocks, state) => blocks.some(item => item.state === state)
const mixed = blocks => has(blocks, 'failed') && has(blocks, 'active')

function cells(blocks, width) {
  if (!blocks.length) return fit('—', width)
  const size = Math.min(blocks.length, width)
  const starts = Array.from({ length: size }, (_, index) => Math.floor(index * blocks.length / size))
  const split = () => starts.map((start, index) => blocks.slice(start, starts[index + 1]))
  const summarize = group => ['failed', 'active', 'pending'].find(state => has(group, state)) ?? 'done'
  let groups = split()
  let states = groups.map(summarize)
  if (size > 1 && mixed(blocks) && !states.includes('active')) {
    // With a single failed group, move a boundary to separate both states.
    if (states.filter(state => state === 'failed').length === 1) {
      const shared = groups.findIndex(mixed)
      const offset = starts[shared]
      const first = state => offset + groups[shared].findIndex(item => item.state === state)
      const cut = Math.max(first('failed'), first('active'))
      starts.splice(shared || 1, 1)
      starts.push(cut)
      starts.sort((a, b) => a - b)
      groups = split()
      states = groups.map(summarize)
    }
    if (!states.includes('active')) {
      states[groups.findIndex(group => has(group, 'active'))] = 'active'
    }
  }
  return states.map(state => marks[state]).join('')
}

export function formatDefrag(runs, { columns = 80, rows = 24, color = false, at = new Date() } = {}) {
  if (columns < 1 || rows < 1) return ''
  const active = runs.filter(run => running.has(run.status)).length
  const done = runs.filter(run => run.finished ?? finished.has(run.status)).length
  const newest = run => Date.parse(run.time) || 0
  const sorted = [...runs].sort((a, b) =>
    running.has(b.status) - running.has(a.status) || newest(b) - newest(a))
  const room = Math.max(rows - 3, 0)
  const shown = sorted.slice(0, runs.length > room ? Math.max(room - 1, 0) : room)
  const hidden = runs.length - shown.length
  const paint = text => color ? text.replace(/[█▓░×]/g, mark => `\x1b[${colors[mark]}m${mark}\x1b[0m`) : text

  // Room for the failed and active markers, plus their separator, comes before the id.
  const markers = run => has(run.blocks, 'failed') + has(run.blocks, 'active')
  const needed = Math.max(0, ...shown.map(markers))
  const reserved = needed ? Math.max(columns - needed - 1, 0) : columns
  const suffixOf = run => {
    const status = clean(Object.hasOwn(statuses, run.status) ? statuses[run.status] : run.status?.replaceAll('-', ' '))
    return status + (run.attempt > 0 ? ' · intento ' + clean(run.attempt) : '')
  }
  const widest = Math.min(Math.max(0, ...shown.map(run => textWidth(clean(run.id)))),
    Math.max(1, Math.floor(columns * 0.35)), reserved)
  // Ids give up a few columns, down to eight, when that keeps a status and attempt whole.
  const spare = shown.map(run => columns - textWidth(suffixOf(run)) - Math.max(markers(run), 1) - 2)
  const idWidth = Math.min(widest, ...spare.filter(width => width >= Math.min(8, widest)))
  const lines = shown.map(run => {
    const short = fit(clean(run.id), idWidth)
    const id = short + ' '.repeat(idWidth - textWidth(short))
    const suffix = suffixOf(run)
    const free = Math.max(columns - (idWidth ? idWidth + 1 : 0), 0)
    // Cells group to keep the text whole. If it cannot fit anyway, it is shortened before the cells.
    const space = free - textWidth(suffix) - 1
    const width = space >= Math.max(markers(run), 1) ? space : Math.min(run.blocks.length || 1, 10, free)
    const bar = cells(run.blocks, width)
    const rest = fit(suffix, free - textWidth(bar) - 1)
    return paint(fit([id, bar, rest].filter(Boolean).join(' '), columns))
  })

  const blocks = runs.flatMap(run => run.blocks)
  const completed = blocks.filter(item => item.state === 'done').length
  // Multiply before dividing so exact values are not rounded down.
  const share = total => blocks.length ? Math.floor(completed * total / blocks.length) : 0
  const percent = blocks.length ? share(100) + '%' : '—'
  const size = blocks.length ? Math.max(0, Math.min(40, columns - 14)) : 0
  const filled = share(size)
  const progress = fit('Avance ' + (blocks.length ? '█'.repeat(filled) + '░'.repeat(size - filled) + (size ? ' ' : '') : 'sin datos ') + percent, columns)

  // Shorter forms keep the omitted count readable on narrow screens.
  const omitted = (...forms) => forms.find(text => textWidth(text) <= columns) ?? fit(forms.at(-1), columns)
  const short = [`+${hidden} sin mostrar`, `+${hidden}`]
  const header = rows === 1 && hidden ? omitted(`CREW DEFRAG · ${hidden} sin mostrar`, ...short)
    : fit(`CREW DEFRAG · activas: ${active} · en espera: ${runs.length - active - done} · terminadas: ${done}`, columns)
  const note = hidden ? [omitted(...short)] : []
  const legend = paint(fit('█ listo  ▓ en curso  ░ pendiente  × falló', columns))
  const body = runs.length ? [...lines, ...note] : [fit('Sin ejecuciones recientes.', columns)]
  const frame = rows >= 4
    ? [header, ...body.slice(0, room), legend, paint(progress)]
    : [header, ...note, paint(progress)]
  return frame.slice(0, rows).join('\n')
}

export function readDefrag({ directory }, at = new Date()) {
  return runIds(directory).flatMap(id => {
    try {
      const state = runState(directory, id).read()
      const history = events(directory, id)
      // Without its saved state, a recorded merge still outranks the last execution phase.
      const merged = !state && history.some(event => event.type === 'publication' && event.status === 'merged')
      const phase = merged ? 'merged' : state?.phase ?? latestPhase(directory, id, history)
      // A CI repair in progress is execution, not a pending publication.
      const repairing = state?.repair && running.has(phase)
      const status = state?.outcome?.noChange ? 'completed'
        : (repairing ? phase : publicationStatus(state)?.status) ?? phase ?? 'waiting'
      // Publication status is only for display: a reviewed execution is over,
      // unless a CI repair reopened it.
      const done = finished.has(status) || (phase === 'review' && !state?.repair)
      const time = history.at(-1)?.time
      // Later PR inspections must not keep an old finished run on screen.
      const end = done ? [
        history.findLast(event => event.type === 'review'),
        history.find(event => event.type === 'publication' && event.status === 'merged'),
      ].map(event => Date.parse(event?.time)).filter(Number.isFinite) : []
      const age = at - (end.length ? Math.max(...end) : Date.parse(time))
      if (!(age <= (done ? 1 : 24) * 3_600_000)) return []
      const { current, attempt } = taskStages(history)
      return [{ id, status, finished: done, stage: current, attempt, blocks: runBlocks(history), time }]
    } catch {
      return []
    }
  })
}

export async function startDefrag(project, { reconcile, output = process.stdout, signal, interval = 1000 } = {}) {
  const frame = color => {
    const at = new Date()
    return formatDefrag(readDefrag(project, at), {
      columns: output.columns || 80, rows: output.rows || 24, color, at,
    })
  }
  // A failed reconciliation leaves the recorded history on screen.
  const recover = async () => {
    try {
      await reconcile?.()
    } catch { /* The recorded history stays on screen. */ }
  }
  const abort = new AbortController()
  const stop = () => abort.abort()
  const stopped = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
  let pending = false, last = -Infinity
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    if (!output.isTTY) {
      // A stalled reconciliation or a signal cannot hold back the single frame.
      const settled = new AbortController()
      const release = AbortSignal.any([stopped, settled.signal])
      await Promise.race([recover(), delay(5000, undefined, { signal: release }).catch(() => { /* The delay is aborted once recovery settles. */ })])
      settled.abort()
      output.write(frame(false) + '\n')
      return 0
    }
    output.write('\x1b[?1049h\x1b[?25l')
    while (!stopped.aborted) {
      output.write('\x1b[H\x1b[2J' + frame(true))
      if (!pending && performance.now() - last >= 5000) {
        last = performance.now()
        // Never awaited: a stuck reconciliation must not delay shutdown.
        pending = true
        recover().finally(() => { pending = false })
      }
      try {
        await delay(interval, undefined, { signal: stopped })
      } catch (error) {
        if (error.name !== 'AbortError') throw error
      }
    }
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    if (output.isTTY) output.write('\x1b[?25h\x1b[?1049l')
  }
  return 0
}
