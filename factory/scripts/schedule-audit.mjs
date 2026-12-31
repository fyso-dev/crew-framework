#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const label = 'dev.fyso.crew-framework-factory-audit'
const source = fileURLToPath(new URL('..', import.meta.url))
const checkoutPrefix = basename(resolve(source)) === 'factory' ? 'factory' : ''
const required = ['audit-issues.mjs', 'schedule-audit.mjs'].map(file => join(checkoutPrefix, 'scripts', file))

export function schedulePaths(home) {
  return {
    repo: join(home, '.local/share/crew-framework-factory-audit/repo'),
    plist: join(home, 'Library/LaunchAgents', label + '.plist'),
    log: join(home, 'Library/Logs/fyso', label + '.log'),
  }
}

const xml = value => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char])

// tools: absolute paths of node, npx, git, gh and codex, node first.
export function schedulePlist({ home, tools }) {
  const { repo, log } = schedulePaths(home)
  const path = [...new Set([...tools.map(tool => dirname(tool)), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':')
  const string = value => '<string>' + xml(value) + '</string>'
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>' + string(label),
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...[tools[0], join(repo, required[1]), 'run'].map(arg => '    ' + string(arg)),
    '  </array>',
    '  <key>WorkingDirectory</key>' + string(repo),
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOME</key>' + string(home),
    '    <key>PATH</key>' + string(path),
    '  </dict>',
    '  <key>StartCalendarInterval</key>',
    '  <dict>',
    '    <key>Weekday</key><integer>1</integer>',
    '    <key>Hour</key><integer>9</integer>',
    '    <key>Minute</key><integer>0</integer>',
    '  </dict>',
    '  <key>StandardOutPath</key>' + string(log),
    '  <key>StandardErrorPath</key>' + string(log),
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

// mise shims depend on the current directory, so launchd needs the real binary.
function findTool(name, env) {
  for (const directory of (env.PATH ?? '').split(':').filter(part => isAbsolute(part))) {
    const file = join(directory, name)
    try {
      accessSync(file, constants.X_OK)
      if (statSync(file).isFile() && basename(realpathSync(file)) !== 'mise') return file
    } catch {
      // Not in this directory.
    }
  }
  try {
    return execFileSync('mise', ['which', name], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    throw new Error('No se encontró ' + name + ' en el PATH')
  }
}

function requireMac(platform) {
  if (platform !== 'darwin') throw new Error('La auditoría programada usa launchd y solo funciona en macOS')
}

const execute = (program, args, env) =>
  execFileSync(program, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function isLoaded(uid, env) {
  return spawnSync('launchctl', ['print', 'gui/' + uid + '/' + label], { env, stdio: 'ignore' }).status === 0
}

export function install({ root, home = homedir(), env = process.env, platform = process.platform,
  uid = process.getuid?.(), log = console.log }) {
  requireMac(platform)
  const tools = [process.execPath, ...['npx', 'git', 'gh', 'codex'].map(name => findTool(name, env))]
  const git = (...args) => execute(tools[2], args, env)
  const origin = git('-C', root, 'remote', 'get-url', 'origin')
  if (/^https?:\/\/[^/]*@/.test(origin)) {
    throw new Error('La URL de origin incluye credenciales. Quitalas antes de instalar.')
  }
  const paths = schedulePaths(home)
  const fresh = !existsSync(paths.repo)
  let created
  let wrotePlist = false
  try {
    if (fresh) {
      created = mkdirSync(dirname(paths.repo), { recursive: true })
      git('clone', '--quiet', '--branch', 'main', '--', origin, paths.repo)
    } else {
      if (git('-C', paths.repo, 'remote', 'get-url', 'origin') !== origin) {
        throw new Error('El clon de ' + paths.repo + ' apunta a otro origin. Borralo y volvé a instalar.')
      }
      git('-C', paths.repo, 'fetch', '--quiet', '--prune', 'origin')
    }
    for (const file of required) {
      try {
        git('-C', paths.repo, 'cat-file', '-e', 'origin/main:' + file)
      } catch {
        throw new Error('origin/main todavía no tiene ' + file +
          '. Integrá el cambio en main y volvé a instalar. No se instaló nada.')
      }
      const entrypoint = join(paths.repo, file)
      try {
        if (!lstatSync(entrypoint).isFile()) throw new Error('No es un archivo regular')
        accessSync(entrypoint, constants.R_OK)
      } catch {
        throw new Error('En el clon local, ' + entrypoint + ' falta o no es un archivo regular legible. ' +
          'Si falta, restaurá solo ese archivo desde origin/main. Si existe, conservá tus cambios antes de ' +
          'reemplazarlo o corregí sus permisos de lectura si es un archivo regular. Volvé a instalar después.')
      }
    }
    mkdirSync(dirname(paths.plist), { recursive: true })
    mkdirSync(dirname(paths.log), { recursive: true })
    wrotePlist = true
    writeFileSync(paths.plist, schedulePlist({ home, tools }), { mode: 0o644 })
    if (isLoaded(uid, env)) execute('launchctl', ['bootout', 'gui/' + uid + '/' + label], env)
    execute('launchctl', ['bootstrap', 'gui/' + uid, paths.plist], env)
  } catch (error) {
    if (wrotePlist) rmSync(paths.plist, { force: true })
    if (fresh) {
      rmSync(paths.repo, { recursive: true, force: true })
      // Remove only the empty parents that this run created.
      for (let dir = dirname(paths.repo); created && dir.startsWith(created); dir = dirname(dir)) rmdirSync(dir)
    }
    throw error
  }
  log('Auditoría programada para los lunes a las 09:00.')
  log('Clon: ' + paths.repo + '\nPlist: ' + paths.plist + '\nLog: ' + paths.log)
}

export function uninstall({ home = homedir(), env = process.env, platform = process.platform,
  uid = process.getuid?.(), log = console.log }) {
  requireMac(platform)
  const paths = schedulePaths(home)
  if (isLoaded(uid, env)) execute('launchctl', ['bootout', 'gui/' + uid + '/' + label], env)
  rmSync(paths.plist, { force: true })
  log('Auditoría programada desinstalada. El clon sigue en ' + paths.repo)
}

export function status({ home = homedir(), env = process.env, platform = process.platform,
  uid = process.getuid?.(), log = console.log }) {
  requireMac(platform)
  const paths = schedulePaths(home)
  log(label + ': ' + (isLoaded(uid, env) ? 'cargado' : 'no cargado'))
  if (!existsSync(paths.log)) return log('Sin log todavía: ' + paths.log)
  const lines = readFileSync(paths.log, 'utf8').trimEnd().split('\n').slice(-20)
  log('Últimas líneas de ' + paths.log + ':')
  for (const line of lines) log(line.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' '))
}

// The weekly job. It discards local changes, so it only runs inside its own clone.
export function runScheduled({ root, home = homedir(), env = process.env, log = console.log }) {
  const { repo } = schedulePaths(home)
  if (!existsSync(repo) || realpathSync(root) !== realpathSync(join(repo, checkoutPrefix))) {
    throw new Error('run solo funciona desde el clon dedicado: ' + repo)
  }
  log(new Date().toISOString() + ' auditoría semanal')
  const git = (...args) => execute('git', ['-C', repo, ...args], env)
  git('fetch', '--quiet', '--prune', 'origin')
  git('checkout', '--quiet', '--force', '--detach', 'origin/main')
  git('clean', '--quiet', '--force', '-d')
  const result = spawnSync(process.execPath, [join(repo, required[0]), '--publish'], { cwd: join(repo, checkoutPrefix), env, stdio: 'inherit' })
  return result.status ?? 2
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, ...rest] = process.argv.slice(2)
    const actions = { install, uninstall, status, run: runScheduled }
    if (!Object.hasOwn(actions, action) || rest.length) {
      throw new Error('Uso: npm run audit:schedule -- install|uninstall|status')
    }
    process.exitCode = actions[action]({ root: fileURLToPath(new URL('..', import.meta.url)) }) ?? 0
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
