import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

function display(line) {
  const event = JSON.parse(line)
  const { time, id, type, title, files, branch, cwd, command, message } = event
  let detail = message
  switch (type) {
    case 'plan': detail = [title, JSON.stringify(files), event.provider, event.model || 'modelo por defecto'].filter(Boolean).join(' · '); break
    case 'workspace': detail = branch + ' · ' + cwd; break
    case 'scope': detail = files.join(', '); break
    case 'check': detail = command.join(' '); break
    case 'checked': detail = 'OK · ' + command.join(' '); break
    case 'review': detail = 'Listo para revisar · ' + cwd; break
  }
  console.log(time.slice(11, 19) + 'Z  ' + id + '  ' + type + '  ' + String(detail ?? '').replaceAll('\x1b', ''))
}

function pathFor(state, id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
    throw Error('ID de tarea inválido')
  }
  return join(state, id + '.jsonl')
}

export function openRun(state, id) {
  const file = pathFor(state, id)
  mkdirSync(state, {recursive:true, mode:0o700})
  try {
    closeSync(openSync(file, 'wx', 0o600))
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw Error('El ID ya existe. Usá crew watch ' + id + ' o elegí otro ID.')
  }
  return event => {
    const line = JSON.stringify({time:new Date().toISOString(), id, ...event})
    appendFileSync(file, line + '\n')
    display(line)
  }
}

function lines(file) {
  // A writer may still be appending the last event.
  return readFileSync(file, 'utf8').split('\n').slice(0, -1)
}

export function showRuns(state) {
  const names = existsSync(state) ? readdirSync(state).filter(name => name.endsWith('.jsonl')) : []
  if (!names.length) console.log('Sin ejecuciones.')
  for (const name of names.sort()) {
    const last = lines(join(state, name)).at(-1)
    if (last) display(last)
  }
}

export async function watchRun(state, id) {
  const file = pathFor(state, id)
  let offset = 0
  while (true) {
    for (const line of lines(file).slice(offset)) {
      display(line)
      offset++
      if (['review', 'failed'].includes(JSON.parse(line).type)) return
    }
    await delay(500)
  }
}
