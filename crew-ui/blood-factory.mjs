import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const waiting = new Set(['awaiting-approval', 'blocked', 'failed', 'interrupted', 'intervention', 'paused', 'waiting'])
const finished = new Set(['accepted', 'completed', 'review'])
const running = new Set(['active', 'running'])
const formatStatus = status => running.has(status) ? 'En ejecución' : status.replaceAll('-', ' ')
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
const amount = value => Number.isFinite(value) ? `USD ${value.toFixed(4)}` : 'Unknown'
const cell = value => String(value ?? '—').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
const line = (...cells) => cells.map(cell).join('\t')
const date = new Intl.DateTimeFormat(undefined, {dateStyle:'short',timeStyle:'short'})
const time = value => Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : '—'

export function formatFactoryMonitor(root, rows, runs, activity, at = new Date()) {
  const queueByRun = new Map(rows.map(row => [row.runId, row]))
  const runsById = new Map(runs.map(run => [run.id, run]))
  const other = runs.filter(run => !queueByRun.has(run.id) && !finished.has(run.status))
  const tasks = [...rows, ...other].map(task => ({...task, run:runsById.get(task.runId ?? task.id)}))
  const executing = tasks.filter(task => running.has(task.status))
  const priced = runs.filter(run => run.usd !== null)
  const total = priced.length ? priced.reduce((sum, run) => sum + run.usd, 0) : null
  const spend = run => amount(run?.usd) + (run?.usd !== null && run?.unpriced ? ' (partial)' : '')
  const taskLines = ({id, status, reason, run}) => [
    line('queue', id, formatStatus(status), stageName(run?.stage), time(run?.time), spend(run), reason),
    ...(run?.stages?.length ? [line('stages', ...run.stages.map(({stage, attempts}) =>
      (stage === run.stage ? '• ' : '') + stageName(stage) + (attempts > 1 ? ` ×${attempts}` : '')))] : []),
  ]
  const groupedActivity = Map.groupBy(activity.slice(0, 100), event => event.id)
  return [
    line('project', root, date.format(at)),
    line('metrics', rows.length, tasks.filter(task => waiting.has(task.status)).length, amount(total), 'Factory queue', executing.length),
    line('section', 'queue', 'En ejecución', executing.length ? '' : 'No hay tareas en ejecución'),
    ...executing.flatMap(taskLines),
    line('section', 'queue', 'Factory queue', rows.length ? '' : 'No entries in the Factory queue'),
    ...tasks.filter(task => queueByRun.has(task.runId) && !running.has(task.status)).flatMap(taskLines),
    line('section', 'queue', 'Other executions', other.some(run => !running.has(run.status)) ? '' : 'No other open executions'),
    ...tasks.filter(task => !task.runId && !running.has(task.status)).flatMap(taskLines),
    line('section', 'cost', 'Recorded task costs', `${priced.length} of ${runs.length} executions priced`),
    ...runs.map(run => line('cost', run.id, run.tokens === null ? 'Tokens unknown' : `${run.tokens.toLocaleString()} tokens recorded`, spend(run))),
    line('section', 'activity', 'Recent events', 'Latest queue and execution events'),
    ...[...groupedActivity].flatMap(([id, events]) => [
      line('section', 'activity', queueByRun.get(id)?.id ?? id, ''),
      ...events.map(event => line('activity', event.type, stageName(event.stage), event.attempt != null ? `Intento ${event.attempt}` : '—', time(event.time), '—')),
    ]),
  ].join('\n')
}

export async function factorySnapshot(checkout) {
  const root = resolve(checkout)
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  if (pkg.name !== '@fyso-dev/crew-factory') throw Error('Select a Crew Factory source checkout.')
  const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8'}).trim()
  const directory = join(git('rev-parse', '--path-format=absolute', '--git-common-dir'), 'crew-runs')
  const source = name => import(pathToFileURL(join(root, 'src', name)).href)
  const [{ events, runIds, latestPhase }, { queueDirectory, queueStatus }, { runState }] =
    await Promise.all([source('events.js'), source('queue.js'), source('run-state.js')])
  return () => {
    const activity = []
    const runs = runIds(directory).flatMap(id => {
      const history = events(directory, id)
      const latest = history.at(-1)
      if (!latest) return []
      activity.push(...history)
      const usage = history.filter(event => event.type === 'usage')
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
    let rows
    try { rows = queueStatus({directory, root}) }
    catch (error) {
      if (error.message !== 'Iniciá la cola con crew queue run <manifiesto.json>') throw error
      rows = []
    }
    return formatFactoryMonitor(root, rows, runs, activity)
  }
}
