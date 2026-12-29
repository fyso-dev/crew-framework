import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { events, latestPhase, runIds } from './events.js'
import { queueDirectory, queueStatus } from './queue.js'
import { runState } from './run-state.js'
import { usageAttempts } from './usage.js'

const waiting = new Set(['awaiting-approval', 'blocked', 'failed', 'interrupted', 'intervention', 'paused', 'waiting'])
const finished = new Set(['accepted', 'completed', 'review'])
const running = new Set(['active', 'running'])
const statuses = {
  starting:'Iniciando', active:'En ejecución', running:'En ejecución', ready:'Lista',
  paused:'En pausa', interrupted:'Interrumpida', failed:'Falló', blocked:'Bloqueada',
  intervention:'Requiere intervención', 'awaiting-approval':'Espera aprobación',
  review:'Lista para revisar', accepted:'Aceptada', completed:'Completada', waiting:'En espera',
}
const formatStatus = status => statuses[status] ?? status.replaceAll('-', ' ')
const stageLabels = {
  planning: 'Planificación', executing: 'Implementación', verifying: 'Verificación',
  reviewing: 'Revisión', inspected: 'Inspección',
}
const stageName = stage => stageLabels[stage] ?? stage

export function taskStages(history) {
  const stages = new Map()
  let current
  for (const event of history) {
    const stage = event.stage ?? ({planning:'planning', attempt:'executing', verifying:'verifying', reviewing:'reviewing'})[event.type]
    if (!stage) continue
    const attempts = stages.get(stage) ?? new Set()
    if (event.attempt != null) attempts.add(event.attempt)
    stages.set(stage, attempts)
    current = stage
  }
  return {
    current,
    stages:[...stages].map(([stage, attempts]) => ({stage, attempts:attempts.size})),
  }
}
const amount = value => Number.isFinite(value) ? `USD ${value.toFixed(4)}` : 'Sin dato'
const cell = value => String(value ?? '—').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
const line = (...cells) => cells.map(cell).join('\t')
const date = new Intl.DateTimeFormat('es-AR', {dateStyle:'short',timeStyle:'short'})
const time = value => Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : '—'

export function formatFactoryMonitor(root, rows, runs, activity, at = new Date()) {
  const queueByRun = new Map(rows.map(row => [row.runId, row]))
  const runsById = new Map(runs.map(run => [run.id, run]))
  const other = runs.filter(run => !queueByRun.has(run.id) && !finished.has(run.status))
  const tasks = [...rows, ...other].map(task => ({...task, run:runsById.get(task.runId ?? task.id)}))
  const executing = tasks.filter(task => running.has(task.status))
  const priced = runs.filter(run => run.usd !== null)
  const total = priced.length ? priced.reduce((sum, run) => sum + run.usd, 0) : null
  const spend = run => amount(run?.usd) + (run?.usd !== null && run?.unpriced ? ' (parcial)' : '')
  const taskLines = ({id, status, reason, run}) => [
    line('queue', id, formatStatus(status), stageName(run?.stage), time(run?.time), spend(run), reason),
    ...(run?.stages?.length ? [line('stages', ...run.stages.map(({stage, attempts}) =>
      (stage === run.stage ? '• ' : '') + stageName(stage) + (attempts > 1 ? ` ×${attempts}` : '')))] : []),
  ]
  const groupedActivity = Map.groupBy(activity.slice(0, 100), event => event.id)
  return [
    line('project', root, date.format(at)),
    line('metrics', rows.length, tasks.filter(task => waiting.has(task.status)).length, amount(total), 'Cola de Factory', executing.length),
    line('section', 'queue', 'En ejecución', executing.length ? '' : 'No hay tareas en ejecución'),
    ...executing.flatMap(taskLines),
    line('section', 'queue', 'Cola de Factory', rows.length ? '' : 'No hay tareas en la cola'),
    ...tasks.filter(task => queueByRun.has(task.runId) && !running.has(task.status)).flatMap(taskLines),
    line('section', 'queue', 'Otras ejecuciones', other.some(run => !running.has(run.status)) ? '' : 'No hay otras ejecuciones abiertas'),
    ...tasks.filter(task => !task.runId && !running.has(task.status)).flatMap(taskLines),
    line('section', 'cost', 'Consumo por tarea', `${priced.length} de ${runs.length} ejecuciones con costo informado`),
    ...runs.map(run => line('cost', run.id, run.tokens === null ? 'Sin datos de tokens' : `${run.tokens.toLocaleString('es-AR')} tokens registrados`, spend(run))),
    line('section', 'activity', 'Actividad reciente', 'Eventos de la cola y las ejecuciones'),
    ...[...groupedActivity].flatMap(([id, events]) => [
      line('section', 'activity', queueByRun.get(id)?.id ?? id, ''),
      ...events.map(event => line('activity', event.type, stageName(event.stage), event.attempt != null ? `Intento ${event.attempt}` : '—', time(event.time), '—')),
    ]),
  ].join('\n')
}

export function readMonitor({root, directory}) {
  const activity = []
  const runs = runIds(directory).flatMap(id => {
    const history = events(directory, id)
    const latest = history.at(-1)
    if (!latest) return []
    activity.push(...history)
    const usage = usageAttempts(directory, id, history)
    const priced = usage.filter(event => Number.isFinite(event.usd))
    const phase = runState(directory, id).read()?.phase ?? latestPhase(directory, id)
    const progress = taskStages(history)
    return [{
      id, time:latest.time, status:phase ?? latest.type, stage:progress.current, stages:progress.stages,
      usd:priced.length ? priced.reduce((sum, event) => sum + event.usd, 0) : null,
      unpriced:priced.length < usage.length,
      tokens:usage.some(event => Number.isFinite(event.input) || Number.isFinite(event.output))
        ? usage.reduce((sum, event) => sum + (event.input ?? 0) + (event.output ?? 0), 0) : null,
    }]
  }).sort((a, b) => b.time.localeCompare(a.time))
  const queue = queueDirectory(directory)
  for (const id of runIds(queue)) activity.push(...events(queue, id))
  activity.sort((a, b) => String(b.time).localeCompare(String(a.time)))
  const rows = queueStatus({directory, root}, {allowEmpty:true})
  return formatFactoryMonitor(root, rows, runs, activity)
}

export async function startMonitor(project) {
  const directory = await mkdtemp(join(tmpdir(), 'crew-factory-monitor-'))
  const snapshot = join(directory, 'snapshot.txt')
  const packageDir = new URL('./monitor-ui/', import.meta.url)
  const update = async () => {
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
