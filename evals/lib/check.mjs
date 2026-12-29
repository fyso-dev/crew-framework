// Utilidades de los controles ocultos. Se ejecutan con cwd en el worktree candidato.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { removeSockets } from './sockets.mjs'

export const fromCandidate = path => import(pathToFileURL(resolve(path)))

// Proveedores falsos: el control nunca llama a Codex ni a Claude reales.
const fake = String.raw`
const { existsSync, writeFileSync } = require('node:fs')
const { basename } = require('node:path')
const [file, ...args] = process.argv.slice(1)
const emit = event => console.log(JSON.stringify(event))
function run(prompt) {
  if (args.includes('auth')) return emit({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' })
  const usage = JSON.parse(process.env.FAKE_USAGE || 'null')
  if (args.includes('read-only')) {
    const review = prompt.includes('changes-requested')
    const text = review ? JSON.stringify({ verdict: 'approved', findings: [] }) : 'Actualizar app.txt.'
    emit({ type: 'item.completed', item: { type: 'agent_message', text } })
    return emit({ type: 'turn.completed' })
  }
  if (process.env.FAKE_HANG && existsSync(process.env.FAKE_HANG + '.on')) {
    writeFileSync(process.env.FAKE_HANG, 'working')
    return setInterval(() => {}, 1000)
  }
  writeFileSync('app.txt', 'implemented')
  if (basename(file) === 'claude') {
    return emit({ type: 'result', subtype: 'success', is_error: false, usage })
  }
  emit({ type: 'turn.completed', usage })
}
if (args.includes('auth')) run('')
else {
  let prompt = ''
  process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
  process.stdin.on('end', () => run(prompt))
}
`

export function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-check-')))
  const repo = join(root, 'repo')
  const bin = join(root, 'bin')
  const temp = join(root, 'tmp')
  for (const directory of [repo, bin, temp]) mkdirSync(directory)
  for (const name of ['codex', 'claude']) {
    writeFileSync(join(bin, name), '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'],
    ['commit.gpgSign', 'false'], ['core.hooksPath', '/dev/null']]) git('config', key, value)
  writeFileSync(join(repo, 'app.txt'), 'baseline')
  git('add', 'app.txt')
  git('commit', '-q', '-m', 'Baseline')

  const cli = resolve('bin/crew.js')
  const env = extra => ({ ...process.env, PATH: bin + delimiter + process.env.PATH, TMPDIR: temp, ...extra })
  const children = []

  function crew(args, extra = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: repo, encoding: 'utf8', timeout: 30_000, env: env(extra),
    })
    assert.ifError(result.error)
    return result
  }

  // Ejecución en segundo plano, en su propio grupo para poder detenerla entera.
  function start(args, extra = {}) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: repo, env: env(extra), stdio: 'ignore', detached: true,
    })
    children.push(child)
    return child
  }

  return {
    root, repo, git, crew, start,
    write(name, value) {
      const path = join(root, name)
      writeFileSync(path, JSON.stringify(value))
      return path
    },
    cleanup() {
      for (const child of children) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch (error) {
          if (error.code !== 'ESRCH') throw error
        }
      }
      removeSockets(repo)
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
}

export function ok(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}
