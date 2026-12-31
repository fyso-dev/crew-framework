import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { events, inboxKey, latestPhase, monitorEventDetail, queueDirectory, runIds } from './events.js'
import { queueStatus } from './queue.js'
import { publicationStatus } from './publication.js'
import { runState } from './run-state.js'
import { usageAttempts, workerDispatches } from './usage.js'

const waiting = new Set(['awaiting-approval', 'blocked', 'failed', 'interrupted', 'intervention', 'paused', 'waiting'])
const finished = new Set(['accepted', 'completed', 'review', 'merged'])
const running = new Set(['starting', 'active', 'running'])
const statuses = {
  starting:'Iniciando', active:'En ejecución', running:'En ejecución', ready:'Lista',
  paused:'En pausa', interrupted:'Interrumpida', failed:'Falló', blocked:'Bloqueada',
  intervention:'Requiere intervención', 'awaiting-approval':'Espera aprobación',
  review:'Lista para revisar', pending:'Pendiente', merged:'Integrada', accepted:'Aceptada', completed:'Completada', waiting:'En espera',
}
const formatStatus = status => statuses[status] ?? status.replaceAll('-', ' ')
const stageLabels = {
  planning: 'Planificación', executing: 'Implementación', verifying: 'Verificación',
  reviewing: 'Revisión', inspected: 'Inspección',
}
const validStage = stage => typeof stage === 'string' && stage.trim().length > 0
function stageName(stage) {
  if (!validStage(stage)) return '—'
  return Object.hasOwn(stageLabels, stage) ? stageLabels[stage] : stage
}
const stageEvents = {
  planning: 'planning', attempt: 'executing', verifying: 'verifying', reviewing: 'reviewing',
}
export const pauseReasons = {
  operator: 'Pausa solicitada por el operador',
  'worker-spawn-failed': 'No se pudo iniciar el worker',
  'check-environment': 'El entorno impidió completar un control',
  'flow-returns-exhausted': 'El flujo alcanzó el límite de rechazos de una etapa',
  'flow-rejected': 'Una etapa rechazó el cambio y el flujo no define cómo seguir',
  'flow-attempts-exhausted': 'No quedan lanzamientos suficientes para la siguiente etapa del flujo',
  'pr-out-of-scope': 'La corrección está fuera de los archivos que se pueden editar',
  'pr-changed': 'El PR cambió, se cerró o se mergeó durante la validación',
  'pr-unavailable': 'No se pudo leer el PR en GitHub',
  'pr-worktree-changed': 'El worktree de la validación tiene cambios que no hizo ningún worker',
}
const validAttempt = attempt => Number.isSafeInteger(attempt) && attempt > 0

function simpleCheckAttempts(history) {
  const checks = new Map()
  let attempt
  for (const event of history) {
    if (event.type === 'attempt') attempt = event.stage === undefined ? event.attempt : undefined
    if (validAttempt(attempt) && event.type === 'check' && Array.isArray(event.command)) checks.set(event, attempt)
  }
  return checks
}

export function taskStages(history, dispatched = workerDispatches(history), checks = simpleCheckAttempts(history)) {
  const stages = new Map()
  let current, attempt, preparing, reason
  for (const event of history) {
    const checkAttempt = checks.get(event)
    const started = checkAttempt != null ? 'verifying' : stageEvents[event.type]
    const recorded = event.stage === undefined ? started : event.stage
    if (recorded === undefined) continue
    const stage = validStage(recorded) ? recorded : null
    attempt = checkAttempt ?? event.attempt
    const attempts = stages.get(stage) ?? new Set()
    if (started === stage && validAttempt(attempt) &&
        (event.type !== 'attempt' || dispatched.has(event))) attempts.add(attempt)
    stages.set(stage, attempts)
    current = stage
    preparing = event.type === 'worker-preparing'
    reason = event.type === 'paused' ? pauseReasons[event.reason] : undefined
  }
  return {
    current, attempt, preparing, reason,
    stages:[...stages].map(([stage, attempts]) => ({stage, attempts:attempts.size})),
  }
}

function hasUnconfirmedDispatch(history, dispatched) {
  let pending = false
  for (const event of history) {
    if (event.type === 'paused' && event.reason === 'worker-launch-unconfirmed') return true
    if (event.type === 'interrupted' &&
        event.message === 'El despacho del worker quedó sin confirmar. Revisá la ejecución antes de iniciar otra.') return true
    if (event.type === 'attempt') {
      if (pending) return true
      pending = event.stage === undefined && !dispatched.has(event)
    } else if (pending && event.type === 'failed') {
      const message = typeof event.message === 'string' ? event.message : ''
      if (message !== 'Failed to prepare worktree' &&
          message !== 'El checkout inicial está incompleto o tiene cambios' &&
          message !== 'La rama del worktree interrumpido ya se usa o cambió de commit' &&
          message !== 'El worktree registrado cambió de rama o commit base' &&
          message !== 'El worktree registrado no pertenece al repositorio' &&
          !message.startsWith('El worktree de la ejecución no está disponible: ') &&
          !message.startsWith('No se pudo crear el worktree: ')) return true
      pending = false
    }
  }
  return pending
}
const amount = value => Number.isFinite(value) ? `USD ${value.toFixed(4)}` : 'Sin dato'
const cell = value => String(value ?? '—').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
const line = (...cells) => cells.map(cell).join('\t')
const date = new Intl.DateTimeFormat('es-AR', {dateStyle:'short',timeStyle:'short'})
const timestamp = value => {
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(parsed) ? parsed : -Infinity
}
const newestFirst = (a, b) => timestamp(b.time) - timestamp(a.time)
const time = value => {
  const parsed = timestamp(value)
  return Number.isFinite(parsed) ? date.format(parsed) : '—'
}

export function formatFactoryMonitor(root, rows, runs, activity, at = new Date()) {
  const queueByRun = new Map(rows.filter(row => row.runId && !row.runConflict).map(row => [row.runId, row]))
  const runsById = new Map(runs.map(run => [run.id, run]))
  const other = runs.filter(run => !queueByRun.has(run.id) && !finished.has(run.status))
  const tasks = [
    ...rows.map(row => ({ ...row, run: row.runConflict ? undefined : runsById.get(row.runId) })),
    ...other.map(run => ({ ...run, run })),
  ]
  const executing = tasks.filter(task => running.has(task.status))
  const coveredRuns = runs.filter(run => run.hasSessions || run.unconfirmedDispatch)
  const priced = coveredRuns.filter(run => run.usd !== null)
  const total = priced.length ? priced.reduce((sum, run) => sum + run.usd, 0) : null
  const partialCost = total !== null && (priced.length < coveredRuns.length || priced.some(run => run.unpriced))
  const incompleteTokens = coveredRuns.filter(run =>
    run.tokens === null || run.tokensPartial || run.sessionsWithoutTokens || run.unconfirmedDispatch).length
  const spend = run => amount(run?.usd) + (run?.usd != null && run.unpriced ? ' (parcial)' : '')
  const taskLines = ({ id, revision, task, status, reason, run }) => [
    line('queue', inboxKey({ id, revision, task }) ?? id, formatStatus(status),
      stageName(run?.stage), time(run?.time), spend(run), [
        validAttempt(run?.attempt) && (run.preparing && running.has(status) ? 'Preparando intento ' : 'Intento ') + run.attempt,
        reason || run?.reason,
      ].filter(Boolean).join(' · ')),
    ...(run?.stages?.length ? [line('stages', ...run.stages.map(({stage, attempts}) =>
      (stage === run.stage ? '• ' : '') + stageName(stage) + (attempts > 1 ? ` ×${attempts}` : '')))] : []),
  ]
  const queueEntries = new Map(rows.map(row => [row.runId, row]))
  const groupedActivity = Map.groupBy(activity.slice(0, 100), event =>
    (event.type.startsWith('queue-') ? queueEntries : queueByRun).get(event.id) ?? event.id)
  return [
    line('project', root, date.format(at)),
    line('metrics', rows.length, tasks.filter(task => waiting.has(task.status)).length, amount(total), 'Cola de Factory', executing.length),
    line('section', 'queue', 'En ejecución', [
      executing.length ? '' : 'No hay tareas en ejecución',
      partialCost ? 'Costo total parcial' : '',
    ].filter(Boolean).join(' · ')),
    ...executing.flatMap(taskLines),
    line('section', 'queue', 'Cola de Factory', rows.length ? '' : 'No hay tareas en la cola'),
    ...tasks.filter(task => task.runId && !running.has(task.status)).flatMap(taskLines),
    line('section', 'queue', 'Otras ejecuciones', other.some(run => !running.has(run.status)) ? '' : 'No hay otras ejecuciones abiertas'),
    ...tasks.filter(task => !task.runId && !running.has(task.status)).flatMap(taskLines),
    line('section', 'cost', 'Consumo por tarea', [
      `${priced.length} de ${coveredRuns.length} ejecuciones con costo informado`,
      partialCost && 'total parcial',
      incompleteTokens > 0 && `${incompleteTokens} de ${coveredRuns.length} ejecuciones con datos de tokens incompletos`,
    ].filter(Boolean).join(' · ')),
    ...runs.map(run => line('cost', run.id,
      run.tokens === null ? 'Sin datos de tokens' : `${run.tokens.toLocaleString('es-AR')} tokens registrados` + (run.tokensPartial ? ' (parcial)' : ''),
      spend(run) + (run.unconfirmedDispatch ? ' · cobertura de tokens indeterminada'
        : run.tokens !== null && run.sessionsWithoutTokens && !run.tokensPartial ? ' · tokens parciales' : ''))),
    line('section', 'activity', 'Actividad reciente', 'Eventos de la cola y las ejecuciones'),
    ...[...groupedActivity].flatMap(([task, events]) => [
      line('section', 'activity', typeof task === 'string' ? task : inboxKey(task) ?? task.id, ''),
      ...events.map(event => line('activity', event.type, stageName(event.stage),
        validAttempt(event.attempt) ? `Intento ${event.attempt}` : '—', time(event.time), '—', monitorEventDetail(event))),
    ]),
  ].join('\n')
}

export function readMonitor({root, directory}) {
  const activity = []
  const runs = runIds(directory).flatMap(id => {
    let state, history
    try {
      state = runState(directory, id).read()
      history = events(directory, id)
    } catch {
      return []
    }
    const latest = history.at(-1)
    if (!latest && !state) return []
    const checks = simpleCheckAttempts(history)
    activity.push(...history.map(event => checks.has(event)
      ? { ...event, id, stage: event.stage === undefined ? 'verifying' : event.stage, attempt: checks.get(event) }
      : { ...event, id }))
    const dispatched = workerDispatches(history)
    const unconfirmedDispatch = hasUnconfirmedDispatch(history, dispatched)
    const usage = usageAttempts(directory, id, history, dispatched)
    const priced = usage.filter(event => Number.isFinite(event.usd))
    const phase = publicationStatus(state)?.status ?? state?.phase ?? latestPhase(directory, id, history)
    const tokenRows = usage.filter(event => Number.isFinite(event.input) || Number.isFinite(event.output))
    const progress = taskStages(history, dispatched, checks)
    return [{
      id, time:latest?.time, status:phase ?? latest?.type ?? 'waiting',
      stage:progress.current, stages:progress.stages, attempt:progress.attempt, preparing:progress.preparing,
      reason:progress.reason,
      usd:priced.length ? priced.reduce((sum, event) => sum + event.usd, 0) : null,
      hasSessions:usage.length > 0,
      unconfirmedDispatch,
      unpriced:unconfirmedDispatch || priced.length < usage.length || usage.some(row => row.costMissing),
      tokensPartial:usage.some(row => row.tokensMissing),
      sessionsWithoutTokens:tokenRows.length < usage.length,
      tokens:tokenRows.length
        ? tokenRows.reduce((sum, row) => sum + (row.input ?? 0) + (row.output ?? 0), 0) : null,
    }]
  }).sort(newestFirst)
  const queue = queueDirectory(directory)
  for (const id of runIds(queue)) activity.push(...events(queue, id).map(event => ({ ...event, id })))
  activity.sort(newestFirst)
  const rows = queueStatus({directory, root}, {
    allowMissing: true, includeRunConflict: true, allowUnreadableReservations: true,
  })
  return formatFactoryMonitor(root, rows, runs, activity)
}

export async function startMonitor(project, reconcile) {
  const directory = await mkdtemp(join(tmpdir(), 'crew-factory-monitor-'))
  const snapshot = join(directory, 'snapshot.txt')
  const packageDir = new URL('./monitor-ui/', import.meta.url)
  const update = async () => {
    await reconcile?.()
    await writeFile(snapshot + '.next', readMonitor(project), {mode:0o600})
    await rename(snapshot + '.next', snapshot)
  }

  let timer, refresh
  try {
    await update()
    const child = spawn(process.env.CREW_BLOOD ?? 'blood', ['run', '--', snapshot], {cwd:packageDir, stdio:'inherit'})
    const stop = () => child.kill()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    timer = setInterval(() => {
      refresh ??= update().catch(() => {
        process.stderr.write('No se pudo actualizar el monitor de Crew.\n')
      }).finally(() => { refresh = undefined })
    }, 5000)
    try {
      const [code] = await once(child, 'exit')
      return code ?? 1
    } catch (error) {
      if (error.code === 'ENOENT') throw Error('Instalá Blood 0.0.26 o indicá su ejecutable con CREW_BLOOD.')
      throw error
    } finally {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  } finally {
    clearInterval(timer)
    await refresh
    await rm(directory, {recursive:true, force:true})
  }
}
