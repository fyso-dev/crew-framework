import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

function pathFor(state, id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
    throw Error('ID de tarea inválido')
  }
  return join(state, id + '.jsonl')
}

export function openRun(state, id) {
  const file = pathFor(state, id)
  mkdirSync(state, {recursive:true, mode:0o700})
  closeSync(openSync(file, 'wx', 0o600))
  return event => {
    const line = JSON.stringify({time:new Date().toISOString(), id, ...event})
    appendFileSync(file, line + '\n')
    console.log(line)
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
    if (last) console.log(last)
  }
}

export async function watchRun(state, id) {
  const file = pathFor(state, id)
  let offset = 0
  while (true) {
    for (const line of lines(file).slice(offset)) {
      console.log(line)
      offset++
      if (['review', 'failed'].includes(JSON.parse(line).type)) return
    }
    await delay(500)
  }
}
