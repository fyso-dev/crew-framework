import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export class UsageError extends Error {}

export const children = new Set()

function signalProcess(pid) {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if (!['ESRCH', 'EPERM'].includes(error.code)) throw error
  }
}

// Los guardianes de Crew usan grupos propios: hay que recorrer el árbol completo.
export function killTree(root) {
  let rows = []
  try {
    rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
      .trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
  } catch {
    // Sin ps alcanza el grupo principal; los guardianes mueren al perder a Crew.
  }
  const tree = [root]
  for (let i = 0; i < tree.length; i++) {
    tree.push(...rows.filter(([, parent]) => parent === tree[i]).map(([pid]) => pid))
  }
  for (const pid of tree) {
    signalProcess(-pid)
    signalProcess(pid)
  }
}

export function execute(command, args, { cwd, env, timeout }) {
  return new Promise(done => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let timedOut = false
    let failure
    let drain
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', text => { output = (output + text).slice(-4000) })
    }
    if (child.pid) children.add(child.pid)
    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid) killTree(child.pid)
    }, Math.max(timeout, 1))
    child.on('error', error => { failure = error.code })
    child.on('exit', () => {
      signalProcess(-child.pid)
      drain = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
      }, 1000)
    })
    child.on('close', code => {
      clearTimeout(timer)
      clearTimeout(drain)
      children.delete(child.pid)
      done({ code, error: failure, timedOut, output })
    })
  })
}

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

export function tokensByRole(history) {
  const roles = { planning: 'plan', attempt: 'impl', reviewing: 'review' }
  const tokens = { plan: null, impl: null, review: null }
  let role
  for (const event of history) {
    if (Object.hasOwn(roles, event.type)) {
      role = roles[event.type]
    } else if (event.type === 'usage' && role) {
      tokens[role] ??= { input: null, cached: null, output: null }
      for (const key of ['input', 'cached', 'output']) {
        if (Number.isFinite(event[key])) tokens[role][key] = (tokens[role][key] ?? 0) + event[key]
      }
    }
  }
  return tokens
}

function loadCase(directory, id) {
  const path = join(directory, id)
  const item = readJson(join(path, 'case.json'))
  const { task } = item ?? {}
  const list = value => Array.isArray(value) && value.length > 0
  if (item?.id !== id || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(item.base ?? '') ||
      !['review', 'blocked'].includes(item.expect) || typeof task?.title !== 'string' ||
      !list(task.files) || !list(task.checks) || !list(task.criteria) ||
      !existsSync(join(path, 'check.mjs')) || !existsSync(join(path, 'reference.patch'))) {
    throw new UsageError('Caso inválido: ' + path)
  }
  return { ...item, path }
}

export function loadCases(directory, selected) {
  if (!existsSync(directory)) throw new UsageError('No existe el directorio de casos: ' + directory)
  const ids = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  const unknown = (selected ?? []).filter(id => !ids.includes(id))
  if (unknown.length) throw new UsageError('Caso desconocido: ' + unknown.join(', '))
  if (!ids.length) throw new UsageError('No hay casos en ' + directory)
  return (selected ? [...new Set(selected)] : ids).map(id => loadCase(directory, id))
}

export function positive(value, name, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback
  const number = Number(value)
  if (!/^\d+$/.test(value) || number < 1 || number > max) throw new UsageError('Valor inválido para ' + name)
  return number
}
